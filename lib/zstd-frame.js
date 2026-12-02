/**
 * Zstandard frame arithmetic.
 *
 * A session log is a *concatenation* of independent zstd frames: every write
 * batch appends its own frame. Rewriting the whole file with one compress call
 * would be far simpler and is exactly the bug that lost 360 events on the A
 * machine — so this module only ever re-compresses the FIRST frame and copies
 * every following frame byte for byte.
 *
 * Frame layout (RFC 8878 §3.1), enough to walk it without decompressing:
 *   magic(4) | frameHeaderDescriptor(1) | [windowDescriptor] | [dictID]
 *   | [frameContentSize] | blocks... | [checksum(4)]
 * A block header is 3 little-endian bytes: lastBlock(1) | type(2) | size(21).
 * Type 1 (RLE) carries exactly one payload byte; types 0 and 2 carry `size`.
 */
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MAGIC = 0x184d2a50
const SKIPPABLE_MASK = 0xfffffff0
const FCS_SIZES = [0, 2, 4, 8]

export function isZstd(buf) {
  return buf.length >= 4 && buf.readUInt32LE(0) === ZSTD_MAGIC
}

function need(buf, at, count, what) {
  if (at + count > buf.length) {
    throw new Error(`truncated zstd stream: ${what} needs ${count} byte(s) at ${at}, file has ${buf.length}`)
  }
}

function parseFrame(buf, start) {
  let at = start + 4
  need(buf, at, 1, 'frame header descriptor')
  const descriptor = buf[at]
  at += 1
  const fcsFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const checksumFlag = (descriptor >> 2) & 1
  const dictIdFlag = descriptor & 0b11

  if (singleSegment === 0) {
    need(buf, at, 1, 'window descriptor')
    at += 1
  }
  if (dictIdFlag === 3) {
    need(buf, at, 4, 'dictionary id')
    at += 4
  } else {
    need(buf, at, dictIdFlag, 'dictionary id')
    at += dictIdFlag
  }
  const fcsSize = fcsFlag === 0 && singleSegment === 1 ? 1 : FCS_SIZES[fcsFlag]
  need(buf, at, fcsSize, 'frame content size')
  at += fcsSize

  for (;;) {
    need(buf, at, 3, 'block header')
    const header = buf[at] | (buf[at + 1] << 8) | (buf[at + 2] << 16)
    at += 3
    const last = header & 1
    const type = (header >> 1) & 0b11
    const size = header >> 3
    if (type === 3) {
      throw new Error('zstd stream contains a reserved block type')
    }
    const payload = type === 1 ? 1 : size
    need(buf, at, payload, 'block payload')
    at += payload
    if (last === 1) break
  }
  if (checksumFlag === 1) {
    need(buf, at, 4, 'content checksum')
    at += 4
  }
  return at - start
}

/** Every frame in `buf`, in offset order. Throws on anything unfamiliar. */
export function scanFrames(buf) {
  const frames = []
  let at = 0
  while (at < buf.length) {
    need(buf, at, 4, 'frame magic')
    const magic = buf.readUInt32LE(at)
    if ((magic & SKIPPABLE_MASK) === SKIPPABLE_MAGIC) {
      need(buf, at, 8, 'skippable frame header')
      const declared = buf.readUInt32LE(at + 4)
      const length = 8 + declared
      need(buf, at, length, 'skippable frame payload')
      frames.push({ offset: at, length, skippable: true })
      at += length
      continue
    }
    if (magic !== ZSTD_MAGIC) {
      throw new Error(`bad frame magic 0x${magic.toString(16)} at offset ${at} (expected a zstd frame)`)
    }
    const length = parseFrame(buf, at)
    frames.push({ offset: at, length, skippable: false })
    at += length
  }
  return frames
}

/** Decompress just the first frame — the only frame that carries a header line. */
export function readFirstFrame(buf) {
  const frames = scanFrames(buf)
  if (frames.length === 0) throw new Error('empty session log: no zstd frame')
  const first = frames[0]
  if (first.skippable) throw new Error('session log starts with a skippable frame, refusing to guess')
  return {
    text: zstdDecompressSync(buf.subarray(first.offset, first.offset + first.length)).toString('utf8'),
    frames,
  }
}

/**
 * Replace the first line of the first frame (the session header) and leave
 * every later frame untouched. Returns the new buffer plus the evidence the
 * caller needs to prove nothing else moved.
 */
export function patchFirstLine(buf, patchLine) {
  const { text, frames } = readFirstFrame(buf)
  const newline = text.indexOf('\n')
  const head = newline === -1 ? text : text.slice(0, newline)
  const rest = newline === -1 ? '' : text.slice(newline)
  const replaced = patchLine(head)
  const nextText = replaced + rest
  const recompressed = zstdCompressSync(Buffer.from(nextText, 'utf8'))
  const tail = buf.subarray(frames[0].offset + frames[0].length)
  const out = Buffer.concat([recompressed, tail])
  const after = scanFrames(out)
  if (after.length !== frames.length) {
    throw new Error(`frame count changed while patching: ${frames.length} -> ${after.length}`)
  }
  const tailCovered = Buffer.concat(after.slice(1).map((f) => out.subarray(f.offset, f.offset + f.length)))
  if (!tailCovered.equals(tail)) {
    throw new Error('frames after the first one are not byte-identical after the patch')
  }
  return {
    buffer: out,
    frameCount: after.length,
    framesBefore: frames.length,
    framesAfter: after.length,
    tailBytes: tail.length,
    headerText: head,
    newHeaderText: replaced,
  }
}
