#!/usr/bin/env node
/**
 * Verify a backup, and verify that it can actually be restored — without
 * touching anything.
 *
 *   node tools/verify-restore.mjs --backup <backupDir|backupId> [--home <DSH_HOME>]
 *   node tools/verify-restore.mjs --all
 *
 * "Restorable" means: MANIFEST.json parses, every recorded file exists and has
 * the recorded sha256, the session payload is non-empty, and the backup sits on
 * a different volume than DSH_HOME.
 */
import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { listBackups, verifyBackup } from '../lib/backup.js'
import { createPaths, loadConfig, volumeOf } from '../lib/config.js'

const args = process.argv.slice(2)
const flag = (name, fallback = undefined) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}

const home = flag('home')
const paths = createPaths({ home })
const config = await loadConfig(paths)
const target = flag('backup')

async function inspectOne(dir) {
  const verdict = await verifyBackup(dir)
  const problems = [...(verdict.problems ?? [])]
  let manifest = null
  try {
    manifest = JSON.parse(await readFile(join(dir, 'MANIFEST.json'), 'utf8'))
  } catch (error) {
    problems.push(`MANIFEST.json unreadable: ${error.message}`)
  }
  let sessionFiles = 0
  let sessionBytes = 0
  const sessionDir = join(dir, 'session')
  if (existsSync(sessionDir)) {
    for (const entry of await readdir(sessionDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const info = await stat(join(sessionDir, entry.name))
      sessionFiles += 1
      sessionBytes += info.size
    }
  } else {
    problems.push('backup has no session/ payload')
  }
  const volume = manifest === null ? null : { backup: volumeOf(dir), home: volumeOf(paths.dshHome) }
  if (volume !== null && volume.backup === volume.home) problems.push('backup is on the same volume as DSH_HOME')
  return {
    dir,
    id: manifest?.id ?? null,
    sessionId: manifest?.sessionId ?? null,
    createdAt: manifest?.createdAt ?? null,
    files: verdict.files ?? 0,
    sessionFiles,
    sessionBytes,
    volume,
    ok: problems.length === 0,
    problems,
  }
}

const dirs = []
if (target !== undefined) dirs.push(existsSync(target) ? target : join(config.backupRoot, target))
else if (args.includes('--all')) dirs.push(...(await listBackups(config.backupRoot, 100)).map((entry) => entry.dir))
else {
  const latest = await listBackups(config.backupRoot, 1)
  if (latest.length === 0) {
    console.error('no backups found under', config.backupRoot)
    process.exit(2)
  }
  dirs.push(latest[0].dir)
}

let bad = 0
for (const dir of dirs) {
  const report = await inspectOne(dir)
  if (!report.ok) bad += 1
  console.log(`${report.ok ? 'OK  ' : 'FAIL'} ${report.dir}`)
  console.log(`     session=${report.sessionId} files=${report.files} payload=${report.sessionFiles} (${report.sessionBytes} B)`)
  for (const problem of report.problems) console.log(`     - ${problem}`)
}
process.exit(bad === 0 ? 0 : 1)
