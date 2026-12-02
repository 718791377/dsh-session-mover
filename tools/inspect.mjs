#!/usr/bin/env node
/**
 * Read-only inspection. Never writes, never needs the host.
 *
 *   node tools/inspect.mjs [--home <DSH_HOME>] [--json]
 */
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createPaths, loadConfig, DEFAULT_BACKUP_ROOT } from '../lib/config.js'
import { listBackups, backupLibrarySize } from '../lib/backup.js'
import { detect } from '../lib/instances.js'
import { unfinishedJournals } from '../lib/journal.js'
import { listPending } from '../lib/pending.js'
import { loadProjectState } from '../lib/projects.js'
import { checkVersion } from '../lib/version-sentinel.js'
import { checkStopFile } from '../lib/guard.js'
import { checkDomainHealth, describeWorkspace, readWorkspaceState } from '../lib/workspace-state.js'
import { pickLogFile } from '../lib/session-log.js'
import { projectKey } from '../lib/project-key.js'

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const homeIndex = args.indexOf('--home')
const home = homeIndex === -1 ? undefined : args[homeIndex + 1]

const paths = createPaths({ home })
const config = await loadConfig(paths)

const state = await readWorkspaceState(paths.workspaceJson).catch((error) => ({ readError: error }))
const health = state.readError !== undefined ? { ok: false, problems: [state.readError.message] } : checkDomainHealth(state)

const workspaces = []
if (state.byId !== undefined) {
  for (const record of state.byId.values()) workspaces.push(describeWorkspace(record, { includeSessionIds: true }))
}

const sessions = []
for (const workspace of workspaces) {
  const keyDir = join(paths.sessionsRoot, projectKey(workspace.path))
  for (const sessionId of workspace.sessionIds) {
    const dir = join(keyDir, sessionId)
    const entry = {
      sessionId,
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      archived: (state.archivedSessionIds ?? []).includes(sessionId),
      dir,
      dirExists: existsSync(dir),
      log: null,
      problems: [],
    }
    if (entry.dirExists) {
      try {
        const logFile = pickLogFile(await readdir(dir))
        entry.log = logFile?.name ?? null
        if (logFile === null) entry.problems.push('no session log')
      } catch (error) {
        entry.problems.push(String(error.message ?? error))
      }
    } else {
      entry.problems.push('session directory is missing')
    }
    sessions.push(entry)
  }
}

const report = {
  home: paths.dshHome,
  backupRoot: config.backupRoot,
  dataDir: paths.dataDir,
  domain: health,
  counts: {
    workspaces: workspaces.length,
    registeredSessions: sessions.length,
    archived: (state.archivedSessionIds ?? []).length,
    missingDirs: sessions.filter((s) => !s.dirExists).length,
  },
  workspaces,
  sessions,
  guards: {
    stopFile: await checkStopFile(config.stopFile),
    multiInstance: await detect(paths.instancesDir).catch((error) => ({ status: 'unknown', detail: String(error.message ?? error) })),
    version: await checkVersion(paths.logsDir, {}).catch((error) => ({ status: 'unknown', detail: String(error.message ?? error) })),
  },
  pending: await listPending(paths.pendingDir).catch(() => []),
  unfinishedJournals: await unfinishedJournals(paths.journalDir).catch(() => []),
  projects: await loadProjectState(paths.projectsFile).catch(() => null),
  backups: { root: config.backupRoot, items: await listBackups(config.backupRoot).catch(() => []), ...(await backupLibrarySize(config.backupRoot).catch(() => ({ bytes: 0, files: 0 }))) },
  defaultBackupRootIsUsed: config.backupRoot === DEFAULT_BACKUP_ROOT,
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`DSH_HOME   ${report.home}`)
  const library = report.backups ?? { bytes: 0, files: 0 }
  console.log(`backups    ${report.backupRoot} (${library.items.length} 份, ${(library.bytes / 1048576).toFixed(1)} MB, ${library.files} 文件)`)
  console.log(`domain     ${health.ok ? 'ok' : 'BROKEN'} ${health.problems.join('; ')}`)
  console.log(`counts     ${JSON.stringify(report.counts)}`)
  console.log(`stop file  ${report.guards.stopFile.present ? 'PRESENT (writes refused)' : 'absent'}`)
  console.log(`instances  ${report.guards.multiInstance.status}`)
  console.log(`version    ${report.guards.version.status}`)
  console.log(`pending    ${report.pending.length}`)
  console.log(`journals   ${report.unfinishedJournals.length} unfinished`)
  for (const workspace of workspaces) {
    console.log(`\n[${workspace.title || '(untitled)'}] ${workspace.path}  sessions=${workspace.sessionCount} visible=${workspace.visibleSessionCount}`)
    for (const session of sessions.filter((entry) => entry.workspaceId === workspace.id)) {
      const flags = [session.archived ? 'archived' : '', session.dirExists ? '' : 'MISSING-DIR', ...session.problems].filter(Boolean).join(',')
      console.log(`   ${session.sessionId}  ${session.log ?? '-'}${flags ? `  <${flags}>` : ''}`)
    }
  }
}
