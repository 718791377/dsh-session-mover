/**
 * UI state for the project switcher.
 *
 * This is a preference, not rescue data: it lives under
 * `<DSH_HOME>/session-mover/projects.json`, is excluded from backups, and can be
 * deleted at any time without losing a session. The only truth about a project's
 * name or path stays in the workspace registry.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const PROJECTS_VERSION = 1
export const MRU_LIMIT = 10

export function emptyProjectState() {
  return { version: PROJECTS_VERSION, activeProjectId: null, mru: [], updatedAt: null }
}

export function sanitizeProjectState(raw) {
  const base = emptyProjectState()
  if (raw === null || typeof raw !== 'object') return base
  const activeProjectId = typeof raw.activeProjectId === 'string' ? raw.activeProjectId : null
  const mru = Array.isArray(raw.mru)
    ? raw.mru
        .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.id === 'string')
        .map((entry) => ({ id: entry.id, at: typeof entry.at === 'string' ? entry.at : null }))
        .slice(0, MRU_LIMIT)
    : []
  return {
    version: PROJECTS_VERSION,
    activeProjectId,
    mru,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  }
}

/** Pure: point the state at `id` and bump it to the front of the MRU list. */
export function setActiveProject(state, id, now = new Date()) {
  const at = now.toISOString()
  const mru = [{ id, at }, ...state.mru.filter((entry) => entry.id !== id)].slice(0, MRU_LIMIT)
  return { ...state, activeProjectId: id, mru, updatedAt: at }
}

/** Drop ids that no longer exist in the registry, keep the order. */
export function pruneProjectState(state, knownIds) {
  const known = new Set(knownIds)
  const mru = state.mru.filter((entry) => known.has(entry.id))
  const activeProjectId = state.activeProjectId !== null && known.has(state.activeProjectId)
    ? state.activeProjectId
    : (mru[0]?.id ?? null)
  return { ...state, activeProjectId, mru }
}

export async function loadProjectState(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return sanitizeProjectState(parsed)
  } catch (error) {
    if (error.code === 'ENOENT') return emptyProjectState()
    return { ...emptyProjectState(), corrupt: true }
  }
}

export async function saveProjectState(file, state) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
  return file
}
