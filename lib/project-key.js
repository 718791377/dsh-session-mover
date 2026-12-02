/**
 * The directory-name encoding DSH uses for `<DSH_HOME>/sessions/<slug>`.
 *
 * Verified against the live install (2026-11-19):
 *   D:\AI-Program                        -> --D-AI-Program--
 *   D:\文件夹同步                          -> --D-~6587~4EF6~5939~540C~6B65--
 *   D:\文件夹同步\002 人工智能训练师        -> --D-~6587...-002~0020~4EBA~5DE5~667A~80FD~8BAD~7EC3~5E08--
 *
 * Rules, as far as they can be read off those samples:
 *   - the separator is `--`, wrapping a body;
 *   - `:` is dropped, `\` and `/` become `-`;
 *   - [A-Za-z0-9_-] stay literal (`D:\DSH-Big_Fat_Fish` keeps its underscores);
 *   - everything else becomes `~` + four upper-case hex digits of its UTF-16
 *     code unit (space is `~0020` — it is NOT dropped or dashed).
 *
 * Anything this module produces is a *candidate*: the mover cross-checks it
 * against the slug directories that are actually on disk before writing.
 */
import { resolve } from 'node:path'

const LITERAL = /[A-Za-z0-9_-]/

function escapeChars(text) {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === ':') continue
    if (ch === '\\' || ch === '/') {
      out += '-'
      continue
    }
    if (LITERAL.test(ch)) {
      out += ch
      continue
    }
    out += `~${text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/** `D:\AI-Program` -> `--D-AI-Program--` */
export function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0) {
    throw new Error('projectKey needs a non-empty path')
  }
  const absolute = resolve(cwd)
  const trimmed = absolute.replace(/[\\/]+$/, '')
  return `--${escapeChars(trimmed)}--`
}

/**
 * The key body with the `~XXXX` escapes decoded. Display only: the encoding is
 * lossy (separators and the drive colon are gone), so this is NOT a path and
 * must never be fed back into the filesystem.
 */
export function describeProjectKey(key) {
  const body = key.startsWith('--') && key.endsWith('--') ? key.slice(2, -2) : key
  return body.replace(/~([0-9A-Fa-f]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
}
