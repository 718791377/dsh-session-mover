/**
 * Guard rails that run before any byte is written.
 *
 * Three rules, all of them hard:
 *   1. a STOP file on the backup volume freezes all writes (no UI needed);
 *   2. writes are only allowed under the whitelisted roots;
 *   3. nothing is ever deleted recursively — deletion means "rename into trash".
 */
import { copyFile, mkdir, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join, basename } from 'node:path'
import { isInside } from './config.js'

export const ERR_OUTSIDE_WHITELIST = 'path-outside-whitelist'
export const ERR_STOPPED = 'stopped'

export async function checkStopFile(stopFile) {
  try {
    const info = await stat(stopFile)
    return { present: true, path: stopFile, size: info.size }
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false, path: stopFile }
    return { present: false, path: stopFile, unreadable: String(error.code ?? error.message) }
  }
}

export async function assertNotStopped(stopFile) {
  const stop = await checkStopFile(stopFile)
  if (stop.present) {
    const error = new Error(`STOP file is present at ${stopFile}; the mover refuses to write`)
    error.code = ERR_STOPPED
    throw error
  }
  return stop
}

export function assertWritablePath(target, whitelist) {
  for (const root of whitelist) {
    if (isInside(target, root)) return true
  }
  const error = new Error(`refusing to write outside the whitelist: ${target}`)
  error.code = ERR_OUTSIDE_WHITELIST
  throw error
}

/** Keep the ORIGINAL bytes: copy first, then (only on the same volume) rename. */
export async function trashMove(trashDir, source, label) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const destination = join(trashDir, `${stamp}-${label}`)
  await mkdir(trashDir, { recursive: true })
  const info = await stat(source)
  if (info.isDirectory()) {
    await mkdir(destination, { recursive: true })
    throw new Error(`trashMove does not take directories (${source}); move archives as a whole with a backup instead`)
  }
  await copyFile(source, destination)
  try {
    await rename(source, `${source}.moved-session-mover`)
  } catch (error) {
    if (error.code !== 'EXDEV' && error.code !== 'EPERM') throw error
    // Cross-volume or locked: leave the original in place and say so.
    return { destination, removed: false, reason: String(error.code) }
  }
  return { destination, removed: true }
}

export async function writeMarker(file, text) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, text, 'utf8')
  return file
}

/** Human-facing label for a path inside a backup: keeps it one directory deep. */
export function labelFor(path, fallback = 'item') {
  const name = basename(path)
  return name.length > 0 ? name : fallback
}
