#!/usr/bin/env node
/**
 * Offline restore: put one backup back, without the plugin, without the journal,
 * without a running DSH.
 *
 *   node tools/restore.mjs --backup <backupId|dir> --home <DSH_HOME> [--yes] [--force]
 *     [--workspace-json] [--dry-run]
 *
 * Defaults are deliberately timid:
 *   - it verifies the backup first and refuses on any hash mismatch (--force overrides);
 *   - it refuses while another DSH instance looks alive (--force overrides);
 *   - it refuses when the same Session still sits in another project directory,
 *     because DSH refuses to boot while one header id appears twice (--force renames
 *     those newer copies aside instead of deleting them);
 *   - it never deletes: an existing target is renamed aside with a timestamp;
 *   - it does NOT touch workspace.json unless you ask with --workspace-json,
 *     because ownership is the host's own domain record.
 */
import { cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { existsSync, readdirSync } from 'node:fs'
import { verifyBackup } from '../lib/backup.js'
import { createPaths, loadConfig } from '../lib/config.js'
import { detect } from '../lib/instances.js'

const args = process.argv.slice(2)
const flag = (name, fallback = undefined) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}
const has = (name) => args.includes(`--${name}`)

const paths = createPaths({ home: flag('home') })
const config = await loadConfig(paths)
const backupArg = flag('backup')
if (backupArg === undefined) {
  console.error('usage: node tools/restore.mjs --backup <backupId|dir> --home <DSH_HOME> [--yes] [--force]')
  process.exit(2)
}

const backupDir = existsSync(backupArg) ? backupArg : join(config.backupRoot, backupArg)
const confirmed = has('yes')
const force = has('force')
const dryRun = has('dry-run') || !confirmed

function fail(message) {
  console.error(`refused: ${message}`)
  process.exit(1)
}

if (!existsSync(join(backupDir, 'MANIFEST.json'))) fail(`no MANIFEST.json under ${backupDir}`)
const manifest = JSON.parse(await readFile(join(backupDir, 'MANIFEST.json'), 'utf8'))

const verification = await verifyBackup(backupDir)
if (!verification.ok && !force) fail(`backup is damaged (${verification.problems.slice(0, 3).join('; ')}); pass --force to restore anyway`)

const instances = await detect(paths.instancesDir).catch(() => ({ status: 'ok', live: [] }))
if (instances.status !== 'ok' && !force) {
  fail(`another DSH still looks alive (${instances.live.map((entry) => entry.pid ?? entry.file).join(', ')}); fully quit DSH first, or pass --force`)
}

const sessionDir = manifest.meta?.sessionDir
const projcacheFile = manifest.meta?.projcacheFile
if (typeof sessionDir !== 'string' || sessionDir.length === 0) {
  fail('manifest has no meta.sessionDir, so this backup cannot be placed automatically')
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const plan = []
const aside = async (target) => {
  if (!existsSync(target)) return null
  const moved = `${target}.pre-restore-${stamp}`
  await rename(target, moved)
  return moved
}

/*
 * DSH keys Sessions by the id inside the log header, not by the folder name, and
 * its session store rejects one id that appears in two project directories. A
 * backup taken before a move records the *source* directory, so restoring it
 * after the Session has already moved would re-create the older copy next to the
 * newer one and DSH would then refuse to start with a duplicate-id error.
 */
const targetName = basename(sessionDir)
const normalizePath = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
const otherCopies = []
try {
  for (const project of readdirSync(paths.sessionsRoot, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const candidate = join(paths.sessionsRoot, project.name, targetName)
    if (normalizePath(candidate) === normalizePath(sessionDir)) continue
    if (existsSync(candidate)) otherCopies.push(candidate)
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}
if (otherCopies.length > 0 && !force) {
  fail(
    `the same Session still sits in ${otherCopies.length} other project director${otherCopies.length === 1 ? 'y' : 'ies'}: ` +
      `${otherCopies.join(', ')}. DSH refuses to start when one header id appears twice; ` +
      `move those copies out of ${paths.sessionsRoot}, or pass --force to rename them aside`
  )
}

plan.push({ step: 'session', from: join(backupDir, 'session'), to: sessionDir })
if (existsSync(join(backupDir, 'projcache.json')) && typeof projcacheFile === 'string') {
  plan.push({ step: 'projcache', from: join(backupDir, 'projcache.json'), to: projcacheFile })
}
if (has('workspace-json') && existsSync(join(backupDir, 'workspace.json'))) {
  plan.push({ step: 'workspace.json', from: join(backupDir, 'workspace.json'), to: paths.workspaceJson })
}

console.log(`backup   ${backupDir}`)
console.log(`session  ${sessionDir}`)
console.log(`verify   ${verification.ok ? 'ok' : 'DAMAGED (forced)'} (${verification.files} files)`)
console.log(`mode     ${dryRun ? 'dry-run' : 'RESTORE'}`)
for (const entry of plan) console.log(`  ${entry.step.padEnd(14)} ${entry.from} -> ${entry.to}`)
for (const other of otherCopies) {
  console.log(`  ${'duplicate'.padEnd(14)} ${other} -> ${other}.pre-restore-${stamp}  (--force)`)
}

if (dryRun) {
  console.log('\ndry run: nothing written. re-run with --yes to restore.')
  process.exit(0)
}

const log = []
for (const other of otherCopies) {
  const moved = await aside(other)
  if (moved !== null) log.push(`renamed aside (duplicate id): ${moved}`)
}
for (const entry of plan) {
  const moved = await aside(entry.to)
  if (moved !== null) log.push(`renamed aside: ${moved}`)
  await mkdir(dirname(entry.to), { recursive: true })
  await cp(entry.from, entry.to, { recursive: true, force: false, errorOnExist: false })
  log.push(`restored: ${entry.step} -> ${entry.to}`)
}

const logFile = join(backupDir, `restore-${stamp}.log`)
await writeFile(logFile, `${log.join('\n')}\n`, 'utf8')
for (const line of log) console.log(line)
console.log(`\nlog      ${logFile}`)
console.log('note     workspace.json was left alone unless you passed --workspace-json:')
console.log('         start DSH and let its own registry re-read the headers; if a session')
console.log('         shows up in the wrong workspace, restore workspace.json from the same backup.')
console.log(`         (backup: ${basename(backupDir)})`)
