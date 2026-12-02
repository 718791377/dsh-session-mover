/**
 * Projection cache (`<DSH_HOME>/storages/session_projcache/sessions/<id>.json`).
 *
 * Shape (live sample, 2026-11-19):
 *   { version: 7, record: { identity: { formatVersion, createdAt, cwd, ... },
 *                           rows: { <field>: { ver, seq, val } } } }
 *
 * Two fields carry a working directory:
 *   identity.cwd            — the session's workspace path
 *   rows.workingDirectory   — the directory the agent was actually pointed at
 *
 * The second one frequently names a SUBDIRECTORY of the workspace. Rewriting it
 * by prefix would point the record at a path that never existed, so this module
 * only rewrites it when it equals the old workspace exactly, and reports the
 * case it left alone instead of guessing.
 */
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isInside } from './config.js'

export function projcachePath(root, sessionId) {
  return join(root, `${sessionId}.json`)
}

export function inspectRecord(record) {
  const identity = record?.record?.identity
  const rows = record?.record?.rows
  const workingDirectory = rows !== null && typeof rows === 'object' && rows.workingDirectory !== null
    ? rows.workingDirectory
    : null
  return {
    cwd: typeof identity?.cwd === 'string' ? identity.cwd : null,
    workingDirectory: typeof workingDirectory?.val === 'string' ? workingDirectory.val : null,
  }
}

/** Pure rewrite: takes the parsed document, returns a new one plus what changed. */
export function rewriteRecord(record, { fromCwd, toCwd }) {
  const clone = structuredClone(record)
  const identityChanged = clone?.record?.identity?.cwd === fromCwd
  if (identityChanged) clone.record.identity.cwd = toCwd

  const row = clone?.record?.rows?.workingDirectory
  let workingDirectory = 'absent'
  if (row !== null && typeof row === 'object' && typeof row.val === 'string') {
    if (row.val === fromCwd) {
      row.val = toCwd
      workingDirectory = 'rewritten'
    } else if (isInside(row.val, fromCwd)) {
      workingDirectory = 'inside-old-workspace'
    } else {
      workingDirectory = 'foreign'
    }
  }
  return { record: clone, identityChanged, workingDirectory }
}

/**
 * Apply the rewrite to disk. When the file is absent this is a no-op and says
 * so — a missing projection cache is normal for a session that never rendered.
 */
export async function patchProjcache(root, sessionId, { fromCwd, toCwd }) {
  const file = projcachePath(root, sessionId)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { file, status: 'absent' }
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`projection cache is not valid JSON (${file}): ${error.message}`)
  }
  const { record, identityChanged, workingDirectory } = rewriteRecord(parsed, { fromCwd, toCwd })
  if (!identityChanged && workingDirectory !== 'rewritten') {
    return { file, status: 'unchanged', identityChanged, workingDirectory }
  }
  const temporary = `${file}.tmp-session-mover`
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
  const readBack = JSON.parse(await readFile(file, 'utf8'))
  const after = inspectRecord(readBack)
  return {
    file,
    status: 'patched',
    identityChanged,
    workingDirectory,
    cwdAfter: after.cwd,
    workingDirectoryAfter: after.workingDirectory,
  }
}
