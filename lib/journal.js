/**
 * Write-ahead journal.
 *
 * The journal exists so that a crash between "I detached it" and "I attached
 * it" is recoverable by looking at the disk, not by memory. It is *not* the
 * recovery source for user data — that is the D-drive backup. Losing the whole
 * journal is explicitly survivable.
 */
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const JOURNAL_VERSION = 1

function journalPath(dir, id) {
  return join(dir, `${id}.json`)
}

async function writeAtomic(file, data) {
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
}

export async function startJournal(journalDir, { id, sessionId, source, target, live = false, now = new Date() }) {
  await mkdir(journalDir, { recursive: true })
  const journal = {
    version: JOURNAL_VERSION,
    id,
    sessionId,
    live,
    status: 'in-progress',
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    source,
    target,
    phase: 'planned',
    steps: [],
    evidence: {},
  }
  await writeAtomic(journalPath(journalDir, id), journal)
  return journal
}

export async function advance(journalDir, journal, phase, patch = {}) {
  const next = {
    ...journal,
    ...patch,
    phase,
    updatedAt: new Date().toISOString(),
    steps: [...journal.steps, { phase, at: new Date().toISOString(), detail: patch.detail ?? null }],
  }
  await writeAtomic(journalPath(journalDir, next.id), next)
  return next
}

export async function finish(journalDir, journal, status, patch = {}) {
  return advance(journalDir, journal, journal.phase, { ...patch, status, finishedAt: new Date().toISOString() })
}

export async function readJournal(journalDir, id) {
  try {
    return JSON.parse(await readFile(journalPath(journalDir, id), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export async function listJournals(journalDir, limit = 50) {
  let names
  try {
    names = await readdir(journalDir)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json') || name.endsWith('.tmp')) continue
    try {
      out.push(JSON.parse(await readFile(join(journalDir, name), 'utf8')))
    } catch {
      // A half-written journal is not a reason to fail the whole listing.
    }
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  return out.slice(0, limit)
}

/** Journals that never reached a terminal status — the work a restart may finish. */
export async function unfinishedJournals(journalDir) {
  return (await listJournals(journalDir, 200)).filter((j) => j?.status === 'in-progress')
}
