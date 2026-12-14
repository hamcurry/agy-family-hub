'use strict';

const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const SRC_DIR = path.join(PLUGIN_DIR, 'src');

async function buildAll() {
  const uiRes = await esbuild.build({
    entryPoints: [path.join(SRC_DIR, 'app.js')],
    bundle: true,
    minify: true,
    legalComments: 'eof',
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    write: false
  });
  const uiJs = uiRes.outputFiles[0].text;

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AGY 家庭用量面板 v5.2.2</title>
  <style>
    :root {
      --bg-0: var(--color-background-primary, #0d1017);
      --bg-1: var(--color-background-secondary, #151923);
      --bg-2: var(--color-background-tertiary, #1d2331);
      --bg-hover: rgba(255, 255, 255, 0.04);
      --fg-1: var(--color-text-primary, #f1f5f9);
      --fg-2: var(--color-text-secondary, #94a3b8);
      --fg-3: var(--color-text-tertiary, #64748b);
      --bd-1: var(--color-border-primary, rgba(148, 163, 184, 0.14));
      --bd-strong: rgba(148, 163, 184, 0.25);
      --accent: #3b82f6;
      --accent-hover: #2563eb;
      --green: #10b981;
      --amber: #f59e0b;
      --red: #ef4444;
      --purple: #a855f7;
      --radius-lg: 14px;
      --radius-md: 10px;
      --radius-sm: 7px;
    }
    [data-theme="light"], html.light {
      --bg-0: var(--color-background-primary, #f8fafc);
      --bg-1: var(--color-background-secondary, #ffffff);
      --bg-2: var(--color-background-tertiary, #f1f5f9);
      --bg-hover: rgba(15, 23, 42, 0.035);
      --fg-1: var(--color-text-primary, #0f172a);
      --fg-2: var(--color-text-secondary, #475569);
      --fg-3: var(--color-text-tertiary, #64748b);
      --bd-1: var(--color-border-primary, rgba(15, 23, 42, 0.09));
      --bd-strong: rgba(15, 23, 42, 0.18);
    }

    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px 18px 24px;
      background: var(--bg-0);
      color: var(--fg-1);
      font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
      font-size: 13px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11.5px;
    }
    .muted { color: var(--fg-2); }
    .txt-danger { color: var(--red) !important; }

    /* Topbar */
    .topbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
      padding-bottom: 14px;
      margin-bottom: 14px;
      border-bottom: 1px solid var(--bd-1);
    }
    .topbar-left {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .brand {
      font-size: 16.5px;
      font-weight: 700;
      letter-spacing: -0.015em;
      display: inline-flex;
      align-items: baseline;
      gap: 6px;
    }
    .ver {
      font-size: 11px;
      font-weight: 500;
      color: var(--fg-3);
      font-variant-numeric: tabular-nums;
    }
    .saas-update-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: rgba(239, 68, 68, 0.1);
      color: var(--fg-1);
      border: 1px solid rgba(239, 68, 68, 0.35);
      border-radius: 999px;
      padding: 3px 10px 3px 8px;
      font-size: 11.5px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      cursor: pointer;
      transition: all 0.16s ease;
    }
    .saas-update-pill:hover:not(:disabled) {
      background: rgba(239, 68, 68, 0.18);
      border-color: var(--red);
      transform: translateY(-0.5px);
    }
    .saas-update-pill:disabled {
      opacity: 0.65;
      cursor: wait;
    }
    .saas-red-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--red);
      box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.22);
      flex-shrink: 0;
      animation: saasPulse 2s infinite;
    }
    @keyframes saasPulse {
      0%, 100% { box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.28); }
      50% { box-shadow: 0 0 0 5px rgba(239, 68, 68, 0.08); }
    }
    .saas-spin-ring {
      width: 11px;
      height: 11px;
      border: 2px solid rgba(239, 68, 68, 0.28);
      border-top-color: var(--red);
      border-radius: 50%;
      flex-shrink: 0;
      animation: spin 0.75s linear infinite;
    }
    .ident-pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      background: var(--bg-1);
      color: var(--fg-1);
      border: 1px solid var(--bd-1);
      border-radius: 999px;
      padding: 6px 14px;
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
      transition: border-color 0.15s;
    }
    .ident-pill:hover { border-color: var(--accent); }
    .ident-unlinked {
      border-color: var(--amber);
      background: rgba(245, 158, 11, 0.12);
      color: var(--amber);
      font-weight: 600;
    }
    .sync-indicator {
      font-size: 11.5px;
      color: var(--fg-2);
    }

    .topbar-right {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .nav-pills {
      display: inline-flex;
      align-items: center;
      background: var(--bg-1);
      border: 1px solid var(--bd-1);
      border-radius: 11px;
      padding: 4px;
      gap: 4px;
      flex-wrap: wrap;
    }
    .nav-btn {
      background: transparent;
      color: var(--fg-2);
      border: none;
      border-radius: 8px;
      padding: 7.5px 15px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.14s ease;
    }
    .nav-btn:hover { color: var(--fg-1); background: var(--bg-hover); }
    .nav-active {
      background: var(--bg-2);
      color: var(--fg-1);
      font-weight: 600;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14);
    }
    .alert-dot {
      background: var(--red);
      color: #fff;
      font-size: 10px;
      font-weight: 700;
      padding: 0 5px;
      border-radius: 999px;
      line-height: 15px;
    }

    /* Buttons & Inputs */
    .btn {
      background: var(--bg-1);
      color: var(--fg-1);
      border: 1px solid var(--bd-1);
      border-radius: 8px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: all 0.14s ease;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .btn:hover:not(:disabled) { border-color: var(--bd-strong); background: var(--bg-2); }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-sm { padding: 6.5px 13px; font-size: 12.5px; }
    .topbar-right > .btn-sm {
      padding: 8.5px 17px;
      font-size: 13px;
      border-radius: 10px;
    }
    .btn-xs { padding: 3px 8px; font-size: 11.5px; border-radius: 6px; }
    .btn-primary { background: var(--accent); color: #fff; border-color: var(--accent); font-weight: 600; }
    .btn-primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
    .btn-danger { background: var(--red); color: #fff; border-color: var(--red); font-weight: 600; }
    .btn-danger:hover:not(:disabled) { background: #dc2626; border-color: #dc2626; }
    .btn-accent {
      background: rgba(16, 185, 129, 0.14);
      color: var(--green);
      border-color: rgba(16, 185, 129, 0.3);
      font-weight: 600;
    }
    .btn-accent:hover:not(:disabled) { background: rgba(16, 185, 129, 0.22); border-color: rgba(16, 185, 129, 0.45); }
    .btn-warn-outline { border-color: rgba(245, 158, 11, 0.45); color: var(--amber); background: rgba(245, 158, 11, 0.08); }
    .btn-back-prominent {
      background: rgba(245, 158, 11, 0.16);
      color: #fbbf24;
      border: 1.5px solid rgba(245, 158, 11, 0.72);
      border-radius: 999px;
      padding: 6px 14px;
      font-size: 12.5px;
      font-weight: 700;
      box-shadow: 0 2px 10px rgba(245, 158, 11, 0.15);
    }
    .btn-back-prominent:hover:not(:disabled) {
      background: rgba(245, 158, 11, 0.26);
      border-color: #fbbf24;
      color: #fde68a;
      transform: translateY(-0.5px);
    }
    [data-theme="light"] .btn-back-prominent, html.light .btn-back-prominent {
      color: #b45309;
      background: rgba(245, 158, 11, 0.14);
      border-color: rgba(217, 119, 6, 0.65);
    }
    .btn-active { border-color: var(--accent); color: var(--accent); }
    .btn-ghost { background: transparent; border-color: transparent; color: var(--fg-2); }
    .btn-ghost:hover:not(:disabled) { background: var(--bg-2); border-color: transparent; color: var(--fg-1); }
    .btn-link { background: transparent; border: none; color: var(--accent); padding: 0 3px; text-decoration: underline; }
    .btn-icon {
      background: transparent;
      border: 1px solid var(--bd-1);
      color: var(--fg-2);
      border-radius: 5px;
      width: 22px;
      height: 22px;
      font-size: 10px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .btn-icon:hover:not(:disabled) { border-color: var(--accent); color: var(--fg-1); }
    .btn-icon:disabled { opacity: 0.35; cursor: not-allowed; }

    .inp {
      background: var(--bg-0);
      color: var(--fg-1);
      border: 1px solid var(--bd-1);
      border-radius: var(--radius-sm);
      padding: 5.5px 9px;
      font-size: 12px;
      transition: border-color 0.14s;
    }
    .inp:focus { outline: none; border-color: var(--accent); }
    .inp-num { width: 58px; text-align: center; font-variant-numeric: tabular-nums; }

    /* Tags & Badges */
    .admin-tag {
      background: rgba(59, 130, 246, 0.16);
      color: var(--accent);
      font-size: 10.5px;
      padding: 1px 6px;
      border-radius: 999px;
      font-weight: 600;
    }
    .mini-tag {
      font-size: 10.5px;
      padding: 1.5px 7px;
      border-radius: 999px;
      font-weight: 600;
      white-space: nowrap;
    }
    .tag-ok { background: rgba(16, 185, 129, 0.14); color: var(--green); }
    .tag-warn { background: rgba(245, 158, 11, 0.14); color: var(--amber); }
    .tag-err { background: rgba(239, 68, 68, 0.15); color: #f87171; }
    .tag-blue { background: rgba(59, 130, 246, 0.15); color: var(--accent); }
    .tag-me { background: rgba(59, 130, 246, 0.16); color: var(--accent); }
    .tag-neutral { background: var(--bg-2); color: var(--fg-2); }

    /* Pool Selector Toolbar */
    .toolbar-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 14px;
    }
    .member-legend-strip {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 14px;
      padding: 0 2px;
      margin: -2px 0;
      font-size: 11.5px;
      line-height: 1.4;
    }
    .legend-item {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      white-space: nowrap;
    }
    .legend-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .legend-nick {
      color: var(--fg-1);
      font-weight: 600;
    }
    .legend-cname {
      color: var(--fg-2);
      font-size: 11.5px;
    }
    .pool-tabs {
      display: inline-flex;
      gap: 10px;
      flex-wrap: wrap;
    }
    .pool-tab {
      background: var(--bg-1);
      color: var(--fg-2);
      border: 1px solid var(--bd-1);
      border-radius: 12px;
      padding: 10px 22px;
      min-width: 250px;
      justify-content: center;
      font-size: 13.5px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 9px;
      transition: all 0.15s ease;
    }
    .pool-tab:hover { border-color: var(--bd-strong); color: var(--fg-1); }
    .pool-tab-active {
      background: var(--bg-2);
      color: var(--fg-1);
      border-color: var(--accent);
      font-weight: 600;
    }
    .tab-rem {
      font-size: 12px;
      color: var(--fg-2);
      background: var(--bg-0);
      padding: 2.5px 10px;
      border-radius: 999px;
      font-variant-numeric: tabular-nums;
    }
    .pool-dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; }
    .pool-dot-gem { background: var(--accent); }
    .pool-dot-3p { background: var(--purple); }

    .metric-switch {
      display: inline-flex;
      background: var(--bg-1);
      border: 1px solid var(--bd-1);
      border-radius: 11px;
      padding: 3.5px;
      gap: 3px;
    }
    .seg-btn {
      background: transparent;
      color: var(--fg-2);
      border: none;
      padding: 7px 16px;
      border-radius: 8px;
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
    }
    .seg-active { background: var(--bg-2); color: var(--fg-1); font-weight: 600; }

    /* Main Pool Cards */
    .cards-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
      gap: 14px;
    }
    .pool-card {
      background: var(--bg-1);
      border: 1px solid var(--bd-1);
      border-radius: var(--radius-lg);
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .pool-card-top {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 10px;
    }
    .pool-title-line {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .pool-title { font-size: 14.5px; font-weight: 700; letter-spacing: -0.01em; }
    .pool-sub { font-size: 11.5px; color: var(--fg-3); margin-top: 2px; font-variant-numeric: tabular-nums; }

    .burn-pill {
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 999px;
      font-weight: 500;
    }
    .burn-safe { background: rgba(16, 185, 129, 0.1); color: var(--green); }
    .burn-warn { background: rgba(245, 158, 11, 0.14); color: var(--amber); font-weight: 600; }

    .reset-chip {
      text-align: right;
      background: var(--bg-2);
      border-radius: 9px;
      padding: 5px 10px;
      flex-shrink: 0;
    }
    .reset-lbl { display: block; font-size: 10px; color: var(--fg-3); }
    .reset-val { font-size: 12.5px; font-weight: 700; color: var(--fg-1); font-variant-numeric: tabular-nums; }

    /* Official Quota Hero Battery Block */
    .quota-hero {
      background: var(--bg-0);
      border: 1px solid var(--bd-1);
      border-radius: var(--radius-md);
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .quota-hero-top {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 8px;
      flex-wrap: wrap;
    }
    .quota-rem-wrap {
      display: flex;
      align-items: baseline;
      gap: 7px;
      flex-wrap: wrap;
    }
    .quota-rem-label { font-size: 11.5px; color: var(--fg-2); }
    .quota-rem-num {
      font-size: 20px;
      font-weight: 800;
      letter-spacing: -0.02em;
      font-variant-numeric: tabular-nums;
    }
    .quota-meta-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 11.5px;
      color: var(--fg-2);
      font-variant-numeric: tabular-nums;
    }
    .quota-meta-right b { color: var(--fg-1); }

    .battery-track {
      height: 7px;
      background: var(--bg-2);
      border-radius: 999px;
      overflow: hidden;
    }
    .battery-fill {
      height: 100%;
      border-radius: 999px;
      transition: width 0.3s ease;
    }

    .inline-alert {
      border-radius: 7px;
      padding: 7px 10px;
      font-size: 11.5px;
      line-height: 1.45;
    }
    .inline-alert-err { background: rgba(239, 68, 68, 0.12); border: 1px solid rgba(239, 68, 68, 0.35); color: #fca5a5; }
    .inline-alert-warn { background: rgba(245, 158, 11, 0.11); border: 1px solid rgba(245, 158, 11, 0.35); color: var(--amber); }
    .ghost-inc { margin-top: 3px; font-size: 11px; opacity: 0.9; }

    .stack-bar {
      display: flex;
      height: 6px;
      border-radius: 999px;
      overflow: hidden;
      background: var(--bg-2);
      gap: 1.5px;
    }
    .stack-seg { height: 100%; transition: width 0.25s ease; }

    /* Compact 6-Person Leaderboard Cards */
    .m-list { display: flex; flex-direction: column; gap: 7px; }
    .m-card {
      background: var(--bg-0);
      border: 1px solid var(--bd-1);
      border-radius: var(--radius-md);
      padding: 9px 12px;
      transition: border-color 0.14s;
    }
    .m-card:hover { border-color: var(--bd-strong); }
    .m-card-me { border-color: rgba(59, 130, 246, 0.35); }
    .m-card-locked { border-color: rgba(239, 68, 68, 0.5); }

    .m-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      cursor: pointer;
      flex-wrap: wrap;
    }
    .m-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: wrap; }
    .m-color { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
    .m-rank { font-size: 11.5px; font-weight: 600; color: var(--fg-3); font-variant-numeric: tabular-nums; }
    .online-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--green); flex-shrink: 0; }
    .offline-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--fg-3); opacity: 0.5; flex-shrink: 0; }
    .m-nick {
      font-weight: 600;
      font-size: 13px;
      max-width: 170px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .m-right {
      display: flex;
      align-items: center;
      gap: 9px;
      margin-left: auto;
      font-variant-numeric: tabular-nums;
    }
    .pool-chip {
      font-size: 11px;
      color: var(--fg-2);
      background: var(--bg-1);
      border: 1px solid var(--bd-1);
      border-radius: 6px;
      padding: 1px 7px;
    }
    .pool-chip b { color: var(--fg-1); }
    .pool-chip-warn { border-color: rgba(245, 158, 11, 0.4); color: var(--amber); }
    .m-val { font-size: 12.5px; color: var(--fg-1); }
    .m-pct { font-size: 14.5px; font-weight: 700; min-width: 46px; text-align: right; }
    .m-chev { font-size: 11px; color: var(--fg-3); }

    .m-bar-track {
      height: 4.5px;
      background: var(--bg-2);
      border-radius: 999px;
      overflow: hidden;
      margin-top: 7px;
    }
    .m-bar-fill { height: 100%; border-radius: 999px; transition: width 0.25s ease; }

    .member-expand {
      margin-top: 9px;
      padding-top: 8px;
      border-top: 1px dashed var(--bd-1);
      font-size: 11.5px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .expand-meta { display: flex; flex-wrap: wrap; gap: 10px; color: var(--fg-2); }
    .expand-meta b { color: var(--fg-1); }
    .expand-models { display: flex; flex-direction: column; gap: 4px; }
    .model-line {
      display: flex;
      justify-content: space-between;
      padding: 4px 8px;
      background: var(--bg-1);
      border-radius: 6px;
      font-variant-numeric: tabular-nums;
    }

    .pool-footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      padding-top: 6px;
      border-top: 1px solid var(--bd-1);
      font-size: 11.5px;
      font-variant-numeric: tabular-nums;
    }
    .period-mini-nav {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      color: var(--fg-2);
    }

    /* First-Open Dual-Role Onboarding Hero */
    .onboard-hero {
      background: linear-gradient(145deg, rgba(59, 130, 246, 0.09), rgba(168, 85, 247, 0.05));
      border: 1px solid rgba(59, 130, 246, 0.32);
      border-radius: var(--radius-lg);
      padding: 16px 18px;
      margin-bottom: 16px;
    }
    .onboard-head {
      margin-bottom: 12px;
    }
    .onboard-title {
      font-size: 15px;
      font-weight: 700;
      margin-bottom: 3px;
    }
    .onboard-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 12px;
    }
    .onboard-card {
      background: var(--bg-1);
      border: 1px solid var(--bd-strong);
      border-radius: var(--radius-md);
      padding: 14px 15px;
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .onboard-card-member {
      border-color: rgba(59, 130, 246, 0.45);
      box-shadow: 0 4px 16px rgba(59, 130, 246, 0.08);
    }
    .onboard-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .onboard-role-title {
      font-size: 14px;
      font-weight: 700;
    }
    .onboard-desc {
      font-size: 12px;
      color: var(--fg-2);
      line-height: 1.55;
    }
    .onboard-input-row {
      display: flex;
      gap: 8px;
      align-items: center;
      flex-wrap: wrap;
      padding-top: 2px;
    }

    /* Exclusive Accordion Drawers */
    .drawer {
      background: var(--bg-1);
      border: 1px solid var(--bd-strong);
      border-radius: var(--radius-lg);
      padding: 14px 16px;
      margin-bottom: 14px;
    }
    .drawer-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .two-col-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
      gap: 10px;
    }
    .stack-grid { display: grid; gap: 8px; }
    .sub-card {
      background: var(--bg-0);
      border: 1px solid var(--bd-1);
      border-radius: var(--radius-md);
      padding: 12px;
    }
    .sub-title { font-weight: 600; font-size: 12.5px; margin-bottom: 8px; }

    .add-member-bar {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      align-items: center;
      margin-bottom: 10px;
      padding: 10px;
      background: var(--bg-0);
      border: 1px solid var(--bd-1);
      border-radius: var(--radius-md);
    }
    .roster-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .dev-stack { margin-top: 8px; display: flex; flex-direction: column; gap: 5px; }
    .dev-line {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      padding: 5px 9px;
      background: var(--bg-1);
      border-radius: 7px;
      font-size: 11.5px;
    }
    .dev-line-left { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .code-pill {
      background: var(--bg-1);
      border: 1px solid rgba(59, 130, 246, 0.4);
      color: var(--accent);
      padding: 2px 7px;
      border-radius: 6px;
      font-weight: 700;
    }

    .mode-radio-group { display: flex; flex-direction: column; gap: 6px; }
    .mode-card {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 7px 10px;
      border: 1px solid var(--bd-1);
      border-radius: 8px;
      background: var(--bg-1);
      cursor: pointer;
      font-size: 12px;
    }
    .mode-card.mode-active {
      border-color: var(--accent);
      background: rgba(59, 130, 246, 0.08);
    }

    .switch-row {
      display: flex;
      align-items: flex-start;
      gap: 7px;
      margin-bottom: 8px;
      cursor: pointer;
      font-size: 12px;
    }
    .field-row {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      margin-bottom: 7px;
      font-size: 12px;
      color: var(--fg-2);
    }
    .chk-list { display: flex; flex-wrap: wrap; gap: 6px; }
    .chk-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      background: var(--bg-1);
      border: 1px solid var(--bd-1);
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      cursor: pointer;
    }
    .admin-key-box {
      margin-top: 10px;
      padding-top: 8px;
      border-top: 1px dashed var(--bd-1);
      font-size: 11.5px;
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .clean-ok-line {
      color: var(--green);
      font-size: 12px;
    }
    .clean-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }
    .clean-table th, .clean-table td {
      padding: 7px 9px;
      border-bottom: 1px solid var(--bd-1);
      text-align: left;
      white-space: nowrap;
    }
    .clean-table th { color: var(--fg-2); font-weight: 600; font-size: 11.5px; }

    /* Charts */
    .filter-bar { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 10px; }
    .vbar-chart {
      display: flex;
      align-items: flex-end;
      justify-content: space-between;
      gap: 8px;
      height: 140px;
      padding-top: 14px;
    }
    .vbar-chart-24 { gap: 3px; height: 128px; }
    .vbar-col { flex: 1; display: flex; flex-direction: column; align-items: center; height: 100%; min-width: 0; }
    .vbar-val { font-size: 10px; color: var(--fg-2); height: 14px; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .vbar-track {
      flex: 1;
      width: 100%;
      max-width: 32px;
      background: var(--bg-2);
      border-radius: 5px 5px 3px 3px;
      display: flex;
      align-items: flex-end;
      overflow: hidden;
    }
    .vbar-track-sm { max-width: 13px; border-radius: 3px; }
    .vbar-stack { width: 100%; display: flex; flex-direction: column-reverse; transition: height 0.25s ease; }
    .vbar-seg { width: 100%; }
    .vbar-lbl { margin-top: 4px; font-size: 10px; color: var(--fg-2); text-align: center; line-height: 1.2; min-height: 14px; }

    .form-grid { display: grid; gap: 7px; }
    .code-box {
      width: 100%;
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
      font-size: 11px;
      background: var(--bg-1);
      color: var(--fg-1);
      border: 1px solid var(--bd-1);
      border-radius: 6px;
      padding: 8px;
    }
    .empty-tip { color: var(--fg-3); font-size: 12px; text-align: center; padding: 14px 0; }

    /* Modal, Alerts & Toast */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 900;
      background: rgba(0, 0, 0, 0.58);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .modal-card {
      width: 100%;
      max-width: 400px;
      background: var(--bg-1);
      border: 1px solid var(--bd-strong);
      border-radius: 14px;
      padding: 18px;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
    }
    .modal-title { font-size: 15px; font-weight: 700; margin-bottom: 6px; }
    .modal-hint { font-size: 12px; color: var(--fg-2); margin-bottom: 12px; }
    .modal-inp { width: 100%; margin-bottom: 14px; font-family: ui-monospace, Consolas, monospace; }
    .modal-actions { display: flex; justify-content: flex-end; gap: 8px; }

    .alert { padding: 9px 13px; border-radius: 10px; margin-bottom: 12px; font-size: 12px; }
    .alert-err { background: rgba(239, 68, 68, 0.13); border: 1px solid rgba(239, 68, 68, 0.35); color: #fca5a5; }
    .alert-warn { background: rgba(245, 158, 11, 0.13); border: 1px solid rgba(245, 158, 11, 0.35); color: #fcd34d; }
    .alert-ok { background: rgba(16, 185, 129, 0.11); border: 1px solid rgba(16, 185, 129, 0.3); }

    .toast {
      position: fixed;
      bottom: 16px;
      right: 16px;
      z-index: 999;
      padding: 9px 14px;
      border-radius: 9px;
      font-size: 12px;
      font-weight: 600;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
      background: var(--bg-2);
      border: 1px solid var(--bd-strong);
    }
    .toast-success { border-color: var(--green); color: var(--green); }
    .toast-error { border-color: var(--red); color: #f87171; }

    .loading-box {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 10px;
      padding: 48px 16px;
      color: var(--fg-2);
    }
    .spinner {
      width: 22px;
      height: 22px;
      border: 2.5px solid var(--bd-1);
      border-top-color: var(--accent);
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <div id="app"></div>
  <script>${uiJs}</script>
</body>
</html>`;

  const uiOutPath = path.join(PLUGIN_DIR, 'ui', 'app.html');
  fs.mkdirSync(path.dirname(uiOutPath), { recursive: true });
  fs.writeFileSync(uiOutPath, html, 'utf8');
  console.log('Built UI app.html:', uiOutPath, 'bytes:', Buffer.byteLength(html));

  const srvOutPath = path.join(PLUGIN_DIR, 'scripts', 'server.cjs');
  await esbuild.build({
    entryPoints: [path.join(SRC_DIR, 'server.js')],
    bundle: true,
    minify: true,
    legalComments: 'eof',
    banner: {
      js: '/*! agy-family-hub (MIT License) | Bundled third-party dependencies (MIT & Apache-2.0): see THIRD_PARTY_NOTICES.md */'
    },
    format: 'cjs',
    platform: 'node',
    target: ['node20'],
    external: ['../lib/core.cjs'],
    outfile: srvOutPath
  });
  console.log('Built MCP Server:', srvOutPath, 'bytes:', fs.statSync(srvOutPath).size);
  // v5.1.0 安全规范：编译构建 (npm run build) 与官方发版私钥签名 (npm run sign-release) 彻底解耦，构建过程绝不自动读取或触发发版私钥签名。
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
