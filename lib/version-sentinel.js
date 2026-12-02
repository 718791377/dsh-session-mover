/**
 * DSH version sentinel.
 *
 * Every "source-proved" fact in plans/ was read off one specific build. When the
 * app updates itself, the patch layer, the routes and the workspace internals can
 * all move, and the plugin's assumptions quietly stop being true. So the version
 * is recorded at every boot and a change freezes writes until the gates are run
 * again.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const BOOT_FILE = 'boot.json'

/** @returns {Promise<{fileVersion: string|null, at: string|null, pluginVersion: string|null}>} */
export async function readBoot(logsDir) {
  try {
    const parsed = JSON.parse(await readFile(`${logsDir}/${BOOT_FILE}`, 'utf8'))
    return {
      fileVersion: typeof parsed?.dshFileVersion === 'string' ? parsed.dshFileVersion : null,
      at: typeof parsed?.at === 'string' ? parsed.at : null,
      pluginVersion: typeof parsed?.pluginVersion === 'string' ? parsed.pluginVersion : null,
    }
  } catch {
    return { fileVersion: null, at: null, pluginVersion: null }
  }
}

export async function recordBoot(logsDir, { dshFileVersion, pluginVersion, now = new Date() }) {
  await mkdir(dirname(`${logsDir}/${BOOT_FILE}`), { recursive: true })
  const next = {
    at: now.toISOString(),
    dshFileVersion: dshFileVersion ?? null,
    pluginVersion: pluginVersion ?? null,
  }
  const file = `${logsDir}/${BOOT_FILE}`
  const temporary = `${file}.tmp`
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
  return next
}

/**
 * Compare the live version with the recorded one.
 * `unknown` means the host could not tell us its version — treat it as a warn,
 * not a pass: a silent unknown is how a checker starts lying.
 */
export async function checkVersion(logsDir, currentVersion) {
  const boot = await readBoot(logsDir)
  if (typeof currentVersion !== 'string' || currentVersion.trim().length === 0) {
    return { status: 'unknown', recorded: boot.fileVersion, current: null, changed: false }
  }
  if (boot.fileVersion === null) {
    return { status: 'first-boot', recorded: null, current: currentVersion, changed: false }
  }
  const changed = boot.fileVersion !== currentVersion
  return { status: changed ? 'version-changed' : 'ok', recorded: boot.fileVersion, current: currentVersion, changed }
}
