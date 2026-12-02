/**
 * Pending moves.
 *
 * A live session's write path is pinned to the old cwd for the rest of the
 * process: the JSONL writer recomputes `logPath(header.cwd)` on every batch, so
 * renaming the directory under it turns the next turn into ENOENT. The honest
 * answer is to queue the move and finish it on the next host start.
 */
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

function pendingPath(dir, sessionId) {
  return join(dir, `${sessionId}.json`)
}

export async function stagePending(pendingDir, entry) {
  await mkdir(pendingDir, { recursive: true })
  const file = pendingPath(pendingDir, entry.sessionId)
  const data = {
    version: 1,
    requestedAt: new Date().toISOString(),
    ...entry,
  }
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
  return { file, entry: data }
}

export async function listPending(pendingDir) {
  let names
  try {
    names = await readdir(pendingDir)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      out.push(JSON.parse(await readFile(join(pendingDir, name), 'utf8')))
    } catch {
      // Broken queue entries are reported by count, never silently "fixed".
    }
  }
  out.sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt)))
  return out
}

export async function clearPending(pendingDir, sessionId) {
  try {
    await unlink(pendingPath(pendingDir, sessionId))
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}
