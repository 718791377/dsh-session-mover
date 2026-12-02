/**
 * Offline backups that survive the plugin AND the host.
 *
 * Every rule here comes from something that actually went wrong on 2026-11-06
 * and 2026-11-10 (see plans/规划-v1.3.md §17):
 *   - the backup volume must differ from the DSH home volume;
 *   - every copied file is re-read and hashed before the run may continue;
 *   - nothing is ever cleaned up automatically — we report size and stop;
 *   - `undo.ps1` is self-contained so recovery does not need this plugin, this
 *     journal, or a working DSH at all.
 */
import { createHash } from 'node:crypto'
import { appendFile, cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { volumeOf } from './config.js'

export const ERR_BACKUP_ON_DATA_VOLUME = 'backup-on-data-volume'

async function sha256File(file) {
  const bytes = await readFile(file)
  return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length }
}

async function walkFiles(root, current = root, out = []) {
  let entries
  try {
    entries = await readdir(current, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return out
    throw error
  }
  for (const entry of entries) {
    const full = join(current, entry.name)
    if (entry.isDirectory()) await walkFiles(root, full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

export function backupId(sessionId, now = new Date()) {
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const short = String(sessionId).replace(/^session-/, '').slice(0, 8)
  return `${stamp}_${short}`
}

export async function assertSeparateVolume({ backupRoot, dshHome }) {
  const backupVolume = volumeOf(backupRoot)
  const homeVolume = volumeOf(dshHome)
  if (backupVolume === homeVolume) {
    const error = new Error(
      `backup root ${backupRoot} is on the same volume as ${dshHome}; backups must live on a different volume`,
    )
    error.code = ERR_BACKUP_ON_DATA_VOLUME
    throw error
  }
  return { backupVolume, homeVolume }
}

/**
 * Copy the session directory, the projection cache entry and a read-only copy
 * of `workspace.json` into a fresh backup folder, then verify it by reading it
 * back.
 */
export async function createBackup({
  backupRoot,
  dshHome,
  sessionId,
  sessionDir,
  projcacheFile,
  workspaceJsonFile,
  reason,
  meta = {},
  now = new Date(),
  // Test seam only: the production path always verifies the volume, and
  // `moveSession` asserts it again before ever calling this function.
  enforceVolume = true,
}) {
  const volumes = enforceVolume
    ? await assertSeparateVolume({ backupRoot, dshHome })
    : { backupVolume: volumeOf(backupRoot), homeVolume: volumeOf(dshHome), enforced: false }
  const id = backupId(sessionId, now)
  const dir = join(backupRoot, id)
  await mkdir(dir, { recursive: true })

  const files = []
  const record = async (target, source) => {
    const { sha256, size } = await sha256File(target)
    files.push({ path: relativeTo(dir, target), source, sha256, size })
  }

  await cp(sessionDir, join(dir, 'session'), { recursive: true, errorOnExist: false })
  for (const file of await walkFiles(join(dir, 'session'))) await record(file, join(sessionDir, relativeTo(join(dir, 'session'), file)))

  let projcacheState = 'absent'
  if (typeof projcacheFile === 'string') {
    try {
      await cp(projcacheFile, join(dir, 'projcache.json'))
      await record(join(dir, 'projcache.json'), projcacheFile)
      projcacheState = 'copied'
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  let workspaceJsonState = 'absent'
  if (typeof workspaceJsonFile === 'string') {
    try {
      await cp(workspaceJsonFile, join(dir, 'workspace.json'))
      await record(join(dir, 'workspace.json'), workspaceJsonFile)
      workspaceJsonState = 'copied'
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  const manifest = {
    id,
    createdAt: now.toISOString(),
    reason,
    sessionId,
    dshHome,
    backupRoot,
    volumes,
    projcache: projcacheState,
    workspaceJson: workspaceJsonState,
    files,
    meta,
  }
  const manifestPath = join(dir, 'MANIFEST.json')
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  await writeFile(join(dir, 'undo.ps1'), renderUndoScript({ dir, meta }), 'utf8')

  const verification = await verifyBackup(dir)
  await appendFile(
    join(backupRoot, 'manifest.jsonl'),
    `${JSON.stringify({ id, createdAt: manifest.createdAt, reason, sessionId, files: files.length, ok: verification.ok })}\n`,
    'utf8',
  ).catch(() => undefined)

  return {
    id,
    dir,
    manifestPath,
    files: files.length,
    bytes: files.reduce((sum, file) => sum + file.size, 0),
    verification,
    undoScript: join(dir, 'undo.ps1'),
  }
}

function relativeTo(root, file) {
  const a = root.replace(/[\\/]+$/, '')
  const b = file.replace(/[\\/]+$/, '')
  return b.startsWith(a) ? b.slice(a.length).replace(/^[\\/]/, '').split('\\').join('/') : b
}

/** Re-read every recorded file and compare hashes. */
export async function verifyBackup(dir) {
  let manifest
  try {
    manifest = JSON.parse(await readFile(join(dir, 'MANIFEST.json'), 'utf8'))
  } catch (error) {
    return { ok: false, problems: [`MANIFEST.json unreadable: ${error.message}`] }
  }
  const problems = []
  for (const file of manifest.files ?? []) {
    const target = join(dir, file.path)
    try {
      const { sha256, size } = await sha256File(target)
      if (sha256 !== file.sha256) problems.push(`${file.path}: sha256 mismatch`)
      else if (size !== file.size) problems.push(`${file.path}: size mismatch (${size} != ${file.size})`)
    } catch (error) {
      problems.push(`${file.path}: ${error.code ?? error.message}`)
    }
  }
  return { ok: problems.length === 0, problems, files: (manifest.files ?? []).length }
}

/** Size of the whole backup library — reported, never acted on. */
export async function backupLibrarySize(backupRoot) {
  const files = await walkFiles(backupRoot)
  let bytes = 0
  let count = 0
  for (const file of files) {
    const info = await stat(file).catch(() => null)
    if (info !== null) {
      bytes += info.size
      count += 1
    }
  }
  return { bytes, files: count, root: backupRoot }
}

export async function listBackups(backupRoot, limit = 20) {
  let entries
  try {
    entries = await readdir(backupRoot, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const backups = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(backupRoot, entry.name)
    let manifest = null
    try {
      manifest = JSON.parse(await readFile(join(dir, 'MANIFEST.json'), 'utf8'))
    } catch {
      continue
    }
    backups.push({
      id: manifest.id ?? entry.name,
      dir,
      createdAt: manifest.createdAt ?? null,
      reason: manifest.reason ?? null,
      sessionId: manifest.sessionId ?? null,
      files: (manifest.files ?? []).length,
      bytes: (manifest.files ?? []).reduce((sum, file) => sum + (Number(file.size) || 0), 0),
      dirName: basename(dir),
    })
  }
  backups.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  return backups.slice(0, limit)
}

export function renderUndoScript({ dir, meta }) {
  const sessionDir = meta.sessionDir ?? '<unknown session dir>'
  const projcache = meta.projcacheFile ?? '<unknown projcache file>'
  return `# undo.ps1 — restore one session-mover backup without the plugin.
# Generated by dsh-session-mover. Needs no DSH, no journal, no network.
# EDIT the two paths below if they moved, then run:
#   pwsh -NoProfile -File .\\undo.ps1
$ErrorActionPreference = 'Stop'
$BackupDir    = "${dir}"
$SessionDir   = "${sessionDir}"
$Projcache    = "${projcache}"

Write-Host "Backup : $BackupDir"
Write-Host "Session: $SessionDir"
if (Test-Path (Join-Path $BackupDir 'session')) {
  if (Test-Path $SessionDir) {
    $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
    Rename-Item -LiteralPath $SessionDir -NewName ("session-before-undo-" + $stamp)
    Write-Host "Existing session directory renamed aside (nothing deleted)."
  }
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $SessionDir) | Out-Null
  Copy-Item -LiteralPath (Join-Path $BackupDir 'session') -Destination $SessionDir -Recurse
  Write-Host "Session files restored."
}
if ((Test-Path (Join-Path $BackupDir 'projcache.json')) -and $Projcache -notlike '<*') {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Projcache) | Out-Null
  Copy-Item -LiteralPath (Join-Path $BackupDir 'projcache.json') -Destination $Projcache -Force
  Write-Host "Projection cache restored."
}
Write-Host "Done. workspace.json was NOT touched on purpose: ownership lives in DSH's own domain."
Write-Host "If the sidebar still shows the session in the wrong place, quit DSH fully and start it again."
`
}
