/**
 * The move itself.
 *
 * Sequence (规划-v1.3 §4.1), with the commit point marked:
 *
 *   preflight -> snapshot(before) -> backup -> journal
 *     -> detach from source            (ownership only, reversible)
 *     -> patch the first-frame header  (COMMIT POINT: from here we roll forward)
 *     -> rename the session directory
 *     -> re-index the header in the live registry
 *     -> attach to the target
 *     -> patch the projection cache
 *     -> snapshot(after) + global diff + verify
 *
 * Nothing here deletes data. The only destructive-looking step is a directory
 * rename, and its inverse is another rename.
 */
import { mkdir, readdir, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createBackup, assertSeparateVolume } from './backup.js'
import { isInside } from './config.js'
import { writeWhitelist } from './config.js'
import { assertNotStopped, assertWritablePath } from './guard.js'
import { advance, finish, readJournal, startJournal } from './journal.js'
import { stagePending } from './pending.js'
import { projectKey } from './project-key.js'
import { patchProjcache, projcachePath } from './projcache.js'
import { runPreflight } from './preflight.js'
import { patchHeaderCwd, pickLogFile, readSessionHeader } from './session-log.js'
import { buildManifest, diffManifests } from './snapshot.js'
import { checkDomainHealth, findOwner, readWorkspaceState } from './workspace-state.js'

function id() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  return `move-${stamp}-${Math.random().toString(36).slice(2, 8)}`
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

function projection(entity) {
  if (entity === null || entity === undefined) return null
  return {
    id: entity.id,
    title: typeof entity.title === 'string' ? entity.title : '',
    path: typeof entity.path === 'string' ? entity.path : '',
    sessionIds: Array.isArray(entity.sessionIds) ? [...entity.sessionIds] : [],
  }
}

/** Gathers everything preflight needs. Exported for the health route and tests. */
export async function gatherFacts({
  paths,
  config,
  registry,
  sessionId,
  targetWorkspaceId,
  liveSessionIds = new Set(),
  now = () => new Date(),
}) {
  const state = await readWorkspaceState(paths.workspaceJson).catch((error) => ({ readError: error }))
  const domainHealth = state.readError ? { ok: false, problems: [state.readError.message] } : checkDomainHealth(state)

  // `registry.get()` is async on the real host: always await it, or the
  // projection silently becomes `{ path: '' }` and every path check fails.
  const storedOwner = state.readError ? null : findOwner(state, sessionId)
  const ownerEntity = storedOwner === null ? null : await (registry?.get?.(storedOwner.id) ?? storedOwner)
  const owner = projection(ownerEntity ?? storedOwner)
  const targetEntity = await (registry?.get?.(targetWorkspaceId) ?? state.byId?.get?.(targetWorkspaceId) ?? null)
  const target = projection(targetEntity)

  const sourceKeyDir = owner === null ? null : join(paths.sessionsRoot, projectKey(owner.path))
  const sessionDir = sourceKeyDir === null ? null : join(sourceKeyDir, sessionId)
  const sessionDirExists = sessionDir !== null && (await isDirectory(sessionDir))

  let logFile = null
  let logProblem = null
  if (sessionDirExists) {
    try {
      logFile = pickLogFile(await readdir(sessionDir))
      if (logFile === null) logProblem = 'no session.v*.jsonl[.zst] in the session directory'
    } catch (error) {
      logProblem = error.message
    }
  } else {
    logProblem = `session directory not found: ${String(sessionDir)}`
  }

  let header = null
  let headerError = null
  if (logFile !== null) {
    try {
      header = (await readSessionHeader(sessionDir, logFile)).header
    } catch (error) {
      headerError = error.message
    }
  }
  if (header === null && registry?.readHeader !== undefined) {
    header = await registry.readHeader(sessionId).catch(() => null)
  }

  let projcacheCwd = null
  try {
    const raw = JSON.parse(await readFileSafe(projcachePath(paths.projcacheRoot, sessionId)))
    projcacheCwd = typeof raw?.record?.identity?.cwd === 'string' ? raw.record.identity.cwd : null
  } catch {
    projcacheCwd = null
  }

  let backupVolume
  try {
    const volumes = await assertSeparateVolume({ backupRoot: config.backupRoot, dshHome: paths.dshHome })
    backupVolume = { ok: true, detail: `${volumes.backupVolume} != ${volumes.homeVolume}` }
  } catch (error) {
    backupVolume = { ok: false, detail: error.message }
  }

  const archived = state.readError ? false : state.archivedSessionIds.includes(sessionId)
  const targetDirExists = target !== null && (await isDirectory(target.path))

  return {
    state,
    domainHealth,
    source: owner,
    target,
    targetWorkspaceId,
    sessionId,
    sessionDir,
    sourceKeyDir,
    sessionDirExists,
    logFile,
    logProblem,
    header,
    headerError,
    archived,
    isLive: liveSessionIds.has(sessionId),
    registryAvailable: registry?.available === true,
    backupVolume,
    projcacheCwd,
    cwdMatchesOwner: header !== null && owner !== null && typeof header.cwd === 'string'
      ? samePath(header.cwd, owner.path)
      : false,
    targetDirExists,
    stopFile: { present: false, path: config.stopFile },
  }
}

async function readFileSafe(file) {
  const { readFile } = await import('node:fs/promises')
  return readFile(file, 'utf8')
}

function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const norm = (value) => value.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase()
  return norm(a) === norm(b)
}

export async function preflightOnly(options) {
  const facts = await gatherFacts(options)
  facts.stopFile = await stopState(options.config)
  return { facts, preflight: runPreflight(facts) }
}

async function stopState(config) {
  try {
    const { checkStopFile } = await import('./guard.js')
    return await checkStopFile(config.stopFile)
  } catch {
    return { present: false, path: config.stopFile }
  }
}

/**
 * Run one move. Returns a result document; it never throws for "expected" refusals.
 */
export async function moveSession(options) {
  const {
    paths,
    config,
    registry,
    sessionId,
    targetWorkspaceId,
    logger = console,
    now = () => new Date(),
    dryRun = false,
    liveSessionIds = new Set(),
    // Injection point for tests: the real one writes to another volume and
    // verifies by reading back. Tests must not write to C:, so they pass a stub.
    takeBackup = createBackup,
  } = options

  const facts = await gatherFacts({ paths, config, registry, sessionId, targetWorkspaceId, liveSessionIds, now })
  facts.stopFile = await stopState(config)
  const preflight = runPreflight(facts)

  if (!preflight.ok) {
    return { status: 'refused', reason: preflight.fatal[0]?.id ?? 'preflight', preflight }
  }
  if (dryRun) {
    return { status: 'dry-run', preflight, facts: summarizeFacts(facts) }
  }
  if (preflight.queueOnly) {
    const staged = await stagePending(paths.pendingDir, {
      sessionId,
      targetWorkspaceId,
      sourceWorkspaceId: facts.source?.id ?? null,
      sourcePath: facts.source?.path ?? null,
      targetPath: facts.target?.path ?? null,
      reason: 'session is live in this host',
    })
    return { status: 'queued', preflight, pending: staged.file }
  }

  const whitelist = writeWhitelist(paths)
  await assertNotStopped(config.stopFile)

  const jobId = id()
  const sourceKeyDir = facts.sourceKeyDir
  const targetKeyDir = join(paths.sessionsRoot, projectKey(facts.target.path))
  assertWritablePath(join(targetKeyDir, sessionId), whitelist)
  assertWritablePath(paths.journalDir, whitelist)

  let journal = await startJournal(paths.journalDir, {
    id: jobId,
    sessionId,
    now: now(),
    source: { workspaceId: facts.source.id, path: facts.source.path, keyDir: sourceKeyDir },
    target: { workspaceId: facts.target.id, path: facts.target.path, keyDir: targetKeyDir },
  })

  const result = {
    status: 'failed',
    jobId,
    preflight,
    journal,
    backup: null,
    steps: [],
    evidence: {},
    rollback: null,
  }

  const snapshotBefore = await buildManifest({ sessions: paths.sessionsRoot, storages: paths.storagesRoot })
  const backup = await takeBackup({
    backupRoot: config.backupRoot,
    dshHome: paths.dshHome,
    sessionId,
    sessionDir: facts.sessionDir,
    projcacheFile: projcachePath(paths.projcacheRoot, sessionId),
    workspaceJsonFile: paths.workspaceJson,
    reason: 'session-move',
    now: now(),
    meta: {
      sessionDir: facts.sessionDir,
      projcacheFile: projcachePath(paths.projcacheRoot, sessionId),
      sourceWorkspaceId: facts.source.id,
      targetWorkspaceId: facts.target.id,
    },
  })
  result.backup = { id: backup.id, dir: backup.dir, files: backup.files, bytes: backup.bytes, verification: backup.verification }
  if (!backup.verification.ok) {
    journal = await finish(paths.journalDir, journal, 'refused', { detail: 'backup verification failed' })
    return { ...result, status: 'refused', reason: 'backup-verify', journal }
  }

  const rollbackRecord = {
    jobId,
    sessionId,
    sourceWorkspaceId: facts.source.id,
    targetWorkspaceId: facts.target.id,
    sourceKeyDir,
    targetKeyDir,
    previousCwd: facts.header?.cwd ?? facts.source.path,
    newCwd: facts.target.path,
    renamed: false,
    detached: false,
    attached: false,
    headerPatched: false,
  }

  try {
    journal = await advance(paths.journalDir, journal, 'detached', { evidence: { backup: backup.dir } })
    if (registry?.available !== true) {
      throw Object.assign(new Error('workspace registry is not reachable from this plugin'), { code: 'registry-unavailable' })
    }

    await registry.detach(facts.source.id, sessionId)
    rollbackRecord.detached = true
    result.steps.push({ step: 'detach', ok: true })

    journal = await advance(paths.journalDir, journal, 'header-patched')
    const headerEvidence = await patchHeaderCwd(facts.sessionDir, facts.logFile, {
      expectedId: sessionId,
      newCwd: facts.target.path,
    })
    rollbackRecord.headerPatched = true
    result.evidence.header = headerEvidence
    result.steps.push({ step: 'header', ok: true })

    journal = await advance(paths.journalDir, journal, 'renamed')
    await mkdir(targetKeyDir, { recursive: true })
    const newSessionDir = join(targetKeyDir, sessionId)
    await rename(facts.sessionDir, newSessionDir)
    rollbackRecord.renamed = true
    result.evidence.sessionDir = newSessionDir
    result.steps.push({ step: 'rename', ok: true })

    journal = await advance(paths.journalDir, journal, 'indexed')
    if (typeof registry.indexHeader === 'function') {
      await registry.indexHeader({ ...facts.header, cwd: facts.target.path })
    }
    result.steps.push({ step: 'indexHeader', ok: true })

    journal = await advance(paths.journalDir, journal, 'attached')
    await registry.attach(facts.target.id, sessionId)
    rollbackRecord.attached = true
    result.steps.push({ step: 'attach', ok: true })

    journal = await advance(paths.journalDir, journal, 'projcache')
    const projcache = await patchProjcache(paths.projcacheRoot, sessionId, {
      fromCwd: facts.source.path,
      toCwd: facts.target.path,
    })
    result.evidence.projcache = projcache
    result.steps.push({ step: 'projcache', ok: projcache.status !== 'failed' })

    journal = await advance(paths.journalDir, journal, 'verifying')
    const snapshotAfter = await buildManifest({ sessions: paths.sessionsRoot, storages: paths.storagesRoot })
    const diff = diffManifests(snapshotBefore, snapshotAfter, {
      allow: [
        { prefix: `sessions/${projectKey(facts.source.path)}/${sessionId}`, why: 'source session directory (renamed away)' },
        { prefix: `sessions/${projectKey(facts.target.path)}/${sessionId}`, why: 'target session directory (renamed in)' },
        { prefix: `storages/session_projcache/sessions/${sessionId}.json`, why: 'projection cache rewritten' },
        { prefix: 'storages/workspace.json', why: 'ownership record changed by the registry' },
      ],
    })
    result.evidence.diff = { ok: diff.ok, unexpected: diff.unexpected, added: diff.added.length, removed: diff.removed.length, changed: diff.changed.length }

    // `registry.get()` may be async (the real adapter builds entities lazily).
    const ownership = await registry.get(facts.target.id)
    const ownedByTarget = Array.isArray(ownership?.sessionIds) && ownership.sessionIds.includes(sessionId)
    const ownershipMissing = await registry.get(facts.source.id)
    const stillAtSource = Array.isArray(ownershipMissing?.sessionIds) && ownershipMissing.sessionIds.includes(sessionId)
    const onDisk = await isDirectory(join(targetKeyDir, sessionId))
    const verified = diff.ok && ownedByTarget && !stillAtSource && onDisk

    result.status = verified ? 'moved' : 'needs-manual'
    journal = await finish(paths.journalDir, journal, result.status, {
      evidence: {
        diff: result.evidence.diff,
        header: result.evidence.header,
        projcache: result.evidence.projcache,
        verified,
      },
    })
    result.journal = journal
    result.rollback = rollbackRecord
    return result
  } catch (error) {
    logger?.warn?.(`dsh-session-mover: move ${jobId} failed: ${error?.stack ?? error}`)
    const rolled = await rollbackMove({ paths, config, registry, record: rollbackRecord, now })
    journal = await finish(paths.journalDir, journal, rolled.ok ? 'rolled-back' : 'needs-manual', {
      detail: String(error?.message ?? error),
      evidence: { rollback: rolled },
    })
    return {
      ...result,
      status: rolled.ok ? 'failed' : 'needs-manual',
      reason: String(error?.code ?? error?.message ?? error),
      error: String(error?.message ?? error),
      journal,
      rollback: { ...rollbackRecord, attempted: true, ...rolled },
    }
  }
}

/**
 * Undo a move, in reverse order. Safe to call when only part of the sequence ran;
 * each step checks the recorded bit first.
 */
export async function rollbackMove({ paths, registry, record, now = () => new Date() }) {
  const problems = []
  const steps = []

  const attempt = async (name, run) => {
    try {
      await run()
      steps.push({ step: name, ok: true })
    } catch (error) {
      problems.push(`${name}: ${String(error?.message ?? error)}`)
      steps.push({ step: name, ok: false, detail: String(error?.message ?? error) })
    }
  }

  // Undo the *last* write first: if the target already owns the session, take it
  // out before anything moves back, otherwise the registry would account it twice.
  if (record.attached) {
    await attempt('detach-target', async () => {
      await registry.detach(record.targetWorkspaceId, record.sessionId)
    })
  }

  if (record.renamed) {
    await attempt('rename-back', async () => {
      await rename(join(record.targetKeyDir, record.sessionId), join(record.sourceKeyDir, record.sessionId))
    })
  }

  if (record.headerPatched) {
    await attempt('header-restore', async () => {
      const dir = join(record.sourceKeyDir, record.sessionId)
      const logFile = pickLogFile(await readdir(dir))
      if (logFile === null) throw new Error('no session log after rename-back')
      await patchHeaderCwd(dir, logFile, { expectedId: record.sessionId, newCwd: record.previousCwd })
    })
  }

  if (record.detached) {
    await attempt('attach-back', async () => {
      await registry.attach(record.sourceWorkspaceId, record.sessionId)
    })
  }

  if (record.headerPatched) {
    await attempt('projcache-restore', async () => {
      await patchProjcache(paths.projcacheRoot, record.sessionId, {
        fromCwd: record.newCwd,
        toCwd: record.previousCwd,
      })
    })
  }

  return { ok: problems.length === 0, problems, steps, at: now().toISOString() }
}

function summarizeFacts(facts) {
  return {
    sessionId: facts.sessionId,
    source: facts.source,
    target: facts.target,
    sessionDir: facts.sessionDir,
    logFile: facts.logFile?.name ?? null,
    headerCwd: facts.header?.cwd ?? null,
    isLive: facts.isLive,
    projcacheCwd: facts.projcacheCwd,
  }
}

/** Startup: finish queued moves now that nothing holds the write path. */
export async function drainPending(options) {
  const { paths, pendingList, move } = options
  const results = []
  for (const entry of pendingList) {
    try {
      const outcome = await move(entry)
      results.push({ sessionId: entry.sessionId, status: outcome.status, reason: outcome.reason ?? null })
    } catch (error) {
      results.push({ sessionId: entry.sessionId, status: 'failed', reason: String(error?.message ?? error) })
    }
  }
  return results
}

export { isInside, readJournal }
