/**
 * Browser half.
 *
 * Three entry points, all defensive: a broken render must leave the sidebar
 * usable.
 *   1. "移动到其他工作区…"  in the session row's ⋯ menu
 *   2. the chooser / confirm dialog, mounted on `shell.overlay`
 *   3. the project switcher, mounted on `sidebar.footer.action`
 *
 * Everything talks to the host through `/api/session-mover/*`.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-mover',
  factory(require) {
    const React = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')

    const ROUTE = 'api/session-mover'
    const zh = typeof navigator !== 'undefined' && /^zh/i.test(navigator.language ?? '')
    const L = (cn, en) => (zh ? cn : en)

    const {
      Button,
      Modal,
      MenuItemButton,
      Tag,
      Tooltip,
      IconRightUpOutlineRegular,
      IconChevronsUpDownOutlineRegular,
      IconWarningTriangleOutlineRegular,
      IconCheckCircleOutlineRegular,
      IconLoadingOutlineRegular,
    } = primitives

    // ---------------------------------------------------------------- store
    const listeners = new Set()
    let snapshot = {
      phase: 'idle', // idle | loading | choose | confirm | busy | result
      sessionId: null,
      sessionTitle: '',
      workspaces: [],
      source: null,
      target: null,
      preflight: null,
      result: null,
      error: null,
      projectPhase: 'idle',
      projects: null,
      projectWorkspaces: [],
      projectError: null,
    }

    const emit = () => {
      for (const listener of listeners) {
        try {
          listener()
        } catch {
          /* a bad subscriber must not break the store */
        }
      }
    }

    const set = (patch) => {
      snapshot = { ...snapshot, ...patch }
      emit()
    }

    const subscribe = (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }

    const getSnapshot = () => snapshot

    function useStore() {
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    // ---------------------------------------------------------------- host
    async function post(verb, body = {}) {
      const response = await fetch(`${ROUTE}/${verb}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      let parsed
      try {
        parsed = text === '' ? {} : JSON.parse(text)
      } catch {
        throw new Error(`${verb}: host returned non-JSON (${response.status})`)
      }
      if (parsed.ok === false && parsed.error !== undefined) throw new Error(String(parsed.error))
      return parsed
    }

    function describeFailure(result) {
      const fatal = result?.preflight?.fatal ?? []
      if (fatal.length > 0) return `${fatal[0].title}：${fatal[0].detail || fatal[0].id}`
      return result?.reason ?? result?.error ?? L('未知原因', 'unknown reason')
    }

    // ------------------------------------------------------------- actions
    async function openForSession(sessionId, sessionTitle) {
      set({ phase: 'loading', sessionId, sessionTitle, target: null, preflight: null, result: null, error: null })
      try {
        const state = await post('state')
        const workspaces = state.workspaces ?? []
        const source = workspaces.find((item) => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId)) ?? null
        set({ phase: 'choose', workspaces, source })
      } catch (error) {
        set({ phase: 'result', error: String(error?.message ?? error), result: { status: 'refused' } })
      }
    }

    async function chooseTarget(workspaceId) {
      const { sessionId } = snapshot
      const target = (snapshot.workspaces ?? []).find((item) => item.id === workspaceId) ?? null
      set({ phase: 'loading', target })
      try {
        const answer = await post('preflight', { sessionId, targetWorkspaceId: workspaceId })
        set({ phase: 'confirm', preflight: answer.preflight, source: answer.facts?.source ?? null, target: answer.facts?.target ?? target })
      } catch (error) {
        set({ phase: 'result', error: String(error?.message ?? error), result: { status: 'refused' } })
      }
    }

    async function runMove() {
      const { sessionId, target, preflight } = snapshot
      if (target === null) return
      set({ phase: 'busy' })
      try {
        const result = await post('move', { sessionId, targetWorkspaceId: target.id })
        set({ phase: 'result', result, preflight })
      } catch (error) {
        set({ phase: 'result', error: String(error?.message ?? error), result: { status: 'failed' } })
      }
    }

    function close() {
      set({ phase: 'idle', sessionId: null, sessionTitle: '', target: null, preflight: null, result: null, error: null })
    }

    async function loadProjects() {
      set({ projectPhase: 'loading', projectError: null })
      // The switcher needs the *full* workspace list, not just the MRU: on a
      // fresh install the MRU is empty, and a list built only from the MRU can
      // never be used to make the first switch.
      const [projectResult, stateResult] = await Promise.allSettled([post('projects'), post('state')])
      if (projectResult.status === 'rejected') {
        set({ projectPhase: 'ready', projectError: String(projectResult.reason?.message ?? projectResult.reason) })
        return
      }
      set({
        projectPhase: 'ready',
        projects: projectResult.value.projects,
        projectWorkspaces: stateResult.status === 'fulfilled' ? (stateResult.value.workspaces ?? []) : [],
      })
      if (stateResult.status === 'rejected') {
        set({ projectError: L('工作区列表读取失败，仅显示最近使用。', 'Could not load workspaces; showing recent projects only.') })
      }
    }

    async function switchProject(workspaceId) {
      try {
        const answer = await post('projects', { setActive: true, workspaceId })
        set({ projects: answer.projects })
      } catch (error) {
        set({ projectError: String(error?.message ?? error) })
      }
    }

    // ---------------------------------------------------------- components
    function SessionMoverMenuItem(props) {
      const { sessionId, displayTitle, useMenuOpenState } = props
      const [, setMenuOpen] = typeof useMenuOpenState === 'function' ? useMenuOpenState() : [null, () => {}]
      return React.createElement(
        MenuItemButton,
        {
          icon: React.createElement(IconRightUpOutlineRegular, {}),
          onSelect: () => {
            setMenuOpen(false)
            void openForSession(sessionId, displayTitle ?? '')
          },
        },
        L('移动到其他工作区…', 'Move to another workspace…'),
      )
    }

    function WorkspaceChoice({ workspace, onPick }) {
      return React.createElement(
        Button,
        {
          variant: 'ghost',
          block: true,
          className: 'dsm-choice-btn',
          title: workspace.path,
          onClick: () => onPick(workspace.id),
        },
        React.createElement(
          'span',
          { className: 'dsm-choice' },
          React.createElement(
            'span',
            { className: 'dsm-choice-head' },
            React.createElement('span', { className: 'dsm-choice-title' }, workspace.title || workspace.path),
            React.createElement('span', { className: 'dsm-choice-count' }, `${workspace.sessionCount ?? 0}`),
          ),
          React.createElement('span', { className: 'dsm-choice-path' }, workspace.path),
        ),
      )
    }

    function MoverDialog() {
      const state = useStore()
      if (state.phase === 'idle') return null
      const title =
        state.phase === 'choose'
          ? L('移动到其他工作区', 'Move to another workspace')
          : state.phase === 'confirm'
            ? L('确认移动', 'Confirm the move')
            : state.phase === 'busy'
              ? L('正在移动…', 'Moving…')
              : L('移动结果', 'Move result')

      const body = []
      if (state.phase === 'loading') {
        body.push(
          React.createElement(
            'div',
            { className: 'dsm-row' },
            React.createElement(IconLoadingOutlineRegular, {}),
            React.createElement('span', null, L('正在检查…', 'Checking…')),
          ),
        )
      }
      if (state.phase === 'choose') {
        body.push(
          React.createElement('p', { className: 'dsm-muted' }, L('把会话搬到哪个工作区？', 'Which workspace should own this session?')),
        )
        if (state.source !== null && state.source !== undefined) {
          body.push(
            React.createElement(
              'div',
              { className: 'dsm-source' },
              React.createElement('span', { className: 'dsm-source-label' }, L('当前在', 'Currently in')),
              React.createElement('span', { className: 'dsm-source-title' }, state.source.title || state.source.path),
              React.createElement('span', { className: 'dsm-source-path' }, state.source.path),
            ),
          )
        }
        body.push(
          React.createElement('p', { className: 'dsm-hint' }, L('选中目标后先预检，确认后才写入。', 'Preflight runs after you pick a target.')),
        )
        for (const workspace of state.workspaces) {
          if (state.source !== null && workspace.id === state.source.id) continue
          body.push(
            React.createElement(WorkspaceChoice, {
              key: workspace.id,
              workspace,
              onPick: (id) => void chooseTarget(id),
            }),
          )
        }
      }
      if (state.phase === 'confirm' && state.target !== null) {
        const facts = state.preflight?.checks ?? []
        body.push(
          React.createElement(
            'div',
            { className: 'dsm-kv' },
            React.createElement('div', null, L('会话', 'Session'), '：', state.sessionTitle || state.sessionId),
            React.createElement('div', null, L('从', 'From'), '：', state.source?.path ?? '—'),
            React.createElement('div', null, L('到', 'To'), '：', state.target?.path ?? '—'),
          ),
        )
        body.push(
          React.createElement(
            'ul',
            { className: 'dsm-checks' },
            ...facts
              .filter((entry) => entry.severity === 'fatal')
              .map((entry) =>
                React.createElement(
                  'li',
                  { key: entry.id, className: entry.ok ? 'dsm-ok' : 'dsm-bad' },
                  entry.ok ? '✓ ' : '× ',
                  entry.title,
                ),
              ),
          ),
        )
      }
      if (state.phase === 'busy') {
        body.push(React.createElement('p', { className: 'dsm-muted' }, L('正在搬，别关窗口。', 'Hold on — no need to close anything.')))
      }
      if (state.phase === 'result') {
        const status = state.result?.status ?? 'failed'
        const tone = status === 'moved' ? 'dsm-ok' : status === 'queued' ? 'dsm-warn' : 'dsm-bad'
        body.push(
          React.createElement(
            'div',
            { className: `dsm-result ${tone}` },
            status === 'moved'
              ? [React.createElement(IconCheckCircleOutlineRegular, { key: 'i' }), L(' 已搬好', ' moved')]
              : status === 'queued'
                ? [React.createElement(IconLoadingOutlineRegular, { key: 'i' }), L(' 会话还在运行，已排队；重启后自动补做', ' queued: the session is live, it will finish after the next start')]
                : [React.createElement(IconWarningTriangleOutlineRegular, { key: 'i' }), ` ${describeFailure(state.result)}`],
          ),
        )
        if (state.error !== null) body.push(React.createElement('pre', { className: 'dsm-error' }, state.error))
        const backup = state.result?.backup
        if (backup !== undefined && backup !== null) {
          body.push(React.createElement('p', { className: 'dsm-muted' }, L('备份', 'Backup'), '：', backup.dir))
        }
      }

      const footer = []
      if (state.phase === 'confirm') {
        footer.push(React.createElement(Button, { key: 'go', variant: 'primary', onClick: () => void runMove() }, L('开始搬', 'Move it')))
        footer.push(React.createElement(Button, { key: 'back', variant: 'ghost', onClick: () => set({ phase: 'choose' }) }, L('返回', 'Back')))
      }
      if (state.phase === 'result') {
        footer.push(React.createElement(Button, { key: 'ok', variant: 'primary', onClick: close }, L('好', 'Done')))
      }
      if (state.phase === 'choose' || state.phase === 'busy') {
        footer.push(React.createElement(Button, { key: 'cancel', variant: 'ghost', onClick: close }, L('取消', 'Cancel')))
      }

      return React.createElement(
        Modal,
        { open: true, onClose: close, title, footer },
        React.createElement('div', { className: 'dsm-dialog-body' }, ...body),
      )
    }

    function ProjectSwitcher() {
      const [open, setOpen] = React.useState(false)
      const state = useStore()
      const pick = async (workspaceId) => {
        await switchProject(workspaceId)
        setOpen(false)
      }
      const projects = state.projects
      const active = projects?.activeProjectId ?? null
      // MRU entries are { id, at } (see lib/projects.js); they are used only to
      // order the list, never to decide which projects are selectable.
      const mru = projects?.mru ?? []
      const rank = new Map(mru.map((entry, index) => [entry.id, index]))
      const known = state.projectWorkspaces ?? []
      const knownIds = new Set(known.map((item) => item.id))
      const stale = mru
        .filter((entry) => !knownIds.has(entry.id))
        .map((entry) => ({ id: entry.id, title: null, path: null, sessionCount: null }))
      const choices = [...known, ...stale].sort((a, b) => {
        const ra = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER
        const rb = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER
        if (ra !== rb) return ra - rb
        return String(a.title ?? a.path ?? a.id).localeCompare(String(b.title ?? b.path ?? b.id))
      })

      const list = []
      list.push(
        React.createElement(
          'p',
          { className: 'dsm-hint' },
          L('选一个工作区记为当前项目；侧栏仍显示全部工作区。', 'Pick a workspace as the active project. The sidebar still shows every workspace.'),
        ),
      )
      if (choices.length === 0) {
        list.push(React.createElement('p', { className: 'dsm-muted' }, L('没有可用的工作区。', 'No workspaces available.')))
      }
      for (const workspace of choices) {
        list.push(
          React.createElement(
            Button,
            {
              key: workspace.id,
              variant: workspace.id === active ? 'primary' : 'ghost',
              block: true,
              className: 'dsm-choice-btn',
              title: workspace.path ?? workspace.id,
              onClick: () => void pick(workspace.id),
            },
            React.createElement(
              'span',
              { className: 'dsm-choice' },
              React.createElement(
                'span',
                { className: 'dsm-choice-head' },
                React.createElement('span', { className: 'dsm-choice-title' }, workspace.title || workspace.path || workspace.id),
                workspace.sessionCount === null || workspace.sessionCount === undefined
                  ? null
                  : React.createElement('span', { className: 'dsm-choice-count' }, `${workspace.sessionCount}`),
              ),
              workspace.path === null || workspace.path === undefined
                ? null
                : React.createElement('span', { className: 'dsm-choice-path' }, workspace.path),
            ),
          ),
        )
      }
      if (active !== null) {
        list.push(
          React.createElement('p', { className: 'dsm-hint' }, L('当前项目：', 'Active project: '), String(active)),
        )
      }
      if (state.projectError !== null) {
        list.push(React.createElement('p', { className: 'dsm-bad' }, state.projectError))
      }

      return React.createElement(
        React.Fragment,
        null,
        React.createElement(
          Tooltip,
          { label: L('切换项目', 'Switch project'), side: 'top', delayMs: 400 },
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'dsm-footer',
              onClick: () => {
                setOpen(true)
                void loadProjects()
              },
            },
            React.createElement(IconChevronsUpDownOutlineRegular, { size: 14 }),
            React.createElement('span', null, L('项目', 'Project')),
          ),
        ),
        open
          ? React.createElement(
              Modal,
              { open: true, onClose: () => setOpen(false), title: L('切换项目', 'Switch project') },
              state.projectPhase === 'loading'
                ? React.createElement('p', null, L('读取中…', 'Loading…'))
                : React.createElement('div', { className: 'dsm-projects' }, ...list),
            )
          : null,
      )
    }

    const STYLE_ID = 'dsh-session-mover-style'
    const CSS = `
.dsm-dialog-body{display:flex;flex-direction:column;gap:10px;min-width:420px}
.dsm-choice-btn{text-align:left;padding:10px 12px !important;border-radius:8px !important}
.dsm-choice{display:flex;flex-direction:column;gap:4px;width:100%;min-width:0}
.dsm-choice-head{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%}
.dsm-choice-title{font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dsm-choice-path{font-size:11px;opacity:.55;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.dsm-choice-count{font-size:11px;opacity:.7;background:rgba(127,127,127,.14);padding:1px 7px;border-radius:10px;flex:none}
.dsm-source{display:flex;flex-direction:column;gap:2px;background:rgba(127,127,127,.08);border-radius:8px;padding:6px 9px;font-size:11px;line-height:1.45}
.dsm-source-label{font-size:10px;opacity:.5}
.dsm-source-title{font-size:11px;font-weight:500}
.dsm-source-path{font-size:10px;opacity:.5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-hint{font-size:10px;opacity:.45;margin:0}
.dsm-muted{opacity:.6;font-size:11px;line-height:1.5;margin:0}
.dsm-kv{display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:1.6;word-break:break-all}
.dsm-checks{list-style:none;margin:8px 0;padding:0;font-size:12px;line-height:1.7}
.dsm-ok{color:#2e9e5b}
.dsm-bad{color:#d1453b}
.dsm-warn{color:#c99000}
.dsm-result{display:flex;align-items:center;gap:6px;font-size:13px;margin:8px 0}
.dsm-error{font-size:11px;white-space:pre-wrap;background:rgba(0,0,0,.06);padding:8px;border-radius:6px;max-height:180px;overflow:auto}
.dsm-projects{display:flex;flex-direction:column;gap:6px;min-width:360px}
.dsm-footer{display:inline-flex;align-items:center;gap:6px;background:none;border:0;padding:6px 8px;border-radius:6px;font:inherit;color:inherit;opacity:.75;cursor:pointer}
.dsm-footer:hover{opacity:1;background:rgba(127,127,127,.12)}
`

    function ensureStyle() {
      try {
        if (typeof document === 'undefined' || document.getElementById(STYLE_ID) !== null) return
        const tag = document.createElement('style')
        tag.id = STYLE_ID
        tag.textContent = CSS
        document.head.appendChild(tag)
      } catch {
        /* styling is cosmetic */
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ensureStyle()
        try {
          ctx.slots.inject('sidebar.workspaces.session.menu.item', () =>
            ctx.slots.register(
              {
                name: 'sidebar.workspaces.session.menu.item',
                id: 'session-mover',
                order: 250,
              },
              SessionMoverMenuItem,
            ),
          )
        } catch (error) {
          console.warn('[dsh-session-mover] menu item not registered:', error)
        }

        try {
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register({ name: 'shell.overlay', id: 'session-mover-dialog' }, MoverDialog),
          )
        } catch (error) {
          console.warn('[dsh-session-mover] dialog not registered:', error)
        }

        try {
          ctx.slots.inject('sidebar.footer.action', () =>
            ctx.slots.register(
              { name: 'sidebar.footer.action', id: 'session-mover-projects', order: 50 },
              ProjectSwitcher,
            ),
          )
        } catch (error) {
          console.warn('[dsh-session-mover] project switcher not registered:', error)
        }
      },
    }
  },
})
