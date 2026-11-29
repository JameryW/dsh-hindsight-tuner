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
.ht-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ht-summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-bottom:10px}
.ht-sidebar .ht-summary{grid-template-columns:repeat(2,minmax(0,1fr))}
.ht-stat{border:1px solid var(--dsw-alias-border,rgba(127,127,127,.2));border-radius:8px;padding:8px 9px;background:var(--dsw-alias-bg-secondary,rgba(127,127,127,.035));min-width:0}
.ht-stat-label{color:var(--dsw-alias-label-secondary,#6b7280);font-size:10px;letter-spacing:.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ht-stat-value{font-size:19px;font-weight:650;line-height:1.2;font-variant-numeric:tabular-nums;margin-top:2px}
.ht-stat-sub{color:var(--dsw-alias-label-secondary,#6b7280);font-size:10px;margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ht-text-ok{color:#178a50}
.ht-text-warn{color:#a96500}
.ht-text-bad{color:#c53b3b}
.ht-counts{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:7px}
.ht-count{border:1px solid var(--dsw-alias-border,rgba(127,127,127,.18));border-radius:6px;padding:2px 6px;font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.ht-count strong{color:var(--dsw-alias-label-primary,inherit);font-weight:650}
.ht-comp-row{margin-top:7px}
.ht-comp-row:first-child{margin-top:0}
.ht-comp-top{display:flex;justify-content:space-between;gap:10px;font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);margin-bottom:3px}
.ht-comp-top strong{color:var(--dsw-alias-label-primary,inherit);font-weight:600;font-variant-numeric:tabular-nums}
.ht-comp-bar{height:4px;border-radius:999px;background:rgba(127,127,127,.15);overflow:hidden}
.ht-comp-fill{height:100%;border-radius:999px;background:var(--dsw-alias-label-secondary,#8b93a1);opacity:.85}
.ht-failure{border-top:1px solid var(--dsw-alias-border,rgba(127,127,127,.16));margin-top:5px;padding-top:5px}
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
      if (health.ok) return `正常${health.latencyMs ? ` · ${health.latencyMs}ms` : ''}`
      return health.error ? `不可用` : '不可达'
    }

    function statusLabel(status) {
      const labels = {
        completed: '已完成',
        processing: '处理中',
        pending: '排队中',
        queued: '排队中',
        failed: '失败',
        in_progress: '处理中',
      }
      return labels[status] ?? status ?? '未知'
    }

    function injectLabel(mode) {
      if (mode === 'recall') return '直接召回'
      if (mode === 'pages') return '页面'
      if (mode === 'reflect') return '反思'
      return mode ?? '—'
    }

    function fmtChars(chars) {
      if (typeof chars !== 'number' || !Number.isFinite(chars)) return null
      return `~${Math.max(1, Math.round(chars / 4))} tok`
    }

    function Stat({ label, value, sub, tone }) {
      return h('div', { className: 'ht-stat' },
        h('div', { className: 'ht-stat-label' }, label),
        h('div', { className: `ht-stat-value${tone ? ` ht-text-${tone}` : ''}` }, value),
        sub ? h('div', { className: 'ht-stat-sub' }, sub) : null,
      )
    }

    function Summary(data) {
      const bank = data?.bank ?? {}
      const pages = data?.pages ?? {}
      const pending = bank.pendingConsolidation
      const failed = bank.failedOperations
      return h('div', { className: 'ht-summary' },
        h(Stat, { label: '记忆节点', value: fmtNumber(bank.nodes), sub: `观察 ${fmtNumber(bank.observations)}` }),
        h(Stat, { label: '文档', value: fmtNumber(bank.documents), sub: `页面 ${fmtNumber(pages.count)}` }),
        h(Stat, {
          label: '待整理',
          value: fmtNumber(pending),
          sub: pending === null || pending === undefined ? '—' : pending > 0 ? 'consolidation 排队' : '已清空',
          tone: pending === null || pending === undefined ? undefined : pending > 0 ? 'warn' : 'ok',
        }),
        h(Stat, {
          label: '失败操作',
          value: fmtNumber(failed),
          sub: failed === null || failed === undefined ? '—' : failed > 0 ? '需要检查' : '无错误',
          tone: failed === null || failed === undefined ? undefined : failed > 0 ? 'bad' : 'ok',
        }),
      )
    }

    function StatusCard(data) {
      const health = data?.server?.health
      return h(Card, { title: '运行状态' },
        h(Row, { label: '服务', value: h(Badge, { tone: healthTone(health) }, healthLabel(health)) }),
        h(Row, { label: '模式', value: data?.server?.mode ?? '—' }),
        h(Row, { label: '地址', value: data?.server?.apiUrl ?? '—' }),
        h(Row, { label: '策略', value: 'local-only' }),
        data?.server?.health?.database
          ? h(Row, { label: '数据库', value: data.server.health.database })
          : null,
        data?.server?.health?.error
          ? h('div', { className: 'ht-item-sub' }, data.server.health.error)
          : null,
      )
    }

    function BankCard(data) {
      const bank = data?.bank ?? {}
      return h(Card, { title: '记忆库' },
        h(Row, { label: '标识', value: bank.id ?? '—' }),
        h(Row, { label: '项目', value: bank.project ?? '—' }),
        h(Row, { label: '链接', value: fmtNumber(bank.totalLinks) }),
        h(Row, { label: '待整理', value: fmtNumber(bank.pendingConsolidation) }),
        h(Row, { label: '上次整理', value: bank.lastConsolidatedAt ? fmtAge(bank.lastConsolidatedAt) : '—' }),
        bank.lastMemoryWriteAt ? h(Row, { label: '最近写入', value: fmtAge(bank.lastMemoryWriteAt) }) : null,
        bank.failedConsolidation > 0 ? h(Row, { label: '整理失败', value: fmtNumber(bank.failedConsolidation) }) : null,
        bank.pausedMentalModels > 0 ? h(Row, { label: '暂停页面', value: fmtNumber(bank.pausedMentalModels) }) : null,
        bank.source ? h(Row, { label: '来源', value: bank.source }) : null,
        bank.error ? h('div', { className: 'ht-item-sub' }, bank.error) : null,
      )
    }

    function CompositionCard(data) {
      const bank = data?.bank ?? {}
      const types = bank.factTypes ?? {}
      const rows = [
        ['world', '世界'],
        ['experience', '经验'],
        ['observation', '观察'],
      ].map(([key, label]) => [key, label, typeof types[key] === 'number' ? types[key] : 0])
      const total = rows.reduce((sum, [, , value]) => sum + value, 0)
      const linkSummary = Object.entries(bank.linkTypes ?? {})
        .filter(([, value]) => typeof value === 'number')
        .sort((left, right) => right[1] - left[1])
        .slice(0, 3)
        .map(([type, value]) => `${type} ${fmtNumber(value)}`)
        .join(' · ')
      return h(Card, { title: '记忆构成' },
        total === 0
          ? h('div', { className: 'ht-empty' }, '暂无分类')
          : rows.map(([key, label, value]) => {
              const percent = total > 0 ? Math.round((value / total) * 100) : 0
              return h('div', { className: 'ht-comp-row', key },
                h('div', { className: 'ht-comp-top' },
                  h('span', null, label),
                  h('strong', null, `${fmtNumber(value)} · ${percent}%`),
                ),
                h('div', { className: 'ht-comp-bar' },
                  h('div', { className: 'ht-comp-fill', style: { width: `${percent}%` } }),
                ),
              )
            }),
        linkSummary ? h('div', { className: 'ht-item-sub', style: { marginTop: 7 } }, `链接 ${linkSummary}`) : null,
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
      const lastChars = fmtChars(history.lastInject?.chars)
      return h(Card, { title: '注入预算' },
        h(Row, { label: '模式', value: injectLabel(injection.autoInject) }),
        h(Row, { label: '每轮上限', value: cap !== null ? `${fmtNumber(cap)} tok/turn` : '—' }),
        h(Row, { label: '分档', value: tierText }),
        h(Row, { label: 'recall 上限', value: injection.recallMaxTokens !== null ? `${fmtNumber(injection.recallMaxTokens)} tok` : '—' }),
        h(Row, { label: '观察范围', value: injection.observationScopes ?? '—' }),
        h(Row, { label: '24h 注入', value: fmtNumber(injected) }),
        h(Row, { label: '24h 截断', value: fmtNumber(capped) }),
        cap !== null
          ? h('div', { className: 'ht-bar', title: `${capped}/${injected} capped` },
              h('div', { className: 'ht-bar-fill', style: { width: `${Math.round(capRatio * 100)}%` } }))
          : null,
        h(Row, { label: '24h 节省', value: `${fmtNumber(history.savedTokens)} tok` }),
        history.lastInject?.at
          ? h(Row, { label: '最近注入', value: `${fmtAge(history.lastInject.at)}${lastChars ? ` · ${lastChars}` : ''}` })
          : null,
      )
    }

    function PagesCard(data) {
      const rows = data?.pages?.rows ?? []
      const stale = data?.pages?.staleCount ?? rows.filter((page) => page.stale).length
      const fresh = data?.pages?.freshCount ?? rows.length - stale
      return h(Card, { title: '页面' },
        h('div', { className: 'ht-counts' },
          h('span', { className: 'ht-count' }, '共 ', h('strong', null, fmtNumber(data?.pages?.count ?? rows.length))),
          h('span', { className: 'ht-count' }, '新鲜 ', h('strong', { className: fresh > 0 ? 'ht-text-ok' : '' }, fmtNumber(fresh))),
          h('span', { className: 'ht-count' }, '陈旧 ', h('strong', { className: stale > 0 ? 'ht-text-warn' : '' }, fmtNumber(stale))),
        ),
        rows.length === 0
          ? h('div', { className: 'ht-empty' }, data?.pages?.ok === false ? '页面不可用' : '暂无页面')
          : h('div', { className: 'ht-list' }, rows.slice(0, 8).map((page) =>
              h('div', { className: 'ht-item', key: page.id ?? page.name },
                h('div', { className: 'ht-item-main' },
                  h('div', { className: 'ht-item-title' }, page.name),
                  page.description ? h('div', { className: 'ht-item-sub' }, page.description.slice(0, 90)) : null,
                  page.lastRefreshFailedAt ? h('div', { className: 'ht-item-sub' }, `刷新失败 ${fmtAge(page.lastRefreshFailedAt)}`) : null,
                ),
                h(Badge, { tone: page.stale ? 'warn' : 'ok' }, page.stale ? '陈旧' : '新鲜'),
              ))),
      )
    }

    function operationTone(status) {
      if (status === 'failed') return 'bad'
      if (status === 'processing' || status === 'pending' || status === 'queued') return 'warn'
      if (status === 'completed') return 'ok'
      return 'neutral'
    }

    function OperationsCard(data) {
      const rows = data?.operations?.rows ?? []
      const counts = data?.bank?.operationsByStatus ?? {}
      const countRows = ['pending', 'processing', 'completed', 'failed']
        .filter((status) => typeof counts[status] === 'number')
        .map((status) => h('span', { className: 'ht-count', key: status }, statusLabel(status), ' ', h('strong', null, fmtNumber(counts[status]))))
      return h(Card, { title: '操作队列' },
        countRows.length > 0 ? h('div', { className: 'ht-counts' }, countRows) : null,
        rows.length === 0
          ? h('div', { className: 'ht-empty' }, data?.operations?.ok === false ? '操作队列不可用' : '暂无操作')
          : h('div', { className: 'ht-list' }, rows.slice(0, 8).map((op) =>
              h('div', { className: 'ht-item', key: op.id ?? `${op.taskType}-${op.createdAt}` },
                h('div', { className: 'ht-item-main' },
                  h('div', { className: 'ht-item-title' }, op.taskType),
                  h('div', { className: 'ht-item-sub' },
                    [
                      op.stage,
                      op.status !== 'completed' && op.processed !== null && op.total !== null ? `${op.processed}/${op.total}` : null,
                      op.createdAt ? fmtAge(op.createdAt) : null,
                    ]
                      .filter(Boolean)
                      .join(' · ') || '—',
                  ),
                ),
                h(Badge, { tone: operationTone(op.status) }, statusLabel(op.status)),
              ))),
      )
    }

    function SessionCard(data) {
      const session = data?.runtime?.session
      if (!session) return null
      return h(Card, { title: '当前会话' },
        h(Row, { label: '轮次', value: fmtNumber(session.turns) }),
        h(Row, { label: '最近注入', value: `${fmtNumber(session.lastTokens)} tok` }),
        h(Row, { label: '最大注入', value: `${fmtNumber(session.maxTokens)} tok` }),
        h(Row, { label: '截断', value: fmtNumber(session.capped) }),
        h(Row, { label: '丢弃', value: fmtNumber(session.dropped) }),
        h(Row, { label: '分档', value: session.tier ?? '—' }),
      )
    }

    function ActivityCard(data) {
      const history = data?.injection?.history ?? {}
      const failure = history.lastFailure
      const success = history.lastSuccess
      const lastInject = history.lastInject
      const failureAge = failure?.at ? Date.now() - Date.parse(failure.at) : Number.NaN
      const historicalFailure = Number.isFinite(failureAge) && failureAge > 3_600_000
      return h(Card, { title: '最近活动' },
        lastInject?.at
          ? h(Row, { label: '最近注入', value: `${fmtAge(lastInject.at)}${fmtChars(lastInject.chars) ? ` · ${fmtChars(lastInject.chars)}` : ''}` })
          : h('div', { className: 'ht-empty' }, '暂无注入记录'),
        success?.at
          ? h(Row, { label: '最近成功', value: `${fmtAge(success.at)}${success.event ? ` · ${success.event}` : ''}` })
          : null,
        failure
          ? h('div', { className: 'ht-failure' },
              h('div', { className: 'ht-row' },
                h('span', { className: 'ht-row-label' }, historicalFailure ? '历史失败' : '最近失败'),
                h('span', { className: `ht-row-value ${failure.status && !historicalFailure ? 'ht-text-bad' : ''}` }, `${fmtAge(failure.at)}${failure.status ? ` · HTTP ${failure.status}` : ''}`),
              ),
              h('div', { className: 'ht-item-sub' }, `${failure.event ?? 'error'}${failure.error ? ` · ${failure.error}` : ''}`),
            )
          : h('div', { className: 'ht-empty' }, '没有失败记录'),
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
              h('div', { className: 'ht-title-row' },
                h('div', { className: 'ht-title' }, '记忆系统'),
                data ? h(Badge, { tone: healthTone(data.server?.health) }, healthLabel(data.server?.health)) : null,
              ),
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
                h(Summary, data),
                h('div', { className: 'ht-grid' },
                  h(StatusCard, data),
                  h(BankCard, data),
                  h(CompositionCard, data),
                  h(InjectionCard, data),
                  h(SessionCard, data),
                  h(OperationsCard, data),
                  h(PagesCard, data),
                ),
                h('div', { style: { marginTop: 10 } },
                  h(ActivityCard, data),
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
