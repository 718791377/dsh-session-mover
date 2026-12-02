#!/usr/bin/env node
/**
 * Take a full offline manifest of DSH's own data and store it next to the
 * backups. Read-only against DSH_HOME.
 *
 *   node tools/snapshot.mjs [--home <DSH_HOME>] [--label before-move]
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createPaths, loadConfig } from '../lib/config.js'
import { buildManifest, manifestSummary } from '../lib/snapshot.js'

const args = process.argv.slice(2)
const homeIndex = args.indexOf('--home')
const labelIndex = args.indexOf('--label')
const home = homeIndex === -1 ? undefined : args[homeIndex + 1]
const label = labelIndex === -1 ? 'manual' : args[labelIndex + 1]

const paths = createPaths({ home })
const config = await loadConfig(paths)

const manifest = await buildManifest({ sessions: paths.sessionsRoot, storages: paths.storagesRoot })
const summary = manifestSummary(manifest)

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const dir = join(config.backupRoot, 'snapshots', `${stamp}_${label}`)
await mkdir(dir, { recursive: true })
const file = join(dir, 'manifest.json')
await writeFile(
  file,
  `${JSON.stringify({ label, home: paths.dshHome, summary, files: Object.fromEntries(manifest.files) }, null, 2)}\n`,
  'utf8',
)

console.log(`snapshot  ${file}`)
console.log(`files     ${summary.files}`)
console.log(`bytes     ${summary.bytes}`)
console.log(`hashed    ${summary.hashed}`)
