/**
 * Read-only view of `<DSH_HOME>/storages/workspace.json`.
 *
 * This plugin NEVER writes that file. It is the workspace domain's own storage;
 * the only supported way to change ownership is the registry service
 * (`attachSession` / `detachSession`), which persists through the domain. We
 * read the file to know what exists, and to run the E1 invariant.
 */
import { readFile } from 'node:fs/promises'

export const ERR_DOMAIN_UNHEALTHY = 'domain-unhealthy'

function asArray(value) {
  return Array.isArray(value) ? value : []
}

/** Parse the stored document. Throws `domain-unhealthy` on the shapes we need. */
export function parseWorkspaceState(text) {
  let doc
  try {
    doc = JSON.parse(text)
  } catch (error) {
    const wrapped = new Error(`workspace.json is not valid JSON: ${error.message}`)
    wrapped.code = ERR_DOMAIN_UNHEALTHY
    throw wrapped
  }
  const global = doc?.global
  const tables = doc?.tables
  const workspaces = tables?.workspaces
  if (global === null || typeof global !== 'object' || workspaces === null || typeof workspaces !== 'object') {
    const error = new Error('workspace.json is missing global/tables.workspaces')
    error.code = ERR_DOMAIN_UNHEALTHY
    throw error
  }
  const entries = Object.entries(workspaces)
    .map(([id, record]) => ({
      id,
      title: typeof record?.title === 'string' ? record.title : '',
      path: typeof record?.path === 'string' ? record.path : '',
      sessionIds: asArray(record?.sessionIds).filter((s) => typeof s === 'string'),
      archivedSessionIds: asArray(record?.archivedSessionIds).filter((s) => typeof s === 'string'),
    }))
    .filter((w) => w.path.length > 0)

  const workspaceIds = asArray(global.workspaceIds).filter((s) => typeof s === 'string')
  return {
    initialized: global.initialized === true,
    defaultWorkspaceId: typeof global.defaultWorkspaceId === 'string' ? global.defaultWorkspaceId : null,
    workspaceIds,
    order: workspaceIds,
    archivedSessionIds: asArray(global.archivedSessionIds).filter((s) => typeof s === 'string'),
    pinnedSessionIds: asArray(global.pinnedSessionIds).filter((s) => typeof s === 'string'),
    workspaces: entries,
    byId: new Map(entries.map((w) => [w.id, w])),
  }
}

export async function readWorkspaceState(path) {
  const text = await readFile(path, 'utf8')
  return parseWorkspaceState(text)
}

/**
 * The E1 invariant: a default workspace id that is not in the table means the
 * domain is already inconsistent, and any move would write onto a broken base.
 * `validateStoredState` in the kernel does NOT check this, so we do.
 */
export function checkDomainHealth(state) {
  const problems = []
  if (state.defaultWorkspaceId !== null && !state.byId.has(state.defaultWorkspaceId)) {
    problems.push(`defaultWorkspaceId "${state.defaultWorkspaceId}" is absent from tables.workspaces`)
  }
  const seen = new Set()
  for (const workspace of state.workspaces) {
    for (const id of workspace.sessionIds) {
      if (seen.has(id)) problems.push(`session "${id}" is accounted by more than one workspace`)
      seen.add(id)
    }
  }
  for (const id of state.order) {
    if (!state.byId.has(id)) problems.push(`workspace "${id}" is in global.workspaceIds but absent from tables.workspaces`)
  }
  return { ok: problems.length === 0, problems }
}

/** Where a session currently lives, according to the stored state. */
export function findOwner(state, sessionId) {
  for (const workspace of state.workspaces) {
    if (workspace.sessionIds.includes(sessionId)) return workspace
  }
  return null
}

export function describeWorkspace(workspace, { archivedIds = new Set(), includeSessionIds = false } = {}) {
  const visible = workspace.sessionIds.filter((id) => !archivedIds.has(id))
  const summary = {
    id: workspace.id,
    title: workspace.title,
    path: workspace.path,
    sessionCount: workspace.sessionIds.length,
    visibleSessionCount: visible.length,
  }
  if (includeSessionIds) summary.sessionIds = [...workspace.sessionIds]
  return summary
}
