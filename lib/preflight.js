/**
 * Preflight: the checks that run before a single byte is written.
 *
 * Every check is named, reported, and (for the fatal ones) refuses the move
 * instead of "trying and seeing". The numbering follows 规划-v1.3 §4.7, with the
 * E1 domain invariant as check 0.
 */
export const LIVE_QUEUE = 'live-queue'

const FATAL = 'fatal'
const WARN = 'warn'

function check(id, title, ok, detail, severity = FATAL) {
  return { id, title, ok, detail, severity }
}

/**
 * @param {object} facts
 * @param {{present:boolean,path:string}} facts.stopFile
 * @param {{ok:boolean,problems:string[]}} facts.domainHealth
 * @param {object|null} facts.source        registry entity projection for the owner
 * @param {object|null} facts.target
 * @param {{id:string,cwd:string,origin?:string,parentSession?:string}} facts.header
 * @param {{name:string}|null} facts.logFile
 * @param {boolean} facts.sessionDirExists
 * @param {boolean} facts.targetDirExists
 * @param {boolean} facts.isLive
 * @param {boolean} facts.registryAvailable
 * @param {{ok:boolean,detail?:string}} facts.backupVolume
 * @param {boolean} facts.archived
 * @param {string|null} facts.projcacheCwd
 */
export function runPreflight(facts) {
  const checks = []

  checks.push(
    check('stop-file', '急停文件不在', facts.stopFile?.present !== true, facts.stopFile?.path ?? ''),
  )

  checks.push(
    check(
      'domain-healthy',
      '工作区域自洽（E1）',
      facts.domainHealth?.ok === true,
      (facts.domainHealth?.problems ?? []).join('; '),
    ),
  )

  checks.push(check('registry', '工作区注册表可用', facts.registryAvailable === true, 'ctx.workspaceRegistry'))

  checks.push(check('session-owned', '会话已登记', facts.source !== null && facts.source !== undefined, String(facts.header?.id ?? '')))

  const origin = facts.header?.origin
  const parent = facts.header?.parentSession
  const isSubagent = origin === 'subagent' || (typeof parent === 'string' && parent.length > 0)
  checks.push(
    check(
      'not-subagent',
      '不是子会话',
      !isSubagent,
      isSubagent ? `origin=${String(origin)} parentSession=${String(parent)}` : '',
    ),
  )

  checks.push(check('not-archived', '会话未归档', facts.archived !== true, facts.archived ? 'archived sessions are out of scope' : ''))

  checks.push(
    check(
      'header-id',
      '首帧 id 与目录一致',
      typeof facts.header?.id === 'string' && facts.header.id === facts.sessionId,
      `header=${String(facts.header?.id)} dir=${String(facts.sessionId)}`,
    ),
  )

  checks.push(
    check(
      'cwd-matches-owner',
      '首帧 cwd 与登记路径一致',
      facts.cwdMatchesOwner === true,
      `header=${String(facts.header?.cwd)} owner=${String(facts.source?.path)}`,
    ),
  )

  checks.push(check('session-dir', '会话目录存在', facts.sessionDirExists === true, facts.sessionDir ?? ''))
  checks.push(
    check(
      'single-log',
      '只有一个日志代',
      facts.logFile !== null && facts.logFile !== undefined,
      facts.logProblem ?? (facts.logFile ? facts.logFile.name : 'no session.v*.jsonl found'),
    ),
  )

  checks.push(check('target-known', '目标工作区存在', facts.target !== null && facts.target !== undefined, String(facts.target?.id ?? facts.targetWorkspaceId ?? '')))
  checks.push(check('target-dir', '目标目录是真实目录', facts.targetDirExists === true, facts.target?.path ?? ''))
  checks.push(
    check(
      'target-differs',
      '目标与来源不同',
      facts.target !== null && facts.target !== undefined && facts.target.id !== facts.source?.id,
      `${String(facts.source?.id)} -> ${String(facts.target?.id)}`,
    ),
  )

  checks.push(
    check(
      'backup-volume',
      '备份在另一个卷',
      facts.backupVolume?.ok === true,
      facts.backupVolume?.detail ?? '',
    ),
  )

  if (facts.projcacheCwd !== undefined && facts.projcacheCwd !== null) {
    checks.push(
      check(
        'projcache',
        '投影缓存指向来源',
        facts.projcacheCwd === facts.source?.path,
        `projcache cwd=${facts.projcacheCwd} owner=${String(facts.source?.path)}`,
        WARN,
      ),
    )
  }

  if (facts.isLive === true) {
    checks.push(
      check(
        LIVE_QUEUE,
        '会话仍在运行 → 只排队',
        true,
        'the host still owns the write path; this run will stage a pending move instead of writing',
        WARN,
      ),
    )
  }

  const fatal = checks.filter((entry) => !entry.ok && entry.severity === FATAL)
  return {
    ok: fatal.length === 0,
    checks,
    fatal,
    queueOnly: facts.isLive === true && fatal.length === 0,
  }
}
