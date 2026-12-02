/**
 * Host half.
 *
 * Responsibilities, in order of importance:
 *   1. never break the host: `apply()` does no heavy work and every failure is
 *      caught and reported through /health instead of thrown;
 *   2. expose the read-only facts the client needs (workspaces, session rows,
 *      health, guards);
 *   3. expose the two write verbs (`move`, `rollback`) and the pending queue.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createBackup, listBackups, verifyBackup } from './lib/backup.js'
import { createPaths, loadConfig } from './lib/config.js'
import { detect, beat, release } from './lib/instances.js'
import { advance, finish, listJournals, readJournal, unfinishedJournals } from './lib/journal.js'
import { drainPending, gatherFacts, moveSession, preflightOnly, rollbackMove } from './lib/mover.js'
import { clearPending, listPending } from './lib/pending.js'
import { loadProjectState, saveProjectState, setActiveProject, pruneProjectState } from './lib/projects.js'
import { runPreflight } from './lib/preflight.js'
import { checkVersion, recordBoot } from './lib/version-sentinel.js'
import { checkDomainHealth, describeWorkspace, readWorkspaceState } from './lib/workspace-state.js'
import { checkStopFile, writeMarker } from './lib/guard.js'

export const name = 'dsh-session-mover'
export const inject = ['connection', 'workspaceRegistry']

const ROUTE = '/api/session-mover'
const NAME = 'dsh-session-mover'

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/** Adapter over the workspace registry, tolerant of members we only probe for. */
export function createRegistryAdapter(ctx) {
  const registry = ctx.workspaceRegistry
  const available = registry !== undefined && registry !== null && typeof registry.get === 'function'

  const entity = (id) => {
    if (!available) return null
    try {
      return registry.get(id) ?? null
    } catch {
      return null
    }
  }

  return {
    available,
    get: entity,
    list() {
      if (!available || typeof registry.list !== 'function') return []
      try {
        return registry.list()
      } catch {
        return []
      }
    },
    async detach(workspaceId, sessionId) {
      const target = entity(workspaceId)
      if (target === null || typeof target.detachSession !== 'function') {
        throw new Error(`cannot detach ${sessionId}: workspace ${workspaceId} is not reachable`)
      }
      await target.detachSession(sessionId)
    },
    async attach(workspaceId, sessionId) {
      const target = entity(workspaceId)
      if (target === null || typeof target.attachSession !== 'function') {
        throw new Error(`cannot attach ${sessionId}: workspace ${workspaceId} is not reachable`)
      }
      await target.attachSession(sessionId)
    },
    indexHeader: typeof registry?.indexHeader === 'function' ? (header) => registry.indexHeader(header) : undefined,
    readHeader: typeof registry?.readSessionHeader === 'function' ? (id) => registry.readSessionHeader(id) : undefined,
  }
}

function liveSessionIds(ctx) {
  const ids = new Set()
  try {
    const sessions = ctx.get?.('sessions') ?? ctx.sessions
    if (sessions !== undefined && sessions !== null && typeof sessions.list === 'function') {
      for (const session of sessions.list()) {
        if (typeof session?.id === 'string') ids.add(session.id)
      }
    }
  } catch {
    // live detection is a convenience; the preflight still protects the writes
  }
  return ids
}

export async function apply(ctx) {
  const state = {
    ready: false,
    paths: null,
    config: null,
    registry: null,
    health: { status: 'booting', reasons: [] },
  }

  const safe = async (verb, handler) => {
    try {
      return await handler()
    } catch (error) {
      ctx.logger?.warn?.(`${NAME}: ${verb} failed: ${error?.stack ?? error}`)
      return json({ ok: false, error: String(error?.message ?? error) }, 200)
    }
  }

  const ensure = async () => {
    if (state.ready) return
    const paths = createPaths({})
    const config = await loadConfig(paths)
    state.paths = paths
    state.config = config
    state.registry = createRegistryAdapter(ctx)
    state.ready = true
  }

  const route = (method, handler) => ({
    path: `${ROUTE}/${method}`,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: (request) =>
      (async () => {
        try {
          await ensure()
          const body = request.method === 'POST' ? await readJson(request) : {}
          return await safe(method, () => handler(body, request))
        } catch (error) {
          return json({ ok: false, error: String(error?.message ?? error) }, 200)
        }
      })(),
  })

  const routes = [
    route('health', async () => json(await buildHealth(state, ctx))),
    route('state', async () => json(await readState(state))),
    route('preflight', async (body) =>
      json(
        await preflightOnly({
          paths: state.paths,
          config: state.config,
          registry: state.registry,
          sessionId: requireString(body.sessionId, 'sessionId'),
          targetWorkspaceId: requireString(body.targetWorkspaceId, 'targetWorkspaceId'),
          liveSessionIds: liveSessionIds(ctx),
        }),
      ),
    ),
    route('move', async (body) =>
      json(
        await moveSession({
          paths: state.paths,
          config: state.config,
          registry: state.registry,
          sessionId: requireString(body.sessionId, 'sessionId'),
          targetWorkspaceId: requireString(body.targetWorkspaceId, 'targetWorkspaceId'),
          dryRun: body.dryRun === true,
          liveSessionIds: liveSessionIds(ctx),
          logger: ctx.logger,
        }),
      ),
    ),
    route('rollback', async (body) => {
      const jobId = requireString(body.jobId, 'jobId')
      const journal = await readJournal(state.paths.journalDir, jobId)
      const record = journal?.evidence?.rollback ?? body.record
      if (record === undefined || record === null) {
        return json({ ok: false, error: 'no rollback record for this job' }, 200)
      }
      return json(await rollbackMove({ paths: state.paths, registry: state.registry, record }))
    }),
    route('pending', async () => json({ ok: true, items: await listPending(state.paths.pendingDir) })),
    route('pending-drain', async () =>
      json({
        ok: true,
        results: await drainPending({
          paths: state.paths,
          move: (entry) =>
            moveSession({
              paths: state.paths,
              config: state.config,
              registry: state.registry,
              sessionId: entry.sessionId,
              targetWorkspaceId: entry.targetWorkspaceId,
              liveSessionIds: liveSessionIds(ctx),
              logger: ctx.logger,
            }),
          pendingList: await listPending(state.paths.pendingDir),
        }),
      }),
    ),
    route('backups', async () => {
      const { backupLibrarySize } = await import('./lib/backup.js')
      return json({
        ok: true,
        items: await listBackups(state.config.backupRoot),
        size: await backupLibrarySize(state.config.backupRoot),
      })
    }),
    route('verify-restore', async (body) => json(await verifyBackup(join(state.config.backupRoot, requireString(body.backupId, 'backupId'))))),
    route('projects', async (body) => {
      if (body.setActive === true) {
        const next = setActiveProject(await loadProjectState(state.paths.projectsFile), requireString(body.workspaceId, 'workspaceId'))
        await saveProjectState(state.paths.projectsFile, next)
        return json({ ok: true, projects: next })
      }
      if (body.prune === true) {
        const ws = await readWorkspaceState(state.paths.workspaceJson).catch(() => null)
        const known = ws === null ? [] : [...ws.byId.keys()]
        const pruned = pruneProjectState(await loadProjectState(state.paths.projectsFile), known)
        await saveProjectState(state.paths.projectsFile, pruned)
        return json({ ok: true, projects: pruned })
      }
      const current = await loadProjectState(state.paths.projectsFile)
      return json({ ok: true, projects: current })
    }),
    route('journals', async () => json({ ok: true, journals: await listJournals(state.paths.journalDir) })),
  ]

  // Registration is isolated: one bad route must not take the host down.
  try {
    if (ctx.connection?.fetch?.register === undefined) {
      state.health = { status: 'degraded', reasons: ['connection.fetch.register is unavailable'] }
      ctx.logger?.warn?.(`${NAME}: connection.fetch.register is unavailable, plugin is idle`)
      return
    }
    const disposers = []
    for (const spec of routes) {
      try {
        const dispose = ctx.connection.fetch.register(spec)
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (error) {
        ctx.logger?.warn?.(`${NAME}: route ${spec.path} failed to register: ${error?.message ?? error}`)
      }
    }
    ctx.effect?.(() => () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* already gone */
        }
      }
    })
  } catch (error) {
    state.health = { status: 'degraded', reasons: [String(error?.message ?? error)] }
    ctx.logger?.warn?.(`${NAME}: route registration failed: ${error?.stack ?? error}`)
    return
  }

  // Side work, all optional and all guarded.
  let heartbeat = null
  try {
    await ensure()
    const first = async () => {
      try {
        const instance = await detect(state.paths.instancesDir)
        if (instance.status !== 'ok') {
          state.health = { ...state.health, status: 'readonly', reasons: [...(state.health.reasons ?? []), 'multi-instance'] }
          return
        }
        await beat(state.paths.instancesDir, { plugin: NAME })
        const version = await checkVersion(state.paths.logsDir, { fileVersion: process.versions.electron ?? null })
        if (version.status === 'version-changed') {
          state.health = { ...state.health, status: 'readonly', reasons: [...(state.health.reasons ?? []), 'version-changed'] }
        }
        await recordBoot(state.paths.logsDir, { fileVersion: process.versions.electron ?? null, version: version.status })
        const pending = await listPending(state.paths.pendingDir)
        if (pending.length > 0) {
          const results = await drainPending({
            paths: state.paths,
            pendingList: pending,
            move: (entry) =>
              moveSession({
                paths: state.paths,
                config: state.config,
                registry: state.registry,
                sessionId: entry.sessionId,
                targetWorkspaceId: entry.targetWorkspaceId,
                liveSessionIds: liveSessionIds(ctx),
                logger: ctx.logger,
              }),
          })
          for (const entry of pending) await clearPending(state.paths.pendingDir, entry.sessionId)
          ctx.logger?.info?.(`${NAME}: drained ${results.length} pending move(s)`)
        }
        if (state.health.status === 'booting') state.health = { status: 'ok', reasons: [] }
      } catch (error) {
        ctx.logger?.warn?.(`${NAME}: startup probe failed: ${error?.message ?? error}`)
        state.health = { status: 'degraded', reasons: [String(error?.message ?? error)] }
      }
    }
    heartbeat = setInterval(() => {
      beat(state.paths.instancesDir, { plugin: NAME }).catch(() => {})
    }, 30_000)
    heartbeat.unref?.()
    void first()
  } catch (error) {
    ctx.logger?.warn?.(`${NAME}: startup probe failed: ${error?.message ?? error}`)
  }

  ctx.effect?.(() => () => {
    if (heartbeat !== null) clearInterval(heartbeat)
    try {
      if (state.ready) release(state.paths.instancesDir, { plugin: NAME })
    } catch {
      /* nothing to release */
    }
  })
}

async function readJson(request) {
  try {
    const text = await request.text()
    if (typeof text !== 'string' || text.trim() === '') return {}
    const parsed = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? parsed : {}
  } catch {
    return {}
  }
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new Error(`${field} is required`), { code: 'invalid-argument' })
  }
  return value
}

async function readState(state) {
  const ws = await readWorkspaceState(state.paths.workspaceJson).catch(() => null)
  const health = ws === null ? { ok: false, problems: ['workspace.json is unreadable'] } : checkDomainHealth(ws)
  const workspaces = ws === null ? [] : [...ws.byId.values()].map((record) => describeWorkspace(record, { includeSessionIds: true }))
  return {
    ok: true,
    health,
    workspaces,
    archivedSessionIds: ws?.archivedSessionIds ?? [],
    pinnedSessionIds: ws?.pinnedSessionIds ?? [],
    journals: await unfinishedJournals(state.paths.journalDir),
    pending: await listPending(state.paths.pendingDir),
    backups: await listBackups(state.config.backupRoot),
  }
}

async function buildHealth(state, ctx) {
  const reasons = []
  let guards = { backupOnSeparateVolume: null, stopFilePresent: false, writeWhitelist: [], recursiveDeleteFound: false }
  let domain = { ok: null, problems: [] }
  let backups = { count: 0, bytes: 0 }
  try {
    const ws = await readWorkspaceState(state.paths.workspaceJson).catch(() => null)
    domain = ws === null ? { ok: false, problems: ['workspace.json is unreadable'] } : checkDomainHealth(ws)
    if (domain.ok === false) reasons.push('domain-unhealthy')
  } catch (error) {
    reasons.push(`workspace-state: ${String(error?.message ?? error)}`)
  }
  try {
    const { assertSeparateVolume } = await import('./lib/backup.js')
    await assertSeparateVolume({ backupRoot: state.config.backupRoot, dshHome: state.paths.dshHome })
    guards.backupOnSeparateVolume = true
  } catch (error) {
    guards.backupOnSeparateVolume = false
    reasons.push('backup-on-data-volume')
  }
  try {
    const stop = await checkStopFile(state.config.stopFile)
    guards.stopFilePresent = stop.present === true
    if (stop.present === true) reasons.push('stopFilePresent')
  } catch {
    /* keep the previous value */
  }
  const pending = await safeList(() => listPending(state.paths.pendingDir))
  const unfinished = await safeList(() => unfinishedJournals(state.paths.journalDir))
  const backupsList = await safeList(() => listBackups(state.config.backupRoot))
  backups = { count: backupsList.length, bytes: backupsList.reduce((sum, item) => sum + (item.bytes ?? 0), 0) }
  if (pending.length > 0) reasons.push('pending-moves')
  if (unfinished.length > 0) reasons.push('unfinished-journal')

  const status = reasons.length === 0 ? 'ok' : state.health.status === 'readonly' ? 'readonly' : 'degraded'
  return {
    status,
    reasons: [...new Set([...(state.health.reasons ?? []), ...reasons])],
    registry: { available: state.registry?.available === true },
    guards,
    domain,
    pending: pending.length,
    unfinishedJournals: unfinished.length,
    backups,
    projects: { keyVersion: 1 },
    version: { plugin: '0.1.0' },
    checkedAt: new Date().toISOString(),
  }
}

async function safeList(run) {
  try {
    const value = await run()
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

export { createPaths, existsSync, advance, finish }
