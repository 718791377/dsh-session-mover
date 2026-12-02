/**
 * Reading and patching a session's stored log.
 *
 * Layout: `<DSH_HOME>/sessions/<projectKey>/<sessionId>/session.v<N>.jsonl[.zst|.zstd]`
 * The first line of the first frame is the session header (`type`, `id`,
 * `cwd`, ...). Anything after it is the event stream and must not be touched.
 */
import { readFile, rename, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isZstd, patchFirstLine, readFirstFrame, scanFrames } from './zstd-frame.js'

const LOG_RE = /^session\.v(\d+)\.jsonl(\.zst|\.zstd)?$/

export const ERR_MULTI_GENERATION = 'multi-generation-unsupported'

/** Which log file a session directory holds. Exactly one generation, or refuse. */
export function pickLogFile(names) {
  const matches = []
  for (const name of names) {
    const m = LOG_RE.exec(name)
    if (m === null) continue
    matches.push({ name, generation: Number(m[1]), compressed: m[2] !== undefined })
  }
  if (matches.length === 0) return null
  if (matches.length > 1) {
    const detail = matches.map((m) => m.name).join(', ')
    const error = new Error(`session directory holds more than one log generation: ${detail}`)
    error.code = ERR_MULTI_GENERATION
    throw error
  }
  return matches[0]
}

export function sessionLogPath(sessionDir, logFile) {
  return join(sessionDir, logFile.name)
}

/** The stored header object plus the raw first line. */
export async function readSessionHeader(sessionDir, logFile) {
  const file = sessionLogPath(sessionDir, logFile)
  const bytes = await readFile(file)
  const firstLine = logFile.compressed ? readFirstFrame(bytes).text.split('\n', 1)[0] : firstLineOfPlain(bytes)
  let parsed
  try {
    parsed = JSON.parse(firstLine)
  } catch (error) {
    throw new Error(`stored session header is not valid JSON (${file}): ${error.message}`)
  }
  return {
    header: parsed,
    firstLine,
    bytes,
    frameCount: logFile.compressed ? scanFrames(bytes).length : 0,
    bytesLength: bytes.length,
  }
}

function firstLineOfPlain(bytes) {
  const text = bytes.toString('utf8')
  const newline = text.indexOf('\n')
  return newline === -1 ? text : text.slice(0, newline)
}

/**
 * Rewrite `header.cwd` in place.
 *
 * Refuses unless the stored header really belongs to `expectedId` — a moved
 * directory plus a wrong id is how a session gets attached to the wrong record.
 */
export async function patchHeaderCwd(sessionDir, logFile, { expectedId, newCwd }) {
  const file = sessionLogPath(sessionDir, logFile)
  const stored = await readSessionHeader(sessionDir, logFile)
  if (expectedId !== undefined && stored.header?.id !== expectedId) {
    throw new Error(`refusing to patch ${basename(file)}: header id is ${String(stored.header?.id)}, expected ${expectedId}`)
  }
  const previousCwd = stored.header?.cwd
  if (typeof newCwd !== 'string' || newCwd.trim().length === 0) {
    throw new Error('patchHeaderCwd needs a non-empty newCwd')
  }

  const nextHeader = { ...stored.header, cwd: newCwd }
  const line = JSON.stringify(nextHeader)

  let nextBytes
  let evidence
  if (logFile.compressed && isZstd(stored.bytes)) {
    const patched = patchFirstLine(stored.bytes, () => line)
    nextBytes = patched.buffer
    evidence = {
      compressed: true,
      frameCountBefore: patched.framesBefore,
      frameCountAfter: patched.framesAfter,
      tailBytes: patched.tailBytes,
    }
  } else {
    const text = stored.bytes.toString('utf8')
    const newline = text.indexOf('\n')
    const rest = newline === -1 ? '' : text.slice(newline)
    nextBytes = Buffer.from(line + rest, 'utf8')
    evidence = { compressed: false, frameCountBefore: 0, frameCountAfter: 0, tailBytes: rest.length }
  }

  if (evidence.frameCountAfter !== evidence.frameCountBefore) {
    throw new Error('frame count changed while patching the header')
  }

  const temporary = `${file}.tmp-session-mover`
  await writeFile(temporary, nextBytes)
  await rename(temporary, file)

  const written = await readSessionHeader(sessionDir, logFile)
  if (written.header?.cwd !== newCwd) {
    throw new Error(`header patch did not stick: read back cwd ${String(written.header?.cwd)}`)
  }

  return {
    file,
    previousCwd,
    newCwd,
    bytesBefore: stored.bytesLength,
    bytesAfter: written.bytesLength,
    ...evidence,
  }
}
