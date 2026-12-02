/**
 * Multi-instance detection by heartbeat.
 *
 * The Electron shell has its own single-instance lock, but that lock is bound to
 * Electron's userData directory and says nothing about DSH_HOME. A second host
 * started from a terminal, or a second desktop instance with a different
 * `--user-data-dir`, can share one DSH_HOME — and `dsh-storage-json` writes whole
 * files with last-write-wins and no lock at all. So each host writes a heartbeat
 * and any host that sees another live pid goes read-only.
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const HEARTBEAT_MS = 30_000
export const STALE_MS = 90_000

export function instancePath(dir, pid = process.pid) {
  return join(dir, `${pid}.json`)
}

export async function beat(dir, { pid = process.pid, now = new Date(), extra = {} } = {}) {
  await mkdir(dir, { recursive: true })
  const file = instancePath(dir, pid)
  const data = { version: 1, pid, beatAt: now.toISOString(), ...extra }
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
  return { file, data }
}

export async function readInstances(dir) {
  let names
  try {
    names = await readdir(dir)
  } catch (error) {
    if (error.code === 'ENOENT') return []
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const parsed = JSON.parse(await readFile(join(dir, name), 'utf8'))
      if (Number.isInteger(parsed?.pid)) out.push(parsed)
    } catch {
      // ignore half-written heartbeats
    }
  }
  return out
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/**
 * @returns {{status:'ok'|'multi-instance', others:Array, live:Array}}
 * `multi-instance` when another pid is both alive and recent; a dead pid's stale
 * file is not a reason to lock the user out.
 */
export async function detect(dir, { pid = process.pid, now = Date.now(), staleMs = STALE_MS } = {}) {
  const all = await readInstances(dir)
  const others = all.filter((entry) => entry.pid !== pid)
  const live = others.filter((entry) => {
    const beatAt = Date.parse(String(entry.beatAt ?? ''))
    return alive(entry.pid) && Number.isFinite(beatAt) && now - beatAt < staleMs
  })
  return { status: live.length === 0 ? 'ok' : 'multi-instance', others, live }
}

export async function release(dir, pid = process.pid) {
  try {
    await rm(instancePath(dir, pid), { force: true })
    return true
  } catch {
    return false
  }
}
