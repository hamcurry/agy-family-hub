#!/usr/bin/env node
'use strict';

/**
 * Lifecycle Hook v5.0.0 (`SessionStart`, `PreInvocation`, `PostInvocation`, `PreToolUse`, `Stop` + `--bg-sync`)
 * - 专为桌面端与纯 `agy` CLI 双端优化：
 *   在纯 `agy` CLI 终端中（无侧边栏常驻进程），`SessionStart` / 满5分钟的 `PreInvocation` / `Stop` 会自动派生零阻塞后台同步子进程，
 *   不阻塞终端，同时确保版本状态、历史补传与官方签名 OTA 更新在纯 CLI 机器上自动运行。
 * - `/family` 0-Token 即时指令拦截 (`PreInvocation` invocationNum === 0)，内置 12s 安全超时兜底，确保配对码绝不掉入大模型上下文。
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const {
  CLIENT_VERSION,
  readInstalledPluginVersion,
  resolveDataDir,
  loadConfig,
  loadLocalStore,
  ingestSingleTranscript,
  syncAll,
  pairWithCarpoolToken,
  isCarpoolPairingToken,
  getFastDashboardState,
  evaluateQuotaGuard,
  evaluateHeavyTaskPreflight,
  formatMarkdownSummary,
  formatAuditTransparencyMarkdown
} = require('../lib/core.cjs');

function maybeSpawnDetachedBgSync(dataDir, forceNow = false) {
  try {
    const cfg = loadConfig(dataDir, '', { fast: true });
    if (!cfg.endpointUrl && !cfg.sharedDir) return;

    const lockFile = path.join(cfg.dataDir, 'bg-sync.lock');
    const nowMs = Date.now();
    try {
      if (fs.existsSync(lockFile)) {
        const lockMtime = fs.statSync(lockFile).mtimeMs;
        if (nowMs - lockMtime < 40 * 1000) return; // 已有后台同步在途，防并发重入
      }
    } catch (_) {}

    if (!forceNow) {
      const { store } = loadLocalStore(cfg.dataDir);
      const liveVer = readInstalledPluginVersion();
      const intervalMs = Math.max(1, Number(cfg.policy.collectionIntervalMinutes || 5)) * 60 * 1000;
      const versionPending = store.lastReportedVersion !== liveVer;
      const dueByTimer = nowMs - Number(store.lastCloudSyncMs || 0) >= intervalMs;
      if (!versionPending && !dueByTimer) return;
    }

    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.writeFileSync(lockFile, String(nowMs), 'utf8');

    const child = spawn(process.execPath, [__filename, '--bg-sync', cfg.dataDir], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: Object.assign({}, process.env, { PLUGIN_DATA: cfg.dataDir })
    });
    child.unref();
  } catch (_) {}
}

async function runDetachedBgSyncWorker(explicitDataDir) {
  const dir = resolveDataDir(explicitDataDir);
  const lockFile = path.join(dir, 'bg-sync.lock');
  try {
    const cfg = loadConfig(dir, '', { fast: true });
    if (cfg.endpointUrl || cfg.sharedDir) {
      const paused = Boolean(cfg.policy && cfg.policy.collectionPaused);
      await syncAll(dir, {
        action: paused ? 'heartbeat' : 'sync',
        scanLocal: !paused,
        pollAgyCli: !paused,
        silentError: true,
        timeoutMs: 22000
      });
    }
  } catch (_) {
  } finally {
    try {
      if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
    } catch (_) {}
  }
}

async function readStdinJson() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (_) {
        resolve({});
      }
    });
    process.stdin.on('error', () => resolve({}));
  });
}

function extractCleanUserCommand(rawInput) {
  let s = String(rawInput || '').trim();
  const m = s.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (m) s = m[1].trim();
  return s;
}

function withHookTimeout(promise, ms, label) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}网络超时（>${Math.round(ms / 1000)}s），已转为后台异步同步`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function writeZeroTokenMarkdownAndTerminate(markdown) {
  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: markdown
            }
          }
        }
      ],
      terminationBehavior: 'terminate'
    })
  );
}

async function main() {
  if (process.argv[2] === '--bg-sync') {
    await runDetachedBgSyncWorker(process.argv[3] || '');
    return;
  }

  const payload = await readStdinJson();
  const eventName = String(payload.hookEventName || '');
  const dataDir = resolveDataDir();

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'hook-alive.json'),
      JSON.stringify({ tsMs: Date.now(), event: eventName, ver: CLIENT_VERSION }),
      'utf8'
    );
  } catch (_) {}

  try {
    if (eventName === 'PreToolUse') {
      maybeSpawnDetachedBgSync(dataDir, false);
      const state = getFastDashboardState(dataDir, {
        omitAppsScript: true,
        transcriptPath: payload.transcriptPath || '',
        hookPayload: payload
      });
      const pf = evaluateHeavyTaskPreflight(
        dataDir,
        state,
        payload.conversationId || '',
        payload.modelName || ''
      );
      process.stdout.write(JSON.stringify(pf));
      return;
    }

    if (eventName === 'SessionStart') {
      maybeSpawnDetachedBgSync(dataDir, false);

      const cfg = loadConfig(dataDir, '', { fast: true });
      const liveVer = readInstalledPluginVersion() || CLIENT_VERSION;
      if (!cfg.emailConfirmed) {
        const userNotice = `> 📌 **AGY 家庭用量面板 (v${liveVer})**：首次使用请打开左侧栏「AGY 家庭用量面板」选择 **「加入家庭组 / 创建家庭组」**，或在终端输入 \`/family pair AGYCAR-...\` 零 Token 完成配对（日常随时输入 \`/family\` 查余量）。`;
        // v5.0.0 防提示注入：绝不注入诱导大模型调用配置工具的 systemMessage，仅向用户展示本地 Markdown 提示
        process.stdout.write(
          JSON.stringify({
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: '',
                  metadata: { user_markdown: userNotice }
                }
              }
            ]
          })
        );
        return;
      }
      process.stdout.write('{}');
      return;
    }

    if (eventName === 'PreInvocation') {
      const transcriptPath = payload.transcriptPath || '';
      const conversationId = payload.conversationId || '';
      ingestSingleTranscript(dataDir, transcriptPath, conversationId, payload);

      // 若距上次同步已满 5 分钟（或版本号尚未上报），派生非阻塞后台同步（耗时 < 2ms）
      maybeSpawnDetachedBgSync(dataDir, false);

      const cleanInput = extractCleanUserCommand(payload.lastUserInput || '');
      const invocationNum = Number(payload.invocationNum || 0);

      // 1. 0-Token `/family` 快捷指令拦截（即使处于熔断锁定期也允许随时查询倒计时与隐私自查！）
      const cmdMatch = invocationNum === 0 ? cleanInput.match(/^\/family(?:\s+(.*))?$/i) : null;
      if (cmdMatch) {
        const rawSub = String(cmdMatch[1] || '').trim();
        const subArg = rawSub.toLowerCase();

        if (subArg.startsWith('pair ') || isCarpoolPairingToken(rawSub)) {
          const rawTok = subArg.startsWith('pair ') ? rawSub.slice(5).trim() : rawSub;
          try {
            const pairRes = await withHookTimeout(pairWithCarpoolToken(dataDir, rawTok), 12000, '配对请求');
            const hdr = pairRes.syncError
              ? `> ⚠️ **配对信息已保存，首次连接云端提示**：${pairRes.syncError}\n\n`
              : `> 🎉 **零 Token 加入家庭组成功！** 已绑定家庭组成员席位：\`${pairRes.cfg.memberEmail || pairRes.decoded.enrollCode || '成员席位'}\`\n\n`;
            writeZeroTokenMarkdownAndTerminate(
              hdr + formatMarkdownSummary(pairRes.state, { zeroTokenTag: true, show7d: false })
            );
          } catch (pErr) {
            maybeSpawnDetachedBgSync(dataDir, true);
            writeZeroTokenMarkdownAndTerminate(
              `> ❌ **加入家庭组配对未完成**：${pErr && pErr.message ? pErr.message : String(pErr)}（配对码已拦截在本地，未发送给 AI 模型）`
            );
          }
          return;
        }

        if (subArg === 'help' || subArg === '?') {
          const helpMd = [
            `### ⚡ 家庭组快捷指令 (\`/family\` · 0 Token 消耗)`,
            `- \`/family\`：毫秒级查看 Gemini 与 Claude/第三方 四大共享池成员排行、占比与重置倒计时`,
            `- \`/family 7d\`：查看双池实时排行 + 近 7 天全组每日消耗趋势表`,
            `- \`/family sync\`：立即强制与 Google Drive 云端双向同步一次并显示最新看板`,
            `- \`/family pair AGYCAR-...\`：纯 CLI / 终端环境零 Token 粘贴一次性配对码加入家庭组`,
            `- \`/family audit\`：隐私透明自查（展示本机最近一次发送至云端的真实脱敏 JSON 报文结构）`
          ].join('\n');
          writeZeroTokenMarkdownAndTerminate(helpMd);
          return;
        }

        if (subArg === 'sync' || subArg === 'refresh') {
          try {
            await withHookTimeout(syncAll(dataDir, { timeoutMs: 11000, silentError: false }), 12000, '云端同步');
          } catch (_) {
            maybeSpawnDetachedBgSync(dataDir, true);
          }
          const freshState = getFastDashboardState(dataDir, { omitAppsScript: true });
          writeZeroTokenMarkdownAndTerminate(
            formatMarkdownSummary(freshState, { zeroTokenTag: true, show7d: false })
          );
          return;
        }

        const fastState = getFastDashboardState(dataDir, { omitAppsScript: true });
        if (subArg === 'audit' || subArg === 'privacy') {
          writeZeroTokenMarkdownAndTerminate(formatAuditTransparencyMarkdown(fastState));
          return;
        }

        const show7d = subArg === '7d' || subArg === 'trend' || subArg === 'week';
        writeZeroTokenMarkdownAndTerminate(
          formatMarkdownSummary(fastState, { zeroTokenTag: true, show7d })
        );
        return;
      }

      // 2. 纯本地热缓存毫秒级判定三级配额守卫（按当前调用所在表面 Desktop / IDE / CLI / Orca / T3 独立验号，含改代码不留残局收尾保护）
      const state = getFastDashboardState(dataDir, {
        omitAppsScript: true,
        transcriptPath,
        hookPayload: payload
      });
      const verdict = evaluateQuotaGuard(state, cleanInput, payload.modelName || '', { invocationNum });

      if (verdict.blocked) {
        process.stdout.write(
          JSON.stringify({
            injectSteps: [
              {
                errorMessage: {
                  userMessage: verdict.userMessage
                }
              }
            ],
            terminationBehavior: 'terminate'
          })
        );
        return;
      }

      process.stdout.write('{}');
      return;
    }

    // PostInvocation & Stop
    const transcriptPath = payload.transcriptPath || '';
    const conversationId = payload.conversationId || '';
    ingestSingleTranscript(dataDir, transcriptPath, conversationId, payload);

    if (eventName === 'PostInvocation') {
      maybeSpawnDetachedBgSync(dataDir, false);
    }
    if (eventName === 'Stop') {
      // Stop 钩子同样采用非阻塞后台派生，避免 8 秒钩子超时截断 OTA 下载包！
      maybeSpawnDetachedBgSync(dataDir, true);
    }
  } catch (_) {}

  if (eventName === 'Stop' || eventName === 'PreToolUse') {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  } else {
    process.stdout.write('{}');
  }
}

main();
