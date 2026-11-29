/**
 * Browser half of @jameryw/dsh-hindsight-tuner.
 *
 * The DSH client module loader loads this file as a classic script; the factory
 * receives the shared React runtime. The panel reads its data through the
 * same-origin route registered by the host half, because the local Hindsight
 * daemon does not send CORS headers.
 *
 * The first version is intentionally read-only: no seed, forget, consolidate or
 * config writes are exposed here.
 */
window.__ModuleLoader__.load({
  id: '@jameryw/dsh-hindsight-tuner',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const SIDEBAR_ID = 'hindsight-tuner'
    const LEFT_ID = 'memory-system'
    const STYLE_ID = 'hindsight-tuner-ui'

    const styles = `
.ht-root{box-sizing:border-box;padding:14px 16px 22px;color:var(--dsw-alias-label-primary,inherit);font-size:12px;line-height:1.5;height:100%;overflow:auto}
.ht-root.ht-sidebar{padding:10px 12px 18px}
.ht-root.ht-left{padding:18px 20px 24px}
.ht-left .ht-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
.ht-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:12px}
.ht-title{font-size:15px;font-weight:650;letter-spacing:.01em}
.ht-sub{margin-top:2px;color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;word-break:break-all}
.ht-actions{display:flex;gap:8px;align-items:center;flex-shrink:0}
.ht-btn{appearance:none;border:1px solid var(--dsw-alias-border,rgba(127,127,127,.28));background:var(--dsw-alias-bg-secondary,rgba(127,127,127,.06));color:inherit;border-radius:7px;padding:5px 9px;font:inherit;font-size:11px;cursor:pointer}
.ht-btn:hover{background:var(--dsw-alias-bg-tertiary,rgba(127,127,127,.12))}
.ht-btn[disabled]{opacity:.55;cursor:default}
.ht-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.ht-sidebar .ht-grid{grid-template-columns:minmax(0,1fr)}
.ht-card{border:1px solid var(--dsw-alias-border,rgba(127,127,127,.22));border-radius:9px;padding:10px 11px;background:var(--dsw-alias-bg-secondary,rgba(127,127,127,.035));min-width:0}
.ht-card-title{font-size:11px;font-weight:650;color:var(--dsw-alias-label-secondary,#6b7280);letter-spacing:.02em;margin-bottom:7px;text-transform:uppercase}
.ht-row{display:flex;justify-content:space-between;gap:12px;padding:2px 0;min-width:0}
.ht-row-label{color:var(--dsw-alias-label-secondary,#6b7280);flex-shrink:0}
.ht-row-value{text-align:right;word-break:break-all;font-variant-numeric:tabular-nums}
.ht-big{font-size:20px;font-weight:650;line-height:1.15;font-variant-numeric:tabular-nums}
.ht-muted{color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px}
.ht-badge{display:inline-flex;align-items:center;gap:5px;border-radius:999px;padding:2px 7px;font-size:10px;font-weight:600;white-space:nowrap}
.ht-badge:before{content:"";width:5px;height:5px;border-radius:50%;background:currentColor}
.ht-ok{color:#178a50;background:rgba(23,138,80,.10)}
.ht-warn{color:#a96500;background:rgba(169,101,0,.10)}
.ht-bad{color:#c53b3b;background:rgba(197,59,59,.10)}
.ht-neutral{color:var(--dsw-alias-label-secondary,#6b7280);background:rgba(127,127,127,.10)}
.ht-list{display:flex;flex-direction:column;gap:6px}
.ht-item{display:flex;justify-content:space-between;gap:10px;padding:5px 0;border-top:1px solid var(--dsw-alias-border,rgba(127,127,127,.16))}
.ht-item:first-child{border-top:0;padding-top:0}
.ht-item-main{min-width:0;word-break:break-word}
.ht-item-title{font-weight:550}
.ht-item-sub{color:var(--dsw-alias-label-secondary,#6b7280);font-size:10px;margin-top:1px;word-break:break-all}
.ht-error{border:1px solid rgba(197,59,59,.32);background:rgba(197,59,59,.07);color:#b33333;border-radius:8px;padding:9px 10px;margin-bottom:10px;word-break:break-word}
.ht-loading{color:var(--dsw-alias-label-secondary,#6b7280);padding:18px 0;text-align:center}
.ht-empty{color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;padding:3px 0}
.ht-foot{margin-top:12px;color:var(--dsw-alias-label-secondary,#6b7280);font-size:10px;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap}
.ht-bar{height:5px;border-radius:999px;background:rgba(127,127,127,.16);overflow:hidden;margin:5px 0 2px}
.ht-bar-fill{height:100%;border-radius:999px;background:currentColor;opacity:.65}
`

    function installStyles() {
      if (typeof document === 'undefined') return
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = styles
      document.head.appendChild(style)
    }

    function fmtNumber(value) {
      return typeof value === 'number' && Number.isFinite(value)
        ? value.toLocaleString('zh-CN')
        : '—'
    }

    function fmtAge(iso) {
      if (typeof iso !== 'string') return '—'
      const at = Date.parse(iso)
      if (!Number.isFinite(at)) return '—'
      const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
      if (seconds < 60) return `${seconds} 秒前`
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) return `${minutes} 分钟前`
      const hours = Math.round(minutes / 60)
      if (hours < 48) return `${hours} 小时前`
      return `${Math.round(hours / 24)} 天前`
    }

    function fmtClock(iso) {
      if (typeof iso !== 'string') return '—'
      const date = new Date(iso)
      if (!Number.isFinite(date.getTime())) return '—'
      return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    }

    function currentSessionId(props) {
      if (typeof props?.sessionId === 'string' && props.sessionId !== '') return props.sessionId
      try {
        const raw = localStorage.getItem('dsh.sessions.current')
        if (raw === null) return null
        const parsed = JSON.parse(raw)
        return typeof parsed?.sessionId === 'string' ? parsed.sessionId : null
      } catch {
        return null
      }
    }

    function sessionCwd(ctx, sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return null
      try {
        const sessions = ctx.get?.('sessions') ?? ctx.sessions
        const snapshot = sessions?.list?.getSnapshot?.()
        const cwd = snapshot?.byId?.[sessionId]?.cwd
        return typeof cwd === 'string' && cwd !== '' ? cwd : null
      } catch {
        return null
      }
    }

    function useSnapshot(ctx, props) {
      const [state, setState] = React.useState({ loading: true, data: null, error: null })
      const alive = React.useRef(true)
      const inflight = React.useRef(false)
      const sessionId = currentSessionId(props)
      const refresh = React.useCallback(async () => {
        if (inflight.current) return
        inflight.current = true
        setState((previous) => ({ ...previous, loading: true }))
        try {
          const params = new URLSearchParams()
          if (sessionId) params.set('sessionId', sessionId)
          const cwd = sessionCwd(ctx, sessionId)
          if (cwd) params.set('cwd', cwd)
          const query = params.toString()
          const response = await fetch(`api/hindsight-tuner/snapshot${query ? `?${query}` : ''}`, {
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
          })
          if (!response.ok) {
            throw new Error(`snapshot returned HTTP ${response.status}`)
          }
          const data = await response.json()
          if (!alive.current) return
          setState({ loading: false, data, error: data?.ok === false ? (data.error ?? '记忆系统不可用') : null })
        } catch (error) {
          if (!alive.current) return
          setState({ loading: false, data: null, error: String(error?.message ?? error) })
        } finally {
          inflight.current = false
        }
      }, [ctx, sessionId])

      React.useEffect(() => {
        alive.current = true
        refresh()
        const timer = setInterval(refresh, 15000)
        return () => {
          alive.current = false
          clearInterval(timer)
        }
      }, [refresh])

      return { ...state, refresh }
    }

    function Badge({ tone, children }) {
      return h('span', { className: `ht-badge ht-${tone}` }, children)
    }

    function Row({ label, value }) {
      return h('div', { className: 'ht-row' }, h('span', { className: 'ht-row-label' }, label), h('span', { className: 'ht-row-value' }, value))
    }

    function Card({ title, children }) {
      return h('section', { className: 'ht-card' }, h('div', { className: 'ht-card-title' }, title), children)
    }

    function healthTone(health) {
      if (!health) return 'neutral'
      if (health.ok) return 'ok'
      return health.status > 0 ? 'warn' : 'bad'
    }

    function healthLabel(health) {
      if (!health) return '未知'
      if (health.ok) return `healthy${health.latencyMs ? ` · ${health.latencyMs}ms` : ''}`
      return health.error ? `不可用` : 'unreachable'
    }

    function StatusCard(data) {
      const health = data?.server?.health
      return h(Card, { title: '运行状态' },
        h(Row, { label: 'daemon', value: h(Badge, { tone: healthTone(health) }, healthLabel(health)) }),
        h(Row, { label: '模式', value: data?.server?.mode ?? '—' }),
        h(Row, { label: '地址', value: data?.server?.apiUrl ?? '—' }),
        h(Row, { label: '策略', value: 'local-only' }),
        data?.server?.health?.database
          ? h(Row, { label: 'database', value: data.server.health.database })
          : null,
        data?.server?.health?.error
          ? h('div', { className: 'ht-item-sub' }, data.server.health.error)
          : null,
      )
    }

    function BankCard(data) {
      const bank = data?.bank ?? {}
      return h(Card, { title: '记忆库' },
        h(Row, { label: 'bank', value: bank.id ?? '—' }),
        h(Row, { label: 'nodes', value: fmtNumber(bank.nodes) }),
        h(Row, { label: 'observations', value: fmtNumber(bank.observations) }),
        h(Row, { label: 'documents', value: fmtNumber(bank.documents) }),
        h(Row, { label: 'pending consolidation', value: fmtNumber(bank.pendingConsolidation) }),
        h(Row, { label: 'failed operations', value: fmtNumber(bank.failedOperations) }),
        bank.lastConsolidatedAt
          ? h(Row, { label: 'last consolidation', value: fmtAge(bank.lastConsolidatedAt) })
          : null,
        bank.error ? h('div', { className: 'ht-item-sub' }, bank.error) : null,
      )
    }

    function InjectionCard(data) {
      const injection = data?.injection ?? {}
      const history = injection.history ?? {}
      const tiers = injection.budgetTiers
      const tierText = tiers && typeof tiers === 'object'
        ? `light ${fmtNumber(tiers.light)} / normal ${fmtNumber(tiers.normal)} / deep ${fmtNumber(tiers.deep)}`
        : '—'
      const cap = typeof injection.maxInjectTokens === 'number' ? injection.maxInjectTokens : null
      const capped = typeof history.capped === 'number' ? history.capped : 0
      const injected = typeof history.injected === 'number' ? history.injected : 0
      const capRatio = cap && cap > 0 ? Math.min(1, capped / Math.max(1, injected)) : 0
      return h(Card, { title: '注入预算' },
        h(Row, { label: 'autoInject', value: injection.autoInject ?? '—' }),
        h(Row, { label: 'cap', value: cap !== null ? `${fmtNumber(cap)} tok/turn` : '—' }),
        h(Row, { label: 'tiers', value: tierText }),
        h(Row, { label: '24h injections', value: fmtNumber(injected) }),
        h(Row, { label: '24h capped', value: fmtNumber(capped) }),
        cap !== null
          ? h('div', { className: 'ht-bar', title: `${capped}/${injected} capped` },
              h('div', { className: 'ht-bar-fill', style: { width: `${Math.round(capRatio * 100)}%` } }))
          : null,
        h(Row, { label: '24h saved', value: `${fmtNumber(history.savedTokens)} tok` }),
        history.lastInject?.at
          ? h(Row, { label: 'last inject', value: `${fmtAge(history.lastInject.at)}${history.lastInject.tokens ? ` · ${fmtNumber(history.lastInject.tokens)} tok` : ''}` })
          : null,
      )
    }

    function PagesCard(data) {
      const rows = data?.pages?.rows ?? []
      return h(Card, { title: `页面 · ${fmtNumber(data?.pages?.count ?? rows.length)}` },
        rows.length === 0
          ? h('div', { className: 'ht-empty' }, data?.pages?.ok === false ? '页面不可用' : '暂无页面')
          : h('div', { className: 'ht-list' }, rows.slice(0, 8).map((page) =>
              h('div', { className: 'ht-item', key: page.id ?? page.name },
                h('div', { className: 'ht-item-main' },
                  h('div', { className: 'ht-item-title' }, page.name),
                  page.description ? h('div', { className: 'ht-item-sub' }, page.description.slice(0, 90)) : null,
                ),
                h(Badge, { tone: page.stale ? 'warn' : 'ok' }, page.stale ? 'stale' : 'fresh'),
              ))),
      )
    }

    function OperationsCard(data) {
      const rows = data?.operations?.rows ?? []
      return h(Card, { title: '操作队列' },
        rows.length === 0
          ? h('div', { className: 'ht-empty' }, data?.operations?.ok === false ? '操作队列不可用' : '暂无操作')
          : h('div', { className: 'ht-list' }, rows.slice(0, 7).map((op) =>
              h('div', { className: 'ht-item', key: op.id ?? `${op.taskType}-${op.createdAt}` },
                h('div', { className: 'ht-item-main' },
                  h('div', { className: 'ht-item-title' }, op.taskType),
                  h('div', { className: 'ht-item-sub' }, [op.stage, op.createdAt ? fmtClock(op.createdAt) : null].filter(Boolean).join(' · ') || '—'),
                ),
                h(Badge, { tone: op.status === 'completed' ? 'ok' : op.status === 'failed' ? 'bad' : 'neutral' }, op.status),
              ))),
      )
    }

    function MemoryIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
        focusable: 'false',
      },
        h('circle', { cx: 8, cy: 3.2, r: 1.5, stroke: 'currentColor', strokeWidth: 1.1 }),
        h('circle', { cx: 3.4, cy: 11.2, r: 1.5, stroke: 'currentColor', strokeWidth: 1.1 }),
        h('circle', { cx: 12.6, cy: 11.2, r: 1.5, stroke: 'currentColor', strokeWidth: 1.1 }),
        h('path', {
          d: 'M6.9 4.4 4.3 9.9M9.1 4.4l2.6 5.5M4.9 11.2h6.2',
          stroke: 'currentColor',
          strokeWidth: 1.1,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    function makePanel(ctx, host) {
      const openSidebar = () => {
        try {
          const sidebar = ctx.get?.('sidebarRight') ?? ctx.sidebarRight
          if (sidebar && typeof sidebar.openTab === 'function') {
            sidebar.openTab(SIDEBAR_ID)
            return true
          }
        } catch { /* the sidebar package may not be composed */ }
        return false
      }

      return function Panel(props) {
        installStyles()
        const snapshot = useSnapshot(ctx, props)
        const data = snapshot.data
        const bankId = data?.bank?.id ?? '记忆系统'
        let sidebar = null
        try { sidebar = ctx.get?.('sidebarRight') ?? ctx.sidebarRight } catch { sidebar = null }
        const canOpenSidebar = host === 'conversation' && sidebar !== null && typeof sidebar?.openTab === 'function'
        const rootClass = host === 'sidebar'
          ? 'ht-root ht-sidebar'
          : host === 'left'
            ? 'ht-root ht-left'
            : 'ht-root'
        return h('div', { className: rootClass },
          h('div', { className: 'ht-head' },
            h('div', null,
              h('div', { className: 'ht-title' }, '记忆系统'),
              h('div', { className: 'ht-sub' }, bankId),
            ),
            h('div', { className: 'ht-actions' },
              canOpenSidebar
                ? h('button', {
                    type: 'button',
                    className: 'ht-btn',
                    onClick: () => { if (!openSidebar()) snapshot.refresh() },
                    title: '在右侧栏打开',
                  }, '右侧栏')
                : null,
              h('button', {
                type: 'button',
                className: 'ht-btn',
                onClick: snapshot.refresh,
                disabled: snapshot.loading,
              }, snapshot.loading ? '刷新中…' : '刷新'),
            ),
          ),
          snapshot.error ? h('div', { className: 'ht-error' }, snapshot.error) : null,
          !data && snapshot.loading ? h('div', { className: 'ht-loading' }, '正在读取本地记忆系统…') : null,
          data
            ? h(React.Fragment, null,
                h('div', { className: 'ht-grid' },
                  h(StatusCard, data),
                  h(BankCard, data),
                  h(InjectionCard, data),
                  h(PagesCard, data),
                ),
                h('div', { className: 'ht-grid', style: { marginTop: 10 } },
                  h(OperationsCard, data),
                  h(Card, { title: '最近失败' },
                    data.injection?.history?.lastFailure
                      ? h(React.Fragment, null,
                          h(Row, { label: '时间', value: fmtAge(data.injection.history.lastFailure.at) }),
                          h(Row, { label: '事件', value: data.injection.history.lastFailure.event ?? '—' }),
                          h('div', { className: 'ht-item-sub' }, data.injection.history.lastFailure.error ?? ''),
                        )
                      : h('div', { className: 'ht-empty' }, '暂无失败记录'),
                  ),
                ),
                h('div', { className: 'ht-foot' },
                  h('span', null, `更新于 ${fmtClock(data.generatedAt)}`),
                  h('span', null, data.configPath ?? ''),
                ),
              )
            : null,
        )
      }
    }

    function registerSidebar(ctx) {
      const disposers = []
      const add = (dispose) => { if (typeof dispose === 'function') disposers.push(dispose) }
      const cleanup = () => {
        for (const dispose of disposers.splice(0)) {
          try { dispose() } catch { /* already gone */ }
        }
      }
      try {
        add(ctx.sidebarRightTabs.register({
          id: SIDEBAR_ID,
          kind: SIDEBAR_ID,
          title: () => '记忆系统',
          guide: [{
            id: SIDEBAR_ID,
            order: 30,
            title: () => '记忆系统',
            description: () => '查看本地记忆系统的运行状态、注入预算与 consolidation 队列。',
          }],
        }))
        add(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: SIDEBAR_ID,
        }, makePanel(ctx, 'sidebar'))))
        add(ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: SIDEBAR_ID,
        }, () => h('span', null, '记忆系统'))))
      } catch {
        cleanup()
        return () => {}
      }
      return cleanup
    }

    function registerLeftPanel(ctx) {
      const disposers = []
      const add = (dispose) => { if (typeof dispose === 'function') disposers.push(dispose) }
      const cleanup = () => {
        for (const dispose of disposers.splice(0)) {
          try { dispose() } catch { /* already gone */ }
        }
      }
      try {
        add(ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: LEFT_ID,
        }, makePanel(ctx, 'left'))))
        add(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: LEFT_ID,
          order: 30,
          label: () => '记忆系统',
        }, MemoryIcon)))
      } catch {
        cleanup()
        return () => {}
      }
      return cleanup
    }

    function apply(ctx) {
      installStyles()
      ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view',
        id: 'hindsight-tuner',
        order: 30,
        label: () => '记忆系统',
      }, makePanel(ctx, 'conversation')))
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => registerLeftPanel(ctx), 'hindsight-tuner: left overview')
      } else {
        registerLeftPanel(ctx)
      }

      if (typeof ctx.inject === 'function') {
        ctx.inject(['sidebarRightTabs'], (sidebarCtx) => registerSidebar(sidebarCtx))
      }
    }

    return {
      name: '@jameryw/dsh-hindsight-tuner',
      inject: ['slots'],
      apply,
    }
  },
})
