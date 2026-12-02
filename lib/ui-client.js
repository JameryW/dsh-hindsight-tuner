/**
 * Browser half of @jameryw/dsh-hindsight-tuner.
 *
 * The DSH client module loader loads this file as a classic script; the factory
 * receives the shared React runtime. The panel reads its data through the
 * same-origin route registered by the host half, because the local Hindsight
 * daemon does not send CORS headers.
 *
 * The dashboard is intentionally read-only: no seed, forget, consolidate or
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
    const UI_VERSION = '0.55.0'

    const styles = `
.ht-root {
  --ht-card: var(--dsw-alias-bg-layer-1, #ffffff);
  --ht-card-strong: var(--dsw-alias-bg-layer-2, #f6f7fa);
  --ht-border: var(--dsw-alias-border-l1, rgba(20, 24, 36, .1));
  --ht-border-strong: var(--dsw-alias-border-l2, rgba(20, 24, 36, .18));
  --ht-label: var(--dsw-alias-label-primary, #1f2329);
  --ht-muted: var(--dsw-alias-label-secondary, #6b7280);
  --ht-subtle: var(--dsw-alias-label-tertiary, #9aa1ad);
  --ht-brand: var(--dsw-alias-brand-primary, #5b8cff);
  --ht-success: var(--dsw-alias-state-success-primary, #1a9d65);
  --ht-warn: var(--dsw-alias-state-warn-primary, #b7791f);
  --ht-danger: var(--dsw-alias-state-error-primary, #d14343);
  --ht-business: var(--dsw-alias-state-business-primary, #7c5cff);
  --ht-shadow: var(--dsw-shadow-lv1, 0 1px 3px rgba(20, 24, 36, .06));
  box-sizing: border-box;
  height: 100%;
  overflow: auto;
  overflow-x: hidden;
  padding: 20px 22px 30px;
  color: var(--ht-label);
  font-size: 12px;
  line-height: 1.5;
  background: radial-gradient(1000px 300px at 16% -12%, color-mix(in srgb, var(--ht-brand) 6%, transparent), transparent 72%);
}
.ht-root * { box-sizing: border-box; }
.ht-root.ht-sidebar { padding: 10px 11px 18px; font-size: 11.5px; }
.ht-root.ht-left { padding: 24px 26px 36px; }
.ht-shell { display: flex; flex-direction: column; gap: 14px; min-width: 0; max-width: 1120px; margin: 0 auto; }
.ht-sidebar .ht-shell { gap: 10px; max-width: none; }
.ht-hero { position: relative; display: flex; align-items: flex-start; justify-content: space-between; gap: 18px; overflow: hidden; padding: 19px 21px; border: 1px solid var(--ht-border); border-radius: 16px; background: linear-gradient(135deg, color-mix(in srgb, var(--ht-brand) 11%, var(--ht-card)), var(--ht-card) 64%); box-shadow: var(--ht-shadow); }
.ht-hero::after { position: absolute; top: -90px; right: -50px; width: 240px; height: 240px; border-radius: 50%; background: radial-gradient(circle, color-mix(in srgb, var(--ht-brand) 18%, transparent), transparent 68%); content: ""; pointer-events: none; }
.ht-hero-main { position: relative; min-width: 0; z-index: 1; }
.ht-eyebrow { margin-bottom: 6px; color: var(--ht-muted); font-size: 9px; font-weight: 700; letter-spacing: .16em; text-transform: uppercase; }
.ht-title { margin: 0; font-size: 24px; font-weight: 700; letter-spacing: -.02em; line-height: 1.15; }
.ht-hero-sub { margin-top: 6px; color: var(--ht-muted); font-size: 11px; word-break: break-all; }
.ht-hero-meta { margin-top: 5px; color: var(--ht-subtle); font-size: 10px; }
.ht-hero-actions { position: relative; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; z-index: 1; }
.ht-status { display: inline-flex; align-items: center; gap: 6px; padding: 4px 9px; border: 1px solid currentColor; border-radius: 999px; background: color-mix(in srgb, currentColor 8%, transparent); font-size: 10px; font-weight: 600; white-space: nowrap; }
.ht-status-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 15%, transparent); }
.ht-status-ok { color: var(--ht-success); }
.ht-status-warn { color: var(--ht-warn); }
.ht-status-bad { color: var(--ht-danger); }
.ht-status-neutral { color: var(--ht-muted); }
.ht-btn { display: inline-flex; align-items: center; justify-content: center; gap: 5px; appearance: none; border: 1px solid var(--ht-border); border-radius: 9px; padding: 6px 10px; background: var(--ht-card); color: var(--ht-label); font: inherit; font-size: 11px; font-weight: 550; cursor: pointer; transition: background .16s ease, border-color .16s ease, transform .16s ease; }
.ht-btn:hover { border-color: var(--ht-border-strong); background: var(--ht-card-strong); }
.ht-btn:active { transform: translateY(1px); }
.ht-btn:disabled { cursor: default; opacity: .55; }
.ht-btn-primary { border-color: transparent; background: var(--ht-brand); color: var(--dsw-alias-label-primary-foreground, #fff); }
.ht-btn-primary:hover { border-color: transparent; background: color-mix(in srgb, var(--ht-brand) 86%, #000); }
.ht-summary { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.ht-sidebar .ht-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.ht-stat { display: flex; align-items: flex-start; gap: 10px; min-width: 0; padding: 13px 13px 12px; border: 1px solid var(--ht-border); border-radius: 13px; background: linear-gradient(135deg, color-mix(in srgb, var(--ht-accent) 7%, var(--ht-card)), var(--ht-card) 62%); box-shadow: var(--ht-shadow); transition: border-color .16s ease, transform .16s ease; }
.ht-stat:hover { border-color: var(--ht-border-strong); transform: translateY(-1px); }
.ht-stat-icon { display: grid; place-items: center; flex: none; width: 29px; height: 29px; border-radius: 9px; background: color-mix(in srgb, var(--ht-accent) 12%, transparent); color: var(--ht-accent); }
.ht-stat-body { min-width: 0; }
.ht-stat-label { color: var(--ht-muted); font-size: 10px; font-weight: 600; letter-spacing: .03em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ht-stat-value { margin-top: 2px; font-size: 22px; font-weight: 700; line-height: 1.1; font-variant-numeric: tabular-nums; letter-spacing: -.02em; }
.ht-stat-sub { margin-top: 3px; color: var(--ht-subtle); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ht-sidebar .ht-stat { padding: 10px; gap: 8px; }
.ht-sidebar .ht-stat-icon { width: 25px; height: 25px; border-radius: 7px; }
.ht-sidebar .ht-stat-value { font-size: 18px; }
.ht-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 11px; align-items: stretch; }
.ht-sidebar .ht-grid { grid-template-columns: minmax(0, 1fr); gap: 9px; }
.ht-left .ht-grid { grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); }
.ht-card { min-width: 0; height: 100%; padding: 13px 14px 14px; border: 1px solid var(--ht-border); border-radius: 14px; background: linear-gradient(160deg, color-mix(in srgb, var(--ht-accent) 3%, var(--ht-card)), var(--ht-card) 58%); box-shadow: var(--ht-shadow); transition: border-color .16s ease, box-shadow .16s ease; }
.ht-card-full { grid-column: 1 / -1; }
.ht-card:hover { border-color: var(--ht-border-strong); box-shadow: var(--dsw-shadow-lv2, 0 3px 10px rgba(0, 0, 0, .07)); }
.ht-card-head { display: flex; align-items: center; gap: 8px; min-height: 22px; margin-bottom: 9px; }
.ht-card-icon { display: grid; place-items: center; flex: none; width: 23px; height: 23px; border-radius: 7px; background: color-mix(in srgb, var(--ht-accent) 12%, var(--ht-card-strong)); color: var(--ht-accent); }
.ht-card-title { min-width: 0; overflow: hidden; color: var(--ht-label); font-size: 11px; font-weight: 650; letter-spacing: .02em; text-overflow: ellipsis; white-space: nowrap; }
.ht-card-trailing { margin-left: auto; display: flex; align-items: center; gap: 5px; flex-wrap: wrap; justify-content: flex-end; }
.ht-card-count { color: var(--ht-subtle); font-size: 10px; font-variant-numeric: tabular-nums; }
.ht-field { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; min-width: 0; padding: 4px 0; border-bottom: 1px solid color-mix(in srgb, var(--ht-border) 70%, transparent); }
.ht-field:last-child { border-bottom: 0; }
.ht-field-label { flex: none; color: var(--ht-muted); font-size: 10px; }
.ht-field-value { min-width: 0; color: var(--ht-label); font-size: 11px; text-align: right; word-break: break-word; }
.ht-field-value.ht-mono { font-family: var(--dsw-font-family-mono, ui-monospace, monospace); font-size: 10px; }
.ht-badge { display: inline-flex; align-items: center; gap: 5px; max-width: 100%; padding: 2px 7px; border-radius: 999px; font-size: 9px; font-weight: 650; white-space: nowrap; }
.ht-badge-dot { width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
.ht-badge-ok { color: var(--ht-success); background: color-mix(in srgb, var(--ht-success) 11%, transparent); }
.ht-badge-warn { color: var(--ht-warn); background: color-mix(in srgb, var(--ht-warn) 11%, transparent); }
.ht-badge-bad { color: var(--ht-danger); background: color-mix(in srgb, var(--ht-danger) 11%, transparent); }
.ht-badge-neutral { color: var(--ht-muted); background: color-mix(in srgb, var(--ht-muted) 12%, transparent); }
.ht-badge-business { color: var(--ht-business); background: color-mix(in srgb, var(--ht-business) 11%, transparent); }
.ht-badge-brand { color: var(--ht-brand); background: color-mix(in srgb, var(--ht-brand) 11%, transparent); }
.ht-memory-head { display: flex; align-items: center; gap: 5px; margin-bottom: 2px; }
.ht-memory-age { color: var(--ht-subtle); font-size: 9px; }
.ht-memory-text { display: -webkit-box; overflow: hidden; color: var(--ht-label); font-size: 10.5px; line-height: 1.5; -webkit-box-orient: vertical; -webkit-line-clamp: 3; word-break: break-word; }
.ht-memory-tags { margin-top: 2px; color: var(--ht-subtle); font-size: 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ht-entity-row { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 4px 0; }
.ht-subhead { margin: 7px 0 4px; color: var(--ht-subtle); font-size: 8.5px; letter-spacing: .04em; }
.ht-pref-list { margin-top: 5px; border-top: 1px solid color-mix(in srgb, var(--ht-border) 55%, transparent); }
.ht-pref { display: -webkit-box; overflow: hidden; padding: 4px 0; color: var(--ht-muted); font-size: 9px; line-height: 1.4; -webkit-box-orient: vertical; -webkit-line-clamp: 2; word-break: break-word; }
.ht-pref + .ht-pref { border-top: 1px solid color-mix(in srgb, var(--ht-border) 40%, transparent); }
.ht-session-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 5px; margin-top: 5px; }
.ht-session-row { display: flex; align-items: baseline; gap: 6px; min-width: 0; padding: 4px 6px; border-radius: 6px; background: var(--ht-card-strong); }
.ht-session-name { overflow: hidden; color: var(--ht-muted); font-size: 9px; font-family: var(--dsw-font-family-mono, ui-monospace, monospace); text-overflow: ellipsis; white-space: nowrap; }
.ht-session-meta { flex: none; color: var(--ht-subtle); font-size: 8.5px; }
.ht-entity-name { flex: 1; overflow: hidden; color: var(--ht-label); font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.ht-entity-bar { flex: none; width: 70px; height: 4px; overflow: hidden; border-radius: 2px; background: var(--ht-card-strong); }
.ht-entity-fill { height: 100%; border-radius: 2px; background: var(--ht-brand); }
.ht-entity-count { flex: none; width: 24px; color: var(--ht-muted); font-size: 9px; font-variant-numeric: tabular-nums; text-align: right; }
.ht-tag-cloud { display: flex; flex-wrap: wrap; gap: 4px; }
.ht-tag { display: inline-flex; align-items: center; gap: 3px; max-width: 100%; padding: 2px 6px; border-radius: 5px; background: var(--ht-card-strong); color: var(--ht-muted); font-size: 9px; line-height: 1.5; }
.ht-tag strong { color: var(--ht-label); font-weight: 600; }
.ht-metric { display: flex; align-items: baseline; gap: 5px; margin-bottom: 2px; }
.ht-metric-value { color: var(--ht-label); font-size: 24px; font-weight: 700; line-height: 1.1; font-variant-numeric: tabular-nums; letter-spacing: -.02em; }
.ht-metric-unit { color: var(--ht-muted); font-size: 10px; }
.ht-meter { height: 5px; margin: 7px 0 9px; overflow: hidden; border-radius: 999px; background: var(--ht-card-strong); }
.ht-meter-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--ht-brand), var(--ht-business)); opacity: .8; }
.ht-mini-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; margin-bottom: 7px; }
.ht-mini { min-width: 0; padding: 6px 7px; border-radius: 8px; background: var(--ht-card-strong); }
.ht-mini-label { color: var(--ht-muted); font-size: 9px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ht-mini-value { margin-top: 1px; color: var(--ht-label); font-size: 12px; font-weight: 650; font-variant-numeric: tabular-nums; }
.ht-stack { display: flex; gap: 2px; height: 9px; margin: 2px 0 10px; overflow: hidden; border-radius: 999px; background: var(--ht-card-strong); }
.ht-stack-seg { height: 100%; min-width: 2px; }
.ht-legend { display: flex; flex-direction: column; gap: 5px; }
.ht-legend-row { display: flex; align-items: center; gap: 7px; min-width: 0; }
.ht-legend-dot { width: 7px; height: 7px; flex: none; border-radius: 2px; }
.ht-legend-label { color: var(--ht-muted); font-size: 10px; }
.ht-legend-value { margin-left: auto; color: var(--ht-label); font-size: 10px; font-variant-numeric: tabular-nums; }
.ht-card-note { margin-top: 9px; color: var(--ht-subtle); font-size: 9px; line-height: 1.45; word-break: break-word; }
.ht-counts { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 8px; }
.ht-count { padding: 2px 6px; border: 1px solid var(--ht-border); border-radius: 6px; color: var(--ht-muted); font-size: 9px; white-space: nowrap; }
.ht-count strong { margin-left: 2px; color: var(--ht-label); font-weight: 650; font-variant-numeric: tabular-nums; }
.ht-list { display: flex; flex-direction: column; gap: 1px; }
.ht-item { display: flex; align-items: flex-start; justify-content: space-between; gap: 9px; min-width: 0; padding: 6px 0; border-top: 1px solid color-mix(in srgb, var(--ht-border) 55%, transparent); }
.ht-item:first-child { padding-top: 1px; border-top: 0; }
.ht-item-main { min-width: 0; flex: 1; }
.ht-item-title { overflow: hidden; color: var(--ht-label); font-size: 11px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.ht-item-sub { margin-top: 1px; overflow: hidden; color: var(--ht-subtle); font-size: 9px; line-height: 1.45; text-overflow: ellipsis; white-space: nowrap; }
.ht-page-row { border-top: 1px solid color-mix(in srgb, var(--ht-border) 55%, transparent); padding: 1px 0; }
.ht-page-row:first-child { border-top: 0; }
.ht-page-head { display: flex; align-items: flex-start; gap: 9px; width: 100%; min-width: 0; padding: 5px 0; border: 0; border-radius: 6px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.ht-page-head:hover { background: color-mix(in srgb, var(--ht-brand) 5%, transparent); }
.ht-page-head:focus-visible { outline: 2px solid var(--ht-brand); outline-offset: 2px; }
.ht-page-head .ht-item-main { flex: 1; }
.ht-page-head .ht-inline-badges { align-items: center; flex-wrap: nowrap; }
.ht-page-chevron { color: var(--ht-subtle); font-size: 10px; line-height: 1; }
.ht-page-body { margin: 1px 0 8px; padding: 8px 9px; border-radius: 8px; background: var(--ht-card-strong); color: var(--ht-muted); font-size: 9px; line-height: 1.5; }
.ht-page-text { max-height: 190px; margin: 0; overflow: auto; color: var(--ht-muted); font: inherit; font-size: 9px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
.ht-page-error { color: var(--ht-danger); }
.ht-inline-badges { display: flex; gap: 4px; flex-wrap: wrap; justify-content: flex-end; }
.ht-timeline { display: flex; flex-direction: column; }
.ht-event { position: relative; display: flex; gap: 9px; padding: 5px 0; border-top: 1px solid color-mix(in srgb, var(--ht-border) 55%, transparent); }
.ht-event:first-child { border-top: 0; padding-top: 0; }
.ht-event-dot { width: 7px; height: 7px; flex: none; margin-top: 5px; border-radius: 50%; background: var(--ht-muted); color: var(--ht-muted); box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 9%, transparent); }
.ht-event-body { min-width: 0; }
.ht-event-top { display: flex; align-items: baseline; gap: 7px; }
.ht-event-title { color: var(--ht-label); font-size: 10px; font-weight: 600; }
.ht-event-time { color: var(--ht-subtle); font-size: 9px; }
.ht-event-detail { margin-top: 1px; color: var(--ht-muted); font-size: 9px; line-height: 1.45; word-break: break-word; }
.ht-chart { display: flex; align-items: flex-end; gap: 5px; height: 104px; margin: 3px 0 7px; }
.ht-chart-col { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: flex-end; gap: 4px; min-width: 0; height: 100%; }
.ht-chart-bar { display: flex; flex-direction: column-reverse; justify-content: flex-start; width: 100%; max-width: 26px; height: 84px; overflow: hidden; border-radius: 5px; background: transparent; }
.ht-chart-seg { display: block; width: 100%; flex: none; }
.ht-chart-day { color: var(--ht-subtle); font-size: 8px; line-height: 1.2; white-space: nowrap; }
.ht-chart-legend { flex-direction: row; flex-wrap: wrap; gap: 7px; }
.ht-chart-foot { margin: 6px 0 0; gap: 5px; }
.ht-chart-legend .ht-legend-row { gap: 4px; }
.ht-chart-legend .ht-legend-label { font-size: 9px; }
.ht-empty { padding: 8px 0; color: var(--ht-subtle); font-size: 10px; text-align: center; }
.ht-error { display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border: 1px solid color-mix(in srgb, var(--ht-danger) 32%, transparent); border-radius: 10px; background: color-mix(in srgb, var(--ht-danger) 7%, transparent); color: var(--ht-danger); font-size: 10px; word-break: break-word; }
.ht-loading { display: flex; flex-direction: column; gap: 8px; padding: 5px 0; }
.ht-skeleton { height: 42px; border-radius: 10px; background: linear-gradient(90deg, var(--ht-card) 20%, var(--ht-card-strong) 40%, var(--ht-card) 60%); background-size: 220% 100%; animation: ht-shimmer 1.4s ease-in-out infinite; }
.ht-skeleton.short { height: 30px; width: 68%; }
.ht-foot { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 0 2px; color: var(--ht-subtle); font-size: 9px; }
.ht-left .ht-hero { padding: 16px 18px; border-radius: 14px; }
.ht-left .ht-title { font-size: 22px; }
.ht-left .ht-hero-sub { font-size: 10.5px; }
.ht-left-top { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(260px, 1fr); gap: 11px; align-items: stretch; }
.ht-left-lists { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 11px; align-items: stretch; }
.ht-kpi-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.ht-kpi-grid .ht-stat { padding: 10px 11px 9px; gap: 8px; border-radius: 11px; }
.ht-kpi-grid .ht-stat-icon { width: 25px; height: 25px; border-radius: 7px; }
.ht-kpi-grid .ht-stat-value { font-size: 19px; }
.ht-kpi-grid .ht-stat-sub { font-size: 9px; }
.ht-donut-layout { display: flex; align-items: center; gap: 14px; min-height: 155px; }
.ht-donut { position: relative; display: grid; place-items: center; flex: none; width: 118px; height: 118px; border-radius: 50%; }
.ht-donut::after { position: absolute; inset: 18px; border-radius: 50%; background: var(--ht-card); content: ""; }
.ht-donut-center { position: relative; z-index: 1; display: flex; flex-direction: column; align-items: center; line-height: 1.1; }
.ht-donut-center strong { font-size: 21px; font-variant-numeric: tabular-nums; letter-spacing: -.03em; }
.ht-donut-center span { margin-top: 3px; color: var(--ht-subtle); font-size: 8px; }
.ht-donut-legend { display: flex; flex-direction: column; gap: 8px; min-width: 0; flex: 1; }
.ht-donut-legend .ht-legend-row { align-items: center; }
.ht-donut-legend .ht-legend-value { margin-left: auto; }
.ht-session-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px; }
.ht-session-card { min-width: 0; padding: 10px 11px; border: 1px solid var(--ht-border); border-radius: 10px; background: var(--ht-card-strong); }
.ht-session-card-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.ht-session-card-name { overflow: hidden; color: var(--ht-label); font-family: var(--dsw-font-family-mono, ui-monospace, monospace); font-size: 10px; font-weight: 650; text-overflow: ellipsis; white-space: nowrap; }
.ht-session-card-age { flex: none; color: var(--ht-subtle); font-size: 9px; }
.ht-session-card-stats { display: flex; gap: 14px; margin-top: 8px; }
.ht-session-card-stats .ht-mini-label { font-size: 9px; }
.ht-session-card-stats .ht-mini-value { font-size: 14px; }
.ht-left-band { display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(280px, .95fr); gap: 11px; align-items: stretch; }
.ht-left .ht-shell { max-width: 1180px; }
.ht-left-band .ht-kpi-grid { height: 100%; grid-template-rows: 1fr 1fr; }
.ht-donut-layout { flex-wrap: wrap; }
.ht-rank-list { display: flex; flex-direction: column; gap: 7px; }
.ht-rank-row { display: grid; grid-template-columns: 8px minmax(0, 1.2fr) minmax(36px, 64px) auto auto; align-items: center; gap: 8px; min-width: 0; }
.ht-rank-dot { width: 8px; height: 8px; border-radius: 2px; }
.ht-rank-label { overflow: hidden; color: var(--ht-label); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.ht-rank-track { height: 4px; overflow: hidden; border-radius: 999px; background: var(--ht-card-strong); }
.ht-rank-fill { display: block; height: 100%; border-radius: 999px; }
.ht-rank-meta { color: var(--ht-subtle); font-size: 9px; white-space: nowrap; }
.ht-rank-value { color: var(--ht-muted); font-size: 10px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.ht-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; }
.ht-search { flex: 1; min-width: 160px; padding: 6px 9px; border: 1px solid var(--ht-border); border-radius: 8px; background: var(--ht-card); color: var(--ht-label); font: inherit; font-size: 11px; }
.ht-search:focus { outline: 2px solid color-mix(in srgb, var(--ht-brand) 55%, transparent); outline-offset: 1px; }
.ht-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.ht-chip { padding: 4px 8px; border: 1px solid var(--ht-border); border-radius: 999px; background: transparent; color: var(--ht-muted); font: inherit; font-size: 10px; cursor: pointer; }
.ht-chip.is-on { border-color: color-mix(in srgb, var(--ht-brand) 45%, var(--ht-border)); background: color-mix(in srgb, var(--ht-brand) 12%, transparent); color: var(--ht-label); }
.ht-share { position: relative; display: grid; place-items: center; width: 36px; height: 36px; flex: none; border-radius: 50%; }
.ht-share::after { position: absolute; inset: 5px; border-radius: 50%; background: var(--ht-card-strong); content: ""; }
.ht-share span { position: relative; z-index: 1; color: var(--ht-label); font-size: 8px; font-variant-numeric: tabular-nums; }
.ht-session-card { display: flex; align-items: center; gap: 10px; }
.ht-session-card-main { min-width: 0; flex: 1; }
.ht-chart-col.is-button { padding: 0; border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.ht-chart-col.is-on .ht-chart-day { color: var(--ht-label); font-weight: 700; }
.ht-heat-note { margin-top: 6px; color: var(--ht-subtle); font-size: 9px; }
.ht-version { padding: 3px 7px; border: 1px solid var(--ht-border); border-radius: 999px; color: var(--ht-muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.ht-left-heat { display: grid; grid-template-columns: minmax(280px, 1.25fr) minmax(0, 1fr) minmax(0, 1fr); gap: 11px; align-items: stretch; }
.ht-insights { margin: 2px 0 0; padding-left: 18px; display: grid; gap: 6px; }
.ht-insights li { color: var(--ht-label); font-size: 13px; line-height: 1.45; }
.ht-insight-btn { display: inline; padding: 0; border: 0; background: none; color: inherit; font: inherit; line-height: inherit; text-align: left; cursor: pointer; }
.ht-insight-btn:hover, .ht-insight-btn.is-on { color: var(--ht-brand); }
.ht-left-split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 11px; align-items: start; }
.ht-heat { display: flex; gap: 8px; align-items: flex-start; }
.ht-heat-days { display: grid; grid-template-rows: repeat(7, 11px); gap: 3px; margin-top: 16px; color: var(--ht-subtle); font-size: 8px; line-height: 11px; }
.ht-heat-main { min-width: 0; overflow-x: auto; }
.ht-heat-months { display: grid; gap: 3px; height: 14px; margin-bottom: 2px; color: var(--ht-subtle); font-size: 9px; line-height: 14px; }
.ht-heat-grid { display: grid; grid-auto-flow: column; grid-template-rows: repeat(7, 11px); gap: 3px; width: max-content; }
.ht-heat-cell { width: 11px; height: 11px; padding: 0; border: 0; border-radius: 2px; background: var(--ht-card-strong); }
.ht-heat-cell.l1 { background: color-mix(in srgb, var(--ht-brand) 30%, var(--ht-card-strong)); }
.ht-heat-cell.l2 { background: color-mix(in srgb, var(--ht-brand) 52%, var(--ht-card-strong)); }
.ht-heat-cell.l3 { background: color-mix(in srgb, var(--ht-brand) 74%, var(--ht-card-strong)); }
.ht-heat-cell.l4 { background: var(--ht-brand); }
.ht-heat-cell.is-on { outline: 1px solid var(--ht-label); outline-offset: 1px; }
.ht-heat-legend { display: flex; align-items: center; gap: 4px; margin-top: 8px; color: var(--ht-subtle); font-size: 9px; }
@media (max-width: 900px) {
  .ht-left-band, .ht-left-top, .ht-left-lists, .ht-left-heat, .ht-left-split { grid-template-columns: minmax(0, 1fr); }
  .ht-kpi-grid, .ht-left-band .ht-kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); grid-template-rows: none; }
}
.ht-sidebar .ht-hero { flex-direction: column; align-items: stretch; gap: 10px; padding: 12px 13px; border-radius: 12px; }
.ht-sidebar .ht-title { font-size: 17px; }
.ht-sidebar .ht-eyebrow { font-size: 8px; }
.ht-sidebar .ht-hero-sub { margin-top: 3px; font-size: 9px; }
.ht-sidebar .ht-hero-meta { font-size: 9px; }
.ht-sidebar .ht-hero-actions { gap: 5px; justify-content: flex-start; }
.ht-sidebar .ht-btn { padding: 5px 7px; font-size: 10px; }
.ht-sidebar .ht-field { flex-direction: column; align-items: flex-start; gap: 0; }
.ht-sidebar .ht-field-value { text-align: left; overflow-wrap: anywhere; }
.ht-sidebar .ht-card { padding: 10px 11px; border-radius: 11px; }
.ht-sidebar .ht-card-title { font-size: 10px; }
.ht-sidebar .ht-field-value { font-size: 10px; }
@keyframes ht-shimmer { 0% { background-position: 120% 0; } 100% { background-position: -120% 0; } }
@media (prefers-reduced-motion: reduce) {
  .ht-skeleton { animation: none; }
  .ht-stat, .ht-card, .ht-btn { transition: none; }
}
`

    const ACCENT = {
      brand: 'var(--dsw-alias-brand-primary, #5b8cff)',
      business: 'var(--dsw-alias-state-business-primary, #7c5cff)',
      success: 'var(--dsw-alias-state-success-primary, #1a9d65)',
      warn: 'var(--dsw-alias-state-warn-primary, #b7791f)',
      danger: 'var(--dsw-alias-state-error-primary, #d14343)',
      neutral: 'var(--dsw-alias-label-secondary, #8b93a1)',
    }

    function installStyles() {
      if (typeof document === 'undefined') return
      let style = document.getElementById(STYLE_ID)
      if (!style) {
        style = document.createElement('style')
        style.id = STYLE_ID
        document.head.appendChild(style)
      }
      if (style.textContent !== styles) style.textContent = styles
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

    function uniquePreferenceRows(rows) {
      const seen = new Set()
      return (Array.isArray(rows) ? rows : []).filter((row) => {
        const text = String(row?.text ?? '').trim()
        if (!text) return false
        const key = text
          .replace(/^用户(?:偏好|要求|希望)[：:]?/, '')
          .replace(/[\s，。,.：:；;！!？?|]/g, '')
          .slice(0, 100)
        if (!key || seen.has(key)) return false
        seen.add(key)
        return true
      })
    }

    function fmtDuration(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return null
      const seconds = Math.max(0, Math.round(ms / 1000))
      if (seconds < 1) return '<1 秒'
      if (seconds < 60) return `${seconds} 秒`
      const minutes = Math.floor(seconds / 60)
      const rest = seconds % 60
      if (minutes < 60) return rest > 0 ? `${minutes}分${rest}秒` : `${minutes} 分`
      const hours = Math.floor(minutes / 60)
      return `${hours}小时${minutes % 60}分`
    }

    function fmtClock(iso) {
      if (typeof iso !== 'string') return '—'
      const date = new Date(iso)
      if (!Number.isFinite(date.getTime())) return '—'
      return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    }

    function fmtDay(iso) {
      if (typeof iso !== 'string') return '—'
      const date = new Date(iso)
      if (!Number.isFinite(date.getTime())) return '—'
      return `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`
    }

    function dayKey(iso) {
      const at = Date.parse(iso ?? '')
      if (!Number.isFinite(at)) return ''
      const date = new Date(at)
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    }

    function fmtBytes(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      if (value < 1000) return `${value} 字`
      return `${(value / 1000).toFixed(value < 10000 ? 1 : 0)}k 字`
    }

    function shortSession(value) {
      if (typeof value !== 'string' || value === '') return null
      return value.length <= 12 ? value : `…${value.slice(-10)}`
    }

    function fmtChars(chars) {
      if (typeof chars !== 'number' || !Number.isFinite(chars)) return null
      return `~${Math.max(1, Math.round(chars / 4))} tok`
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

    // --- shared snapshot store -----------------------------------------------
    //
    // The conversation tab, the left overview and the right-sidebar pane are
    // three mounts of the same component. Each mount used to own a 15s timer and
    // its own request, so one dashboard payload meant three route hits — and the
    // host route fans each one out to ~10 daemon reads. One module-level store
    // now owns the payload, the request and the timer; every mount subscribes to
    // it. A mount whose panel is off screen (hidden sidebar pane, collapsed
    // slot, background tab) leaves the visible count, and when no mount is
    // visible the timer stops calling the route, so an unavailable slot adds no
    // polling. The host also caches the snapshot for a few seconds, so a burst
    // still collapses to one daemon sweep.
    const SNAPSHOT_REFRESH_MS = 15000
    const snapshotStore = {
      key: null,
      query: '',
      state: { loading: true, data: null, error: null },
      subscribers: new Set(),
      inflight: null,
      timer: null,
      visible: 0,
      fetchedAt: 0,
    }

    function emitSnapshot() {
      const state = snapshotStore.state
      for (const subscriber of [...snapshotStore.subscribers]) {
        try {
          subscriber(state)
        } catch { /* one broken pane must not starve the others */ }
      }
    }

    function setSnapshotState(next) {
      snapshotStore.state = next
      emitSnapshot()
    }

    function snapshotUrl() {
      const query = snapshotStore.query
      return `api/hindsight-tuner/snapshot${query ? `?${query}` : ''}`
    }

    function refreshSnapshot() {
      if (snapshotStore.inflight) return snapshotStore.inflight
      const key = snapshotStore.key
      const run = (async () => {
        setSnapshotState({ ...snapshotStore.state, loading: true })
        try {
          const response = await fetch(snapshotUrl(), {
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
          })
          if (!response.ok) {
            throw new Error(response.status === 401 ? '需要刷新 DSH 页面完成认证' : `数据请求返回 HTTP ${response.status}`)
          }
          const data = await response.json()
          if (snapshotStore.key !== key) return
          snapshotStore.fetchedAt = Date.now()
          setSnapshotState({
            loading: false,
            data,
            error: data?.ok === false ? (data.error ?? '记忆系统不可用') : null,
          })
        } catch (error) {
          if (snapshotStore.key !== key) return
          snapshotStore.fetchedAt = Date.now()
          // Keep the last payload on a transient failure: blanking every pane on
          // one bad poll is worse than a stale number with an error banner.
          setSnapshotState({
            loading: false,
            data: snapshotStore.state.data,
            error: String(error?.message ?? error),
          })
        }
      })()
      const pending = run.finally(() => {
        if (snapshotStore.inflight === pending) snapshotStore.inflight = null
      })
      snapshotStore.inflight = pending
      return pending
    }

    function refreshSnapshotIfStale() {
      if (snapshotStore.inflight) return snapshotStore.inflight
      if (snapshotStore.fetchedAt > 0 && Date.now() - snapshotStore.fetchedAt < SNAPSHOT_REFRESH_MS) return null
      return refreshSnapshot()
    }

    function startSnapshotTimer() {
      if (snapshotStore.timer !== null) return
      snapshotStore.timer = setInterval(() => {
        if (snapshotStore.visible <= 0) return
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        void refreshSnapshot()
      }, SNAPSHOT_REFRESH_MS)
    }

    function stopSnapshotTimer() {
      if (snapshotStore.timer === null) return
      clearInterval(snapshotStore.timer)
      snapshotStore.timer = null
    }

    function useSnapshot(ctx, props) {
      const sessionId = currentSessionId(props)
      const query = React.useMemo(() => {
        const params = new URLSearchParams()
        if (sessionId) params.set('sessionId', sessionId)
        const cwd = sessionCwd(ctx, sessionId)
        if (cwd) params.set('cwd', cwd)
        return params.toString()
      }, [ctx, sessionId])
      const [state, setState] = React.useState(() => snapshotStore.state)
      const rootRef = React.useRef(null)

      React.useEffect(() => {
        const key = `${sessionId ?? ''}\u0000${query}`
        if (snapshotStore.key !== key) {
          snapshotStore.key = key
          snapshotStore.query = query
          snapshotStore.state = { loading: true, data: null, error: null }
          snapshotStore.fetchedAt = 0
          // A request for the previous key may still be running; detaching it
          // lets the new key start its own read (that promise also refuses to
          // write state after the key changed).
          snapshotStore.inflight = null
        }
        const subscriber = (next) => setState(next)
        snapshotStore.subscribers.add(subscriber)
        setState(snapshotStore.state)
        let visible = false
        let disposed = false
        const setVisible = (next) => {
          if (disposed || visible === next) return
          visible = next
          snapshotStore.visible = Math.max(0, snapshotStore.visible + (next ? 1 : -1))
          if (next) void refreshSnapshotIfStale()
        }
        // Only the first mount performs the initial read: later panes subscribe
        // to the same store and inherit the payload (or the in-flight request).
        setVisible(true)
        const element = rootRef.current
        let observer = null
        if (element && typeof IntersectionObserver === 'function') {
          observer = new IntersectionObserver((entries) => {
            const entry = entries[entries.length - 1]
            if (entry) setVisible(entry.isIntersecting)
          })
          observer.observe(element)
        }
        const onVisibility = () => {
          if (typeof document === 'undefined' || document.visibilityState !== 'visible') return
          void refreshSnapshotIfStale()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        startSnapshotTimer()
        return () => {
          if (observer) observer.disconnect()
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
          snapshotStore.subscribers.delete(subscriber)
          if (visible) snapshotStore.visible = Math.max(0, snapshotStore.visible - 1)
          if (snapshotStore.subscribers.size === 0) stopSnapshotTimer()
        }
      }, [sessionId, query])

      const refresh = React.useCallback(() => refreshSnapshot(), [])
      return { ...state, refresh, rootRef }
    }

    function Icon({ name, size = 16 }) {
      const common = {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }
      switch (name) {
        case 'nodes':
          return h('svg', common,
            h('circle', { cx: 12, cy: 4.5, r: 1.9 }),
            h('circle', { cx: 5, cy: 18, r: 1.9 }),
            h('circle', { cx: 19, cy: 18, r: 1.9 }),
            h('path', { d: 'M10.6 6.3 6.4 16.2M13.4 6.3l4.2 9.9M7 18h10' }),
          )
        case 'docs':
          return h('svg', common,
            h('path', { d: 'M6.5 3.5h7l4 4V20.5h-11z' }),
            h('path', { d: 'M13.5 3.5V7.5h4M9 12h6M9 15.5h6' }),
          )
        case 'queue':
          return h('svg', common,
            h('rect', { x: 4.5, y: 5, width: 15, height: 4.2, rx: 1.2 }),
            h('rect', { x: 4.5, y: 14.8, width: 15, height: 4.2, rx: 1.2 }),
            h('path', { d: 'M8 7.1h.01M8 16.9h.01' }),
          )
        case 'alert':
          return h('svg', common,
            h('path', { d: 'M12 3.6 21 20H3z' }),
            h('path', { d: 'M12 9v4.6M12 17h.01' }),
          )
        case 'pulse':
          return h('svg', common,
            h('path', { d: 'M3 12h4l2.2-5.6 3.6 11.2L15 12h6' }),
          )
        case 'database':
          return h('svg', common,
            h('ellipse', { cx: 12, cy: 5.5, rx: 7, ry: 2.6 }),
            h('path', { d: 'M5 5.5v6c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8v-6' }),
            h('path', { d: 'M5 11.5v6c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8v-6' }),
          )
        case 'pages':
          return h('svg', common,
            h('path', { d: 'M8 4.5h10.5V17H8z' }),
            h('path', { d: 'M5.5 7.5H4V20h10.5v-1.5M11 8.5h4.5M11 11.5h4.5M11 14.5h2.8' }),
          )
        case 'session':
          return h('svg', common,
            h('circle', { cx: 12, cy: 12, r: 8.2 }),
            h('path', { d: 'M12 7.5V12l3 1.8' }),
          )
        case 'history':
          return h('svg', common,
            h('path', { d: 'M4.2 12a7.8 7.8 0 1 1 2.2 5.4M4.2 12H8M4.2 12v-3.8' }),
            h('path', { d: 'M12 8v4.5l2.7 1.6' }),
          )
        case 'refresh':
          return h('svg', common,
            h('path', { d: 'M20 11a8 8 0 0 0-14.7-4L3.5 9.5M4 4.5v5h5M4 13a8 8 0 0 0 14.7 4l1.8-2.5M20 19.5v-5h-5' }),
          )
        default:
          return null
      }
    }

    function Field({ label, value, mono = false }) {
      return h('div', { className: 'ht-field' },
        h('span', { className: 'ht-field-label' }, label),
        h('span', { className: `ht-field-value${mono ? ' ht-mono' : ''}` }, value === null || value === undefined || value === '' ? '—' : value),
      )
    }

    function Badge({ tone = 'neutral', children }) {
      return h('span', { className: `ht-badge ht-badge-${tone}` },
        h('span', { className: 'ht-badge-dot' }),
        children,
      )
    }

    function Card({ title, icon = 'nodes', trailing = null, children, className = '', accent = 'neutral' }) {
      return h('section', { className: `ht-card${className ? ` ${className}` : ''}`, style: { '--ht-accent': ACCENT[accent] ?? ACCENT.neutral } },
        h('div', { className: 'ht-card-head' },
          h('span', { className: 'ht-card-icon' }, h(Icon, { name: icon, size: 13 })),
          h('div', { className: 'ht-card-title' }, title),
          trailing ? h('div', { className: 'ht-card-trailing' }, trailing) : null,
        ),
        children,
      )
    }

    function Mini({ label, value }) {
      return h('div', { className: 'ht-mini' },
        h('div', { className: 'ht-mini-label' }, label),
        h('div', { className: 'ht-mini-value' }, value),
      )
    }

    function healthTone(health) {
      if (!health) return 'neutral'
      if (health.ok) return 'ok'
      return health.status > 0 ? 'warn' : 'bad'
    }

    function healthLabel(health) {
      if (!health) return '连接中'
      if (health.ok) return `运行正常${health.latencyMs ? ` · ${health.latencyMs}ms` : ''}`
      return health.error ? '不可用' : '不可达'
    }

    function statusLabel(status) {
      const labels = {
        completed: '已完成',
        processing: '处理中',
        pending: '排队中',
        queued: '排队中',
        failed: '失败',
        in_progress: '处理中',
        cancelled: '已取消',
      }
      return labels[status] ?? status ?? '未知'
    }

    function taskTypeLabel(value) {
      const labels = {
        retain: '留存',
        consolidation: '整理',
        consolidate: '整理',
        refresh_page: '刷新页面',
        reflect: '反思',
        embed: '向量',
        forget: '遗忘',
        refresh_mental_model: '心智模型',
      }
      return labels[value] ?? value ?? '未知'
    }

    function operationTone(status) {
      if (status === 'failed') return 'bad'
      if (status === 'processing' || status === 'pending' || status === 'queued') return 'warn'
      if (status === 'completed') return 'ok'
      return 'neutral'
    }

    function injectLabel(mode) {
      if (mode === 'recall') return '直接召回'
      if (mode === 'pages') return '页面'
      if (mode === 'reflect') return '反思'
      return mode ?? '—'
    }

    function eventLabel(event) {
      if (!event) return '事件'
      if (event.includes('recall')) return '召回成功'
      if (event.includes('retain')) return '留存成功'
      if (event.includes('failed')) return '请求失败'
      return event
    }

    function modeLabel(mode) {
      if (mode === 'daemon') return '本地 daemon'
      if (mode === 'self-hosted') return '自托管'
      return mode ?? '—'
    }

    function databaseLabel(value) {
      if (value === 'connected') return '已连接'
      return value ?? '—'
    }

    function sourceLabel(value) {
      if (value === 'bankIdTemplate') return '按项目'
      if (value === 'config') return '配置'
      return value ?? '—'
    }

    function scopeLabel(value) {
      if (value === 'per_source') return '按来源'
      if (value === 'shared') return '共享'
      return value ?? '—'
    }

    function linkTypeLabel(value) {
      if (value === 'entity') return '实体'
      if (value === 'semantic') return '语义'
      if (value === 'temporal') return '时间'
      if (value === 'caused_by') return '因果'
      return value
    }

    function documentSourceLabel(value) {
      if (value === 'chat') return '会话'
      if (value === 'git') return 'Git'
      if (value === 'survey') return '代码地图'
      if (value === 'document') return '文档'
      if (value === 'plugin') return '插件'
      return value ?? '记忆'
    }

    function factTypeLabel(value) {
      if (value === 'world') return '世界'
      if (value === 'experience') return '经验'
      if (value === 'observation') return '观察'
      return value ?? '记忆'
    }

    function tagLabel(value) {
      if (value === 'source:chat') return '会话'
      if (value === 'source:session') return '会话留存'
      if (value === 'source:dsh') return 'DSH'
      if (value === 'harness:dsh') return 'DSH 运行时'
      return value
    }

    function factTypeTone(value) {
      if (value === 'world') return 'brand'
      if (value === 'experience') return 'ok'
      if (value === 'observation') return 'business'
      return 'neutral'
    }

    function Summary(data) {
      const bank = data?.bank ?? {}
      const pages = data?.pages ?? {}
      const pending = bank.pendingConsolidation
      const failed = bank.failedOperations
      const tiles = [
        {
          key: 'nodes',
          icon: 'nodes',
          label: '记忆节点',
          value: fmtNumber(bank.nodes),
          sub: `观察 ${fmtNumber(bank.observations)}`,
          tone: 'brand',
        },
        {
          key: 'documents',
          icon: 'docs',
          label: '文档',
          value: fmtNumber(bank.documents),
          sub: `页面 ${fmtNumber(pages.count)}`,
          tone: 'business',
        },
        {
          key: 'pending',
          icon: 'queue',
          label: '待整理',
          value: fmtNumber(pending),
          sub: pending === null || pending === undefined ? '—' : pending > 0 ? 'consolidation 排队' : '队列已清空',
          tone: pending === null || pending === undefined ? 'neutral' : pending > 0 ? 'warn' : 'success',
        },
        {
          key: 'failed',
          icon: 'alert',
          label: '失败操作',
          value: fmtNumber(failed),
          sub: failed === null || failed === undefined ? '—' : failed > 0 ? '需要检查' : '没有错误',
          tone: failed === null || failed === undefined ? 'neutral' : failed > 0 ? 'danger' : 'success',
        },
      ]
      return h('div', { className: 'ht-summary' }, tiles.map((tile) =>
        h('div', { className: 'ht-stat', key: tile.key, style: { '--ht-accent': ACCENT[tile.tone] ?? ACCENT.neutral } },
          h('div', { className: 'ht-stat-icon' }, h(Icon, { name: tile.icon, size: 15 })),
          h('div', { className: 'ht-stat-body' },
            h('div', { className: 'ht-stat-label' }, tile.label),
            h('div', { className: 'ht-stat-value' }, tile.value),
            h('div', { className: 'ht-stat-sub' }, tile.sub),
          ),
        ),
      ))
    }

    function StatusCard(data) {
      const health = data?.server?.health
      const backend = data?.backend
      const model = [backend?.llmProvider, backend?.llmModel].filter(Boolean).join(' / ')
      return h(Card, { title: '运行状态', icon: 'pulse', accent: 'brand', trailing: h(Badge, { tone: healthTone(health) }, healthLabel(health)) },
        h(Field, { label: '模式', value: modeLabel(data?.server?.mode) }),
        h(Field, { label: 'profile', value: backend?.profile ?? '—', mono: true }),
        h(Field, { label: '地址', value: data?.server?.apiUrl ?? '—', mono: true }),
        h(Field, { label: '策略', value: '仅本地' }),
        h(Field, { label: '数据库', value: databaseLabel(health?.database) }),
        h(Field, { label: '延迟', value: health?.latencyMs ? `${health.latencyMs} ms` : '—' }),
        backend?.available !== false && (model || backend?.embeddingsProvider || backend?.rerankerProvider)
          ? h(React.Fragment, null,
              h(Field, { label: 'LLM', value: model || '—', mono: true }),
              h(Field, { label: '嵌入 / 重排', value: `${backend.embeddingsProvider ?? '—'}${backend.cpuOnly ? ' · CPU' : ''} / ${backend.rerankerProvider ?? '—'}` }),
            )
          : null,
        health?.error ? h('div', { className: 'ht-card-note' }, health.error) : null,
      )
    }

    function BankCard(data) {
      const bank = data?.bank ?? {}
      const global = data?.globalBank
      const globalRows = uniquePreferenceRows(global?.rows)
      return h(Card, { title: '记忆库', icon: 'database', accent: 'business', trailing: bank.source ? h('span', { className: 'ht-card-count' }, sourceLabel(bank.source)) : null },
        h(Field, { label: '标识', value: bank.id ?? '—', mono: true }),
        h(Field, { label: '项目', value: bank.project ?? '—' }),
        h(Field, { label: '链接', value: fmtNumber(bank.totalLinks) }),
        h(Field, { label: '待整理', value: fmtNumber(bank.pendingConsolidation) }),
        h(Field, { label: '上次整理', value: bank.lastConsolidatedAt ? fmtAge(bank.lastConsolidatedAt) : '—' }),
        h(Field, { label: '最近写入', value: bank.lastMemoryWriteAt ? fmtAge(bank.lastMemoryWriteAt) : '—' }),
        bank.failedConsolidation > 0 ? h(Field, { label: '整理失败', value: fmtNumber(bank.failedConsolidation) }) : null,
        bank.pausedMentalModels > 0 ? h(Field, { label: '暂停页面', value: fmtNumber(bank.pausedMentalModels) }) : null,
        global?.configured
          ? h(React.Fragment, null,
              h('div', { className: 'ht-subhead' }, `全局偏好库 · ${global.sharedWithProject ? '与项目共用' : (global.recall ? '自动召回' : '仅存储')}`),
              h('div', { className: 'ht-mini-grid' },
                h(Mini, { label: '节点', value: fmtNumber(global.nodes) }),
                h(Mini, { label: '观察', value: fmtNumber(global.observations) }),
                h(Mini, { label: '最近写入', value: global.lastMemoryWriteAt ? fmtAge(global.lastMemoryWriteAt) : '—' }),
              ),
              h('div', { className: 'ht-card-note' }, global.id ?? '—'),
              globalRows.length > 0
                ? h('div', { className: 'ht-pref-list' }, globalRows.map((memory) =>
                    h('div', { className: 'ht-pref', key: memory.id ?? memory.updatedAt }, memory.text || '—'),
                  ))
                : null,
              global.error ? h('div', { className: 'ht-card-note' }, global.error) : null,
            )
          : null,
        bank.error ? h('div', { className: 'ht-card-note' }, bank.error) : null,
      )
    }

    function CompositionCard(data) {
      const bank = data?.bank ?? {}
      const types = bank.factTypes ?? {}
      const rows = [
        ['world', '世界', ACCENT.brand],
        ['experience', '经验', ACCENT.success],
        ['observation', '观察', ACCENT.business],
      ].map(([key, label, color]) => [key, label, color, typeof types[key] === 'number' ? types[key] : 0])
      const total = rows.reduce((sum, [, , , value]) => sum + value, 0)
      const linkSummary = Object.entries(bank.linkTypes ?? {})
        .filter(([, value]) => typeof value === 'number')
        .sort((left, right) => right[1] - left[1])
        .slice(0, 3)
        .map(([type, value]) => `${linkTypeLabel(type)} ${fmtNumber(value)}`)
        .join(' · ')
      return h(Card, {
        title: '记忆构成',
        icon: 'nodes',
        accent: 'brand',
        trailing: h('span', { className: 'ht-card-count' }, `${fmtNumber(total)} 条`),
      },
        total === 0
          ? h('div', { className: 'ht-empty' }, '暂无分类')
          : h(React.Fragment, null,
              h('div', { className: 'ht-stack' }, rows.map(([key, , color, value]) =>
                h('span', {
                  key,
                  className: 'ht-stack-seg',
                  style: { width: `${total > 0 ? (value / total) * 100 : 0}%`, background: color },
                }),
              )),
              h('div', { className: 'ht-legend' }, rows.map(([key, label, color, value]) =>
                h('div', { className: 'ht-legend-row', key },
                  h('span', { className: 'ht-legend-dot', style: { background: color } }),
                  h('span', { className: 'ht-legend-label' }, label),
                  h('span', { className: 'ht-legend-value' }, `${fmtNumber(value)} · ${total > 0 ? Math.round((value / total) * 100) : 0}%`),
                ),
              )),
            ),
        linkSummary ? h('div', { className: 'ht-card-note' }, `链接 · ${linkSummary}`) : null,
      )
    }

    function InjectionCard(data) {
      const injection = data?.injection ?? {}
      const history = injection.history ?? {}
      const tiers = injection.budgetTiers
      const tierText = tiers && typeof tiers === 'object'
        ? `${fmtNumber(tiers.light)} / ${fmtNumber(tiers.normal)} / ${fmtNumber(tiers.deep)}`
        : '—'
      const cap = typeof injection.maxInjectTokens === 'number' ? injection.maxInjectTokens : null
      const capped = typeof history.capped === 'number' ? history.capped : 0
      const injected = typeof history.injected === 'number' ? history.injected : 0
      const capRatio = cap && cap > 0 ? Math.min(1, capped / Math.max(1, injected)) : 0
      const lastChars = fmtChars(history.lastInject?.chars)
      const session = data?.runtime?.session
      return h(Card, { title: '注入预算', icon: 'pulse', accent: 'business', trailing: h(Badge, { tone: 'business' }, injectLabel(injection.autoInject)) },
        h('div', { className: 'ht-metric' },
          h('span', { className: 'ht-metric-value' }, cap !== null ? fmtNumber(cap) : '—'),
          h('span', { className: 'ht-metric-unit' }, 'tok / 轮'),
        ),
        h('div', { className: 'ht-meter', title: `${capped}/${injected} 次触发截断` },
          h('div', { className: 'ht-meter-fill', style: { width: `${Math.max(3, Math.round(capRatio * 100))}%` } }),
        ),
        h('div', { className: 'ht-mini-grid' },
          h(Mini, { label: '24h 注入', value: fmtNumber(injected) }),
          h(Mini, { label: '24h 截断', value: fmtNumber(capped) }),
          h(Mini, { label: '节省', value: `${fmtNumber(history.savedTokens)}` }),
        ),
        h(Field, { label: '分档', value: tierText }),
        h(Field, { label: '召回上限', value: injection.recallMaxTokens !== null ? `${fmtNumber(injection.recallMaxTokens)} tok` : '—' }),
        h(Field, { label: '观察范围', value: scopeLabel(injection.observationScopes) }),
        h(Field, { label: '最近注入', value: history.lastInject?.at ? `${fmtAge(history.lastInject.at)}${lastChars ? ` · ${lastChars}` : ''}` : '—' }),
        session
          ? h(React.Fragment, null,
              h('div', { className: 'ht-subhead' }, '当前会话'),
              h('div', { className: 'ht-mini-grid' },
                h(Mini, { label: '轮次', value: fmtNumber(session.turns) }),
                h(Mini, { label: '最近注入', value: `${fmtNumber(session.lastTokens)} tok` }),
                h(Mini, { label: '截断', value: fmtNumber(session.capped) }),
              ),
            )
          : null,
      )
    }

    function OperationsCard(data) {
      const rows = data?.operations?.rows ?? []
      const counts = data?.bank?.operationsByStatus ?? {}
      const countRows = ['pending', 'processing', 'completed', 'failed']
        .filter((status) => typeof counts[status] === 'number')
        .map((status) => h('span', { className: 'ht-count', key: status }, statusLabel(status), h('strong', null, fmtNumber(counts[status]))))
      return h(Card, {
        title: '操作队列',
        icon: 'queue',
        accent: 'warn',
        trailing: h('span', { className: 'ht-card-count' }, `${fmtNumber(rows.length)} 项`),
      },
        countRows.length > 0 ? h('div', { className: 'ht-counts' }, countRows) : null,
        data?.operations?.averageDurationMs !== null && data?.operations?.averageDurationMs !== undefined
          ? h('div', { className: 'ht-card-note' }, `最近完成 ${fmtNumber(data.operations.durationSamples)} 项 · 平均耗时 ${fmtDuration(data.operations.averageDurationMs)}`)
          : null,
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
                      op.status === 'completed' && op.durationMs !== null ? fmtDuration(op.durationMs) : null,
                      op.factsCommitted !== null && op.factsCommitted > 0 ? `${fmtNumber(op.factsCommitted)} 条事实` : null,
                      op.createdAt ? fmtAge(op.createdAt) : null,
                    ].filter(Boolean).join(' · ') || '—',
                  ),
                ),
                h(Badge, { tone: operationTone(op.status) }, statusLabel(op.status)),
              ))),
      )
    }

    function PagesCard({ data, ctx, panelProps }) {
      const pages = data?.pages ?? {}
      const rows = pages.rows ?? []
      const stale = pages.staleCount ?? rows.filter((page) => page.stale).length
      const fresh = pages.freshCount ?? rows.length - stale
      const folders = typeof pages.folderCount === 'number' ? pages.folderCount : 0
      const [openId, setOpenId] = React.useState(null)
      const [pageState, setPageState] = React.useState({ id: null, loading: false, error: null, page: null })
      const requestSeq = React.useRef(0)
      const sessionId = currentSessionId(panelProps)

      async function toggle(page) {
        if (!page.id) return
        if (openId === page.id) {
          requestSeq.current += 1
          setOpenId(null)
          return
        }
        const requestId = requestSeq.current + 1
        requestSeq.current = requestId
        setOpenId(page.id)
        setPageState({ id: page.id, loading: true, error: null, page: null })
        try {
          const params = new URLSearchParams({ id: page.id })
          if (sessionId) params.set('sessionId', sessionId)
          const cwd = sessionCwd(ctx, sessionId)
          if (cwd) params.set('cwd', cwd)
          const response = await fetch(`api/hindsight-tuner/page?${params.toString()}`, {
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok || payload?.ok === false) {
            throw new Error(payload?.error ?? `页面请求返回 HTTP ${response.status}`)
          }
          if (requestSeq.current !== requestId) return
          setPageState({ id: page.id, loading: false, error: null, page: payload })
        } catch (error) {
          if (requestSeq.current !== requestId) return
          setPageState({ id: page.id, loading: false, error: String(error?.message ?? error), page: null })
        }
      }

      return h(Card, {
        title: '页面',
        icon: 'pages',
        accent: 'business',
        className: 'ht-card-full',
        trailing: h('div', { className: 'ht-inline-badges' },
          h(Badge, { tone: fresh > 0 ? 'ok' : 'neutral' }, `新鲜 ${fmtNumber(fresh)}`),
          h(Badge, { tone: stale > 0 ? 'warn' : 'ok' }, `陈旧 ${fmtNumber(stale)}`),
          folders > 0 ? h(Badge, { tone: 'neutral' }, `文件夹 ${fmtNumber(folders)}`) : null,
        ),
      },
        rows.length === 0
          ? h('div', { className: 'ht-empty' }, pages.ok === false ? '页面不可用' : '暂无页面')
          : h('div', { className: 'ht-list' }, rows.slice(0, 8).map((page) => {
              const isOpen = openId === page.id
              const state = pageState.id === page.id ? pageState : null
              return h('div', { className: 'ht-page-row', key: page.id ?? page.name },
                h('button', {
                  type: 'button',
                  className: 'ht-page-head',
                  onClick: () => { void toggle(page) },
                  'aria-expanded': isOpen,
                  title: '点击读取页面内容',
                },
                  h('div', { className: 'ht-item-main' },
                    h('div', { className: 'ht-item-title' }, page.name),
                    page.description ? h('div', { className: 'ht-item-sub' }, page.description) : null,
                    page.lastRefreshFailedAt ? h('div', { className: 'ht-item-sub' }, `刷新失败 ${fmtAge(page.lastRefreshFailedAt)}`) : null,
                  ),
                  h('span', { className: 'ht-inline-badges' },
                    h(Badge, { tone: page.stale ? 'warn' : 'ok' }, page.stale ? '陈旧' : '新鲜'),
                    h('span', { className: 'ht-page-chevron' }, isOpen ? '▾' : '▸'),
                  ),
                ),
                isOpen
                  ? h('div', { className: 'ht-page-body' },
                      state?.loading
                        ? '正在读取页面内容…'
                        : state?.error
                          ? h('span', { className: 'ht-page-error' }, state.error)
                          : h('pre', { className: 'ht-page-text' }, `${state?.page?.body ?? ''}${state?.page?.truncated ? '\n…' : ''}`),
                    )
                  : null,
              )
            })),
      )
    }

    function GrowthCard(data) {
      const rows = data?.growth?.rows ?? []
      const total = rows.reduce((sum, row) => sum + row.total, 0)
      const max = rows.reduce((value, row) => Math.max(value, row.total), 0)
      const today = rows.length > 0 ? rows[rows.length - 1].total : 0
      const pickDay = typeof data?.pickDay === 'function' ? data.pickDay : null
      const activeDay = typeof data?.activeDay === 'string' ? data.activeDay : ''
      return h(Card, { title: '7 日增长', icon: 'pulse', accent: 'success', trailing: h('span', { className: 'ht-card-count' }, `今日 +${fmtNumber(today)}`) },
        total === 0
          ? h('div', { className: 'ht-empty' }, data?.growth?.ok === false ? '增长数据不可用' : '暂无新增记忆')
          : h(React.Fragment, null,
              h('div', { className: 'ht-chart' }, rows.map((row, index) => {
                const height = max > 0 ? Math.max(2, (row.total / max) * 100) : 0
                const key = dayKey(row.at)
                const selected = key !== '' && key === activeDay
                return h(pickDay ? 'button' : 'div', {
                  className: `ht-chart-col${pickDay ? ' is-button' : ''}${selected ? ' is-on' : ''}`,
                  key: row.at ?? `bucket-${index}`,
                  type: pickDay ? 'button' : undefined,
                  title: pickDay ? '点击筛选当天有写入的会话' : undefined,
                  onClick: pickDay ? () => pickDay(selected ? null : key) : undefined,
                },
                  h('div', { className: 'ht-chart-bar', title: `${row.at ? fmtDay(row.at) : ''} · ${fmtNumber(row.total)} 条` },
                    h('span', { className: 'ht-chart-seg', style: { height: `${(row.observation / Math.max(1, row.total)) * height}%`, background: ACCENT.business } }),
                    h('span', { className: 'ht-chart-seg', style: { height: `${(row.experience / Math.max(1, row.total)) * height}%`, background: ACCENT.success } }),
                    h('span', { className: 'ht-chart-seg', style: { height: `${(row.world / Math.max(1, row.total)) * height}%`, background: ACCENT.brand } }),
                  ),
                  h('span', { className: 'ht-chart-day' }, fmtDay(row.at)),
                )
              })),
              pickDay
                ? h('div', { className: 'ht-heat-note' }, activeDay ? `已筛选 ${activeDay} 的会话` : '点击某天，只看当天有写入的会话')
                : null,
              h('div', { className: 'ht-legend ht-chart-legend' },
                [['观察', ACCENT.business], ['经验', ACCENT.success], ['世界', ACCENT.brand]].map(([label, color]) =>
                  h('span', { className: 'ht-legend-row', key: label },
                    h('span', { className: 'ht-legend-dot', style: { background: color } }),
                    h('span', { className: 'ht-legend-label' }, label),
                  ),
                ),
              ),
              h('div', { className: 'ht-mini-grid ht-chart-foot' },
                h(Mini, { label: '7 日新增', value: fmtNumber(total) }),
                h(Mini, { label: '日均', value: fmtNumber(Math.round(total / Math.max(1, rows.length))) }),
                h(Mini, { label: '单日峰值', value: fmtNumber(max) }),
              ),
            ),
      )
    }

    function DocumentsCard(data) {
      const rows = data?.documents?.rows ?? []
      const totals = data?.documents?.totals ?? {}
      // The row list is capped; the card headline reports the bank total.
      const totalDocuments = typeof totals.documents === 'number' ? totals.documents : rows.length
      return h(Card, { title: '最近写入', icon: 'docs', accent: 'business', trailing: h('span', { className: 'ht-card-count' }, `${fmtNumber(totalDocuments)} 篇`) },
        rows.length === 0
          ? h('div', { className: 'ht-empty' }, data?.documents?.ok === false ? '写入记录不可用' : '暂无写入')
          : h('div', { className: 'ht-list' }, rows.slice(0, 7).map((doc) =>
              h('div', { className: 'ht-item', key: doc.id ?? `${doc.source}-${doc.updatedAt}` },
                h('div', { className: 'ht-item-main' },
                  h('div', { className: 'ht-item-title' }, `${documentSourceLabel(doc.source)}${doc.label ? ` · ${doc.label}` : ''}`),
                  h('div', { className: 'ht-item-sub' },
                    [
                      doc.sessionId ? shortSession(doc.sessionId) : null,
                      doc.updatedAt ? fmtAge(doc.updatedAt) : null,
                      doc.textLength !== null ? fmtBytes(doc.textLength) : null,
                      doc.memoryUnits !== null ? `${fmtNumber(doc.memoryUnits)} 单元` : null,
                    ].filter(Boolean).join(' · ') || '—',
                  ),
                ),
                h(Badge, { tone: 'neutral' }, fmtNumber(doc.memoryUnits)),
              ))),
      )
    }

    function MemoriesCard(data) {
      const rows = data?.memories?.rows ?? []
      return h(Card, {
        title: '最近记忆',
        icon: 'nodes',
        accent: 'brand',
        trailing: h('span', { className: 'ht-card-count' }, `${fmtNumber(data?.memories?.total)} 条`),
      },
        rows.length === 0
          ? h('div', { className: 'ht-empty' }, data?.memories?.ok === false ? '记忆列表不可用' : '暂无记忆')
          : h('div', { className: 'ht-list' }, rows.slice(0, 6).map((memory) =>
              h('div', { className: 'ht-item', key: memory.id ?? `${memory.updatedAt}-${memory.text.slice(0, 16)}` },
                h('div', { className: 'ht-item-main' },
                  h('div', { className: 'ht-memory-head' },
                    h(Badge, { tone: factTypeTone(memory.factType) }, factTypeLabel(memory.factType)),
                    memory.updatedAt ? h('span', { className: 'ht-memory-age' }, fmtAge(memory.updatedAt)) : null,
                  ),
                  h('div', { className: 'ht-memory-text' }, memory.text || '—'),
                  memory.tags?.length ? h('div', { className: 'ht-memory-tags' }, memory.tags.join(' · ')) : null,
                ),
              ))),
      )
    }

    function EntitiesCard(data) {
      const rows = data?.entities?.rows ?? []
      const tags = data?.tags?.rows ?? []
      const max = rows.reduce((value, entity) => Math.max(value, entity.mentions), 0)
      return h(Card, { title: '实体与标签', icon: 'nodes', accent: 'brand', trailing: h('span', { className: 'ht-card-count' }, `${fmtNumber(data?.entities?.total)} 个实体`) },
        rows.length === 0 && tags.length === 0
          ? h('div', { className: 'ht-empty' }, data?.entities?.ok === false ? '实体数据不可用' : '暂无实体')
          : h(React.Fragment, null,
              h('div', { className: 'ht-list' }, rows.slice(0, 6).map((entity) =>
                h('div', { className: 'ht-entity-row', key: entity.id ?? entity.name },
                  h('span', { className: 'ht-entity-name', title: entity.name ?? '' }, entity.name ?? '—'),
                  h('span', { className: 'ht-entity-bar' },
                    h('span', { className: 'ht-entity-fill', style: { width: `${max > 0 ? Math.max(4, Math.round((entity.mentions / max) * 100)) : 0}%` } }),
                  ),
                  h('span', { className: 'ht-entity-count' }, fmtNumber(entity.mentions)),
                ))),
              tags.length > 0
                ? h(React.Fragment, null,
                    h('div', { className: 'ht-subhead' }, '标签'),
                    h('div', { className: 'ht-tag-cloud' }, tags.slice(0, 10).map((item) =>
                      h('span', { className: 'ht-tag', key: item.tag, title: item.tag },
                        h('span', null, tagLabel(item.tag)),
                        h('strong', null, fmtNumber(item.count)),
                      ))),
                  )
                : null,
            ),
      )
    }

    function ActivityCard(data) {
      const history = data?.injection?.history ?? {}
      const sessions = data?.documents?.sessions ?? []
      const totals = data?.documents?.totals ?? {}
      // Rows are capped at eight; the coverage line reports the real totals (the
      // host takes documents from the API total, sessions from the fetched
      // window) instead of summing the visible rows.
      const totalSessions = typeof totals.sessions === 'number' ? totals.sessions : sessions.length
      const totalDocuments = typeof totals.documents === 'number'
        ? totals.documents
        : sessions.reduce((sum, session) => sum + session.documents, 0)
      const events = []
      if (history.lastInject?.at) {
        events.push({
          key: 'inject',
          tone: ACCENT.brand,
          title: '最近注入',
          time: fmtAge(history.lastInject.at),
          detail: fmtChars(history.lastInject.chars) ?? '—',
        })
      }
      if (history.lastSuccess?.at) {
        events.push({
          key: 'success',
          tone: ACCENT.success,
          title: '最近成功',
          time: fmtAge(history.lastSuccess.at),
          detail: eventLabel(history.lastSuccess.event),
        })
      }
      if (history.lastFailure) {
        const at = history.lastFailure.at
        const historical = at ? Date.now() - Date.parse(at) > 3_600_000 : false
        events.push({
          key: 'failure',
          tone: historical ? ACCENT.neutral : ACCENT.danger,
          title: historical ? '历史失败' : '最近失败',
          time: at ? fmtAge(at) : '—',
          detail: `${eventLabel(history.lastFailure.event)}${history.lastFailure.status ? ` · HTTP ${history.lastFailure.status}` : ''}${history.lastFailure.error ? ` · ${history.lastFailure.error}` : ''}`,
        })
      }
      return h(Card, { title: '最近活动', icon: 'history', accent: 'brand' },
        events.length === 0
          ? h('div', { className: 'ht-empty' }, '暂无活动')
          : h('div', { className: 'ht-timeline' }, events.map((event) =>
              h('div', { className: 'ht-event', key: event.key },
                h('span', { className: 'ht-event-dot', style: { background: event.tone } }),
                h('div', { className: 'ht-event-body' },
                  h('div', { className: 'ht-event-top' },
                    h('span', { className: 'ht-event-title' }, event.title),
                    h('span', { className: 'ht-event-time' }, event.time),
                  ),
                  h('div', { className: 'ht-event-detail' }, event.detail),
                ),
              ))),
        sessions.length > 0
          ? h(React.Fragment, null,
              h('div', { className: 'ht-subhead' }, `跨会话记忆 · ${fmtNumber(totalSessions)} 个会话 · ${fmtNumber(totalDocuments)} 篇文档`),
              h('div', { className: 'ht-session-list' }, sessions.slice(0, 6).map((session) =>
                h('div', { className: 'ht-session-row', key: session.id, title: session.id },
                  h('span', { className: 'ht-session-name' }, shortSession(session.id) ?? session.id),
                  h('span', { className: 'ht-session-meta' }, `${fmtNumber(session.documents)} 篇 · ${session.lastAt ? fmtAge(session.lastAt) : '—'}`),
                ))),
            )
          : null,
      )
    }

    function MemoryIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h(Icon, { name: 'nodes', size })
    }

    function LeftKpis({ data }) {
      const bank = data?.bank ?? {}
      const pages = data?.pages ?? {}
      const documents = data?.documents ?? {}
      const totals = documents.totals ?? {}
      const sessions = Array.isArray(documents.sessions) ? documents.sessions : []
      const tiles = [
        { key: 'nodes', icon: 'nodes', label: '记忆节点', value: bank.nodes, sub: `观察 ${fmtNumber(bank.observations)}`, tone: 'brand' },
        { key: 'documents', icon: 'docs', label: '文档', value: bank.documents, sub: `页面 ${fmtNumber(pages.count)}`, tone: 'business' },
        { key: 'sessions', icon: 'session', label: '活跃会话', value: totals.sessions ?? sessions.length, sub: '跨会话记忆', tone: 'business' },
        { key: 'pages', icon: 'pages', label: '管理页面', value: pages.count, sub: `文件夹 ${fmtNumber(pages.folderCount)}`, tone: 'brand' },
        { key: 'pending', icon: 'queue', label: '待整理', value: bank.pendingConsolidation, sub: 'consolidation 队列', tone: 'warn' },
        { key: 'failed', icon: 'alert', label: '失败操作', value: bank.failedOperations, sub: '需要检查', tone: 'danger' },
      ]
      return h('div', { className: 'ht-kpi-grid' }, tiles.map((tile) =>
        h('div', { className: 'ht-stat', key: tile.key, style: { '--ht-accent': ACCENT[tile.tone] ?? ACCENT.neutral } },
          h('div', { className: 'ht-stat-icon' }, h(Icon, { name: tile.icon, size: 15 })),
          h('div', { className: 'ht-stat-body' },
            h('div', { className: 'ht-stat-label' }, tile.label),
            h('div', { className: 'ht-stat-value' }, fmtNumber(tile.value)),
            h('div', { className: 'ht-stat-sub' }, tile.sub),
          ),
        ),
      ))
    }

    function LeftDonut({ data }) {
      const bank = data?.bank ?? {}
      const types = bank.factTypes ?? {}
      const rows = [
        ['world', '世界', ACCENT.brand],
        ['experience', '经验', ACCENT.success],
        ['observation', '观察', ACCENT.business],
      ].map(([key, label, color]) => ({ key, label, color, value: typeof types[key] === 'number' ? types[key] : 0 }))
      const total = rows.reduce((sum, row) => sum + row.value, 0)
      const stops = []
      let cursor = 0
      for (const row of rows) {
        const end = total > 0 ? cursor + (row.value / total) * 100 : cursor
        stops.push(`${row.color} ${cursor}% ${end}%`)
        cursor = end
      }
      return h(Card, {
        title: '记忆构成',
        icon: 'nodes',
        accent: 'brand',
        trailing: h('span', { className: 'ht-card-count' }, `${fmtNumber(total)} 条`),
      },
        total === 0
          ? h('div', { className: 'ht-empty' }, '暂无分类')
          : h(React.Fragment, null,
              h('div', { className: 'ht-donut-layout' },
                h('div', { className: 'ht-donut', style: { background: `conic-gradient(${stops.join(', ')})` } },
                  h('div', { className: 'ht-donut-center' },
                    h('strong', null, fmtNumber(total)),
                    h('span', null, '条记忆'),
                  ),
                ),
                h('div', { className: 'ht-donut-legend' }, rows.map((row) =>
                  h('div', { className: 'ht-legend-row', key: row.key },
                    h('span', { className: 'ht-legend-dot', style: { background: row.color } }),
                    h('span', { className: 'ht-legend-label' }, row.label),
                    h('span', { className: 'ht-legend-value' }, `${fmtNumber(row.value)} · ${total > 0 ? Math.round((row.value / total) * 100) : 0}%`),
                  ),
                )),
              ),
            ),
      )
    }

    const LINK_COLORS = [ACCENT.brand, ACCENT.success, ACCENT.business, ACCENT.warn, ACCENT.danger]

    function LinkDonut({ data }) {
      const types = data?.bank?.linkTypes ?? {}
      const rows = Object.entries(types)
        .filter(([, value]) => typeof value === 'number' && value > 0)
        .sort((left, right) => right[1] - left[1])
        .map(([key, value], index) => ({
          key,
          label: linkTypeLabel(key),
          value,
          color: LINK_COLORS[index % LINK_COLORS.length],
        }))
      const total = rows.reduce((sum, row) => sum + row.value, 0)
      const stops = []
      let cursor = 0
      for (const row of rows) {
        const end = total > 0 ? cursor + (row.value / total) * 100 : cursor
        stops.push(`${row.color} ${cursor}% ${end}%`)
        cursor = end
      }
      return h(Card, {
        title: '链接构成',
        icon: 'nodes',
        accent: 'success',
        trailing: h('span', { className: 'ht-card-count' }, `${fmtNumber(total)} 条`),
      },
        total === 0
          ? h('div', { className: 'ht-empty' }, '暂无链接')
          : h('div', { className: 'ht-donut-layout' },
              h('div', { className: 'ht-donut', style: { background: `conic-gradient(${stops.join(', ')})` } },
                h('div', { className: 'ht-donut-center' },
                  h('strong', null, fmtNumber(total)),
                  h('span', null, '条链接'),
                ),
              ),
              h('div', { className: 'ht-donut-legend' }, rows.map((row) =>
                h('div', { className: 'ht-legend-row', key: row.key },
                  h('span', { className: 'ht-legend-dot', style: { background: row.color } }),
                  h('span', { className: 'ht-legend-label' }, row.label),
                  h('span', { className: 'ht-legend-value' }, `${fmtNumber(row.value)} · ${total > 0 ? Math.round((row.value / total) * 100) : 0}%`),
                ),
              )),
            ),
      )
    }

    function heatLevel(value, max) {
      if (!value || max <= 0) return 0
      const ratio = value / max
      if (ratio > 0.75) return 4
      if (ratio > 0.5) return 3
      if (ratio > 0.25) return 2
      return 1
    }

    function buildHeatmap(rows) {
      const byDay = new Map()
      for (const row of rows ?? []) {
        const key = dayKey(row.at)
        if (!key) continue
        const current = byDay.get(key) ?? { total: 0, world: 0, experience: 0, observation: 0 }
        current.total += row.total || 0
        current.world += row.world || 0
        current.experience += row.experience || 0
        current.observation += row.observation || 0
        byDay.set(key, current)
      }
      const end = new Date()
      end.setHours(12, 0, 0, 0)
      const start = new Date(end)
      start.setDate(end.getDate() - 55)
      start.setDate(start.getDate() - ((start.getDay() + 6) % 7))
      const cells = []
      for (const cursor = new Date(start); cursor <= end; cursor.setDate(cursor.getDate() + 1)) {
        const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`
        const bucket = byDay.get(key) ?? { total: 0, world: 0, experience: 0, observation: 0 }
        cells.push({
          key,
          total: bucket.total,
          world: bucket.world,
          experience: bucket.experience,
          observation: bucket.observation,
          weekday: (cursor.getDay() + 6) % 7,
          month: cursor.getMonth() + 1,
          day: cursor.getDate(),
        })
      }
      const columns = []
      for (let index = 0; index < cells.length; index += 7) {
        const column = Array.from({ length: 7 }, () => null)
        for (const cell of cells.slice(index, index + 7)) column[cell.weekday] = cell
        columns.push(column)
      }
      return { cells, columns }
    }

    function HeatmapCard({ data, activeDay, onPickDay }) {
      const heatmap = data?.growth?.heatmap ?? {}
      const { cells, columns } = buildHeatmap(heatmap.rows)
      const max = cells.reduce((value, cell) => Math.max(value, cell.total), 0)
      const total = cells.reduce((sum, cell) => sum + cell.total, 0)
      const monthLabels = columns.map((column, index) => {
        const first = column.find((cell) => cell)
        const previous = index > 0 ? columns[index - 1].find((cell) => cell) : null
        if (!first) return ''
        if (!previous || previous.month !== first.month) return `${first.month}月`
        return ''
      })
      return h(Card, {
        title: '活跃度',
        icon: 'pulse',
        accent: 'brand',
        trailing: h('span', { className: 'ht-card-count' }, '最近 8 周'),
      },
        heatmap.ok === false
          ? h('div', { className: 'ht-empty' }, '活跃数据不可用')
          : h(React.Fragment, null,
              h('div', { className: 'ht-heat' },
                h('div', { className: 'ht-heat-days' }, ['周一', '', '周三', '', '周五', '', ''].map((label, index) =>
                  h('span', { key: `day-${index}` }, label),
                )),
                h('div', { className: 'ht-heat-main' },
                  h('div', { className: 'ht-heat-months', style: { gridTemplateColumns: `repeat(${columns.length}, 11px)` } },
                    monthLabels.map((label, index) => h('span', { key: `month-${index}` }, label)),
                  ),
                  h('div', { className: 'ht-heat-grid', style: { gridTemplateColumns: `repeat(${columns.length}, 11px)` } },
                    columns.flatMap((column, columnIndex) => column.map((cell, rowIndex) => {
                      if (!cell) return h('span', { className: 'ht-heat-cell', key: `empty-${columnIndex}-${rowIndex}` })
                      const selected = cell.key === activeDay
                      const level = heatLevel(cell.total, max)
                      return h('button', {
                        type: 'button',
                        className: `ht-heat-cell l${level}${selected ? ' is-on' : ''}`,
                        key: cell.key,
                        title: `${cell.key} · ${fmtNumber(cell.total)} 条 · 观察 ${fmtNumber(cell.observation)} · 经验 ${fmtNumber(cell.experience)} · 世界 ${fmtNumber(cell.world)}`,
                        onClick: () => onPickDay?.(selected ? null : cell.key),
                      })
                    })),
                  ),
                ),
              ),
              h('div', { className: 'ht-heat-legend' },
                h('span', null, '少'),
                [0, 1, 2, 3, 4].map((level) => h('span', { className: `ht-heat-cell l${level}`, key: `legend-${level}` })),
                h('span', null, '多'),
                h('span', null, `共 ${fmtNumber(total)} 条`),
              ),
              h('div', { className: 'ht-heat-note' }, activeDay ? `已筛选 ${activeDay} 的会话` : '点击某天，只看当天有写入的会话'),
            ),
      )
    }

    const RANK_COLORS = [ACCENT.brand, ACCENT.success, ACCENT.business, ACCENT.warn, ACCENT.danger, ACCENT.neutral]

    function RankList({ title, icon, accent, rows, empty }) {
      const list = Array.isArray(rows) ? rows : []
      const max = list.reduce((value, row) => Math.max(value, row.value), 0)
      return h(Card, {
        title,
        icon,
        accent,
        trailing: h('span', { className: 'ht-card-count' }, `${fmtNumber(list.length)} 项`),
      },
        list.length === 0
          ? h('div', { className: 'ht-empty' }, empty)
          : h('div', { className: 'ht-rank-list' }, list.slice(0, 6).map((row, index) =>
              h('div', { className: 'ht-rank-row', key: row.key ?? `${title}-${index}` },
                h('span', { className: 'ht-rank-dot', style: { background: RANK_COLORS[index % RANK_COLORS.length] } }),
                h('span', { className: 'ht-rank-label', title: row.label }, row.label),
                h('span', { className: 'ht-rank-track' },
                  h('span', { className: 'ht-rank-fill', style: { width: `${max > 0 ? Math.max(4, Math.round((row.value / max) * 100)) : 0}%`, background: RANK_COLORS[index % RANK_COLORS.length] } }),
                ),
                h('span', { className: 'ht-rank-value' }, `×${fmtNumber(row.value)}`),
                row.meta ? h('span', { className: 'ht-rank-meta' }, row.meta) : h('span', { className: 'ht-rank-meta' }, ''),
              ),
            )),
      )
    }

    function entityRankRows(data) {
      return (data?.entities?.rows ?? []).map((entity, index) => ({
        key: entity.id ?? entity.name ?? `entity-${index}`,
        label: entity.name ?? '—',
        value: entity.mentions ?? 0,
        meta: entity.lastSeen ? fmtAge(entity.lastSeen) : '',
      }))
    }

    function tagRankRows(data) {
      return (data?.tags?.rows ?? []).map((item) => ({
        key: item.tag,
        label: tagLabel(item.tag),
        value: item.count ?? 0,
        meta: '',
      }))
    }

    function operationStatusRows(data) {
      const counts = data?.bank?.operationsByStatus ?? {}
      return Object.entries(counts)
        .filter(([, value]) => typeof value === 'number' && value > 0)
        .map(([status, value]) => ({
          key: status,
          label: statusLabel(status),
          value,
          meta: '',
        }))
        .sort((left, right) => right.value - left.value || left.label.localeCompare(right.label, 'zh-CN'))
    }

    function sourceRankRows(data) {
      return (data?.documents?.sources ?? []).map((item) => ({
        key: item.source ?? 'none',
        label: item.source ? documentSourceLabel(item.source) : '未标注',
        value: item.count ?? 0,
        meta: '',
      }))
    }

    function failureStageLabel(stage) {
      if (stage === 'mental_model_retraction_ops') return '撤回'
      if (stage === 'mental_model_delta_ops') return '增量'
      if (stage === 'reflect') return '反思'
      if (stage === 'consolidation') return '整理'
      return stage || ''
    }

    function failureRankRows(data) {
      const groups = new Map()
      for (const row of data?.operations?.failures?.rows ?? []) {
        const stage = failureStageLabel(row.stage)
        const reason = row.timeoutSeconds ? `超时 ${fmtNumber(row.timeoutSeconds)} 秒` : (row.message || '未说明')
        const label = stage ? `${taskTypeLabel(row.taskType)} · ${stage}` : taskTypeLabel(row.taskType)
        const key = `${label}|${reason}`
        const current = groups.get(key) ?? { key, label, value: 0, reason, at: '' }
        current.value += 1
        if (row.updatedAt && (!current.at || Date.parse(row.updatedAt) > Date.parse(current.at))) current.at = row.updatedAt
        groups.set(key, current)
      }
      return [...groups.values()]
        .sort((left, right) => right.value - left.value || left.label.localeCompare(right.label, 'zh-CN'))
        .map((row) => ({
          key: row.key,
          label: row.label,
          value: row.value,
          meta: row.at ? `${row.reason} · ${fmtAge(row.at)}` : row.reason,
        }))
    }

    function filterSessions(sessions, query, sort, activeDay) {
      const needle = query.trim().toLowerCase()
      const rows = sessions.filter((session) => {
        if (activeDay && dayKey(session.lastAt) !== activeDay) return false
        if (!needle) return true
        return String(session.id ?? '').toLowerCase().includes(needle)
      })
      rows.sort((left, right) => {
        if (sort === 'documents') {
          return (right.documents ?? 0) - (left.documents ?? 0)
            || (Date.parse(right.lastAt ?? '') || 0) - (Date.parse(left.lastAt ?? '') || 0)
        }
        return (Date.parse(right.lastAt ?? '') || 0) - (Date.parse(left.lastAt ?? '') || 0)
      })
      return rows
    }

    function LeftSessionCards({ data, query, sort, activeDay, onQuery, onSort, onPickDay }) {
      const documents = data?.documents ?? {}
      const sessions = Array.isArray(documents.sessions) ? documents.sessions : []
      const totals = documents.totals ?? {}
      const totalSessions = typeof totals.sessions === 'number' ? totals.sessions : sessions.length
      const visible = filterSessions(sessions, query, sort, activeDay)
      const loaded = sessions.reduce((sum, session) => sum + (session.documents || 0), 0)
      return h(Card, {
        title: '跨会话记忆',
        icon: 'history',
        accent: 'business',
        trailing: h('span', { className: 'ht-card-count' }, `${fmtNumber(totalSessions)} 个会话`),
      },
        h('div', { className: 'ht-toolbar' },
          h('input', {
            className: 'ht-search',
            type: 'search',
            placeholder: '搜索会话',
            value: query,
            onChange: (event) => onQuery(event.target.value),
          }),
          h('div', { className: 'ht-chips' },
            h('button', { type: 'button', className: sort === 'recent' ? 'ht-chip is-on' : 'ht-chip', onClick: () => onSort('recent') }, '最近活跃'),
            h('button', { type: 'button', className: sort === 'documents' ? 'ht-chip is-on' : 'ht-chip', onClick: () => onSort('documents') }, '文档数'),
            activeDay
              ? h('button', { type: 'button', className: 'ht-chip', onClick: () => onPickDay(null) }, `清除 ${activeDay}`)
              : null,
          ),
        ),
        sessions.length === 0
          ? h('div', { className: 'ht-empty' }, '暂无跨会话文档')
          : visible.length === 0
            ? h('div', { className: 'ht-empty' }, '没有匹配的会话')
            : h('div', { className: 'ht-session-cards' }, visible.map((session, index) => {
                const share = loaded > 0 ? Math.round(((session.documents || 0) / loaded) * 100) : 0
                return h('div', { className: 'ht-session-card', key: session.id ?? `session-${index}` },
                  h('div', {
                    className: 'ht-share',
                    style: { background: `conic-gradient(var(--ht-brand) ${share}%, color-mix(in srgb, var(--ht-border) 80%, transparent) 0)` },
                    title: `占已加载文档 ${share}%`,
                  }, h('span', null, `${share}%`)),
                  h('div', { className: 'ht-session-card-main' },
                    h('div', { className: 'ht-session-card-head' },
                      h('span', { className: 'ht-session-card-name', title: session.id }, shortSession(session.id) ?? session.id ?? '—'),
                      h('span', { className: 'ht-session-card-age' }, session.lastAt ? fmtAge(session.lastAt) : '—'),
                    ),
                    h('div', { className: 'ht-session-card-stats' },
                      h(Mini, { label: '文档', value: fmtNumber(session.documents) }),
                      h(Mini, { label: '记忆单元', value: fmtNumber(session.memoryUnits) }),
                      h(Mini, { label: '占比', value: `${share}%` }),
                    ),
                  ),
                )
              })),
      )
    }

    function insightLines(data) {
      const lines = []
      if (data?.growth?.heatmap?.ok !== false) {
        const active = buildHeatmap(data?.growth?.heatmap?.rows).cells.filter((cell) => cell.total > 0)
        if (active.length > 0) {
          const top = active.reduce((best, cell) => (cell.total > best.total ? cell : best))
          const [, month, day] = top.key.split('-').map((part) => Number(part))
          lines.push({
            key: 'day',
            day: top.key,
            text: `最近 8 周有 ${fmtNumber(active.length)} 天写入，最多 ${month}/${day}（${fmtNumber(top.total)} 条）`,
          })
        }
      }
      const failures = failureRankRows(data)
      if (failures.length > 0) {
        const top = failures[0]
        const total = data?.operations?.failures?.total
        const scope = typeof total === 'number' ? `失败 ${fmtNumber(total)} 次里` : '最近失败里'
        lines.push({ key: 'fail', text: `${scope}，最多是${top.label}（${fmtNumber(top.value)}）` })
      }
      const sources = sourceRankRows(data)
      if (sources.length > 0) {
        const top = sources[0]
        lines.push({ key: 'source', text: `已加载文档里，${top.label}最多（${fmtNumber(top.value)} 篇）` })
      }
      return lines.slice(0, 3)
    }

    function InsightLead({ data, activeDay, onPickDay }) {
      const lines = insightLines(data)
      return h(Card, {
        title: '结论',
        icon: 'pulse',
        accent: 'brand',
      },
        lines.length === 0
          ? h('div', { className: 'ht-empty' }, '暂无足够数据')
          : h('ul', { className: 'ht-insights' }, lines.map((line) => {
              const selected = line.day && line.day === activeDay
              const text = line.day ? `${line.text}，${selected ? '再次点击清除' : '点击只看当天'}` : line.text
              return h('li', { key: line.key },
                line.day
                  ? h('button', {
                      type: 'button',
                      className: `ht-insight-btn${selected ? ' is-on' : ''}`,
                      onClick: () => onPickDay?.(selected ? null : line.day),
                    }, text)
                  : text,
              )
            })),
      )
    }

    function GlobalPrefCard({ data }) {
      const global = data?.globalBank ?? {}
      const rows = uniquePreferenceRows(global.rows)
      const mode = !global.configured
        ? null
        : (global.sharedWithProject ? '与项目共用' : (global.recall ? '自动召回' : '仅存储'))
      return h(Card, {
        title: '全局偏好',
        icon: 'database',
        accent: 'business',
        trailing: mode ? h('span', { className: 'ht-card-count' }, mode) : null,
      },
        !global.configured
          ? h('div', { className: 'ht-empty' }, '未配置全局偏好')
          : h(React.Fragment, null,
              h('div', { className: 'ht-mini-grid' },
                h(Mini, { label: '节点', value: fmtNumber(global.nodes) }),
                h(Mini, { label: '观察', value: fmtNumber(global.observations) }),
                h(Mini, { label: '最近写入', value: global.lastMemoryWriteAt ? fmtAge(global.lastMemoryWriteAt) : '—' }),
              ),
              rows.length > 0
                ? h('div', { className: 'ht-pref-list' }, rows.map((memory) =>
                    h('div', { className: 'ht-pref', key: memory.id ?? memory.updatedAt }, memory.text || '—'),
                  ))
                : h('div', { className: 'ht-card-note' }, global.ok === false ? '偏好内容不可用' : '暂无偏好条目'),
              global.error ? h('div', { className: 'ht-card-note' }, global.error) : null,
            ),
      )
    }

    function LeftOverview({ data, ctx, props, query, sort, activeDay, onQuery, onSort, onPickDay }) {
      const entities = data?.entities ?? {}
      const tags = data?.tags ?? {}
      const documents = data?.documents ?? {}
      const statusRows = operationStatusRows(data)
      return h(React.Fragment, null,
        h('div', { className: 'ht-left-split' },
          h(InsightLead, { data, activeDay, onPickDay }),
          h(GlobalPrefCard, { data }),
        ),
        h('div', { className: 'ht-left-band' },
          h(LeftKpis, { data }),
          h(GrowthCard, { ...data, activeDay, pickDay: onPickDay }),
        ),
        h('div', { className: 'ht-left-heat' },
          h(HeatmapCard, { data, activeDay, onPickDay }),
          h(LeftDonut, { data }),
          h(LinkDonut, { data }),
        ),
        h('div', { className: 'ht-left-lists' },
          h(RankList, {
            title: '实体',
            icon: 'nodes',
            accent: 'brand',
            rows: entityRankRows(data),
            empty: entities.ok === false ? '实体数据不可用' : '暂无实体',
          }),
          h(RankList, {
            title: '标签',
            icon: 'pages',
            accent: 'business',
            rows: tagRankRows(data),
            empty: tags.ok === false ? '标签数据不可用' : '暂无标签',
          }),
          h(RankList, {
            title: '操作状态',
            icon: 'queue',
            accent: 'warn',
            rows: statusRows,
            empty: '暂无操作',
          }),
        ),
        h(RankList, {
          title: '失败原因',
          icon: 'alert',
          accent: 'danger',
          rows: failureRankRows(data),
          empty: data?.operations?.failures?.ok === false ? '失败明细不可用' : '暂无失败',
        }),
        h('div', { className: 'ht-left-lists' },
          h(RankList, {
            title: '文档来源',
            icon: 'docs',
            accent: 'business',
            rows: sourceRankRows(data),
            empty: documents.ok === false ? '来源不可用' : '暂无来源',
          }),
          h(DocumentsCard, data),
          h(PagesCard, { data, ctx, panelProps: props }),
        ),
        h(LeftSessionCards, { data, query, sort, activeDay, onQuery, onSort, onPickDay }),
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
        const [sessionQuery, setSessionQuery] = React.useState('')
        const [sessionSort, setSessionSort] = React.useState('recent')
        const [activeDay, setActiveDay] = React.useState(null)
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
        const health = data?.server?.health
        return h('div', { className: rootClass, ref: snapshot.rootRef },
          h('div', { className: 'ht-shell' },
            h('header', { className: 'ht-hero' },
              h('div', { className: 'ht-hero-main' },
                h('div', { className: 'ht-eyebrow' }, host === 'left' ? 'MEMORY INSIGHTS' : '本地记忆系统'),
                h('h1', { className: 'ht-title' }, host === 'left' ? '记忆系统总览' : '记忆系统'),
                h('div', { className: 'ht-hero-sub' }, host === 'left' ? `${bankId} · 跨会话汇总` : bankId),
                h('div', { className: 'ht-hero-meta' },
                  data
                    ? `更新于 ${fmtClock(data.generatedAt)} · 每 15 秒刷新`
                    : '正在连接本地 daemon…',
                ),
              ),
              h('div', { className: 'ht-hero-actions' },
                host === 'left'
                  ? h('span', { className: 'ht-version', title: '当前客户端版本，看不到这枚标记说明页面还在用旧包' }, `v${UI_VERSION}`)
                  : null,
                h('span', { className: `ht-status ht-status-${healthTone(health)}` },
                  h('span', { className: 'ht-status-dot' }),
                  healthLabel(health),
                ),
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
                  className: 'ht-btn ht-btn-primary',
                  onClick: snapshot.refresh,
                  disabled: snapshot.loading,
                },
                  snapshot.loading ? '刷新中…' : '刷新',
                ),
              ),
            ),
            snapshot.error
              ? h('div', { className: 'ht-error' },
                  h(Icon, { name: 'alert', size: 15 }),
                  h('span', null, snapshot.error),
                )
              : null,
            !data && snapshot.loading
              ? h('div', { className: 'ht-loading' },
                  h('div', { className: 'ht-skeleton' }),
                  h('div', { className: 'ht-skeleton short' }),
                  h('div', { className: 'ht-skeleton' }),
                )
              : null,
            data
              ? host === 'left'
                ? h(React.Fragment, null,
                    // Reference dsh-context's Context Insights page: KPI band
                    // beside the 7-day chart, composition plus ranked ledgers,
                    // and a searchable session board. Day clicks filter that
                    // board. No current-session injection/runtime here.
                    h(LeftOverview, {
                      data,
                      ctx,
                      props,
                      query: sessionQuery,
                      sort: sessionSort,
                      activeDay,
                      onQuery: setSessionQuery,
                      onSort: setSessionSort,
                      onPickDay: setActiveDay,
                    }),
                    h('div', { className: 'ht-foot' },
                      h('span', null, `本地运行 · 只读监控 · 跨会话汇总 · 客户端 ${UI_VERSION}`),
                      h('span', null, `记忆库 ${bankId}`),
                    ),
                  )
                : h(React.Fragment, null,
                    h(Summary, data),
                    h('div', { className: 'ht-grid' },
                      h(StatusCard, data),
                      h(BankCard, data),
                      h(CompositionCard, data),
                      h(InjectionCard, data),
                      h(GrowthCard, data),
                      h(DocumentsCard, data),
                      h(MemoriesCard, data),
                      h(EntitiesCard, data),
                      h(OperationsCard, data),
                      h(PagesCard, { data, ctx, panelProps: props }),
                    ),
                    h(ActivityCard, data),
                    h('div', { className: 'ht-foot' },
                      h('span', null, '本地运行 · 只读监控'),
                      h('span', null, `记忆库 ${bankId}`),
                    ),
                  )
              : null,
          ),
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
