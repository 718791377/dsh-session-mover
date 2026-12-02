#!/usr/bin/env node
/**
 * Offline preflight: check one session against one target workspace without the
 * running host and without writing anything.
 *
 *   node tools/preflight.mjs --session <sessionId> --target <workspaceId> [--home <DSH_HOME>]
 *   node tools/preflight.mjs --list
 *
 * Why there is no `move` CLI: the real move has to ask the running registry to
 * detach/attach and to re-index the header, and the host's own HTTP routes only
 * accept its owner client (a cookie-bearing browser session). Anything else
 * would be a quiet second writer on the same files, which is exactly how the
 * 2026-11-10 incident destroyed 360 events. Do the move from the sidebar menu.
 */
import { createPaths, loadConfig } from '../lib/config.js'
import { gatherFacts, preflightOnly } from '../lib/mover.js'

const args = process.argv.slice(2)
const flag = (name, fallback = undefined) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}

const paths = createPaths({ home: flag('home') })
const config = await loadConfig(paths)

const offlineRegistry = {
  available: false,
  get: () => null,
  detach: () => {
    throw new Error('offline: the registry is only reachable inside the running host')
  },
  attach: () => {
    throw new Error('offline: the registry is only reachable inside the running host')
  },
}

if (args.includes('--list')) {
  const facts = await gatherFacts({ paths, config, registry: offlineRegistry, sessionId: '', targetWorkspaceId: '' })
  const state = facts.state
  if (state.readError) {
    console.error(`workspace.json unreadable: ${state.readError.message}`)
    process.exit(2)
  }
  console.log(`home      ${paths.dshHome}`)
  console.log(`domain    ${facts.domainHealth.ok ? 'healthy' : `UNHEALTHY: ${facts.domainHealth.problems.join('; ')}`}`)
  for (const workspace of state.workspaces) {
    console.log(`\n${workspace.title || '(untitled)'}  ${workspace.path}`)
    console.log(`  id ${workspace.id}  sessions ${workspace.sessionIds.length}`)
    for (const sessionId of workspace.sessionIds) {
      const archived = state.archivedSessionIds.includes(sessionId) ? ' [archived]' : ''
      console.log(`  - ${sessionId}${archived}`)
    }
  }
  process.exit(0)
}

const sessionId = flag('session')
const targetWorkspaceId = flag('target')
if (sessionId === undefined || targetWorkspaceId === undefined) {
  console.error('usage: node tools/preflight.mjs --session <sessionId> --target <workspaceId> [--home <DSH_HOME>]')
  console.error('       node tools/preflight.mjs --list')
  process.exit(2)
}

const { facts, preflight } = await preflightOnly({ paths, config, registry: offlineRegistry, sessionId, targetWorkspaceId })

console.log(`session   ${sessionId}`)
console.log(`source    ${facts.source?.path ?? '(unknown)'} (${facts.source?.title ?? '-'})`)
console.log(`target    ${facts.target?.path ?? '(unknown)'} (${facts.target?.title ?? '-'})`)
console.log(`home      ${paths.dshHome}`)
console.log(`backup    ${config.backupRoot}  ${facts.backupVolume.ok ? 'separate volume' : `PROBLEM: ${facts.backupVolume.detail}`}`)
console.log('')
for (const check of preflight.checks) {
  const mark = check.severity === 'fatal' ? (check.ok ? 'ok  ' : 'FAIL') : check.ok ? 'ok  ' : 'warn'
  console.log(`[${mark}] ${check.id.padEnd(18)} ${check.detail ?? ''}`)
}
console.log('')
// `registry` can never pass offline: the entity graph only exists inside the
// running host. Report it as a note instead of letting it mask the real checks.
const OFFLINE_ONLY = new Set(['registry'])
const fatalIds = (preflight.fatal ?? [])
  .map((entry) => (typeof entry === 'string' ? entry : entry.id))
  .filter((id) => !OFFLINE_ONLY.has(id))
const offlineBlocked = (preflight.fatal ?? []).length > fatalIds.length
console.log(
  `verdict   ${fatalIds.length === 0 ? 'preflight passes (offline view)' : `blocked by: ${fatalIds.join(', ')}`}`,
)
if (offlineBlocked) {
  console.log('note      offline: the registry check needs the running host and is not counted above.')
}
console.log('note      this is advisory only — the real move happens from the sidebar menu, in the host.')
process.exit(fatalIds.length === 0 ? 0 : 1)
