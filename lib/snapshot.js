/**
 * Global manifests of `<DSH_HOME>/sessions` and `<DSH_HOME>/storages`.
 *
 * The point is the "verified but empty" failure: a move can print success while
 * a *different* session lost half its bytes. So every real operation takes one
 * manifest before and one after, and any change that is not on the whitelist
 * freezes the run and asks a human.
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { isInside } from './config.js'

async function sha256File(file) {
  const hash = createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', resolve)
  })
  return hash.digest('hex')
}

async function walk(root, current, out, { hash }) {
  let entries
  try {
    entries = await readdir(current, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    const full = join(current, entry.name)
    if (entry.isDirectory()) {
      await walk(root, full, out, { hash })
      continue
    }
    if (!entry.isFile()) continue
    const info = await stat(full)
    out.set(relative(root, full).split(sep).join('/'), {
      size: info.size,
      mtimeMs: Math.trunc(info.mtimeMs),
      sha256: hash ? await sha256File(full) : null,
    })
  }
}

/** Every file under `roots`, keyed by `<rootName>/<relpath>`. */
export async function buildManifest(roots, { hash = true } = {}) {
  const files = new Map()
  for (const [name, root] of Object.entries(roots)) {
    const part = new Map()
    await walk(root, root, part, { hash })
    for (const [rel, info] of part) files.set(`${name}/${rel}`, info)
  }
  return { at: Date.now(), hash, files }
}

export function manifestSummary(manifest) {
  let bytes = 0
  for (const info of manifest.files.values()) bytes += info.size
  return { at: manifest.at, files: manifest.files.size, bytes, hashed: manifest.hash }
}

/**
 * Compare two manifests.
 *
 * `allow` entries are `{ prefix, why }`; a path is covered when it starts with
 * the prefix. Everything else that appeared, disappeared or changed size is
 * reported as unexpected and must stop the run.
 */
export function diffManifests(before, after, { allow = [] } = {}) {
  const added = []
  const removed = []
  const changed = []
  for (const [path, info] of after.files) {
    const previous = before.files.get(path)
    if (previous === undefined) {
      added.push(path)
      continue
    }
    const differs = previous.size !== info.size || (before.hash && after.hash && previous.sha256 !== info.sha256)
    if (differs) changed.push(path)
  }
  for (const path of before.files.keys()) {
    if (!after.files.has(path)) removed.push(path)
  }
  const covered = (path) => allow.some((rule) => path.startsWith(rule.prefix))
  const unexpected = [
    ...added.map((path) => ({ kind: 'added', path })),
    ...removed.map((path) => ({ kind: 'removed', path })),
    ...changed.map((path) => ({ kind: 'changed', path })),
  ].filter((entry) => !covered(entry.path))
  return {
    added,
    removed,
    changed,
    unexpected,
    ok: unexpected.length === 0,
  }
}

/** Convenience for tests and tools: is `path` under one of `roots`? */
export function coveredBy(path, roots) {
  return roots.some((root) => isInside(path, root))
}
