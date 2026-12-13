const fs = require('fs');
const path = require('path');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE
} = require('@modelcontextprotocol/ext-apps/server');

const CORE_MODULE_PATH = path.resolve(__dirname, '..', 'lib', 'core.cjs');
let activeCoreModule = require(CORE_MODULE_PATH);
let activeCoreMtime = 0;
try {
  activeCoreMtime = fs.statSync(CORE_MODULE_PATH).mtimeMs;
} catch (_) {}

function getCore() {
  try {
    const mtime = fs.statSync(CORE_MODULE_PATH).mtimeMs;
    if (mtime > 0 && mtime !== activeCoreMtime) {
      const resolved = require.resolve(CORE_MODULE_PATH);
      delete require.cache[resolved];
      activeCoreModule = require(CORE_MODULE_PATH);
      activeCoreMtime = mtime;
    }
  } catch (_) {}
  return activeCoreModule;
}

const core = new Proxy(
  {},
  {
    get(_target, prop) {
      const mod = getCore();
      const val = mod[prop];
      return typeof val === 'function' ? val.bind(mod) : val;
    }
  }
);

function parseCliFlag(prefix) {
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg.startsWith(prefix + '=')) return arg.slice(prefix.length + 1);
    if (arg === prefix && process.argv[i + 1]) return process.argv[i + 1];
  }
  return '';
}

const DATA_DIR = core.resolveDataDir(parseCliFlag('--data-dir'));
const CLI_EMAIL = parseCliFlag('--email') || process.env.MEMBER_EMAIL || '';

if (CLI_EMAIL) {
  core.loadConfig(DATA_DIR, CLI_EMAIL);
}

// ======================== SWR 后台非阻塞同步单飞队列 + 定时常驻巡检 ========================
let bgSyncPromise = null;
let lastBgTickMs = 0;
let cachedHtmlText = null;
let cachedHtmlMtime = 0;

function triggerBackgroundSync(forceNow = false) {
  if (bgSyncPromise) return bgSyncPromise;
  const cfg = core.loadConfig(DATA_DIR, '', { fast: true });
  if (!cfg.endpointUrl && !cfg.sharedDir) {
    // 纯本机模式仅做一次轻量增量扫描 + 若配置了 GitHub 自动更新源则每 30 分钟后台静默检测
    bgSyncPromise = Promise.resolve()
      .then(async () => {
        const { store, storePath } = core.loadLocalStore(DATA_DIR);
        if (!cfg.policy.collectionPaused) {
          core.ingestSingleTranscript(DATA_DIR, '', '');
        }
        try {
          const br = await core.checkAndFireScheduledBriefing(cfg, store);
          if (br && br.fired) {
            fs.writeFileSync(storePath, JSON.stringify(store), 'utf8');
          }
        } catch (_) {}
        if (
          !cfg.isFromFamilyBundle &&
          cfg.adminKey &&
          cfg.upstream &&
          cfg.upstream.configured &&
          Date.now() - Number(store.lastUpstreamCheckMs || 0) >= 30 * 60 * 1000
        ) {
          try {
            await core.checkUpstreamGithubUpdate(DATA_DIR, { timeoutMs: 6000 });
          } catch (_) {}
        }
        return { cfg, store, syncError: '' };
      })
      .finally(() => {
        bgSyncPromise = null;
      });
    return bgSyncPromise;
  }

  const baseCollectMs = Math.max(1, Number(cfg.policy.collectionIntervalMinutes || 5)) * 60 * 1000;
  const briefMs = cfg.policy.autoBriefingEnabled
    ? Math.max(5, Number(cfg.policy.autoBriefingIntervalMinutes || 180)) * 60 * 1000
    : baseCollectMs;
  const intervalMs = Math.min(baseCollectMs, briefMs);
  if (!forceNow && Date.now() - lastBgTickMs < intervalMs) {
    return Promise.resolve(null);
  }

  lastBgTickMs = Date.now();
  const paused = Boolean(cfg.policy.collectionPaused);
  bgSyncPromise = core
    .syncAll(DATA_DIR, {
      action: paused ? 'heartbeat' : 'sync',
      scanLocal: !paused,
      pollAgyCli: !paused,
      silentError: true,
      timeoutMs: 22000
    })
    .catch(() => null)
    .finally(() => {
      bgSyncPromise = null;
    });

  return bgSyncPromise;
}

// 启动后 3 秒执行首次后台异步预热，之后每 60 秒按采集间隔巡检
setTimeout(() => triggerBackgroundSync(true), 3000).unref();
setInterval(() => triggerBackgroundSync(false), 60 * 1000).unref();

const APP_URI = 'ui://family-usage/app.html';

const server = new McpServer({
  name: 'family-usage',
  version: core.CLIENT_VERSION
});

registerAppResource(
  server,
  'AGY 家庭用量面板',
  APP_URI,
  {
    title: `AGY 家庭用量面板 (v${core.CLIENT_VERSION})`,
    description:
      '毫秒级查看 Gemini 与 Claude/第三方 双独立共享额度池（5h 与每周），支持 7天趋势与24h分布图、金额/Token双口径切换、6人花名册配额管理、三级超额提醒与透明对账审计。',
    mimeType: RESOURCE_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } }
  },
  async () => {
    const htmlPath = path.join(core.PLUGIN_ROOT, 'ui', 'app.html');
    let mtime = 0;
    try {
      mtime = fs.statSync(htmlPath).mtimeMs;
    } catch (_) {}
    if (!cachedHtmlText || mtime !== cachedHtmlMtime) {
      cachedHtmlText = fs.readFileSync(htmlPath, 'utf8');
      cachedHtmlMtime = mtime;
    }
    return {
      contents: [{ uri: APP_URI, mimeType: RESOURCE_MIME_TYPE, text: cachedHtmlText }]
    };
  }
);

/**
 * 即点即查 (< 25ms)：直接从本地热缓存秒回完整状态，同时在后台异步触发无感云端同步！
 */
registerAppTool(
  server,
  'open_family_usage',
  {
    title: '打开 AGY 家庭用量面板',
    description:
      '毫秒级打开「AGY 家庭用量面板」v5.2 可视化界面（SWR 内存热缓存秒回 + 后台同步），展示 Gemini 与 Claude/第三方 四大官方配额桶、7天趋势与24h分布图、6人家庭组花名册及透明对账中心。',
    inputSchema: {
      fiveHourOffset: z.number().int().max(0).optional(),
      weeklyOffset: z.number().int().max(0).optional(),
      displayMetric: z.enum(['usd', 'tokens']).optional()
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['model', 'app']
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'AGY 家庭用量面板' },
          { type: 'global', title: 'AGY 家庭用量面板' }
        ]
      }
    }
  },
  async (args = {}) => {
    const state = core.getFastDashboardState(DATA_DIR, args);
    // v5.0.0 零凭据泄露：返回给宿主大模型的 structuredContent 强制执行全字段脱敏，前端 iframe 通过 app-only 通道静默补齐 UI 字段
    const safeModelState = core.redactStateForModelToolResult(state);
    setImmediate(() => {
      if (Date.now() - (state.sync.lastCloudSyncMs || 0) > 15000) {
        triggerBackgroundSync(true);
      }
    });
    return {
      content: [{ type: 'text', text: core.formatMarkdownSummary(safeModelState) }],
      structuredContent: { state: safeModelState, fromHotCache: true, needsAppHydrate: true }
    };
  }
);

server.registerTool(
  'get_family_usage_report',
  {
    title: '查询家庭组 Gemini 与 Claude 双池用量及 7 天趋势只读报表',
    description:
      '只读同步并查询家庭组 Gemini 与 Claude/第三方 双池（5h与每周）各成员的 API 等效金额 ($)、Token、占比及 7 天趋势报表（不含任何密钥或管理写权限）。',
    inputSchema: {
      fiveHourOffset: z.number().int().max(0).optional(),
      weeklyOffset: z.number().int().max(0).optional(),
      show7d: z.boolean().optional()
    }
  },
  async (args = {}) => {
    const { cfg, store } = await core.syncAll(DATA_DIR, { scanLocal: true });
    const state = core.buildFullDashboardState(cfg, store, args);
    const safeModelState = core.redactStateForModelToolResult(state);
    return {
      content: [{ type: 'text', text: core.formatMarkdownSummary(safeModelState, { show7d: Boolean(args.show7d) }) }]
    };
  }
);

// ======================== App-Only Tools (visibility: ['app'] — 严格对大模型隐藏，彻底免疫提示注入！) ========================

registerAppTool(
  server,
  'app_silent_revalidate',
  {
    title: 'SWR 后台静默重验证',
    inputSchema: {
      fiveHourOffset: z.number().optional(),
      weeklyOffset: z.number().optional(),
      displayMetric: z.enum(['usd', 'tokens']).optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args = {}) => {
    await triggerBackgroundSync(true);
    const state = core.getFastDashboardState(DATA_DIR, args);
    return {
      content: [{ type: 'text', text: 'revalidated' }],
      structuredContent: { state, silent: true }
    };
  }
);

registerAppTool(
  server,
  'app_fast_query',
  {
    title: '毫秒级切换历史周期或口径视图',
    inputSchema: {
      fiveHourOffset: z.number().optional(),
      weeklyOffset: z.number().optional(),
      displayMetric: z.enum(['usd', 'tokens']).optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args = {}) => {
    const state = core.getFastDashboardState(DATA_DIR, args);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { state }
    };
  }
);

registerAppTool(
  server,
  'app_refresh_state',
  {
    title: '立即强制全量刷新面板状态',
    inputSchema: {
      fiveHourOffset: z.number().optional(),
      weeklyOffset: z.number().optional(),
      displayMetric: z.enum(['usd', 'tokens']).optional(),
      forceFullScan: z.boolean().optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args = {}) => {
    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, {
      scanLocal: true,
      forceFullScan: Boolean(args.forceFullScan),
      forceAgyPoll: true
    });
    const state = core.buildFullDashboardState(cfg, store, args);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        state,
        isError: Boolean(syncError),
        message: syncError ? `云同步提示: ${syncError}` : '✅ 已同步最新云端与官方配额数据'
      }
    };
  }
);

registerAppTool(
  server,
  'app_bind_identity',
  {
    title: '凭绑定码或邮箱绑定成员身份',
    inputSchema: {
      codeOrEmail: z.string()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args) => {
    const val = String(args.codeOrEmail || '').trim();
    if (core.isCarpoolPairingToken(val)) {
      try {
        const pairRes = await core.pairWithCarpoolToken(DATA_DIR, val);
        return {
          content: [{ type: 'text', text: 'paired' }],
          structuredContent: {
            state: pairRes.state,
            isError: Boolean(pairRes.syncError),
            message: pairRes.syncError
              ? `配对配置已写入，云同步提示: ${pairRes.syncError}`
              : `🎉 加入家庭组成功！已绑定账号: ${pairRes.cfg.memberEmail}`
          }
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: 'invalid' }],
          structuredContent: {
            state: core.getFastDashboardState(DATA_DIR, {}),
            isError: true,
            message: err && err.message ? err.message : String(err)
          }
        };
      }
    }
    if (core.isEnrollCode(val)) {
      const code = val.toUpperCase();
      core.saveLocalConfig(DATA_DIR, { enrollCode: code });
      const { cfg, store, syncError } = await core.syncAll(DATA_DIR, {
        action: 'enroll_by_code',
        enrollCode: code,
        scanLocal: true
      });
      const state = core.buildFullDashboardState(cfg, store, {});
      return {
        content: [{ type: 'text', text: 'enrolled' }],
        structuredContent: {
          state,
          isError: Boolean(syncError),
          message: syncError ? `绑定失败: ${syncError}` : `✅ 已通过绑定码绑定账号: ${cfg.memberEmail}`
        }
      };
    }

    if (!core.isValidEmail(val)) {
      return {
        content: [{ type: 'text', text: 'invalid' }],
        structuredContent: {
          state: core.getFastDashboardState(DATA_DIR, {}),
          isError: true,
          message: '请输入形如 AGYCAR-... 的一次性配对码、AGY-XXXX-XXXX 席位码，或有效的 Google 邮箱地址'
        }
      };
    }

    core.saveLocalConfig(DATA_DIR, { memberEmail: val.toLowerCase() });
    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, { scanLocal: true });
    const state = core.buildFullDashboardState(cfg, store, {});
    return {
      content: [{ type: 'text', text: 'bound' }],
      structuredContent: {
        state,
        isError: Boolean(syncError),
        message: syncError ? `云端验证提示: ${syncError}` : `✅ 已绑定成员邮箱: ${cfg.memberEmail}`
      }
    };
  }
);

registerAppTool(
  server,
  'app_roster_upsert',
  {
    title: '新增或更新花名册成员、个人专属限额及绑定码',
    inputSchema: {
      targetEmail: z.string(),
      targetDisplayName: z.string().optional(),
      targetActive: z.boolean().optional(),
      customQuotaPct: z.number().min(0).max(100).nullable().optional(),
      regenerateCode: z.boolean().optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args) => {
    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, {
      action: 'roster_upsert',
      scanLocal: false,
      pollAgyCli: false,
      targetEmail: args.targetEmail,
      targetDisplayName: args.targetDisplayName,
      targetActive: args.targetActive,
      customQuotaPct: args.customQuotaPct,
      regenerateCode: Boolean(args.regenerateCode)
    });
    const state = core.buildFullDashboardState(cfg, store, {});
    return {
      content: [{ type: 'text', text: 'roster updated' }],
      structuredContent: {
        state,
        isError: Boolean(syncError),
        message: syncError
          ? `花名册操作失败: ${syncError}`
          : args.regenerateCode
          ? '🔄 已重置该成员的专属绑定码'
          : args.customQuotaPct !== undefined
          ? `✅ 已更新 ${args.targetEmail} 专属限额为 ${args.customQuotaPct === null ? '全局默认' : args.customQuotaPct + '%'}`
          : '✅ 花名册成员已更新！'
      }
    };
  }
);

registerAppTool(
  server,
  'app_set_member_lock',
  {
    title: '管理员一键手动锁定或解锁成员',
    inputSchema: {
      targetEmail: z.string(),
      locked: z.boolean()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args) => {
    const preCfg = core.loadConfig(DATA_DIR);
    if (!preCfg.adminKey) {
      return {
        content: [{ type: 'text', text: 'forbidden' }],
        structuredContent: {
          state: core.getFastDashboardState(DATA_DIR, {}),
          isError: true,
          message: '🔒 仅管理员可手动锁定或解锁成员'
        }
      };
    }
    const em = String(args.targetEmail || '').trim().toLowerCase();
    const curList = (preCfg.policy.manualLockedEmails || []).filter((x) => x !== em);
    if (args.locked) curList.push(em);
    core.saveLocalConfig(DATA_DIR, { policy: { manualLockedEmails: curList } });

    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, {
      action: 'set_member_lock',
      scanLocal: false,
      pollAgyCli: false,
      targetEmail: em,
      locked: Boolean(args.locked)
    });
    const state = core.buildFullDashboardState(cfg, store, {});
    return {
      content: [{ type: 'text', text: 'lock updated' }],
      structuredContent: {
        state,
        isError: Boolean(syncError),
        message: syncError
          ? `锁定状态同步提示: ${syncError}`
          : args.locked
          ? `🔒 已手动锁定成员 ${em}（对方设备在下次心跳同步后即刻拦截所有调用）`
          : `🔓 已解除成员 ${em} 的手动锁定`
      }
    };
  }
);

registerAppTool(
  server,
  'app_roster_remove',
  {
    title: '移除花名册成员',
    inputSchema: {
      targetEmail: z.string(),
      alsoDeleteEvents: z.boolean().optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args) => {
    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, {
      action: 'roster_remove',
      scanLocal: false,
      pollAgyCli: false,
      targetEmail: args.targetEmail,
      alsoDeleteEvents: Boolean(args.alsoDeleteEvents)
    });
    const state = core.buildFullDashboardState(cfg, store, {});
    return {
      content: [{ type: 'text', text: 'removed' }],
      structuredContent: {
        state,
        isError: Boolean(syncError),
        message: syncError ? `移除失败: ${syncError}` : `🗑️ 已移除成员 ${args.targetEmail}`
      }
    };
  }
);

registerAppTool(
  server,
  'app_set_device_revoked',
  {
    title: '吊销或恢复成员设备',
    inputSchema: {
      targetMemberId: z.string(),
      targetDeviceSlug: z.string(),
      revoked: z.boolean()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args) => {
    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, {
      action: 'set_device_revoked',
      scanLocal: false,
      pollAgyCli: false,
      targetMemberId: args.targetMemberId,
      targetDeviceSlug: args.targetDeviceSlug,
      revoked: Boolean(args.revoked)
    });
    const state = core.buildFullDashboardState(cfg, store, {});
    return {
      content: [{ type: 'text', text: 'device updated' }],
      structuredContent: {
        state,
        isError: Boolean(syncError),
        message: syncError
          ? `设备操作失败: ${syncError}`
          : args.revoked
          ? '🚫 已吊销该设备的访问与对话权限'
          : '✅ 已恢复该设备权限'
      }
    };
  }
);

registerAppTool(
  server,
  'app_purge_device',
  {
    title: '彻底移除装错的设备条目并剔除其上传数据',
    inputSchema: {
      targetMemberId: z.string(),
      targetDeviceSlug: z.string(),
      alsoClearUntagged: z.boolean().optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args) => {
    const preCfg = core.loadConfig(DATA_DIR);
    if (!preCfg.adminKey) {
      return {
        content: [{ type: 'text', text: 'forbidden' }],
        structuredContent: {
          state: core.getFastDashboardState(DATA_DIR, {}),
          isError: true,
          message: '🔒 仅管理员可移除设备及清理数据'
        }
      };
    }

    const { cfg, store, syncError, syncResult } = await core.syncAll(DATA_DIR, {
      action: 'purge_device',
      scanLocal: false,
      pollAgyCli: false,
      targetMemberId: args.targetMemberId,
      targetDeviceSlug: args.targetDeviceSlug,
      alsoClearUntagged: Boolean(args.alsoClearUntagged)
    });
    const state = core.buildFullDashboardState(cfg, store, {});

    const stillExistsOnCloud = Boolean(
      syncResult &&
        syncResult.members &&
        syncResult.members[String(args.targetMemberId || '').toLowerCase()] &&
        syncResult.members[String(args.targetMemberId || '').toLowerCase()].devices &&
        syncResult.members[String(args.targetMemberId || '').toLowerCase()].devices[args.targetDeviceSlug]
    );

    if (
      !syncError &&
      state.sync.syncMode === 'cloud_webhook' &&
      (state.adminInfo.cloudServerVersion < 4.1 ||
        (syncResult && syncResult.purgedEventsCount === null) ||
        stillExistsOnCloud)
    ) {
      return {
        content: [{ type: 'text', text: 'upgrade cloud' }],
        structuredContent: {
          state,
          isError: true,
          message:
            '⚠️ 移除未生效：Google 云端脚本版本过旧！请点顶部「⚙️ 部署 → 复制云端脚本 (v5.2)」，到 script.google.com 覆盖保存后，点右上角「部署 → 管理部署 → ✏️编辑 → 版本选“新版本” → 部署」后再试！'
        }
      };
    }

    const cnt = syncResult && syncResult.purgedEventsCount !== null ? `（共剔除 ${syncResult.purgedEventsCount} 条记录）` : '';
    return {
      content: [{ type: 'text', text: 'device purged' }],
      structuredContent: {
        state,
        isError: Boolean(syncError),
        message: syncError
          ? `移除设备失败: ${syncError}`
          : `🗑️ 已彻底移除设备 ${args.targetDeviceSlug} 并永久拉黑其重传权限${cnt}`
      }
    };
  }
);

registerAppTool(
  server,
  'app_reset_member_events',
  {
    title: '清空成员混杂旧数据或重设起算时间点',
    inputSchema: {
      targetMemberId: z.string(),
      resetMode: z.enum(['resync_online', 'cutoff_now']).optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args) => {
    const preCfg = core.loadConfig(DATA_DIR);
    if (!preCfg.adminKey) {
      return {
        content: [{ type: 'text', text: 'forbidden' }],
        structuredContent: {
          state: core.getFastDashboardState(DATA_DIR, {}),
          isError: true,
          message: '🔒 仅管理员可重置成员历史记录'
        }
      };
    }

    const mode = args.resetMode || 'resync_online';
    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, {
      action: 'reset_member_events',
      scanLocal: false,
      pollAgyCli: false,
      targetMemberId: args.targetMemberId,
      resetMode: mode
    });
    const state = core.buildFullDashboardState(cfg, store, {});
    if (!syncError && state.sync.syncMode === 'cloud_webhook' && state.adminInfo.cloudServerVersion < 4.1) {
      return {
        content: [{ type: 'text', text: 'upgrade cloud' }],
        structuredContent: {
          state,
          isError: true,
          message:
            '⚠️ 重置未生效：Google 云端脚本版本过旧！请点顶部「⚙️ 部署」复制最新 v5.2 云端代码到 script.google.com，点「部署 → 管理部署 → ✏️编辑 → 版本选“新版本” → 部署」后再试！'
        }
      };
    }
    return {
      content: [{ type: 'text', text: 'member reset' }],
      structuredContent: {
        state,
        isError: Boolean(syncError),
        message: syncError
          ? `重置失败: ${syncError}`
          : mode === 'cutoff_now'
          ? `⏭️ 已清空 ${args.targetMemberId} 旧历史，并设为仅统计此刻起产生的新增消耗！`
          : `🧹 已清空 ${args.targetMemberId} 混杂旧账，其当前在线的 v4.1+ 正确设备将在下次心跳自动干净重传！`
      }
    };
  }
);

registerAppTool(
  server,
  'app_update_settings',
  {
    title: '更新云同步网址设置',
    inputSchema: {
      endpointUrl: z.string().optional(),
      familyKey: z.string().optional(),
      quotaCliPath: z.string().optional(),
      syncMode: z.string().optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args) => {
    const patch = {};
    if (args.endpointUrl !== undefined) {
      const cleanEp = args.endpointUrl.trim();
      if (cleanEp) {
        try {
          patch.endpointUrl = core.validateSafeCloudEndpointUrl(cleanEp);
        } catch (err) {
          return {
            content: [{ type: 'text', text: 'invalid endpoint' }],
            structuredContent: {
              state: core.getFastDashboardState(DATA_DIR, {}),
              isError: true,
              message: err && err.message ? err.message : String(err)
            }
          };
        }
      } else {
        patch.endpointUrl = '';
      }
    }
    if (args.familyKey !== undefined && args.familyKey.trim()) patch.familyKey = args.familyKey.trim();
    if (args.quotaCliPath !== undefined) patch.quotaCliPath = args.quotaCliPath.trim();
    if (args.syncMode !== undefined) patch.syncMode = args.syncMode;

    core.saveLocalConfig(DATA_DIR, patch);
    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, { scanLocal: true });
    const state = core.buildFullDashboardState(cfg, store, {});
    return {
      content: [{ type: 'text', text: 'saved' }],
      structuredContent: {
        state,
        isError: Boolean(syncError),
        message: syncError ? `云端同步失败: ${syncError}` : '✅ 云同步设置已保存并连通！'
      }
    };
  }
);

registerAppTool(
  server,
  'app_update_policy',
  {
    title: '更新三级配额守卫、通知与采集控制策略',
    inputSchema: {
      guardMode: z.enum(['notify_only', 'manual_lock', 'auto_lock']).optional(),
      displayMetric: z.enum(['usd', 'tokens']).optional(),
      enableQuotaGuard: z.boolean().optional(),
      maxGemini5hPoolPct: z.number().optional(),
      maxGeminiWeeklyPoolPct: z.number().optional(),
      max3p5hPoolPct: z.number().optional(),
      max3pWeeklyPoolPct: z.number().optional(),
      reservePoolRemainingPct: z.number().optional(),
      exemptEmails: z.array(z.string()).optional(),
      manualLockedEmails: z.array(z.string()).optional(),
      strictRosterOnly: z.boolean().optional(),
      minClientVersion: z.string().optional(),
      requireEmailBinding: z.boolean().optional(),
      unboundBufferUsd: z.number().optional(),
      ghostAlertThresholdPct: z.number().optional(),
      ghostAlertMinUsd: z.number().optional(),
      autoCalibrateBaseline: z.boolean().optional(),
      lockAllBaselines: z.boolean().optional(),
      lockedBaselines: z.record(z.string(), z.boolean()).optional(),
      gemini5hPool100Usd: z.number().optional(),
      geminiWeeklyPool100Usd: z.number().optional(),
      p35hPool100Usd: z.number().optional(),
      p3WeeklyPool100Usd: z.number().optional(),
      collectionIntervalMinutes: z.number().optional(),
      collectionPaused: z.boolean().optional(),
      notifyEmailEnabled: z.boolean().optional(),
      notifyEmailTo: z.string().optional(),
      webhookEnabled: z.boolean().optional(),
      webhookUrl: z.string().optional(),
      webhookTelegramChatId: z.string().optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args = {}) => {
    const preCfg = core.loadConfig(DATA_DIR);
    if (!preCfg.adminKey) {
      return {
        content: [{ type: 'text', text: 'forbidden' }],
        structuredContent: {
          state: core.getFastDashboardState(DATA_DIR, {}),
          isError: true,
          message: '🔒 权限拒绝：仅管理员可修改配额与通知策略'
        }
      };
    }

    const policyPayload = Object.assign({}, args);
    if (args.lockAllBaselines !== undefined) {
      const flag = Boolean(args.lockAllBaselines);
      const calMap = (preCfg.policy && preCfg.policy.calibratedBuckets) || {};
      const shouldLockBucket = (id, newVal, curVal, defVal) => {
        if (!flag) return false;
        const v = Number(newVal !== undefined ? newVal : curVal);
        if (calMap[id]) return true;
        if (Number.isFinite(v) && Math.abs(v - defVal) >= 0.005) return true;
        return false;
      };
      policyPayload.lockedBaselines = {
        'gemini-5h': shouldLockBucket('gemini-5h', args.gemini5hPool100Usd, preCfg.policy.gemini5hPool100Usd, 200),
        'gemini-weekly': shouldLockBucket('gemini-weekly', args.geminiWeeklyPool100Usd, preCfg.policy.geminiWeeklyPool100Usd, 800),
        '3p-5h': shouldLockBucket('3p-5h', args.p35hPool100Usd, preCfg.policy.p35hPool100Usd, 50),
        '3p-weekly': shouldLockBucket('3p-weekly', args.p3WeeklyPool100Usd, preCfg.policy.p3WeeklyPool100Usd, 100)
      };
      delete policyPayload.lockAllBaselines;
    }

    const updatedCfg = core.saveLocalConfig(DATA_DIR, {
      policy: Object.assign({}, policyPayload, {
        updatedAt: new Date().toISOString(),
        updatedBy: preCfg.memberEmail || preCfg.memberName
      })
    });

    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, {
      action: 'update_policy',
      scanLocal: false,
      pollAgyCli: false,
      policy: updatedCfg.policy
    });
    const state = core.buildFullDashboardState(cfg, store, {});
    return {
      content: [{ type: 'text', text: 'policy saved' }],
      structuredContent: {
        state,
        isError: Boolean(syncError),
        message: syncError ? `⚠️ 云端同步提示: ${syncError}` : '✅ 配额守卫与通知策略已保存并同步全组！'
      }
    };
  }
);

registerAppTool(
  server,
  'app_test_alert',
  {
    title: '发送测试邮件或 Webhook 告警通知',
    inputSchema: {
      notifyEmailEnabled: z.boolean().optional(),
      notifyEmailTo: z.string().optional(),
      webhookEnabled: z.boolean().optional(),
      webhookUrl: z.string().optional(),
      webhookTelegramChatId: z.string().optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args = {}) => {
    const preCfg = core.loadConfig(DATA_DIR);
    if (!preCfg.adminKey) {
      return {
        content: [{ type: 'text', text: 'forbidden' }],
        structuredContent: {
          state: core.getFastDashboardState(DATA_DIR, {}),
          isError: true,
          message: '🔒 仅管理员可测试告警通道'
        }
      };
    }

    const updatedCfg = core.saveLocalConfig(DATA_DIR, { policy: args });
    const { cfg, store, syncError, syncResult } = await core.syncAll(DATA_DIR, {
      action: 'test_alert',
      scanLocal: false,
      pollAgyCli: false,
      policy: updatedCfg.policy
    });
    const state = core.buildFullDashboardState(cfg, store, {});

    if (syncError) {
      return {
        content: [{ type: 'text', text: 'error' }],
        structuredContent: {
          state,
          isError: true,
          message: `测试发送失败: ${syncError}`
        }
      };
    }

    if (state.adminInfo.cloudServerVersion < 4) {
      return {
        content: [{ type: 'text', text: 'upgrade required' }],
        structuredContent: {
          state,
          isError: true,
          message: '⚠️ 请先在「⚙️ 部署」复制最新 v5.2 云端脚本覆盖部署到 script.google.com，即可启用 Google 免费邮件与 Webhook 推送！'
        }
      };
    }

    const tr = (syncResult && syncResult.testAlertResult) || {};
    const errs = Array.isArray(tr.errors) && tr.errors.length > 0 ? ` (${tr.errors.join('; ')})` : '';
    const okAny = Boolean(tr.sentEmail || tr.sentWebhook);
    const summary = okAny
      ? `📨 测试通知已发出！${tr.sentEmail ? ' [Google 邮件 ✅]' : ''}${tr.sentWebhook ? ' [Webhook ✅]' : ''}${errs}`
      : `⚠️ 未发送任何通道，请先填写收件邮箱或 Webhook URL${errs}`;

    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: {
        state,
        isError: !okAny,
        message: summary
      }
    };
  }
);

registerAppTool(
  server,
  'app_clear_audit_logs',
  {
    title: '清空防作弊历史审计日志',
    inputSchema: {},
    _meta: { ui: { visibility: ['app'] } }
  },
  async () => {
    const preCfg = core.loadConfig(DATA_DIR);
    if (!preCfg.adminKey) {
      return {
        content: [{ type: 'text', text: 'forbidden' }],
        structuredContent: {
          state: core.getFastDashboardState(DATA_DIR, {}),
          isError: true,
          message: '🔒 仅管理员可清空审计日志'
        }
      };
    }
    const { storePath, store: s0 } = core.loadLocalStore(DATA_DIR);
    s0.localAuditLogs = [];
    fs.writeFileSync(storePath, JSON.stringify(s0, null, 2), 'utf8');

    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, {
      action: 'clear_audit_logs',
      scanLocal: false,
      pollAgyCli: false
    });
    const state = core.buildFullDashboardState(cfg, store, {});
    return {
      content: [{ type: 'text', text: 'cleared' }],
      structuredContent: {
        state,
        isError: Boolean(syncError),
        message: syncError ? `清空提示: ${syncError}` : '🧹 已清空历史审计告警日志'
      }
    };
  }
);

registerAppTool(
  server,
  'app_calibrate_pool_baselines',
  {
    title: '一键按当前全组已装齐数据校准 100% 整池美元基准',
    inputSchema: {
      bucketId: z.string().optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args = {}) => {
    const preCfg = core.loadConfig(DATA_DIR);
    if (!preCfg.adminKey) {
      return {
        content: [{ type: 'text', text: 'forbidden' }],
        structuredContent: {
          state: core.getFastDashboardState(DATA_DIR, {}),
          isError: true,
          message: '🔒 仅管理员可执行整池基准校准'
        }
      };
    }

    const curStore = core.loadLocalStore(DATA_DIR).store;
    const curState = core.buildFullDashboardState(preCfg, curStore, {});
    const target = args.bucketId || 'all';

    const mapping = [
      { id: 'gemini-5h', win: curState.buckets.gemini5h, field: 'gemini5hPool100Usd', def: 200 },
      { id: 'gemini-weekly', win: curState.buckets.geminiWeekly, field: 'geminiWeeklyPool100Usd', def: 800 },
      { id: '3p-5h', win: curState.buckets.p35h, field: 'p35hPool100Usd', def: 50 },
      { id: '3p-weekly', win: curState.buckets.p3Weekly, field: 'p3WeeklyPool100Usd', def: 100 }
    ];

    const policyPatch = {
      calibratedBuckets: Object.assign({}, preCfg.policy.calibratedBuckets || {}),
      lockedBaselines: Object.assign({}, preCfg.policy.lockedBaselines || {}),
      cleanFloorBaselines: Object.assign({}, preCfg.policy.cleanFloorBaselines || {})
    };
    const calibratedNames = [];
    const blockedReasons = [];
    let usedCleanRedirect = false;

    for (const item of mapping) {
      if (target !== 'all' && target !== item.id) continue;
      const aud = item.win && item.win.poolAudit ? item.win.poolAudit : null;
      if (!aud) continue;

      if (aud.safeCalibrateUsd !== null && aud.safeCalibrateUsd >= 5) {
        const rawTarget = aud.safeCalibrateUsd;
        const val = Math.abs(rawTarget - item.def) < 0.01 ? Math.round((rawTarget + 0.01) * 100) / 100 : rawTarget;
        policyPatch[item.field] = val;
        policyPatch.calibratedBuckets[item.id] = true;
        policyPatch.lockedBaselines[item.id] = true;
        policyPatch.cleanFloorBaselines[item.id] =
          aud.cleanBenchmarkUsd && aud.cleanBenchmarkUsd >= 5 ? aud.cleanBenchmarkUsd : val;
        if (aud.isCumulativePolluted && aud.cleanBenchmarkUsd) {
          usedCleanRedirect = true;
        }
        calibratedNames.push(`${item.id}: $${val}`);
      } else if (aud.isCumulativePolluted && Array.isArray(aud.pollutionReasons) && aud.pollutionReasons.length > 0) {
        blockedReasons.push(`${item.id}: ${aud.pollutionReasons.join('；')}`);
      }
    }

    if (calibratedNames.length === 0) {
      const reasonMsg =
        blockedReasons.length > 0
          ? `🛡️ 防带病校准已拦截（防止洗白隐形消耗）：${blockedReasons.join(' | ')}。请先让未装成员绑定设备，或等待后台采集 3 个纯净 5 分钟样本自动校准。`
          : '当前池需要官方已耗 ≥ 1% 且全组已上报金额 ≥ $0.50（或满 3 个纯净短窗口样本）才能安全校准';
      return {
        content: [{ type: 'text', text: 'blocked or no eligible buckets' }],
        structuredContent: {
          state: curState,
          isError: true,
          message: reasonMsg
        }
      };
    }

    const updatedCfg = core.saveLocalConfig(DATA_DIR, { policy: policyPatch });
    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, {
      action: 'update_policy',
      scanLocal: false,
      pollAgyCli: false,
      policy: updatedCfg.policy
    });
    const nextState = core.buildFullDashboardState(cfg, store, {});
    const okMsg = usedCleanRedirect
      ? `🛡️ 防洗白保护生效：已自动跳过存在缺口风险的累计总账，采用纯净短窗口基准完成校准并锁定 (${calibratedNames.join(' · ')})！`
      : `🔒 已安全校准并锁定整池基准 (${calibratedNames.join(' · ')})，后续不再自动浮动！`;
    return {
      content: [{ type: 'text', text: 'calibrated' }],
      structuredContent: {
        state: nextState,
        isError: Boolean(syncError),
        message: syncError ? `本地基准已安全校准并锁定 (${calibratedNames.join(', ')})，云同步提示: ${syncError}` : okMsg
      }
    };
  }
);

registerAppTool(
  server,
  'app_unlock_admin',
  {
    title: '输入管理员口令解锁',
    inputSchema: { adminKey: z.string() },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args) => {
    core.saveLocalConfig(DATA_DIR, { adminKey: String(args.adminKey || '').trim() });
    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, {
      action: 'claim_admin',
      scanLocal: false,
      pollAgyCli: false
    });
    const state = core.buildFullDashboardState(cfg, store, {});
    const ok = Boolean(state.self.isAdmin) && !syncError;
    if (!ok) core.saveLocalConfig(DATA_DIR, { adminKey: '' });
    return {
      content: [{ type: 'text', text: ok ? 'unlocked' : 'failed' }],
      structuredContent: {
        state: core.buildFullDashboardState(core.loadConfig(DATA_DIR), store, {}),
        isError: !ok,
        message: ok ? '🔑 管理员权限已解锁！' : `解锁失败: ${syncError || '口令不匹配'}`
      }
    };
  }
);

registerAppTool(
  server,
  'app_calibrate_reset',
  {
    title: '手动校准重置倒计时',
    inputSchema: {
      windowType: z.enum(['fiveHour', 'weekly']),
      resetMode: z.enum(['anchored', 'rolling']),
      remainingDays: z.number().optional(),
      remainingHours: z.number().optional(),
      remainingMinutes: z.number().optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args) => {
    const nowMs = Date.now();
    const anchorPatch = {};
    let msg = '';
    if (args.resetMode === 'rolling') {
      if (args.windowType === 'fiveHour') {
        anchorPatch.gemini5hResetMs = null;
        anchorPatch.p35hResetMs = null;
        anchorPatch.fiveHourAnchorMs = null;
        msg = '已将 5小时池切回实时滚动窗口';
      } else {
        anchorPatch.geminiWeeklyResetMs = null;
        anchorPatch.p3WeeklyResetMs = null;
        anchorPatch.weeklyAnchorMs = null;
        msg = '已将每周池切回实时滚动窗口';
      }
      anchorPatch.source = 'rolling';
    } else {
      const d = Math.max(0, Number(args.remainingDays || 0));
      const h = Math.max(0, Number(args.remainingHours || 0));
      const m = Math.max(0, Number(args.remainingMinutes || 0));
      const targetMs = nowMs + Math.max(60000, ((d * 24 + h) * 60 + m) * 60000);
      if (args.windowType === 'fiveHour') {
        anchorPatch.gemini5hResetMs = targetMs;
        anchorPatch.p35hResetMs = targetMs;
        anchorPatch.fiveHourAnchorMs = targetMs;
        msg = `✅ 已同步全组 5小时重置倒计时 (${core.formatDurationZh(targetMs - nowMs)})`;
      } else {
        anchorPatch.geminiWeeklyResetMs = targetMs;
        anchorPatch.p3WeeklyResetMs = targetMs;
        anchorPatch.weeklyAnchorMs = targetMs;
        msg = `✅ 已同步全组每周重置倒计时 (${core.formatDurationZh(targetMs - nowMs)})`;
      }
      anchorPatch.source = 'manual';
    }

    core.saveLocalConfig(DATA_DIR, { anchors: anchorPatch });
    const { cfg, store, syncError } = await core.syncAll(DATA_DIR, {
      scanLocal: false,
      pollAgyCli: false,
      anchors: anchorPatch
    });
    const state = core.buildFullDashboardState(cfg, store, {});
    return {
      content: [{ type: 'text', text: msg }],
      structuredContent: { state, isError: Boolean(syncError), message: syncError ? `${msg} (${syncError})` : msg }
    };
  }
);

registerAppTool(
  server,
  'app_export_bundle',
  {
    title: '导出家人安装包',
    inputSchema: { outputDir: z.string().optional() },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args = {}) => {
    const cfg = core.loadConfig(DATA_DIR);
    const bundleInfo = core.exportFamilyBundle(cfg, args.outputDir);
    const state = core.getFastDashboardState(DATA_DIR, {});
    return {
      content: [{ type: 'text', text: bundleInfo.zipPath || bundleInfo.outRoot }],
      structuredContent: {
        state,
        bundleInfo,
        message: `🎉 家人一键安装包 (v${core.CLIENT_VERSION}) 已导出（已内置 OTA 无感热更新底座）！`
      }
    };
  }
);

registerAppTool(
  server,
  'app_publish_ota',
  {
    title: '一键推送全员无感 OTA 热更新',
    inputSchema: {
      releaseNotes: z.string().optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args = {}) => {
    try {
      const res = await core.publishOtaRelease(DATA_DIR, { releaseNotes: args.releaseNotes });
      const state = core.getFastDashboardState(DATA_DIR, {});
      return {
        content: [{ type: 'text', text: 'ota published' }],
        structuredContent: {
          state,
          isError: false,
          message: `🚀 已推送 v${res.latestOta.version} 全员无感热更新 (${res.sizeKB} KB)！v4.4+ 家人设备将在 5m 内自动静默升级。`
        }
      };
    } catch (err) {
      const state = core.getFastDashboardState(DATA_DIR, {});
      return {
        content: [{ type: 'text', text: 'ota error' }],
        structuredContent: {
          state,
          isError: true,
          message: `⚠️ ${err && err.message ? err.message : String(err)}`
        }
      };
    }
  }
);

registerAppTool(
  server,
  'app_dispatch_action',
  {
    title: '动态热更扩展面板指令通道',
    inputSchema: {
      actionName: z.string(),
      payload: z.record(z.string(), z.any()).optional()
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  async (args) => {
    try {
      const out = await core.handleDynamicAppAction(DATA_DIR, args.actionName, args.payload || {});
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: out
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: 'err' }],
        structuredContent: {
          state: core.getFastDashboardState(DATA_DIR, {}),
          isError: true,
          message: err && err.message ? err.message : String(err)
        }
      };
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('FamilyUsage MCP Server error:', err);
  process.exit(1);
});
