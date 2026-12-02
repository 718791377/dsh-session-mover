/**
 * Paths and configuration.
 *
 * Everything the plugin touches lives behind these helpers so that the whole
 * move sequence can be exercised against a throwaway DSH_HOME copy in tests.
 */
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { readFile } from 'node:fs/promises'

export const DATA_DIR_NAME = 'session-mover'

/** Backups must live outside the DSH home. Overridable, but never silently. */
export const DEFAULT_BACKUP_ROOT = 'D:\\DSH-SessionMover-Backups'

export function resolveDshHome(env = process.env) {
  const configured = (env.DSH_HOME ?? '').trim()
  return configured.length > 0 ? resolve(configured) : join(homedir(), '.dsh')
}

/** True when `inner` is `outer` or inside it (case-insensitive on win32). */
export function isInside(inner, outer) {
  const a = resolve(inner)
  const b = resolve(outer)
  if (process.platform === 'win32') {
    const la = a.toLowerCase()
    const lb = b.toLowerCase()
    return la === lb || la.startsWith(lb.endsWith(sep) ? lb : lb + sep)
  }
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep)
}

/** The volume (drive / mount) a path lives on, as a comparable string. */
export function volumeOf(path) {
  const abs = resolve(path)
  if (process.platform === 'win32') {
    const m = /^([A-Za-z]):/.exec(abs)
    if (m !== null) return `win:${m[1].toLowerCase()}`
    if (abs.startsWith('\\\\')) {
      const parts = abs.slice(2).split('\\').filter(Boolean)
      return `unc:${(parts[0] ?? '').toLowerCase()}\\${(parts[1] ?? '').toLowerCase()}`
    }
    return 'win:?'
  }
  return 'posix:/'
}

export function createPaths({ home, backupRoot } = {}) {
  const dshHome = resolve(home ?? resolveDshHome())
  const dataDir = join(dshHome, DATA_DIR_NAME)
  return {
    dshHome,
    dataDir,
    sessionsRoot: join(dshHome, 'sessions'),
    storagesRoot: join(dshHome, 'storages'),
    workspaceJson: join(dshHome, 'storages', 'workspace.json'),
    projcacheRoot: join(dshHome, 'storages', 'session_projcache', 'sessions'),
    journalDir: join(dataDir, 'journal'),
    pendingDir: join(dataDir, 'pending'),
    instancesDir: join(dataDir, 'instances'),
    logsDir: join(dataDir, 'logs'),
    trashDir: join(dataDir, 'trash'),
    configFile: join(dataDir, 'config.json'),
    projectsFile: join(dataDir, 'projects.json'),
    dataDirName: DATA_DIR_NAME,
    // Backups default to a separate volume; the config file may override it.
    configuredBackupRoot: backupRoot ?? null,
  }
}

/** Read `<dataDir>/config.json` when present. Never throws on a broken file. */
export async function loadConfig(paths) {
  let stored = {}
  try {
    const text = await readFile(paths.configFile, 'utf8')
    const parsed = JSON.parse(text)
    if (parsed !== null && typeof parsed === 'object') stored = parsed
  } catch {
    stored = {}
  }
  const backupRoot =
    paths.configuredBackupRoot ??
    (typeof stored.backupRoot === 'string' && stored.backupRoot.trim().length > 0
      ? stored.backupRoot.trim()
      : DEFAULT_BACKUP_ROOT)
  const keepSnapshotDays =
    Number.isFinite(stored.keepSnapshotDays) && stored.keepSnapshotDays > 0
      ? Math.trunc(stored.keepSnapshotDays)
      : 7
  const stopFile = typeof stored.stopFile === 'string' && stored.stopFile.trim().length > 0
    ? stored.stopFile.trim()
    : join(resolve(backupRoot), 'STOP')
  return {
    ...paths,
    backupRoot: resolve(backupRoot),
    stopFile,
    keepSnapshotDays,
    raw: stored,
  }
}

/** Write paths this plugin is ever allowed to touch. Hard-coded, not data-driven. */
export function writeWhitelist(paths) {
  const backupRoot = resolve(paths.backupRoot ?? paths.configuredBackupRoot ?? DEFAULT_BACKUP_ROOT)
  return [
    paths.sessionsRoot,
    paths.projcacheRoot,
    paths.dataDir,
    backupRoot,
  ]
}
