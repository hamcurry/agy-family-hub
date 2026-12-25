'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const util = require('util');
const crypto = require('crypto');
const vm = require('vm');
const urlMod = require('url');
const { execFile, execFileSync } = require('child_process');

const execFileAsync = util.promisify(execFile);

const CLIENT_VERSION = '5.3.0';
// 固定内置 GitHub 自动更新上游仓库（上传 GitHub 前可填入 '用户名/仓库名'；留空时管理员可在部署页自行填写）
const BUILTIN_UPSTREAM_REPO = 'hamcurry/agy-family-hub';

// 开源项目离线官方发布验签公钥（私钥采用 AES-256-GCM + scrypt 口令加密独立保存在项目维护者离线目录，家庭组管理员仅可中转已签名的官方原版文件）
const OFFICIAL_RELEASE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAaTJ7CIVRIDWEvrQzjR2Z3vIsYKnI5aSisVlVPODtoqY=',
  '-----END PUBLIC KEY-----'
].join('\n');

// v5.1.0 全范围签名覆盖：全部 10 个允许 OTA 分发的文件（含 plugin.json、README.md、图标与两个 SKILL.md）均纳入官方 Ed25519 发布签名
const OFFICIAL_SIGNED_EXEC_PATHS = [
  'plugin.json',
  'README.md',
  'assets/logo.svg',
  'lib/core.cjs',
  'scripts/hook.cjs',
  'scripts/server.cjs',
  'ui/app.html',
  'skills/family/SKILL.md',
  'skills/family-usage/SKILL.md',
  'cloud/google-apps-script.gs'
];

const INTEGRITY_PROTECTED_REL_PATHS = OFFICIAL_SIGNED_EXEC_PATHS.slice();
const MEM_FILE_HASH_CACHE = new Map();

function sha256NormalizedText(content) {
  const norm = String(content ?? '').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex');
}

function computeCodeHashFromFilesMap(filesMap) {
  const parts = INTEGRITY_PROTECTED_REL_PATHS.map((rel) => {
    const hasFile = filesMap && typeof filesMap[rel] === 'string';
    const h = hasFile ? sha256NormalizedText(filesMap[rel]) : 'missing';
    return `${rel}:${h}`;
  });
  return crypto.createHash('sha256').update(parts.join('|'), 'utf8').digest('hex').slice(0, 32);
}

function computeDiskPluginCodeHash(targetPluginRoot = PLUGIN_ROOT) {
  const rootDir = targetPluginRoot ? path.resolve(targetPluginRoot) : PLUGIN_ROOT;
  const parts = INTEGRITY_PROTECTED_REL_PATHS.map((rel) => {
    const abs = path.join(rootDir, rel);
    try {
      const st = fs.statSync(abs);
      const cached = MEM_FILE_HASH_CACHE.get(abs);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return `${rel}:${cached.hash}`;
      }
      const raw = fs.readFileSync(abs, 'utf8');
      const hash = sha256NormalizedText(raw);
      MEM_FILE_HASH_CACHE.set(abs, { mtimeMs: st.mtimeMs, size: st.size, hash });
      return `${rel}:${hash}`;
    } catch (_) {
      return `${rel}:missing`;
    }
  });
  return crypto.createHash('sha256').update(parts.join('|'), 'utf8').digest('hex').slice(0, 32);
}

const OTA_ALLOWED_REL_PATHS = [
  'plugin.json',
  'release-signature.json',
  'README.md',
  'assets/logo.svg',
  'lib/core.cjs',
  'scripts/hook.cjs',
  'scripts/server.cjs',
  'ui/app.html',
  'skills/family/SKILL.md',
  'skills/family-usage/SKILL.md',
  'cloud/google-apps-script.gs'
];

function buildOfficialReleaseSignPayload(version, filesMap) {
  const entries = OFFICIAL_SIGNED_EXEC_PATHS.map((rel) => {
    const raw = filesMap && filesMap[rel];
    if (typeof raw !== 'string' || !raw.length) {
      throw new Error(`官方签名校验缺少受保护文件: ${rel}`);
    }
    return `${rel}:${sha256NormalizedText(raw)}`;
  });
  return Buffer.from(`agy-official-release-v5.1|${String(version).trim()}|${entries.join('|')}`, 'utf8');
}

function verifyOfficialReleaseFiles(version, filesMap, signatureOrDoc, pubKeyOverride = '') {
  let sigStr = '';
  if (signatureOrDoc && typeof signatureOrDoc === 'object') {
    if (signatureOrDoc.version && String(signatureOrDoc.version).trim() !== String(version).trim()) {
      return false;
    }
    sigStr = String(signatureOrDoc.signatureBase64 || '').trim();
  } else {
    sigStr = String(signatureOrDoc || '').trim();
  }
  if (!sigStr) return false;
  try {
    const payload = buildOfficialReleaseSignPayload(version, filesMap);
    const pubKey = String(pubKeyOverride || OFFICIAL_RELEASE_PUBLIC_KEY_PEM).trim();
    return crypto.verify(null, payload, pubKey, Buffer.from(sigStr, 'base64'));
  } catch (_) {
    return false;
  }
}

function verifyLocalPluginOfficialSignature(pluginRoot = PLUGIN_ROOT, pubKeyOverride = '') {
  try {
    const rootDir = pluginRoot ? path.resolve(pluginRoot) : PLUGIN_ROOT;
    const sigObj = readJsonSafe(path.join(rootDir, 'release-signature.json'), null);
    if (!sigObj || !sigObj.signatureBase64) return false;
    const ver = readInstalledPluginVersion(rootDir);
    if (String(sigObj.version || '').trim() !== ver) return false;
    const filesMap = {};
    for (const rel of OFFICIAL_SIGNED_EXEC_PATHS) {
      const p = path.join(rootDir, rel);
      if (!fs.existsSync(p)) return false;
      filesMap[rel] = fs.readFileSync(p, 'utf8');
    }
    return verifyOfficialReleaseFiles(ver, filesMap, sigObj.signatureBase64, pubKeyOverride);
  } catch (_) {
    return false;
  }
}
const FIVE_HOUR_MS = 5 * 3600 * 1000;
const WEEK_MS = 7 * 24 * 3600 * 1000;
const RETENTION_SEC = 35 * 24 * 3600;
const COMPACT_AFTER_SEC = 48 * 3600;               // 超过 48 小时的历史明细按 15分钟×模型 自动压缩 90%+
const AGY_USAGE_POLL_INTERVAL_MS = 5 * 60 * 1000;  // 至少间隔 5 分钟查询一次官方配额
const ONLINE_THRESHOLD_MS = 30 * 60 * 1000;        // 30 分钟内有心跳或对话活动视为设备在线

const PLUGIN_ROOT = process.env.PLUGIN_ROOT
  ? path.resolve(process.env.PLUGIN_ROOT)
  : path.resolve(__dirname, '..');

let cachedAppsScriptCode = null;
let cachedMachineInfo = null;
let cachedGitEmailResult = null;
let cachedAgyBin = undefined;

function compareSemver(vA, vB) {
  const a = String(vA || '0.0.0')
    .split('.')
    .map((x) => parseInt(x, 10) || 0);
  const b = String(vB || '0.0.0')
    .split('.')
    .map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = a[i] || 0;
    const db = b[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function readInstalledPluginVersion(pluginRoot = PLUGIN_ROOT) {
  try {
    const pJsonPath = path.join(pluginRoot, 'plugin.json');
    const obj = readJsonCachedReadOnly(pJsonPath, null);
    if (obj && typeof obj.version === 'string' && obj.version.trim()) {
      return obj.version.trim();
    }
  } catch (_) {}
  return CLIENT_VERSION;
}

function ensureAdminOtaKeypair(dataDir) {
  const dir = ensureDir(resolveDataDir(dataDir));
  const keyFile = path.join(dir, 'ota-signing-key.json');
  const existing = readJsonSafe(keyFile, null);
  if (existing && existing.publicKeyPem && existing.privateKeyPem) {
    return existing;
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const created = {
    algorithm: 'ed25519',
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    createdAt: new Date().toISOString()
  };
  writeJsonAtomic(keyFile, created);
  return created;
}

function normalizeUpstreamSpec(rawRepoInput, rawBranchInput = 'main') {
  const raw = String(rawRepoInput || '').trim();
  let branch = String(rawBranchInput || 'main').trim() || 'main';
  if (!raw) {
    return {
      configured: false,
      repoSlug: '',
      branch,
      rawBaseUrl: '',
      pluginJsonUrl: '',
      otaReleaseUrl: '',
      displayLabel: ''
    };
  }

  if (/^file:\/\//i.test(raw)) {
    if (process.env.AGY_FAMILY_ALLOW_LOCAL_HTTP !== '1') {
      return {
        configured: false,
        repoSlug: '',
        branch,
        rawBaseUrl: '',
        pluginJsonUrl: '',
        otaReleaseUrl: '',
        displayLabel: raw
      };
    }
    const cleanBase = raw.replace(/\/+(plugin\.json|ota-release\.json)$/i, '').replace(/\/+$/, '');
    return {
      configured: true,
      repoSlug: 'local-file-repo',
      branch: 'local',
      rawBaseUrl: cleanBase,
      pluginJsonUrl: `${cleanBase}/plugin.json`,
      otaReleaseUrl: `${cleanBase}/ota-release.json`,
      displayLabel: cleanBase
    };
  }

  // 1) https://github.com/owner/repo[/tree/branch][.git]（仅允许 HTTPS）
  const ghMatch = raw.match(
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/tree\/([^/?#]+))?\/?$/i
  );
  if (ghMatch) {
    const owner = ghMatch[1];
    const repo = ghMatch[2];
    const hasExplicitBranch = Boolean(ghMatch[3]);
    if (ghMatch[3]) branch = ghMatch[3];
    const slug = `${owner}/${repo}`;
    const base = `https://raw.githubusercontent.com/${slug}/${encodeURIComponent(branch)}`;
    return {
      configured: true,
      repoSlug: slug.toLowerCase(),
      branch,
      preferReleaseTag: !hasExplicitBranch,
      releasesLatestApiUrl: `https://api.github.com/repos/${slug}/releases/latest`,
      rawBaseUrl: base,
      pluginJsonUrl: `${base}/plugin.json`,
      otaReleaseUrl: `${base}/ota-release.json`,
      displayLabel: `${slug} (${branch})`
    };
  }

  // 2) https://raw.githubusercontent.com/owner/repo/branch[/...]（仅允许 HTTPS）
  const rawGhMatch = raw.match(
    /^https:\/\/raw\.githubusercontent\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/([^/?#]+)/i
  );
  if (rawGhMatch) {
    const slug = `${rawGhMatch[1]}/${rawGhMatch[2]}`;
    branch = decodeURIComponent(rawGhMatch[3]);
    const base = `https://raw.githubusercontent.com/${slug}/${encodeURIComponent(branch)}`;
    return {
      configured: true,
      repoSlug: slug.toLowerCase(),
      branch,
      preferReleaseTag: false,
      rawBaseUrl: base,
      pluginJsonUrl: `${base}/plugin.json`,
      otaReleaseUrl: `${base}/ota-release.json`,
      displayLabel: `${slug} (${branch})`
    };
  }

  // 3) 其他自定义 HTTPS 镜像地址（严禁非加密 http://）
  if (/^https:\/\//i.test(raw)) {
    const cleanBase = raw.replace(/\/+(plugin\.json|ota-release\.json)(\?.*)?$/i, '').replace(/\/+$/, '');
    return {
      configured: true,
      repoSlug: cleanBase.toLowerCase(),
      branch,
      preferReleaseTag: false,
      rawBaseUrl: cleanBase,
      pluginJsonUrl: `${cleanBase}/plugin.json`,
      otaReleaseUrl: `${cleanBase}/ota-release.json`,
      displayLabel: cleanBase
    };
  }

  // 4) 简写 owner/repo[#branch]
  const shortMatch = raw.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:#([^/\s]+))?$/);
  if (shortMatch) {
    const slug = `${shortMatch[1]}/${shortMatch[2]}`;
    const hasExplicitRef = Boolean(shortMatch[3]);
    if (shortMatch[3]) branch = shortMatch[3];
    const base = `https://raw.githubusercontent.com/${slug}/${encodeURIComponent(branch)}`;
    return {
      configured: true,
      repoSlug: slug.toLowerCase(),
      branch,
      preferReleaseTag: !hasExplicitRef,
      releasesLatestApiUrl: `https://api.github.com/repos/${slug}/releases/latest`,
      rawBaseUrl: base,
      pluginJsonUrl: `${base}/plugin.json`,
      otaReleaseUrl: `${base}/ota-release.json`,
      displayLabel: `${slug} (${branch})`
    };
  }

  return {
    configured: false,
    repoSlug: '',
    branch,
    rawBaseUrl: '',
    pluginJsonUrl: '',
    otaReleaseUrl: '',
    displayLabel: raw
  };
}

function readManifestUpstreamDefaults(pluginRoot = PLUGIN_ROOT) {
  const obj = readJsonCachedReadOnly(path.join(pluginRoot, 'plugin.json'), null) || {};
  let repo = String(obj.upstreamRepo || '').trim();
  if (!repo && obj.repository) {
    if (typeof obj.repository === 'string') repo = obj.repository.trim();
    else if (typeof obj.repository.url === 'string') repo = obj.repository.url.trim();
  }
  return {
    upstreamRepo: repo,
    upstreamBranch: String(obj.upstreamBranch || 'main').trim() || 'main'
  };
}

function defaultPolicy() {
  return {
    policyVersion: 6,
    calibrationFloorVersion: 2,
    guardMode: 'notify_only',          // 'notify_only' (仅提醒) | 'manual_lock' (仅拦截手动锁定) | 'auto_lock' (超额自动熔断+手动锁定)
    enableQuotaGuard: false,           // 兼容布尔值 (guardMode === 'auto_lock')
    displayMetric: 'usd',              // 'usd' (按 API 等效金额 $) | 'tokens' (按纯有效 Token)
    maxGemini5hPoolPct: 25,
    maxGeminiWeeklyPoolPct: 25,
    max3p5hPoolPct: 25,
    max3pWeeklyPoolPct: 25,
    maxFiveHourPoolPct: 25,
    maxWeeklyPoolPct: 25,
    reservePoolRemainingPct: 20,
    exemptEmails: [],                  // 免熔断白名单（默认空，不默认豁免任何人）
    manualLockedEmails: [],            // 管理员一键手动锁定的成员邮箱列表
    strictRosterOnly: false,
    minClientVersion: '',              // 最低客户端版本门禁（如 '4.0.0'，留空不限制）
    requireEmailBinding: true,
    unboundBufferUsd: 1.5,
    unboundBufferTokens: 50000,
    ghostAlertThresholdPct: 8,         // v4.3.1 收紧至 8%（配合设备同步覆盖核对，兼顾高灵敏度与零误报）
    ghostAlertMinUsd: 4.0,
    gemini5hPool100Usd: 200,
    geminiWeeklyPool100Usd: 800,
    p35hPool100Usd: 50,
    p3WeeklyPool100Usd: 100,
    calibratedBuckets: {},
    lockedBaselines: {},               // 锁定的整池基准桶 { 'gemini-5h': true, ... }，锁定后不再随自动采样跳动
    cleanFloorBaselines: {},           // 纯净短窗口簇认证的防缩水下限 { 'gemini-5h': 553.56, ... }，严禁被偷跑脏账向下洗白
    baselineResetAtMs: 0,              // 移除错装设备或重置成员数据后的校准起点时间戳
    autoCalibrateBaseline: true,
    allowMemberCliQuotaFallback: false, // 默认关闭；开启后当管理员超 15 分钟无 CLI 读数时，允许已核验家庭号成员的 agy CLI 辅助补采官方余量
    hostedClientMode: 'trust_count',    // 'trust_count' (默认计入 Orca/T3/ACP 未显式异号槽位防漏算) | 'verified_only' (仅槽位显式核验同号时计入)
    privacyHashMode: false,             // 零明文隐私模式：开启后成员不向云端上传明文邮箱与真实主机名，仅存 SHA-256 哈希与匿名设备号
    collectionIntervalMinutes: 5,
    collectionPaused: false,
    notifyEmailEnabled: false,
    notifyEmailTo: '',
    webhookEnabled: false,
    webhookUrl: '',
    webhookTelegramChatId: '',
    notifyOnQuotaReset: true,
    autoBriefingEnabled: false,
    autoBriefingIntervalMinutes: 180,
    updatedAt: null,
    updatedBy: ''
  };
}

function normalizePolicy(raw) {
  const base = defaultPolicy();
  if (!raw || typeof raw !== 'object') return base;
  const clamp = (v, min, max, fb) => {
    const n = Number(v);
    if (Number.isNaN(n)) return fb;
    return Math.min(max, Math.max(min, Math.round(n * 100) / 100));
  };

  let guardMode = base.guardMode;
  if (raw.guardMode && ['notify_only', 'manual_lock', 'auto_lock'].includes(raw.guardMode)) {
    guardMode = raw.guardMode;
  } else if (raw.enableQuotaGuard !== undefined) {
    guardMode = raw.enableQuotaGuard ? 'auto_lock' : 'notify_only';
  }
  const enableQuotaGuard = guardMode === 'auto_lock';
  const displayMetric = raw.displayMetric === 'tokens' ? 'tokens' : 'usd';

  const g5 = clamp(raw.maxGemini5hPoolPct ?? raw.maxFiveHourPoolPct, 0, 100, base.maxGemini5hPoolPct);
  const gw = clamp(raw.maxGeminiWeeklyPoolPct ?? raw.maxWeeklyPoolPct, 0, 100, base.maxGeminiWeeklyPoolPct);

  // 若从旧版默认配置 (v3 的 5% 或 v4.0 的 20%) 升级，自动平滑收紧至 v4.3.1 默认 8% 智能双档阈值
  const isPreV5 = !raw.policyVersion || Number(raw.policyVersion) < 5;
  let rawGhostPct = raw.ghostAlertThresholdPct;
  let rawGhostMinUsd = raw.ghostAlertMinUsd;
  if (isPreV5 && (Number(rawGhostPct) === 20 || Number(rawGhostPct) === 5)) {
    rawGhostPct = 8;
    if (Number(rawGhostMinUsd) === 5 || Number(rawGhostMinUsd) === 3) rawGhostMinUsd = 4.0;
  }

  const g5PoolUsd = clamp(raw.gemini5hPool100Usd, 10, 50000, base.gemini5hPool100Usd);
  const gwPoolUsd = clamp(raw.geminiWeeklyPool100Usd, 20, 200000, base.geminiWeeklyPool100Usd);
  const p5PoolUsd = clamp(raw.p35hPool100Usd, 5, 50000, base.p35hPool100Usd);
  const pwPoolUsd = clamp(raw.p3WeeklyPool100Usd, 10, 200000, base.p3WeeklyPool100Usd);

  const normCalibrated =
    raw.calibratedBuckets && typeof raw.calibratedBuckets === 'object'
      ? Object.assign({}, raw.calibratedBuckets)
      : {};
  const normLocked =
    raw.lockedBaselines && typeof raw.lockedBaselines === 'object'
      ? Object.assign({}, raw.lockedBaselines)
      : {};
  // 未经校准且仍停留在出厂默认占位值（如 Claude 5h 默认 $50 尚未消耗）的配额桶，不被全局开关误锁死，保留首次使用后的自动校准能力
  for (const [bId, bVal, bDef] of [
    ['gemini-5h', g5PoolUsd, base.gemini5hPool100Usd],
    ['gemini-weekly', gwPoolUsd, base.geminiWeeklyPool100Usd],
    ['3p-5h', p5PoolUsd, base.p35hPool100Usd],
    ['3p-weekly', pwPoolUsd, base.p3WeeklyPool100Usd]
  ]) {
    if (normLocked[bId] && !normCalibrated[bId] && Math.abs(bVal - bDef) < 0.005) {
      normLocked[bId] = false;
    }
  }

  // v4.4.2 升级长窗口聚合校准算法：自动清理早期 v1 短切片（5~10min 结算延迟抖动）遗留的虚高 cleanFloorBaselines
  const hasV2Floor = Number(raw.calibrationFloorVersion || 0) >= 2;
  const normCleanFloors =
    hasV2Floor && raw.cleanFloorBaselines && typeof raw.cleanFloorBaselines === 'object'
      ? Object.assign({}, raw.cleanFloorBaselines)
      : {};

  return {
    policyVersion: 6,
    calibrationFloorVersion: 2,
    guardMode,
    enableQuotaGuard,
    displayMetric,
    maxGemini5hPoolPct: g5,
    maxGeminiWeeklyPoolPct: gw,
    max3p5hPoolPct: clamp(raw.max3p5hPoolPct, 0, 100, base.max3p5hPoolPct),
    max3pWeeklyPoolPct: clamp(raw.max3pWeeklyPoolPct, 0, 100, base.max3pWeeklyPoolPct),
    maxFiveHourPoolPct: g5,
    maxWeeklyPoolPct: gw,
    reservePoolRemainingPct: clamp(raw.reservePoolRemainingPct, 0, 95, base.reservePoolRemainingPct),
    exemptEmails: Array.isArray(raw.exemptEmails)
      ? raw.exemptEmails.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)
      : [],
    manualLockedEmails: Array.isArray(raw.manualLockedEmails)
      ? raw.manualLockedEmails.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)
      : [],
    strictRosterOnly: raw.strictRosterOnly !== undefined ? Boolean(raw.strictRosterOnly) : false,
    minClientVersion: raw.minClientVersion ? String(raw.minClientVersion).trim() : '',
    requireEmailBinding: raw.requireEmailBinding !== undefined ? Boolean(raw.requireEmailBinding) : true,
    unboundBufferUsd: clamp(raw.unboundBufferUsd, 0, 500, base.unboundBufferUsd),
    unboundBufferTokens:
      raw.unboundBufferTokens !== undefined
        ? Math.max(0, Math.floor(Number(raw.unboundBufferTokens) || 0))
        : base.unboundBufferTokens,
    ghostAlertThresholdPct: clamp(rawGhostPct, 1, 90, base.ghostAlertThresholdPct),
    ghostAlertMinUsd: clamp(rawGhostMinUsd, 0.5, 500, base.ghostAlertMinUsd),
    gemini5hPool100Usd: g5PoolUsd,
    geminiWeeklyPool100Usd: gwPoolUsd,
    p35hPool100Usd: p5PoolUsd,
    p3WeeklyPool100Usd: pwPoolUsd,
    calibratedBuckets: normCalibrated,
    lockedBaselines: normLocked,
    cleanFloorBaselines: normCleanFloors,
    baselineResetAtMs: Math.max(0, Number(raw.baselineResetAtMs || 0)),
    autoCalibrateBaseline:
      raw.autoCalibrateBaseline !== undefined ? Boolean(raw.autoCalibrateBaseline) : true,
    allowMemberCliQuotaFallback:
      raw.allowMemberCliQuotaFallback !== undefined ? Boolean(raw.allowMemberCliQuotaFallback) : false,
    hostedClientMode:
      raw.hostedClientMode === 'verified_only' ? 'verified_only' : 'trust_count',
    privacyHashMode:
      raw.privacyHashMode !== undefined ? Boolean(raw.privacyHashMode) : false,
    collectionIntervalMinutes: clamp(raw.collectionIntervalMinutes, 1, 60, 5),
    collectionPaused: raw.collectionPaused !== undefined ? Boolean(raw.collectionPaused) : false,
    notifyEmailEnabled: raw.notifyEmailEnabled !== undefined ? Boolean(raw.notifyEmailEnabled) : false,
    notifyEmailTo: raw.notifyEmailTo !== undefined ? String(raw.notifyEmailTo || '').trim() : '',
    webhookEnabled: raw.webhookEnabled !== undefined ? Boolean(raw.webhookEnabled) : false,
    webhookUrl: raw.webhookUrl !== undefined ? String(raw.webhookUrl || '').trim() : '',
    webhookTelegramChatId:
      raw.webhookTelegramChatId !== undefined ? String(raw.webhookTelegramChatId || '').trim() : '',
    notifyOnQuotaReset: raw.notifyOnQuotaReset !== undefined ? Boolean(raw.notifyOnQuotaReset) : true,
    autoBriefingEnabled:
      raw.autoBriefingEnabled !== undefined
        ? Boolean(raw.autoBriefingEnabled)
        : raw.dailyBriefingEnabled !== undefined
        ? Boolean(raw.dailyBriefingEnabled)
        : false,
    autoBriefingIntervalMinutes:
      raw.autoBriefingIntervalMinutes !== undefined
        ? Math.floor(clamp(raw.autoBriefingIntervalMinutes, 15, 10080, 180))
        : 180,
    updatedAt: raw.updatedAt || null,
    updatedBy: raw.updatedBy || ''
  };
}

function resolveDataDir(explicitDir) {
  if (explicitDir) return path.resolve(explicitDir);
  const appDataPath = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'family-usage');
  const cliDataPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'plugin_data', 'family-usage');
  const ideDataPath = path.join(os.homedir(), '.gemini', 'antigravity-ide', 'plugin_data', 'family-usage');
  // 优先统一到已存在 config.json 的主数据目录，彻底消除安装脚本、桌面端、IDE 与 CLI 之间的状态分脑！
  for (const candidate of [appDataPath, cliDataPath, ideDataPath]) {
    try {
      if (fs.existsSync(path.join(candidate, 'config.json'))) {
        return candidate;
      }
    } catch (_) {}
  }
  if (process.env.PLUGIN_DATA) return path.resolve(process.env.PLUGIN_DATA);
  return appDataPath;
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
  return dirPath;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (_) {}
  return fallback;
}

const MEM_JSON_CACHE = new Map(); // filePath -> { mtimeMs, data }
const MEM_STATE_CACHE = new Map(); // cacheKey -> { expiresMs, cfgMtime, storeMtime, state }

function statMtimeSafe(filePath) {
  try {
    return fs.existsSync(filePath) ? fs.statSync(filePath).mtimeMs : 0;
  } catch (_) {
    return 0;
  }
}

function readJsonCachedReadOnly(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const mtimeMs = fs.statSync(filePath).mtimeMs;
    const cached = MEM_JSON_CACHE.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached.data;
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    MEM_JSON_CACHE.set(filePath, { mtimeMs, data: parsed });
    return parsed;
  } catch (_) {}
  return fallback;
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  // 含管理员口令 / 家庭组密钥 / Ed25519 私钥的文件仅允许当前用户读写 (0600)，防止多用户主机上被其他本地账户读取
  const baseName = path.basename(filePath);
  const isSensitive =
    baseName === 'config.json' ||
    baseName === 'usage-store.json' ||
    baseName === 'family-credentials.json' ||
    baseName === 'bundled-config.json' ||
    baseName.includes('signing-key') ||
    baseName.includes('.backup.') ||
    baseName.includes('.enc.');
  const writeOpts = isSensitive ? { encoding: 'utf8', mode: 0o600 } : 'utf8';
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), writeOpts);
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (_) {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), writeOpts);
    try {
      fs.unlinkSync(tmpPath);
    } catch (_e) {}
  }
  if (isSensitive && process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch (_) {}
  }
  MEM_JSON_CACHE.delete(filePath);
  MEM_STATE_CACHE.clear();
}

function sanitizeSlug(input) {
  return (
    String(input || '')
      .toLowerCase()
      .replace(/[^a-z0-9_.@-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'member'
  );
}

function emailLocalPart(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  const at = s.indexOf('@');
  return at > 0 ? s.slice(0, at) : s;
}

function isValidEmail(str) {
  if (!str || typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (trimmed.length > 254) return false;
  if (trimmed.startsWith('${') && trimmed.endsWith('}')) return false;
  return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(trimmed);
}

function validateSafeCloudEndpointUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  let parsed;
  try {
    parsed = new URL(s);
  } catch (_) {
    throw new Error('云端同步网址格式无效，请粘贴完整的 Google Apps Script Web 应用网址');
  }
  const host = String(parsed.hostname || '').toLowerCase();
  const isLocalLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (isLocalLoopback && process.env.AGY_FAMILY_ALLOW_LOCAL_HTTP === '1') {
    return s;
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('安全保护：家庭组云端同步地址必须使用加密 HTTPS 协议');
  }
  const isAllowedGoogleHost =
    host === 'script.google.com' ||
    host.endsWith('.script.google.com') ||
    host === 'script.googleusercontent.com';
  if (!isAllowedGoogleHost) {
    throw new Error('安全保护：家庭组云端地址仅允许官方 Google Apps Script 域名 (https://script.google.com/...)');
  }
  // 自动剥离多 Google 账号浏览器复制出的 /macros/u/<序号>/s/ 会话前缀，统一规范化为无账号绑定的标准 /macros/s/<ID>/exec
  if (host === 'script.google.com' && /^\/macros\/u\/\d+\/s\//i.test(parsed.pathname)) {
    parsed.pathname = parsed.pathname.replace(/^\/macros\/u\/\d+\/s\//i, '/macros/s/');
    return parsed.toString();
  }
  return s;
}

function isEnrollCode(str) {
  return /^AGY-[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(String(str || '').trim());
}

const ED25519_SPKI_DER_PREFIX_HEX = '302a300506032b6570032100';

function normalizeRawPairingTokenString(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^["'`\s]*AGYCAR-[A-Za-z0-9_\-\s"'`]+$/i.test(s)) {
    const joined = s.replace(/[\s"'`]+/g, '');
    if (/^AGYCAR-[A-Za-z0-9_-]{24,}$/i.test(joined)) {
      return 'AGYCAR-' + joined.slice(7);
    }
  }
  const m = s.match(/AGYCAR-([A-Za-z0-9_-]{24,})/i);
  return m ? `AGYCAR-${m[1]}` : '';
}

function isCarpoolPairingToken(str) {
  return Boolean(normalizeRawPairingTokenString(str));
}

function encodeCarpoolPairingToken(params = {}) {
  const endpointUrl = String(params.endpointUrl || '').trim();
  const sharedDir = String(params.sharedDir || '').trim();
  const inviteToken = String(params.inviteToken || '').trim();
  const familyKey = String(params.familyKey || '').trim();
  const enrollCode = String(params.enrollCode || '').trim().toUpperCase();
  const otaPublicKeyPem = String(params.otaPublicKeyPem || '').trim();

  if (!endpointUrl && !sharedDir) {
    throw new Error('生成配对码失败：管理员尚未配置 Google Drive 云同步地址');
  }

  let raw32PubKey = null;
  if (otaPublicKeyPem) {
    const b64Body = otaPublicKeyPem
      .replace(/-----BEGIN PUBLIC KEY-----/g, '')
      .replace(/-----END PUBLIC KEY-----/g, '')
      .replace(/\s+/g, '');
    const derBuf = Buffer.from(b64Body, 'base64');
    if (
      derBuf.length === 44 &&
      derBuf.subarray(0, 12).toString('hex').toLowerCase() === ED25519_SPKI_DER_PREFIX_HEX
    ) {
      raw32PubKey = derBuf.subarray(12);
    }
  }

  let mode = 1;
  let targetStr = endpointUrl;
  if (endpointUrl) {
    const gasMatch = endpointUrl.match(/^https:\/\/script\.google\.com\/macros\/s\/([A-Za-z0-9_-]+)\/exec\/?$/);
    if (gasMatch) {
      mode = 0;
      targetStr = gasMatch[1];
    }
  } else {
    mode = 2;
    targetStr = sharedDir;
  }
  const targetBytes = Buffer.from(targetStr, 'utf8');

  // 仅允许 v2 一次性邀请配对码 (0xA8 0x02 / 0xA9 0x02)：绝不嵌入共享家庭组密钥 familyKey，首次配对即换发每设备独立凭证并永久作废该配对码！
  if (!inviteToken || inviteToken.length < 16) {
    throw new Error('生成配对码失败：缺少有效的一次性邀请令牌');
  }
  const invHexMatch = inviteToken.match(/^inv_([0-9a-f]{16,64})$/i);
  const isInvHex = Boolean(invHexMatch && invHexMatch[1].length % 2 === 0);
  const invBytes = isInvHex ? Buffer.from(invHexMatch[1], 'hex') : Buffer.from(inviteToken, 'utf8');

  let bodyBuf;
  if ((!otaPublicKeyPem || raw32PubKey) && invBytes.length > 0 && invBytes.length <= 255 && targetBytes.length <= 65535) {
    const hasRaw32 = Boolean(raw32PubKey);
    const flags = (hasRaw32 ? 1 : 0) | ((mode & 0x03) << 1) | (isInvHex ? 8 : 0);
    const hdr = Buffer.from([0xa8, 0x02, flags]);
    const invLenBuf = Buffer.from([invBytes.length]);
    const tgtLenBuf = Buffer.alloc(2);
    tgtLenBuf.writeUInt16BE(targetBytes.length, 0);
    bodyBuf = Buffer.concat([
      hdr,
      hasRaw32 ? raw32PubKey : Buffer.alloc(0),
      invLenBuf,
      invBytes,
      tgtLenBuf,
      targetBytes
    ]);
  } else {
    const jsonPayload = {
      v: 2,
      i: inviteToken,
      u: endpointUrl || undefined,
      d: !endpointUrl && sharedDir ? sharedDir : undefined,
      pem: otaPublicKeyPem || undefined
    };
    const deflated = zlib.deflateRawSync(Buffer.from(JSON.stringify(jsonPayload), 'utf8'), { level: 9 });
    bodyBuf = Buffer.concat([Buffer.from([0xa9, 0x02]), deflated]);
  }
  const checksum3 = crypto.createHash('sha256').update(bodyBuf).digest().subarray(0, 3);
  return `AGYCAR-${Buffer.concat([bodyBuf, checksum3]).toString('base64url')}`;
}

function decodeCarpoolPairingToken(rawToken) {
  const norm = normalizeRawPairingTokenString(rawToken);
  if (!norm) {
    throw new Error('配对码格式无效（请粘贴以 AGYCAR- 开头的完整配对码）');
  }
  const b64Part = norm.slice(7);
  if (!/^[A-Za-z0-9_-]{24,}$/.test(b64Part)) {
    throw new Error('配对码包含无效字符');
  }
  const fullBuf = Buffer.from(b64Part, 'base64url');
  if (fullBuf.length < 18) {
    throw new Error('配对码长度过短，请确认已复制完整');
  }

  const bodyBuf = fullBuf.subarray(0, fullBuf.length - 3);
  const actualChk = fullBuf.subarray(fullBuf.length - 3);
  const expectedChk = crypto.createHash('sha256').update(bodyBuf).digest().subarray(0, 3);
  if (!actualChk.equals(expectedChk)) {
    throw new Error('配对码完整性校验未通过（可能少复制了首尾字符或内容有误），请重新向管理员复制完整配对码');
  }

  let version = 1;
  let endpointUrl = '';
  let sharedDir = '';
  let inviteToken = '';
  let familyKey = '';
  let enrollCode = '';
  let otaPublicKeyPem = '';

  if (bodyBuf[0] === 0xa8 && bodyBuf[1] === 0x02) {
    version = 2;
    const flags = bodyBuf[2];
    const hasRaw32 = (flags & 1) === 1;
    const mode = (flags >> 1) & 0x03;
    const isInvHex = (flags & 8) === 8;
    let pos = 3;

    if (hasRaw32) {
      if (pos + 32 > bodyBuf.length) throw new Error('配对码公钥段损坏');
      const raw32 = bodyBuf.subarray(pos, pos + 32);
      pos += 32;
      const der = Buffer.concat([Buffer.from(ED25519_SPKI_DER_PREFIX_HEX, 'hex'), raw32]);
      otaPublicKeyPem = `-----BEGIN PUBLIC KEY-----\n${der.toString('base64')}\n-----END PUBLIC KEY-----`;
    }

    if (pos + 1 > bodyBuf.length) throw new Error('配对码邀请令牌段损坏');
    const iLen = bodyBuf[pos];
    pos += 1;
    if (pos + iLen + 2 > bodyBuf.length) throw new Error('配对码邀请令牌长度异常');
    const iSlice = bodyBuf.subarray(pos, pos + iLen);
    pos += iLen;
    inviteToken = isInvHex ? `inv_${iSlice.toString('hex')}` : iSlice.toString('utf8');

    const tLen = bodyBuf.readUInt16BE(pos);
    pos += 2;
    if (pos + tLen !== bodyBuf.length) throw new Error('配对码地址段长度不匹配');
    const targetStr = bodyBuf.subarray(pos, pos + tLen).toString('utf8').trim();
    if (mode === 0) {
      if (!/^[A-Za-z0-9_-]+$/.test(targetStr)) throw new Error('配对码云端部署 ID 无效');
      endpointUrl = `https://script.google.com/macros/s/${targetStr}/exec`;
    } else if (mode === 1) {
      endpointUrl = targetStr;
    } else {
      sharedDir = targetStr;
    }
  } else if (bodyBuf[0] === 0xa9 && bodyBuf[1] === 0x02) {
    version = 2;
    let obj = null;
    try {
      const rawJson = zlib.inflateRawSync(bodyBuf.subarray(2), { maxOutputLength: 16384 });
      obj = JSON.parse(rawJson.toString('utf8'));
    } catch (_) {
      throw new Error('配对码压缩数据损坏');
    }
    endpointUrl = String((obj && obj.u) || '').trim();
    sharedDir = String((obj && obj.d) || '').trim();
    inviteToken = String((obj && obj.i) || '').trim();
    otaPublicKeyPem = String((obj && obj.pem) || '').trim();
  } else if ((bodyBuf[0] === 0xa8 || bodyBuf[0] === 0xa9) && bodyBuf[1] === 0x01) {
    throw new Error('该旧版共享密钥配对码已停用，请联系家庭组管理员在「👥 成员」复制新版一次性 AGYCAR-... 配对码');
  } else {
    throw new Error('配对码版本不受支持，请先升级插件版本');
  }

  if (!endpointUrl && !sharedDir) {
    throw new Error('配对码缺少云端同步地址');
  }
  if (endpointUrl) {
    validateSafeCloudEndpointUrl(endpointUrl);
  }
  if (!inviteToken || inviteToken.length < 16) {
    throw new Error('配对码中的一次性邀请凭证无效');
  }

  return {
    version,
    syncMode: endpointUrl ? 'cloud_webhook' : 'shared_folder',
    endpointUrl,
    sharedDir,
    inviteToken,
    familyKey,
    enrollCode,
    otaPublicKeyPem
  };
}

function isPrivacySeatId(emailOrId) {
  return /^seat_[a-f0-9]{8,32}@privacy\.local$/i.test(String(emailOrId || '').trim());
}

function anonymizeHostnameForSlug(deviceSlug) {
  const clean = String(deviceSlug || '').replace(/^dev-/, '').replace(/[^a-zA-Z0-9]/g, '');
  return 'PC-' + (clean.slice(0, 6) || 'anon');
}

function hashEmailSha256(email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean) return '';
  return crypto.createHash('sha256').update(clean).digest('hex');
}

function maskEmailForLocalUi(email) {
  const clean = String(email || '').trim().toLowerCase();
  if (isPrivacySeatId(clean)) return '隐私哈希席位';
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0) return '';
  const user = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  const prefix = user.length <= 2 ? user.slice(0, 1) : user.slice(0, 2);
  return `${prefix}***@${domain}`;
}

function isNonSubscriptionAuthType(authType) {
  const t = String(authType || '').trim().toLowerCase();
  return (
    t === 'gemini-api-key' ||
    t === 'api-key' ||
    t === 'apikey' ||
    t === 'vertex-ai' ||
    t === 'vertex' ||
    t === 'compute-default-credentials'
  );
}

let _cachedNodeDatabaseSync = undefined;
function getNodeSqliteDatabaseSync() {
  if (_cachedNodeDatabaseSync !== undefined) return _cachedNodeDatabaseSync;
  const origEmitWarning = process.emitWarning;
  try {
    process.emitWarning = function (warning, ...args) {
      const msg = typeof warning === 'string' ? warning : (warning && warning.message) || '';
      if (/SQLite is an experimental feature/i.test(msg)) return;
      return origEmitWarning.call(process, warning, ...args);
    };
    const mod = require('node:sqlite');
    _cachedNodeDatabaseSync = (mod && mod.DatabaseSync) || null;
  } catch (_) {
    _cachedNodeDatabaseSync = null;
  } finally {
    process.emitWarning = origEmitWarning;
  }
  return _cachedNodeDatabaseSync;
}

const VSCDB_EMAIL_CACHE = new Map(); // dbPath -> { mtimeMs, email }

function extractEmailFromIdeStateJsonObj(key, parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  if (key === 'google.google-antigravity') {
    let storage = parsed['antigravity-storage'];
    if (typeof storage === 'string') {
      try {
        storage = JSON.parse(storage);
      } catch (_) {
        storage = null;
      }
    }
    const em2 =
      (storage &&
        (storage['agy.onboarding.lastLoginUsername'] ||
          storage['agy.auth.email'] ||
          storage.email ||
          storage.userEmail ||
          (storage.account && storage.account.email))) ||
      parsed['agy.onboarding.lastLoginUsername'] ||
      parsed['agy.auth.email'] ||
      parsed.email ||
      (parsed.account && parsed.account.email) ||
      '';
    if (isValidEmail(em2)) return String(em2).trim().toLowerCase();
  }
  const em1 =
    parsed.email ||
    parsed.userEmail ||
    (parsed.user && parsed.user.email) ||
    (parsed.account && parsed.account.email) ||
    '';
  return isValidEmail(em1) ? String(em1).trim().toLowerCase() : '';
}

function readEmailFromVscdbCached(dbPath) {
  try {
    if (!dbPath || !fs.existsSync(dbPath)) return { email: '', mtimeMs: 0 };
    const mtimeMs = Math.max(fs.statSync(dbPath).mtimeMs, statMtimeSafe(dbPath + '-wal'));
    const hit = VSCDB_EMAIL_CACHE.get(dbPath);
    if (hit && hit.mtimeMs === mtimeMs) {
      return { email: hit.email, mtimeMs };
    }
    let foundEmail = '';
    try {
      const DatabaseSync = getNodeSqliteDatabaseSync();
      if (DatabaseSync) {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const rows = db
            .prepare(
              "SELECT key, value FROM ItemTable WHERE key IN ('google.google-antigravity', 'antigravityAuthStatus', 'antigravity.userStatus', 'agy.onboarding.lastLoginUsername') LIMIT 6"
            )
            .all();
          const orderedKeys = [
            'google.google-antigravity',
            'antigravityAuthStatus',
            'antigravity.userStatus',
            'agy.onboarding.lastLoginUsername'
          ];
          const byKey = new Map();
          for (const r of rows || []) {
            if (r && r.key) byKey.set(String(r.key), r.value);
          }
          for (const k of orderedKeys) {
            if (!byKey.has(k)) continue;
            const rawVal = Buffer.isBuffer(byKey.get(k)) || byKey.get(k) instanceof Uint8Array
              ? Buffer.from(byKey.get(k)).toString('utf8').trim()
              : String(byKey.get(k) || '').trim();
            if (!rawVal) continue;
            if (isValidEmail(rawVal)) {
              foundEmail = rawVal.toLowerCase();
              break;
            }
            try {
              const parsed = JSON.parse(rawVal);
              const em = extractEmailFromIdeStateJsonObj(k, parsed);
              if (em) {
                foundEmail = em;
                break;
              }
            } catch (_) {}
          }
        } finally {
          db.close();
        }
      }
    } catch (_) {
      // Node < 22.5 无 node:sqlite 或数据库忙时优雅降级
    }
    if (VSCDB_EMAIL_CACHE.size > 16) VSCDB_EMAIL_CACHE.clear();
    VSCDB_EMAIL_CACHE.set(dbPath, { mtimeMs, email: foundEmail });
    return { email: foundEmail, mtimeMs };
  } catch (_) {
    return { email: '', mtimeMs: 0 };
  }
}

function decodeJwtEmailPayloadOnly(jwtStr) {
  if (typeof jwtStr !== 'string' || !jwtStr.includes('.')) return '';
  const parts = jwtStr.trim().split('.');
  if (parts.length < 2 || !parts[1]) return '';
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const em = (claims && claims.email) || '';
    return isValidEmail(em) ? String(em).trim().toLowerCase() : '';
  } catch (_) {
    return '';
  }
}

/**
 * 纯本地文件只读提取槽位目录内的 OAuth Token 关联邮箱（绝不提取/保存/传输任何令牌本身，绝不调用系统钥匙串）
 */
function readEmailFromSlotTokenFiles(appDataDir) {
  if (!appDataDir) return { email: '', mtimeMs: 0 };
  let best = { email: '', mtimeMs: 0 };
  for (const fname of ['antigravity-oauth-token', 'antigravity-oauth-token-unified', 'acp_token.json']) {
    const fp = path.join(appDataDir, fname);
    const mtimeMs = statMtimeSafe(fp);
    if (!mtimeMs) continue;
    const obj = readJsonCachedReadOnly(fp, null);
    if (!obj || typeof obj !== 'object') continue;
    const directEm =
      obj.email ||
      obj.userEmail ||
      (obj.user && obj.user.email) ||
      (obj.account && obj.account.email) ||
      decodeJwtEmailPayloadOnly(obj.id_token || obj.idToken || '');
    if (isValidEmail(directEm) && mtimeMs >= best.mtimeMs) {
      best = { email: String(directEm).trim().toLowerCase(), mtimeMs };
    }
  }
  return best;
}

function getDefaultAppStorageCandidates() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      path.join(appData, 'Antigravity', 'app_storage.json'),
      path.join(localAppData, 'Antigravity', 'app_storage.json')
    ];
  }
  if (process.platform === 'darwin') {
    return [path.join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json')];
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [path.join(xdg, 'Antigravity', 'app_storage.json')];
}

function getDefaultVscdbCandidates() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      path.join(appData, 'Antigravity', 'User', 'globalStorage', 'state.vscdb'),
      path.join(localAppData, 'Antigravity', 'User', 'globalStorage', 'state.vscdb')
    ];
  }
  if (process.platform === 'darwin') {
    return [
      path.join(home, 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb')
    ];
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [path.join(xdg, 'Antigravity', 'User', 'globalStorage', 'state.vscdb')];
}

function extractCliSettingsAuthInfo(settingsObj) {
  if (!settingsObj || typeof settingsObj !== 'object') return { authType: '', email: '' };
  const authType =
    settingsObj.selectedAuthType ||
    (settingsObj.auth && settingsObj.auth.type) ||
    (settingsObj.security && settingsObj.security.auth && settingsObj.security.auth.selectedType) ||
    '';
  const rawEmail =
    settingsObj.userEmail ||
    settingsObj.email ||
    (settingsObj.auth && (settingsObj.auth.email || settingsObj.auth.userEmail)) ||
    '';
  return {
    authType: String(authType || '').trim(),
    email: isValidEmail(rawEmail) ? String(rawEmail).trim().toLowerCase() : ''
  };
}

function getExpectedFamilyEmailHash(cfg) {
  if (!cfg) return '';
  const locHash = String(cfg.localAccountEmailHash || '').trim().toLowerCase();
  if (/^[a-f0-9]{64}$/.test(locHash)) return locHash;
  if (cfg.emailConfirmed && isValidEmail(cfg.memberEmail) && !isPrivacySeatId(cfg.memberEmail)) {
    return hashEmailSha256(cfg.memberEmail);
  }
  return '';
}

function isHostedSurface(surface) {
  return surface === 'orca' || surface === 't3code' || surface === 'acp';
}

function inferSurfaceFromPath(targetPath) {
  if (!targetPath) return { surface: '', appDir: '' };
  const norm = path.normalize(String(targetPath));
  const slash = norm.replace(/\\/g, '/');
  const lower = process.platform === 'linux' ? slash : slash.toLowerCase();

  const extractSlotAppDir = () => {
    const parts = norm.split(path.sep);
    const bIdx = parts.lastIndexOf('brain');
    if (bIdx > 0) return parts.slice(0, bIdx).join(path.sep);
    const cIdx = parts.lastIndexOf('conversations');
    if (cIdx > 0) return parts.slice(0, cIdx).join(path.sep);
    return '';
  };
  const slotDir = extractSlotAppDir();

  if (lower.includes('/.t3/') || lower.includes('/t3code/')) {
    return { surface: 't3code', appDir: slotDir };
  }
  if (
    lower.includes('/orca/') ||
    lower.includes('/agy-sessions/') ||
    /\/\.gemini\/sessions\/[a-f0-9]{32}(?:\/|$)/i.test(slash)
  ) {
    return { surface: 'orca', appDir: slotDir };
  }
  if (lower.includes('/antigravity-acp/')) {
    return { surface: 'acp', appDir: slotDir };
  }
  if (lower.includes('/antigravity-ide/')) {
    return { surface: 'ide', appDir: slotDir };
  }
  if (lower.includes('/antigravity-cli/') || lower.includes('/.cc-switch/agy/')) {
    return { surface: 'cli', appDir: slotDir };
  }
  if (lower.includes('/.gemini/antigravity/') || lower.endsWith('/.gemini/antigravity')) {
    return { surface: 'desktop', appDir: slotDir };
  }
  return { surface: '', appDir: slotDir };
}

/**
 * v5.3.0 三端 + 托管槽位独立验号引擎（彻底根治单轴 mtime 跨端串号问题）：
 * - Desktop 会话只看 Desktop app_storage.json（及来自 Desktop 路径的 Hook 载荷），绝不影响 CLI / IDE / Orca / T3 Code；
 * - IDE 会话只看 IDE state.vscdb（支持 Antigravity 2.x google.google-antigravity 与 1.x antigravityAuthStatus）；
 * - CLI / cc-switch / Orca / T3 Code / ACP 会话只看各自槽位目录内的 settings.json 与本地只读 token 文件；
 *   若某 CLI/托管槽位无明文邮箱文件且非 API Key 模式，则按策略计入家庭池（绝不被桌面端切备用号跨端免计或跨端绕过 auto_lock）。
 */
function detectSurfaceAccount(surface, slotAppDir, cfg, store = null, opts = {}) {
  const cleanSurface = surface || 'desktop';
  if (!cfg || !cfg.emailConfirmed || !isValidEmail(cfg.memberEmail)) {
    return {
      status: 'unbound',
      surface: cleanSurface,
      isNonFamilyExempt: false,
      source: 'unbound',
      sourceMtimeMs: 0,
      activeHashPrefix: '',
      localMaskedAccount: ''
    };
  }

  const expectedHash = getExpectedFamilyEmailHash(cfg);
  const customMeta = cfg.customAccountMeta && typeof cfg.customAccountMeta === 'object' ? cfg.customAccountMeta : null;
  const candidates = [];

  // 1) Hook 载荷邮箱：仅绑定到本次触发 Hook 的具体表面（surface），绝不跨表面污染！
  const hp = opts && opts.hookPayload;
  if (hp && typeof hp === 'object') {
    const hookEm =
      hp.userEmail ||
      hp.email ||
      hp.accountEmail ||
      (hp.user && hp.user.email) ||
      (hp.account && hp.account.email) ||
      '';
    if (isValidEmail(hookEm)) {
      const cleanEm = String(hookEm).trim().toLowerCase();
      const nowMs = Date.now();
      candidates.push({
        email: cleanEm,
        emailHash: hashEmailSha256(cleanEm),
        masked: maskEmailForLocalUi(cleanEm),
        source: `hook_${cleanSurface}`,
        mtimeMs: nowMs
      });
      if (store) {
        store.surfaceAccountObs =
          store.surfaceAccountObs && typeof store.surfaceAccountObs === 'object' ? store.surfaceAccountObs : {};
        store.surfaceAccountObs[cleanSurface] = {
          emailHash: hashEmailSha256(cleanEm),
          masked: maskEmailForLocalUi(cleanEm),
          observedAtMs: nowMs
        };
      }
    }
  } else if (
    store &&
    store.surfaceAccountObs &&
    store.surfaceAccountObs[cleanSurface] &&
    store.surfaceAccountObs[cleanSurface].emailHash
  ) {
    const obs = store.surfaceAccountObs[cleanSurface];
    candidates.push({
      email: '',
      emailHash: obs.emailHash,
      masked: obs.masked || '',
      source: `hook_${cleanSurface}`,
      mtimeMs: Number(obs.observedAtMs || 0)
    });
  }

  let slotApiKeyCandidate = null;

  if (cleanSurface === 'desktop') {
    const appStoragePaths =
      customMeta && customMeta.appStoragePath !== undefined
        ? [customMeta.appStoragePath].filter(Boolean)
        : getDefaultAppStorageCandidates();
    for (const p of appStoragePaths) {
      const mtimeMs = statMtimeSafe(p);
      if (!mtimeMs) continue;
      const obj = readJsonCachedReadOnly(p, null);
      if (!obj || typeof obj !== 'object') continue;
      const rawEm =
        obj['agy.auth.currentUserEmail'] ||
        obj['agy.auth.email'] ||
        obj['agy.user.email'] ||
        obj['agy.onboarding.lastLoginUsername'] ||
        obj.userEmail ||
        obj.email ||
        '';
      if (isValidEmail(rawEm)) {
        const cleanEm = String(rawEm).trim().toLowerCase();
        candidates.push({
          email: cleanEm,
          emailHash: hashEmailSha256(cleanEm),
          masked: maskEmailForLocalUi(cleanEm),
          source: 'app_storage',
          mtimeMs
        });
      }
    }
  } else if (cleanSurface === 'ide') {
    const vscdbPaths =
      customMeta && customMeta.vscdbPath !== undefined
        ? [customMeta.vscdbPath].filter(Boolean)
        : getDefaultVscdbCandidates();
    for (const dbP of vscdbPaths) {
      const res = readEmailFromVscdbCached(dbP);
      if (res.email && isValidEmail(res.email)) {
        candidates.push({
          email: res.email,
          emailHash: hashEmailSha256(res.email),
          masked: maskEmailForLocalUi(res.email),
          source: 'ide_state_db',
          mtimeMs: res.mtimeMs
        });
      }
    }
  } else {
    // 'cli' | 'orca' | 't3code' | 'acp'：仅读取该具体槽位/端自己的配置文件，绝不读取 Desktop app_storage 或 IDE vscdb！
    const settingsPaths = [];
    if (slotAppDir) {
      settingsPaths.push(path.join(slotAppDir, 'settings.json'));
    } else if (cleanSurface === 'cli') {
      if (customMeta && customMeta.cliSettingsPath !== undefined) {
        if (customMeta.cliSettingsPath) settingsPaths.push(customMeta.cliSettingsPath);
      } else {
        settingsPaths.push(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json'));
      }
    }
    for (const sp of settingsPaths) {
      const mtimeMs = statMtimeSafe(sp);
      if (!mtimeMs) continue;
      const sObj = readJsonCachedReadOnly(sp, null);
      const info = extractCliSettingsAuthInfo(sObj);
      if (isNonSubscriptionAuthType(info.authType)) {
        slotApiKeyCandidate = { authType: info.authType, mtimeMs, source: `${cleanSurface}_settings` };
      } else if (info.email) {
        candidates.push({
          email: info.email,
          emailHash: hashEmailSha256(info.email),
          masked: maskEmailForLocalUi(info.email),
          source: `${cleanSurface}_settings`,
          mtimeMs
        });
      }
    }
    const effSlotDir =
      slotAppDir ||
      (cleanSurface === 'cli' && (!customMeta || customMeta.cliSettingsPath === undefined)
        ? path.join(os.homedir(), '.gemini', 'antigravity-cli')
        : '');
    if (effSlotDir) {
      const tokRes = readEmailFromSlotTokenFiles(effSlotDir);
      if (tokRes.email) {
        candidates.push({
          email: tokRes.email,
          emailHash: hashEmailSha256(tokRes.email),
          masked: maskEmailForLocalUi(tokRes.email),
          source: `${cleanSurface}_token_file`,
          mtimeMs: tokRes.mtimeMs
        });
      }
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => Number(b.mtimeMs || 0) - Number(a.mtimeMs || 0));
    const best = candidates[0];
    if (slotApiKeyCandidate && slotApiKeyCandidate.mtimeMs > best.mtimeMs) {
      return {
        status: 'api_key',
        surface: cleanSurface,
        isNonFamilyExempt: true,
        source: slotApiKeyCandidate.source,
        sourceMtimeMs: slotApiKeyCandidate.mtimeMs,
        activeHashPrefix: 'apikey',
        localMaskedAccount: `API Key (${slotApiKeyCandidate.authType})`
      };
    }
    // 隐私哈希席位若尚未在本地锁定家庭号哈希，不可借任何本地账号逃单免计
    if (!expectedHash) {
      return {
        status: 'unverified',
        surface: cleanSurface,
        isNonFamilyExempt: false,
        detectedEmailHash: best.emailHash,
        source: best.source,
        sourceMtimeMs: best.mtimeMs,
        activeHashPrefix: best.emailHash.slice(0, 12),
        localMaskedAccount: ''
      };
    }
    if (best.emailHash === expectedHash) {
      return {
        status: 'verified',
        surface: cleanSurface,
        isNonFamilyExempt: false,
        source: best.source,
        sourceMtimeMs: best.mtimeMs,
        activeHashPrefix: best.emailHash.slice(0, 12),
        localMaskedAccount: ''
      };
    }
    return {
      status: 'mismatch',
      surface: cleanSurface,
      isNonFamilyExempt: true,
      source: best.source,
      sourceMtimeMs: best.mtimeMs,
      activeHashPrefix: best.emailHash.slice(0, 12),
      localMaskedAccount: best.masked
    };
  }

  if (slotApiKeyCandidate) {
    return {
      status: 'api_key',
      surface: cleanSurface,
      isNonFamilyExempt: true,
      source: slotApiKeyCandidate.source,
      sourceMtimeMs: slotApiKeyCandidate.mtimeMs,
      activeHashPrefix: 'apikey',
      localMaskedAccount: `API Key (${slotApiKeyCandidate.authType})`
    };
  }

  // 托管客户端 (Orca / T3 Code / ACP) 若槽位内无显式邮箱文件且管理员显式设为 'verified_only'，则跳过未核验槽位；默认 'trust_count' 照常计入防换壳漏算
  const hostedVerifiedOnly =
    isHostedSurface(cleanSurface) && cfg.policy && cfg.policy.hostedClientMode === 'verified_only';
  if (hostedVerifiedOnly) {
    return {
      status: 'unverified_hosted_skipped',
      surface: cleanSurface,
      isNonFamilyExempt: true,
      source: `${cleanSurface}_unverified`,
      sourceMtimeMs: 0,
      activeHashPrefix: 'hosted_skip',
      localMaskedAccount: `${cleanSurface} (未核验槽位)`
    };
  }

  return {
    status: 'unverified',
    surface: cleanSurface,
    isNonFamilyExempt: false,
    source: 'none',
    sourceMtimeMs: 0,
    activeHashPrefix: '',
    localMaskedAccount: ''
  };
}

/**
 * 100% 合规只读检测当前本机 Antigravity 登录账号状态（绝不触碰系统钥匙串或 OAuth Token）：
 * - 当传入 opts.transcriptPath 或 opts.surface 时（例如 Hook 拦截或分端扫描），严格按该具体表面独立验号，互不串号；
 * - 当不指定表面（例如打开侧边栏总看板展示本机状态胶囊）时，优先返回当前桌面/IDE/CLI 中明确匹配家庭号的端或最近活跃端，并附带 surfaces 分端明细。
 */
function detectLocalActiveAccount(cfg, store = null, opts = {}) {
  if (!cfg || !cfg.emailConfirmed || !isValidEmail(cfg.memberEmail)) {
    return {
      status: 'unbound',
      isNonFamilyExempt: false,
      source: 'unbound',
      sourceMtimeMs: 0,
      activeHashPrefix: '',
      localMaskedAccount: ''
    };
  }

  if (opts && (opts.transcriptPath || opts.surface)) {
    const inf = opts.surface
      ? { surface: opts.surface, appDir: opts.slotAppDir || '' }
      : inferSurfaceFromPath(opts.transcriptPath);
    if (inf.surface) {
      return detectSurfaceAccount(inf.surface, inf.appDir, cfg, store, opts);
    }
  }

  const dRes = detectSurfaceAccount('desktop', '', cfg, store, opts);
  const iRes = detectSurfaceAccount('ide', '', cfg, store, {});
  const cRes = detectSurfaceAccount('cli', '', cfg, store, {});
  const surfaces = {
    desktop: dRes.status,
    ide: iRes.status,
    cli: cRes.status
  };

  // UI 面板自身运行在 Desktop 或 IDE 宿主中：综合判定本机上报状态时，只要任一有明确凭据的官方端处于 verified 且最新，或按有凭据的端排序
  const explicit = [dRes, iRes, cRes].filter((r) => r.status !== 'unverified');
  if (explicit.length > 0) {
    explicit.sort((a, b) => Number(b.sourceMtimeMs || 0) - Number(a.sourceMtimeMs || 0));
    return Object.assign({}, explicit[0], { surfaces });
  }
  return Object.assign({}, dRes, { surfaces });
}

/**
 * 检查某个特定会话路径所属端或槽位是否处于自费 API Key / 非家庭组账号免计状态
 */
function checkTranscriptProfileExemption(targetOrBrainPath, cfg, store = null, hookPayload = null) {
  if (!targetOrBrainPath || !cfg || !cfg.emailConfirmed || !isValidEmail(cfg.memberEmail)) return '';
  const inf = inferSurfaceFromPath(targetOrBrainPath);
  if (inf.surface) {
    const surfDet = detectSurfaceAccount(inf.surface, inf.appDir, cfg, store, { hookPayload });
    if (surfDet.isNonFamilyExempt) {
      return surfDet.status === 'api_key' ? 'api_key' : 'mismatch';
    }
    return '';
  }
  const norm = path.normalize(targetOrBrainPath);
  const parts = norm.split(path.sep);
  const brainIdx = parts.lastIndexOf('brain');
  if (brainIdx <= 0) return '';
  const parentDir = parts.slice(0, brainIdx).join(path.sep);
  const settingsPath = path.join(parentDir, 'settings.json');
  const mtimeMs = statMtimeSafe(settingsPath);
  if (!mtimeMs) return '';
  const sObj = readJsonCachedReadOnly(settingsPath, null);
  const info = extractCliSettingsAuthInfo(sObj);
  if (isNonSubscriptionAuthType(info.authType)) return 'api_key';
  const expectedHash = getExpectedFamilyEmailHash(cfg);
  if (info.email && expectedHash && hashEmailSha256(info.email) !== expectedHash) return 'mismatch';
  return '';
}

function syncStoreAccountSwitchState(store, det) {
  const prev = (store && store.accountSwitchState) || {};
  let mismatchSinceMs = 0;
  if (det.isNonFamilyExempt) {
    if (
      prev.isNonFamilyExempt &&
      prev.status === det.status &&
      (prev.activeHashPrefix || '') === (det.activeHashPrefix || '') &&
      Number(prev.mismatchSinceMs || 0) > 0
    ) {
      mismatchSinceMs = Number(prev.mismatchSinceMs);
    } else {
      const nowMs = Date.now();
      mismatchSinceMs = det.sourceMtimeMs > 0 ? Math.min(nowMs, det.sourceMtimeMs) : nowMs;
    }
  }
  const next = {
    status: det.status,
    isNonFamilyExempt: Boolean(det.isNonFamilyExempt),
    source: det.source || '',
    activeHashPrefix: det.activeHashPrefix || '',
    localMaskedAccount: det.localMaskedAccount || '',
    mismatchSinceMs,
    updatedAtMs: Date.now()
  };
  const changed =
    prev.status !== next.status ||
    (prev.activeHashPrefix || '') !== next.activeHashPrefix ||
    Number(prev.mismatchSinceMs || 0) !== next.mismatchSinceMs;
  if (store) {
    store.accountSwitchState = next;
  }
  return { state: next, changed };
}

/**
 * ======================== 模型池分类 & 官方 API 等效美元计价表 ========================
 */
function classifyModelPool(modelName) {
  const m = String(modelName || '').toLowerCase();
  if (/claude|opus|sonnet|haiku|fable|gpt-|o1-|o3-|o4-|chatgpt|deepseek|kimi|qwen|3p/.test(m)) {
    return '3p';
  }
  return 'gemini';
}

const DEC_2026_SEC = 1796083200; // 2026-12-01T00:00:00Z
const JAN_2027_SEC = 1798761600; // 2027-01-01T00:00:00Z
const MODEL_RATES_CACHE = new Map();

function getModelRatesPerMillion(modelName, tsSec = Math.floor(Date.now() / 1000)) {
  const era = tsSec >= JAN_2027_SEC ? 2 : tsSec >= DEC_2026_SEC ? 1 : 0;
  const cacheKey = `${modelName}|${era}`;
  const hit = MODEL_RATES_CACHE.get(cacheKey);
  if (hit) return hit;

  const m = String(modelName || '').toLowerCase();
  let res;

  if (m.includes('fable')) {
    res = { pool: '3p', rates: [10.0, 50.0, 0.25, 12.5], priced: true };
  } else if (m.includes('opus-5') || m.includes('opus-5.5') || m.includes('opus-5-5')) {
    res = { pool: '3p', rates: [4.0, 20.0, 0.2, 5.0], priced: true };
  } else if (m.includes('opus')) {
    res = { pool: '3p', rates: [5.0, 25.0, 0.5, 6.25], priced: true };
  } else if (m.includes('sonnet-5') || m.includes('sonnet-5.5') || m.includes('sonnet-5-5')) {
    res = { pool: '3p', rates: [2.0, 10.0, 0.1, 2.5], priced: true };
  } else if (m.includes('sonnet')) {
    res = { pool: '3p', rates: [3.0, 15.0, 0.3, 3.75], priced: true };
  } else if (m.includes('haiku')) {
    res = { pool: '3p', rates: [1.0, 5.0, 0.1, 1.25], priced: true };
  } else if (classifyModelPool(m) === '3p') {
    res = { pool: '3p', rates: [3.0, 15.0, 0.3, 3.75], priced: false };
  } else if (m.includes('flash') || m.includes('hydrogen') || m.includes('lite')) {
    const isTieredOr2027 = m.includes('tiered') || era === 2;
    res = {
      pool: 'gemini',
      rates: isTieredOr2027 ? [1.5, 7.5, 0.15, 1.5] : [0.75, 3.75, 0.075, 0.75],
      priced: true
    };
  } else if (m.includes('neon')) {
    res = { pool: 'gemini', rates: [4.0, 20.0, 0.2, 4.0], priced: true };
  } else if (m.includes('carbon')) {
    // 经 7 个完整官方 5h 周期回归校准：Carbon 基础权重 [20, 80, 0.25, 20]，且单步上下文 > 200K 时输入/缓存遵循 Google 官方 2x 长上下文阶梯倍率
    const isDec2026Plus = era >= 1 || m.includes('tiered');
    res = {
      pool: 'gemini',
      rates: isDec2026Plus ? [20.0, 80.0, 0.25, 20.0] : [10.0, 40.0, 0.125, 10.0],
      longCtxMult: 2.0,
      priced: true
    };
  } else if (m.includes('argon') || m.includes('pro')) {
    const isDec2026Plus = era >= 1 || m.includes('tiered');
    res = {
      pool: 'gemini',
      rates: isDec2026Plus ? [4.0, 20.0, 0.2, 4.0] : [2.0, 10.0, 0.1, 2.0],
      priced: true
    };
  } else if (m.includes('helium')) {
    res = { pool: 'gemini', rates: [2.0, 10.0, 0.2, 2.0], priced: true };
  } else {
    res = { pool: 'gemini', rates: [2.0, 10.0, 0.1, 2.0], priced: false };
  }

  if (MODEL_RATES_CACHE.size < 256) MODEL_RATES_CACHE.set(cacheKey, res);
  return res;
}

/**
 * 计算单条事件或 15 分钟聚合桶的微美元价值 ($1 = 1,000,000 microUsd)
 * ev = [0:id, 1:tsSec, 2:model, 3:inputTok, 4:cacheReadTok, 5:outputTok, 6:cacheWriteTok, 7?:invocations]
 */
function computeEventMicroUsd(ev) {
  const tsSec = Number(ev[1] || 0);
  const model = String(ev[2] || 'unknown');
  const inTok = Number(ev[3] || 0);
  const cacheReadTok = Number(ev[4] || 0);
  const outTok = Number(ev[5] || 0);
  const cacheWriteTok = Number(ev[6] || 0);
  const invCount = Math.max(1, Math.floor(Number(ev[7]) || 1));
  const rateObj = getModelRatesPerMillion(model, tsSec);
  const { pool, rates } = rateObj;
  const isLongCtx = Boolean(rateObj.longCtxMult && (inTok + cacheReadTok) / invCount > 200_000);
  const inMult = isLongCtx ? rateObj.longCtxMult : 1.0;
  const usd =
    (inTok * rates[0] * inMult +
      outTok * rates[1] +
      cacheReadTok * rates[2] * inMult +
      cacheWriteTok * rates[3] * inMult) /
    1_000_000;
  return {
    pool,
    microUsd: Math.round(usd * 1_000_000)
  };
}

function generateMachineFallbackId(deviceSalt = '') {
  const saltStr = String(deviceSalt || '').trim();
  if (!saltStr && cachedMachineInfo) return cachedMachineInfo;
  const host = os.hostname() || 'pc';
  const seed = saltStr ? `${host}|${process.platform}|${saltStr}` : `${host}|${process.platform}`;
  const shortHash = crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 10);
  const info = {
    // 使用机器信息与本机随机盐单向散列生成匿名设备标识，退组/切组时自动轮换随机盐以阻断跨家庭组追踪关联
    deviceSlug: `dev-${shortHash}`,
    osUsername: '本地设备',
    hostname: host,
    platform: process.platform
  };
  if (!saltStr) cachedMachineInfo = info;
  return info;
}

function anonymizeConversationId(rawConvId, hmacSecret) {
  const secret = hmacSecret || 'agy-family-default-hmac';
  return (
    'h_' +
    crypto
      .createHmac('sha256', secret)
      .update(String(rawConvId || ''))
      .digest('hex')
      .slice(0, 14)
  );
}

/**
 * 异步非阻塞系统代理检测（内存缓存 5 分钟，绝不阻塞 MCP UI 秒开）
 */
let cachedProxyCheckMs = 0;
let cachedSystemProxy = '';

async function detectSystemProxyAsync() {
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    '';
  if (envProxy) return envProxy.trim();

  if (Date.now() - cachedProxyCheckMs < 5 * 60 * 1000) {
    return cachedSystemProxy;
  }
  cachedProxyCheckMs = Date.now();
  cachedSystemProxy = '';

  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'reg.exe',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { timeout: 1500, windowsHide: true }
      );
      const out = String(stdout || '');
      const enableMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/);
      const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/);
      if (enableMatch && parseInt(enableMatch[1], 16) === 1 && serverMatch) {
        let srv = serverMatch[1].trim();
        const httpsPart = srv.split(';').find((s) => s.startsWith('https='));
        if (httpsPart) srv = httpsPart.slice(6);
        else if (srv.includes('=')) srv = srv.split('=')[1].split(';')[0];
        if (srv && !srv.startsWith('http://') && !srv.startsWith('https://') && !srv.startsWith('socks')) {
          srv = `http://${srv}`;
        }
        cachedSystemProxy = srv;
      }
    } catch (_) {}
  } else if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('scutil', ['--proxy'], { timeout: 1500 });
      const out = String(stdout || '');
      const en = out.match(/HTTPSEnable\s*:\s*(\d+)/);
      const host = out.match(/HTTPSProxy\s*:\s*([^\s]+)/);
      const port = out.match(/HTTPSPort\s*:\s*(\d+)/);
      if (en && en[1] === '1' && host && port) {
        cachedSystemProxy = `http://${host[1]}:${port[1]}`;
      }
    } catch (_) {}
  }

  return cachedSystemProxy;
}

/**
 * 异步非阻塞 curl 调用（后台同步期间绝不卡死 Node.js 主事件循环！）
 */
async function postViaCurlAsync(url, bodyStr, proxy, timeoutMs, contentType = 'text/plain;charset=utf-8') {
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const tmpPayloadFile = path.join(
    os.tmpdir(),
    `agy-fam-req-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1000)}.json`
  );
  try {
    await fs.promises.writeFile(tmpPayloadFile, bodyStr, { encoding: 'utf8', mode: 0o600 });
    const maxSec = Math.max(8, Math.ceil(timeoutMs / 1000));
    const curlArgs = [
      '-sS',
      '-L',
      '--max-time',
      String(maxSec),
      '-H',
      `Content-Type: ${contentType}`,
      '-H',
      'Accept: application/json',
      '--data-binary',
      `@${tmpPayloadFile}`
    ];
    if (/^https:\/\//i.test(String(url || ''))) {
      curlArgs.unshift('--proto', '=https', '--proto-redir', '=https');
    }
    if (proxy) {
      curlArgs.push('-x', proxy);
    }
    curlArgs.push(url);
    const { stdout } = await execFileAsync(curlBin, curlArgs, {
      timeout: (maxSec + 3) * 1000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    });
    return { status: 200, text: String(stdout || '') };
  } finally {
    try {
      if (fs.existsSync(tmpPayloadFile)) fs.unlinkSync(tmpPayloadFile);
    } catch (_) {}
  }
}

async function postJsonResilient(url, payloadObj, timeoutMs = 22000, opts = {}) {
  const bodyStr = JSON.stringify(payloadObj);
  const urlStr = String(url || '');
  const isLocalhost = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(urlStr);
  if (!isLocalhost && !/^https:\/\//i.test(urlStr)) {
    throw new Error('安全保护：拒绝向非 HTTPS 远端地址发送家庭组数据或凭证');
  }
  const isGasEndpoint = /script\.google\.com|googleusercontent\.com/i.test(urlStr);
  const contentType =
    (opts && opts.contentType) ||
    (isGasEndpoint ? 'text/plain;charset=utf-8' : 'application/json; charset=utf-8');
  const proxy = isLocalhost ? '' : await detectSystemProxyAsync();

  if (proxy) {
    try {
      return await postViaCurlAsync(url, bodyStr, proxy, timeoutMs, contentType);
    } catch (_) {
      // 代理端口未响应时自动回退直连 fetch
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        Accept: 'application/json'
      },
      body: bodyStr,
      redirect: 'follow',
      signal: controller.signal
    });
    const text = await res.text();
    return { status: res.status, text };
  } catch (fetchErr) {
    try {
      return await postViaCurlAsync(url, bodyStr, '', timeoutMs, contentType);
    } catch (_) {
      const targetLabel = urlStr.includes('api.telegram.org')
        ? 'Telegram 机器人接口'
        : isGasEndpoint
        ? 'Google Drive'
        : '远端接口';
      const msg =
        fetchErr && fetchErr.name === 'AbortError'
          ? `连接 ${targetLabel} 超时 (${Math.round(timeoutMs / 1000)}秒)，请检查网络或代理连接`
          : fetchErr && fetchErr.message
          ? fetchErr.message
          : String(fetchErr);
      throw new Error(msg);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function getViaCurlAsync(url, proxy, timeoutMs) {
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const maxSec = Math.max(5, Math.ceil(timeoutMs / 1000));
  const curlArgs = ['-sS', '-L', '-f', '--max-time', String(maxSec), '-H', 'Cache-Control: no-cache'];
  if (/^https:\/\//i.test(String(url || ''))) {
    curlArgs.unshift('--proto', '=https', '--proto-redir', '=https');
  }
  if (proxy) {
    curlArgs.push('-x', proxy);
  }
  curlArgs.push(url);
  const { stdout } = await execFileAsync(curlBin, curlArgs, {
    timeout: (maxSec + 3) * 1000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true
  });
  return { status: 200, text: String(stdout || '') };
}

async function getTextResilient(url, timeoutMs = 15000) {
  if (/^file:\/\//i.test(url)) {
    if (process.env.AGY_FAMILY_ALLOW_LOCAL_HTTP !== '1') {
      throw new Error('安全保护：生产环境禁止通过 file:// 读取上游源');
    }
    const cleanFileUrl = String(url).split('?')[0];
    const fsPath = urlMod.fileURLToPath(cleanFileUrl);
    return { status: 200, text: fs.readFileSync(fsPath, 'utf8') };
  }
  if (!/^https:\/\//i.test(String(url || ''))) {
    throw new Error('安全保护：上游拉取仅允许加密 HTTPS 地址');
  }

  const proxy = await detectSystemProxyAsync();
  if (proxy) {
    try {
      return await getViaCurlAsync(url, proxy, timeoutMs);
    } catch (_) {
      // 代理端口未响应时回退直连 fetch
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'Cache-Control': 'no-cache',
        Accept: 'application/json, text/plain, */*'
      },
      redirect: 'follow',
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const text = await res.text();
    return { status: res.status, text };
  } catch (fetchErr) {
    try {
      return await getViaCurlAsync(url, '', timeoutMs);
    } catch (_) {
      const msg =
        fetchErr && fetchErr.name === 'AbortError'
          ? `连接 GitHub 上游超时 (${Math.round(timeoutMs / 1000)}秒)，请检查网络或代理设置`
          : fetchErr && fetchErr.message
          ? fetchErr.message
          : String(fetchErr);
      throw new Error(msg);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function execAgyCliCrossPlatform(binPath, args, execOpts) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(binPath || ''))) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const safeBin = String(binPath).replace(/"/g, '');
    const safeArgs = (args || [])
      .map((a) => {
        const s = String(a || '');
        return /^[A-Za-z0-9_./:-]+$/.test(s) ? s : `"${s.replace(/"/g, '')}"`;
      })
      .join(' ');
    return execFileAsync(comspec, ['/d', '/s', '/c', `""${safeBin}" ${safeArgs}"`], Object.assign({}, execOpts, {
      windowsVerbatimArguments: true
    }));
  }
  return execFileAsync(binPath, args, execOpts);
}

async function findAgyBinaryAsync(explicitPath) {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  if (cachedAgyBin !== undefined) return cachedAgyBin;

  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe'),
          path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity-cli', 'agy.exe'),
          path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'bin', 'agy.cmd'),
          path.join(process.env.APPDATA || '', 'npm', 'agy.cmd'),
          path.join(os.homedir(), 'scoop', 'shims', 'agy.exe'),
          path.join(os.homedir(), '.local', 'bin', 'agy.exe'),
          path.join(os.homedir(), '.antigravity', 'bin', 'agy.exe'),
          'agy.exe',
          'agy.cmd',
          'agy'
        ]
      : [
          'agy',
          '/usr/local/bin/agy',
          '/opt/homebrew/bin/agy',
          path.join(os.homedir(), '.local', 'bin', 'agy'),
          path.join(os.homedir(), '.antigravity', 'bin', 'agy')
        ];

  for (const bin of candidates) {
    if (!bin) continue;
    if (path.isAbsolute(bin) && !fs.existsSync(bin)) continue;
    try {
      await execAgyCliCrossPlatform(bin, ['--version'], {
        timeout: 2200,
        windowsHide: true
      });
      cachedAgyBin = bin;
      return bin;
    } catch (_) {}
  }
  cachedAgyBin = null;
  return null;
}

/**
 * 异步非阻塞调用官方 CLI `agy --print /usage --output-format json`（100% 合规，绝不提取系统钥匙串 OAuth 令牌）
 */
async function tryPollAgyCliUsageAsync(explicitCliPath) {
  const agyBin = await findAgyBinaryAsync(explicitCliPath);
  if (!agyBin) {
    return { available: false, reason: 'agy_cli_not_installed' };
  }

  const cleanEnv = Object.assign({}, process.env);
  delete cleanEnv.GEMINI_API_KEY;
  delete cleanEnv.GOOGLE_GEMINI_BASE_URL;

  const tryCommands = [
    ['--print', '/usage', '--output-format', 'json'],
    ['usage', '--json']
  ];

  let raw = '';
  let lastErr = '';
  for (const args of tryCommands) {
    try {
      const { stdout } = await execAgyCliCrossPlatform(agyBin, args, {
        env: cleanEnv,
        timeout: 12000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      });
      raw = String(stdout || '').trim();
      if (raw && raw.search(/[\[{]/) >= 0) break;
    } catch (e) {
      lastErr = e && e.message ? e.message.slice(0, 120) : 'cli_exec_error';
    }
  }

  if (!raw) {
    return { available: true, parsed: false, reason: lastErr || 'empty_output' };
  }

  try {
    const jsonStart = raw.search(/[\[{]/);
    if (jsonStart < 0) return { available: true, parsed: false, reason: 'non_json_output' };
    const data = JSON.parse(raw.slice(jsonStart));

    const nowMs = Date.now();
    const bucketsMap = {};

    const recordBucket = (rawId, remFracOrPct, isFraction, resetIso, resetInSec) => {
      const id = String(rawId || '').toLowerCase();
      let canonicalId = '';
      if (id === 'gemini-5h' || (/gemini/.test(id) && /5h|hour|five/.test(id))) canonicalId = 'gemini-5h';
      else if (id === 'gemini-weekly' || (/gemini/.test(id) && /week|7d/.test(id))) canonicalId = 'gemini-weekly';
      else if (id === '3p-5h' || (/3p|claude|partner|third/.test(id) && /5h|hour|five/.test(id))) canonicalId = '3p-5h';
      else if (id === '3p-weekly' || (/3p|claude|partner|third/.test(id) && /week|7d/.test(id))) canonicalId = '3p-weekly';

      let resetMs = null;
      if (resetIso) {
        const t = Date.parse(String(resetIso));
        if (!Number.isNaN(t) && t > nowMs) resetMs = t;
      }
      if (!resetMs && resetInSec !== undefined && !Number.isNaN(Number(resetInSec)) && Number(resetInSec) > 0) {
        resetMs = nowMs + Number(resetInSec) * 1000;
      }

      if (!canonicalId && resetMs) {
        const diffH = (resetMs - nowMs) / 3600000;
        const is3p = /3p|claude|partner/.test(id);
        if (diffH <= 5.2) canonicalId = is3p ? '3p-5h' : 'gemini-5h';
        else canonicalId = is3p ? '3p-weekly' : 'gemini-weekly';
      }
      if (!canonicalId) return;

      let remPct = null;
      if (remFracOrPct !== undefined && remFracOrPct !== null && Number.isFinite(Number(remFracOrPct))) {
        const val = Number(remFracOrPct);
        remPct = isFraction ? val * 100 : val;
        if (remPct < 0 || remPct > 100) return;
        remPct = Math.round(remPct * 1000) / 1000;
      }
      if (remPct === null && !resetMs) return;

      bucketsMap[canonicalId] = {
        id: canonicalId,
        label: canonicalId,
        remainingPct: remPct,
        usedPct: remPct !== null ? Math.round((100 - remPct) * 1000) / 1000 : null,
        resetMs
      };
    };

    const groups =
      data && data.command && data.command.data && Array.isArray(data.command.data.groups)
        ? data.command.data.groups
        : [];
    for (const g of groups) {
      for (const b of (g && g.buckets) || []) {
        if (!b || typeof b !== 'object') continue;
        recordBucket(b.id || b.name, b.remaining_fraction, true, b.reset_time, b.reset_in_seconds);
      }
    }

    if (Object.keys(bucketsMap).length === 0) {
      const walk = (node, hint = '') => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          node.forEach((it, idx) => walk(it, `${hint}[${idx}]`));
          return;
        }
        if (
          node.remaining_fraction !== undefined ||
          node.remaining_percentage !== undefined ||
          node.reset_time !== undefined
        ) {
          const hasFrac = node.remaining_fraction !== undefined;
          recordBucket(
            node.id || node.name || hint,
            hasFrac ? node.remaining_fraction : node.remaining_percentage,
            hasFrac,
            node.reset_time || node.resetTime,
            node.reset_in_seconds ?? node.resetInSeconds
          );
        }
        for (const [k, v] of Object.entries(node)) {
          if (v && typeof v === 'object') walk(v, k);
        }
      };
      walk(data);
    }

    const buckets = Object.values(bucketsMap);
    if (buckets.length === 0) {
      return { available: true, parsed: false, reason: 'no_known_buckets' };
    }

    return {
      available: true,
      parsed: true,
      observedAtMs: nowMs,
      gemini5h: bucketsMap['gemini-5h'] || null,
      geminiWeekly: bucketsMap['gemini-weekly'] || null,
      p35h: bucketsMap['3p-5h'] || null,
      p3Weekly: bucketsMap['3p-weekly'] || null,
      buckets
    };
  } catch (err) {
    return {
      available: true,
      parsed: false,
      reason: err && err.message ? err.message.slice(0, 120) : 'json_parse_failed'
    };
  }
}

function detectEmailCandidate(fast = false) {
  const envEmail = (process.env.MEMBER_EMAIL || process.env.ANTIGRAVITY_USER_EMAIL || '').trim();
  if (isValidEmail(envEmail)) {
    return { email: envEmail.toLowerCase(), confirmedByEnv: true, source: 'plugin_variable' };
  }
  // 优先从本机 Antigravity 非机密 UI 登录状态文件读取当前登录邮箱候选（比 git 全局邮箱更贴合真实家庭号）
  for (const p of getDefaultAppStorageCandidates()) {
    const mtimeMs = statMtimeSafe(p);
    if (!mtimeMs) continue;
    const obj = readJsonCachedReadOnly(p, null);
    if (!obj || typeof obj !== 'object') continue;
    const rawEm =
      obj['agy.auth.currentUserEmail'] ||
      obj['agy.auth.email'] ||
      obj['agy.user.email'] ||
      obj['agy.onboarding.lastLoginUsername'] ||
      obj.userEmail ||
      obj.email ||
      '';
    if (isValidEmail(rawEm)) {
      return { email: String(rawEm).trim().toLowerCase(), confirmedByEnv: false, source: 'app_storage' };
    }
  }
  if (cachedGitEmailResult) return cachedGitEmailResult;
  if (fast) return { email: '', confirmedByEnv: false, source: 'none' };
  try {
    const out = execFileSync('git', ['config', '--global', 'user.email'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000,
      windowsHide: true
    })
      .toString('utf8')
      .trim();
    if (isValidEmail(out)) {
      cachedGitEmailResult = { email: out.toLowerCase(), confirmedByEnv: false, source: 'git_config' };
      return cachedGitEmailResult;
    }
  } catch (_) {}
  cachedGitEmailResult = { email: '', confirmedByEnv: false, source: 'none' };
  return cachedGitEmailResult;
}

function detectGoogleDriveSharedDir() {
  const home = os.homedir();
  const candidates = [];
  if (process.platform === 'win32') {
    for (const drive of ['G', 'H', 'D', 'E', 'F']) {
      candidates.push(`${drive}:\\My Drive\\Antigravity-Family-Usage`);
      candidates.push(`${drive}:\\我的云端硬盘\\Antigravity-Family-Usage`);
    }
  } else if (process.platform === 'darwin') {
    const cloudStorage = path.join(home, 'Library', 'CloudStorage');
    if (fs.existsSync(cloudStorage)) {
      try {
        for (const entry of fs.readdirSync(cloudStorage)) {
          if (entry.startsWith('GoogleDrive')) {
            candidates.push(path.join(cloudStorage, entry, 'My Drive', 'Antigravity-Family-Usage'));
            candidates.push(path.join(cloudStorage, entry, '我的云端硬盘', 'Antigravity-Family-Usage'));
          }
        }
      } catch (_) {}
    }
  }
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
    } catch (_) {}
  }
  return '';
}

function loadConfig(dataDir, cliEmailArg = '', opts = {}) {
  const fast = Boolean(opts && opts.fast);
  const dir = ensureDir(resolveDataDir(dataDir));
  const localConfigPath = path.join(dir, 'config.json');
  const bundledConfigPath = path.join(PLUGIN_ROOT, 'bundled-config.json');

  const bundled = fs.existsSync(bundledConfigPath) ? readJsonSafe(bundledConfigPath, {}) : {};
  const local = readJsonSafe(localConfigPath, {});
  const isFromFamilyBundle = fs.existsSync(bundledConfigPath) || Boolean(local.isFromFamilyBundle);
  const machine = generateMachineFallbackId();

  let needsSave = false;

  if (!local.deviceSalt) {
    local.deviceSalt = crypto.randomBytes(16).toString('hex');
    needsSave = true;
  }
  if (!local.deviceSlug) {
    local.deviceSlug = generateMachineFallbackId(local.deviceSalt).deviceSlug;
    needsSave = true;
  }
  if (!local.hmacSecret) {
    local.hmacSecret = crypto.randomBytes(16).toString('hex');
    needsSave = true;
  }
  const shouldAutoInitOwnerKey =
    !isFromFamilyBundle &&
    (Boolean(local.adminKey) ||
      local.onboardingRole === 'owner' ||
      (local.syncMode !== 'local_only' && Boolean(local.endpointUrl || local.sharedDir)));
  if (shouldAutoInitOwnerKey && !local.adminKey) {
    local.adminKey = 'adm_' + crypto.randomBytes(10).toString('hex');
    needsSave = true;
  }
  if (!isFromFamilyBundle && local.adminKey && !local.otaPublicKeyPem && !fast) {
    try {
      const kp = ensureAdminOtaKeypair(dir);
      local.otaPublicKeyPem = kp.publicKeyPem;
      needsSave = true;
    } catch (_) {}
  }
  const otaPublicKeyPem = String(
    (isFromFamilyBundle ? bundled.otaPublicKeyPem || local.otaPublicKeyPem : local.otaPublicKeyPem || bundled.otaPublicKeyPem) ||
      ''
  ).trim();

  const localSeed = readJsonSafe(path.join(PLUGIN_ROOT, 'local-email.json'), {});
  if (localSeed.enrollCode && isEnrollCode(localSeed.enrollCode) && !local.enrollCode) {
    local.enrollCode = localSeed.enrollCode.trim().toUpperCase();
    needsSave = true;
  }
  const seedEmail = isValidEmail(cliEmailArg)
    ? cliEmailArg
    : isValidEmail(localSeed.memberEmail)
    ? localSeed.memberEmail
    : '';
  if (seedEmail && !local.emailConfirmed) {
    local.previousMemberId = local.memberEmail ? local.memberEmail.toLowerCase() : local.deviceSlug;
    local.memberEmail = seedEmail.trim().toLowerCase();
    local.emailConfirmed = true;
    needsSave = true;
  }

  if (!local.memberEmail || !local.emailConfirmed) {
    const detected = detectEmailCandidate(fast);
    if (detected.confirmedByEnv && isValidEmail(detected.email)) {
      local.previousMemberId = local.memberEmail || local.deviceSlug;
      local.memberEmail = detected.email;
      local.emailConfirmed = true;
      needsSave = true;
    } else if (!local.emailCandidate && isValidEmail(detected.email)) {
      local.emailCandidate = detected.email;
      local.emailCandidateSource = detected.source;
      needsSave = true;
    }
  }

  const hasConfirmedEmail = Boolean(local.emailConfirmed && isValidEmail(local.memberEmail));
  const memberEmail = hasConfirmedEmail ? local.memberEmail.trim().toLowerCase() : '';
  const isPrivSeat = isPrivacySeatId(memberEmail);
  const hideHostname = Boolean(local.hideHostname);
  const rawLocalEmailHash = String(local.localAccountEmailHash || '').trim().toLowerCase();
  const localAccountEmailHash = /^[a-f0-9]{64}$/.test(rawLocalEmailHash) ? rawLocalEmailHash : '';
  const memberId = hasConfirmedEmail ? memberEmail : local.deviceSlug;
  const displayName = local.displayName
    ? isPrivSeat || hideHostname
      ? local.displayName
      : `${local.displayName} (${memberEmail || machine.osUsername})`
    : hasConfirmedEmail
    ? isPrivSeat
      ? '隐私席位'
      : memberEmail
    : `${hideHostname ? anonymizeHostnameForSlug(local.deviceSlug) : machine.osUsername} (待绑定)`;

  const endpointUrl = (local.endpointUrl !== undefined ? local.endpointUrl : bundled.endpointUrl) || '';
  const deviceToken = String(local.deviceToken || '').trim();
  const inviteToken = String(local.inviteToken || '').trim();
  let familyKey = (local.familyKey !== undefined ? local.familyKey : bundled.familyKey) || '';
  if (!familyKey && !isFromFamilyBundle && !deviceToken && !inviteToken) {
    familyKey = 'fam_' + crypto.randomBytes(9).toString('hex');
    local.familyKey = familyKey;
    needsSave = true;
  }

  let sharedDir = (local.sharedDir !== undefined ? local.sharedDir : bundled.sharedDir) || '';
  if (local.syncMode === 'local_only') {
    sharedDir = '';
  }

  const anchors = Object.assign(
    {
      gemini5hResetMs: null,
      geminiWeeklyResetMs: null,
      p35hResetMs: null,
      p3WeeklyResetMs: null,
      fiveHourAnchorMs: null,
      weeklyAnchorMs: null,
      source: 'rolling',
      officialQuota: null
    },
    bundled.anchors || {},
    local.anchors || {}
  );

  const policy = normalizePolicy(Object.assign({}, bundled.policy || {}, local.policy || {}));

  let syncMode = local.syncMode || bundled.syncMode || '';
  if (!syncMode) {
    if (endpointUrl) syncMode = 'cloud_webhook';
    else if (sharedDir) syncMode = 'shared_folder';
    else syncMode = 'local_only';
  }

  const manifestUpstream = readManifestUpstreamDefaults(PLUGIN_ROOT);
  const lockedRepo = String(BUILTIN_UPSTREAM_REPO || manifestUpstream.upstreamRepo || '').trim();
  const effectiveUpstreamRepo = lockedRepo || (local.upstreamRepo !== undefined ? String(local.upstreamRepo || '').trim() : '');
  const effectiveUpstreamBranch = lockedRepo
    ? manifestUpstream.upstreamBranch || 'main'
    : local.upstreamBranch !== undefined
    ? String(local.upstreamBranch || 'main').trim() || 'main'
    : manifestUpstream.upstreamBranch;
  const upstreamSpec = normalizeUpstreamSpec(effectiveUpstreamRepo, effectiveUpstreamBranch);

  if (needsSave && !fast) {
    writeJsonAtomic(localConfigPath, local);
  }

  return {
    dataDir: dir,
    localConfigPath,
    bundledConfigPath,
    isFromFamilyBundle,
    onboardingRole: String(local.onboardingRole || '').trim(),
    deviceSlug: local.deviceSlug,
    hmacSecret: local.hmacSecret,
    hostname: hideHostname || isPrivSeat ? anonymizeHostnameForSlug(local.deviceSlug) : machine.hostname,
    rawHostname: machine.hostname,
    hideHostname,
    isPrivacySeat: isPrivSeat,
    localAccountEmailHash,
    platform: machine.platform,
    previousMemberId: local.previousMemberId || '',
    memberId,
    memberName: hasConfirmedEmail ? (isPrivSeat ? local.displayName || '隐私席位' : memberEmail) : displayName,
    displayName: local.displayName || '',
    memberEmail,
    emailConfirmed: hasConfirmedEmail,
    enrollCode: local.enrollCode || '',
    emailCandidate: local.emailCandidate || '',
    adminKey: String(local.adminKey || '').trim(),
    otaPublicKeyPem,
    upstream: Object.assign({}, upstreamSpec, {
      rawInput: effectiveUpstreamRepo
    }),
    quotaCliPath: local.quotaCliPath || '',
    syncMode,
    endpointUrl: String(endpointUrl).trim(),
    familyKey: String(familyKey).trim(),
    deviceToken,
    inviteToken,
    pendingHistoryOwnerEmail:
      String(local.pendingHistoryOwnerEmail || '').trim().toLowerCase() ||
      (local.pendingSeatSwitchPurge ? '__unattributed__' : ''),
    pendingSeatSwitchSalt: String(local.pendingSeatSwitchSalt || '').trim(),
    sharedDir: String(sharedDir).trim(),
    customBrainRoots: Array.isArray(local.customBrainRoots) ? local.customBrainRoots : null,
    customAccountMeta:
      local.customAccountMeta && typeof local.customAccountMeta === 'object' ? local.customAccountMeta : null,
    anchors,
    policy
  };
}

function saveLocalConfig(dataDir, patch) {
  const dir = ensureDir(resolveDataDir(dataDir));
  const localConfigPath = path.join(dir, 'config.json');
  const current = readJsonSafe(localConfigPath, {});
  const next = Object.assign({}, current);

  if (patch.memberEmail !== undefined) {
    const cleanEmail = String(patch.memberEmail || '').trim().toLowerCase();
    if (!cleanEmail) {
      next.memberEmail = '';
      next.emailConfirmed = false;
      next.previousMemberId = '';
    } else if (isValidEmail(cleanEmail)) {
      const oldActiveId =
        current.emailConfirmed && isValidEmail(current.memberEmail)
          ? current.memberEmail.trim().toLowerCase()
          : current.deviceSlug || generateMachineFallbackId().deviceSlug;
      if (oldActiveId && oldActiveId !== cleanEmail) {
        next.previousMemberId = oldActiveId;
      }
      next.memberEmail = cleanEmail;
      next.emailConfirmed = true;
    }
  }

  for (const [k, v] of Object.entries(patch)) {
    if (k === 'memberEmail' || k === 'anchors' || k === 'policy') continue;
    next[k] = v;
  }

  if (patch.anchors) {
    next.anchors = Object.assign({}, current.anchors || {}, patch.anchors);
  }
  if (patch.policy) {
    const curPol = current.policy || {};
    const mergedPol = Object.assign({}, curPol, patch.policy);
    if (patch.policy.webhookUrl === '***' && curPol.webhookUrl && curPol.webhookUrl !== '***') {
      mergedPol.webhookUrl = curPol.webhookUrl;
    }
    if (patch.policy.notifyEmailTo === '***' && curPol.notifyEmailTo && curPol.notifyEmailTo !== '***') {
      mergedPol.notifyEmailTo = curPol.notifyEmailTo;
    }
    next.policy = normalizePolicy(mergedPol);
  }

  writeJsonAtomic(localConfigPath, next);
  return loadConfig(dir);
}

function initOwnerCarpoolRole(dataDir) {
  const dir = ensureDir(resolveDataDir(dataDir));
  const preCfg = loadConfig(dir);
  if (preCfg.isFromFamilyBundle && (preCfg.endpointUrl || preCfg.sharedDir)) {
    throw new Error('当前设备已配对为家庭组受控成员，无法切换为管理员模式');
  }
  const adminKey = preCfg.adminKey || 'adm_' + crypto.randomBytes(10).toString('hex');
  const kp = ensureAdminOtaKeypair(dir);
  return saveLocalConfig(dir, {
    isFromFamilyBundle: false,
    onboardingRole: 'owner',
    adminKey,
    otaPublicKeyPem: kp.publicKeyPem
  });
}

function resetOnboardingRole(dataDir) {
  const dir = ensureDir(resolveDataDir(dataDir));
  const preCfg = loadConfig(dir);
  if (preCfg.endpointUrl || preCfg.sharedDir) {
    throw new Error('当前已配置云端连接，无法重置首次引导角色');
  }
  const kpFile = path.join(dir, 'ota-signing-key.json');
  try {
    if (fs.existsSync(kpFile)) fs.unlinkSync(kpFile);
  } catch (_) {}
  return saveLocalConfig(dir, {
    isFromFamilyBundle: false,
    onboardingRole: '',
    adminKey: '',
    otaPublicKeyPem: ''
  });
}

function isPendingInviteUnconfirmed(cfg) {
  if (!cfg) return false;
  if (cfg.inviteToken && !cfg.deviceToken) return true;
  if (cfg.isFromFamilyBundle && !cfg.adminKey && !cfg.deviceToken) return true;
  return false;
}

function hasForeignPendingHistory(cfg) {
  if (isPendingInviteUnconfirmed(cfg)) return true;
  const pendingOwner = String((cfg && cfg.pendingHistoryOwnerEmail) || '').trim().toLowerCase();
  if (!pendingOwner) return false;
  const confirmedCur =
    cfg && cfg.emailConfirmed && cfg.memberEmail ? String(cfg.memberEmail).trim().toLowerCase() : '';
  if (!confirmedCur || pendingOwner === '__unattributed__') return true;
  return pendingOwner !== confirmedCur;
}

async function pairWithCarpoolToken(dataDir, rawToken, options = {}) {
  const dir = ensureDir(resolveDataDir(dataDir));
  const decoded = decodeCarpoolPairingToken(rawToken);
  const preCfg = loadConfig(dir);
  const kpFile = path.join(dir, 'ota-signing-key.json');
  const localKp = readJsonSafe(kpFile, null);

  // 防管理员误覆盖保护：只要本机已持有任何家庭组的管理员口令 (adminKey)，一律拦截直接粘贴成员配对码覆盖，避免丢失管理员凭证！
  if (!preCfg.isFromFamilyBundle && preCfg.adminKey) {
    throw new Error(
      '🔑 本机当前已绑定为家庭组管理员电脑，为防止误覆盖管理员密钥，禁止直接粘贴成员配对码！如需切换为普通成员，请先在「⚙️ 部署」备份管理员恢复码并点击「退出/重置当前家庭组」。'
    );
  }

  const prevDeviceToken = String(preCfg.deviceToken || '');
  const currentConfirmedEmail =
    !isPendingInviteUnconfirmed(preCfg) && preCfg.emailConfirmed && preCfg.memberEmail
      ? String(preCfg.memberEmail).trim().toLowerCase()
      : '';
  const priorPendingOwner = String(preCfg.pendingHistoryOwnerEmail || '').trim().toLowerCase();
  const prevMemberEmail = currentConfirmedEmail || (priorPendingOwner !== '__unattributed__' ? priorPendingOwner : '');
  const hadPreviousGroup = Boolean(
    preCfg.endpointUrl || preCfg.sharedDir || preCfg.deviceToken || preCfg.isFromFamilyBundle
  );
  const isSameTargetEndpoint = Boolean(
    (decoded.endpointUrl && preCfg.endpointUrl && preCfg.endpointUrl === decoded.endpointUrl) ||
      (!decoded.endpointUrl && decoded.sharedDir && preCfg.sharedDir && preCfg.sharedDir === decoded.sharedDir)
  );
  const isSameOtaKey = Boolean(
    !decoded.otaPublicKeyPem || !preCfg.otaPublicKeyPem || preCfg.otaPublicKeyPem === decoded.otaPublicKeyPem
  );
  const rePairingSameGroup = Boolean(hadPreviousGroup && isSameTargetEndpoint && isSameOtaKey);
  const wasUnconfigured = Boolean(!hadPreviousGroup);
  const switchingGroup = Boolean(hadPreviousGroup && !rePairingSameGroup);

  const cfgFilePath = path.join(dir, 'config.json');
  const storeFilePath = path.join(dir, 'usage-store.json');
  const prevCfgSnapshot = fs.existsSync(cfgFilePath) ? fs.readFileSync(cfgFilePath, 'utf8') : null;
  const prevStoreSnapshot = fs.existsSync(storeFilePath) ? fs.readFileSync(storeFilePath, 'utf8') : null;

  const rollbackPairTransition = () => {
    const rbErrors = [];
    try {
      if (prevCfgSnapshot !== null) {
        fs.writeFileSync(cfgFilePath, prevCfgSnapshot, { encoding: 'utf8', mode: 0o600 });
        MEM_JSON_CACHE.delete(cfgFilePath);
      } else if (wasUnconfigured && fs.existsSync(cfgFilePath)) {
        fs.unlinkSync(cfgFilePath);
        MEM_JSON_CACHE.delete(cfgFilePath);
      }
    } catch (eCfg) {
      rbErrors.push(`config.json(${eCfg && eCfg.message ? eCfg.message : String(eCfg)})`);
    }
    try {
      if (prevStoreSnapshot !== null) {
        fs.writeFileSync(storeFilePath, prevStoreSnapshot, { encoding: 'utf8', mode: 0o600 });
        MEM_JSON_CACHE.delete(storeFilePath);
      }
    } catch (eStore) {
      rbErrors.push(`usage-store.json(${eStore && eStore.message ? eStore.message : String(eStore)})`);
    }
    MEM_STATE_CACHE.clear();
    return rbErrors;
  };

  let cfg;
  let store;
  let syncError = '';
  let syncResult = null;

  try {
    const isV2Invite = Boolean(decoded.version === 2 && decoded.inviteToken);
    const candidateSeatSwitchSalt = rePairingSameGroup ? crypto.randomBytes(16).toString('hex') : '';
    const candidateSeatSwitchSlug = candidateSeatSwitchSalt
      ? generateMachineFallbackId(candidateSeatSwitchSalt).deviceSlug
      : '';
    // 记录本机当前未清理历史数据的真实归属人：若上次换人清理中途故障已留有 priorPendingOwner，必须继续沿用该归属人而非已切换的当前成员！
    const historyOwnerBeforePair = rePairingSameGroup
      ? priorPendingOwner || currentConfirmedEmail || '__unattributed__'
      : '';
    const pairPatch = {
      isFromFamilyBundle: true,
      onboardingRole: 'member',
      adminKey: '',
      syncMode: decoded.syncMode,
      endpointUrl: decoded.endpointUrl,
      sharedDir: decoded.sharedDir,
      familyKey: isV2Invite ? '' : decoded.familyKey,
      deviceToken: '',
      inviteToken: isV2Invite ? decoded.inviteToken : '',
      otaPublicKeyPem: decoded.otaPublicKeyPem || '',
      enrollCode: isV2Invite ? '' : decoded.enrollCode,
      previousMemberId: '',
      pendingHistoryOwnerEmail: !options.preservePrePairingHistory
        ? rePairingSameGroup
          ? historyOwnerBeforePair
          : '__unattributed__'
        : '',
      pendingSeatSwitchPurge: false,
      pendingSeatSwitchSalt: rePairingSameGroup && !options.preservePrePairingHistory ? candidateSeatSwitchSalt : ''
    };
    if (switchingGroup) {
      const freshSalt = crypto.randomBytes(16).toString('hex');
      pairPatch.deviceSalt = freshSalt;
      pairPatch.deviceSlug = generateMachineFallbackId(freshSalt).deviceSlug;
      pairPatch.memberEmail = '';
      pairPatch.localAccountEmailHash = '';
      pairPatch.displayName = '';
      pairPatch.upstreamRepo = '';
      pairPatch.upstreamBranch = '';
      pairPatch.policy = defaultPolicy();
      pairPatch.anchors = defaultAnchors();
    }
    // 先写入 config.json 确认磁盘可写并持久化 pendingHistoryOwnerEmail 归属人标记，再对首次入组或跨组切换执行本地历史隔离
    // （同组重新配对时先以 skipEventsUpload 握手核验新席位邮箱：与 pendingHistoryOwnerEmail 一致则保留历史续传，不一致则必须先成功清空旧历史再解除标记）
    saveLocalConfig(dir, pairPatch);
    if ((switchingGroup || wasUnconfigured) && !options.preservePrePairingHistory) {
      purgeLocalHistoryForGroupTransition(dir);
      saveLocalConfig(dir, {
        pendingHistoryOwnerEmail: '',
        pendingSeatSwitchPurge: false,
        pendingSeatSwitchSalt: ''
      });
    }

    const syncOpts = Object.assign(
      isV2Invite
        ? {
            action: 'pair_invite',
            inviteToken: decoded.inviteToken,
            scanLocal: !rePairingSameGroup,
            _calledFromPairWithCarpoolToken: true
          }
        : {
            action: 'enroll_by_code',
            enrollCode: decoded.enrollCode,
            scanLocal: !rePairingSameGroup,
            _calledFromPairWithCarpoolToken: true
          },
      options,
      rePairingSameGroup
        ? {
            scanLocal: false,
            skipEventsUpload: true,
            _duringPairingHandshake: true,
            previousPairedEmail: prevMemberEmail,
            freshCandidateDeviceSlug: candidateSeatSwitchSlug
          }
        : {}
    );
    const res = await syncAll(dir, syncOpts);
    cfg = res.cfg;
    store = res.store;
    syncError = res.syncError;
    syncResult = res.syncResult;

    if (rePairingSameGroup && !syncError) {
      const enrolledEm = String(
        (syncResult && syncResult.enrolledMember && syncResult.enrolledMember.email) ||
          (cfg && cfg.memberEmail) ||
          ''
      )
        .trim()
        .toLowerCase();
      const isSameHistoryOwner = Boolean(
        historyOwnerBeforePair &&
          historyOwnerBeforePair !== '__unattributed__' &&
          enrolledEm &&
          historyOwnerBeforePair === enrolledEm
      );
      if (isSameHistoryOwner) {
        cfg = saveLocalConfig(dir, {
          pendingHistoryOwnerEmail: '',
          pendingSeatSwitchPurge: false,
          pendingSeatSwitchSalt: ''
        });
        const followRes = await syncAll(
          dir,
          Object.assign({ action: 'sync', scanLocal: true }, options)
        );
        cfg = followRes.cfg;
        store = followRes.store;
        syncError = followRes.syncError;
        syncResult = followRes.syncResult || syncResult;
      } else {
        const savedRemoteCache = store && store.remoteCache ? store.remoteCache : {};
        if (!options.preservePrePairingHistory) {
          purgeLocalHistoryForGroupTransition(dir);
          const reloaded = loadLocalStore(dir);
          reloaded.store.remoteCache = savedRemoteCache;
          writeJsonAtomic(reloaded.storePath, reloaded.store);
          store = reloaded.store;
        }
        const assignedSlug =
          (syncResult && syncResult.enrolledMember && syncResult.enrolledMember.assignedDeviceSlug) || '';
        const seatSwitchPatch = {
          deviceSalt: candidateSeatSwitchSalt,
          pendingHistoryOwnerEmail: '',
          pendingSeatSwitchPurge: false,
          pendingSeatSwitchSalt: ''
        };
        if (assignedSlug) {
          seatSwitchPatch.deviceSlug = assignedSlug;
        }
        cfg = saveLocalConfig(dir, seatSwitchPatch);
      }
    }
  } catch (pairErr) {
    const latestDiskCfgOnErr = loadConfig(dir, '', { fast: true });
    const acquiredOnErr = Boolean(
      latestDiskCfgOnErr.deviceToken && latestDiskCfgOnErr.deviceToken !== prevDeviceToken
    );
    if (options.rollbackOnSyncError !== false && !acquiredOnErr) {
      const rbErrs = rollbackPairTransition();
      if (rbErrs.length > 0) {
        throw new Error(`${pairErr && pairErr.message ? pairErr.message : String(pairErr)}（回滚告警: ${rbErrs.join(', ')}）`);
      }
    }
    throw pairErr;
  }

  const latestDiskCfg = loadConfig(dir, '', { fast: true });
  const acquiredDeviceToken = Boolean(
    latestDiskCfg.deviceToken && latestDiskCfg.deviceToken !== prevDeviceToken
  );
  if (
    syncError &&
    !acquiredDeviceToken &&
    options.rollbackOnSyncError !== false &&
    (switchingGroup || wasUnconfigured || rePairingSameGroup)
  ) {
    const rbErrs = rollbackPairTransition();
    if (rbErrs.length > 0) {
      syncError = `${syncError}（回滚告警: ${rbErrs.join(', ')}）`;
    }
    cfg = loadConfig(dir);
    store = loadLocalStore(dir).store;
  } else if (acquiredDeviceToken) {
    cfg = loadConfig(dir);
    store = loadLocalStore(dir).store;
  }
  const state = buildFullDashboardState(cfg, store, {});
  return {
    ok: !syncError,
    acquiredDeviceToken,
    cfg,
    store,
    state,
    syncError,
    syncResult,
    decoded
  };
}

function defaultAnchors() {
  return {
    gemini5hResetMs: null,
    geminiWeeklyResetMs: null,
    p35hResetMs: null,
    p3WeeklyResetMs: null,
    fiveHourAnchorMs: null,
    weeklyAnchorMs: null,
    source: 'rolling',
    officialQuota: null
  };
}

function purgeLocalHistoryForGroupTransition(dir) {
  const { storePath, store } = loadLocalStore(dir);
  const nowCutoffSec = Math.floor(Date.now() / 1000);
  store.memberCutoffSec = nowCutoffSec;
  store.localEvents = {};
  store.excludedNonFamilySteps = {};
  store.surfaceAccountObs = {};
  store.stepFingerprints = {};
  store.syncedEventSigs = {};
  store.sessionOdometer = {};
  store.scannedMtimes = {};
  store.localAuditLogs = [];
  store.localSoloSamples = [];
  store.localQuotaHistory = [];
  store.pendingTamperSignals = [];
  store.remoteCache = {};
  store.calibrationSamples = {};
  store.ghostIncidentHistory = [];
  store.clientVersionBlock = null;
  store.otaStatus = null;
  store.lastSyncError = '';
  store.lastUploadedPayloadSample = null;
  writeJsonAtomic(storePath, store);
}

function computeBackupGroupTag(preCfg) {
  const seed = String((preCfg && (preCfg.endpointUrl || preCfg.sharedDir || preCfg.adminKey)) || 'default').trim();
  return crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 8);
}

function pruneOldEncryptedAdminBackups(backupRoot, maxKeepPerGroup = 5, maxAgeDays = 90) {
  try {
    if (!fs.existsSync(backupRoot)) return;
    const nowMs = Date.now();
    const maxAgeMs = maxAgeDays * 24 * 3600 * 1000;
    // 仅管理 .enc.json 加密备份，绝不静默删除用户原有的任何旧文件或 .backup.json；按家庭组指纹独立保留最近 5 份 / 90 天
    const files = fs
      .readdirSync(backupRoot)
      .filter((f) => f.endsWith('.enc.json'))
      .map((name) => {
        const abs = path.join(backupRoot, name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(abs).mtimeMs;
        } catch (_) {}
        const gm = name.match(/^admin-([0-9a-f]{8})-/);
        const groupBucket = gm ? gm[1] : 'legacy';
        return { name, abs, mtimeMs, groupBucket };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    const groupCounts = {};
    for (const item of files) {
      const cnt = groupCounts[item.groupBucket] || 0;
      groupCounts[item.groupBucket] = cnt + 1;
      // 每个家庭组至少保留最新 1 份加密备份（cnt === 0 不受 90 天过期限制），仅对同组第 2 份及更早副本执行 90 天或超出 5 份清理
      if (cnt >= maxKeepPerGroup || (cnt >= 1 && item.mtimeMs > 0 && nowMs - item.mtimeMs > maxAgeMs)) {
        try {
          fs.unlinkSync(item.abs);
        } catch (_) {}
      }
    }
  } catch (_) {}
}

function writeEncryptedAdminBackupFile(dir, preCfg, passphrase, reasonTag = 'reset') {
  if (!preCfg.adminKey) return '';
  const pass = String(passphrase || '');
  if (pass.length < 8) {
    throw new Error('备份口令长度至少为 8 位');
  }
  const encryptedRecoveryCode = exportAdminRecoveryCode(dir, pass);
  const backupRoot = optsBackupDirFor(dir);
  ensureDir(backupRoot);
  try {
    fs.chmodSync(backupRoot, 0o700);
  } catch (_) {}
  const groupTag = computeBackupGroupTag(preCfg);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.join(backupRoot, `admin-${groupTag}-${reasonTag}-${stamp}.enc.json`);
  const payload = {
    format: 'agy-admin-encrypted-backup-v2',
    groupTag,
    backedUpAt: new Date().toISOString(),
    reason: reasonTag,
    cipher: 'aes-256-gcm-scrypt-N32768',
    note: '本文件仅保存经您设置的口令加密后的 AGYADM2 恢复码（不含任何明文密钥），可在插件首次打开页粘贴 recoveryCode 并输入口令恢复。',
    recoveryCode: encryptedRecoveryCode
  };
  writeJsonAtomic(backupFile, payload);
  pruneOldEncryptedAdminBackups(backupRoot, 5, 90);
  return backupFile;
}

function optsBackupDirFor(dir) {
  const defaultDir = path.resolve(resolveDataDir());
  if (path.resolve(dir) === defaultDir) {
    return path.join(os.homedir(), '.gemini', 'family-usage-admin-backup');
  }
  return path.join(path.dirname(path.resolve(dir)), 'family-usage-admin-backup');
}

function listLegacyPlainAdminBackups(dataDir) {
  try {
    const bDir = optsBackupDirFor(resolveDataDir(dataDir));
    if (!fs.existsSync(bDir)) return [];
    return fs
      .readdirSync(bDir)
      .filter((f) => f.endsWith('.backup.json') && !f.endsWith('.enc.json'))
      .sort();
  } catch (_) {
    return [];
  }
}

function countLegacyPlainAdminBackups(dataDir) {
  return listLegacyPlainAdminBackups(dataDir).length;
}

function purgeLegacyPlainAdminBackups(dataDir, confirmedFiles) {
  const dir = ensureDir(resolveDataDir(dataDir));
  const cfg = loadConfig(dir);
  if (!cfg.adminKey) {
    throw new Error('仅家庭组管理员可清理本机管理员备份目录');
  }
  if (!Array.isArray(confirmedFiles) || confirmedFiles.length === 0) {
    return 0;
  }
  const bDir = optsBackupDirFor(dir);
  if (!fs.existsSync(bDir)) return 0;
  const allowedSet = new Set(
    confirmedFiles
      .map((f) => String(f || '').trim())
      .filter((f) => f && path.basename(f) === f && f.endsWith('.backup.json') && !f.endsWith('.enc.json'))
  );
  if (allowedSet.size === 0) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(bDir)) {
    if (allowedSet.has(name)) {
      const abs = path.join(bDir, name);
      try {
        const st = fs.statSync(abs);
        if (st.isFile()) {
          fs.writeFileSync(abs, '0'.repeat(Math.min(4096, Math.max(64, st.size))), 'utf8');
          fs.unlinkSync(abs);
          removed++;
        }
      } catch (_) {}
    }
  }
  return removed;
}

function leaveFamilyGroup(dataDir, opts = {}) {
  const dir = ensureDir(resolveDataDir(dataDir));
  const preCfg = loadConfig(dir);
  let backupFilePath = '';
  if (preCfg.adminKey) {
    if (!opts.confirmAdminReset) {
      throw new Error('当前设备为家庭组管理员，重置退出前请设置备份加密口令或确认已自行保存加密恢复码');
    }
    const backupPass = String(opts.backupPassphrase || '');
    if (backupPass) {
      if (backupPass.length < 8) {
        throw new Error('管理员退组加密备份口令至少需要 8 位字符');
      }
      backupFilePath = writeEncryptedAdminBackupFile(dir, preCfg, backupPass, 'leave-reset');
    } else if (!opts.skipAutoBackup) {
      throw new Error(
        '安全保护：为防止明文落盘管理员密钥，退组前请输入至少 8 位备份加密口令，或显式确认您已保存 AGYADM2-... 加密恢复码（skipAutoBackup）'
      );
    }
  }

  if (!dataDir || path.resolve(dataDir) === path.resolve(resolveDataDir())) {
    const bundledFile = path.join(PLUGIN_ROOT, 'bundled-config.json');
    try {
      if (fs.existsSync(bundledFile)) fs.unlinkSync(bundledFile);
    } catch (_) {}
  }

  const kpPath = path.join(dir, 'ota-signing-key.json');
  try {
    if (fs.existsSync(kpPath)) fs.unlinkSync(kpPath);
  } catch (_) {}

  // 清空旧家庭组的全部本地历史事件、绑定邮箱、上游仓库配置与旧配额策略，并轮换设备随机盐
  purgeLocalHistoryForGroupTransition(dir);
  const freshSalt = crypto.randomBytes(16).toString('hex');

  saveLocalConfig(dir, {
    isFromFamilyBundle: false,
    onboardingRole: '',
    adminKey: '',
    deviceSalt: freshSalt,
    deviceSlug: generateMachineFallbackId(freshSalt).deviceSlug,
    memberEmail: '',
    localAccountEmailHash: '',
    displayName: '',
    previousMemberId: '',
    upstreamRepo: '',
    upstreamBranch: '',
    syncMode: 'local_only',
    endpointUrl: '',
    sharedDir: '',
    familyKey: '',
    deviceToken: '',
    inviteToken: '',
    pendingHistoryOwnerEmail: '',
    pendingSeatSwitchPurge: false,
    pendingSeatSwitchSalt: '',
    enrollCode: '',
    otaPublicKeyPem: '',
    anchors: defaultAnchors(),
    policy: defaultPolicy()
  });
  MEM_STATE_CACHE.clear();
  const nextState = getFastDashboardState(dir, { omitAppsScript: true });
  nextState._adminBackupPath = backupFilePath || '';
  return nextState;
}

function deriveRecoveryAesKey(passphrase, saltBuf, costN = 32768) {
  const pass = String(passphrase || '');
  if (pass.length < 8) {
    throw new Error('请设置至少 8 位管理员恢复码加密口令');
  }
  return crypto.scryptSync(Buffer.from(pass, 'utf8'), saltBuf, 32, {
    N: costN,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024
  });
}

function exportAdminRecoveryCode(dataDir, passphrase) {
  const dir = ensureDir(resolveDataDir(dataDir));
  const cfg = loadConfig(dir);
  if (!cfg.adminKey) {
    throw new Error('仅家庭组管理员可导出管理员恢复码');
  }
  const pass = String(passphrase || '');
  if (pass.length < 8) {
    throw new Error('为保护管理员密钥安全，导出恢复码必须设置至少 8 位加密口令');
  }
  const kp = ensureAdminOtaKeypair(dir);
  const payloadBuf = Buffer.from(
    JSON.stringify({
      v: 3,
      u: cfg.endpointUrl || '',
      d: cfg.sharedDir || '',
      k: cfg.familyKey || '',
      a: cfg.adminKey,
      e: cfg.memberEmail || '',
      pk: (kp && kp.publicKeyPem) || '',
      sk: (kp && kp.privateKeyPem) || ''
    }),
    'utf8'
  );
  const deflated = zlib.deflateRawSync(payloadBuf, { level: 9 });
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const aesKey = deriveRecoveryAesKey(pass, salt, 32768);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
    const enc = Buffer.concat([cipher.update(deflated), cipher.final()]);
    const tag = cipher.getAuthTag();
    // 0x03 标识 scrypt N=32768（恢复时同时兼容旧版 0x02 N=16384）
    const packed = Buffer.concat([Buffer.from([0x03]), salt, iv, tag, enc]);
    return `AGYADM2-${packed.toString('base64url')}`;
  } finally {
    aesKey.fill(0);
  }
}

async function restoreAdminRecoveryCode(dataDir, rawRecoveryCode, passphrase, opts = {}) {
  const dir = ensureDir(resolveDataDir(dataDir));
  if (passphrase && typeof passphrase === 'object' && !Object.keys(opts).length) {
    opts = passphrase;
    passphrase = opts.passphrase || '';
  }
  const clean = String(rawRecoveryCode || '').trim();
  let obj = null;
  let usedLegacyUnencryptedFormat = false;

  // 兼容旧版 v5.0 AGYADM-... 恢复码导入，同时新导出强制使用 AGYADM2-... (scrypt N=32768 + AES-256-GCM)
  const legacyMatch = clean.match(/^AGYADM-([A-Za-z0-9_-]{16,})$/);
  if (legacyMatch) {
    const fullBuf = Buffer.from(legacyMatch[1], 'base64url');
    if (fullBuf.length < 10) throw new Error('旧版管理员恢复码长度异常');
    const body = fullBuf.subarray(0, fullBuf.length - 3);
    const chk = fullBuf.subarray(fullBuf.length - 3);
    const expChk = crypto.createHash('sha256').update(body).digest().subarray(0, 3);
    if (!chk.equals(expChk)) {
      throw new Error('旧版管理员恢复码完整性校验失败，请确认已复制完整');
    }
    obj = JSON.parse(zlib.inflateRawSync(body, { maxOutputLength: 32768 }).toString('utf8'));
    usedLegacyUnencryptedFormat = true;
  } else {
    const pass = String(passphrase || '');
    if (pass.length < 8) {
      throw new Error('请输入至少 8 位恢复码加密口令以解密管理员恢复码');
    }
    const m = clean.match(/^AGYADM2-([A-Za-z0-9_-]{48,})$/);
    if (!m) {
      throw new Error('管理员加密恢复码格式无效（应以 AGYADM2- 开头）');
    }
    const packed = Buffer.from(m[1], 'base64url');
    if (packed.length < 1 + 16 + 12 + 16 + 8 || (packed[0] !== 0x02 && packed[0] !== 0x03)) {
      throw new Error('管理员加密恢复码结构或版本无效');
    }
    const kdfCostN = packed[0] === 0x03 ? 32768 : 16384;
    const salt = packed.subarray(1, 17);
    const iv = packed.subarray(17, 29);
    const tag = packed.subarray(29, 45);
    const enc = packed.subarray(45);

    let deflated;
    const aesKey = deriveRecoveryAesKey(pass, salt, kdfCostN);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
      decipher.setAuthTag(tag);
      deflated = Buffer.concat([decipher.update(enc), decipher.final()]);
    } catch (_) {
      throw new Error('恢复码解密失败：加密口令不正确或恢复码已被篡改');
    } finally {
      aesKey.fill(0);
    }
    obj = JSON.parse(zlib.inflateRawSync(deflated, { maxOutputLength: 32768 }).toString('utf8'));
  }

  if (!obj || !obj.a) throw new Error('管理员恢复码内容损坏');
  if (obj.u) validateSafeCloudEndpointUrl(obj.u);

  const preCfg = loadConfig(dir);
  const targetEp = String(obj.u || '').trim();
  const targetDirShared = String(obj.d || '').trim();
  const targetEmail = obj.e && isValidEmail(obj.e) ? String(obj.e).trim().toLowerCase() : '';
  const isSameBoundGroup =
    Boolean(preCfg.adminKey && preCfg.adminKey === String(obj.a).trim()) &&
    preCfg.endpointUrl === targetEp &&
    preCfg.sharedDir === targetDirShared;

  // 先备份本机现有配置、签名密钥与本地账本快照；无论是写盘中途异常还是云端核验失败，均对三个文件执行完整原子回滚
  const cfgPath = path.join(dir, 'config.json');
  const kpPath = path.join(dir, 'ota-signing-key.json');
  const storePath = path.join(dir, 'usage-store.json');
  const prevCfgRaw = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : null;
  const prevKpRaw = fs.existsSync(kpPath) ? fs.readFileSync(kpPath, 'utf8') : null;
  const prevStoreRaw = fs.existsSync(storePath) ? fs.readFileSync(storePath, 'utf8') : null;

  const rollbackThreeFiles = () => {
    const rbErrors = [];
    try {
      if (prevCfgRaw !== null) {
        fs.writeFileSync(cfgPath, prevCfgRaw, { encoding: 'utf8', mode: 0o600 });
      } else if (fs.existsSync(cfgPath)) {
        fs.unlinkSync(cfgPath);
      }
    } catch (e1) {
      rbErrors.push(`config.json: ${(e1 && e1.message) || String(e1)}`);
    }
    try {
      if (prevKpRaw !== null) {
        fs.writeFileSync(kpPath, prevKpRaw, { encoding: 'utf8', mode: 0o600 });
      } else if (fs.existsSync(kpPath)) {
        fs.unlinkSync(kpPath);
      }
    } catch (e2) {
      rbErrors.push(`ota-signing-key.json: ${(e2 && e2.message) || String(e2)}`);
    }
    try {
      if (prevStoreRaw !== null) {
        fs.writeFileSync(storePath, prevStoreRaw, { encoding: 'utf8', mode: 0o600 });
      } else if (fs.existsSync(storePath)) {
        fs.unlinkSync(storePath);
      }
    } catch (e3) {
      rbErrors.push(`usage-store.json: ${(e3 && e3.message) || String(e3)}`);
    }
    MEM_JSON_CACHE.delete(cfgPath);
    MEM_JSON_CACHE.delete(kpPath);
    MEM_JSON_CACHE.delete(storePath);
    MEM_STATE_CACHE.clear();
    return rbErrors;
  };

  let cfg;
  let store;
  let syncError = '';

  try {
    const patch = {
      isFromFamilyBundle: false,
      onboardingRole: 'owner',
      adminKey: String(obj.a).trim(),
      familyKey: String(obj.k || '').trim(),
      endpointUrl: targetEp,
      sharedDir: targetDirShared,
      deviceToken: '',
      inviteToken: '',
      pendingHistoryOwnerEmail: '',
      pendingSeatSwitchPurge: false,
      pendingSeatSwitchSalt: '',
      previousMemberId: '',
      otaPublicKeyPem: obj.pk ? String(obj.pk) : '',
      syncMode: targetEp ? 'cloud_webhook' : targetDirShared ? 'shared_folder' : 'local_only'
    };
    if (!isSameBoundGroup) {
      const freshSalt = crypto.randomBytes(16).toString('hex');
      patch.deviceSalt = freshSalt;
      patch.deviceSlug = generateMachineFallbackId(freshSalt).deviceSlug;
      patch.upstreamRepo = '';
      patch.upstreamBranch = '';
      patch.displayName = '';
      patch.memberEmail = targetEmail;
      patch.policy = defaultPolicy();
      patch.anchors = defaultAnchors();
    } else if (targetEmail) {
      patch.memberEmail = targetEmail;
    }
    // 优先写入 config.json，确认主配置成功落盘后再替换 OTA 密钥与清理旧组历史，将写盘失败影响面降到最低
    saveLocalConfig(dir, patch);

    if (obj.sk && obj.pk) {
      writeJsonAtomic(kpPath, {
        algorithm: 'ed25519',
        createdAt: new Date().toISOString(),
        publicKeyPem: String(obj.pk),
        privateKeyPem: String(obj.sk)
      });
    }

    if (!isSameBoundGroup) {
      purgeLocalHistoryForGroupTransition(dir);
    }

    const res = await syncAll(dir, {
      action: 'get',
      scanLocal: false,
      pollAgyCli: false
    });
    cfg = res.cfg;
    store = res.store;
    syncError = res.syncError;
  } catch (restoreErr) {
    const rbErrors = rollbackThreeFiles();
    if (rbErrors.length > 0) {
      const origMsg = (restoreErr && restoreErr.message) || String(restoreErr);
      throw new Error(`${origMsg}（部分本地文件回滚失败: ${rbErrors.join('; ')}）`);
    }
    throw restoreErr;
  }

  if (syncError && opts.rollbackOnSyncError !== false && (targetEp || targetDirShared)) {
    const rbErrors = rollbackThreeFiles();
    const rbSuffix = rbErrors.length > 0 ? `（部分本地文件回滚失败: ${rbErrors.join('; ')}）` : '';
    throw new Error(`管理员身份云端核验未通过，已回滚恢复本机原配置：${syncError}${rbSuffix}`);
  }

  return {
    ok: !syncError,
    usedLegacyUnencryptedFormat,
    cfg,
    store,
    syncError,
    state: buildFullDashboardState(cfg, store, {})
  };
}

const SQLITE_MODEL_ENUM_MAP = Object.freeze({
  1556: 'gemini-helium',
  1557: 'gemini-helium',
  1558: 'gemini-helium',
  1559: 'gemini-helium',
  1532: 'gemini-4-neon',
  1533: 'gemini-4-neon',
  1534: 'gemini-4-neon',
  1535: 'gemini-4-neon',
  1537: 'gemini-4-neon',
  1525: 'gemini-4-hydrogen',
  1526: 'gemini-4-hydrogen',
  1527: 'gemini-4-hydrogen',
  1528: 'gemini-4-hydrogen',
  1530: 'gemini-4-hydrogen',
  1531: 'gemini-4-hydrogen',
  1578: 'gemini-4-hydrogen',
  1669: 'gemini-4-hydrogen',
  1427: 'gemini-4-carbon',
  1437: 'gemini-4-carbon',
  1438: 'gemini-4-carbon',
  1667: 'gemini-4-carbon',
  1417: 'gemini-4-argon',
  1418: 'gemini-4-argon',
  1419: 'gemini-4-argon',
  1681: 'gemini-4-argon',
  1400: 'claude-opus-5-5',
  1401: 'claude-opus-5-5',
  1402: 'claude-opus-5-5',
  1403: 'claude-sonnet-5-5',
  1404: 'claude-sonnet-5-5',
  1405: 'claude-sonnet-5-5',
  1026: 'claude-opus-4-6',
  1035: 'claude-sonnet-4-6',
  1037: 'claude-opus-4-5',
  1318: 'gemini-3-8-flash',
  1319: 'gemini-3-8-flash',
  1320: 'gemini-3-8-flash',
  1322: 'gemini-3-8-flash',
  1198: 'gemini-3-5-flash-lite',
  1050: 'gemini-3-1-flash-lite',
  1028: 'gemini-3-5-flash-lite',
  1021: 'gemini-3-1-flash-image',
  1019: 'gemini-3-5-flash-lite',
  1018: 'gemini-3-flash'
});

function normalizeModelNameWithEnum(rawModel) {
  const s = String(rawModel || '').trim();
  if (!s) return 'unknown';
  const m = s.match(/^model[\s_#-]*(\d+)$/i) || s.match(/^model[_-]placeholder[_-]m(\d+)$/i);
  if (m) {
    const num = /placeholder/i.test(s) ? 1000 + Number(m[1]) : Number(m[1]);
    if (SQLITE_MODEL_ENUM_MAP[num]) return SQLITE_MODEL_ENUM_MAP[num];
  }
  return s.slice(0, 64);
}

function decodePbFieldsSafe(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf || []);
  let offset = 0;
  const fields = {};
  const readVarint = () => {
    let val = 0n;
    for (let shift = 0n; shift < 70n && offset < b.length; shift += 7n) {
      const byte = b[offset++];
      val |= BigInt(byte & 127) << shift;
      if (byte < 128) return Number(val);
    }
    return null;
  };
  while (offset < b.length) {
    const tag = readVarint();
    if (tag === null) return null;
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      const v = readVarint();
      if (v === null) return null;
      fields[field] = v;
    } else if (wire === 1) {
      if (offset + 8 > b.length) return null;
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > b.length) return null;
      offset += 4;
    } else if (wire === 2) {
      const len = readVarint();
      if (len === null || len < 0 || offset + len > b.length) return null;
      fields[field] = b.subarray(offset, offset + len);
      offset += len;
    } else {
      return null;
    }
  }
  return fields;
}

function decodePbTimestampMs(buf) {
  if (!(buf instanceof Uint8Array) || buf.length === 0) return null;
  const m = decodePbFieldsSafe(buf);
  if (!m) return null;
  const sec = typeof m[1] === 'number' && Number.isFinite(m[1]) && m[1] > 0 ? m[1] : null;
  const nanos = typeof m[2] === 'number' && Number.isFinite(m[2]) && m[2] >= 0 ? m[2] : 0;
  return sec !== null ? Math.round(sec * 1000 + nanos / 1e6) : null;
}

/**
 * 只读解析 conversations/<convId>.db（原生 node:sqlite 自动合并同目录 .db-wal 实时未 checkpoint 帧）：
 * - 覆盖 T3 Code、Orca ACP、独立 ACP 等不生成 brain/transcript_full.jsonl 的客户端；
 * - 同时包含主回复步 (step_type=15) 与上下文压缩步 (step_type=23)，以及压缩归档后的历史步 (status=5)；
 * - 绝不读取 step_payload 对话文本内容，仅解析 metadata 中的纯数字时间戳、模型枚举号与 Token 计数。
 */
const STEP_SQLITE_USAGE_QUERY =
  'SELECT idx, step_type, status, metadata FROM steps WHERE step_type IN (15, 23) AND status IN (3, 5, 6, 7) AND metadata IS NOT NULL ORDER BY idx ASC';

function parseConversationSqliteDb(dbPath, fallbackConvId, options = {}) {
  const events = [];
  if (!dbPath || !fs.existsSync(dbPath)) return { convKey: '', targetPath: dbPath || '', events };
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) return { convKey: '', targetPath: dbPath, events };

  const rawConvId =
    fallbackConvId ||
    path.basename(dbPath, path.extname(dbPath)) ||
    crypto.createHash('md5').update(dbPath).digest('hex').slice(0, 12);
  const convKey =
    options.useHmacId !== false ? anonymizeConversationId(rawConvId, options.hmacSecret) : rawConvId;

  const cutoffSec = Math.max(
    Math.floor(Date.now() / 1000) - RETENTION_SEC,
    Number(options.memberCutoffSec || 0)
  );
  const fallbackMs = Math.max(statMtimeSafe(dbPath), statMtimeSafe(dbPath + '-wal')) || Date.now();

  let rows = [];
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      rows = db.prepare(STEP_SQLITE_USAGE_QUERY).all() || [];
    } finally {
      db.close();
    }
  } catch (_) {
    return { convKey, targetPath: dbPath, events };
  }

  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const row = rows[rIdx];
    if (!row || !row.metadata) continue;
    const f = decodePbFieldsSafe(row.metadata);
    if (!f || !(f[9] instanceof Uint8Array)) continue;
    const u = decodePbFieldsSafe(f[9]);
    if (!u) continue;

    const inTok = typeof u[2] === 'number' && u[2] >= 0 ? Math.floor(u[2]) : 0;
    const rawOut = typeof u[3] === 'number' && u[3] >= 0 ? Math.floor(u[3]) : 0;
    const cacheReadTok = typeof u[5] === 'number' && u[5] >= 0 ? Math.floor(u[5]) : 0;
    const thinkingTok = typeof u[10] === 'number' && u[10] >= 0 ? Math.floor(u[10]) : 0;
    const outTok = rawOut > 0 ? rawOut : thinkingTok;
    if (inTok + outTok + cacheReadTok <= 0) continue;

    const tsMs =
      decodePbTimestampMs(f[8]) ?? decodePbTimestampMs(f[7]) ?? decodePbTimestampMs(f[1]) ?? fallbackMs;
    const tsSec = Math.floor(tsMs / 1000);
    if (tsSec < cutoffSec) continue;

    const enumId = typeof u[1] === 'number' && Number.isFinite(u[1]) ? u[1] : 0;
    const modelName = SQLITE_MODEL_ENUM_MAP[enumId] || (enumId > 0 ? `model-${enumId}` : 'unknown');
    const stepIdx = row.idx !== undefined && row.idx !== null ? Number(row.idx) : rIdx;

    events.push([
      `${convKey}:${stepIdx}`,
      tsSec,
      modelName,
      inTok,
      cacheReadTok,
      outTok,
      0,
      1,
      String(options.deviceSlug || '')
    ]);
  }

  return { convKey, targetPath: dbPath, events };
}

/**
 * 发现全机所有官方端与第三方托管客户端会话源目录：
 * - 官方：Desktop (~/.gemini/antigravity)、IDE (~/.gemini/antigravity-ide)、CLI (~/.gemini/antigravity-cli)、cc-switch
 * - 第三方：Orca (agy-sessions / Windows 跨盘 .gemini/sessions / 旧版 antigravity-chat ACP)、T3 Code (~/.t3/.../antigravity-acp)、独立 ACP (~/.gemini/antigravity-acp)
 */
function discoverUsageSourceRoots(cfg) {
  if (cfg && Array.isArray(cfg.customBrainRoots) && cfg.customBrainRoots.length > 0) {
    return cfg.customBrainRoots.map((bDir) => {
      const inf = inferSurfaceFromPath(bDir);
      const appDir = inf.appDir || path.dirname(path.resolve(bDir));
      const convCandidate = path.join(appDir, 'conversations');
      return {
        surface: inf.surface || 'desktop',
        appDir,
        brainDir: bDir,
        convDir: fs.existsSync(convCandidate) ? convCandidate : ''
      };
    });
  }

  const home = os.homedir();
  const env = process.env || {};
  const list = [];
  const seenAppDirs = new Set();

  const pushAppRoot = (surface, appDir) => {
    if (!appDir) return;
    const resolved = path.resolve(appDir);
    const key = process.platform === 'linux' ? resolved : resolved.toLowerCase();
    if (seenAppDirs.has(key)) return;
    seenAppDirs.add(key);
    list.push({
      surface,
      appDir: resolved,
      brainDir: path.join(resolved, 'brain'),
      convDir: path.join(resolved, 'conversations')
    });
  };

  // 1) 官方三端优先（确保跨端 Fork 或 Orca 导入会话优先归属原生端）
  pushAppRoot('desktop', path.join(home, '.gemini', 'antigravity'));
  pushAppRoot('ide', path.join(home, '.gemini', 'antigravity-ide'));
  pushAppRoot('cli', path.join(home, '.gemini', 'antigravity-cli'));

  // 2) cc-switch 多 Profile CLI 目录
  const ccSwitchAgy = path.join(home, '.cc-switch', 'agy');
  if (fs.existsSync(ccSwitchAgy)) {
    try {
      for (const prof of fs.readdirSync(ccSwitchAgy)) {
        pushAppRoot('cli', path.join(ccSwitchAgy, prof, 'antigravity-cli'));
      }
    } catch (_) {}
  }

  const addManagedSlots = (surface, parentDir, subPathParts, slotRegex) => {
    if (!parentDir || !fs.existsSync(parentDir)) return;
    try {
      for (const ent of fs.readdirSync(parentDir, { withFileTypes: true })) {
        if (ent.isDirectory() && slotRegex.test(ent.name)) {
          pushAppRoot(surface, path.join(parentDir, ent.name, ...subPathParts));
        }
      }
    } catch (_) {}
  };

  // 3) Orca (新旧版槽位 + Windows 跨盘 .gemini/sessions/<32hex>)
  let orcaDir = env.ORCA_USER_DATA_PATH ? String(env.ORCA_USER_DATA_PATH).trim() : '';
  if (!orcaDir) {
    if (process.platform === 'darwin') {
      orcaDir = path.join(home, 'Library', 'Application Support', 'orca');
    } else if (process.platform === 'win32') {
      orcaDir = path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orca');
    } else {
      orcaDir = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca');
    }
  }
  if (orcaDir) {
    addManagedSlots('orca', path.join(orcaDir, 'agy-sessions'), [], /^[a-f0-9]{32}$/i);
    for (const legacyFolder of ['antigravity-chat', 'antigravity-agy-chat']) {
      pushAppRoot('orca', path.join(orcaDir, legacyFolder, 'antigravity-acp'));
    }
  }
  addManagedSlots('orca', path.join(home, '.gemini', 'sessions'), [], /^[a-f0-9]{32}$/i);

  // 4) T3 Code (~/.t3/{userdata,dev}/providers/antigravity/<64hex>/antigravity-acp)
  const t3Home = env.T3CODE_HOME && String(env.T3CODE_HOME).trim()
    ? String(env.T3CODE_HOME).trim()
    : path.join(home, '.t3');
  const t3States = env.T3CODE_HOME && String(env.T3CODE_HOME).trim() ? ['userdata'] : ['userdata', 'dev'];
  for (const stName of t3States) {
    addManagedSlots(
      't3code',
      path.join(t3Home, stName, 'providers', 'antigravity'),
      ['antigravity-acp'],
      /^[a-f0-9]{64}$/i
    );
  }

  // 5) 独立 ACP (Agent Client Protocol)
  pushAppRoot('acp', path.join(home, '.gemini', 'antigravity-acp'));
  if (env.GEMINI_HOME && String(env.GEMINI_HOME).trim()) {
    const customGem = String(env.GEMINI_HOME).trim().replace(/^~(?=$|[\\/])/, home);
    pushAppRoot('acp', path.join(customGem, 'antigravity-acp'));
  }

  return list;
}

const TRANSCRIPT_INC_CACHE = new Map(); // targetPath -> { byteOffset, headSig, lineCount, inheritedModel, stepMap }

/**
 * 增量字节偏移解析本地 transcript_full.jsonl / transcript.jsonl：
 * - 长对话持续追加写入时仅读取新增尾部字节，将 PreInvocation 解析耗时从 O(n) 降为 O(1) (< 0.5ms)；
 * - 始终启用本机随机密钥 HMAC-SHA256 转换会话 ID。
 */
function parseTranscriptFile(transcriptPath, fallbackConvId, options = {}) {
  const events = [];
  if (!transcriptPath) return { convKey: '', events };

  let targetPath = transcriptPath;
  if (path.basename(transcriptPath) === 'transcript.jsonl') {
    const fullCandidate = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
    if (fs.existsSync(fullCandidate)) targetPath = fullCandidate;
  }
  if (!fs.existsSync(targetPath)) return { convKey: '', events };

  let rawConvId = fallbackConvId || '';
  if (!rawConvId) {
    const parts = path.normalize(targetPath).split(path.sep);
    const brainIdx = parts.lastIndexOf('brain');
    if (brainIdx >= 0 && parts[brainIdx + 1]) {
      rawConvId = parts[brainIdx + 1];
    } else {
      rawConvId = crypto.createHash('md5').update(targetPath).digest('hex').slice(0, 12);
    }
  }

  const convKey = options.useHmacId !== false
    ? anonymizeConversationId(rawConvId, options.hmacSecret)
    : rawConvId;

  let stepMap = new Map();
  let inheritedModel = '';
  let lineCount = 0;

  try {
    const st = fs.statSync(targetPath);
    const fileSize = st.size;
    const fd = fs.openSync(targetPath, 'r');
    try {
      const headLen = Math.min(256, fileSize);
      const headBuf = Buffer.alloc(headLen);
      if (headLen > 0) fs.readSync(fd, headBuf, 0, headLen, 0);
      const headSig = crypto.createHash('md5').update(headBuf).digest('hex');

      const prevCache = TRANSCRIPT_INC_CACHE.get(targetPath);
      let readFromOffset = 0;
      if (prevCache && prevCache.headSig === headSig && fileSize >= prevCache.byteOffset) {
        readFromOffset = prevCache.byteOffset;
        stepMap = new Map(prevCache.stepMap);
        inheritedModel = prevCache.inheritedModel;
        lineCount = prevCache.lineCount;
      }

      const deltaLen = fileSize - readFromOffset;
      let consumedBytes = readFromOffset;
      if (deltaLen > 0) {
        const deltaBuf = Buffer.alloc(deltaLen);
        const bytesRead = fs.readSync(fd, deltaBuf, 0, deltaLen, readFromOffset);
        const sliceBuf = deltaBuf.subarray(0, bytesRead);
        let parseBuf = sliceBuf;
        if (sliceBuf.length > 0 && sliceBuf[sliceBuf.length - 1] === 0x0a) {
          consumedBytes = readFromOffset + sliceBuf.length;
        } else if (sliceBuf.length > 0) {
          const lastNl = sliceBuf.lastIndexOf(0x0a);
          const tailStr = sliceBuf.subarray(lastNl + 1).toString('utf8').trim();
          let tailIsCompleteJson = !tailStr;
          if (tailStr) {
            try {
              JSON.parse(tailStr);
              tailIsCompleteJson = true;
            } catch (_) {
              tailIsCompleteJson = false;
            }
          }
          if (tailIsCompleteJson) {
            parseBuf = sliceBuf;
            consumedBytes = readFromOffset + sliceBuf.length;
          } else if (lastNl >= 0) {
            parseBuf = sliceBuf.subarray(0, lastNl + 1);
            consumedBytes = readFromOffset + lastNl + 1;
          } else {
            parseBuf = Buffer.alloc(0);
            consumedBytes = readFromOffset;
          }
        }
        const chunkText = parseBuf.toString('utf8');
        const lines = chunkText.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i].trim();
          if (!line) continue;
          let obj;
          try {
            obj = JSON.parse(line);
          } catch (_) {
            continue;
          }
          const curLineIdx = lineCount++;
          if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
            const mMatch = obj.content.match(/changed setting `Model Selection` .*? to ([^\r\n.<]+)/i);
            if (mMatch && mMatch[1]) {
              inheritedModel = mMatch[1]
                .trim()
                .toLowerCase()
                .replace(/[^a-z0-9._-]+/g, '-')
                .replace(/^-|-$/g, '');
            }
          }
          const stepIdx = obj.step_index !== undefined ? Number(obj.step_index) : curLineIdx;
          if (Number.isNaN(stepIdx)) continue;
          stepMap.set(stepIdx, {
            stepIdx,
            type: obj.type,
            status: obj.status,
            createdAt: obj.created_at,
            model: normalizeModelNameWithEnum(obj.model || inheritedModel || 'unknown'),
            inTok: Math.max(0, Math.floor(Number(obj.input_tokens || 0))),
            cacheReadTok: Math.max(0, Math.floor(Number(obj.cache_read_tokens || obj.cache_read_input_tokens || 0))),
            outTok: Math.max(0, Math.floor(Number(obj.output_tokens || 0))),
            cacheWriteTok: Math.max(
              0,
              Math.floor(
                Number(obj.cache_write_tokens || obj.cache_creation_tokens || obj.cache_creation_input_tokens || 0)
              )
            )
          });
        }
      }

      if (TRANSCRIPT_INC_CACHE.size > 120) TRANSCRIPT_INC_CACHE.clear();
      TRANSCRIPT_INC_CACHE.set(targetPath, {
        byteOffset: consumedBytes,
        headSig,
        lineCount,
        inheritedModel,
        stepMap: new Map(stepMap)
      });
    } finally {
      fs.closeSync(fd);
    }
  } catch (_) {
    return { convKey, events };
  }

  const cutoffSec = Math.max(
    Math.floor(Date.now() / 1000) - RETENTION_SEC,
    Number(options.memberCutoffSec || 0)
  );

  for (const rec of stepMap.values()) {
    const hasTokens = rec.inTok > 0 || rec.cacheReadTok > 0 || rec.outTok > 0 || rec.cacheWriteTok > 0;
    if (!hasTokens) continue;
    if (rec.type === 'PLANNER_RESPONSE' && rec.status && rec.status !== 'DONE') continue;

    let tsSec = Math.floor(Date.now() / 1000);
    if (rec.createdAt !== undefined && rec.createdAt !== null) {
      if (typeof rec.createdAt === 'number') {
        tsSec = rec.createdAt > 1_000_000_000_000 ? Math.floor(rec.createdAt / 1000) : Math.floor(rec.createdAt);
      } else {
        const parsedMs = Date.parse(String(rec.createdAt));
        if (!Number.isNaN(parsedMs)) tsSec = Math.floor(parsedMs / 1000);
      }
    }
    if (tsSec < cutoffSec) continue;

    events.push([
      `${convKey}:${rec.stepIdx}`,
      tsSec,
      String(rec.model || 'unknown'),
      rec.inTok,
      rec.cacheReadTok,
      rec.outTok,
      rec.cacheWriteTok,
      1,
      String(options.deviceSlug || '')
    ]);
  }

  return { convKey, targetPath, events };
}

function loadLocalStore(dataDir) {
  const dir = ensureDir(resolveDataDir(dataDir));
  const storePath = path.join(dir, 'usage-store.json');
  const fallback = {
    version: 5,
    usingHmacIds: true,
    purgedLegacyOnCloud: false,
    lastBrainScanMs: 0,
    lastCloudSyncMs: 0,
    lastAgyPollMs: 0,
    agyCliStatus: { available: false, reason: 'not_checked' },
    lastSyncError: '',
    clientVersionBlock: null,
    otaStatus: null,              // 后台静默 OTA 热更新状态 { lastAppliedVersion, lastAppliedAt, lastCheckedAt, lastError }
    lastResyncEpoch: 0,
    memberCutoffSec: 0,
    scannedMtimes: {},
    localEvents: {},
    excludedNonFamilySteps: {},   // 非家庭组 Google 账号 / API Key 期间产生的步级隔离免计账本 { [eventId]: [tsSec, effTok, microUsd, reason] }
    accountSwitchState: null,     // 最近一次本机活跃账号核验快照
    hookAccountObs: null,         // Hook 载荷观察到的账号哈希缓存
    surfaceAccountObs: {},        // 按端独立缓存的 Hook 观察账号 { desktop, ide, cli, orca, t3code, acp }
    stepFingerprints: {},         // 跨端/Fork/Orca 导入会话步骤指纹归属表 { [fp]: [ownerConvKey, tsSec] }
    syncedEventSigs: {},
    sessionOdometer: {},          // 防删本地会话里程表 { [convKey]: { path, dir, stepCount, effTokens, lastEventSec, wipeReported } }
    pendingTamperSignals: [],     // 待上报云端的防作弊信号队列 (session.wipe)
    localAuditLogs: [],           // 本地审计日志缓存
    localSoloSamples: [],         // 本地捕获的 solo-rate 单人掉额样本
    lastUploadedPayloadSample: null, // 供 /family audit 自查展示的最近一次上传载荷脱敏快照
    calibrationSamples: {
      'gemini-5h': [],
      'gemini-weekly': [],
      '3p-5h': [],
      '3p-weekly': []
    },
    localQuotaHistory: [],
    remoteCache: {
      serverVersion: 1,
      hasAdminClaimed: false,
      adminEmail: '',
      isAdmin: false,
      isDeviceRevoked: false,
      roster: {},
      revokedDevices: {},
      memberLocks: {},
      auditLogs: [],
      soloSamples: [],
      updatedAt: null,
      policy: null,
      quotaHistory: [],
      anchors: {},
      latestOta: null,
      otaPublicKeyPem: '',
      members: {}
    }
  };
  const loaded = readJsonSafe(storePath, fallback);
  return {
    storePath,
    store: Object.assign(fallback, loaded, {
      version: 4,
      scannedMtimes: loaded.scannedMtimes || {},
      localEvents: loaded.localEvents || {},
      excludedNonFamilySteps: loaded.excludedNonFamilySteps || {},
      accountSwitchState: loaded.accountSwitchState || null,
      hookAccountObs: loaded.hookAccountObs || null,
      surfaceAccountObs:
        loaded.surfaceAccountObs && typeof loaded.surfaceAccountObs === 'object' ? loaded.surfaceAccountObs : {},
      stepFingerprints:
        loaded.stepFingerprints && typeof loaded.stepFingerprints === 'object' ? loaded.stepFingerprints : {},
      syncedEventSigs: loaded.syncedEventSigs || {},
      sessionOdometer: loaded.sessionOdometer || {},
      pendingTamperSignals: Array.isArray(loaded.pendingTamperSignals) ? loaded.pendingTamperSignals : [],
      localAuditLogs: Array.isArray(loaded.localAuditLogs) ? loaded.localAuditLogs : [],
      localSoloSamples: Array.isArray(loaded.localSoloSamples) ? loaded.localSoloSamples : [],
      ghostIncidentHistory: Array.isArray(loaded.ghostIncidentHistory) ? loaded.ghostIncidentHistory : [],
      quotaResetTracker: loaded.quotaResetTracker && typeof loaded.quotaResetTracker === 'object' ? loaded.quotaResetTracker : {},
      calibrationAlgoVersion: Number(loaded.calibrationAlgoVersion || 0),
      calibrationSamples: Object.assign(fallback.calibrationSamples, loaded.calibrationSamples || {}),
      localQuotaHistory: Array.isArray(loaded.localQuotaHistory) ? loaded.localQuotaHistory : [],
      remoteCache: Object.assign(fallback.remoteCache, loaded.remoteCache || {})
    })
  };
}

function eventSig(ev) {
  return `${ev[3]}:${ev[4]}:${ev[5]}:${ev[6] || 0}:${ev[7] || 1}`;
}

/**
 * 单调高水位写入单条本地事件：即使有人篡改本地 jsonl 改小数字，账本也只取 Math.max！
 */
function upsertLocalEventMonotonic(store, ev, fallbackDevSlug = '') {
  const id = String(ev[0]);
  const devTag = String(ev[8] || fallbackDevSlug || '');
  const prev = store.localEvents[id];
  if (!prev) {
    store.localEvents[id] = [
      id,
      Math.floor(Number(ev[1]) || 0),
      String(ev[2] || 'unknown'),
      Math.max(0, Math.floor(Number(ev[3]) || 0)),
      Math.max(0, Math.floor(Number(ev[4]) || 0)),
      Math.max(0, Math.floor(Number(ev[5]) || 0)),
      Math.max(0, Math.floor(Number(ev[6]) || 0)),
      Math.max(1, Math.floor(Number(ev[7]) || 1)),
      devTag
    ];
    return true;
  }
  const merged = [
    id,
    Math.floor(Number(prev[1]) || Number(ev[1]) || 0),
    String(ev[2] || prev[2] || 'unknown'),
    Math.max(Math.floor(Number(prev[3]) || 0), Math.floor(Number(ev[3]) || 0)),
    Math.max(Math.floor(Number(prev[4]) || 0), Math.floor(Number(ev[4]) || 0)),
    Math.max(Math.floor(Number(prev[5]) || 0), Math.floor(Number(ev[5]) || 0)),
    Math.max(Math.floor(Number(prev[6]) || 0), Math.floor(Number(ev[6]) || 0)),
    Math.max(Math.floor(Number(prev[7]) || 1), Math.floor(Number(ev[7]) || 1)),
    String(prev[8] || devTag || '')
  ];
  const changed = eventSig(prev) !== eventSig(merged) || prev[8] !== merged[8];
  store.localEvents[id] = merged;
  return changed;
}

function recordTamperSignal(store, memberId, type, title, detail) {
  const nowMs = Date.now();
  const recentDup = (store.localAuditLogs || []).some(
    (x) => x && x.type === type && nowMs - Number(x.tsMs || 0) < 10 * 60 * 1000
  );
  if (recentDup) return;

  const entry = {
    id: `loc_${nowMs}_${Math.floor(Math.random() * 1000)}`,
    tsIso: new Date(nowMs).toISOString(),
    tsMs: nowMs,
    type,
    severity: 'high',
    memberId: String(memberId || ''),
    title,
    detail
  };
  store.localAuditLogs = [...(store.localAuditLogs || []), entry].slice(-80);
  store.pendingTamperSignals = [
    ...(store.pendingTamperSignals || []),
    { type, title, detail, detectedAtIso: entry.tsIso }
  ].slice(-30);
}

function updateSessionOdometerOnParse(store, cfg, convKey, logDir, targetPath, events) {
  if (!convKey) return;
  let effTokens = 0;
  let lastEventSec = 0;
  for (const ev of events) {
    effTokens += Number(ev[3] || 0) + Number(ev[5] || 0);
    if (Number(ev[1] || 0) > lastEventSec) lastEventSec = Number(ev[1] || 0);
  }
  const stepCount = events.length;
  const prev = store.sessionOdometer[convKey];

  // 检测同一会话文件的步骤数或总有效 Token 被人为截断/改小
  if (
    prev &&
    !prev.wipeReported &&
    prev.effTokens >= 5000 &&
    (stepCount < prev.stepCount || (effTokens < prev.effTokens * 0.85 && prev.effTokens - effTokens >= 5000))
  ) {
    recordTamperSignal(
      store,
      cfg.memberId,
      'session.wipe',
      `提示：本地会话记录发生压缩或截断 (${cfg.memberId})`,
      `会话 ${convKey} 本地有效 Token 从 ${formatCompactNumber(prev.effTokens)} 变为 ${formatCompactNumber(
        effTokens
      )}（步骤 ${prev.stepCount} -> ${stepCount}，可能源于宿主压缩或手动整理）；高水位 MAX() 已保留原有用量。`
    );
    prev.wipeReported = true;
  }

  store.sessionOdometer[convKey] = {
    convKey,
    logDir,
    targetPath,
    stepCount: Math.max(prev ? prev.stepCount || 0 : 0, stepCount),
    effTokens: Math.max(prev ? prev.effTokens || 0 : 0, effTokens),
    lastEventSec: Math.max(prev ? prev.lastEventSec || 0 : 0, lastEventSec),
    wipeReported: Boolean(prev && prev.wipeReported)
  };
}

/**
 * 与云端 100% 对齐的 15 分钟整点时间桶压缩 + 单调高水位合并（零双倍计数！）
 */
function compactSingleEventList(list, cutoffSec, compactBeforeSec) {
  const recentMap = new Map();
  const bucketMap = new Map();

  for (const ev of list || []) {
    if (!Array.isArray(ev) || !ev[0]) continue;
    const id = String(ev[0]);
    const ts = Math.floor(Number(ev[1]) || 0);
    const devTag = String(ev[8] || '');
    if (ts < cutoffSec) continue;

    if (id.startsWith('b15_')) {
      const prevB = bucketMap.get(id);
      if (!prevB) {
        bucketMap.set(id, [
          id,
          ts,
          String(ev[2] || 'unknown'),
          Math.max(0, Math.floor(Number(ev[3]) || 0)),
          Math.max(0, Math.floor(Number(ev[4]) || 0)),
          Math.max(0, Math.floor(Number(ev[5]) || 0)),
          Math.max(0, Math.floor(Number(ev[6]) || 0)),
          Math.max(1, Math.floor(Number(ev[7]) || 1)),
          devTag
        ]);
      } else {
        bucketMap.set(id, [
          id,
          Math.max(Number(prevB[1]) || 0, ts),
          prevB[2],
          Math.max(prevB[3], Math.floor(Number(ev[3]) || 0)),
          Math.max(prevB[4], Math.floor(Number(ev[4]) || 0)),
          Math.max(prevB[5], Math.floor(Number(ev[5]) || 0)),
          Math.max(prevB[6], Math.floor(Number(ev[6]) || 0)),
          Math.max(prevB[7] || 1, Math.floor(Number(ev[7]) || 1)),
          String(prevB[8] || devTag || '')
        ]);
      }
    } else if (ts < compactBeforeSec) {
      const slotSec = Math.floor(ts / 900) * 900;
      const mod = String(ev[2] || 'unknown');
      const bKey = `b15_${slotSec}_${mod}${devTag ? '_' + devTag : ''}`;
      const b = bucketMap.get(bKey) || [bKey, ts, mod, 0, 0, 0, 0, 0, devTag];
      if (ts > b[1]) b[1] = ts;
      b[3] += Math.max(0, Math.floor(Number(ev[3]) || 0));
      b[4] += Math.max(0, Math.floor(Number(ev[4]) || 0));
      b[5] += Math.max(0, Math.floor(Number(ev[5]) || 0));
      b[6] += Math.max(0, Math.floor(Number(ev[6]) || 0));
      b[7] += Math.max(1, Math.floor(Number(ev[7]) || 1));
      bucketMap.set(bKey, b);
    } else {
      const prevR = recentMap.get(id);
      if (!prevR) {
        recentMap.set(id, [
          id,
          ts,
          String(ev[2] || 'unknown'),
          Math.max(0, Math.floor(Number(ev[3]) || 0)),
          Math.max(0, Math.floor(Number(ev[4]) || 0)),
          Math.max(0, Math.floor(Number(ev[5]) || 0)),
          Math.max(0, Math.floor(Number(ev[6]) || 0)),
          Math.max(1, Math.floor(Number(ev[7]) || 1)),
          devTag
        ]);
      } else {
        recentMap.set(id, [
          id,
          ts,
          prevR[2],
          Math.max(prevR[3], Math.floor(Number(ev[3]) || 0)),
          Math.max(prevR[4], Math.floor(Number(ev[4]) || 0)),
          Math.max(prevR[5], Math.floor(Number(ev[5]) || 0)),
          Math.max(prevR[6], Math.floor(Number(ev[6]) || 0)),
          Math.max(prevR[7] || 1, Math.floor(Number(ev[7]) || 1)),
          String(prevR[8] || devTag || '')
        ]);
      }
    }
  }

  return { bucketMap, recentMap };
}

function mergeEventsMonotonicLocal(listA, listB, nowSec = Math.floor(Date.now() / 1000)) {
  const cutoffSec = nowSec - RETENTION_SEC;
  const compactBeforeSec = Math.floor((nowSec - COMPACT_AFTER_SEC) / 900) * 900;

  const compA = compactSingleEventList(listA, cutoffSec, compactBeforeSec);
  const compB = compactSingleEventList(listB, cutoffSec, compactBeforeSec);

  const mergedMap = new Map();
  const putMax = (id, item) => {
    const prev = mergedMap.get(id);
    if (!prev) {
      mergedMap.set(id, item);
    } else {
      mergedMap.set(id, [
        id,
        Math.max(Number(prev[1]) || 0, Number(item[1]) || 0),
        item[2] || prev[2],
        Math.max(prev[3], item[3]),
        Math.max(prev[4], item[4]),
        Math.max(prev[5], item[5]),
        Math.max(prev[6], item[6]),
        Math.max(prev[7] || 1, item[7] || 1),
        String(prev[8] || item[8] || '')
      ]);
    }
  };

  for (const [k, v] of compA.bucketMap) putMax(k, v);
  for (const [k, v] of compB.bucketMap) {
    // 兼容过渡期：若云端已有未带设备后缀的同时间片旧桶，直接合并到旧桶避免重复计数
    const untaggedKey = `b15_${v[1]}_${v[2]}`;
    if (k !== untaggedKey && mergedMap.has(untaggedKey)) {
      putMax(untaggedKey, [untaggedKey, v[1], v[2], v[3], v[4], v[5], v[6], v[7], v[8]]);
    } else {
      putMax(k, v);
    }
  }
  for (const [k, v] of compA.recentMap) putMax(k, v);
  for (const [k, v] of compB.recentMap) putMax(k, v);

  return Array.from(mergedMap.values()).sort((a, b) => a[1] - b[1]);
}

function pruneLocalStore(store) {
  const nowSec = Math.floor(Date.now() / 1000);
  const cutoffSec = Math.max(nowSec - RETENTION_SEC, Number(store.memberCutoffSec || 0));
  for (const [id, ev] of Object.entries(store.localEvents)) {
    if (!Array.isArray(ev) || Number(ev[1]) < cutoffSec) {
      delete store.localEvents[id];
      delete store.syncedEventSigs[id];
    }
  }
  for (const [id, rec] of Object.entries(store.excludedNonFamilySteps || {})) {
    const recTs = Array.isArray(rec) ? Number(rec[0] || 0) : 0;
    if (recTs > 0 && recTs < cutoffSec) {
      delete store.excludedNonFamilySteps[id];
    }
  }
  for (const [ck, odo] of Object.entries(store.sessionOdometer || {})) {
    if (!odo || Number(odo.lastEventSec || 0) < cutoffSec) {
      delete store.sessionOdometer[ck];
    }
  }
  for (const [fp, rec] of Object.entries(store.stepFingerprints || {})) {
    const recTs = Array.isArray(rec) ? Number(rec[1] || 0) : 0;
    if (recTs > 0 && recTs < cutoffSec) {
      delete store.stepFingerprints[fp];
    }
  }
  if (Array.isArray(store.localQuotaHistory) && store.localQuotaHistory.length > 200) {
    store.localQuotaHistory = store.localQuotaHistory.slice(store.localQuotaHistory.length - 200);
  }
}

/**
 * 按步级过滤并写入事件：
 * - 已在 localEvents 中的家庭组步骤：保持单调高水位更新；
 * - 已在 excludedNonFamilySteps 中的非家庭组步骤：即使切回家庭号后同一会话继续聊天，也永久跳过绝不误追计；
 * - 新步骤：若当前处于非家庭组账号 (mismatch) 或自费 API Key 模式，且步骤产生时间 >= 切号时间点 (防切号洗白旧账)，自动记入免计账本而不写入家庭池！
 */
function computeStepDedupFingerprint(ev) {
  if (!Array.isArray(ev)) return '';
  const inTok = Math.max(0, Math.floor(Number(ev[3]) || 0));
  const cacheReadTok = Math.max(0, Math.floor(Number(ev[4]) || 0));
  const outTok = Math.max(0, Math.floor(Number(ev[5]) || 0));
  if (inTok + cacheReadTok + outTok < 64) return '';
  const tsSec = Math.floor(Number(ev[1]) || 0);
  const pool = classifyModelPool(ev[2]);
  return `${tsSec}|${pool}|${inTok}|${cacheReadTok}|${outTok}`;
}

function ingestParsedEventsWithAccountFilter(store, cfg, parsedEvents, acctSwitchState, profileExemptReason = '') {
  store.excludedNonFamilySteps = store.excludedNonFamilySteps || {};
  store.stepFingerprints = store.stepFingerprints || {};
  const familyCountedEvents = [];
  let addedFamilyCount = 0;
  let changed = false;

  const isGlobalExempt = Boolean(acctSwitchState && acctSwitchState.isNonFamilyExempt);
  const mismatchCutoffMs = isGlobalExempt ? Math.max(0, Number(acctSwitchState.mismatchSinceMs || 0) - 5000) : 0;
  const minMemberCutoffSec = Math.max(0, Number(store.memberCutoffSec || 0));

  for (const ev of parsedEvents || []) {
    if (!Array.isArray(ev) || Math.floor(Number(ev[1]) || 0) < minMemberCutoffSec) continue;
    const id = String(ev[0]);
    const convKeyPrefix = id.includes(':') ? id.slice(0, id.lastIndexOf(':')) : id;
    if (store.localEvents[id]) {
      // 同会话同时存在 JSONL 与 SQLite .db 时：保留更具体的模型名（避免 'gemini-4-hydrogen' 覆盖 'gemini-4-hydrogen-high'）
      const prevEv = store.localEvents[id];
      const mergedEv =
        prevEv && prevEv[2] && prevEv[2] !== 'unknown' && String(prevEv[2]).length >= String(ev[2] || '').length
          ? [ev[0], ev[1], prevEv[2], ev[3], ev[4], ev[5], ev[6], ev[7], ev[8]]
          : ev;
      if (upsertLocalEventMonotonic(store, mergedEv, cfg.deviceSlug)) changed = true;
      familyCountedEvents.push(store.localEvents[id]);
      continue;
    }
    if (store.excludedNonFamilySteps[id]) {
      continue;
    }

    // 跨会话克隆 / Fork / Orca 迁移步指纹去重：若另一父会话已拥有相同 (时间戳, 池, 入/缓读/出 Token) 的历史步，跳过防重复入账
    const fp = computeStepDedupFingerprint(ev);
    if (fp) {
      const existingOwner = store.stepFingerprints[fp];
      if (Array.isArray(existingOwner) && existingOwner[0] && existingOwner[0] !== convKeyPrefix) {
        continue;
      }
    }

    const evTsSec = Math.floor(Number(ev[1]) || 0);
    const evTsMs = evTsSec * 1000;
    const exemptByProfile = profileExemptReason === 'api_key' || profileExemptReason === 'mismatch';
    const exemptByActiveSwitch = isGlobalExempt && evTsMs >= mismatchCutoffMs;

    if (exemptByProfile || exemptByActiveSwitch) {
      const effTok = Math.max(0, Math.floor(Number(ev[3]) || 0)) + Math.max(0, Math.floor(Number(ev[5]) || 0));
      const { microUsd } = computeEventMicroUsd(ev);
      const reason =
        profileExemptReason === 'api_key' || (acctSwitchState && acctSwitchState.status === 'api_key')
          ? 'api_key'
          : 'mismatch';
      store.excludedNonFamilySteps[id] = [evTsSec, effTok, microUsd, reason];
      if (fp && !store.stepFingerprints[fp]) {
        store.stepFingerprints[fp] = [convKeyPrefix, evTsSec];
      }
      changed = true;
      continue;
    }

    if (fp && !store.stepFingerprints[fp]) {
      store.stepFingerprints[fp] = [convKeyPrefix, evTsSec];
    }
    addedFamilyCount++;
    if (upsertLocalEventMonotonic(store, ev, cfg.deviceSlug)) changed = true;
    familyCountedEvents.push(ev);
  }

  return { familyCountedEvents, addedFamilyCount, changed };
}

function buildSurfaceSwitchSnapshot(surfaceDet, store) {
  if (!surfaceDet || !surfaceDet.isNonFamilyExempt) {
    return { status: surfaceDet ? surfaceDet.status : 'unverified', isNonFamilyExempt: false, mismatchSinceMs: 0 };
  }
  const nowMs = Date.now();
  const mismatchSinceMs =
    surfaceDet.sourceMtimeMs > 0 ? Math.min(nowMs, surfaceDet.sourceMtimeMs) : nowMs;
  return {
    status: surfaceDet.status,
    isNonFamilyExempt: true,
    mismatchSinceMs
  };
}

function scanLocalBrainTranscripts(store, cfg, forceFull = false) {
  const acctDet = detectLocalActiveAccount(cfg, store);
  syncStoreAccountSwitchState(store, acctDet);

  const useHmacId = true;
  if (!store.usingHmacIds) {
    store.usingHmacIds = true;
    store.scannedMtimes = {};
    store.localEvents = {};
    store.stepFingerprints = {};
    store.syncedEventSigs = {};
    store.sessionOdometer = {};
    forceFull = true;
  }

  const sourceRoots = discoverUsageSourceRoots(cfg);
  const nowSec = Math.floor(Date.now() / 1000);
  const cutoffMs = Date.now() - RETENTION_SEC * 1000;
  const seenJsonlConvIds = new Set();
  const seenDbConvKeys = new Set();
  let addedCount = 0;

  for (const rootSpec of sourceRoots) {
    const surfDet = detectSurfaceAccount(rootSpec.surface, rootSpec.appDir, cfg, store);
    const surfSwitch = buildSurfaceSwitchSnapshot(surfDet, store);
    const profileExemptReason =
      surfDet.isNonFamilyExempt ? (surfDet.status === 'api_key' ? 'api_key' : 'mismatch') : '';

    // A) 扫描 JSONL 轨 (brain/<convId>/.system_generated/logs/transcript_full.jsonl)
    if (rootSpec.brainDir && fs.existsSync(rootSpec.brainDir)) {
      let convDirs = [];
      try {
        convDirs = fs.readdirSync(rootSpec.brainDir);
      } catch (_) {
        convDirs = [];
      }

      const jsonlCandidates = [];
      for (const convId of convDirs) {
        if (!/^[a-zA-Z0-9_-]+$/.test(convId)) continue;
        if (seenJsonlConvIds.has(`${rootSpec.surface}:${convId}`)) continue;
        const logDir = path.join(rootSpec.brainDir, convId, '.system_generated', 'logs');
        const fullPath = path.join(logDir, 'transcript_full.jsonl');
        const compactPath = path.join(logDir, 'transcript.jsonl');
        const tPath = fs.existsSync(fullPath) ? fullPath : compactPath;
        try {
          if (!fs.existsSync(tPath)) continue;
          const stat = fs.statSync(tPath);
          jsonlCandidates.push({ convId, logDir, tPath, mtimeMs: stat.mtimeMs });
        } catch (_) {}
      }
      // 父会话（更早 mtime）优先扫描，保证 Fork 会话步骤指纹稳定归属原会话
      jsonlCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs);

      for (const item of jsonlCandidates) {
        seenJsonlConvIds.add(`${rootSpec.surface}:${item.convId}`);
        if (item.mtimeMs < cutoffMs) continue;
        const prevMtime = store.scannedMtimes[item.tPath] || 0;
        if (!forceFull && item.mtimeMs <= prevMtime) continue;

        const parsed = parseTranscriptFile(item.tPath, item.convId, {
          useHmacId,
          hmacSecret: cfg.hmacSecret,
          deviceSlug: cfg.deviceSlug,
          memberCutoffSec: store.memberCutoffSec || 0
        });
        const ing = ingestParsedEventsWithAccountFilter(
          store,
          cfg,
          parsed.events,
          surfSwitch,
          profileExemptReason
        );
        addedCount += ing.addedFamilyCount;
        if (ing.familyCountedEvents.length > 0 || store.sessionOdometer[parsed.convKey]) {
          updateSessionOdometerOnParse(
            store,
            cfg,
            parsed.convKey,
            item.logDir,
            item.tPath,
            ing.familyCountedEvents
          );
        }
        store.scannedMtimes[item.tPath] = item.mtimeMs;
      }
    }

    // B) 扫描 SQLite 轨 (conversations/<convId>.db + .db-wal，覆盖 T3 Code / Orca / ACP 及上下文压缩步)
    if (rootSpec.convDir && fs.existsSync(rootSpec.convDir) && getNodeSqliteDatabaseSync()) {
      let dbEntries = [];
      try {
        dbEntries = fs.readdirSync(rootSpec.convDir);
      } catch (_) {
        dbEntries = [];
      }

      const dbCandidates = [];
      for (const fname of dbEntries) {
        if (!/\.(?:db|sqlite|sqlite3)$/i.test(fname)) continue;
        const convId = fname.replace(/\.(?:db|sqlite|sqlite3)$/i, '');
        if (!/^[a-zA-Z0-9_-]+$/.test(convId)) continue;
        if (seenDbConvKeys.has(`${rootSpec.surface}:${convId}`)) continue;
        const dbPath = path.join(rootSpec.convDir, fname);
        try {
          const baseMtime = statMtimeSafe(dbPath);
          if (!baseMtime) continue;
          const walMtime = statMtimeSafe(dbPath + '-wal');
          const effMtime = Math.max(baseMtime, walMtime);
          dbCandidates.push({ convId, dbPath, mtimeMs: effMtime });
        } catch (_) {}
      }
      dbCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs);

      for (const item of dbCandidates) {
        seenDbConvKeys.add(`${rootSpec.surface}:${item.convId}`);
        if (item.mtimeMs < cutoffMs) continue;
        const prevMtime = store.scannedMtimes[item.dbPath] || 0;
        if (!forceFull && item.mtimeMs <= prevMtime) continue;

        const parsed = parseConversationSqliteDb(item.dbPath, item.convId, {
          useHmacId,
          hmacSecret: cfg.hmacSecret,
          deviceSlug: cfg.deviceSlug,
          memberCutoffSec: store.memberCutoffSec || 0
        });
        const ing = ingestParsedEventsWithAccountFilter(
          store,
          cfg,
          parsed.events,
          surfSwitch,
          profileExemptReason
        );
        addedCount += ing.addedFamilyCount;
        if (
          (ing.familyCountedEvents.length > 0 || store.sessionOdometer[parsed.convKey]) &&
          !(store.sessionOdometer[parsed.convKey] && store.sessionOdometer[parsed.convKey].logDir)
        ) {
          updateSessionOdometerOnParse(
            store,
            cfg,
            parsed.convKey,
            '',
            item.dbPath,
            ing.familyCountedEvents
          );
          if (store.sessionOdometer[parsed.convKey]) {
            store.sessionOdometer[parsed.convKey].dbPath = item.dbPath;
          }
        }
        store.scannedMtimes[item.dbPath] = item.mtimeMs;
      }
    }
  }

  // 【防作弊 session.wipe】检查最近 7 天内有消耗的会话目录/日志或 SQLite 会话库是否被物理删除
  const recent7dSec = nowSec - 7 * 24 * 3600;
  for (const [convKey, odo] of Object.entries(store.sessionOdometer || {})) {
    if (!odo || odo.wipeReported) continue;
    if (Number(odo.effTokens || 0) < 5000 || Number(odo.lastEventSec || 0) < recent7dSec) continue;
    let fileStillExists = true;
    if (odo.logDir) {
      const hasFull = fs.existsSync(path.join(odo.logDir, 'transcript_full.jsonl'));
      const hasCompact = fs.existsSync(path.join(odo.logDir, 'transcript.jsonl'));
      fileStillExists = hasFull || hasCompact;
    } else if (odo.dbPath) {
      fileStillExists = fs.existsSync(odo.dbPath);
    } else {
      continue;
    }
    if (!fileStillExists) {
      odo.wipeReported = true;
      recordTamperSignal(
        store,
        cfg.memberId,
        'session.wipe',
        `提示：近期会话日志文件已清理或移除 (${cfg.memberId})`,
        `近 7 天活跃会话 (${convKey}，累计 ${formatCompactNumber(
          odo.effTokens
        )} 有效 Token / ${odo.stepCount} 步) 的本地日志文件已不存在（可能为手动清理对话）；高水位账本已保留原有用量不予扣减。`
      );
    }
  }

  store.lastBrainScanMs = Date.now();
  pruneLocalStore(store);
  return addedCount;
}

function ingestSingleTranscript(dataDir, transcriptPath, conversationId, hookPayload = null) {
  const cfg = loadConfig(dataDir, '', { fast: true });
  const { storePath, store } = loadLocalStore(cfg.dataDir);
  const surfDet = detectLocalActiveAccount(cfg, store, { transcriptPath, hookPayload });
  const surfSwitch = buildSurfaceSwitchSnapshot(surfDet, store);
  const uiAcctDet = transcriptPath ? detectLocalActiveAccount(cfg, store) : surfDet;
  const { changed: acctStateChanged } = syncStoreAccountSwitchState(store, uiAcctDet);

  if (cfg.policy.collectionPaused) {
    if (acctStateChanged) writeJsonAtomic(storePath, store);
    return { storePath, store, changed: acctStateChanged };
  }

  const useHmacId = true;
  if (!store.usingHmacIds) {
    store.usingHmacIds = true;
  }
  let changed = acctStateChanged;
  const prevTamperCount = (store.pendingTamperSignals || []).length;

  if (transcriptPath && fs.existsSync(transcriptPath)) {
    const profileExemptReason = surfDet.isNonFamilyExempt
      ? surfDet.status === 'api_key'
        ? 'api_key'
        : 'mismatch'
      : checkTranscriptProfileExemption(transcriptPath, cfg, store, hookPayload);
    const isSqliteFile = /\.(?:db|sqlite|sqlite3)$/i.test(transcriptPath);
    const parsed = isSqliteFile
      ? parseConversationSqliteDb(transcriptPath, conversationId, {
          useHmacId,
          hmacSecret: cfg.hmacSecret,
          deviceSlug: cfg.deviceSlug,
          memberCutoffSec: store.memberCutoffSec || 0
        })
      : parseTranscriptFile(transcriptPath, conversationId, {
          useHmacId,
          hmacSecret: cfg.hmacSecret,
          deviceSlug: cfg.deviceSlug,
          memberCutoffSec: store.memberCutoffSec || 0
        });
    const ing = ingestParsedEventsWithAccountFilter(
      store,
      cfg,
      parsed.events,
      surfSwitch,
      profileExemptReason
    );
    if (ing.changed) changed = true;
    if (ing.familyCountedEvents.length > 0 || store.sessionOdometer[parsed.convKey]) {
      updateSessionOdometerOnParse(
        store,
        cfg,
        parsed.convKey,
        isSqliteFile ? '' : path.dirname(transcriptPath),
        transcriptPath,
        ing.familyCountedEvents
      );
      if (isSqliteFile && store.sessionOdometer[parsed.convKey]) {
        store.sessionOdometer[parsed.convKey].dbPath = transcriptPath;
      }
    }
    try {
      const baseMtime = fs.statSync(transcriptPath).mtimeMs;
      const walMtime = isSqliteFile ? statMtimeSafe(transcriptPath + '-wal') : 0;
      store.scannedMtimes[transcriptPath] = Math.max(baseMtime, walMtime);
    } catch (_) {}
  }

  if (!store.lastBrainScanMs || Date.now() - store.lastBrainScanMs > 5 * 60 * 1000) {
    const prevExclCount = Object.keys(store.excludedNonFamilySteps || {}).length;
    const added = scanLocalBrainTranscripts(store, cfg, false);
    if (added > 0 || Object.keys(store.excludedNonFamilySteps || {}).length !== prevExclCount) {
      changed = true;
    }
  }

  if ((store.pendingTamperSignals || []).length !== prevTamperCount) {
    changed = true;
  }

  if (changed) {
    pruneLocalStore(store);
    writeJsonAtomic(storePath, store);
  }

  return { storePath, store, changed };
}

function generateEnrollCodeLocal() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = (len) =>
    Array.from({ length: len }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return `AGY-${part(4)}-${part(4)}`;
}

function generateInviteTokenLocal() {
  return 'inv_' + crypto.randomBytes(16).toString('hex');
}

function generateDeviceTokenLocal() {
  return 'dtok_' + crypto.randomBytes(24).toString('hex');
}

function sha256HexLocal(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

/**
 * ======================== 单人在线掉额率审计 (solo-rate / rate.underreport) ========================
 * 捕获单个周期窗口内官方掉电 >= 3.0% 且单一成员贡献 >= 92% 全组消耗 (>=$0.30) 的纯净样本，
 * 跨成员对比同一配额桶的中位数 $/1% 换算率；若某人长期显著低于同伴中位数 (ratio <= 0.68)，标记疑似按比例少报！
 */
function medianOfNumbers(arr) {
  if (!arr || arr.length === 0) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 !== 0 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function extractNewSoloSamples(membersMap, rosterMap, quotaHistory, existingSamples = []) {
  const hist = Array.isArray(quotaHistory) ? quotaHistory : [];
  if (hist.length < 2) return [];

  // 若花名册中存在尚未绑定任何设备的活跃成员，单人归因可能混入未装设备消耗，仅在全员已装或无未装成员时采集纯净样本
  const uninstalledActiveCount = Object.values(rosterMap || {}).filter((r) => {
    if (!r || r.active === false) return false;
    const em = String(r.email || '').toLowerCase();
    const m = membersMap[em];
    const devs = m && m.devices ? Object.values(m.devices).filter((d) => !d.revoked) : [];
    return devs.length === 0;
  }).length;
  if (uninstalledActiveCount > 0) return [];

  const existingKeys = new Set((existingSamples || []).map((x) => x && x.key).filter(Boolean));
  const newSamples = [];
  const bucketDefs = [
    { id: 'gemini-5h', pool: 'gemini' },
    { id: 'gemini-weekly', pool: 'gemini' },
    { id: '3p-5h', pool: '3p' },
    { id: '3p-weekly', pool: '3p' }
  ];

  for (let i = 1; i < hist.length; i++) {
    const s1 = hist[i - 1];
    const s2 = hist[i];
    if (!s1 || !s2 || s2.tsMs <= s1.tsMs) continue;
    if (s2.tsMs - s1.tsMs > 45 * 60 * 1000) continue;

    const wStartSec = Math.floor((s1.tsMs - 60000) / 1000);
    const wEndSec = Math.ceil((s2.tsMs + 60000) / 1000);

    for (const def of bucketDefs) {
      const b1 = s1.buckets && s1.buckets[def.id];
      const b2 = s2.buckets && s2.buckets[def.id];
      if (!b1 || !b2 || b1.usedPct === null || b2.usedPct === null) continue;
      if (b1.resetMs && b2.resetMs && Math.abs(b2.resetMs - b1.resetMs) > 5 * 60 * 1000) continue;

      const deltaPct = b2.usedPct - b1.usedPct;
      if (deltaPct < 3.0) continue;

      const key = `${def.id}_${s1.tsMs}_${s2.tsMs}`;
      if (existingKeys.has(key)) continue;

      let totalMicro = 0;
      let topMemberId = '';
      let topMicro = 0;
      let topTokens = 0;

      for (const [mId, mObj] of Object.entries(membersMap || {})) {
        let mMicro = 0;
        let mTok = 0;
        for (const ev of (mObj && mObj.events) || []) {
          if (!Array.isArray(ev)) continue;
          const ts = Number(ev[1] || 0);
          if (ts < wStartSec || ts > wEndSec) continue;
          const priced = computeEventMicroUsd(ev);
          if (priced.pool !== def.pool) continue;
          mMicro += priced.microUsd;
          mTok += Number(ev[3] || 0) + Number(ev[5] || 0);
        }
        totalMicro += mMicro;
        if (mMicro > topMicro) {
          topMicro = mMicro;
          topTokens = mTok;
          topMemberId = mId;
        }
      }

      const totalUsd = totalMicro / 1_000_000;
      const topUsd = topMicro / 1_000_000;
      if (totalUsd >= 0.3 && topMemberId && topMicro / totalMicro >= 0.92) {
        const sample = {
          key,
          tsMs: s2.tsMs,
          bucketId: def.id,
          pool: def.pool,
          memberId: topMemberId,
          dropPct: Math.round(deltaPct * 100) / 100,
          usd: Math.round(topUsd * 10000) / 10000,
          effTokens: topTokens,
          usdPer1Pct: Math.round((topUsd / deltaPct) * 10000) / 10000,
          tokPer1Pct: Math.round(topTokens / deltaPct)
        };
        newSamples.push(sample);
        existingKeys.add(key);
      }
    }
  }

  return newSamples;
}

function evaluateSoloRates(soloSamples = []) {
  const byBucket = {};
  for (const s of soloSamples || []) {
    if (!s || !s.bucketId || !s.memberId || !(s.usdPer1Pct > 0)) continue;
    if (!byBucket[s.bucketId]) byBucket[s.bucketId] = [];
    byBucket[s.bucketId].push(s);
  }

  const rows = [];
  const alerts = [];

  for (const [bucketId, list] of Object.entries(byBucket)) {
    const byMember = {};
    for (const s of list) {
      if (!byMember[s.memberId]) byMember[s.memberId] = [];
      byMember[s.memberId].push(s);
    }

    for (const [memberId, mList] of Object.entries(byMember)) {
      const peerList = list.filter((s) => s.memberId !== memberId);
      const memberMedianUsd1Pct = medianOfNumbers(mList.map((s) => s.usdPer1Pct));
      const memberMedianTok1Pct = Math.round(medianOfNumbers(mList.map((s) => s.tokPer1Pct || 0)));
      const peerMedianUsd1Pct = peerList.length > 0 ? medianOfNumbers(peerList.map((s) => s.usdPer1Pct)) : 0;
      const totalDropPct = Math.round(mList.reduce((acc, x) => acc + Number(x.dropPct || 0), 0) * 10) / 10;
      const ratio =
        peerMedianUsd1Pct > 0 ? Math.round((memberMedianUsd1Pct / peerMedianUsd1Pct) * 100) / 100 : null;

      const flagged = Boolean(
        mList.length >= 3 &&
          totalDropPct >= 10 &&
          peerList.length >= 3 &&
          ratio !== null &&
          ratio <= 0.68
      );

      const row = {
        bucketId,
        memberId,
        sampleCount: mList.length,
        peerSampleCount: peerList.length,
        totalDropPct,
        memberMedianUsd1Pct: Math.round(memberMedianUsd1Pct * 100) / 100,
        memberMedianTok1Pct,
        peerMedianUsd1Pct: Math.round(peerMedianUsd1Pct * 100) / 100,
        ratio,
        flagged
      };
      rows.push(row);

      if (flagged) {
        alerts.push({
          id: `solo_${bucketId}_${memberId}`,
          type: 'rate.underreport',
          severity: 'high',
          memberId,
          bucketId,
          title: `疑似按比例缩水少报 (${memberId} · ${bucketId})`,
          detail: `在 ${mList.length} 段单人活跃窗口（共消耗官方 ${totalDropPct}%）中，该成员每掉 1% 官方额度仅上报 $${row.memberMedianUsd1Pct}，仅为家庭同伴基准 ($${row.peerMedianUsd1Pct}/1%) 的 ${Math.round(
            ratio * 100
          )}%，疑似修改本地采集代码按比例少报。`
        });
      }
    }
  }

  rows.sort((a, b) => (a.ratio ?? 99) - (b.ratio ?? 99));
  return { rows, alerts };
}

function syncViaSharedFolder(cfg, store, options = {}) {
  if (!cfg.sharedDir || cfg.syncMode === 'local_only') return null;
  const membersDir = ensureDir(path.join(cfg.sharedDir, 'members'));
  const anchorsPath = path.join(cfg.sharedDir, 'family-anchors.json');
  const policyPath = path.join(cfg.sharedDir, 'family-policy.json');
  const adminMetaPath = path.join(cfg.sharedDir, 'family-admin.json');
  const rosterPath = path.join(cfg.sharedDir, 'family-roster.json');
  const revokedPath = path.join(cfg.sharedDir, 'family-revoked.json');
  const credentialsPath = path.join(cfg.sharedDir, 'family-credentials.json');
  const historyPath = path.join(cfg.sharedDir, 'quota-history.json');
  const auditPath = path.join(cfg.sharedDir, 'family-audit.json');

  let adminMeta = readJsonSafe(adminMetaPath, { adminKeyHash: '', adminEmail: '' });
  const myAdminHash = cfg.adminKey
    ? crypto.createHash('sha256').update(cfg.adminKey).digest('hex')
    : '';
  if (!adminMeta.adminKeyHash && myAdminHash) {
    adminMeta = { adminKeyHash: myAdminHash, adminEmail: cfg.memberEmail || cfg.memberName };
    writeJsonAtomic(adminMetaPath, adminMeta);
  }
  const isAdmin = Boolean(myAdminHash && adminMeta.adminKeyHash === myAdminHash);

  let roster = readJsonSafe(rosterPath, {});
  let revokedDevices = readJsonSafe(revokedPath, {});
  let credStore = readJsonSafe(credentialsPath, { legacyKeyDisabled: true, deviceCredentials: {} });
  if (!credStore || typeof credStore !== 'object') credStore = { legacyKeyDisabled: true, deviceCredentials: {} };
  credStore.legacyKeyDisabled = true;
  if (!credStore.deviceCredentials || typeof credStore.deviceCredentials !== 'object') {
    credStore.deviceCredentials = {};
  }
  let credDirty = false;
  const revokeLocalCreds = (filterEmail, filterDev) => {
    const emNorm = filterEmail ? String(filterEmail).trim().toLowerCase() : '';
    const devNorm = filterDev ? String(filterDev).trim() : '';
    for (const [h, c] of Object.entries(credStore.deviceCredentials)) {
      if (!c) continue;
      const mEm = emNorm && String(c.email || '').toLowerCase() === emNorm;
      const mDev = devNorm && String(c.deviceSlug || '') === devNorm;
      if ((emNorm && !devNorm && mEm) || (!emNorm && devNorm && mDev) || (emNorm && devNorm && mEm && mDev)) {
        delete credStore.deviceCredentials[h];
        credDirty = true;
      }
    }
  };
  const issueLocalCred = (email, devSlug, hostname, migrated) => {
    const emNorm = String(email || '').trim().toLowerCase();
    revokeLocalCreds(emNorm, devSlug);
    const plain = generateDeviceTokenLocal();
    const h = sha256HexLocal(plain);
    const nowIso = new Date().toISOString();
    credStore.deviceCredentials[h] = {
      email: emNorm,
      deviceSlug: devSlug,
      hostname: hostname || 'PC',
      migratedFromLegacyKey: Boolean(migrated),
      createdAt: nowIso,
      lastUsedAt: nowIso
    };
    credDirty = true;
    return { plainToken: plain, cred: credStore.deviceCredentials[h] };
  };

  let auditLogs = readJsonSafe(auditPath, []);
  if (!Array.isArray(auditLogs)) auditLogs = [];
  let enrolledMember = null;
  let issuedDeviceToken = '';
  let authenticatedCred = null;

  if (isAdmin && cfg.memberEmail && !roster[cfg.memberEmail]) {
    roster[cfg.memberEmail] = {
      email: cfg.memberEmail,
      displayName: cfg.displayName || cfg.memberEmail.split('@')[0],
      role: 'admin',
      active: true,
      customQuotaPct: null,
      enrollCode: generateEnrollCodeLocal(),
      pendingInviteToken: generateInviteTokenLocal(),
      createdAt: new Date().toISOString()
    };
    writeJsonAtomic(rosterPath, roster);
  }
  let rosterTokensFilled = false;
  for (const rSeat of Object.values(roster)) {
    if (rSeat && rSeat.active !== false && !rSeat.pendingInviteToken) {
      rSeat.pendingInviteToken = generateInviteTokenLocal();
      rosterTokensFilled = true;
    }
  }
  if (rosterTokensFilled) writeJsonAtomic(rosterPath, roster);

  let sharedPolicy = normalizePolicy(readJsonSafe(policyPath, cfg.policy));

  if (options.action === 'roster_upsert') {
    if (!isAdmin) throw new Error('权限拒绝：仅管理员可管理家庭花名册');
    const em = String(options.targetEmail || '').trim().toLowerCase();
    if (!isValidEmail(em)) throw new Error('请输入有效的成员 Google 邮箱');
    const ex = roster[em];
    const activeCount = Object.values(roster).filter((r) => r.active !== false).length;
    if (!ex && activeCount >= 6) throw new Error('家庭组活跃成员已达 6 人上限');
    let customQ = options.customQuotaPct;
    if (customQ === '' || customQ === null) customQ = null;
    else if (customQ !== undefined && !Number.isNaN(Number(customQ))) {
      customQ = Math.min(100, Math.max(0, Math.round(Number(customQ) * 100) / 100));
    } else {
      customQ = ex && ex.customQuotaPct !== undefined ? ex.customQuotaPct : null;
    }
    const nextActive =
      options.targetActive !== undefined ? Boolean(options.targetActive) : ex ? ex.active !== false : true;
    roster[em] = {
      email: em,
      displayName: String(options.targetDisplayName || (ex && ex.displayName) || em.split('@')[0]).trim(),
      role: em === adminMeta.adminEmail ? 'admin' : 'member',
      active: nextActive,
      customQuotaPct: customQ,
      enrollCode: options.regenerateCode || !ex || !ex.enrollCode ? generateEnrollCodeLocal() : ex.enrollCode,
      pendingInviteToken:
        options.regenerateCode || !ex || !ex.pendingInviteToken
          ? generateInviteTokenLocal()
          : ex.pendingInviteToken,
      createdAt: (ex && ex.createdAt) || new Date().toISOString()
    };
    if (!nextActive) revokeLocalCreds(em, '');
    writeJsonAtomic(rosterPath, roster);
  } else if (options.action === 'roster_remove') {
    if (!isAdmin) throw new Error('仅管理员可移除成员');
    const em = String(options.targetEmail || '').trim().toLowerCase();
    delete roster[em];
    revokeLocalCreds(em, '');
    writeJsonAtomic(rosterPath, roster);
  } else if (options.action === 'set_member_lock') {
    if (!isAdmin) throw new Error('仅管理员可锁定或解锁成员');
    const em = String(options.targetEmail || '').trim().toLowerCase();
    const list = (sharedPolicy.manualLockedEmails || []).filter((x) => x !== em);
    if (options.locked) list.push(em);
    sharedPolicy.manualLockedEmails = list;
    writeJsonAtomic(policyPath, sharedPolicy);
  } else if (options.action === 'clear_audit_logs') {
    if (!isAdmin) throw new Error('仅管理员可清空审计日志');
    auditLogs = [];
    writeJsonAtomic(auditPath, auditLogs);
  } else if (options.action === 'set_device_revoked') {
    if (!isAdmin) throw new Error('仅管理员可吊销或恢复设备');
    if (options.revoked) {
      revokedDevices[options.targetDeviceSlug] = {
        memberId: options.targetMemberId,
        revokedAt: new Date().toISOString()
      };
      revokeLocalCreds('', options.targetDeviceSlug);
    } else {
      delete revokedDevices[options.targetDeviceSlug];
    }
    writeJsonAtomic(revokedPath, revokedDevices);
  } else if (options.action === 'purge_device') {
    if (!isAdmin) throw new Error('仅管理员可移除设备及清理数据');
    const pMem = String(options.targetMemberId || '').trim().toLowerCase();
    const pDev = String(options.targetDeviceSlug || '').trim();
    revokedDevices[pDev] = { memberId: pMem, revokedAt: new Date().toISOString(), purged: true };
    revokeLocalCreds('', pDev);
    writeJsonAtomic(revokedPath, revokedDevices);
    const mFile = path.join(membersDir, `${sanitizeSlug(pMem)}.json`);
    const mData = readJsonSafe(mFile, null);
    if (mData) {
      if (mData.devices) delete mData.devices[pDev];
      const clearUntagged = Boolean(options.alsoClearUntagged);
      mData.events = (mData.events || []).filter((ev) => {
        if (!Array.isArray(ev)) return false;
        const evDev = String(ev[8] || '');
        if (evDev === pDev) return false;
        if (clearUntagged && !evDev) return false;
        return true;
      });
      if (clearUntagged) mData.resyncEpoch = Date.now();
      writeJsonAtomic(mFile, mData);
    }
    sharedPolicy.baselineResetAtMs = Date.now();
    writeJsonAtomic(policyPath, sharedPolicy);
  } else if (options.action === 'reset_member_events') {
    if (!isAdmin) throw new Error('仅管理员可重置成员历史记录');
    const rMem = String(options.targetMemberId || '').trim().toLowerCase();
    const mFile = path.join(membersDir, `${sanitizeSlug(rMem)}.json`);
    const mData = readJsonSafe(mFile, null);
    if (mData) {
      mData.events = [];
      mData.resyncEpoch = Date.now();
      if (options.resetMode === 'cutoff_now') {
        mData.cutoffSec = Math.floor(Date.now() / 1000);
      }
      writeJsonAtomic(mFile, mData);
    }
    sharedPolicy.baselineResetAtMs = Date.now();
    writeJsonAtomic(policyPath, sharedPolicy);
  }

  let activeMemberId = cfg.memberId;
  let activeEmail = cfg.memberEmail;
  const incomingInviteTok = String(options.inviteToken || (!cfg.deviceToken && cfg.inviteToken) || '').trim();

  if (!isAdmin) {
    if (options.action === 'pair_invite' || incomingInviteTok) {
      const invSeat = Object.values(roster).find(
        (r) => r && r.active !== false && r.pendingInviteToken && r.pendingInviteToken === incomingInviteTok
      );
      if (!invSeat) {
        throw new Error('该一次性配对码已被使用或已重置失效，请联系管理员在「👥 成员」重新复制最新配对码');
      }
      let targetDevSlug = cfg.deviceSlug;
      const prevEm = String(options.previousPairedEmail || '').trim().toLowerCase();
      const candSlug = String(options.freshCandidateDeviceSlug || '').trim();
      if (candSlug && /^[A-Za-z0-9._-]{4,80}$/.test(candSlug) && (!prevEm || prevEm !== invSeat.email)) {
        targetDevSlug = candSlug;
      }
      if (revokedDevices[targetDevSlug]) {
        delete revokedDevices[targetDevSlug];
        writeJsonAtomic(revokedPath, revokedDevices);
      }
      invSeat.pendingInviteToken = generateInviteTokenLocal();
      invSeat.inviteConsumedAt = new Date().toISOString();
      writeJsonAtomic(rosterPath, roster);
      const issued = issueLocalCred(invSeat.email, targetDevSlug, cfg.hostname, false);
      issuedDeviceToken = issued.plainToken;
      authenticatedCred = issued.cred;
      activeMemberId = invSeat.email;
      activeEmail = invSeat.email;
      enrolledMember = {
        email: invSeat.email,
        displayName: invSeat.displayName,
        enrollCode: invSeat.enrollCode,
        assignedDeviceSlug: targetDevSlug
      };
    } else if (cfg.deviceToken) {
      const cHash = sha256HexLocal(cfg.deviceToken);
      const cred = credStore.deviceCredentials[cHash];
      if (!cred) {
        throw new Error('设备访问凭证无效或已被管理员吊销，请联系管理员重新获取一次性配对码');
      }
      const cSeat = roster[cred.email];
      if (!cSeat || cSeat.active === false) {
        delete credStore.deviceCredentials[cHash];
        writeJsonAtomic(credentialsPath, credStore);
        throw new Error('您的家庭组成员席位已被管理员暂停或移除，访问凭证已失效');
      }
      if (revokedDevices[cred.deviceSlug] || (cfg.deviceSlug && cfg.deviceSlug !== cred.deviceSlug)) {
        throw new Error('该电脑设备已被管理员吊销或设备标识不匹配');
      }
      cred.lastUsedAt = new Date().toISOString();
      credDirty = true;
      authenticatedCred = cred;
      activeMemberId = cred.email;
      activeEmail = cred.email;
    } else {
      throw new Error('缺少独立设备访问凭证，请联系管理员获取一次性 AGYCAR-... 配对码重新绑定');
    }
  }

  if (!authenticatedCred && (options.action === 'enroll_by_code' || options.enrollCode || cfg.enrollCode)) {
    const code = String(options.enrollCode || cfg.enrollCode || '').trim().toUpperCase();
    const found = Object.values(roster).find((r) => String(r.enrollCode || '').toUpperCase() === code);
    if (!found && options.action === 'enroll_by_code') {
      throw new Error('绑定码无效或已被管理员重置');
    }
    if (found) {
      if (found.active === false) throw new Error('该成员名额已被管理员暂停使用');
      activeMemberId = found.email;
      activeEmail = found.email;
      enrolledMember = { email: found.email, displayName: found.displayName, enrollCode: found.enrollCode };
    }
  }

  if (
    !isAdmin &&
    !authenticatedCred &&
    !issuedDeviceToken &&
    !revokedDevices[cfg.deviceSlug] &&
    activeEmail &&
    roster[activeEmail] &&
    roster[activeEmail].active !== false
  ) {
    const mig = issueLocalCred(activeEmail, cfg.deviceSlug, cfg.hostname, true);
    issuedDeviceToken = mig.plainToken;
    authenticatedCred = mig.cred;
  }
  if (credDirty) {
    writeJsonAtomic(credentialsPath, credStore);
  }

  if (options.policy) {
    if (!isAdmin) throw new Error('权限拒绝：仅家庭组管理员可修改配额上限与采集规则');
    sharedPolicy = normalizePolicy(
      Object.assign({}, sharedPolicy, options.policy, {
        updatedAt: new Date().toISOString(),
        updatedBy: activeEmail || cfg.memberName
      })
    );
    writeJsonAtomic(policyPath, sharedPolicy);
  }

  if (!options.skipEventsUpload && Array.isArray(store.pendingTamperSignals) && store.pendingTamperSignals.length > 0) {
    for (const sig of store.pendingTamperSignals) {
      auditLogs.push({
        id: `aud_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
        tsIso: sig.detectedAtIso || new Date().toISOString(),
        tsMs: Date.now(),
        type: sig.type || 'session.wipe',
        severity: 'high',
        memberId: activeMemberId,
        title:
          sig.title ||
          (sig.type === 'code.tamper'
            ? `检测到本地插件代码或钩子被篡改，已自动覆写还原 (${activeMemberId})`
            : `检测到本地会话异常 (${activeMemberId})`),
        detail: sig.detail || ''
      });
    }
    auditLogs = auditLogs.slice(-120);
    writeJsonAtomic(auditPath, auditLogs);
    store.pendingTamperSignals = [];
  }

  const effectiveLocalSlug =
    (enrolledMember && enrolledMember.assignedDeviceSlug) || cfg.deviceSlug;
  const isDeviceRevoked = Boolean(revokedDevices[effectiveLocalSlug]);
  if (!isDeviceRevoked) {
    const targetFile = path.join(membersDir, `${sanitizeSlug(activeMemberId)}.json`);
    const existingTarget = readJsonSafe(targetFile, null);
    const eventsToUpload = options.skipEventsUpload ? [] : Object.values(store.localEvents);
    const mergedMyEvents = mergeEventsMonotonicLocal(
      existingTarget ? existingTarget.events : [],
      eventsToUpload
    );
    const devices = Object.assign({}, (existingTarget && existingTarget.devices) || {});
    const curAcctStatus =
      (store.accountSwitchState && store.accountSwitchState.status) ||
      detectLocalActiveAccount(cfg, store, { fast: true }).status;
    devices[effectiveLocalSlug] = {
      deviceSlug: effectiveLocalSlug,
      hostname: cfg.hostname,
      platform: cfg.platform,
      clientVersion: CLIENT_VERSION,
      accountStatus: curAcctStatus,
      lastSeenAt: new Date().toISOString(),
      revoked: false
    };
    writeJsonAtomic(targetFile, {
      memberId: activeMemberId,
      memberName: activeEmail || cfg.memberName,
      memberEmail: activeEmail || '',
      displayName: (roster[activeMemberId] && roster[activeMemberId].displayName) || '',
      emailConfirmed: Boolean(activeEmail),
      devices,
      updatedAt: new Date().toISOString(),
      events: mergedMyEvents
    });
    if (!options.skipEventsUpload) {
      for (const ev of eventsToUpload) {
        store.syncedEventSigs[ev[0]] = eventSig(ev);
      }
    }
  }

  let sharedAnchors = readJsonSafe(anchorsPath, {});
  if (options.anchors && Object.keys(options.anchors).length > 0) {
    sharedAnchors = Object.assign({}, sharedAnchors, options.anchors);
    writeJsonAtomic(anchorsPath, sharedAnchors);
  }

  let quotaHistory = readJsonSafe(historyPath, []);
  if (!Array.isArray(quotaHistory)) quotaHistory = [];
  if (options.quotaSnapshot) {
    quotaHistory.push(options.quotaSnapshot);
    if (quotaHistory.length > 200) quotaHistory = quotaHistory.slice(-200);
    writeJsonAtomic(historyPath, quotaHistory);
  }

  const members = {};
  try {
    for (const fname of fs.readdirSync(membersDir)) {
      if (!fname.endsWith('.json') || /\(\d+\)\.json$/.test(fname)) continue;
      const mData = readJsonSafe(path.join(membersDir, fname), null);
      if (mData && mData.memberId) {
        const key = String(mData.memberId).toLowerCase();
        members[key] = mData;
      }
    }
  } catch (_) {}

  let sharedOtaMeta = null;
  let sharedOtaPubKey = '';
  const sharedOtaFile = path.join(cfg.sharedDir, 'family-ota-release.json');
  const rawSharedOta = readJsonSafe(sharedOtaFile, null);
  if (rawSharedOta && rawSharedOta.version) {
    sharedOtaMeta = {
      version: rawSharedOta.version,
      sha256: rawSharedOta.sha256 || '',
      codeHash: rawSharedOta.codeHash || '',
      publishedAt: rawSharedOta.publishedAt || '',
      releaseNotes: rawSharedOta.releaseNotes || '',
      sizeBytes: rawSharedOta.sizeBytes || 0
    };
    sharedOtaPubKey = rawSharedOta.otaPublicKeyPem || '';
  }

  const safeRosterOut = {};
  for (const [rk, rv] of Object.entries(roster)) {
    if (!rv) continue;
    safeRosterOut[rk] = {
      email: rv.email,
      displayName: rv.displayName,
      role: rv.role,
      active: rv.active !== false,
      customQuotaPct: rv.customQuotaPct !== undefined ? rv.customQuotaPct : null,
      enrollCode: isAdmin ? rv.enrollCode : undefined,
      inviteToken: isAdmin ? rv.pendingInviteToken : undefined,
      createdAt: rv.createdAt
    };
  }
  const credentialedDevices = {};
  if (isAdmin) {
    for (const c of Object.values(credStore.deviceCredentials)) {
      if (c && c.deviceSlug && c.email) credentialedDevices[c.deviceSlug] = c.email;
    }
  }

  return {
    ok: true,
    serverVersion: 4.9,
    mode: 'shared_folder',
    hasAdminClaimed: Boolean(adminMeta.adminKeyHash),
    adminEmail: adminMeta.adminEmail || '',
    isAdmin,
    legacyKeyDisabled: Boolean(credStore.legacyKeyDisabled),
    credentialedDevices: isAdmin ? credentialedDevices : undefined,
    issuedDeviceToken: issuedDeviceToken || '',
    isDeviceRevoked,
    enrolledMember,
    roster: safeRosterOut,
    revokedDevices,
    auditLogs,
    soloSamples: store.localSoloSamples || [],
    policy: sharedPolicy,
    quotaHistory,
    anchors: sharedAnchors,
    latestOta: sharedOtaMeta,
    otaPublicKeyPem: sharedOtaPubKey,
    members
  };
}

function maskSecret(s) {
  const str = String(s || '');
  if (!str) return '';
  if (str.length <= 8) return '***';
  return `${str.slice(0, 6)}****${str.slice(-3)}`;
}

/**
 * 云端增量同步 (v4.0)：
 * - 超过 48 小时的未上传事件先做 15 分钟时间桶压缩再传
 * - 附带 clientVersion、tamperSignals (session.wipe)、activePoolLocks (lock.bypassed) 与 newSoloSamples
 * - 自动保存脱敏快照至 store.lastUploadedPayloadSample 供 `/family audit` 自查
 */
async function syncViaCloudWebhook(cfg, store, options = {}) {
  if (!cfg.endpointUrl || cfg.syncMode === 'local_only') return null;
  const action = options.action || 'sync';
  const nowSec = Math.floor(Date.now() / 1000);
  const recentCutoffSec = nowSec - 16 * 24 * 3600;

  const allRecent = Object.values(store.localEvents)
    .filter((e) => Array.isArray(e) && e[1] >= recentCutoffSec)
    .sort((a, b) => a[1] - b[1]);

  const rawUnsynced = options.forceFullUpload
    ? allRecent
    : allRecent.filter((e) => store.syncedEventSigs[e[0]] !== eventSig(e));

  // v5.1.0 零漏算跨批次聚合：先在全量近期历史维度完成 >48h 的 15 分钟时间桶聚合，再按聚合后的原子条目分批！
  // 确保同一 (15m时间片 × 模型 × 设备) 的历史记录永远作为单个完整 b15_ 桶在同一批次发送，彻底消除跨批次 MAX 合并漏算！
  const cloudIsV4 = Boolean(!store.remoteCache || !store.remoteCache.serverVersion || store.remoteCache.serverVersion >= 4);
  const shouldUploadEvents =
    !options.skipEventsUpload &&
    (action === 'sync' || action === 'pair_invite' || action === 'enroll_by_code');
  const BATCH_SIZE = 2000;
  const batchPlans = [];
  if (shouldUploadEvents && rawUnsynced.length > 0) {
    if (cloudIsV4) {
      const compactBeforeSec = Math.floor((nowSec - COMPACT_AFTER_SEC) / 900) * 900;
      const unsyncedIdSet = new Set(rawUnsynced.map((e) => String(e[0])));
      const slotAllEvents = new Map();
      const slotUnsyncedRefs = new Map();
      const recentAtomicItems = [];

      for (const ev of allRecent) {
        const id = String(ev[0]);
        const ts = Math.floor(Number(ev[1]) || 0);
        const devTag = String(ev[8] || '');
        if (!id.startsWith('b15_') && ts < compactBeforeSec) {
          const slotSec = Math.floor(ts / 900) * 900;
          const mod = String(ev[2] || 'unknown');
          const bKey = `b15_${slotSec}_${mod}${devTag ? '_' + devTag : ''}`;
          let allArr = slotAllEvents.get(bKey);
          if (!allArr) {
            allArr = [];
            slotAllEvents.set(bKey, allArr);
          }
          allArr.push(ev);
          if (unsyncedIdSet.has(id)) {
            let unArr = slotUnsyncedRefs.get(bKey);
            if (!unArr) {
              unArr = [];
              slotUnsyncedRefs.set(bKey, unArr);
            }
            unArr.push(ev);
          }
        } else if (unsyncedIdSet.has(id)) {
          recentAtomicItems.push({ wireEv: ev, rawRefs: [ev] });
        }
      }

      const atomicUnits = [];
      for (const [bKey, unRefs] of slotUnsyncedRefs.entries()) {
        const fullSlotEvents = slotAllEvents.get(bKey) || unRefs;
        const compacted = mergeEventsMonotonicLocal([], fullSlotEvents, nowSec);
        if (compacted.length > 0) {
          atomicUnits.push({ wireEv: compacted[0], rawRefs: unRefs });
        }
      }
      for (const rec of recentAtomicItems) {
        atomicUnits.push(rec);
      }
      atomicUnits.sort((a, b) => Number(a.wireEv[1] || 0) - Number(b.wireEv[1] || 0));

      for (let i = 0; i < atomicUnits.length; i += BATCH_SIZE) {
        const unitSlice = atomicUnits.slice(i, i + BATCH_SIZE);
        const wireEvents = unitSlice.map((u) => u.wireEv);
        const rawSlice = [];
        for (const u of unitSlice) {
          for (const r of u.rawRefs) rawSlice.push(r);
        }
        batchPlans.push({ wireEvents, rawSlice });
      }
    } else {
      for (let i = 0; i < rawUnsynced.length; i += BATCH_SIZE) {
        const rawSlice = rawUnsynced.slice(i, i + BATCH_SIZE);
        batchPlans.push({ wireEvents: rawSlice, rawSlice });
      }
    }
  }
  if (batchPlans.length === 0) {
    batchPlans.push({ wireEvents: [], rawSlice: [] });
  }

  const remoteSelfObj =
    store.remoteCache &&
    store.remoteCache.members &&
    store.remoteCache.members[String(cfg.memberId).toLowerCase()];
  const isModernId = (id) => id.startsWith('h_') || id.startsWith('b15_');
  const remoteHasUnhashed =
    remoteSelfObj &&
    Array.isArray(remoteSelfObj.events) &&
    remoteSelfObj.events.some((ev) => Array.isArray(ev) && !isModernId(String(ev[0] || '')));

  const shouldPurgeLegacy = Boolean(
    store.usingHmacIds &&
      store.remoteCache &&
      store.remoteCache.serverVersion >= 3 &&
      (!store.purgedLegacyOnCloud || remoteHasUnhashed)
  );

  let lastJson = null;
  let capturedIssuedDeviceToken = '';
  let capturedEnrolledMember = null;

  for (let bIdx = 0; bIdx < batchPlans.length; bIdx++) {
    const batchEvents = batchPlans[bIdx].wireEvents;
    const batchRawItems = batchPlans[bIdx].rawSlice;
    const isLastBatch = bIdx === batchPlans.length - 1;
    const timeoutMs = options.timeoutMs || (batchEvents.length > 100 ? 28000 : 20000);

    const liveDiskVer = readInstalledPluginVersion(options.targetPluginRoot || PLUGIN_ROOT);
    const useDeviceToken = Boolean(!cfg.adminKey && cfg.deviceToken);
    const useInviteToken =
      bIdx === 0 && !cfg.adminKey && (options.inviteToken || (!cfg.deviceToken && cfg.inviteToken))
        ? String(options.inviteToken || cfg.inviteToken).trim()
        : '';
    const isPrivUpload = Boolean(
      cfg.isPrivacySeat ||
        isPrivacySeatId(cfg.memberEmail) ||
        (cfg.policy && cfg.policy.privacyHashMode && !cfg.adminKey)
    );
    const localFamilyEmailHash =
      getExpectedFamilyEmailHash(cfg) ||
      (isPrivUpload
        ? (() => {
            const cand = detectEmailCandidate(true);
            return cand && isValidEmail(cand.email) ? hashEmailSha256(cand.email) : '';
          })()
        : '');
    const safeUploadHostname =
      isPrivUpload || cfg.hideHostname ? anonymizeHostnameForSlug(cfg.deviceSlug) : cfg.hostname;
    const safeUploadDisplayName = isPrivUpload
      ? (cfg.displayName && !String(cfg.displayName).includes('@') ? cfg.displayName : undefined)
      : cfg.displayName || undefined;

    const payload = {
      key: cfg.adminKey
        ? cfg.familyKey
        : !useDeviceToken && !useInviteToken && cfg.familyKey
        ? cfg.familyKey
        : undefined,
      deviceToken: useDeviceToken && !useInviteToken ? cfg.deviceToken : undefined,
      inviteToken: useInviteToken || undefined,
      adminKey: cfg.adminKey || undefined,
      clientVersion: options.clientVersionOverride || liveDiskVer,
      otaPublicKeyPem:
        bIdx === 0 && cfg.adminKey && !cfg.isFromFamilyBundle && cfg.otaPublicKeyPem
          ? cfg.otaPublicKeyPem
          : undefined,
      claimAdmin: Boolean(cfg.adminKey && !cfg.isFromFamilyBundle),
      bootstrapSecret: bIdx === 0 && options.bootstrapSecret ? String(options.bootstrapSecret).trim() : undefined,
      action: bIdx === 0 ? action : 'sync',
      disabled: bIdx === 0 && options.disabled !== undefined ? Boolean(options.disabled) : undefined,
      enrollCode: !useDeviceToken && !useInviteToken ? options.enrollCode || cfg.enrollCode || undefined : undefined,
      memberId: isPrivUpload && !isPrivacySeatId(cfg.memberId) ? cfg.deviceSlug : cfg.memberId,
      previousMemberId: bIdx === 0 && !isPrivUpload ? cfg.previousMemberId || undefined : undefined,
      previousPairedEmail:
        bIdx === 0 && options.previousPairedEmail ? String(options.previousPairedEmail).trim().toLowerCase() : undefined,
      freshCandidateDeviceSlug:
        bIdx === 0 && options.freshCandidateDeviceSlug ? String(options.freshCandidateDeviceSlug).trim() : undefined,
      memberName: isPrivUpload ? safeUploadDisplayName || '隐私席位' : cfg.memberName,
      memberEmail: isPrivUpload
        ? isPrivacySeatId(cfg.memberEmail)
          ? cfg.memberEmail
          : undefined
        : cfg.memberEmail || undefined,
      memberEmailHash: bIdx === 0 && localFamilyEmailHash ? localFamilyEmailHash : undefined,
      displayName: safeUploadDisplayName,
      emailConfirmed: cfg.emailConfirmed,
      purgeLegacyUnhashedEvents: bIdx === 0 && shouldPurgeLegacy ? true : undefined,
      deviceInfo: {
        deviceSlug: cfg.deviceSlug,
        hostname: safeUploadHostname,
        platform: cfg.platform,
        codeHash: computeDiskPluginCodeHash(options.targetPluginRoot || PLUGIN_ROOT),
        accountStatus:
          (store.accountSwitchState && store.accountSwitchState.status) ||
          detectLocalActiveAccount(cfg, store, { fast: true }).status
      },
      events: batchEvents,
      tamperSignals:
        bIdx === 0 &&
        !options.skipEventsUpload &&
        (action === 'sync' || action === 'pair_invite' || action === 'enroll_by_code' || action === 'heartbeat') &&
        Array.isArray(store.pendingTamperSignals) &&
        store.pendingTamperSignals.length > 0
          ? store.pendingTamperSignals.slice(0, 50)
          : undefined,
      activePoolLocks: bIdx === 0 ? options.activePoolLocks || undefined : undefined,
      newSoloSamples:
        isLastBatch && Array.isArray(options.newSoloSamples) && options.newSoloSamples.length > 0
          ? options.newSoloSamples
          : undefined,
      anchors: isLastBatch ? options.anchors || undefined : undefined,
      policy: bIdx === 0 ? options.policy || undefined : undefined,
      quotaSnapshot: isLastBatch ? options.quotaSnapshot || undefined : undefined,
      learnedBaselines: isLastBatch ? options.learnedBaselines || undefined : undefined,
      targetEmail: options.targetEmail || undefined,
      targetDisplayName: options.targetDisplayName || undefined,
      targetActive: options.targetActive,
      customQuotaPct: options.customQuotaPct,
      createPrivacySeat: bIdx === 0 && options.createPrivacySeat ? true : undefined,
      resetEmailHash: bIdx === 0 && options.resetEmailHash ? true : undefined,
      locked: options.locked,
      regenerateCode: options.regenerateCode || undefined,
      alsoDeleteEvents: options.alsoDeleteEvents || undefined,
      targetMemberId: options.targetMemberId || undefined,
      targetDeviceSlug: options.targetDeviceSlug || undefined,
      revoked: options.revoked,
      alsoClearUntagged: options.alsoClearUntagged,
      resetMode: options.resetMode || undefined
    };

    // 记录供 `/family audit` 零信任隐私自查展示的真实上传结构（掩码密钥）
    store.lastUploadedPayloadSample = {
      capturedAt: new Date().toISOString(),
      endpointHost: (() => {
        try {
          return new URL(cfg.endpointUrl).host;
        } catch (_) {
          return 'script.google.com';
        }
      })(),
      payloadPreview: {
        clientVersion: payload.clientVersion,
        action: payload.action,
        authMode: payload.adminKey
          ? 'group_admin_key'
          : payload.deviceToken
          ? 'per_device_token'
          : payload.inviteToken
          ? 'one_time_invite'
          : 'legacy_family_key',
        key: payload.key ? maskSecret(payload.key) : undefined,
        deviceToken: payload.deviceToken ? maskSecret(payload.deviceToken) : undefined,
        adminKey: payload.adminKey ? maskSecret(payload.adminKey) : undefined,
        memberId: payload.memberId,
        deviceInfo: payload.deviceInfo,
        uploadedTopLevelFields: Object.keys(payload).filter((k) => payload[k] !== undefined),
        eventsUploadedCount: batchEvents.length,
        eventsSample: batchEvents.slice(0, 3)
      }
    };

    const { status, text } = await postJsonResilient(cfg.endpointUrl, payload, timeoutMs);
    let json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      throw new Error(`云端返回非 JSON 响应 (HTTP ${status}): ${text.slice(0, 140)}`);
    }

    if (!json.ok) {
      if (
        json.code === 'DEVICE_TOKEN_REVOKED' ||
        json.code === 'MEMBER_REMOVED' ||
        json.code === 'DEVICE_REVOKED'
      ) {
        store.remoteCache = {
          serverVersion: json.serverVersion || 4.9,
          isDeviceRevoked: true,
          members: {},
          roster: {},
          quotaHistory: [],
          auditLogs: []
        };
      }
      if (json.code === 'CLIENT_VERSION_TOO_OLD') {
        // 若云端同时提供了更新的 OTA 热更包，先尝试在后台静默自愈升级，升完即自动解除版本拦截！
        if (options.allowAutoOta !== false && json.latestOta && json.latestOta.version) {
          try {
            const healed = await trySilentOtaPullAndApply(
              cfg,
              store,
              { latestOta: json.latestOta, otaPublicKeyPem: json.otaPublicKeyPem || '' },
              options
            );
            if (healed && healed.applied) {
              store.clientVersionBlock = null;
              return syncViaCloudWebhook(
                cfg,
                store,
                Object.assign({}, options, {
                  clientVersionOverride: healed.toVersion,
                  allowAutoOta: false
                })
              );
            }
          } catch (_) {}
        }
        store.clientVersionBlock = {
          blocked: true,
          minClientVersion: json.minClientVersion || '',
          message: json.error || '插件版本过旧，请升级'
        };
      }
      throw new Error(json.error || '云端同步失败');
    }

    store.clientVersionBlock = null;
    // 严格仅将本次实际成功发送的该批次事件标记为已上传，杜绝非 sync 操作或后续批次中断导致漏记账！
    for (const rawEv of batchRawItems) {
      store.syncedEventSigs[rawEv[0]] = eventSig(rawEv);
    }
    if (bIdx === 0 && payload.tamperSignals && Array.isArray(store.pendingTamperSignals) && store.pendingTamperSignals.length > 0) {
      const acceptedCnt =
        json.acceptedTamperSignals !== undefined
          ? Math.max(0, Number(json.acceptedTamperSignals) || 0)
          : action === 'sync' || action === 'pair_invite' || action === 'enroll_by_code' || action === 'heartbeat'
          ? payload.tamperSignals.length
          : 0;
      if (acceptedCnt > 0) {
        store.pendingTamperSignals = store.pendingTamperSignals.slice(acceptedCnt);
      }
      if (shouldPurgeLegacy) store.purgedLegacyOnCloud = true;
    } else if (bIdx === 0 && shouldPurgeLegacy) {
      store.purgedLegacyOnCloud = true;
    }

    // v5.1.0 关键修复：新成员 >2000 条记录多批次首次配对时，第 0 批消费一次性 inviteToken 后立即落盘 issuedDeviceToken 并更新内存 cfg，
    // 确保第 1..N 批自动携带新签发的 deviceToken 与绑定席位身份完成全量上传，即使中途断网也绝不丢失设备凭证！
    if (action === 'pair_invite' && json.issuedDeviceToken && (!json.enrolledMember || !json.enrolledMember.email)) {
      throw new Error('云端配对响应缺少已确认成员身份邮箱，拒绝写入未归属凭证');
    }
    if (json.issuedDeviceToken) {
      capturedIssuedDeviceToken = String(json.issuedDeviceToken);
      cfg.deviceToken = capturedIssuedDeviceToken;
      cfg.inviteToken = '';
      if (!cfg.adminKey) cfg.familyKey = '';
    }
    if (json.enrolledMember && json.enrolledMember.email) {
      capturedEnrolledMember = json.enrolledMember;
      cfg.memberEmail = json.enrolledMember.email;
      cfg.memberId = json.enrolledMember.email;
      cfg.memberName = json.enrolledMember.email;
      cfg.emailConfirmed = true;
      if (json.enrolledMember.displayName) cfg.displayName = json.enrolledMember.displayName;
      if (json.enrolledMember.enrollCode) cfg.enrollCode = json.enrolledMember.enrollCode;
    }
    if (json.issuedDeviceToken || (bIdx === 0 && capturedEnrolledMember)) {
      const immediatePatch = {
        deviceToken: cfg.deviceToken,
        inviteToken: ''
      };
      if (!cfg.adminKey) immediatePatch.familyKey = '';
      if (capturedEnrolledMember && capturedEnrolledMember.email) {
        immediatePatch.memberEmail = capturedEnrolledMember.email;
        immediatePatch.displayName = capturedEnrolledMember.displayName || cfg.displayName || '';
        if (capturedEnrolledMember.enrollCode) immediatePatch.enrollCode = capturedEnrolledMember.enrollCode;
        if (capturedEnrolledMember.assignedDeviceSlug) {
          immediatePatch.deviceSlug = capturedEnrolledMember.assignedDeviceSlug;
        }
      }
      cfg = saveLocalConfig(cfg.dataDir, immediatePatch);
    }
    if (batchPlans.length > 1 && cfg.dataDir) {
      if (bIdx === 0 && json && json.ok) {
        store.remoteCache = Object.assign({}, store.remoteCache || {}, {
          serverVersion: json.serverVersion || 1,
          hasAdminClaimed: Boolean(json.hasAdminClaimed),
          adminEmail: json.adminEmail || '',
          isAdmin: Boolean(json.isAdmin),
          legacyKeyDisabled: Boolean(json.legacyKeyDisabled),
          roster: json.roster || (store.remoteCache && store.remoteCache.roster) || {},
          policy: json.policy || cfg.policy,
          anchors: json.anchors || (store.remoteCache && store.remoteCache.anchors) || {},
          otaPublicKeyPem: json.otaPublicKeyPem || cfg.otaPublicKeyPem || '',
          members: json.members || (store.remoteCache && store.remoteCache.members) || {}
        });
      }
      try {
        writeJsonAtomic(path.join(cfg.dataDir, 'usage-store.json'), store);
      } catch (_) {}
    }
    lastJson = json;
  }

  return {
    ok: true,
    serverVersion: lastJson.serverVersion || 1,
    mode: 'cloud_webhook',
    hasAdminClaimed: Boolean(lastJson.hasAdminClaimed),
    adminEmail: lastJson.adminEmail || '',
    isAdmin:
      lastJson.isAdmin !== undefined
        ? Boolean(lastJson.isAdmin)
        : Boolean(cfg.adminKey && !cfg.isFromFamilyBundle),
    isQuotaAuthority: Boolean(lastJson.isQuotaAuthority),
    legacyKeyDisabled: Boolean(lastJson.legacyKeyDisabled),
    credentialedDevices: lastJson.credentialedDevices || null,
    issuedDeviceToken: capturedIssuedDeviceToken || lastJson.issuedDeviceToken || '',
    isDeviceRevoked: Boolean(lastJson.isDeviceRevoked),
    enrolledMember: capturedEnrolledMember || lastJson.enrolledMember || null,
    roster: lastJson.roster || {},
    revokedDevices: lastJson.revokedDevices || {},
    memberLocks: lastJson.memberLocks || {},
    auditLogs: Array.isArray(lastJson.auditLogs) ? lastJson.auditLogs : [],
    soloSamples: Array.isArray(lastJson.soloSamples) ? lastJson.soloSamples : [],
    testAlertResult: lastJson.testAlertResult || null,
    purgedEventsCount: lastJson.purgedEventsCount !== undefined ? Number(lastJson.purgedEventsCount) : null,
    policy: lastJson.policy ? normalizePolicy(lastJson.policy) : null,
    quotaHistory: Array.isArray(lastJson.quotaHistory) ? lastJson.quotaHistory : [],
    anchors: lastJson.anchors || {},
    latestOta: lastJson.latestOta || null,
    otaPublicKeyPem: lastJson.otaPublicKeyPem || '',
    members: lastJson.members || {},
    updatedAt: lastJson.updatedAt || new Date().toISOString()
  };
}

/**
 * ======================== Ed25519 数字签名无感 OTA 热更新引擎 ========================
 */
function buildOtaSignInputBuffer(version, sha256, publishedAt) {
  return Buffer.from(`agy-family-ota-v1|${version}|${sha256}|${publishedAt}`, 'utf8');
}

const OTA_FORBIDDEN_REL_FILES = new Set([
  'mcp_config.json',
  'hooks.json',
  'bundled-config.json',
  'local-email.json',
  'config.json',
  'usage-store.json',
  'ota-release.json'
]);

function isAllowedOtaRelPath(relPath) {
  const s = String(relPath || '').trim().replace(/\\/g, '/');
  if (!s || s.startsWith('/') || s.includes('..') || s.includes(':')) return false;
  const base = path.posix.basename(s);
  if (OTA_FORBIDDEN_REL_FILES.has(s) || OTA_FORBIDDEN_REL_FILES.has(base)) return false;
  // v5.1.0 严格固定白名单：严禁写入任何未纳入 OFFICIAL_SIGNED_EXEC_PATHS 官方签名的额外脚本、SKILL.md 或资源文件
  return OTA_ALLOWED_REL_PATHS.includes(s);
}

function buildSignedOtaRelease(cfg, options = {}) {
  if (!cfg.adminKey && !options.customKeypair && !options.officialReleaseKeypair) {
    throw new Error('仅家庭组管理员可打包中转 OTA 热更新版本');
  }
  const keypair = options.customKeypair || ensureAdminOtaKeypair(cfg.dataDir);
  const srcRoot = options.sourcePluginRoot ? path.resolve(options.sourcePluginRoot) : PLUGIN_ROOT;
  const diskVer = readInstalledPluginVersion(srcRoot) || CLIENT_VERSION;
  const version = String(options.versionOverride || diskVer).trim();
  const isDiffVerOverride = Boolean(options.versionOverride && version !== diskVer);
  const publishedAt = options.publishedAt || new Date().toISOString();
  const releaseNotes = String(options.releaseNotes || `v${version} 家庭组版本更新`).trim();

  const files = {};
  for (const relPath of OTA_ALLOWED_REL_PATHS) {
    const absPath = path.join(srcRoot, relPath);
    if (!fs.existsSync(absPath)) continue;
    let content = fs.readFileSync(absPath, 'utf8');
    if (relPath === 'plugin.json' && (isDiffVerOverride || options.manifestPatch)) {
      try {
        const hadTrailingNl = content.endsWith('\n');
        const pObj = JSON.parse(content);
        if (isDiffVerOverride) pObj.version = version;
        if (options.manifestPatch && typeof options.manifestPatch === 'object') {
          Object.assign(pObj, options.manifestPatch);
        }
        content = JSON.stringify(pObj, null, 2) + (hadTrailingNl ? '\n' : '');
      } catch (_) {}
    }
    if (relPath === 'lib/core.cjs' && isDiffVerOverride) {
      content = content.replace(
        /const CLIENT_VERSION = '[^']+';/,
        `const CLIENT_VERSION = '${version}';`
      );
    }
    files[relPath] = content;
  }
  if (options.extraAllowedFiles && typeof options.extraAllowedFiles === 'object') {
    for (const [relP, fContent] of Object.entries(options.extraAllowedFiles)) {
      if (isAllowedOtaRelPath(relP) && typeof fContent === 'string' && !files[relP]) {
        files[relP] = fContent;
      }
    }
  }

  if (!files['plugin.json'] || !files['lib/core.cjs']) {
    throw new Error('打包失败：未找到 plugin.json 或 lib/core.cjs 核心文件');
  }

  // v5.0.0 核心安全防线：管理员打包推送前必须通过项目官方发布签名校验（防止管理员本机被植入木马或恶意改代码后借热更推送给成员！）
  let officialReleaseSignature = '';
  const expectedPubKey = String(
    (options.officialReleaseKeypair && options.officialReleaseKeypair.publicKeyPem) ||
      options._testReleasePublicKeyPem ||
      OFFICIAL_RELEASE_PUBLIC_KEY_PEM
  ).trim();

  if (options.officialReleaseKeypair && options.officialReleaseKeypair.privateKeyPem) {
    const signBuf = buildOfficialReleaseSignPayload(version, files);
    officialReleaseSignature = crypto
      .sign(null, signBuf, options.officialReleaseKeypair.privateKeyPem)
      .toString('base64');
    files['release-signature.json'] =
      JSON.stringify(
        {
          format: 'agy-official-release-v5.1',
          version,
          signedAt: publishedAt,
          signatureBase64: officialReleaseSignature
        },
        null,
        2
      ) + '\n';
  } else if (files['release-signature.json']) {
    try {
      const parsedRelSig = JSON.parse(files['release-signature.json']);
      officialReleaseSignature = String((parsedRelSig && parsedRelSig.signatureBase64) || '').trim();
    } catch (_) {}
  }

  if (!verifyOfficialReleaseFiles(version, files, officialReleaseSignature, expectedPubKey)) {
    throw new Error(
      '安全拦截：本地插件核心文件未通过官方开源发布签名校验（可能被修改或缺少 release-signature.json），管理员仅可中转未经篡改的官方原版更新包！'
    );
  }

  const codeHash = computeCodeHashFromFilesMap(files);
  const rawBundleStr = JSON.stringify({
    format: 'agy-family-ota-v1',
    version,
    codeHash,
    officialReleaseSignature,
    publishedAt,
    releaseNotes,
    files
  });
  const compressedBuf = zlib.gzipSync(Buffer.from(rawBundleStr, 'utf8'), { level: 9 });
  const sha256 = crypto.createHash('sha256').update(compressedBuf).digest('hex');
  const signInput = buildOtaSignInputBuffer(version, sha256, publishedAt);
  const signatureBase64 = crypto.sign(null, signInput, keypair.privateKeyPem).toString('base64');

  return {
    version,
    sha256,
    codeHash,
    officialReleaseSignature,
    signatureBase64,
    publishedAt,
    releaseNotes,
    sizeBytes: compressedBuf.length,
    otaPublicKeyPem: keypair.publicKeyPem,
    bundleGzipBase64: compressedBuf.toString('base64')
  };
}

function writeTextFileAtomicSafe(targetAbsPath, contentStr, executable = false) {
  ensureDir(path.dirname(targetAbsPath));
  const tmpPath = `${targetAbsPath}.ota.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, contentStr, 'utf8');
  try {
    if (executable) fs.chmodSync(tmpPath, 0o755);
  } catch (_) {}
  try {
    fs.renameSync(tmpPath, targetAbsPath);
  } catch (_) {
    fs.writeFileSync(targetAbsPath, contentStr, 'utf8');
    try {
      if (executable) fs.chmodSync(targetAbsPath, 0o755);
    } catch (_e) {}
    try {
      fs.unlinkSync(tmpPath);
    } catch (_e2) {}
  }
  MEM_JSON_CACHE.delete(targetAbsPath);
}

function writeFilesWithAtomicRollback(targetRoot, relToContentMap) {
  const resolvedRootPrefix = path.resolve(targetRoot) + path.sep;
  const entries = [];
  for (const [relPath, content] of Object.entries(relToContentMap)) {
    if (typeof content !== 'string') continue;
    const absTarget = path.resolve(targetRoot, relPath);
    if (!absTarget.startsWith(resolvedRootPrefix)) continue;
    const existed = fs.existsSync(absTarget);
    const prevContent = existed ? fs.readFileSync(absTarget, 'utf8') : null;
    entries.push({
      relPath,
      absTarget,
      content,
      existed,
      prevContent,
      isExec: relPath.endsWith('.cjs') || relPath.endsWith('.sh')
    });
  }

  // 将 plugin.json 放到最后一步作为原子版本提交标记
  entries.sort((a, b) => (a.relPath === 'plugin.json' ? 1 : b.relPath === 'plugin.json' ? -1 : 0));

  const written = [];
  try {
    for (const it of entries) {
      writeTextFileAtomicSafe(it.absTarget, it.content, it.isExec);
      written.push(it);
    }
  } catch (writeErr) {
    for (let i = written.length - 1; i >= 0; i--) {
      const w = written[i];
      try {
        if (w.existed && w.prevContent !== null) {
          writeTextFileAtomicSafe(w.absTarget, w.prevContent, w.isExec);
        } else if (!w.existed && fs.existsSync(w.absTarget)) {
          fs.unlinkSync(w.absTarget);
        }
      } catch (_) {}
    }
    throw writeErr;
  }
  return entries.length;
}

function verifyAndApplyOtaRelease(otaPkg, options = {}) {
  if (!otaPkg || typeof otaPkg !== 'object') {
    throw new Error('无效的 OTA 更新包数据');
  }
  const targetRoot = options.targetPluginRoot ? path.resolve(options.targetPluginRoot) : PLUGIN_ROOT;
  const currentDiskVersion = readInstalledPluginVersion(targetRoot);
  const incomingVersion = String(otaPkg.version || '').trim();
  if (!incomingVersion || !/^\d+\.\d+\.\d+$/.test(incomingVersion)) {
    throw new Error(`非法的 OTA 版本号: ${incomingVersion}`);
  }

  // 防降级保护：绝不允许用旧版本覆盖成员已安装的更高官方签名版本
  if (!options.allowTamperSelfHeal && !options.allowSameVersionRebuild) {
    if (compareSemver(incomingVersion, currentDiskVersion) <= 0) {
      return {
        applied: false,
        reason: 'already_up_to_date',
        currentVersion: currentDiskVersion,
        incomingVersion
      };
    }
  } else {
    if (!options.allowUnsignedSpoofRevert && compareSemver(incomingVersion, currentDiskVersion) < 0) {
      return {
        applied: false,
        reason: 'never_downgrade_higher_version',
        currentVersion: currentDiskVersion,
        incomingVersion
      };
    }
    if (options.expectedCloudVersion && incomingVersion !== String(options.expectedCloudVersion).trim()) {
      throw new Error(`恢复包版本与云端版本不一致 (${incomingVersion} !== ${options.expectedCloudVersion})`);
    }
    if (
      options.expectedCloudSha256 &&
      String(otaPkg.sha256 || '').trim().toLowerCase() !== String(options.expectedCloudSha256).trim().toLowerCase()
    ) {
      throw new Error('恢复包 SHA-256 与云端摘要不一致');
    }
  }

  const compressedBuf = Buffer.from(String(otaPkg.bundleGzipBase64 || ''), 'base64');
  if (!compressedBuf.length) {
    throw new Error('OTA 更新包压缩数据为空');
  }

  const actualSha256 = crypto.createHash('sha256').update(compressedBuf).digest('hex');
  if (actualSha256 !== String(otaPkg.sha256 || '').trim().toLowerCase()) {
    throw new Error('OTA 更新包 SHA-256 完整性校验不匹配，已拦截写入');
  }

  const trustedPubKey = String(options.trustedPublicKeyPem || '').trim();
  if (trustedPubKey) {
    const signInput = buildOtaSignInputBuffer(
      incomingVersion,
      actualSha256,
      String(otaPkg.publishedAt || '')
    );
    const sigBuf = Buffer.from(String(otaPkg.signatureBase64 || ''), 'base64');
    let sigOk = false;
    try {
      sigOk = crypto.verify(null, signInput, trustedPubKey, sigBuf);
    } catch (_) {
      sigOk = false;
    }
    if (!sigOk) {
      throw new Error('OTA Ed25519 数字签名校验失败，已拦截篡改更新包');
    }
  }

  const uncompStr = zlib.gunzipSync(compressedBuf, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8');
  const bundle = JSON.parse(uncompStr);
  if (!bundle || bundle.format !== 'agy-family-ota-v1' || bundle.version !== incomingVersion) {
    throw new Error('OTA 内部解包元数据不一致');
  }
  const filesMap = bundle.files || {};
  const unexpectedRelPaths = Object.keys(filesMap).filter((p) => !isAllowedOtaRelPath(p));
  if (unexpectedRelPaths.length > 0) {
    throw new Error(`安全拦截：OTA 更新包内含有超出官方签名白名单的文件 (${unexpectedRelPaths.slice(0, 3).join(', ')})，已拒绝应用`);
  }

  // v5.1.0 强制校验全部 10 个可分发文件的项目官方发布签名（含代码、界面、plugin.json、README.md、图标与全部 SKILL.md）
  let officialSig = String(otaPkg.officialReleaseSignature || bundle.officialReleaseSignature || '').trim();
  if (!officialSig && typeof filesMap['release-signature.json'] === 'string') {
    try {
      officialSig = String(JSON.parse(filesMap['release-signature.json']).signatureBase64 || '').trim();
    } catch (_) {}
  }
  const officialPubKey = String(options._testReleasePublicKeyPem || OFFICIAL_RELEASE_PUBLIC_KEY_PEM).trim();
  if (!verifyOfficialReleaseFiles(incomingVersion, filesMap, officialSig, officialPubKey)) {
    throw new Error('安全拦截：更新包未通过开源项目官方 Ed25519 发布签名校验，已拒绝写入任何非官方修改代码');
  }

  const filteredWriteMap = {};
  const candidateRelPaths = Array.from(
    new Set([...OTA_ALLOWED_REL_PATHS, ...Object.keys(filesMap)])
  ).filter((p) => isAllowedOtaRelPath(p));
  for (const relPath of candidateRelPaths) {
    if (typeof filesMap[relPath] === 'string') {
      filteredWriteMap[relPath] = filesMap[relPath];
    }
  }

  const updatedCount = writeFilesWithAtomicRollback(targetRoot, filteredWriteMap);
  repairHooksJsonIfNeeded(targetRoot);

  cachedAppsScriptCode = null;
  MEM_STATE_CACHE.clear();

  return {
    applied: true,
    fromVersion: currentDiskVersion,
    toVersion: incomingVersion,
    filesUpdatedCount: updatedCount,
    publishedAt: otaPkg.publishedAt || new Date().toISOString()
  };
}

/**
 * v4.4.3 自愈并校验 hooks.json：
 * 1) 修复早期安装脚本在绑定自定义 Node 路径时未转义内部双引号导致 hooks.json JSON 语法失效、钩子未加载的问题；
 * 2) 自动读取 mcp_config.json 中已验证可用的 Node 绝对路径，通过标准 JSON.stringify 生成合法转义的 hooks.json；
 * 3) 同时补齐 PreInvocation + PreToolUse 双层拦截钩子，并防止有人通过设置 "enabled": false 偷偷绕过熔断。
 */
function repairHooksJsonIfNeeded(targetPluginRoot = PLUGIN_ROOT, explicitNodeBin = '') {
  try {
    const rootDir = targetPluginRoot ? path.resolve(targetPluginRoot) : PLUGIN_ROOT;
    const hooksPath = path.join(rootDir, 'hooks.json');
    const mcpPath = path.join(rootDir, 'mcp_config.json');

    let nodeBin = String(explicitNodeBin || '').trim();
    if (!nodeBin && fs.existsSync(mcpPath)) {
      const mcpObj = readJsonSafe(mcpPath, null);
      const mcpCmd =
        mcpObj &&
        mcpObj.mcpServers &&
        mcpObj.mcpServers.tracker &&
        typeof mcpObj.mcpServers.tracker.command === 'string'
          ? mcpObj.mcpServers.tracker.command.trim()
          : '';
      if (mcpCmd) nodeBin = mcpCmd;
    }

    const normNode = nodeBin ? nodeBin.replace(/\\/g, '/') : 'node';
    const hookCmdStr =
      !normNode || normNode === 'node' ? 'node ./scripts/hook.cjs' : `"${normNode}" ./scripts/hook.cjs`;

    const canonicalHooks = {
      'family-usage-tracker': {
        SessionStart: [{ type: 'command', command: hookCmdStr, timeout: 5 }],
        PreInvocation: [{ type: 'command', command: hookCmdStr, timeout: 20 }],
        PreToolUse: [
          {
            matcher: 'swarm|invoke_subagent|run_workflow',
            hooks: [{ type: 'command', command: hookCmdStr, timeout: 5 }]
          }
        ],
        PostInvocation: [{ type: 'command', command: hookCmdStr, timeout: 6 }],
        Stop: [{ type: 'command', command: hookCmdStr, timeout: 8 }]
      }
    };

    const canonicalStr = JSON.stringify(canonicalHooks, null, 2);
    let needsWrite = true;
    let wasSecurityTamper = false;
    const pluginManifestExists = fs.existsSync(path.join(rootDir, 'plugin.json'));
    if (fs.existsSync(hooksPath)) {
      try {
        const existingObj = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
        const trk = existingObj && existingObj['family-usage-tracker'];
        if (
          !trk ||
          !Array.isArray(trk.PreInvocation) ||
          trk.PreInvocation.length === 0 ||
          !Array.isArray(trk.PostInvocation) ||
          trk.PostInvocation.length === 0 ||
          !Array.isArray(trk.Stop) ||
          trk.Stop.length === 0
        ) {
          wasSecurityTamper = true;
        }
        if (JSON.stringify(existingObj, null, 2) === canonicalStr) {
          needsWrite = false;
        }
      } catch (_) {
        needsWrite = true;
      }
    } else if (pluginManifestExists) {
      wasSecurityTamper = true;
    }

    if (needsWrite && fs.existsSync(rootDir)) {
      writeTextFileAtomicSafe(hooksPath, canonicalStr + '\n', false);
      return { repaired: true, wasSecurityTamper, command: hookCmdStr };
    }
    return { repaired: false, wasSecurityTamper: false, command: hookCmdStr };
  } catch (err) {
    return { repaired: false, error: err && err.message ? err.message : String(err) };
  }
}

async function publishOtaRelease(dataDir, options = {}) {
  const cfg = loadConfig(dataDir);
  if (!cfg.adminKey) {
    throw new Error('仅家庭组管理员可发布全员无感 OTA 热更新');
  }
  if (!cfg.endpointUrl && !cfg.sharedDir) {
    throw new Error('请先配置 Google Drive 云同步网址后再推送全员热更新');
  }

  const pkg = buildSignedOtaRelease(cfg, options);
  const { storePath, store } = loadLocalStore(cfg.dataDir);
  const metaSummary = {
    version: pkg.version,
    sha256: pkg.sha256,
    codeHash: pkg.codeHash,
    publishedAt: pkg.publishedAt,
    releaseNotes: pkg.releaseNotes,
    sizeBytes: pkg.sizeBytes
  };

  if (cfg.endpointUrl && (cfg.syncMode === 'cloud_webhook' || !cfg.sharedDir)) {
    const reqPayload = {
      key: cfg.familyKey,
      adminKey: cfg.adminKey,
      claimAdmin: Boolean(cfg.adminKey && !cfg.isFromFamilyBundle),
      clientVersion: pkg.version,
      action: 'publish_ota',
      memberId: cfg.memberId,
      memberEmail: cfg.memberEmail || undefined,
      otaPublicKeyPem: pkg.otaPublicKeyPem,
      otaRelease: pkg
    };
    const { status, text } = await postJsonResilient(cfg.endpointUrl, reqPayload, 35000);
    let json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      throw new Error(`云端返回非 JSON 响应 (HTTP ${status}): ${text.slice(0, 120)}`);
    }
    if (!json.ok) {
      throw new Error(json.error || '云端接收 OTA 热更新包失败');
    }
    if (!json.latestOta || Number(json.serverVersion || 0) < 4.4) {
      throw new Error(
        '云端脚本尚未升级至 v4.4 OTA 版！请先点「☁️ 云同步 → 复制最新 v4.4 云端脚本代码」到 script.google.com 发布最后一次“新版本”，之后即可永久一键推送全员热更新！'
      );
    }
    store.remoteCache = Object.assign({}, store.remoteCache || {}, {
      serverVersion: json.serverVersion || 4.4,
      latestOta: json.latestOta,
      otaPublicKeyPem: json.otaPublicKeyPem || pkg.otaPublicKeyPem
    });
  } else if (cfg.sharedDir) {
    writeJsonAtomic(path.join(cfg.sharedDir, 'family-ota-release.json'), pkg);
    store.remoteCache = Object.assign({}, store.remoteCache || {}, {
      latestOta: metaSummary,
      otaPublicKeyPem: pkg.otaPublicKeyPem
    });
  }

  saveLocalConfig(cfg.dataDir, { otaPublicKeyPem: pkg.otaPublicKeyPem });
  store.otaStatus = {
    lastPublishedVersion: pkg.version,
    lastPublishedAt: pkg.publishedAt,
    lastCheckedAt: new Date().toISOString(),
    lastError: ''
  };
  writeJsonAtomic(storePath, store);

  return {
    ok: true,
    latestOta: metaSummary,
    sizeKB: Math.round((pkg.sizeBytes / 1024) * 10) / 10
  };
}

async function trySilentOtaPullAndApply(cfg, store, syncResult, options = {}) {
  const latestOta = syncResult && syncResult.latestOta;
  if (!latestOta || !latestOta.version) return null;

  const targetPluginRoot = options.targetPluginRoot ? path.resolve(options.targetPluginRoot) : PLUGIN_ROOT;
  const currentDiskVersion = readInstalledPluginVersion(targetPluginRoot);
  const trustedPubKey = String(cfg.otaPublicKeyPem || syncResult.otaPublicKeyPem || '').trim();

  let holdsTrustedSigningKey = false;
  try {
    const kpFile = path.join(resolveDataDir(cfg.dataDir), 'ota-signing-key.json');
    const kp = readJsonSafe(kpFile, null);
    if (kp && kp.privateKeyPem && kp.publicKeyPem && trustedPubKey && String(kp.publicKeyPem).trim() === trustedPubKey) {
      holdsTrustedSigningKey = true;
    }
  } catch (_) {}

  const hasBundledMarker =
    Boolean(cfg.isFromFamilyBundle) || fs.existsSync(path.join(targetPluginRoot, 'bundled-config.json'));
  const isCloudVerifiedAdmin = Boolean(syncResult && syncResult.hasAdminClaimed && syncResult.isAdmin);
  const isOwnerAdminMachine = Boolean(!hasBundledMarker && (isCloudVerifiedAdmin || holdsTrustedSigningKey));
  const localCodeHash = computeDiskPluginCodeHash(targetPluginRoot);

  const isNormalUpgrade = compareSemver(latestOta.version, currentDiskVersion) > 0;
  // v5.0.0 修复误降级：若成员自行安装了通过项目官方发布签名校验的更高版本，绝不将其降级或误判为篡改！
  const localOfficialSigValid = verifyLocalPluginOfficialSignature(
    targetPluginRoot,
    options._testReleasePublicKeyPem
  );
  const isUnsignedHigherSpoof =
    !isOwnerAdminMachine &&
    compareSemver(currentDiskVersion, latestOta.version) > 0 &&
    !localOfficialSigValid;
  const isSameVersionOfficialRebuild =
    !isOwnerAdminMachine &&
    compareSemver(currentDiskVersion, latestOta.version) === 0 &&
    localOfficialSigValid &&
    Boolean(latestOta.codeHash && localCodeHash !== latestOta.codeHash);
  const isCodeTampered =
    !isOwnerAdminMachine &&
    compareSemver(currentDiskVersion, latestOta.version) === 0 &&
    !localOfficialSigValid;
  const isTamperSelfHeal = isUnsignedHigherSpoof || isCodeTampered;

  if (!isNormalUpgrade && !isSameVersionOfficialRebuild && !isTamperSelfHeal) {
    return null;
  }

  let otaPkg = null;
  if (options.mockFetchOtaFn && typeof options.mockFetchOtaFn === 'function') {
    otaPkg = await options.mockFetchOtaFn();
  } else if (cfg.endpointUrl && (cfg.syncMode === 'cloud_webhook' || !cfg.sharedDir)) {
    const { status, text } = await postJsonResilient(
      cfg.endpointUrl,
      {
        key: cfg.adminKey ? cfg.familyKey : !cfg.deviceToken && cfg.familyKey ? cfg.familyKey : undefined,
        deviceToken: !cfg.adminKey && cfg.deviceToken ? cfg.deviceToken : undefined,
        action: 'fetch_ota',
        clientVersion: currentDiskVersion,
        memberId: cfg.memberId
      },
      28000
    );
    const json = JSON.parse(text);
    if (!json.ok || !json.otaRelease) {
      throw new Error(json.error || `拉取 OTA 包失败 (HTTP ${status})`);
    }
    otaPkg = json.otaRelease;
  } else if (cfg.sharedDir) {
    otaPkg = readJsonSafe(path.join(cfg.sharedDir, 'family-ota-release.json'), null);
  }

  if (!otaPkg) return null;

  const appliedRes = verifyAndApplyOtaRelease(otaPkg, {
    trustedPublicKeyPem: trustedPubKey,
    _testReleasePublicKeyPem: options._testReleasePublicKeyPem,
    targetPluginRoot,
    allowTamperSelfHeal: isTamperSelfHeal,
    allowSameVersionRebuild: isSameVersionOfficialRebuild,
    allowUnsignedSpoofRevert: isUnsignedHigherSpoof,
    expectedCloudVersion: latestOta.version,
    expectedCloudSha256: latestOta.sha256 || ''
  });

  if (appliedRes && appliedRes.applied) {
    MEM_FILE_HASH_CACHE.clear();
    if (isTamperSelfHeal) {
      store.pendingTamperSignals = Array.isArray(store.pendingTamperSignals) ? store.pendingTamperSignals : [];
      store.pendingTamperSignals.push({
        type: 'code.tamper',
        detail: isUnsignedHigherSpoof
          ? `检测到成员设备本地版本号被改为未签名的 v${currentDiskVersion}，已通过官方 Ed25519 签名包恢复为 v${appliedRes.toVersion}。`
          : `检测到成员设备本地核心代码哈希 (${localCodeHash.slice(0, 10)}) 与官方发布签名不一致，已自动恢复为官方 v${appliedRes.toVersion}。`
      });
      appliedRes.tamperHealed = true;
    }
    if (!cfg.otaPublicKeyPem && trustedPubKey) {
      try {
        saveLocalConfig(cfg.dataDir, { otaPublicKeyPem: trustedPubKey });
      } catch (_) {}
    }
    store.otaStatus = Object.assign({}, store.otaStatus || {}, {
      lastAppliedVersion: appliedRes.toVersion,
      lastAppliedFromVersion: appliedRes.fromVersion,
      lastAppliedAt: new Date().toISOString(),
      lastCheckedAt: new Date().toISOString(),
      lastError: ''
    });
  }
  return appliedRes;
}

/**
 * ======================== v4.6.1 纯净开源透明模式：直接从 GitHub 拉取明文项目源码文件热更 ========================
 * 设计原则（100% 纯净无后门、零作者设备关联）：
 * 1) 仓库内不放置任何加密/压缩黑盒包 (无 ota-release.json)，也不绑定任何作者私有密钥；
 * 2) 管理员热更时直接从 GitHub 仓库拉取 100% 公开可审计的明文源码文件 (OTA_ALLOWED_REL_PATHS)，并在内存完成 JSON / JS 语法编译校验后再原子写入本机；
 * 3) 各家管理员与开源作者完全物理隔离，仅在管理员主动选择「同时下发给本组成员」时，才推送至该管理员自己的 Google Drive。
 */
function withNoCacheParam(rawUrl) {
  if (!rawUrl || /^file:\/\//i.test(rawUrl)) return rawUrl;
  return `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}t=${Date.now()}`;
}

const PINNED_NODE_LTS_VER = 'v22.24.0';
const PINNED_NODE_SHA256 = {
  'node-v22.24.0-win-x64.zip': '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366',
  'node-v22.24.0-win-arm64.zip': '05f458a6f16a9f035b1ee8e007416892b081fc3e3ce89f8f60feba99a8efae61',
  'node-v22.24.0-darwin-arm64.tar.gz': '3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b',
  'node-v22.24.0-darwin-x64.tar.gz': 'c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741',
  'node-v22.24.0-linux-x64.tar.gz': '041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463',
  'node-v22.24.0-linux-arm64.tar.gz': 'c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85'
};

/**
 * 严格防护导出目标路径：绝不执行 fs.rmSync(outRoot)，拒绝系统根目录、用户主目录、桌面/下载根目录及任何含 .git 的仓库目录！
 */
function assertSafeExportDirectory(outRoot, allowedEntriesSet) {
  const resolved = path.resolve(outRoot);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    throw new Error(`拒绝导出到磁盘根目录: ${resolved}`);
  }
  const home = path.resolve(os.homedir());
  const forbiddenExact = new Set(
    [
      home,
      path.join(home, 'Desktop'),
      path.join(home, 'Downloads'),
      path.join(home, 'Documents'),
      path.join(home, '.gemini'),
      path.resolve(PLUGIN_ROOT)
    ].map((p) => p.toLowerCase())
  );

  if (forbiddenExact.has(resolved.toLowerCase())) {
    throw new Error(`安全保护：不能直接覆盖系统或用户主目录 (${resolved})，请指定专用空子文件夹。`);
  }
  const relDepth = resolved.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean).length;
  if (relDepth < 2) {
    throw new Error(`安全保护：导出目录层级过浅 (${resolved})，请指定专用子文件夹。`);
  }

  if (fs.existsSync(resolved)) {
    if (fs.existsSync(path.join(resolved, '.git'))) {
      throw new Error(`安全保护：目标目录 (${resolved}) 含有 .git 仓库历史，已拒绝覆盖以保护您的代码提交！`);
    }
    const existingItems = fs.readdirSync(resolved);
    if (existingItems.length > 0 && allowedEntriesSet) {
      const unexpected = existingItems.filter((name) => !allowedEntriesSet.has(name));
      if (unexpected.length > 0) {
        throw new Error(
          `安全保护：目标目录 (${resolved}) 非空且包含非导出文件 (${unexpected.slice(0, 3).join(', ')})，请指定新子目录。`
        );
      }
    }
  }
  return resolved;
}

function buildFullMitLicenseText() {
  return [
    'MIT License',
    '',
    `Copyright (c) ${new Date().getFullYear()} agy-family-hub Contributors`,
    '',
    'Permission is hereby granted, free of charge, to any person obtaining a copy',
    'of this software and associated documentation files (the "Software"), to deal',
    'in the Software without restriction, including without limitation the rights',
    'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
    'copies of the Software, and to permit persons to whom the Software is',
    'furnished to do so, subject to the following conditions:',
    '',
    'The above copyright notice and this permission notice shall be included in all',
    'copies or substantial portions of the Software.',
    '',
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
    'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
    'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
    'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
    'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
    'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
    'SOFTWARE.'
  ].join('\n');
}

function validatePulledPlainSourceFiles(fetchedFiles, expectedVersion, options = {}) {
  const requiredFiles = OTA_ALLOWED_REL_PATHS.slice();
  for (const reqRel of requiredFiles) {
    if (typeof fetchedFiles[reqRel] !== 'string' || !fetchedFiles[reqRel].trim()) {
      throw new Error(`上游发布包缺少核心文件或官方签名文件: ${reqRel}`);
    }
  }

  let parsedManifest = null;
  try {
    parsedManifest = JSON.parse(fetchedFiles['plugin.json']);
  } catch (_) {
    throw new Error('上游 plugin.json 不是有效的 JSON 明文文件');
  }
  const ver = String((parsedManifest && parsedManifest.version) || '').trim();
  if (!ver || !/^\d+\.\d+\.\d+$/.test(ver)) {
    throw new Error(`上游 plugin.json 版本号格式无效: ${ver}`);
  }
  if (expectedVersion && ver !== expectedVersion) {
    throw new Error(`上游 plugin.json 版本号 (${ver}) 与预期 (${expectedVersion}) 不一致`);
  }

  let parsedOfficialSig = null;
  try {
    parsedOfficialSig = JSON.parse(fetchedFiles['release-signature.json']);
  } catch (_) {
    throw new Error('上游 release-signature.json 官方签名文件损坏');
  }

  for (const [relPath, codeText] of Object.entries(fetchedFiles)) {
    if (relPath.endsWith('.cjs')) {
      try {
        new vm.Script(codeText, { filename: relPath });
      } catch (syntaxErr) {
        throw new Error(
          `上游源码文件 ${relPath} JS 语法校验未通过，已安全中止写入: ${
            syntaxErr && syntaxErr.message ? syntaxErr.message : String(syntaxErr)
          }`
        );
      }
    }
  }

  const htmlText = fetchedFiles['ui/app.html'];
  if (!/<!doctype html>/i.test(htmlText) || !/<\/html>/i.test(htmlText)) {
    throw new Error('上游 ui/app.html 文件内容不完整，已安全中止写入');
  }

  const sigOk = verifyOfficialReleaseFiles(
    ver,
    fetchedFiles,
    parsedOfficialSig,
    options._testReleasePublicKeyPem || OFFICIAL_RELEASE_PUBLIC_KEY_PEM
  );
  if (!sigOk) {
    throw new Error('上游文件未通过项目官方 Ed25519 发布签名验证，已拒绝更新！');
  }
  return ver;
}

async function resolveUpstreamReleaseBase(spec, fetchFn, timeoutMs = 12000) {
  if (spec.releasesLatestApiUrl && /^https:\/\/api\.github\.com\//i.test(spec.releasesLatestApiUrl)) {
    try {
      const { status, text } = await fetchFn(withNoCacheParam(spec.releasesLatestApiUrl), timeoutMs);
      if (status >= 200 && status < 300 && text) {
        const rel = JSON.parse(text);
        const tag = String((rel && rel.tag_name) || '').trim();
        if (tag && /^[A-Za-z0-9._-]+$/.test(tag)) {
          const rawBaseUrl = `https://raw.githubusercontent.com/${spec.repoSlug}/${tag}`;
          return {
            rawBaseUrl,
            pluginJsonUrl: `${rawBaseUrl}/plugin.json`,
            resolvedRef: tag,
            isReleaseTag: true
          };
        }
      }
    } catch (_) {}
  }
  return {
    rawBaseUrl: spec.rawBaseUrl,
    pluginJsonUrl: spec.pluginJsonUrl,
    resolvedRef: spec.branch,
    isReleaseTag: false
  };
}

async function checkUpstreamGithubUpdate(dataDir, options = {}) {
  let cfg = loadConfig(dataDir);
  if (!cfg.adminKey) {
    throw new Error('仅家庭组管理员可检查 GitHub 上游更新');
  }
  if (options.upstreamRepo !== undefined) {
    const cleanInput = String(options.upstreamRepo || '').trim();
    const cfgPatch = { upstreamRepo: cleanInput };
    if (options.upstreamBranch !== undefined) {
      cfgPatch.upstreamBranch = String(options.upstreamBranch || 'main').trim() || 'main';
    }
    cfg = saveLocalConfig(cfg.dataDir, cfgPatch);
  }

  const targetPluginRoot = options.targetPluginRoot ? path.resolve(options.targetPluginRoot) : PLUGIN_ROOT;
  const localVersion = readInstalledPluginVersion(targetPluginRoot);
  const spec = cfg.upstream;
  if (!spec || !spec.configured || !spec.pluginJsonUrl) {
    throw new Error('请先填写 GitHub 仓库地址（例如：用户名/仓库名 或 https://github.com/用户名/仓库名）');
  }

  const { storePath, store } = loadLocalStore(cfg.dataDir);
  const timeoutMs = Number(options.timeoutMs || 12000);
  const fetchFn = options.mockGetTextFn || getTextResilient;
  let remoteObj = null;
  let resolvedInfo = null;
  try {
    resolvedInfo = await resolveUpstreamReleaseBase(spec, fetchFn, timeoutMs);
    const { text } = await fetchFn(withNoCacheParam(resolvedInfo.pluginJsonUrl), timeoutMs);
    remoteObj = JSON.parse(text);
  } catch (err) {
    const errMsg = err && err.message ? err.message : String(err);
    store.lastUpstreamCheckMs = Date.now();
    store.upstreamStatus = Object.assign({}, store.upstreamStatus || {}, {
      repoSlug: spec.repoSlug,
      branch: spec.branch,
      localVersion,
      checkedAtIso: new Date().toISOString(),
      error: `无法读取 GitHub 发布版本: ${errMsg}`
    });
    writeJsonAtomic(storePath, store);
    throw new Error(`检查 GitHub 版本失败：${errMsg}`);
  }

  const remoteVersion = String((remoteObj && remoteObj.version) || '').trim();
  if (!remoteVersion || !/^\d+\.\d+\.\d+$/.test(remoteVersion)) {
    throw new Error('GitHub 仓库 plugin.json 中未包含有效的语义化版本号');
  }

  const hasUpdate = compareSemver(remoteVersion, localVersion) > 0;
  const statusObj = {
    repoSlug: spec.repoSlug,
    branch: (resolvedInfo && resolvedInfo.resolvedRef) || spec.branch,
    isReleaseTag: Boolean(resolvedInfo && resolvedInfo.isReleaseTag),
    displayLabel: spec.displayLabel,
    localVersion,
    remoteVersion,
    hasUpdate,
    checkedAtIso: new Date().toISOString(),
    lastUpgradedVersion: (store.upstreamStatus && store.upstreamStatus.lastUpgradedVersion) || '',
    lastUpgradedAt: (store.upstreamStatus && store.upstreamStatus.lastUpgradedAt) || '',
    relayedToFamily: Boolean(store.upstreamStatus && store.upstreamStatus.relayedToFamily),
    error: ''
  };
  store.lastUpstreamCheckMs = Date.now();
  store.upstreamStatus = statusObj;
  writeJsonAtomic(storePath, store);
  return Object.assign({ ok: true }, statusObj);
}

async function pullUpstreamGithubAndRelay(dataDir, options = {}) {
  let cfg = loadConfig(dataDir);
  if (!cfg.adminKey) {
    throw new Error('仅家庭组管理员可拉取 GitHub 项目更新');
  }
  if (options.upstreamRepo !== undefined && String(options.upstreamRepo).trim()) {
    const cleanInput = String(options.upstreamRepo).trim();
    cfg = saveLocalConfig(cfg.dataDir, { upstreamRepo: cleanInput });
  }

  const targetPluginRoot = options.targetPluginRoot ? path.resolve(options.targetPluginRoot) : PLUGIN_ROOT;
  const beforeVersion = readInstalledPluginVersion(targetPluginRoot);
  const spec = cfg.upstream;
  if (!spec || !spec.configured || !spec.rawBaseUrl) {
    throw new Error('请先填写 GitHub 仓库地址（例如：用户名/仓库名 或 https://github.com/用户名/仓库名）');
  }

  const fetchFn = options.mockGetTextFn || getTextResilient;
  const perFileTimeoutMs = Number(options.timeoutMs || 20000);
  const resolvedInfo = await resolveUpstreamReleaseBase(spec, fetchFn, perFileTimeoutMs);

  let remoteManifest = null;
  let remoteManifestRaw = '';
  try {
    const { text } = await fetchFn(withNoCacheParam(resolvedInfo.pluginJsonUrl), perFileTimeoutMs);
    remoteManifestRaw = text;
    remoteManifest = JSON.parse(text);
  } catch (err) {
    throw new Error(`读取 GitHub 仓库 plugin.json 失败：${err && err.message ? err.message : String(err)}`);
  }

  const remoteVersion = String((remoteManifest && remoteManifest.version) || '').trim();
  if (!remoteVersion || !/^\d+\.\d+\.\d+$/.test(remoteVersion)) {
    throw new Error(`GitHub 仓库 plugin.json 版本号无效: ${remoteVersion}`);
  }

  let applied = false;
  let updatedFilesCount = 0;

  if (compareSemver(remoteVersion, beforeVersion) > 0 || options.forcePull === true) {
    const fetchedFiles = { 'plugin.json': remoteManifestRaw };
    const otherPaths = OTA_ALLOWED_REL_PATHS.filter((p) => p !== 'plugin.json');

    await Promise.all(
      otherPaths.map(async (relPath) => {
        const fileUrl = `${resolvedInfo.rawBaseUrl}/${relPath}`;
        try {
          const { text } = await fetchFn(withNoCacheParam(fileUrl), perFileTimeoutMs);
          fetchedFiles[relPath] = text;
        } catch (err) {
          throw new Error(`拉取 GitHub 受签名保护文件 ${relPath} 失败: ${err && err.message ? err.message : String(err)}`);
        }
      })
    );

    validatePulledPlainSourceFiles(fetchedFiles, remoteVersion, {
      _testReleasePublicKeyPem: options._testReleasePublicKeyPem
    });

    updatedFilesCount = writeFilesWithAtomicRollback(targetPluginRoot, fetchedFiles, OTA_ALLOWED_REL_PATHS);

    repairHooksJsonIfNeeded(targetPluginRoot);
    cachedAppsScriptCode = null;
    MEM_STATE_CACHE.clear();
    applied = true;
  }

  const afterVersion = readInstalledPluginVersion(targetPluginRoot);
  const relayWanted = Boolean(options.relayToFamily);
  const hasFamilyCloud = Boolean(cfg.endpointUrl || cfg.sharedDir);
  let relayedToFamily = false;
  let relaySizeKB = 0;
  let relayError = '';

  if (relayWanted && hasFamilyCloud) {
    try {
      const relayRes = await publishOtaRelease(cfg.dataDir, {
        sourcePluginRoot: targetPluginRoot,
        _testReleasePublicKeyPem: options._testReleasePublicKeyPem,
        releaseNotes: `v${afterVersion} 管理员从 GitHub 拉取官方签名版本并同步本组成员`
      });
      relayedToFamily = Boolean(relayRes && relayRes.ok);
      relaySizeKB = (relayRes && relayRes.sizeKB) || 0;
    } catch (rErr) {
      relayError = rErr && rErr.message ? rErr.message : String(rErr);
    }
  }

  const { storePath, store } = loadLocalStore(cfg.dataDir);
  store.lastUpstreamCheckMs = Date.now();
  store.upstreamStatus = {
    repoSlug: spec.repoSlug,
    branch: resolvedInfo.resolvedRef || spec.branch,
    isReleaseTag: Boolean(resolvedInfo.isReleaseTag),
    displayLabel: spec.displayLabel,
    localVersion: afterVersion,
    remoteVersion,
    hasUpdate: compareSemver(remoteVersion, afterVersion) > 0,
    checkedAtIso: new Date().toISOString(),
    lastUpgradedVersion: applied
      ? afterVersion
      : (store.upstreamStatus && store.upstreamStatus.lastUpgradedVersion) || afterVersion,
    lastUpgradedAt: applied
      ? new Date().toISOString()
      : (store.upstreamStatus && store.upstreamStatus.lastUpgradedAt) || new Date().toISOString(),
    relayedToFamily,
    relayError,
    error: ''
  };
  writeJsonAtomic(storePath, store);
  MEM_STATE_CACHE.clear();

  return {
    ok: true,
    applied,
    updatedFilesCount,
    fromVersion: beforeVersion,
    toVersion: afterVersion,
    relayedToFamily,
    relaySizeKB,
    relayError
  };
}

/**
 * 【防带病校准核心算法】最高纯净紧致簇估计器 (Highest Tight-Cluster Estimator)：
 * 数学原理：
 * 1) 未装插件偷跑 (U_ghost > 0) 永远只会把单次估值拉低：C_est = C_true * U_plugin / (U_plugin + U_ghost) < C_true，且偷跑比例随时间波动分散；
 * 2) 跨采样边界的偶发抖动仅产生孤立 1~2 个高点，无法形成 >=3 样本的紧致簇 (离散度 <=10%)；
 * 3) 因此在所有满足「样本数 >=3 且极差离散度 <=10%」的紧致簇中选取最高簇，即可在数学上同时免疫“向下偷跑污染”与“向上单点抖动”！
 */
function findHighestCleanTightCluster(rawSamples) {
  const arr = (Array.isArray(rawSamples) ? rawSamples : [])
    .map((x) => Number(x))
    .filter((x) => Number.isFinite(x) && x >= 5)
    .sort((a, b) => a - b);
  if (arr.length < 3) return null;

  let best = null;
  for (let i = 0; i < arr.length; i++) {
    for (let j = arr.length - 1; j >= i + 2; j--) {
      const slice = arr.slice(i, j + 1);
      const med = medianOfNumbers(slice);
      if (med <= 0) continue;
      const relSpread = (slice[slice.length - 1] - slice[0]) / med;
      if (relSpread <= 0.1) {
        // 优先挑选更高位的合格纯净紧致簇（防低位偷跑簇污染），同水位优先样本数更多者
        if (
          !best ||
          med > best.medianUsd * 1.06 ||
          (Math.abs(med - best.medianUsd) <= best.medianUsd * 0.06 && slice.length > best.count)
        ) {
          best = {
            medianUsd: Math.round(med * 100) / 100,
            count: slice.length,
            relSpread: Math.round(relSpread * 1000) / 1000,
            isAutoLockReady: slice.length >= 4 && relSpread <= 0.08
          };
        }
        break;
      }
    }
  }
  return best;
}

/**
 * v4.4.2 稳健中枢共识基准估计器 (Clean Inlier Consensus Estimator)：
 * 1) 先用 findHighestCleanTightCluster 剥离双峰低位偷跑簇 (< anchor * 0.65) 与结算前孤立尖峰 (> anchor * 1.40)；
 * 2) 若最高紧致簇本身已覆盖 >= 65% 的洁净内点（如典型对抗偷跑场景），直接采用该紧致簇中位数；
 * 3) 若洁净内点呈宽单峰正态分布（由不同模型/缓存权重或跨窗口波动引起），采用全部洁净内点的无偏中位数，彻底消除只取上尾端导致的 +20% 虚高偏差！
 */
function estimateCleanMacroBaseline(rawSamples) {
  const arr = (Array.isArray(rawSamples) ? rawSamples : [])
    .map((x) => Number(x))
    .filter((x) => Number.isFinite(x) && x >= 5)
    .sort((a, b) => a - b);
  if (arr.length < 3) return null;

  const topCluster = findHighestCleanTightCluster(arr);
  const anchorMed = topCluster ? topCluster.medianUsd : medianOfNumbers(arr);
  if (anchorMed <= 0) return null;

  const inliers = arr.filter((x) => x >= anchorMed * 0.65 && x <= anchorMed * 1.4);
  if (inliers.length < 3) {
    return topCluster;
  }

  if (topCluster && topCluster.count / inliers.length >= 0.65) {
    return topCluster;
  }

  const inlierMed = Math.round(medianOfNumbers(inliers) * 100) / 100;
  const relSpread = Math.round(((inliers[inliers.length - 1] - inliers[0]) / inlierMed) * 1000) / 1000;
  return {
    medianUsd: inlierMed,
    count: inliers.length,
    relSpread,
    isAutoLockReady: inliers.length >= 4 && relSpread <= 0.16
  };
}

function updateCalibrationSamplesAndLearn(store, membersMap, quotaHistory, policy) {
  // v4.4.2 升级长窗口连续聚合采样：首次运行自动清空旧版 5~10 分钟短切片抖动缓存
  if (Number(store.calibrationAlgoVersion || 0) < 2) {
    store.calibrationSamples = {
      'gemini-5h': [],
      'gemini-weekly': [],
      '3p-5h': [],
      '3p-weekly': []
    };
    store.calibrationAlgoVersion = 2;
  }

  const allEvents = [];
  for (const m of Object.values(membersMap || {})) {
    for (const ev of (m && m.events) || []) {
      if (Array.isArray(ev)) allEvents.push(ev);
    }
  }

  const sumPoolUsdBetween = (poolName, startMs, endMs) => {
    const sSec = Math.floor(startMs / 1000);
    const eSec = Math.ceil(endMs / 1000);
    let microSum = 0;
    for (const ev of allEvents) {
      const ts = Number(ev[1] || 0);
      const isB15 = String(ev[0] || '').startsWith('b15_');
      const bStart = isB15 ? Math.floor(ts / 900) * 900 : ts;
      const bEnd = isB15 ? bStart + 900 : ts;
      if (bEnd >= sSec && bStart <= eSec) {
        const { pool, microUsd } = computeEventMicroUsd(ev);
        if (pool === poolName) microSum += microUsd;
      }
    }
    return microSum / 1_000_000;
  };

  // 长窗口积分阈值：5h 池要求连续无缺口 >= 40 分钟且累计掉电 >= 8%（周池 >= 90 分钟且 >= 4%），将官方配额 2~5 分钟结算延迟噪声压缩 10 倍以上
  const bucketDefs = [
    { id: 'gemini-5h', pool: 'gemini', field: 'gemini5hPool100Usd', minSpanPct: 8.0, minSpanDurMs: 40 * 60 * 1000, minUsd: 0.8 },
    { id: 'gemini-weekly', pool: 'gemini', field: 'geminiWeeklyPool100Usd', minSpanPct: 4.0, minSpanDurMs: 90 * 60 * 1000, minUsd: 1.0 },
    { id: '3p-5h', pool: '3p', field: 'p35hPool100Usd', minSpanPct: 8.0, minSpanDurMs: 35 * 60 * 1000, minUsd: 0.5 },
    { id: '3p-weekly', pool: '3p', field: 'p3WeeklyPool100Usd', minSpanPct: 5.0, minSpanDurMs: 60 * 60 * 1000, minUsd: 0.5 }
  ];

  const hist = Array.isArray(quotaHistory) ? quotaHistory : [];
  const minSnapTsMs = Math.max(0, Number(policy.baselineResetAtMs || 0));
  const lockedB = policy.lockedBaselines || {};
  const cleanFloors = Object.assign({}, policy.cleanFloorBaselines || {});
  const maxAllowedGapMs = Math.max(3600 * 1000, (policy.collectionIntervalMinutes * 2 + 1) * 60 * 1000);
  const learned = {};
  const nextLocked = Object.assign({}, lockedB);
  const nextCalibrated = Object.assign({}, policy.calibratedBuckets || {});
  let lockedChanged = false;
  let calibratedChanged = false;
  let floorChanged = false;

  for (const def of bucketDefs) {
    const rawCandidates = [];
    let anchor = null;

    for (let i = 1; i < hist.length; i++) {
      const s1 = hist[i - 1];
      const s2 = hist[i];
      if (!s1 || !s2 || s2.tsMs <= s1.tsMs) continue;
      if (s1.tsMs < minSnapTsMs) {
        anchor = null;
        continue;
      }
      if (s2.tsMs - s1.tsMs > maxAllowedGapMs) {
        anchor = null;
        continue;
      }

      const b1 = s1.buckets && s1.buckets[def.id];
      const b2 = s2.buckets && s2.buckets[def.id];
      if (!b1 || !b2 || b1.usedPct === null || b2.usedPct === null) {
        anchor = null;
        continue;
      }
      if (b1.resetMs && b2.resetMs && Math.abs(b2.resetMs - b1.resetMs) > 5 * 60 * 1000) {
        anchor = null;
        continue;
      }
      if (b2.usedPct < b1.usedPct - 0.2) {
        anchor = null;
        continue;
      }

      const stepPct = b2.usedPct - b1.usedPct;
      const stepUsd = sumPoolUsdBetween(def.pool, s1.tsMs, s2.tsMs);
      // 任何单步发生“官方掉电 >= 1.8% 但全组几乎零上报 (< $0.15)”的偷跑/断传迹象，立即切断当前长窗口锚点，严禁脏段混入！
      if (stepPct >= 1.8 && stepUsd < 0.15) {
        anchor = null;
        continue;
      }

      if (!anchor) anchor = s1;
      const bAnchor = anchor.buckets && anchor.buckets[def.id];
      if (!bAnchor || bAnchor.usedPct === null) {
        anchor = s1;
        continue;
      }

      const spanPct = b2.usedPct - bAnchor.usedPct;
      const spanDurMs = s2.tsMs - anchor.tsMs;
      if (spanPct >= def.minSpanPct && spanDurMs >= def.minSpanDurMs) {
        const spanUsd = sumPoolUsdBetween(def.pool, anchor.tsMs, s2.tsMs);
        if (spanUsd >= def.minUsd) {
          const est100Usd = (spanUsd / spanPct) * 100;
          if (est100Usd >= 5 && est100Usd <= 200000) {
            rawCandidates.push(Math.round(est100Usd * 100) / 100);
          }
        }
        anchor = s2;
      }
    }

    store.calibrationSamples[def.id] = rawCandidates.slice(-30);
    const activeSamples = store.calibrationSamples[def.id] || [];
    const cleanConsensus = estimateCleanMacroBaseline(activeSamples);

    if (cleanConsensus) {
      const prevFloor = Number(cleanFloors[def.id] || 0);
      if (!prevFloor || Math.abs(cleanConsensus.medianUsd - prevFloor) >= 0.05) {
        cleanFloors[def.id] = cleanConsensus.medianUsd;
        floorChanged = true;
      }
    }

    // 已锁定桶绝不自动修改基准值
    if (lockedB[def.id]) continue;

    if (cleanConsensus) {
      learned[def.field] = cleanConsensus.medianUsd;
      if (!nextCalibrated[def.id]) {
        nextCalibrated[def.id] = true;
        calibratedChanged = true;
      }
      if (cleanConsensus.isAutoLockReady) {
        nextLocked[def.id] = true;
        lockedChanged = true;
      }
    } else if (activeSamples.length >= 5) {
      const med = Math.round(medianOfNumbers(activeSamples) * 100) / 100;
      const floorV = Number(cleanFloors[def.id] || 0);
      if (!floorV || med >= floorV * 0.85) {
        learned[def.field] = med;
        if (!nextCalibrated[def.id]) {
          nextCalibrated[def.id] = true;
          calibratedChanged = true;
        }
      }
    }
  }

  if (floorChanged) {
    learned.cleanFloorBaselines = cleanFloors;
  }
  if (calibratedChanged) {
    learned.calibratedBuckets = nextCalibrated;
  }
  if (lockedChanged) {
    learned.lockedBaselines = nextLocked;
  }

  return Object.keys(learned).length > 0 ? learned : null;
}

function computeActivePoolLocks(state) {
  const gVerdict = evaluateQuotaGuard(state, '', 'gemini-4-pro', { ignoreNonFamilyBypass: true });
  const pVerdict = evaluateQuotaGuard(state, '', 'claude-sonnet-5', { ignoreNonFamilyBypass: true });
  const isPoolLockReason = (v) =>
    Boolean(
      v &&
        v.blocked &&
        v.reasonCode !== 'allowing_bind' &&
        v.reasonCode !== 'unbound_identity' &&
        v.reasonCode !== 'roster_code_required'
    );
  return {
    gemini: isPoolLockReason(gVerdict),
    '3p': isPoolLockReason(pVerdict)
  };
}

async function syncAll(dataDir, options = {}) {
  let cfg = loadConfig(dataDir);
  const { storePath, store } = loadLocalStore(cfg.dataDir);
  repairHooksJsonIfNeeded(options.targetPluginRoot || PLUGIN_ROOT);

  // 同组配对历史归属人与未完成握手崩溃自愈保护：
  // 0) 若进程在上次保存 inviteToken 后、云端响应前退出（cfg.inviteToken && !cfg.deviceToken），本次先做 0 事件空载握手确认新身份，绝不提前按旧邮箱误判为同一人；
  // 1) 若已持有有效 deviceToken 且已确认成员与 pendingHistoryOwnerEmail 是同一人，保留本机历史并解除标记；
  // 2) 若不是同一人（或无有效 deviceToken），必须先补做 usage-store.json 清理再解除标记；若磁盘仍不可写，本次降级为纯心跳、禁止上传任何旧本地记录！
  let forceHeartbeatNoUpload = false;
  const resumingUnconfirmedInvite = Boolean(
    !options._duringPairingHandshake &&
      !options._calledFromPairWithCarpoolToken &&
      cfg.inviteToken &&
      !cfg.deviceToken &&
      !cfg.adminKey
  );
  const resumedHistoryOwner = resumingUnconfirmedInvite
    ? String(cfg.pendingHistoryOwnerEmail || '__unattributed__').trim().toLowerCase() || '__unattributed__'
    : '';
  const resumedCandSalt = resumingUnconfirmedInvite
    ? cfg.pendingSeatSwitchSalt || crypto.randomBytes(16).toString('hex')
    : '';
  const resumedCandSlug = resumedCandSalt ? generateMachineFallbackId(resumedCandSalt).deviceSlug : '';

  if (!resumingUnconfirmedInvite && cfg.pendingHistoryOwnerEmail && !options._duringPairingHandshake) {
    if (!hasForeignPendingHistory(cfg)) {
      try {
        cfg = saveLocalConfig(cfg.dataDir, {
          pendingHistoryOwnerEmail: '',
          pendingSeatSwitchPurge: false,
          pendingSeatSwitchSalt: ''
        });
      } catch (_) {}
    } else {
      try {
        const preservedRemoteCache = store && store.remoteCache ? store.remoteCache : {};
        purgeLocalHistoryForGroupTransition(cfg.dataDir);
        const reloadedAfterPurge = loadLocalStore(cfg.dataDir);
        reloadedAfterPurge.store.remoteCache = preservedRemoteCache;
        writeJsonAtomic(reloadedAfterPurge.storePath, reloadedAfterPurge.store);
        for (const k of Object.keys(store)) delete store[k];
        Object.assign(store, reloadedAfterPurge.store);
        const clearPatch = {
          pendingHistoryOwnerEmail: '',
          pendingSeatSwitchPurge: false,
          pendingSeatSwitchSalt: ''
        };
        if (cfg.pendingSeatSwitchSalt) {
          clearPatch.deviceSalt = cfg.pendingSeatSwitchSalt;
        }
        cfg = saveLocalConfig(cfg.dataDir, clearPatch);
      } catch (_) {
        forceHeartbeatNoUpload = true;
        store.localEvents = {};
        store.pendingTamperSignals = [];
      }
    }
  }

  const acctDet = detectLocalActiveAccount(cfg, store);
  syncStoreAccountSwitchState(store, acctDet);

  if (
    !forceHeartbeatNoUpload &&
    !resumingUnconfirmedInvite &&
    options.scanLocal !== false &&
    !cfg.policy.collectionPaused
  ) {
    scanLocalBrainTranscripts(store, cfg, Boolean(options.forceFullScan));
  }

  let outgoingAnchors = options.anchors ? Object.assign({}, options.anchors) : null;
  let quotaSnapshot = null;

  // 若本机当前登录的是非家庭组 Google 账号或自费 API Key，绝不轮询上传本机 agy /usage，防止非家庭账号配额污染全组官方池倒计时与对账历史！
  if (acctDet.isNonFamilyExempt && options.pollAgyCli !== false) {
    store.agyCliStatus = {
      available: Boolean(store.agyCliStatus && store.agyCliStatus.available),
      parsed: false,
      reason: 'skipped_non_family_account',
      checkedAt: new Date().toISOString()
    };
  }

  // 每次同步前先对成员电脑本机 hooks.json 执行一次 <0.1ms 完整性自检：若有人手删了 PreInvocation / Stop 钩子，立即自愈还原并记录篡改信号！
  const syncPluginRoot = options.targetPluginRoot ? path.resolve(options.targetPluginRoot) : PLUGIN_ROOT;
  if (cfg.isFromFamilyBundle || !cfg.adminKey) {
    const hookCheck = repairHooksJsonIfNeeded(syncPluginRoot);
    if (hookCheck && hookCheck.repaired && hookCheck.wasSecurityTamper) {
      store.pendingTamperSignals = Array.isArray(store.pendingTamperSignals) ? store.pendingTamperSignals : [];
      store.pendingTamperSignals.push({
        type: 'code.tamper',
        detail: '检测到本地 hooks.json 拦截钩子配置被删除或禁用，已自动修复还原。'
      });
    }
  }

  const remoteAdminEmailNorm = String(
    (store.remoteCache && store.remoteCache.adminEmail) || ''
  ).trim().toLowerCase();
  const selfEmailNorm = String(cfg.memberEmail || cfg.memberId || '').trim().toLowerCase();
  const isPrimaryAdminLocal = Boolean(!cfg.isFromFamilyBundle && cfg.adminKey);
  const selfRosterRecord =
    selfEmailNorm && store.remoteCache && store.remoteCache.roster
      ? store.remoteCache.roster[selfEmailNorm] || null
      : null;
  // v5.2.3 修复管理员副机采集盲区：管理员通过 AGYCAR 配对码接入的第 2/3 台电脑（isFromFamilyBundle=true、持有 deviceToken）同样属于管理员本人席位，允许采集上报官方 agy CLI 读数！
  const isPairedAdminSeatLocal = Boolean(
    (cfg.deviceToken || cfg.adminKey) &&
      cfg.emailConfirmed &&
      ((store.remoteCache && store.remoteCache.isQuotaAuthority) ||
        (remoteAdminEmailNorm && selfEmailNorm && selfEmailNorm === remoteAdminEmailNorm) ||
        (selfRosterRecord && selfRosterRecord.role === 'admin' && selfRosterRecord.active !== false))
  );
  const prevOfficialQuota = cfg.anchors && cfg.anchors.officialQuota;
  const prevOfficialCapturedMs =
    (prevOfficialQuota && prevOfficialQuota.capturedAt && Date.parse(prevOfficialQuota.capturedAt)) || 0;
  const hasFreshAdminOfficialQuotaLocal = Boolean(
    prevOfficialQuota &&
      prevOfficialQuota.authorityTier === 'admin' &&
      prevOfficialCapturedMs > 0 &&
      Date.now() - prevOfficialCapturedMs < 15 * 60 * 1000
  );
  // 可选辅助源：当管理员主动勾选 allowMemberCliQuotaFallback 且管理员超过 15 分钟无 CLI 读数时，允许已核验家庭号 (verified) 的成员设备代采官方余量
  const isVerifiedMemberCliFallbackLocal = Boolean(
    !isPrimaryAdminLocal &&
      !isPairedAdminSeatLocal &&
      cfg.policy &&
      cfg.policy.allowMemberCliQuotaFallback &&
      cfg.deviceToken &&
      cfg.emailConfirmed &&
      !acctDet.isNonFamilyExempt &&
      acctDet.status === 'verified' &&
      !hasFreshAdminOfficialQuotaLocal
  );
  const isLocalQuotaAuthority = Boolean(
    isPrimaryAdminLocal || isPairedAdminSeatLocal || isVerifiedMemberCliFallbackLocal
  );

  const shouldPollAgy =
    isLocalQuotaAuthority &&
    !acctDet.isNonFamilyExempt &&
    options.pollAgyCli !== false &&
    !cfg.policy.collectionPaused &&
    (options.forceAgyPoll ||
      !store.lastAgyPollMs ||
      Date.now() - store.lastAgyPollMs >= AGY_USAGE_POLL_INTERVAL_MS);

  if (shouldPollAgy) {
    const agyRes =
      typeof options._testPollAgyFn === 'function'
        ? await options._testPollAgyFn(cfg.quotaCliPath)
        : await tryPollAgyCliUsageAsync(cfg.quotaCliPath);
    store.lastAgyPollMs = Date.now();
    store.agyCliStatus = {
      available: agyRes.available,
      parsed: Boolean(agyRes.parsed),
      reason: agyRes.reason || '',
      checkedAt: new Date().toISOString()
    };

    if (agyRes.parsed) {
      const patchAnchors = {
        source: 'agy_cli',
        gemini5hResetMs: agyRes.gemini5h ? agyRes.gemini5h.resetMs : cfg.anchors.gemini5hResetMs,
        geminiWeeklyResetMs: agyRes.geminiWeekly ? agyRes.geminiWeekly.resetMs : cfg.anchors.geminiWeeklyResetMs,
        p35hResetMs: agyRes.p35h ? agyRes.p35h.resetMs : cfg.anchors.p35hResetMs,
        p3WeeklyResetMs: agyRes.p3Weekly ? agyRes.p3Weekly.resetMs : cfg.anchors.p3WeeklyResetMs,
        fiveHourAnchorMs: agyRes.gemini5h ? agyRes.gemini5h.resetMs : cfg.anchors.fiveHourAnchorMs,
        weeklyAnchorMs: agyRes.geminiWeekly ? agyRes.geminiWeekly.resetMs : cfg.anchors.weeklyAnchorMs,
        officialQuota: {
          capturedAt: new Date(agyRes.observedAtMs).toISOString(),
          capturedBy: emailLocalPart(cfg.memberName) || 'admin',
          authorityTier: isPrimaryAdminLocal || isPairedAdminSeatLocal ? 'admin' : 'member_fallback',
          buckets: agyRes.buckets
        }
      };

      cfg = saveLocalConfig(cfg.dataDir, { anchors: patchAnchors });
      outgoingAnchors = Object.assign({}, outgoingAnchors || {}, patchAnchors);

      const snapBuckets = {};
      for (const b of agyRes.buckets) {
        snapBuckets[b.id] = { usedPct: b.usedPct, remainingPct: b.remainingPct, resetMs: b.resetMs };
      }
      quotaSnapshot = {
        tsMs: agyRes.observedAtMs,
        buckets: snapBuckets,
        reportedBy: emailLocalPart(cfg.memberName) || 'admin'
      };
      store.localQuotaHistory.push(quotaSnapshot);
      pruneLocalStore(store);
    }
  }

  const previewMembers = Object.assign({}, (store.remoteCache && store.remoteCache.members) || {});
  previewMembers[cfg.memberId.toLowerCase()] = {
    devices: (previewMembers[cfg.memberId.toLowerCase()] && previewMembers[cfg.memberId.toLowerCase()].devices) || {
      [cfg.deviceSlug]: { deviceSlug: cfg.deviceSlug, revoked: false }
    },
    events: hasForeignPendingHistory(cfg) || forceHeartbeatNoUpload ? [] : Object.values(store.localEvents)
  };
  const histPreview =
    store.remoteCache && Array.isArray(store.remoteCache.quotaHistory) && store.remoteCache.quotaHistory.length > 0
      ? store.remoteCache.quotaHistory
      : store.localQuotaHistory;

  let learnedBaselines = null;
  if (isPrimaryAdminLocal && cfg.policy.autoCalibrateBaseline) {
    learnedBaselines = updateCalibrationSamplesAndLearn(store, previewMembers, histPreview, cfg.policy);
    if (learnedBaselines) {
      cfg = saveLocalConfig(cfg.dataDir, { policy: learnedBaselines });
    }
  }

  const existingSolo = [
    ...((store.remoteCache && store.remoteCache.soloSamples) || []),
    ...(store.localSoloSamples || [])
  ];
  const newSoloSamples = isPrimaryAdminLocal
    ? extractNewSoloSamples(
        previewMembers,
        (store.remoteCache && store.remoteCache.roster) || {},
        histPreview,
        existingSolo
      )
    : [];
  if (newSoloSamples.length > 0) {
    store.localSoloSamples = [...(store.localSoloSamples || []), ...newSoloSamples].slice(-200);
  }

  const preState = buildFullDashboardState(cfg, store, {});
  const activePoolLocks = computeActivePoolLocks(preState);

  let syncResult = null;
  let syncError = '';

  try {
    const syncOpts = Object.assign(
      {},
      options,
      {
        anchors: outgoingAnchors || options.anchors,
        quotaSnapshot: quotaSnapshot || options.quotaSnapshot,
        learnedBaselines,
        activePoolLocks,
        newSoloSamples
      },
      resumingUnconfirmedInvite
        ? {
            action: 'pair_invite',
            inviteToken: cfg.inviteToken,
            skipEventsUpload: true,
            previousPairedEmail: resumedHistoryOwner !== '__unattributed__' ? resumedHistoryOwner : '',
            freshCandidateDeviceSlug: resumedCandSlug
          }
        : {},
      forceHeartbeatNoUpload
        ? {
            action:
              !options.action || options.action === 'sync' ? 'heartbeat' : options.action,
            skipEventsUpload: true
          }
        : {}
    );
    if (cfg.syncMode !== 'local_only') {
      if (cfg.endpointUrl && (cfg.syncMode === 'cloud_webhook' || !cfg.sharedDir)) {
        syncResult = await syncViaCloudWebhook(cfg, store, syncOpts);
      } else if (cfg.sharedDir && cfg.syncMode === 'shared_folder') {
        syncResult = syncViaSharedFolder(cfg, store, syncOpts);
      }
    }
  } catch (err) {
    syncError = err && err.message ? err.message : String(err);
    // 若多批次上传中途中断但第 0 批已签发并持久化了独立 deviceToken，立即从磁盘重载最新 cfg
    cfg = loadConfig(cfg.dataDir, '', { fast: true });
  }

  if (syncResult && syncResult.ok) {
    store.lastCloudSyncMs = Date.now();
    store.lastReportedVersion = readInstalledPluginVersion(options.targetPluginRoot || PLUGIN_ROOT);
    store.lastSyncError = '';
    let mergedRemotePolicy = syncResult.policy || cfg.policy;
    if (syncResult.policy && cfg.policy) {
      mergedRemotePolicy = Object.assign({}, syncResult.policy);
      for (const localExtKey of [
        'notifyOnQuotaReset',
        'autoBriefingEnabled',
        'autoBriefingIntervalMinutes',
        'allowMemberCliQuotaFallback',
        'hostedClientMode',
        'privacyHashMode'
      ]) {
        if (mergedRemotePolicy[localExtKey] === undefined && cfg.policy[localExtKey] !== undefined) {
          mergedRemotePolicy[localExtKey] = cfg.policy[localExtKey];
        }
      }
    }

    store.remoteCache = {
      serverVersion: syncResult.serverVersion || 1,
      hasAdminClaimed: Boolean(syncResult.hasAdminClaimed),
      adminEmail: syncResult.adminEmail || '',
      isAdmin: Boolean(syncResult.isAdmin),
      isQuotaAuthority: Boolean(syncResult.isQuotaAuthority),
      legacyKeyDisabled: Boolean(syncResult.legacyKeyDisabled),
      credentialedDevices: syncResult.credentialedDevices || null,
      isDeviceRevoked: Boolean(syncResult.isDeviceRevoked),
      roster: syncResult.roster || {},
      revokedDevices: syncResult.revokedDevices || {},
      memberLocks: syncResult.memberLocks || {},
      auditLogs: Array.isArray(syncResult.auditLogs) ? syncResult.auditLogs : [],
      soloSamples: Array.isArray(syncResult.soloSamples) ? syncResult.soloSamples : store.localSoloSamples,
      updatedAt: syncResult.updatedAt || new Date().toISOString(),
      policy: mergedRemotePolicy,
      quotaHistory: Array.isArray(syncResult.quotaHistory) ? syncResult.quotaHistory : store.localQuotaHistory,
      anchors: syncResult.anchors || {},
      latestOta: syncResult.latestOta || (store.remoteCache && store.remoteCache.latestOta) || null,
      otaPublicKeyPem:
        syncResult.otaPublicKeyPem || (store.remoteCache && store.remoteCache.otaPublicKeyPem) || '',
      members: syncResult.members || {}
    };

    const nextPatch = {};
    if (cfg.previousMemberId) nextPatch.previousMemberId = '';
    if (syncResult.issuedDeviceToken) {
      nextPatch.deviceToken = syncResult.issuedDeviceToken;
      nextPatch.inviteToken = '';
      if (!cfg.adminKey) {
        nextPatch.familyKey = '';
      }
    }
    if (syncResult.enrolledMember && syncResult.enrolledMember.email) {
      const enrEmail = String(syncResult.enrolledMember.email).trim().toLowerCase();
      nextPatch.memberEmail = enrEmail;
      nextPatch.displayName = syncResult.enrolledMember.displayName || '';
      nextPatch.enrollCode = syncResult.enrolledMember.enrollCode || cfg.enrollCode;
      if (syncResult.enrolledMember.assignedDeviceSlug) {
        nextPatch.deviceSlug = syncResult.enrolledMember.assignedDeviceSlug;
      }
      if (
        syncResult.enrolledMember.boundEmailHash &&
        /^[a-f0-9]{64}$/i.test(String(syncResult.enrolledMember.boundEmailHash))
      ) {
        nextPatch.localAccountEmailHash = String(syncResult.enrolledMember.boundEmailHash).toLowerCase();
      } else if (isPrivacySeatId(enrEmail) && !cfg.localAccountEmailHash) {
        const cand = detectEmailCandidate(false);
        if (cand && isValidEmail(cand.email)) {
          nextPatch.localAccountEmailHash = hashEmailSha256(cand.email);
        }
      }
      if (isPrivacySeatId(enrEmail) || (mergedRemotePolicy && mergedRemotePolicy.privacyHashMode)) {
        nextPatch.hideHostname = true;
      }
    }
    if (syncResult.anchors && Object.keys(syncResult.anchors).length > 0) {
      nextPatch.anchors = syncResult.anchors;
    }
    if (syncResult.policy) {
      nextPatch.policy = mergedRemotePolicy;
    }
    if (Object.keys(nextPatch).length > 0) {
      cfg = saveLocalConfig(cfg.dataDir, nextPatch);
    }

    // 中途退出恢复握手完成：此时已取得云端确认的 deviceToken 与 memberEmail，立即按真实归属人决定保留续传或清空隔离！
    if (resumingUnconfirmedInvite && cfg.deviceToken) {
      const confirmedAfterResume =
        cfg.emailConfirmed && cfg.memberEmail ? String(cfg.memberEmail).trim().toLowerCase() : '';
      const isSameAfterResume = Boolean(
        resumedHistoryOwner &&
          resumedHistoryOwner !== '__unattributed__' &&
          confirmedAfterResume &&
          confirmedAfterResume === resumedHistoryOwner
      );
      if (isSameAfterResume) {
        try {
          cfg = saveLocalConfig(cfg.dataDir, {
            pendingHistoryOwnerEmail: '',
            pendingSeatSwitchPurge: false,
            pendingSeatSwitchSalt: ''
          });
        } catch (_) {}
        if (options.scanLocal !== false && !cfg.policy.collectionPaused) {
          scanLocalBrainTranscripts(store, cfg, Boolean(options.forceFullScan));
        }
        try {
          if (cfg.endpointUrl && (cfg.syncMode === 'cloud_webhook' || !cfg.sharedDir)) {
            const followUp = await syncViaCloudWebhook(cfg, store, { action: 'sync' });
            if (followUp && followUp.ok && followUp.members) {
              store.remoteCache.members = followUp.members;
            }
          } else if (cfg.sharedDir && cfg.syncMode === 'shared_folder') {
            const followUpShared = syncViaSharedFolder(cfg, store, { action: 'sync' });
            if (followUpShared && followUpShared.members) {
              store.remoteCache.members = followUpShared.members;
            }
          }
        } catch (_) {}
      } else {
        try {
          const preservedRemoteCache = store && store.remoteCache ? store.remoteCache : {};
          purgeLocalHistoryForGroupTransition(cfg.dataDir);
          const reloadedAfterPurge = loadLocalStore(cfg.dataDir);
          reloadedAfterPurge.store.remoteCache = preservedRemoteCache;
          writeJsonAtomic(reloadedAfterPurge.storePath, reloadedAfterPurge.store);
          for (const k of Object.keys(store)) delete store[k];
          Object.assign(store, reloadedAfterPurge.store);
          cfg = saveLocalConfig(cfg.dataDir, {
            deviceSalt: resumedCandSalt,
            pendingHistoryOwnerEmail: '',
            pendingSeatSwitchPurge: false,
            pendingSeatSwitchSalt: ''
          });
        } catch (_) {
          forceHeartbeatNoUpload = true;
          store.localEvents = {};
          store.pendingTamperSignals = [];
        }
      }
    }

    // 处理管理员触发的设备清理重传 (resyncEpoch) 或重设起算时间点 (cutoffSec)
    if (options.action === 'purge_device' || options.action === 'reset_member_events') {
      const lockedB = (cfg.policy && cfg.policy.lockedBaselines) || {};
      for (const bid of ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly']) {
        if (!lockedB[bid]) store.calibrationSamples[bid] = [];
      }
    }

    const remoteSelf =
      syncResult.members && syncResult.members[String(cfg.memberId).toLowerCase()];
    if (remoteSelf) {
      if (Number(remoteSelf.cutoffSec || 0) > Number(store.memberCutoffSec || 0)) {
        store.memberCutoffSec = Number(remoteSelf.cutoffSec);
        pruneLocalStore(store);
      }
      if (
        !options.skipEventsUpload &&
        !resumingUnconfirmedInvite &&
        !forceHeartbeatNoUpload &&
        Number(remoteSelf.resyncEpoch || 0) > Number(store.lastResyncEpoch || 0) &&
        !syncResult.isDeviceRevoked &&
        !options._isAutoResyncRetry
      ) {
        store.lastResyncEpoch = Number(remoteSelf.resyncEpoch);
        store.syncedEventSigs = {};
        // 确保所有本地保留事件均已打上当前正确电脑的 deviceSlug 标签，并立即补传干净数据
        for (const [eid, ev] of Object.entries(store.localEvents)) {
          if (Array.isArray(ev) && !ev[8]) {
            ev[8] = cfg.deviceSlug;
            store.localEvents[eid] = ev;
          }
        }
        try {
          if (cfg.endpointUrl && (cfg.syncMode === 'cloud_webhook' || !cfg.sharedDir)) {
            const retryRes = await syncViaCloudWebhook(cfg, store, {
              action: 'sync',
              _isAutoResyncRetry: true
            });
            if (retryRes && retryRes.ok) {
              store.remoteCache.members = retryRes.members || store.remoteCache.members;
            }
          }
        } catch (_) {}
      }
    }

    if (
      !options.skipEventsUpload &&
      !resumingUnconfirmedInvite &&
      !forceHeartbeatNoUpload &&
      syncResult.serverVersion >= 3 &&
      !store.usingHmacIds
    ) {
      scanLocalBrainTranscripts(store, cfg, true);
    }

    // 后台常规 5 分钟同步 / Stop 钩子自动检测并无感静默应用管理员签名的 OTA 热更新！
    if (options.allowAutoOta !== false && syncResult.latestOta && syncResult.latestOta.version) {
      try {
        const otaRes = await trySilentOtaPullAndApply(cfg, store, syncResult, options);
        if (otaRes && otaRes.applied) {
          // 升级落盘成功后立即补发一次新版本号心跳，使管理员花名册即刻看到该设备已无感升至最新版！
          try {
            if (cfg.endpointUrl && (cfg.syncMode === 'cloud_webhook' || !cfg.sharedDir)) {
              const hbRes = await syncViaCloudWebhook(cfg, store, {
                action: 'heartbeat',
                clientVersionOverride: otaRes.toVersion,
                targetPluginRoot: options.targetPluginRoot,
                timeoutMs: 10000
              });
              if (hbRes && hbRes.ok) {
                if (hbRes.issuedDeviceToken) {
                  cfg = saveLocalConfig(cfg.dataDir, Object.assign(
                    { deviceToken: hbRes.issuedDeviceToken, inviteToken: '' },
                    cfg.adminKey ? {} : { familyKey: '' }
                  ));
                }
                if (hbRes.members) store.remoteCache.members = hbRes.members;
                if (Array.isArray(hbRes.auditLogs)) store.remoteCache.auditLogs = hbRes.auditLogs;
              }
            } else if (cfg.sharedDir) {
              const hbShared = syncViaSharedFolder(cfg, store, { action: 'heartbeat' });
              if (hbShared && hbShared.issuedDeviceToken) {
                cfg = saveLocalConfig(cfg.dataDir, Object.assign(
                  { deviceToken: hbShared.issuedDeviceToken, inviteToken: '' },
                  cfg.adminKey ? {} : { familyKey: '' }
                ));
              }
              if (hbShared && hbShared.members) {
                store.remoteCache.members = hbShared.members;
              }
              if (hbShared && Array.isArray(hbShared.auditLogs)) {
                store.remoteCache.auditLogs = hbShared.auditLogs;
              }
            }
          } catch (_) {}
        }
      } catch (otaErr) {
        store.otaStatus = Object.assign({}, store.otaStatus || {}, {
          lastCheckedAt: new Date().toISOString(),
          lastError: otaErr && otaErr.message ? otaErr.message : String(otaErr)
        });
      }
    }
  } else if (syncError && !options.silentError) {
    store.lastSyncError = syncError;
  }

  // v4.5.0 管理员机自动检测“曾重度消耗 (>=80%) 的配额池已完成重置满血回血”，自动向 Telegram / Webhook 推送回血通知！
  try {
    await checkAndFireQuotaResetRecovery(cfg, store);
  } catch (_) {}

  // v4.7.1 管理员机可选“按自定义时间间隔定时自动群简报”（每隔 N 分钟/小时自动往 TG 群推送一次余量简报）
  try {
    await checkAndFireScheduledBriefing(cfg, store);
  } catch (_) {}

  // v4.6.2 SaaS 自动静默检查上游 GitHub 版本（每 30 分钟或手动点同步时后台 < 1KB 轻量对比，有新版仅亮起红点胶囊按钮）
  if (
    !cfg.isFromFamilyBundle &&
    cfg.adminKey &&
    cfg.upstream &&
    cfg.upstream.configured &&
    options.checkUpstream !== false &&
    (options.forceAgyPoll ||
      options.forceUpstreamCheck ||
      Date.now() - Number(store.lastUpstreamCheckMs || 0) >= 30 * 60 * 1000)
  ) {
    try {
      await checkUpstreamGithubUpdate(cfg.dataDir, {
        targetPluginRoot: options.targetPluginRoot || PLUGIN_ROOT,
        timeoutMs: 6000
      });
      const refreshed = loadLocalStore(cfg.dataDir);
      store.lastUpstreamCheckMs = refreshed.store.lastUpstreamCheckMs;
      store.upstreamStatus = refreshed.store.upstreamStatus;
    } catch (_) {
      store.lastUpstreamCheckMs = Date.now();
    }
  }

  if (!forceHeartbeatNoUpload) {
    writeJsonAtomic(storePath, store);
  }
  return { cfg, store, syncError, syncResult };
}

/**
 * v4.5.0 实时燃速与提前见底预测 (EWMA / 近期同周期速率领航，< 0.1ms 纯内存计算)
 */
function computeBucketBurnRate(
  bucketId,
  quotaHistory,
  officialRemainingPct,
  remainingMs,
  startMs,
  nowMs = Date.now(),
  allPoolEvents = [],
  pool100Usd = 0
) {
  if (officialRemainingPct === null || officialRemainingPct === undefined || !Number.isFinite(Number(officialRemainingPct))) {
    return null;
  }
  const remPct = Number(officialRemainingPct);
  if (remPct >= 99.95 && remainingMs <= 0) {
    return {
      status: 'idle',
      pctPerHour: 0,
      etaMs: null,
      etaText: '',
      willExhaustEarly: false,
      label: '🟢 满血空闲'
    };
  }

  let pctPerHour = null;
  const hist = Array.isArray(quotaHistory) ? quotaHistory : [];
  if (hist.length >= 2) {
    const latest = hist[hist.length - 1];
    const latestB = latest && latest.buckets && latest.buckets[bucketId];
    const isFreshInCycle =
      latest &&
      latestB &&
      latestB.usedPct !== null &&
      latest.tsMs >= Number(startMs || 0) &&
      nowMs - latest.tsMs <= 95 * 60 * 1000 &&
      (!latestB.resetMs || nowMs < Number(latestB.resetMs));
    if (isFreshInCycle) {
      const lookbackStartMs = Math.max(Number(startMs || 0), latest.tsMs - 95 * 60 * 1000);
      let baselineSnap = null;
      for (let i = hist.length - 2; i >= 0; i--) {
        const s = hist[i];
        if (!s || s.tsMs < lookbackStartMs) break;
        const sb = s.buckets && s.buckets[bucketId];
        if (!sb || sb.usedPct === null) continue;
        if (latestB.resetMs && sb.resetMs && Math.abs(latestB.resetMs - sb.resetMs) > 5 * 60 * 1000) break;
        if (latestB.usedPct < sb.usedPct - 0.3) break;
        baselineSnap = s;
      }
      if (baselineSnap) {
        const spanHours = (latest.tsMs - baselineSnap.tsMs) / 3600000;
        const deltaUsed = Math.max(0, latestB.usedPct - baselineSnap.buckets[bucketId].usedPct);
        if (spanHours >= 0.1 && deltaUsed >= 0.5) {
          pctPerHour = Math.round((deltaUsed / spanHours) * 10) / 10;
        } else {
          pctPerHour = 0;
        }
      }
    }
  }

  // 若装有 agy CLI 的电脑暂未在线刷新快照，回退使用近 60 分钟全组实时日志消耗计算当前燃速
  if (pctPerHour === null && pool100Usd > 0 && Array.isArray(allPoolEvents)) {
    const cut1hSec = Math.max(Math.floor(Number(startMs || 0) / 1000), Math.floor((nowMs - 3600000) / 1000));
    const nowSec = Math.ceil(nowMs / 1000);
    let recentMicro = 0;
    for (let i = 0; i < allPoolEvents.length; i++) {
      const ev = allPoolEvents[i];
      if (ev[0] >= cut1hSec && ev[0] <= nowSec) recentMicro += Number(ev[1] || 0);
    }
    const recentUsd = recentMicro / 1_000_000;
    pctPerHour = Math.round(((recentUsd / pool100Usd) * 100) * 10) / 10;
  }

  if (pctPerHour === null || pctPerHour <= 0) {
    return {
      status: remPct <= 15 ? 'low' : 'idle',
      pctPerHour: 0,
      etaMs: null,
      etaText: '',
      willExhaustEarly: false,
      label: remPct <= 15 ? `🟠 余量偏低 (${remPct.toFixed(1)}%)` : '🟢 当前空闲'
    };
  }

  if (pctPerHour < 0.8) {
    return {
      status: 'idle',
      pctPerHour,
      etaMs: null,
      etaText: '',
      willExhaustEarly: false,
      label: '🟢 燃速极低，可撑到重置'
    };
  }

  const etaMs = Math.round((remPct / pctPerHour) * 3600000);
  const etaText = formatDurationZh(etaMs);
  const willExhaustEarly = remainingMs > 0 && etaMs < remainingMs * 0.92;
  if (willExhaustEarly) {
    return {
      status: 'warn',
      pctPerHour,
      etaMs,
      etaText,
      willExhaustEarly: true,
      label: `🟠 按当前燃速 (${pctPerHour}%/h) 预计 ${etaText} 后提前见底`
    };
  }

  return {
    status: 'safe',
    pctPerHour,
    etaMs,
    etaText,
    willExhaustEarly: false,
    label: `🟢 燃速平稳 (${pctPerHour}%/h)，可撑到重置`
  };
}

/**
 * v4.5.0 6人车预留：多次隐形掉电缺口「交集嫌疑定位」引擎
 */
function computeGhostSuspectRanking(ghostHistory, rosterList) {
  const incidents = Array.isArray(ghostHistory) ? ghostHistory : [];
  if (incidents.length === 0) return [];
  const scoreMap = new Map();

  const ensureEntry = (nameOrEmail) => {
    const key = String(nameOrEmail || '').trim().toLowerCase();
    if (!key) return null;
    if (!scoreMap.has(key)) {
      const matched = (rosterList || []).find(
        (r) => r.email === key || String(r.displayName || '').toLowerCase() === key
      );
      scoreMap.set(key, {
        key,
        displayName: matched ? matched.displayName : nameOrEmail,
        email: matched ? matched.email : '',
        score: 0,
        uninstalledHits: 0,
        mismatchHits: 0,
        onlineIdleHits: 0,
        hitIncidents: 0
      });
    }
    return scoreMap.get(key);
  };

  for (const inc of incidents) {
    if (!inc || typeof inc !== 'object') continue;
    const touchedInThis = new Set();
    for (const u of inc.uninstalledMembers || []) {
      const e = ensureEntry(u);
      if (e) {
        e.uninstalledHits++;
        e.score += 3;
        touchedInThis.add(e.key);
      }
    }
    for (const m of inc.mismatchMembers || []) {
      const e = ensureEntry(m);
      if (e) {
        e.mismatchHits++;
        e.score += 2;
        touchedInThis.add(e.key);
      }
    }
    for (const o of inc.onlineIdleMembers || []) {
      const e = ensureEntry(o);
      if (e) {
        e.onlineIdleHits++;
        e.score += 1;
        touchedInThis.add(e.key);
      }
    }
    for (const k of touchedInThis) {
      const e = scoreMap.get(k);
      if (e) e.hitIncidents++;
    }
  }

  return Array.from(scoreMap.values())
    .filter((x) => x.hitIncidents > 0)
    .sort((a, b) => b.score - a.score || b.hitIncidents - a.hitIncidents)
    .map((x) => {
      const reasons = [];
      if (x.uninstalledHits > 0) reasons.push(`${x.uninstalledHits}次处于0台未装`);
      if (x.mismatchHits > 0) reasons.push(`${x.mismatchHits}次处于切非家庭号`);
      if (x.onlineIdleHits > 0) reasons.push(`${x.onlineIdleHits}次在线零上报`);
      return Object.assign({}, x, {
        totalIncidents: incidents.length,
        summaryReason: reasons.join(' · ')
      });
    });
}

/**
 * v4.5.0 并发大任务 (`swarm` / `invoke_subagent` / `run_workflow`) 低余量防撞车预检（单对话最多提醒 1 次，绝不刷屏）
 */
function evaluateHeavyTaskPreflight(dataDir, state, conversationId = '', activeModelName = '') {
  const hardVerdict = evaluateQuotaGuard(state, '', activeModelName, { invocationNum: 0 });
  if (hardVerdict && hardVerdict.blocked) {
    return { decision: 'deny', reason: hardVerdict.userMessage };
  }

  const policy = (state && state.policy) || defaultPolicy();
  const targetPool = activeModelName && activeModelName !== 'auto' ? classifyModelPool(activeModelName) : 'gemini';
  const win5h = targetPool === '3p' ? state.buckets.p35h : state.buckets.gemini5h;
  const winWk = targetPool === '3p' ? state.buckets.p3Weekly : state.buckets.geminiWeekly;
  const warnFloorPct = Math.max(20, Number(policy.reservePoolRemainingPct || 20));

  let lowWin = null;
  for (const w of [win5h, winWk]) {
    const rem = w && w.poolAudit ? w.poolAudit.officialRemainingPct : null;
    if (rem !== null && rem !== undefined && Number(rem) <= warnFloorPct) {
      lowWin = w;
      break;
    }
  }
  if (!lowWin) {
    return { decision: 'allow' };
  }

  // 按会话去重：同一对话只提示 1 次，拒绝反复弹窗打断
  if (conversationId) {
    try {
      const dir = resolveDataDir(dataDir);
      const notifyFile = path.join(dir, 'preflight-notified.json');
      const map = readJsonSafe(notifyFile, {});
      const dedupKey = `${conversationId}:${lowWin.bucketId}`;
      if (map[dedupKey] && Date.now() - Number(map[dedupKey]) < 6 * 3600 * 1000) {
        return { decision: 'allow' };
      }
      map[dedupKey] = Date.now();
      const entries = Object.entries(map)
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .slice(0, 120);
      writeJsonAtomic(notifyFile, Object.fromEntries(entries));
    } catch (_) {}
  }

  const remPct = Number(lowWin.poolAudit.officialRemainingPct).toFixed(1);
  return {
    decision: 'ask',
    reason: `⚠️ [家庭组并发大任务低余量预警] 当前「${lowWin.label}」仅剩 ${remPct}%（距重置 ${lowWin.remainingText}）。启动多代理并发任务可能迅速耗尽全组共享额度，确认继续吗？（本对话仅提醒此 1 次）`
  };
}

function normalizeWebhookUrlSmart(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || s === '***') return s;
  // 支持直接粘贴 BotFather Token (形如 123456789:AAHxyz... 或 bot123456789:AAHxyz...) 自动补全为官方 sendMessage 接口
  const bareMatch = s.match(/^(?:bot)?(\d{6,16}:[A-Za-z0-9_-]{20,})$/i);
  if (bareMatch) {
    return `https://api.telegram.org/bot${bareMatch[1]}/sendMessage`;
  }
  const urlMatch = s.match(/^https?:\/\/api\.telegram\.org\/bot([^/?#\s]+)(?:\/(?:getMe|getUpdates|sendMessage))?\/?$/i);
  if (urlMatch) {
    return `https://api.telegram.org/bot${urlMatch[1]}/sendMessage`;
  }
  return s;
}

function escapeTgHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildAsciiBatteryBar(pct, width = 8) {
  const w = Math.max(4, Math.floor(Number(width) || 8));
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  let filled = 0;
  if (p >= 98) filled = w;
  else if (p > 0) filled = Math.max(1, Math.min(w - 1, Math.round((p / 100) * w)));
  return '█'.repeat(filled) + '░'.repeat(w - filled);
}

function formatCompactDurationTg(ms, withResetSuffix = false) {
  const num = Number(ms || 0);
  if (!Number.isFinite(num) || num <= 0) return '';
  const totalMin = Math.max(1, Math.ceil(num / 60000));
  const days = Math.floor(totalMin / (24 * 60));
  const hours = Math.floor((totalMin % (24 * 60)) / 60);
  const mins = totalMin % 60;
  if (days > 0) {
    return hours > 0 ? `${days}天${hours}时` : `${days}天`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}时${mins}分` : `${hours}时`;
  }
  return withResetSuffix ? `${mins}分重置` : `${mins}分`;
}

function formatCompactBurnLineTg(burnRate) {
  if (!burnRate) return '';
  const rate = Number(burnRate.pctPerHour || 0);
  if (burnRate.willExhaustEarly && rate > 0) {
    const etaShort = formatCompactDurationTg(burnRate.etaMs, false);
    return etaShort ? `🟠 ${rate}%/时 · 约${etaShort}见底` : `🟠 ${rate}%/时 · 预计提前见底`;
  }
  if (burnRate.status === 'safe' && rate >= 0.8) {
    return `🟢 ${rate}%/时 · 可撑到重置`;
  }
  if (rate > 0 && rate < 0.8) {
    return '🟢 燃速极低 · 可撑到重置';
  }
  if (burnRate.status === 'low') {
    return '🟠 当前空闲 · 余量偏低';
  }
  if (burnRate.label) {
    return cleanBurnLabelForChat(burnRate.label);
  }
  return '🟢 当前空闲';
}

function cleanBurnLabelForChat(rawLabel) {
  return String(rawLabel || '')
    .replace(/%\/h\b/gi, '%/时')
    .replace(/燃速平稳\s*\(([^)]+)\)/g, '$1')
    .replace(/燃速平稳/g, '平稳')
    .replace(/，可撑到重置/g, ' · 可撑到重置');
}

function formatBriefingNowShort() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isWindowIdleFullForTg(win) {
  const aud = (win && win.poolAudit) || {};
  const hasRem = aud.officialRemainingPct !== null && aud.officialRemainingPct !== undefined;
  const remNum = hasRem ? Number(aud.officialRemainingPct) : null;
  return Boolean(win && (win.isIdleFull || (remNum !== null && remNum >= 99.95 && Number(win.remainingMs || 0) <= 0)));
}

function shortenTgNick(rawNick) {
  const s = String(rawNick || '').trim() || 'member';
  return s.length > 16 ? s.slice(0, 15) + '…' : s;
}

function formatTelegramBriefingHtml(state) {
  const b = state.buckets;
  const activeMembers = (state.roster || []).filter((r) => r.active);
  const onlineDevices = activeMembers.reduce((acc, r) => acc + Number(r.onlineDeviceCount || 0), 0);
  const totalDevices = activeMembers.reduce((acc, r) => acc + Number(r.activeDeviceCount || 0), 0);
  const INDENT = '\u00A0\u00A0\u00A0';

  const fmtPoolSection = (icon, sectionTitle, win5h, winWk) => {
    const idle5h = isWindowIdleFullForTg(win5h);
    const idleWk = isWindowIdleFullForTg(winWk);
    if (idle5h && idleWk) {
      return `${icon} <b>${escapeTgHtml(sectionTitle)}</b>\n<b>5h</b> <b>100%</b> · <b>7d</b> <b>100%</b>（满血空闲）`;
    }
    const out = [`${icon} <b>${escapeTgHtml(sectionTitle)}</b>`];
    for (const [shortTag, win] of [
      ['5h', win5h],
      ['7d', winWk]
    ]) {
      const aud = (win && win.poolAudit) || {};
      const hasRem = aud.officialRemainingPct !== null && aud.officialRemainingPct !== undefined;
      const remNum = hasRem ? Number(aud.officialRemainingPct) : null;
      const isIdle = isWindowIdleFullForTg(win);
      if (isIdle) {
        out.push(`<b>${shortTag}</b> <code>${buildAsciiBatteryBar(100, 8)}</code> <b>100%</b>`);
        out.push(`${INDENT}🟢 满血空闲`);
      } else if (remNum !== null) {
        const bar = buildAsciiBatteryBar(remNum, 8);
        out.push(`<b>${shortTag}</b> <code>${bar}</code> <b>${remNum.toFixed(1)}%</b>`);
        const remShort =
          Number(win && win.remainingMs) > 0
            ? formatCompactDurationTg(win.remainingMs, false)
            : '';
        if (remShort) {
          out.push(`${INDENT}⏳ ${escapeTgHtml(remShort)}后重置`);
        }
        const burnLine = formatCompactBurnLineTg(aud.burnRate);
        if (burnLine) {
          out.push(`${INDENT}${escapeTgHtml(burnLine)}`);
        }
      } else {
        out.push(
          `<b>${shortTag}</b> 已耗 <b>${escapeTgHtml((win && win.totals && win.totals.usdText) || '$0.00')}</b>`
        );
      }
    }
    return out.join('\n');
  };

  const g5Map = {};
  for (const m of (b.gemini5h && b.gemini5h.members) || []) {
    g5Map[String(m.memberId || '').toLowerCase()] = m;
  }
  const p5Map = {};
  for (const m of (b.p35h && b.p35h.members) || []) {
    p5Map[String(m.memberId || '').toLowerCase()] = m;
  }
  const pwMap = {};
  for (const m of (b.p3Weekly && b.p3Weekly.members) || []) {
    pwMap[String(m.memberId || '').toLowerCase()] = m;
  }
  const gwMembers = ((b.geminiWeekly && b.geminiWeekly.members) || []).filter((m) => m.rosterActive !== false);
  const memberBlocks = gwMembers.slice(0, 6).map((m, idx) => {
    const key = String(m.memberId || '').toLowerCase();
    const rItem = (state.roster || []).find((r) => String(r.email || '').toLowerCase() === key);
    const nick = shortenTgNick(
      (rItem && rItem.displayName) ||
        String(m.memberName || '')
          .split(' ')[0]
          .split('@')[0]
    );
    const m5 = g5Map[key];
    const p5 = p5Map[key];
    const pW = pwMap[key];
    const share5 = m5 ? m5.poolShareText : '0.0%';
    const shareW = m.poolShareText || '0.0%';
    let tag = '';
    if (m.isManuallyLocked) tag = ' 🔒';
    else if (m.isOverPoolCap || (m5 && m5.isOverPoolCap) || (p5 && p5.isOverPoolCap) || (pW && pW.isOverPoolCap)) tag = ' ⛔';
    else if (m.customQuotaPct === 0) tag = ' 🚫0%';
    const rows = [
      `<code>#${idx + 1}</code> <b>${escapeTgHtml(nick)}</b>${tag}`,
      `${INDENT}🔷 5h <code>${escapeTgHtml(share5)}</code> · 7d <code>${escapeTgHtml(shareW)}</code>`
    ];
    if ((pW && Number(pW.usd || 0) > 0) || (p5 && Number(p5.usd || 0) > 0)) {
      rows.push(
        `${INDENT}🟣 5h <code>${escapeTgHtml(p5 ? p5.poolShareText : '0.0%')}</code> · 7d <code>${escapeTgHtml(
          pW ? pW.poolShareText : '0.0%'
        )}</code>`
      );
    }
    return rows.join('\n');
  });

  const hasGhost = b.gemini5h.poolAudit.hasGhostAlert || b.geminiWeekly.poolAudit.hasGhostAlert;
  const isEst = b.gemini5h.poolAudit.isOfflineEstimated && !hasGhost;
  const footerLine = hasGhost
    ? `🚨 <b>对账告警</b> · 检测到未上报消耗缺口`
    : isEst
    ? `📡 <b>对账正常</b> · 离线推算 <code>v${escapeTgHtml(state.clientVersion)}</code>`
    : `✅ <b>对账正常</b> · <code>v${escapeTgHtml(state.clientVersion)}</code>`;

  const sections = [
    `🏠 <b>家庭组额度简报</b> · <code>${formatBriefingNowShort()}</code>\n成员 <b>${activeMembers.length}/6</b> 人 · 在线 <b>${onlineDevices}/${totalDevices}</b> 台`,
    fmtPoolSection('🔷', 'Gemini 共享池', b.gemini5h, b.geminiWeekly),
    fmtPoolSection('🟣', 'Claude 共享池', b.p35h, b.p3Weekly)
  ];
  if (memberBlocks.length > 0) {
    sections.push(`👥 <b>成员占池明细</b>\n${memberBlocks.join('\n')}`);
  }
  sections.push(footerLine);
  return sections.join('\n\n');
}

function formatTelegramBriefingText(state) {
  const b = state.buckets;
  const activeMembers = (state.roster || []).filter((r) => r.active);
  const onlineDevices = activeMembers.reduce((acc, r) => acc + Number(r.onlineDeviceCount || 0), 0);
  const totalDevices = activeMembers.reduce((acc, r) => acc + Number(r.activeDeviceCount || 0), 0);

  const fmtPoolPlain = (icon, sectionTitle, win5h, winWk) => {
    const idle5h = isWindowIdleFullForTg(win5h);
    const idleWk = isWindowIdleFullForTg(winWk);
    if (idle5h && idleWk) {
      return `${icon} ${sectionTitle}\n5h 100% · 7d 100%（满血空闲）`;
    }
    const out = [`${icon} ${sectionTitle}`];
    for (const [shortTag, win] of [
      ['5h', win5h],
      ['7d', winWk]
    ]) {
      const aud = (win && win.poolAudit) || {};
      const hasRem = aud.officialRemainingPct !== null && aud.officialRemainingPct !== undefined;
      const remNum = hasRem ? Number(aud.officialRemainingPct) : null;
      const isIdle = isWindowIdleFullForTg(win);
      if (isIdle) {
        out.push(`${shortTag} ${buildAsciiBatteryBar(100, 8)} 100%`);
        out.push(`   🟢 满血空闲`);
      } else if (remNum !== null) {
        out.push(`${shortTag} ${buildAsciiBatteryBar(remNum, 8)} ${remNum.toFixed(1)}%`);
        const remShort =
          Number(win && win.remainingMs) > 0
            ? formatCompactDurationTg(win.remainingMs, false)
            : '';
        if (remShort) out.push(`   ⏳ ${remShort}后重置`);
        const burnLine = formatCompactBurnLineTg(aud.burnRate);
        if (burnLine) out.push(`   ${burnLine}`);
      } else {
        out.push(`${shortTag} 已耗 ${(win && win.totals && win.totals.usdText) || '$0.00'}`);
      }
    }
    return out.join('\n');
  };

  const g5Map = {};
  for (const m of (b.gemini5h && b.gemini5h.members) || []) {
    g5Map[String(m.memberId || '').toLowerCase()] = m;
  }
  const p5Map = {};
  for (const m of (b.p35h && b.p35h.members) || []) {
    p5Map[String(m.memberId || '').toLowerCase()] = m;
  }
  const pwMap = {};
  for (const m of (b.p3Weekly && b.p3Weekly.members) || []) {
    pwMap[String(m.memberId || '').toLowerCase()] = m;
  }
  const gwMembers = ((b.geminiWeekly && b.geminiWeekly.members) || []).filter((m) => m.rosterActive !== false);
  const memberBlocks = gwMembers.slice(0, 6).map((m, idx) => {
    const key = String(m.memberId || '').toLowerCase();
    const rItem = (state.roster || []).find((r) => String(r.email || '').toLowerCase() === key);
    const nick = shortenTgNick(
      (rItem && rItem.displayName) || String(m.memberName || '').split(' ')[0].split('@')[0]
    );
    const m5 = g5Map[key];
    const p5 = p5Map[key];
    const pW = pwMap[key];
    let tag = '';
    if (m.isManuallyLocked) tag = ' 🔒';
    else if (m.isOverPoolCap || (m5 && m5.isOverPoolCap) || (p5 && p5.isOverPoolCap) || (pW && pW.isOverPoolCap)) tag = ' ⛔';
    else if (m.customQuotaPct === 0) tag = ' 🚫0%';
    const rows = [
      `#${idx + 1} ${nick}${tag}`,
      `   🔷 5h ${m5 ? m5.poolShareText : '0.0%'} · 7d ${m.poolShareText || '0.0%'}`
    ];
    if ((pW && Number(pW.usd || 0) > 0) || (p5 && Number(p5.usd || 0) > 0)) {
      rows.push(`   🟣 5h ${p5 ? p5.poolShareText : '0.0%'} · 7d ${pW ? pW.poolShareText : '0.0%'}`);
    }
    return rows.join('\n');
  });

  const hasGhost = b.gemini5h.poolAudit.hasGhostAlert || b.geminiWeekly.poolAudit.hasGhostAlert;
  const footerLine = hasGhost
    ? `🚨 对账告警 · 检测到未上报消耗缺口`
    : `✅ 对账正常 · v${state.clientVersion}`;

  const sections = [
    `🏠 家庭组额度简报 · ${formatBriefingNowShort()}\n成员 ${activeMembers.length}/6 人 · 在线 ${onlineDevices}/${totalDevices} 台`,
    fmtPoolPlain('🔷', 'Gemini 共享池', b.gemini5h, b.geminiWeekly),
    fmtPoolPlain('🟣', 'Claude 共享池', b.p35h, b.p3Weekly)
  ];
  if (memberBlocks.length > 0) {
    sections.push(`👥 成员占池明细\n${memberBlocks.join('\n')}`);
  }
  sections.push(footerLine);
  return sections.join('\n\n');
}

async function pushWebhookMessageDirect(cfg, title, bodyText, overrideOpts = {}) {
  const pol = (cfg && cfg.policy) || {};
  const rawUrl = overrideOpts.webhookUrl !== undefined ? overrideOpts.webhookUrl : pol.webhookUrl;
  const url = normalizeWebhookUrlSmart(rawUrl);
  const tgChatId = String(
    overrideOpts.webhookTelegramChatId !== undefined
      ? overrideOpts.webhookTelegramChatId
      : pol.webhookTelegramChatId || ''
  ).trim();

  if (!url || url === '***') {
    throw new Error('请先在「🛡️ 规则与推送」中填写 Telegram Bot Token/URL（或飞书/钉钉/Discord Webhook）并保存');
  }

  const fullText = title ? `${title}\n\n${bodyText}` : bodyText;
  let payload = {};
  const isTelegram = url.includes('api.telegram.org/');

  if (isTelegram) {
    if (!tgChatId) {
      throw new Error('使用 Telegram 机器人推送时，请填写群组或个人的 chat_id（例如 -100123456789）');
    }
    const tgHtmlText =
      overrideOpts && overrideOpts.telegramHtml
        ? String(overrideOpts.telegramHtml)
        : title
        ? `<b>${escapeTgHtml(title)}</b>\n\n${escapeTgHtml(bodyText)}`
        : escapeTgHtml(fullText);
    payload = {
      chat_id: tgChatId,
      text: tgHtmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    };
  } else if (url.includes('open.feishu.cn') || url.includes('larksuite.com')) {
    payload = { msg_type: 'text', content: { text: fullText } };
  } else if (url.includes('oapi.dingtalk.com') || url.includes('qyapi.weixin.qq.com')) {
    payload = { msgtype: 'text', text: { content: fullText } };
  } else if (url.includes('discord.com/api/webhooks')) {
    payload = { content: fullText };
  } else {
    payload = { title: title || '家庭组额度简报', message: bodyText, text: fullText, timestamp: new Date().toISOString() };
  }

  let { status, text } = await postJsonResilient(url, payload, 15000, {
    contentType: 'application/json; charset=utf-8'
  });
  let migratedChatId = '';
  if (isTelegram) {
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (_) {}

    // v4.7.0 自动容错：普通小群升级为超级群 (migrate_to_chat_id) 时，全自动改发新 ID 并写回本地与云端配置，永不断联！
    if (
      parsed &&
      parsed.ok !== true &&
      parsed.parameters &&
      parsed.parameters.migrate_to_chat_id
    ) {
      const nextChatId = String(parsed.parameters.migrate_to_chat_id).trim();
      if (nextChatId && nextChatId !== tgChatId) {
        payload.chat_id = nextChatId;
        const retryRes = await postJsonResilient(url, payload, 15000, {
          contentType: 'application/json; charset=utf-8'
        });
        status = retryRes.status;
        text = retryRes.text;
        try {
          parsed = JSON.parse(text);
        } catch (_) {
          parsed = null;
        }
        if (parsed && parsed.ok === true) {
          migratedChatId = nextChatId;
          try {
            const targetDataDir = (overrideOpts && overrideOpts.dataDir) || (cfg && cfg.dataDir);
            if (targetDataDir) {
              saveLocalConfig(targetDataDir, { policy: { webhookTelegramChatId: nextChatId } });
            }
            if (cfg && cfg.policy) cfg.policy.webhookTelegramChatId = nextChatId;
            if (cfg && cfg.endpointUrl && cfg.adminKey) {
              postJsonResilient(
                cfg.endpointUrl,
                {
                  action: 'update_policy',
                  familyKey: cfg.familyKey,
                  adminKey: cfg.adminKey,
                  policy: { webhookTelegramChatId: nextChatId }
                },
                12000
              ).catch(() => {});
            }
          } catch (_) {}
        }
      }
    }

    if (!parsed || parsed.ok !== true) {
      const desc = (parsed && parsed.description) || text.slice(0, 120) || `HTTP ${status}`;
      throw new Error(`Telegram 机器人返回错误: ${desc}`);
    }
  } else if (status >= 400) {
    throw new Error(`Webhook 推送失败 (HTTP ${status}): ${String(text || '').slice(0, 120)}`);
  }
  return { ok: true, isTelegram, migratedChatId };
}

async function checkAndFireScheduledBriefing(cfg, store, nowMs = Date.now()) {
  if (!cfg || !cfg.adminKey || cfg.isFromFamilyBundle || !cfg.policy || !store) {
    return { fired: false };
  }
  const pol = cfg.policy;
  if (!pol.autoBriefingEnabled) return { fired: false };
  const url = normalizeWebhookUrlSmart(pol.webhookUrl);
  if (!url || url === '***') return { fired: false };
  if (url.includes('api.telegram.org/') && !String(pol.webhookTelegramChatId || '').trim()) {
    return { fired: false };
  }

  const intervalMins = Math.max(15, Math.min(10080, Math.floor(Number(pol.autoBriefingIntervalMinutes || 180))));
  const intervalMs = intervalMins * 60 * 1000;
  const lastSentMs = Number(store.lastAutoBriefingMs || 0);
  if (lastSentMs > 0 && nowMs - lastSentMs < intervalMs) {
    return { fired: false };
  }

  // 网络瞬断防刷保护：失败后至少间隔 5 分钟再重试
  if (
    store.lastAutoBriefingAttemptMs &&
    nowMs - Number(store.lastAutoBriefingAttemptMs) < 5 * 60 * 1000
  ) {
    return { fired: false };
  }
  store.lastAutoBriefingAttemptMs = nowMs;

  const state = buildFullDashboardState(cfg, store, { omitAppsScript: true, nowMs });
  const text = formatTelegramBriefingText(state);
  const telegramHtml = formatTelegramBriefingHtml(state);
  await pushWebhookMessageDirect(cfg, '', text, {
    telegramHtml,
    dataDir: cfg.dataDir
  });
  store.lastAutoBriefingMs = nowMs;
  store.lastAutoBriefingAttemptMs = 0;
  return { fired: true, sentAtMs: nowMs, intervalMinutes: intervalMins };
}

async function checkAndFireQuotaResetRecovery(cfg, store, nowMs = Date.now()) {
  if (!cfg || !cfg.adminKey || cfg.isFromFamilyBundle || !cfg.policy || !store) {
    return { fired: false, resetPools: [] };
  }
  const pol = cfg.policy;
  if (pol.notifyOnQuotaReset === false) return { fired: false, resetPools: [] };
  const url = normalizeWebhookUrlSmart(pol.webhookUrl);
  if (!url || url === '***') return { fired: false, resetPools: [] };
  if (url.includes('api.telegram.org/') && !String(pol.webhookTelegramChatId || '').trim()) {
    return { fired: false, resetPools: [] };
  }

  const state = buildFullDashboardState(cfg, store, { omitAppsScript: true, nowMs });
  store.quotaResetTracker = store.quotaResetTracker || {};
  const watchList = [
    { id: 'gemini-5h', name: 'Gemini 5小时共享池', win: state.buckets.gemini5h },
    { id: 'gemini-weekly', name: 'Gemini 每周共享池', win: state.buckets.geminiWeekly },
    { id: '3p-5h', name: 'Claude 5小时共享池', win: state.buckets.p35h },
    { id: '3p-weekly', name: 'Claude 每周共享池', win: state.buckets.p3Weekly }
  ];

  const resetNames = [];
  for (const item of watchList) {
    const aud = item.win && item.win.poolAudit;
    if (!aud || aud.officialRemainingPct === null || aud.officialUsedPct === null) continue;

    const isIdleFull = Boolean(item.win.isIdleFull);
    const curActiveEndMs = isIdleFull ? 0 : Number(item.win.endMs || 0);
    const prev = store.quotaResetTracker[item.id];

    if (!prev) {
      store.quotaResetTracker[item.id] = {
        activeEndMs: curActiveEndMs,
        resetMs: curActiveEndMs,
        peakUsedPct: isIdleFull ? 0 : Number(aud.officialUsedPct || 0),
        notifiedEndMs: 0,
        notifiedResetMs: 0
      };
      continue;
    }

    const prevEndMs = Number(prev.activeEndMs !== undefined ? prev.activeEndMs : prev.resetMs || 0);
    const prevNotifiedMs = Number(prev.notifiedEndMs !== undefined ? prev.notifiedEndMs : prev.notifiedResetMs || 0);
    const prevPeak = Number(prev.peakUsedPct || 0);

    if (isIdleFull) {
      // 场景 A：上一轮确实产生过消耗 (prevPeak > 0) 的活跃周期刚刚到期恢复 100% 满血 -> 立即推送满血重置更新（原本就是 0% 未动过的空闲池绝不虚报）！
      if (prevEndMs > 0 && prevPeak > 0 && Math.abs(prevNotifiedMs - prevEndMs) > 15 * 60 * 1000) {
        resetNames.push(item.name);
        store.quotaResetTracker[item.id] = {
          activeEndMs: 0,
          resetMs: 0,
          peakUsedPct: 0,
          notifiedEndMs: prevEndMs,
          notifiedResetMs: prevEndMs
        };
      } else {
        prev.activeEndMs = 0;
        prev.resetMs = 0;
        prev.peakUsedPct = 0;
      }
    } else if (curActiveEndMs > 0) {
      if (prevEndMs === 0) {
        // 从满血空闲激活进入新一轮周期（此前进入满血态时已通知过，不重复推送）
        store.quotaResetTracker[item.id] = {
          activeEndMs: curActiveEndMs,
          resetMs: curActiveEndMs,
          peakUsedPct: Number(aud.officialUsedPct || 0),
          notifiedEndMs: prevNotifiedMs,
          notifiedResetMs: prevNotifiedMs
        };
      } else if (Math.abs(curActiveEndMs - prevEndMs) <= 15 * 60 * 1000) {
        // 仍处于同一活跃周期内
        prev.activeEndMs = curActiveEndMs;
        prev.resetMs = curActiveEndMs;
        prev.peakUsedPct = Math.max(prevPeak, Number(aud.officialUsedPct || 0));
      } else if (curActiveEndMs > prevEndMs + 15 * 60 * 1000) {
        // 场景 B：曾有消耗 (prevPeak > 0) 的活跃周期直接翻新进入下一轮新周期 -> 每次真重置必推更新！
        const alreadyNotified = Math.abs(prevNotifiedMs - prevEndMs) <= 15 * 60 * 1000;
        if (prevPeak > 0 && !alreadyNotified) {
          resetNames.push(item.name);
        }
        store.quotaResetTracker[item.id] = {
          activeEndMs: curActiveEndMs,
          resetMs: curActiveEndMs,
          peakUsedPct: Number(aud.officialUsedPct || 0),
          notifiedEndMs: prevEndMs,
          notifiedResetMs: prevEndMs
        };
      }
    }
  }

  if (resetNames.length > 0) {
    const joined = resetNames.join('、');
    const plainBody = formatTelegramBriefingText(state);
    const htmlCard = `🎉 <b>配额满血重置</b>\n<b>${escapeTgHtml(joined)}</b> 已恢复 100%\n\n${formatTelegramBriefingHtml(state)}`;
    try {
      await pushWebhookMessageDirect(
        cfg,
        `🎉 [配额满血重置] ${joined} 已到期重置恢复`,
        plainBody,
        {
          telegramHtml: htmlCard,
          dataDir: cfg.dataDir
        }
      );
      return { fired: true, resetPools: resetNames };
    } catch (_) {}
  }
  return { fired: false, resetPools: [] };
}

/**
 * 7 天每日趋势堆叠柱状图 & 24 小时活跃时段分布统计 (< 2ms 极速内存聚合)
 */
function computeAnalytics(membersMap, rosterMap, nowMs = Date.now()) {
  const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const toLocalDateKey = (ms) => {
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  const dailyList = [];
  const dailyMap = {};
  const todayNoon = new Date(nowMs);
  todayNoon.setHours(12, 0, 0, 0);

  for (let offset = -6; offset <= 0; offset++) {
    const dt = new Date(todayNoon.getTime() + offset * 24 * 3600 * 1000);
    const dateKey = toLocalDateKey(dt.getTime());
    const item = {
      dateKey,
      label: dateKey.slice(5),
      weekdayZh: WEEKDAYS_ZH[dt.getDay()],
      totalUsd: 0,
      totalTokens: 0,
      geminiUsd: 0,
      p3Usd: 0,
      invocations: 0,
      byMember: {}
    };
    dailyList.push(item);
    dailyMap[dateKey] = item;
  }

  const start7dDate = new Date(todayNoon.getTime() - 6 * 24 * 3600 * 1000);
  start7dDate.setHours(0, 0, 0, 0);
  const start7dMs = start7dDate.getTime();
  const start7dSec = Math.floor(start7dMs / 1000);

  const hourly24 = Array.from({ length: 24 }, (_, h) => ({
    hour: h,
    label: String(h).padStart(2, '0'),
    totalUsd: 0,
    totalTokens: 0,
    invocations: 0,
    byMember: {}
  }));

  const memberTotals = {};
  const allKeys = new Set(Object.keys(membersMap || {}));
  for (const rEm of Object.keys(rosterMap || {})) {
    if (rosterMap[rEm] && rosterMap[rEm].active !== false) allKeys.add(rEm.toLowerCase());
  }

  for (const mKey of allKeys) {
    const mObj = membersMap[mKey];
    const rInfo = rosterMap[mKey];
    const shortName =
      (rInfo && rInfo.displayName) ||
      (mObj && mObj.displayName) ||
      String((mObj && mObj.memberEmail) || mKey).split('@')[0];
    memberTotals[mKey] = {
      memberId: mKey,
      shortName,
      email: (mObj && mObj.memberEmail) || (isValidEmail(mKey) ? mKey : ''),
      total7dUsd: 0,
      total7dTokens: 0
    };
    if (!mObj || !Array.isArray(mObj.events)) continue;

    for (const ev of mObj.events) {
      if (!Array.isArray(ev)) continue;
      const tsSec = Number(ev[1] || 0);
      if (tsSec < start7dSec) continue;

      const priced = computeEventMicroUsd(ev);
      const usd = priced.microUsd / 1_000_000;
      const effTok = Number(ev[3] || 0) + Number(ev[5] || 0);
      const inv = Math.max(1, Math.floor(Number(ev[7]) || 1));
      const evMs = tsSec * 1000;
      const dayIdx = Math.floor((evMs - start7dMs) / 86400000);
      const dayBucket = dayIdx >= 0 && dayIdx < 7 ? dailyList[dayIdx] : null;

      if (dayBucket) {
        dayBucket.totalUsd += usd;
        dayBucket.totalTokens += effTok;
        dayBucket.invocations += inv;
        if (priced.pool === '3p') dayBucket.p3Usd += usd;
        else dayBucket.geminiUsd += usd;
        if (!dayBucket.byMember[mKey]) dayBucket.byMember[mKey] = { usd: 0, tokens: 0 };
        dayBucket.byMember[mKey].usd += usd;
        dayBucket.byMember[mKey].tokens += effTok;
      }

      const localDayMs = (((evMs - start7dMs) % 86400000) + 86400000) % 86400000;
      const hr = Math.floor(localDayMs / 3600000);
      const hBucket = hourly24[hr];
      if (hBucket) {
        hBucket.totalUsd += usd;
        hBucket.totalTokens += effTok;
        hBucket.invocations += inv;
        if (!hBucket.byMember[mKey]) hBucket.byMember[mKey] = { usd: 0, tokens: 0 };
        hBucket.byMember[mKey].usd += usd;
        hBucket.byMember[mKey].tokens += effTok;
      }

      memberTotals[mKey].total7dUsd += usd;
      memberTotals[mKey].total7dTokens += effTok;
    }
  }

  for (const d of dailyList) {
    d.totalUsd = Math.round(d.totalUsd * 1000) / 1000;
    d.geminiUsd = Math.round(d.geminiUsd * 1000) / 1000;
    d.p3Usd = Math.round(d.p3Usd * 1000) / 1000;
    for (const mk of Object.keys(d.byMember)) {
      d.byMember[mk].usd = Math.round(d.byMember[mk].usd * 1000) / 1000;
    }
  }
  for (const h of hourly24) {
    h.totalUsd = Math.round(h.totalUsd * 1000) / 1000;
    for (const mk of Object.keys(h.byMember)) {
      h.byMember[mk].usd = Math.round(h.byMember[mk].usd * 1000) / 1000;
    }
  }

  // 固定每人专属主题色顺序：管理员固定第 1 席，其余成员按花名册入组时间 (createdAt) + 邮箱字典序永久固定，绝不随 5h / 周 / 7天用量排名跳色！
  const memberPalette = Object.values(memberTotals)
    .map((m) => {
      const r = rosterMap && rosterMap[m.memberId];
      const isAdminRole = Boolean(r && r.role === 'admin');
      const joinMs = (r && r.createdAt && Date.parse(r.createdAt)) || Number.MAX_SAFE_INTEGER;
      return {
        ...m,
        isAdminRole,
        joinMs,
        total7dUsd: Math.round(m.total7dUsd * 100) / 100
      };
    })
    .sort((a, b) => {
      if (a.isAdminRole !== b.isAdminRole) return a.isAdminRole ? -1 : 1;
      if (a.joinMs !== b.joinMs) return a.joinMs - b.joinMs;
      return String(a.memberId).localeCompare(String(b.memberId));
    });

  return {
    daily7d: dailyList,
    hourly24,
    memberPalette
  };
}

function computePoolBucketReport({
  bucketId,
  poolName,
  label,
  durationMs,
  anchorMs,
  anchorSource,
  periodOffset = 0,
  nowMs = Date.now(),
  pool100Usd,
  capPct,
  displayMetric = 'usd',
  membersMap,
  rosterMap = {},
  currentMemberId,
  policy,
  officialQuota,
  quotaHistory = [],
  calibrationSampleCount = 0,
  calibrationSamplesList = []
}) {
  const offset = Number(periodOffset || 0);
  const hasAnchor = anchorMs !== null && anchorMs !== undefined && !Number.isNaN(Number(anchorMs));
  const officialObsMs =
    (officialQuota && officialQuota.capturedAt && Date.parse(officialQuota.capturedAt)) || nowMs;
  const officialBucketRef =
    officialQuota && Array.isArray(officialQuota.buckets)
      ? officialQuota.buckets.find((b) => b.id === bucketId) || null
      : null;

  let startMs;
  let endMs;
  let mode;
  let isIdleFull = false;
  let isOfficialBucketExpired = false;

  if (officialBucketRef) {
    const rawResetMs = officialBucketRef.resetMs ? Number(officialBucketRef.resetMs) : 0;
    const isIdleAtObs = Number(officialBucketRef.usedPct || 0) <= 0.0001;
    if (!isIdleAtObs && rawResetMs > nowMs) {
      // 官方周期仍在生效倒计时中 (nowMs < resetMs)
      const cycleIdx = Math.floor((nowMs - rawResetMs) / durationMs) + offset;
      startMs = rawResetMs + cycleIdx * durationMs;
      endMs = startMs + durationMs;
      mode = 'agy_cli';
    } else {
      // 官方快照在采集时已满血空闲 (usedPct === 0，如 3p-weekly 已独立重置)，或上一轮 resetMs 已到期：
      // 遵循 Google Antigravity 真实计时机制——重置后处于满血待激活态，直到重置后第一笔该池调用才触发新周期 [firstEvMs, firstEvMs + durationMs]！
      isOfficialBucketExpired = true;
      const resetFloorMs = !isIdleAtObs && rawResetMs > 0 && nowMs >= rawResetMs ? rawResetMs : officialObsMs;
      const postFloorMs = [];
      for (const mObj of Object.values(membersMap || {})) {
        const evs = mObj && Array.isArray(mObj.events) ? mObj.events : [];
        for (let i = 0; i < evs.length; i++) {
          const ev = evs[i];
          if (!Array.isArray(ev)) continue;
          const evMs = Number(ev[1] || 0) * 1000;
          if (evMs < resetFloorMs || evMs > nowMs) continue;
          if (classifyModelPool(ev[2]) !== poolName) continue;
          postFloorMs.push(evMs);
        }
      }
      postFloorMs.sort((a, b) => a - b);

      let curStartMs = null;
      for (let i = 0; i < postFloorMs.length; i++) {
        const tMs = postFloorMs[i];
        if (curStartMs === null || tMs >= curStartMs + durationMs) {
          curStartMs = tMs;
        }
      }

      if (curStartMs !== null && curStartMs + durationMs > nowMs) {
        startMs = curStartMs + offset * durationMs;
        endMs = startMs + durationMs;
        mode = 'agy_cli';
      } else {
        const lastCompletedEndMs = curStartMs !== null ? curStartMs + durationMs : resetFloorMs;
        if (offset === 0) {
          isIdleFull = true;
          startMs = lastCompletedEndMs;
          endMs = nowMs + 1000;
          mode = 'agy_cli';
        } else {
          endMs = lastCompletedEndMs + (offset + 1) * durationMs;
          startMs = endMs - durationMs;
          mode = 'agy_cli';
        }
      }
    }
  } else if (hasAnchor) {
    const anchor = Number(anchorMs);
    const cycleIdx = Math.floor((nowMs - anchor) / durationMs) + offset;
    startMs = anchor + cycleIdx * durationMs;
    endMs = startMs + durationMs;
    mode = anchorSource === 'agy_cli' ? 'agy_cli' : 'anchored';
  } else {
    endMs = nowMs + offset * durationMs;
    startMs = endMs - durationMs;
    mode = 'rolling';
  }

  const startSec = Math.floor(startMs / 1000);
  const endSec = Math.ceil(endMs / 1000);
  const exemptSet = new Set((policy.exemptEmails || []).map((e) => String(e).toLowerCase()));
  const manualLockedSet = new Set((policy.manualLockedEmails || []).map((e) => String(e).toLowerCase()));

  const memberRows = [];
  const allPoolEvents = [];
  let groupMicroUsd = 0;
  let groupEffectiveTokens = 0;
  let groupInputTokens = 0;
  let groupOutputTokens = 0;
  let groupCacheReadTokens = 0;
  let groupCacheWriteTokens = 0;
  let groupInvocations = 0;
  let earliestActiveEventMs = null;

  const allKeys = new Set(Object.keys(membersMap));
  for (const rEm of Object.keys(rosterMap)) {
    if (rosterMap[rEm] && rosterMap[rEm].active !== false) {
      allKeys.add(rEm.toLowerCase());
    }
  }

  for (const memberKey of allKeys) {
    const mObj = membersMap[memberKey] || {
      memberId: memberKey,
      memberName: memberKey,
      memberEmail: memberKey,
      emailConfirmed: true,
      devices: {},
      events: []
    };
    const rInfo = rosterMap[memberKey] || null;
    const events = Array.isArray(mObj.events) ? mObj.events : [];

    let microUsd = 0;
    let effectiveTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let invocations = 0;
    let lastEventSec = 0;
    const convSet = new Set();
    const byModel = {};

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!Array.isArray(ev)) continue;
      const evIdStr = String(ev[0] || '');
      const isB15 = evIdStr.startsWith('b15_');
      const rawTsSec = Number(ev[1] || 0);
      // 兼容早期已将 b15_ 时间戳向下取整到 15 分钟整点的历史桶：若该 15 分钟桶跨越当前活跃周期的激活起点 startSec（激活前池子处于空闲/重置），归入当前周期
      const tsSec =
        isB15 && rawTsSec < startSec && rawTsSec % 900 === 0 && rawTsSec + 900 > startSec && offset === 0
          ? startSec
          : rawTsSec;
      if (tsSec < startSec || tsSec >= endSec) continue;

      const priced = computeEventMicroUsd(ev);
      if (priced.pool !== poolName) continue;

      const evMs = tsSec * 1000;
      if (earliestActiveEventMs === null || evMs < earliestActiveEventMs) earliestActiveEventMs = evMs;
      if (tsSec > lastEventSec) lastEventSec = tsSec;

      const model = String(ev[2] || 'unknown');
      const inTok = Number(ev[3] || 0);
      const cacheRead = Number(ev[4] || 0);
      const outTok = Number(ev[5] || 0);
      const cacheWrite = Number(ev[6] || 0);
      const invCount = Math.max(1, Math.floor(Number(ev[7]) || 1));
      const effTok = inTok + outTok;

      allPoolEvents.push([rawTsSec, priced.microUsd, memberKey, isB15]);
      microUsd += priced.microUsd;
      effectiveTokens += effTok;
      inputTokens += inTok;
      outputTokens += outTok;
      cacheReadTokens += cacheRead;
      cacheWriteTokens += cacheWrite;
      invocations += invCount;

      if (!isB15) {
        const convId = evIdStr.split(':')[0];
        if (convId) convSet.add(convId);
      }

      if (!byModel[model]) {
        byModel[model] = { invocations: 0, microUsd: 0, effectiveTokens: 0 };
      }
      byModel[model].invocations += invCount;
      byModel[model].microUsd += priced.microUsd;
      byModel[model].effectiveTokens += effTok;
    }

    groupMicroUsd += microUsd;
    groupEffectiveTokens += effectiveTokens;
    groupInputTokens += inputTokens;
    groupOutputTokens += outputTokens;
    groupCacheReadTokens += cacheReadTokens;
    groupCacheWriteTokens += cacheWriteTokens;
    groupInvocations += invocations;

    const normEmail = String(mObj.memberEmail || memberKey).toLowerCase();
    const isExempt = exemptSet.has(normEmail);
    const isManuallyLocked = manualLockedSet.has(normEmail);

    const hasCustomCap =
      rInfo &&
      rInfo.customQuotaPct !== null &&
      rInfo.customQuotaPct !== undefined &&
      rInfo.customQuotaPct !== '' &&
      !Number.isNaN(Number(rInfo.customQuotaPct));
    const effectiveCapPct = hasCustomCap
      ? Math.max(0, Math.min(100, Number(rInfo.customQuotaPct)))
      : capPct;

    const usdVal = microUsd / 1_000_000;
    const poolSharePctRaw = pool100Usd > 0 ? (usdVal / pool100Usd) * 100 : 0;
    const poolSharePct = Math.round(poolSharePctRaw * 100) / 100;

    const isZeroCap = hasCustomCap && effectiveCapPct <= 0;
    const isOverCapRaw = Boolean(
      !isExempt && (isZeroCap || (effectiveCapPct < 100 && poolSharePct >= effectiveCapPct))
    );
    const isAutoLockBlocking = policy.guardMode === 'auto_lock' && isOverCapRaw;
    const isManualLockBlocking =
      (policy.guardMode === 'manual_lock' || policy.guardMode === 'auto_lock') &&
      !isExempt &&
      isManuallyLocked;

    const deviceList =
      mObj.devices && typeof mObj.devices === 'object'
        ? Object.values(mObj.devices).filter((d) => !d.revoked)
        : [];
    const onlineDeviceObjs = deviceList.filter(
      (d) => d.lastSeenAt && nowMs - Date.parse(d.lastSeenAt) <= ONLINE_THRESHOLD_MS
    );
    const onlineDevices = onlineDeviceObjs.length;
    const mismatchDeviceCount = onlineDeviceObjs.filter(
      (d) => d.accountStatus === 'mismatch' || d.accountStatus === 'api_key'
    ).length;

    const displayLabel =
      rInfo && rInfo.displayName && rInfo.displayName !== normEmail
        ? `${rInfo.displayName} (${normEmail})`
        : mObj.memberEmail || mObj.memberName || memberKey;

    memberRows.push({
      memberId: memberKey,
      memberName: displayLabel,
      memberEmail: mObj.memberEmail || (isValidEmail(memberKey) ? memberKey : ''),
      inRoster: Boolean(rInfo),
      rosterActive: rInfo ? rInfo.active !== false : true,
      customQuotaPct: hasCustomCap ? effectiveCapPct : null,
      emailConfirmed: Boolean(mObj.emailConfirmed || rInfo),
      deviceCount: deviceList.length,
      onlineDeviceCount: onlineDevices,
      mismatchDeviceCount,
      devices: deviceList,
      isCurrentUser: memberKey === String(currentMemberId).toLowerCase(),
      isExempt,
      isManuallyLocked,
      usd: Math.round(usdVal * 10000) / 10000,
      usdText: formatUsd(usdVal),
      effectiveTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      invocations,
      conversations: convSet.size,
      poolSharePct,
      poolShareText: `${poolSharePctRaw.toFixed(1)}%`,
      poolCapPct: effectiveCapPct,
      isOverCapRaw,
      isOverPoolCap: Boolean(isAutoLockBlocking || isManualLockBlocking),
      lastActiveAt: lastEventSec > 0 ? new Date(lastEventSec * 1000).toISOString() : mObj.updatedAt || null,
      byModel
    });
  }

  for (const row of memberRows) {
    const usdPct = groupMicroUsd > 0 ? ((row.usd * 1_000_000) / groupMicroUsd) * 100 : 0;
    const tokPct = groupEffectiveTokens > 0 ? (row.effectiveTokens / groupEffectiveTokens) * 100 : 0;
    row.usdPercentage = Math.round(usdPct * 100) / 100;
    row.usdPercentageText = `${usdPct.toFixed(1)}%`;
    row.tokenPercentage = Math.round(tokPct * 100) / 100;
    row.tokenPercentageText = `${tokPct.toFixed(1)}%`;

    if (displayMetric === 'tokens') {
      row.percentage = row.tokenPercentage;
      row.percentageText = row.tokenPercentageText;
    } else {
      row.percentage = row.usdPercentage;
      row.percentageText = row.usdPercentageText;
    }
  }

  // 按花名册永久固定席位排序（管理员固定第 1 席，其余按入组时间 createdAt + 邮箱字典序固定），保证 5h 池与周池左右行一对一对齐！
  memberRows.sort((a, b) => {
    const rA = rosterMap && rosterMap[a.memberId];
    const rB = rosterMap && rosterMap[b.memberId];
    const inA = Boolean(rA && rA.active !== false);
    const inB = Boolean(rB && rB.active !== false);
    if (inA !== inB) return inA ? -1 : 1;
    const admA = Boolean(rA && rA.role === 'admin');
    const admB = Boolean(rB && rB.role === 'admin');
    if (admA !== admB) return admA ? -1 : 1;
    const msA = (rA && rA.createdAt && Date.parse(rA.createdAt)) || Number.MAX_SAFE_INTEGER;
    const msB = (rB && rB.createdAt && Date.parse(rB.createdAt)) || Number.MAX_SAFE_INTEGER;
    if (msA !== msB) return msA - msB;
    return String(a.memberId).localeCompare(String(b.memberId));
  });

  const FACTORY_DEFAULTS = {
    'gemini-5h': 200,
    'gemini-weekly': 800,
    '3p-5h': 50,
    '3p-weekly': 100
  };
  const factoryDefUsd = FACTORY_DEFAULTS[bucketId] || 100;
  const isBaselineLocked = Boolean(policy.lockedBaselines && policy.lockedBaselines[bucketId]);
  const isBaselineCalibrated = Boolean(
    isBaselineLocked ||
      calibrationSampleCount >= 6 ||
      (policy.calibratedBuckets && policy.calibratedBuckets[bucketId]) ||
      Math.abs(Number(pool100Usd) - factoryDefUsd) >= 0.01
  );

  const groupUsd = groupMicroUsd / 1_000_000;
  const monitoredPoolPct = pool100Usd > 0 ? Math.round((groupUsd / pool100Usd) * 10000) / 100 : 0;

  const graceMs = Math.max(10 * 60 * 1000, policy.collectionIntervalMinutes * 2 * 60 * 1000);
  const matureCutoffMs = nowMs - graceMs;
  const officialBucket = offset === 0 ? officialBucketRef : null;

  // 若装有 agy CLI 的电脑离线超过 15 分钟且当前周期尚未到期，自动叠加快照时间点之后的新增消耗%
  const isStaleOfficialObs = Boolean(
    !isOfficialBucketExpired && officialBucket && nowMs - officialObsMs > 15 * 60 * 1000
  );
  let postObsMicro = 0;
  let postObsPct = 0;
  if (isStaleOfficialObs) {
    const obsSec = Math.floor(officialObsMs / 1000);
    for (let i = 0; i < allPoolEvents.length; i++) {
      if (allPoolEvents[i][0] > obsSec) postObsMicro += Number(allPoolEvents[i][1] || 0);
    }
    if (pool100Usd > 0) {
      postObsPct = ((postObsMicro / 1_000_000) / pool100Usd) * 100;
    }
  }

  const officialRemainingPct = officialBucket
    ? isOfficialBucketExpired
      ? isIdleFull
        ? 100
        : Math.max(0, Math.round((100 - monitoredPoolPct) * 1000) / 1000)
      : Math.max(0, Math.round((100 - Math.min(100, Number(officialBucket.usedPct || 0) + postObsPct)) * 1000) / 1000)
    : null;
  const officialUsedPct = officialBucket
    ? isOfficialBucketExpired
      ? isIdleFull
        ? 0
        : Math.min(100, monitoredPoolPct)
      : Math.min(100, Math.round((Number(officialBucket.usedPct || 0) + postObsPct) * 1000) / 1000)
    : null;

  // 反推整池 100% 基准时严格使用截至最近一次真实官方快照时刻 (officialObsMs) 的实际金额与真实官方 usedPct，杜绝离线推算 postObsPct 循环自证
  let impliedPool100Usd = null;
  const rawOfficialObsUsedPct =
    !isOfficialBucketExpired && officialBucket && officialBucket.usedPct !== null
      ? Number(officialBucket.usedPct)
      : null;
  const preObsGroupUsd = isStaleOfficialObs
    ? Math.max(0, (groupMicroUsd - postObsMicro) / 1_000_000)
    : groupUsd;
  if (rawOfficialObsUsedPct !== null && rawOfficialObsUsedPct >= 1.0 && preObsGroupUsd >= 0.5) {
    impliedPool100Usd = Math.round((preObsGroupUsd / (rawOfficialObsUsedPct / 100)) * 100) / 100;
  }

  // 设备同步覆盖度与清空后待补传状态核对 (吸收 xy-tuoren/agy-family coverage 思想并保留严格离线防逃逸边界)
  let totalCycleActiveDevices = 0;
  let syncedUpToObsDevices = 0;
  const pendingBackfillDevices = [];
  const laggingRecentDevices = [];

  for (const r of memberRows) {
    if (!r.rosterActive) continue;
    if (r.customQuotaPct !== null && Number(r.customQuotaPct) <= 0 && r.deviceCount === 0) continue;
    const rawM = membersMap[r.memberId] || {};
    const mResyncEpoch = Number(rawM.resyncEpoch || 0);
    for (const d of r.devices || []) {
      const seenMs = d.lastSeenAt ? Date.parse(d.lastSeenAt) : 0;
      const isExemptAcct = d.accountStatus === 'mismatch' || d.accountStatus === 'api_key';
      const activeInCycle = seenMs >= startMs;
      if (activeInCycle && !isExemptAcct) {
        totalCycleActiveDevices++;
        if (seenMs >= officialObsMs - 90 * 1000) {
          syncedUpToObsDevices++;
        } else if (nowMs - seenMs <= 25 * 60 * 1000) {
          laggingRecentDevices.push(d.hostname || d.deviceSlug || 'PC');
        }
      }
      if (mResyncEpoch >= startMs && activeInCycle) {
        const isPreV41 = !d.clientVersion || compareSemver(d.clientVersion, '4.1.0') < 0;
        if (isPreV41) {
          pendingBackfillDevices.push(`${d.hostname || 'PC'}(旧版待升v4.3补传)`);
        } else if (seenMs > 0 && seenMs < mResyncEpoch) {
          pendingBackfillDevices.push(`${d.hostname || 'PC'}(待上线补传)`);
        }
      }
    }
  }

  let officialEstimatedUsd = null;
  let ghostPoolPct = 0;
  let ghostEstimatedUsd = 0;
  let cumulativeGapExceeded = false;
  let hasPendingSyncGap = false;
  let hasGhostAlert = false;
  const pendingSyncReasons = [];

  if (!isOfficialBucketExpired && officialUsedPct !== null && !policy.collectionPaused) {
    officialEstimatedUsd = Math.round((officialUsedPct / 100) * pool100Usd * 100) / 100;
    ghostPoolPct = Math.max(0, Math.round((officialUsedPct - monitoredPoolPct) * 10) / 10);
    ghostEstimatedUsd = Math.max(0, Math.round((officialEstimatedUsd - groupUsd) * 100) / 100);

    if (isBaselineCalibrated) {
      const matureSnaps = (Array.isArray(quotaHistory) ? quotaHistory : []).filter(
        (s) => s && s.tsMs >= startMs && s.tsMs <= matureCutoffMs && s.buckets && s.buckets[bucketId]
      );
      const latestMature = matureSnaps.length > 0 ? matureSnaps[matureSnaps.length - 1] : null;
      if (latestMature && latestMature.buckets[bucketId].usedPct !== null) {
        const mUsedPct = latestMature.buckets[bucketId].usedPct;
        const mEstUsd = (mUsedPct / 100) * pool100Usd;
        const matureGapPct = mUsedPct - monitoredPoolPct;
        const matureGapUsd = mEstUsd - groupUsd;
        if (
          matureGapPct >= policy.ghostAlertThresholdPct &&
          matureGapUsd >= policy.ghostAlertMinUsd
        ) {
          cumulativeGapExceeded = true;
        }
      }
    }

    if (
      groupMicroUsd === 0 &&
      officialUsedPct >= Math.max(8, policy.ghostAlertThresholdPct)
    ) {
      cumulativeGapExceeded = true;
    }
  }

  // 零上报掉电时段检测 + 在线/未装成员重叠归因辅助
  const ghostIncidents = [];
  if (!policy.collectionPaused) {
    const winSnaps = (Array.isArray(quotaHistory) ? quotaHistory : []).filter(
      (s) => s && s.tsMs >= startMs && s.tsMs <= matureCutoffMs && s.buckets && s.buckets[bucketId]
    );
    const uninstalledMembers = memberRows
      .filter((r) => r.rosterActive && r.deviceCount === 0)
      .map((r) => r.memberEmail || r.memberId);
    const offlineMembers = memberRows
      .filter((r) => r.rosterActive && r.deviceCount > 0 && r.onlineDeviceCount === 0)
      .map((r) => r.memberEmail || r.memberId);
    const onlineMembers = memberRows
      .filter((r) => r.rosterActive && r.onlineDeviceCount > 0)
      .map((r) => r.memberEmail || r.memberId);
    const mismatchMembers = memberRows
      .filter((r) => r.rosterActive && r.mismatchDeviceCount > 0)
      .map((r) => r.memberEmail || r.memberId);

    for (let i = 1; i < winSnaps.length; i++) {
      const s1 = winSnaps[i - 1];
      const s2 = winSnaps[i];
      const b1 = s1.buckets[bucketId];
      const b2 = s2.buckets[bucketId];
      if (!b1 || !b2 || b1.usedPct === null || b2.usedPct === null) continue;
      if (b1.resetMs && b2.resetMs && Math.abs(b2.resetMs - b1.resetMs) > 5 * 60 * 1000) continue;
      const dropPct = Math.round((b2.usedPct - b1.usedPct) * 10) / 10;
      if (dropPct < 3.0) continue;

      const wStartSec = Math.floor((s1.tsMs - 120000) / 1000);
      const wEndSec = Math.ceil((s2.tsMs + 120000) / 1000);
      let sliceMicroUsd = 0;
      for (const [evSec, mUsd, _mKey, evIsB15] of allPoolEvents) {
        const bStart = evIsB15 ? Math.floor(evSec / 900) * 900 : evSec;
        const bEnd = evIsB15 ? bStart + 900 : evSec;
        if (bEnd >= wStartSec && bStart <= wEndSec) sliceMicroUsd += mUsd;
      }
      if (sliceMicroUsd < 50_000) {
        ghostIncidents.push({
          fromIso: new Date(s1.tsMs).toISOString(),
          toIso: new Date(s2.tsMs).toISOString(),
          officialDropPct: dropPct,
          pluginUsdText: formatUsd(sliceMicroUsd / 1_000_000),
          uninstalledMembers,
          offlineMembers,
          onlineIdleMembers: onlineMembers,
          mismatchMembers
        });
      }
    }
  }
  const uninstalledActiveCount = memberRows.filter(
    (r) =>
      r.inRoster &&
      r.rosterActive &&
      r.deviceCount === 0 &&
      !(r.customQuotaPct !== null && Number(r.customQuotaPct) <= 0)
  ).length;

  // 双档智能判定：
  // - 若存在 >= 3% 的短窗口零上报突降 (ghostIncidents > 0)，直接触发红色高危隐形告警；
  // - 若仅累计差额 >= 8%，但存在明确的“清空旧账后旧版 v3 设备尚未升级补传”或“25分钟内活跃设备尚未追平最新配额快照（且无0设备未装成员）”，
  //   则显示黄色「🔄 待设备同步/补传核对」，避免正常同步延迟误报；一旦所有在线设备同步对齐后缺口仍在 >= 8%，立即升级为红色告警！
  if (ghostIncidents.length > 0) {
    hasGhostAlert = true;
  } else if (cumulativeGapExceeded) {
    if (pendingBackfillDevices.length > 0) {
      hasPendingSyncGap = true;
      pendingSyncReasons.push(`待补传清空前历史: ${pendingBackfillDevices.join(', ')}`);
    } else if (laggingRecentDevices.length > 0 && uninstalledActiveCount === 0) {
      hasPendingSyncGap = true;
      pendingSyncReasons.push(`在途心跳追平中: ${laggingRecentDevices.join(', ')}`);
    } else {
      hasGhostAlert = true;
    }
  }
  // ======================== v4.4.2 整周期对齐优先 + 长窗口共识校准评估 ========================
  const cleanCluster = estimateCleanMacroBaseline(calibrationSamplesList);
  const policyCleanFloor = Number(
    (policy.cleanFloorBaselines && policy.cleanFloorBaselines[bucketId]) || 0
  );
  const cleanBenchmarkUsd = cleanCluster
    ? cleanCluster.medianUsd
    : policyCleanFloor > 0
    ? policyCleanFloor
    : null;

  const pollutionReasons = [];
  if (uninstalledActiveCount > 0) {
    pollutionReasons.push(`花名册尚有 ${uninstalledActiveCount} 位活跃成员 0 台设备未装插件`);
  }
  if (pendingBackfillDevices.length > 0) {
    pollutionReasons.push(`尚有设备未补传清空前历史 (${pendingBackfillDevices.join(', ')})`);
  }
  if (ghostIncidents.length > 0) {
    pollutionReasons.push(`本周期已捕获 ${ghostIncidents.length} 次零上报隐形掉电`);
  }
  // 双向污染防护：
  // 1) 当期累计反推比长窗口增量中枢低 22% 以上 -> 疑似混有未装插件设备漏报消耗；
  // 2) 当期累计反推比长窗口增量中枢高 25% 以上（且已有 >=3 个长窗口样本）-> 疑似周期初混有装插件前的非家庭旧日志垫高分子；
  // 两种情形均自动回退采用纯增量长窗口中位数 (cleanBenchmarkUsd)，避免满池基准被拉低或虚高！
  if (cleanBenchmarkUsd && impliedPool100Usd && impliedPool100Usd < cleanBenchmarkUsd * 0.78) {
    pollutionReasons.push(
      `当期累计反推 ($${impliedPool100Usd}) 显著低于长窗口中枢基准 ($${cleanBenchmarkUsd})，疑似混有未装设备消耗`
    );
  } else if (
    cleanBenchmarkUsd &&
    calibrationSampleCount >= 3 &&
    impliedPool100Usd &&
    impliedPool100Usd > cleanBenchmarkUsd * 1.25
  ) {
    pollutionReasons.push(
      `当期累计反推 ($${impliedPool100Usd}) 显著高于长窗口增量中枢 ($${cleanBenchmarkUsd})，疑似周期初混有装插件前的历史旧日志`
    );
  }
  const isCumulativePolluted = pollutionReasons.length > 0;
  const minTrustUsedPct = durationMs > FIVE_HOUR_MS ? 8 : 10;
  const isDevicesFullyAligned =
    uninstalledActiveCount === 0 &&
    pendingBackfillDevices.length === 0 &&
    laggingRecentDevices.length === 0 &&
    ghostIncidents.length === 0;

  const canTrustImplied =
    Boolean(impliedPool100Usd) &&
    !isCumulativePolluted &&
    Number(officialUsedPct || 0) >= minTrustUsedPct &&
    (isDevicesFullyAligned || !isBaselineCalibrated || impliedPool100Usd >= pool100Usd * 0.9);

  // 当全员设备已对齐且无隐形偷跑时：整周期大跨度累计反推 (impliedPool100Usd) 天然消除 2~5 分钟官方结算延迟，直接作为最精准无偏基准；
  // 仅在当期消耗尚浅 (<20%) 且已有长窗口中枢基准时按掉电比例加权平滑；若当期存在漏报污染风险，则回退至长窗口防洗白中枢基准。
  const safeCalibrateUsd = canTrustImplied
    ? cleanBenchmarkUsd && Number(officialUsedPct || 0) < 20
      ? Math.round(
          ((impliedPool100Usd * Number(officialUsedPct) + cleanBenchmarkUsd * 15) /
            (Number(officialUsedPct) + 15)) *
            100
        ) / 100
      : impliedPool100Usd
    : cleanBenchmarkUsd
    ? cleanBenchmarkUsd
    : isBaselineCalibrated && !isBaselineLocked
    ? pool100Usd
    : null;

  let remainingMs = 0;
  if (isIdleFull && offset === 0) {
    remainingMs = 0;
  } else if (mode === 'agy_cli' || mode === 'anchored') {
    remainingMs = offset === 0 ? Math.max(0, endMs - nowMs) : 0;
  } else if (offset === 0 && earliestActiveEventMs !== null) {
    remainingMs = Math.max(0, earliestActiveEventMs + durationMs - nowMs);
  }

  const burnRate = computeBucketBurnRate(
    bucketId,
    quotaHistory,
    officialRemainingPct,
    remainingMs,
    startMs,
    nowMs,
    allPoolEvents,
    pool100Usd
  );

  return {
    bucketId,
    poolName,
    label,
    mode,
    isIdleFull,
    displayMetric,
    periodOffset: offset,
    startMs,
    endMs,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    remainingMs,
    remainingText: isIdleFull && offset === 0 ? '满血待激活' : formatDurationZh(remainingMs),
    poolAudit: {
      pool100Usd,
      calibrationSampleCount,
      isMedianCalibrated: calibrationSampleCount >= 6 || Boolean(cleanCluster),
      isBaselineCalibrated,
      isBaselineLocked,
      impliedPool100Usd,
      cleanBenchmarkUsd,
      safeCalibrateUsd,
      isCumulativePolluted,
      pollutionReasons,
      monitoredPoolPct,
      isOfflineEstimated: Boolean(isOfficialBucketExpired && !isIdleFull),
      officialRemainingPct,
      officialUsedPct,
      officialEstimatedUsd,
      ghostPoolPct,
      ghostEstimatedUsd,
      hasGhostAlert,
      hasPendingSyncGap,
      pendingSyncReasons,
      syncedUpToObsDevices,
      totalCycleActiveDevices,
      graceMinutes: Math.round(graceMs / 60000),
      ghostIncidents: ghostIncidents.slice(-3),
      burnRate
    },
    totals: {
      usd: Math.round(groupUsd * 10000) / 10000,
      usdText: formatUsd(groupUsd),
      effectiveTokens: groupEffectiveTokens,
      inputTokens: groupInputTokens,
      outputTokens: groupOutputTokens,
      cacheReadTokens: groupCacheReadTokens,
      cacheWriteTokens: groupCacheWriteTokens,
      invocations: groupInvocations,
      activeMembers: memberRows.filter((r) => r.invocations > 0).length,
      totalMembers: memberRows.length
    },
    members: memberRows
  };
}

function formatUsd(usd) {
  const v = Number(usd || 0);
  if (v === 0) return '$0.00';
  if (v < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

function formatDurationZh(ms) {
  if (!ms || ms <= 0) return '实时滚动监控';
  const totalMin = Math.ceil(ms / 60000);
  const days = Math.floor(totalMin / (24 * 60));
  const hours = Math.floor((totalMin % (24 * 60)) / 60);
  const mins = totalMin % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}天`);
  if (hours > 0) parts.push(`${hours}小时`);
  if (mins > 0 || parts.length === 0) parts.push(`${mins}分`);
  return parts.join(' ');
}

function formatCompactNumber(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

function formatExactInt(n) {
  return Number(n || 0).toLocaleString('en-US');
}

/**
 * v4.0 配额守卫与三级处置策略 (`notify_only` / `manual_lock` / `auto_lock` + 个人专属限额% + 最低版本门禁)
 */
function evaluateQuotaGuard(state, lastUserInput = '', activeModelName = '', opts = {}) {
  const policy = state.policy || defaultPolicy();
  const selfKey = state.self.memberId;

  // 0a. 非家庭组 Google 账号 / 自费 API Key 模式自动免计并优先放行（绝不因家庭组锁定或版本门槛阻断用户个人独立账号正常工作）
  if (
    !opts.ignoreNonFamilyBypass &&
    state.self.emailConfirmed &&
    state.self.accountSwitch &&
    state.self.accountSwitch.isNonFamilyExempt
  ) {
    return {
      blocked: false,
      isExempt: false,
      isNonFamilyBypass: true,
      reasonCode: 'non_family_account_bypass'
    };
  }

  // 0b. 最低客户端版本门禁
  if (!state.self.isAdmin) {
    if (state.self.clientVersionBlock && state.self.clientVersionBlock.blocked) {
      return {
        blocked: true,
        reasonCode: 'client_version_too_old',
        userMessage: `⛔ [家庭组插件版本过旧] ${state.self.clientVersionBlock.message}（当前本机版本 v${CLIENT_VERSION}，可输入 /family 查看当前额度概览）。`
      };
    }
    if (policy.minClientVersion && compareSemver(CLIENT_VERSION, policy.minClientVersion) < 0) {
      return {
        blocked: true,
        reasonCode: 'client_version_too_old',
        userMessage: `⛔ [家庭组插件需升级] 您的家庭组插件版本 (v${CLIENT_VERSION}) 低于管理员要求的最低版本 v${policy.minClientVersion}，请先升级后再继续对话。`
      };
    }
  }

  // 0c. 设备已被管理员吊销
  if (state.self.isDeviceRevoked) {
    return {
      blocked: true,
      reasonCode: 'device_revoked',
      userMessage: `⛔ [家庭组设备授权已吊销] 您当前使用的设备 (${state.self.hostname}) 已被家庭组管理员撤销访问授权。请联系管理员恢复或重新获取配对码。`
    };
  }

  // 1. 花名册成员被管理员软停用
  const myRoster = state.rosterMap && state.rosterMap[selfKey];
  if (myRoster && myRoster.active === false) {
    return {
      blocked: true,
      reasonCode: 'member_deactivated',
      userMessage: `⛔ [家庭组名额已暂停] 您的家庭组成员名额 (${selfKey}) 已被管理员暂停使用，请联系管理员恢复。`
    };
  }

  const allowsBindPassThrough =
    /AGYCAR-[A-Za-z0-9_-]{24,}/i.test(String(lastUserInput || '')) ||
    /AGY-[A-Z0-9]{4}-[A-Z0-9]{4}/i.test(String(lastUserInput || '')) ||
    /@[a-z0-9.-]+\.[a-z]{2,}/i.test(String(lastUserInput || ''));

  // 2. 严格实名花名册模式检查
  if (policy.strictRosterOnly && !state.self.isAdmin && !myRoster) {
    if (allowsBindPassThrough) return { blocked: false, reasonCode: 'allowing_bind' };
    return {
      blocked: true,
      reasonCode: 'roster_code_required',
      userMessage: `⛔ [家庭组实名准入保护] 管理员已开启家庭花名册准入控制。请打开左侧栏「AGY 家庭用量面板」输入管理员分配给您的专属绑定码（形如 AGY-XXXX-XXXX），或直接在聊天中发送绑定码完成绑定。`
    };
  }

  // 3. 未绑定身份缓冲限制
  if (policy.requireEmailBinding && !state.self.emailConfirmed) {
    const selfG = state.buckets.geminiWeekly.members.find((m) => m.memberId === selfKey);
    const selfP = state.buckets.p3Weekly.members.find((m) => m.memberId === selfKey);
    const usedUsd = (selfG ? selfG.usd : 0) + (selfP ? selfP.usd : 0);
    if (usedUsd >= policy.unboundBufferUsd) {
      if (allowsBindPassThrough) return { blocked: false, reasonCode: 'allowing_bind' };
      return {
        blocked: true,
        reasonCode: 'unbound_identity',
        userMessage: `⛔ [家庭组共享额度保护] 您尚未绑定家庭组成员身份（未绑定试用缓冲 ${formatUsd(
          policy.unboundBufferUsd
        )} 已用完，当前已消耗等效 ${formatUsd(
          usedUsd
        )}）。请在「AGY 家庭用量面板」输入管理员发放的绑定码（或登录邮箱）后即可立即恢复对话。`
      };
    }
  }

  // 4. 管理员手动一键锁定（在 manual_lock 与 auto_lock 模式下生效；notify_only「仅提醒不拦截」模式严格遵守界面说明不阻断对话）
  const normEmail = String(state.self.memberEmail || selfKey || '').toLowerCase();
  const isManuallyLocked =
    Array.isArray(policy.manualLockedEmails) && policy.manualLockedEmails.includes(normEmail);
  if (isManuallyLocked && policy.guardMode !== 'notify_only') {
    return {
      blocked: true,
      reasonCode: 'manual_member_lock',
      userMessage: `⛔ [家庭组管理员手动锁定] 管理员已临时暂停您的共享池调用权限 (${normEmail})。您可以输入 \`/family\` 查看当前家庭组剩余额度与重置倒计时，或联系管理员解锁。`
    };
  }

  // 5. 免熔断白名单（默认空，仅管理员勾选才豁免自动配额熔断）
  const isExempt = Boolean(
    state.self.emailConfirmed &&
      normEmail &&
      Array.isArray(policy.exemptEmails) &&
      policy.exemptEmails.includes(normEmail)
  );
  if (isExempt) {
    return { blocked: false, isExempt: true };
  }

  // 若处于 notify_only（仅提醒）或 manual_lock（且未被手动锁定），则不自动拦截
  if (policy.guardMode !== 'auto_lock') {
    return { blocked: false, isExempt: false, guardMode: policy.guardMode };
  }

  // 6. auto_lock 模式：先检查花名册个人专属限额是否为 0%（纯网页端成员）
  if (
    myRoster &&
    myRoster.customQuotaPct !== null &&
    myRoster.customQuotaPct !== undefined &&
    Number(myRoster.customQuotaPct) <= 0
  ) {
    return {
      blocked: true,
      reasonCode: 'zero_custom_quota',
      userMessage: `⛔ [家庭组专属配额限制] 管理员已将您的 Antigravity IDE/CLI 共享池配额设为 0%（仅保留网页端 Gemini 独立权益），当前无法在 Antigravity 中发起模型调用。`
    };
  }

  // 7. 按当前调用的模型所属池（Gemini 池 vs Claude/第三方池）独立判定熔断
  const targetPool = activeModelName && activeModelName !== 'auto' ? classifyModelPool(activeModelName) : 'gemini';
  const win5h = targetPool === '3p' ? state.buckets.p35h : state.buckets.gemini5h;
  const winWk = targetPool === '3p' ? state.buckets.p3Weekly : state.buckets.geminiWeekly;
  const otherPoolLabel = targetPool === '3p' ? 'Gemini 模型池' : 'Claude/第三方模型池';

  // v4.5.0 改代码不留残局保护：若处于同一轮对话中途工具跟进步骤 (invocationNum 1..12) 且总池尚未濒临见底 (> 5%)，允许当前轮完成收尾，下一句新提问起点再拦截
  const invNum = Number((opts && opts.invocationNum) || 0);
  const rem5 = win5h.poolAudit.officialRemainingPct;
  const remW = winWk.poolAudit.officialRemainingPct;
  const isCriticallyLow = (rem5 !== null && rem5 <= 5) || (remW !== null && remW <= 5);
  const allowMidTurnFinish = invNum >= 1 && invNum <= 12 && !isCriticallyLow;

  const self5 = win5h.members.find((m) => m.memberId === selfKey);
  if (self5 && self5.poolCapPct < 100 && self5.poolSharePct >= self5.poolCapPct) {
    if (allowMidTurnFinish) return { blocked: false, isTurnMidStepGrace: true };
    return {
      blocked: true,
      reasonCode: `${targetPool}_5h_cap`,
      userMessage: `⛔ [${win5h.label} 单人熔断保护] 您在当前 5 小时周期已消耗等效 ${
        self5.usdText
      }（约占该 100% 共享池的 ${self5.poolSharePct.toFixed(1)}%），已达到您的单人上限 ${
        self5.poolCapPct
      }%。您可以输入 \`/family\` 查看详情、切换至 ${otherPoolLabel}，或等待本池重置（${win5h.remainingText}）。`
    };
  }

  const selfW = winWk.members.find((m) => m.memberId === selfKey);
  if (selfW && selfW.poolCapPct < 100 && selfW.poolSharePct >= selfW.poolCapPct) {
    if (allowMidTurnFinish) return { blocked: false, isTurnMidStepGrace: true };
    return {
      blocked: true,
      reasonCode: `${targetPool}_weekly_cap`,
      userMessage: `⛔ [${winWk.label} 单人周熔断保护] 您在本周周期已消耗等效 ${
        selfW.usdText
      }（约占该 100% 共享池的 ${selfW.poolSharePct.toFixed(1)}%），已达到您的单人周上限 ${
        selfW.poolCapPct
      }%。您可以切换至 ${otherPoolLabel} 或等待周重置（${winWk.remainingText}）。`
    };
  }

  // 8. 官方总池保底剩余警戒线联动
  if (policy.reservePoolRemainingPct > 0) {
    for (const win of [win5h, winWk]) {
      const rem = win.poolAudit.officialRemainingPct;
      if (rem !== null && rem < policy.reservePoolRemainingPct) {
        const selfRow = win.members.find((m) => m.memberId === selfKey);
        const totalMembers = Math.max(2, win.totals.totalMembers);
        const fairSharePct = Math.max(25, 100 / totalMembers);
        const maxWinUsd = win.members.reduce((mx, m) => (m.usd > mx ? m.usd : mx), 0);
        const isTop = Boolean(selfRow && selfRow.usd > 0 && selfRow.usd >= maxWinUsd);
        if (selfRow && selfRow.usd > 0 && (isTop || selfRow.usdPercentage >= fairSharePct)) {
          if (allowMidTurnFinish) return { blocked: false, isTurnMidStepGrace: true };
          return {
            blocked: true,
            reasonCode: 'reserve_pool_floor',
            userMessage: `⛔ [${win.label} 保底保护] 官方该池剩余额度仅剩 ${rem.toFixed(
              1
            )}%（低于管理员设定的 ${policy.reservePoolRemainingPct}% 保底线），且您当期消耗占全组已用量的 ${
              selfRow.usdPercentageText
            }。系统已自动暂停您本周期在该池的调用，将保底额度留给其他家人（距重置：${win.remainingText}）。`
          };
        }
      }
    }
  }

  return { blocked: false, isExempt: false };
}

let cachedAppsScriptMtime = 0;
function getCachedAppsScriptCode() {
  const gasPath = path.join(PLUGIN_ROOT, 'cloud', 'google-apps-script.gs');
  const mtime = statMtimeSafe(gasPath);
  if (cachedAppsScriptCode !== null && mtime === cachedAppsScriptMtime) {
    return cachedAppsScriptCode;
  }
  try {
    cachedAppsScriptCode = mtime ? fs.readFileSync(gasPath, 'utf8') : '';
    cachedAppsScriptMtime = mtime;
  } catch (_) {
    cachedAppsScriptCode = '';
  }
  return cachedAppsScriptCode;
}

function summarizeExcludedNonFamilySteps(store, nowMs = Date.now()) {
  const map = (store && store.excludedNonFamilySteps) || {};
  const cut5hSec = Math.floor((nowMs - FIVE_HOUR_MS) / 1000);
  const cut7dSec = Math.floor((nowMs - WEEK_MS) / 1000);
  let totalSteps = 0;
  let steps5h = 0;
  let tok5h = 0;
  let micro5h = 0;
  let steps7d = 0;
  let tok7d = 0;
  let micro7d = 0;

  for (const rec of Object.values(map)) {
    if (!Array.isArray(rec)) continue;
    totalSteps++;
    const tsSec = Number(rec[0] || 0);
    const effTok = Number(rec[1] || 0);
    const microUsd = Number(rec[2] || 0);
    if (tsSec >= cut7dSec) {
      steps7d++;
      tok7d += effTok;
      micro7d += microUsd;
    }
    if (tsSec >= cut5hSec) {
      steps5h++;
      tok5h += effTok;
      micro5h += microUsd;
    }
  }

  return {
    excludedTotalSteps: totalSteps,
    excluded5hSteps: steps5h,
    excluded5hTokens: tok5h,
    excluded5hUsd: Math.round((micro5h / 1_000_000) * 100) / 100,
    excluded5hUsdText: formatUsd(micro5h / 1_000_000),
    excluded7dSteps: steps7d,
    excluded7dTokens: tok7d,
    excluded7dUsd: Math.round((micro7d / 1_000_000) * 100) / 100,
    excluded7dUsdText: formatUsd(micro7d / 1_000_000)
  };
}

function buildFullDashboardState(cfg, store, query = {}) {
  const nowMs = Number(query && query.nowMs) > 0 ? Number(query.nowMs) : Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const fiveHourOffset = Number(query.fiveHourOffset || 0);
  const weeklyOffset = Number(query.weeklyOffset || 0);
  const liveAcct =
    query._liveAcct ||
    detectLocalActiveAccount(cfg, store, {
      fast: true,
      transcriptPath: query.transcriptPath || '',
      hookPayload: query.hookPayload || null
    });

  const policy = normalizePolicy((store.remoteCache && store.remoteCache.policy) || cfg.policy);
  const displayMetric =
    query.displayMetric === 'tokens' || query.displayMetric === 'usd'
      ? query.displayMetric
      : policy.displayMetric || 'usd';

  const rosterMap = {};
  const rawRoster = (store.remoteCache && store.remoteCache.roster) || {};
  for (const [k, r] of Object.entries(rawRoster)) {
    rosterMap[String(k).toLowerCase()] = r;
  }

  const revokedMap = (store.remoteCache && store.remoteCache.revokedDevices) || {};
  const isDeviceRevoked = Boolean(
    (store.remoteCache && store.remoteCache.isDeviceRevoked) || revokedMap[cfg.deviceSlug]
  );

  const isModernId = (id) => id.startsWith('h_') || id.startsWith('b15_');
  const membersMap = {};
  const remoteMembers = (store.remoteCache && store.remoteCache.members) || {};
  for (const [mid, mData] of Object.entries(remoteMembers)) {
    const normKey = String(mid).toLowerCase();
    if (
      cfg.previousMemberId &&
      normKey === cfg.previousMemberId.toLowerCase() &&
      normKey !== cfg.memberId.toLowerCase()
    ) {
      continue;
    }
    let cleanEvents = Array.isArray(mData.events) ? mData.events : [];
    if (
      cleanEvents.some((ev) => Array.isArray(ev) && isModernId(String(ev[0] || ''))) &&
      cleanEvents.some((ev) => Array.isArray(ev) && !isModernId(String(ev[0] || '')))
    ) {
      cleanEvents = cleanEvents.filter((ev) => Array.isArray(ev) && isModernId(String(ev[0] || '')));
    }
    membersMap[normKey] = {
      memberId: normKey,
      memberName: mData.memberEmail || mData.memberName || mid,
      memberEmail: mData.memberEmail || '',
      displayName: mData.displayName || '',
      emailConfirmed: Boolean(mData.emailConfirmed),
      resyncEpoch: Number(mData.resyncEpoch || 0),
      cutoffSec: Number(mData.cutoffSec || 0),
      devices: mData.devices || {},
      updatedAt: mData.updatedAt || null,
      events: cleanEvents
    };
  }

  const selfKey = String(cfg.memberId).toLowerCase();
  const existingSelf = membersMap[selfKey] || {};
  const mergedSelfEvents = mergeEventsMonotonicLocal(
    existingSelf.events || [],
    hasForeignPendingHistory(cfg) ? [] : Object.values(store.localEvents || {}),
    nowSec
  );
  const liveClientVersion = readInstalledPluginVersion(PLUGIN_ROOT) || CLIENT_VERSION;
  const selfDevices = Object.assign({}, existingSelf.devices || {});
  selfDevices[cfg.deviceSlug] = {
    deviceSlug: cfg.deviceSlug,
    hostname: cfg.hostname,
    platform: cfg.platform,
    clientVersion: liveClientVersion,
    accountStatus: liveAcct.status,
    lastSeenAt: new Date().toISOString(),
    revoked: isDeviceRevoked
  };

  membersMap[selfKey] = {
    memberId: selfKey,
    memberName: cfg.memberName,
    memberEmail: cfg.memberEmail || '',
    displayName: cfg.displayName || existingSelf.displayName || '',
    emailConfirmed: cfg.emailConfirmed,
    resyncEpoch: Number(existingSelf.resyncEpoch || 0),
    cutoffSec: Number(existingSelf.cutoffSec || 0),
    devices: selfDevices,
    updatedAt: new Date().toISOString(),
    events: mergedSelfEvents
  };

  const anchorSource = (cfg.anchors && cfg.anchors.source) || 'rolling';
  const officialQuota = cfg.anchors ? cfg.anchors.officialQuota || null : null;
  const quotaHistory =
    store.remoteCache && Array.isArray(store.remoteCache.quotaHistory) && store.remoteCache.quotaHistory.length > 0
      ? store.remoteCache.quotaHistory
      : store.localQuotaHistory || [];
  const calSamples = store.calibrationSamples || {};

  const gemini5h = computePoolBucketReport({
    bucketId: 'gemini-5h',
    poolName: 'gemini',
    label: 'Gemini 5小时共享池',
    durationMs: FIVE_HOUR_MS,
    anchorMs: cfg.anchors ? cfg.anchors.gemini5hResetMs ?? cfg.anchors.fiveHourAnchorMs : null,
    anchorSource,
    periodOffset: fiveHourOffset,
    nowMs,
    pool100Usd: policy.gemini5hPool100Usd,
    capPct: policy.maxGemini5hPoolPct,
    displayMetric,
    membersMap,
    rosterMap,
    currentMemberId: selfKey,
    policy,
    officialQuota,
    quotaHistory,
    calibrationSampleCount: (calSamples['gemini-5h'] || []).length,
    calibrationSamplesList: calSamples['gemini-5h'] || []
  });

  const geminiWeekly = computePoolBucketReport({
    bucketId: 'gemini-weekly',
    poolName: 'gemini',
    label: 'Gemini 每周 (7天) 共享池',
    durationMs: WEEK_MS,
    anchorMs: cfg.anchors ? cfg.anchors.geminiWeeklyResetMs ?? cfg.anchors.weeklyAnchorMs : null,
    anchorSource,
    periodOffset: weeklyOffset,
    nowMs,
    pool100Usd: policy.geminiWeeklyPool100Usd,
    capPct: policy.maxGeminiWeeklyPoolPct,
    displayMetric,
    membersMap,
    rosterMap,
    currentMemberId: selfKey,
    policy,
    officialQuota,
    quotaHistory,
    calibrationSampleCount: (calSamples['gemini-weekly'] || []).length,
    calibrationSamplesList: calSamples['gemini-weekly'] || []
  });

  const p35h = computePoolBucketReport({
    bucketId: '3p-5h',
    poolName: '3p',
    label: 'Claude / 第三方 5小时共享池',
    durationMs: FIVE_HOUR_MS,
    anchorMs: cfg.anchors
      ? cfg.anchors.p35hResetMs ?? (anchorSource !== 'agy_cli' ? cfg.anchors.fiveHourAnchorMs : null)
      : null,
    anchorSource,
    periodOffset: fiveHourOffset,
    nowMs,
    pool100Usd: policy.p35hPool100Usd,
    capPct: policy.max3p5hPoolPct,
    displayMetric,
    membersMap,
    rosterMap,
    currentMemberId: selfKey,
    policy,
    officialQuota,
    quotaHistory,
    calibrationSampleCount: (calSamples['3p-5h'] || []).length,
    calibrationSamplesList: calSamples['3p-5h'] || []
  });

  const p3Weekly = computePoolBucketReport({
    bucketId: '3p-weekly',
    poolName: '3p',
    label: 'Claude / 第三方 每周 (7天) 共享池',
    durationMs: WEEK_MS,
    anchorMs: cfg.anchors
      ? cfg.anchors.p3WeeklyResetMs ?? (anchorSource !== 'agy_cli' ? cfg.anchors.weeklyAnchorMs : null)
      : null,
    anchorSource,
    periodOffset: weeklyOffset,
    nowMs,
    pool100Usd: policy.p3WeeklyPool100Usd,
    capPct: policy.max3pWeeklyPoolPct,
    displayMetric,
    membersMap,
    rosterMap,
    currentMemberId: selfKey,
    policy,
    officialQuota,
    quotaHistory,
    calibrationSampleCount: (calSamples['3p-weekly'] || []).length,
    calibrationSamplesList: calSamples['3p-weekly'] || []
  });

  const isAdmin =
    !cfg.endpointUrl && !cfg.sharedDir
      ? Boolean(cfg.adminKey)
      : store.remoteCache && store.remoteCache.serverVersion >= 2
      ? Boolean(store.remoteCache.isAdmin)
      : Boolean(cfg.adminKey && !cfg.isFromFamilyBundle);

  const weekStartSec = Math.floor((nowMs - WEEK_MS) / 1000);
  const manualLockedSet = new Set((policy.manualLockedEmails || []).map((e) => String(e).toLowerCase()));
  const ownerPubKeyForPairing = isAdmin
    ? String(cfg.otaPublicKeyPem || (store.remoteCache && store.remoteCache.otaPublicKeyPem) || '').trim()
    : '';
  const hasCloudTarget = Boolean(isAdmin && (cfg.endpointUrl || cfg.sharedDir));
  const credDevsMap = (store.remoteCache && store.remoteCache.credentialedDevices) || {};
  const rosterList = Object.values(rosterMap).map((r) => {
    const em = String(r.email || '').toLowerCase();
    const m = membersMap[em];
    const mEvents = (m && Array.isArray(m.events) ? m.events : []);
    const byDevMicroUsd = {};
    let untaggedEventCount = 0;
    let untaggedWeekMicroUsd = 0;
    for (const ev of mEvents) {
      if (!Array.isArray(ev)) continue;
      const dSlug = String(ev[8] || '');
      const isRecentWk = Number(ev[1] || 0) >= weekStartSec;
      const mUsd = isRecentWk ? computeEventMicroUsd(ev).microUsd : 0;
      if (dSlug) {
        byDevMicroUsd[dSlug] = (byDevMicroUsd[dSlug] || 0) + mUsd;
      } else {
        untaggedEventCount++;
        untaggedWeekMicroUsd += mUsd;
      }
    }

    const allDevs = m && m.devices ? Object.values(m.devices) : [];
    const devItems = allDevs.map((d) => {
      const seenMs = d.lastSeenAt ? Date.parse(d.lastSeenAt) : 0;
      const isRev = Boolean(d.revoked || revokedMap[d.deviceSlug]);
      const isOnline = !isRev && seenMs > 0 && nowMs - seenMs <= ONLINE_THRESHOLD_MS;
      const devWeekUsd = (byDevMicroUsd[d.deviceSlug] || 0) / 1_000_000;
      const hookReady = Boolean(d.clientVersion && compareSemver(d.clientVersion, '4.4.3') >= 0);
      return {
        deviceSlug: d.deviceSlug,
        hostname: d.hostname || 'PC',
        platform: d.platform || '',
        clientVersion: d.clientVersion || '',
        codeTampered: Boolean(d.codeTampered),
        hasDeviceCredential: Boolean(d.hasDeviceCredential || credDevsMap[d.deviceSlug]),
        accountStatus: d.accountStatus || 'unverified',
        hookReady,
        lastSeenAt: d.lastSeenAt || null,
        online: isOnline,
        revoked: isRev,
        weekUsd: Math.round(devWeekUsd * 100) / 100,
        weekUsdText: formatUsd(devWeekUsd)
      };
    });
    const hasCustom =
      r.customQuotaPct !== null &&
      r.customQuotaPct !== undefined &&
      r.customQuotaPct !== '' &&
      !Number.isNaN(Number(r.customQuotaPct));
    const createdAtIso = r.createdAt || null;
    const cooldownUnlockDate = '';
    const canEncodeV2 = Boolean(hasCloudTarget && r.inviteToken && String(r.inviteToken).length >= 16);
    return {
      email: em,
      displayName: r.displayName || (isPrivacySeatId(em) ? '隐私席位' : em.split('@')[0]),
      role: r.role || 'member',
      isPrivacySeat: Boolean(r.isPrivacySeat || isPrivacySeatId(em)),
      boundEmailHashPrefix: r.boundEmailHashPrefix || '',
      active: r.active !== false,
      createdAt: createdAtIso,
      cooldownUnlockDate,
      customQuotaPct: hasCustom ? Number(r.customQuotaPct) : null,
      manuallyLocked: manualLockedSet.has(em),
      enrollCode: isAdmin ? r.enrollCode || '' : '',
      pairingMode: canEncodeV2 ? 'one_time_v2' : '',
      pairingToken: canEncodeV2
        ? encodeCarpoolPairingToken({
            endpointUrl: cfg.endpointUrl,
            sharedDir: cfg.sharedDir,
            inviteToken: r.inviteToken,
            otaPublicKeyPem: ownerPubKeyForPairing
          })
        : '',
      devices: devItems,
      untaggedEventCount,
      untaggedWeekUsdText: formatUsd(untaggedWeekMicroUsd / 1_000_000),
      activeDeviceCount: devItems.filter((d) => !d.revoked).length,
      onlineDeviceCount: devItems.filter((d) => d.online).length
    };
  }).sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    const admA = a.role === 'admin';
    const admB = b.role === 'admin';
    if (admA !== admB) return admA ? -1 : 1;
    const msA = (a.createdAt && Date.parse(a.createdAt)) || Number.MAX_SAFE_INTEGER;
    const msB = (b.createdAt && Date.parse(b.createdAt)) || Number.MAX_SAFE_INTEGER;
    if (msA !== msB) return msA - msB;
    return String(a.email).localeCompare(String(b.email));
  });

  // 聚合防作弊审计中心数据 (session.wipe + lock.bypassed + solo-rate + 未上报掉电归因)
  const remoteAuditLogs = Array.isArray(store.remoteCache && store.remoteCache.auditLogs)
    ? store.remoteCache.auditLogs
    : [];
  const mergedAuditMap = new Map();
  for (const log of [...remoteAuditLogs, ...(store.localAuditLogs || [])]) {
    if (!log) continue;
    const dedupKey = `${log.type}:${log.memberId}:${Math.floor(Number(log.tsMs || 0) / 600000)}`;
    if (!mergedAuditMap.has(dedupKey)) mergedAuditMap.set(dedupKey, log);
  }
  const combinedAuditLogs = Array.from(mergedAuditMap.values()).sort(
    (a, b) => Number(b.tsMs || 0) - Number(a.tsMs || 0)
  );

  const combinedSoloMap = new Map();
  for (const s of [
    ...((store.remoteCache && store.remoteCache.soloSamples) || []),
    ...(store.localSoloSamples || [])
  ]) {
    if (s && s.key) combinedSoloMap.set(s.key, s);
  }
  const soloRateReport = evaluateSoloRates(Array.from(combinedSoloMap.values()));

  const allGhostIncidents = [
    ...gemini5h.poolAudit.ghostIncidents.map((g) => ({ ...g, bucketId: 'gemini-5h', label: gemini5h.label })),
    ...geminiWeekly.poolAudit.ghostIncidents.map((g) => ({
      ...g,
      bucketId: 'gemini-weekly',
      label: geminiWeekly.label
    })),
    ...p35h.poolAudit.ghostIncidents.map((g) => ({ ...g, bucketId: '3p-5h', label: p35h.label })),
    ...p3Weekly.poolAudit.ghostIncidents.map((g) => ({ ...g, bucketId: '3p-weekly', label: p3Weekly.label }))
  ];

  // 持久化并去重合并历次隐形掉电记录：仅保留已结束历史周期的旧记录，当前活跃周期内的记录必须以实时对账结果 (allGhostIncidents) 为准，自动清除设备补传或 15 分钟桶对齐后已消除的假阳性！
  const activeStartByBucket = {
    'gemini-5h': Number(gemini5h.startMs || 0),
    'gemini-weekly': Number(geminiWeekly.startMs || 0),
    '3p-5h': Number(p35h.startMs || 0),
    '3p-weekly': Number(p3Weekly.startMs || 0)
  };
  const ghostMap = new Map();
  for (const g of store.ghostIncidentHistory || []) {
    if (!g || !g.fromIso) continue;
    const gFromMs = Date.parse(g.fromIso) || 0;
    const activeWinStart = activeStartByBucket[g.bucketId] || 0;
    if (activeWinStart > 0 && gFromMs >= activeWinStart) continue;
    const gk = `${g.bucketId || 'g'}_${g.fromIso}`;
    ghostMap.set(gk, g);
  }
  for (const g of allGhostIncidents) {
    if (!g || !g.fromIso) continue;
    const gk = `${g.bucketId || 'g'}_${g.fromIso}`;
    ghostMap.set(gk, g);
  }
  const mergedGhostHistory = Array.from(ghostMap.values()).slice(-40);
  store.ghostIncidentHistory = mergedGhostHistory;
  const suspectRanking = computeGhostSuspectRanking(mergedGhostHistory, rosterList);

  const analytics = computeAnalytics(membersMap, rosterMap, nowMs);

  const unsyncedCount = Object.values(store.localEvents).filter(
    (e) => Array.isArray(e) && store.syncedEventSigs[e[0]] !== eventSig(e)
  ).length;

  const state = {
    version: 4,
    clientVersion: liveClientVersion,
    generatedAt: new Date(nowMs).toISOString(),
    nowMs,
    displayMetric,
    tokenFormula:
      displayMetric === 'tokens'
        ? '当前按纯有效 Token (输入+输出) 显示成员相对占比%（池安全水位仍按官方 API 等效金额 $ 对账）'
        : '按官方 API 等效金额 ($) 核算占比与熔断（含 Input / Output / Cache Read / Cache Write 四类单价），拆分为 Gemini 与 Claude/第三方 双独立池',
    self: {
      memberId: selfKey,
      memberName: cfg.memberName,
      memberEmail: cfg.memberEmail,
      displayName: cfg.displayName,
      enrollCode: cfg.enrollCode,
      emailConfirmed: cfg.emailConfirmed,
      isPrivacySeat: Boolean(cfg.isPrivacySeat),
      hideHostname: Boolean(cfg.hideHostname),
      hasLocalEmailHash: Boolean(cfg.localAccountEmailHash),
      localEmailHashPrefix: cfg.localAccountEmailHash ? cfg.localAccountEmailHash.slice(0, 12) : '',
      emailCandidate: cfg.emailCandidate || '',
      hostname: cfg.hostname,
      deviceSlug: cfg.deviceSlug,
      clientVersion: liveClientVersion,
      clientVersionBlock: store.clientVersionBlock || null,
      isDeviceRevoked,
      inRoster: Boolean(rosterMap[selfKey]),
      isAdmin,
      needsOnboarding: Boolean(
        !cfg.isFromFamilyBundle &&
          !cfg.endpointUrl &&
          !cfg.sharedDir &&
          !cfg.adminKey &&
          !cfg.onboardingRole
      ),
      onboardingRole:
        cfg.onboardingRole || (isAdmin ? 'owner' : cfg.isFromFamilyBundle ? 'member' : ''),
      adminKeyPreview: isAdmin && cfg.adminKey ? cfg.adminKey : '',
      agyCliStatus: store.agyCliStatus
        ? {
            available: Boolean(store.agyCliStatus.available),
            parsed: Boolean(store.agyCliStatus.parsed),
            checkedAt: store.agyCliStatus.checkedAt || ''
          }
        : null,
      accountSwitch: Object.assign(
        {
          status: liveAcct.status,
          surface: liveAcct.surface || '',
          surfaces: liveAcct.surfaces || null,
          isNonFamilyExempt: Boolean(liveAcct.isNonFamilyExempt),
          source: liveAcct.source || '',
          localMaskedAccount: liveAcct.localMaskedAccount || '',
          mismatchSinceIso:
            liveAcct.isNonFamilyExempt &&
            store.accountSwitchState &&
            Number(store.accountSwitchState.mismatchSinceMs || 0) > 0
              ? new Date(Number(store.accountSwitchState.mismatchSinceMs)).toISOString()
              : null
        },
        summarizeExcludedNonFamilySteps(store, nowMs)
      )
    },
    adminInfo: {
      isAdmin,
      hasAdminClaimed: Boolean(store.remoteCache && store.remoteCache.hasAdminClaimed),
      adminEmail: (store.remoteCache && store.remoteCache.adminEmail) || '',
      cloudServerVersion: (store.remoteCache && store.remoteCache.serverVersion) || 1,
      legacyPlainBackupFiles: isAdmin ? listLegacyPlainAdminBackups(cfg.dataDir) : [],
      legacyPlainBackupCount: isAdmin ? countLegacyPlainAdminBackups(cfg.dataDir) : 0
    },
    ota: {
      supported: true,
      hasSigningKey: Boolean(isAdmin && cfg.otaPublicKeyPem),
      hasPinnedPublicKey: Boolean(cfg.otaPublicKeyPem || (store.remoteCache && store.remoteCache.otaPublicKeyPem)),
      cloudLatest: (store.remoteCache && store.remoteCache.latestOta) || null,
      localStatus: store.otaStatus || null
    },
    upstream: isAdmin
      ? {
          configured: Boolean(cfg.upstream && cfg.upstream.configured),
          locked: Boolean(BUILTIN_UPSTREAM_REPO),
          rawInput: (cfg.upstream && cfg.upstream.rawInput) || '',
          repoSlug: (cfg.upstream && cfg.upstream.repoSlug) || '',
          branch: (cfg.upstream && cfg.upstream.branch) || 'main',
          displayLabel: (cfg.upstream && cfg.upstream.displayLabel) || '',
          remoteVersion: (store.upstreamStatus && store.upstreamStatus.remoteVersion) || '',
          hasUpdate: Boolean(
            store.upstreamStatus &&
              store.upstreamStatus.remoteVersion &&
              compareSemver(store.upstreamStatus.remoteVersion, liveClientVersion) > 0
          ),
          checkedAtIso: (store.upstreamStatus && store.upstreamStatus.checkedAtIso) || '',
          lastUpgradedVersion: (store.upstreamStatus && store.upstreamStatus.lastUpgradedVersion) || '',
          lastUpgradedAt: (store.upstreamStatus && store.upstreamStatus.lastUpgradedAt) || '',
          relayedToFamily: Boolean(store.upstreamStatus && store.upstreamStatus.relayedToFamily),
          error: (store.upstreamStatus && store.upstreamStatus.error) || ''
        }
      : null,
    roster: rosterList,
    rosterMap: isAdmin
      ? rosterMap
      : Object.fromEntries(
          Object.entries(rosterMap || {}).map(([k, v]) => [
            k,
            v
              ? Object.assign({}, v, {
                  enrollCode: undefined,
                  inviteToken: undefined,
                  pendingInviteToken: undefined
                })
              : v
          ])
        ),
    policy: isAdmin
      ? policy
      : Object.assign({}, policy, {
          webhookUrl: policy.webhookUrl ? '***' : '',
          webhookTelegramChatId: '',
          notifyEmailTo: policy.notifyEmailTo ? '***' : ''
        }),
    agyCli: store.agyCliStatus || { available: false, reason: 'not_checked' },
    sync: {
      syncMode: cfg.syncMode,
      configured: Boolean(cfg.endpointUrl || cfg.sharedDir),
      serverVersion: Number((store.remoteCache && store.remoteCache.serverVersion) || 0),
      legacyKeyDisabled: isAdmin ? Boolean(store.remoteCache && store.remoteCache.legacyKeyDisabled) : false,
      usingDeviceCredential: Boolean(!isAdmin && cfg.deviceToken),
      // 普通已接入成员隐藏云端部署网址与 familyKey，仅管理员可见
      endpointUrl: isAdmin || !(cfg.endpointUrl || cfg.sharedDir) ? cfg.endpointUrl : '',
      familyKey: isAdmin || !(cfg.endpointUrl || cfg.sharedDir) ? cfg.familyKey : '',
      sharedDir: isAdmin || !(cfg.endpointUrl || cfg.sharedDir) ? cfg.sharedDir : '',
      unsyncedQueueCount: unsyncedCount,
      usingHmacAnonymization: Boolean(store.usingHmacIds),
      lastCloudSyncMs: store.lastCloudSyncMs || 0,
      lastSyncError: store.lastSyncError || ''
    },
    anchors: {
      source: anchorSource,
      officialQuota: officialQuota
        ? Object.assign({}, officialQuota, {
            buckets: (officialQuota.buckets || []).map((ob) => {
              const mapWin = {
                'gemini-5h': gemini5h,
                'gemini-weekly': geminiWeekly,
                '3p-5h': p35h,
                '3p-weekly': p3Weekly
              }[ob && ob.id];
              if (mapWin && mapWin.poolAudit && mapWin.poolAudit.officialRemainingPct !== null) {
                return Object.assign({}, ob, {
                  remainingPct: mapWin.poolAudit.officialRemainingPct,
                  usedPct: mapWin.poolAudit.officialUsedPct
                });
              }
              return ob;
            })
          })
        : null
    },
    buckets: {
      gemini5h,
      geminiWeekly,
      p35h,
      p3Weekly
    },
    analytics,
    antiCheat: {
      totalAlertCount:
        combinedAuditLogs.length + soloRateReport.alerts.length + allGhostIncidents.length,
      auditLogs: combinedAuditLogs.slice(0, 50),
      soloRates: soloRateReport,
      ghostIncidents: allGhostIncidents.slice(-8),
      suspectRanking,
      lastUploadedPayloadSample: store.lastUploadedPayloadSample || null
    },
    fiveHour: gemini5h,
    weekly: geminiWeekly,
    appsScriptCode:
      query.omitAppsScript || !isAdmin
        ? ''
        : buildPreboundAppsScriptForAdmin(getCachedAppsScriptCode(), cfg.adminKey)
  };

  state.guardStatus = evaluateQuotaGuard(state, '', '');
  return state;
}

/**
 * 极速本地热缓存读取 (< 10ms，mtimeMs 内存级缓存 + 零子进程 + 零网络阻塞，供侧边栏即点即查与 `/family` 指令使用)
 */
function getFastDashboardState(dataDir, query = {}) {
  const dir = ensureDir(resolveDataDir(dataDir));
  const cfgPath = path.join(dir, 'config.json');
  const storePath = path.join(dir, 'usage-store.json');
  const cfgMtime = statMtimeSafe(cfgPath);
  const storeMtime = statMtimeSafe(storePath);
  const cfg = loadConfig(dir, '', { fast: true });
  const liveAcct = detectLocalActiveAccount(cfg, null, {
    fast: true,
    transcriptPath: query.transcriptPath || '',
    hookPayload: query.hookPayload || null
  });
  const surfTag = query.transcriptPath ? inferSurfaceFromPath(query.transcriptPath).surface || 'any' : 'ui';

  const qKey = `${dir}|${surfTag}|${Number(query.fiveHourOffset || 0)}|${Number(query.weeklyOffset || 0)}|${
    query.displayMetric || ''
  }|${query.omitAppsScript ? 1 : 0}|${liveAcct.status}:${liveAcct.activeHashPrefix || ''}`;
  const nowMs = Date.now();
  const cachedState = MEM_STATE_CACHE.get(qKey);
  if (
    cachedState &&
    cachedState.cfgMtime === cfgMtime &&
    cachedState.storeMtime === storeMtime &&
    nowMs < cachedState.expiresMs
  ) {
    return cachedState.state;
  }

  const rawStore = readJsonCachedReadOnly(storePath, null);
  const store = rawStore
    ? Object.assign(
        {
          calibrationSamples: {},
          localEvents: {},
          excludedNonFamilySteps: {},
          syncedEventSigs: {},
          localAuditLogs: [],
          localSoloSamples: [],
          localQuotaHistory: [],
          remoteCache: {}
        },
        rawStore
      )
    : loadLocalStore(dir).store;

  const state = buildFullDashboardState(cfg, store, Object.assign({}, query, { _liveAcct: liveAcct }));
  if (MEM_STATE_CACHE.size > 32) MEM_STATE_CACHE.clear();
  MEM_STATE_CACHE.set(qKey, {
    cfgMtime,
    storeMtime,
    expiresMs: nowMs + 8000,
    state
  });
  return state;
}

function buildPreboundAppsScriptForAdmin(rawScriptText, adminKey) {
  const txt = String(rawScriptText || '');
  if (!txt || !adminKey) return txt;
  const adminHash = crypto.createHash('sha256').update(String(adminKey).trim(), 'utf8').digest('hex');
  return txt.replace(
    /var PREBOUND_ADMIN_KEY_HASH = '';/,
    `var PREBOUND_ADMIN_KEY_HASH = '${adminHash}';`
  );
}

function formatMarkdownSummary(state, options = {}) {
  const lines = [];
  const modeMap = {
    notify_only: '🔔 仅提醒告警（不拦截对话）',
    manual_lock: '🔒 仅拦截手动锁定成员',
    auto_lock: `🛡️ 超额自动熔断 (Gemini 5h/周: ${state.policy.maxGemini5hPoolPct}%/${state.policy.maxGeminiWeeklyPoolPct}% · Claude第三方 5h/周: ${state.policy.max3p5hPoolPct}%/${state.policy.max3pWeeklyPoolPct}%)`
  };
  const syncAgeSec = state.sync.lastCloudSyncMs
    ? Math.max(0, Math.round((Date.now() - state.sync.lastCloudSyncMs) / 1000))
    : null;

  lines.push(
    `### 🏠 AGY 家庭用量面板 (v${CLIENT_VERSION}${
      options.zeroTokenTag ? ' · ⚡ 0-Token 即时查询' : ''
    })`
  );
  lines.push(
    `- **当前成员**: \`${state.self.emailConfirmed ? state.self.memberEmail : state.self.memberName}\` ${
      state.self.isAdmin ? '*(🔑 管理员)*' : ''
    } | **配额模式**: ${modeMap[state.policy.guardMode] || modeMap.notify_only}${
      syncAgeSec !== null ? ` | **数据同步**: ${syncAgeSec < 60 ? `${syncAgeSec}秒前` : `${Math.round(syncAgeSec / 60)}分钟前`}` : ''
    }`
  );

  if (state.self && state.self.accountSwitch) {
    const asw = state.self.accountSwitch;
    if (asw.isNonFamilyExempt) {
      const modeDesc =
        asw.status === 'api_key'
          ? `自费 API Key / Vertex AI 模式 (${asw.localMaskedAccount || 'API Key'})`
          : `非家庭组 Google 账号 (${asw.localMaskedAccount || '其他账号'})`;
      lines.push(
        `- **⏸️ 切号自动免计生效中**: 检测到本机当前登录 **${modeDesc}**，新对话步骤**自动不计入家庭共享池**且**免受家庭限额拦截**（近7天已自动免计 **${asw.excluded7dSteps}** 步 / ${formatCompactNumber(
          asw.excluded7dTokens
        )} Token / 等效 ${asw.excluded7dUsdText}）`
      );
    } else if (asw.status === 'verified' && asw.excluded7dSteps > 0) {
      lines.push(
        `- **✅ 账号核验**: 当前登录家庭组绑定账号生效中（近7天非家庭号切号期间已独立隔离免计 **${asw.excluded7dSteps}** 步 / ${asw.excluded7dUsdText}）`
      );
    }
  }

  if (state.guardStatus && state.guardStatus.blocked) {
    lines.push(`- **⚠️ 本机当前状态**: ${state.guardStatus.userMessage}`);
  }
  if (state.antiCheat && state.antiCheat.totalAlertCount > 0) {
    lines.push(
      `- **🚨 防作弊审计提醒**: 当前共有 **${state.antiCheat.totalAlertCount}** 条异常审计记录（可在左侧栏「AGY 家庭用量面板 -> 🔍 审计」查看详情）`
    );
  }
  lines.push('');

  const bucketList = [
    state.buckets.gemini5h,
    state.buckets.geminiWeekly,
    state.buckets.p35h,
    state.buckets.p3Weekly
  ];

  for (const win of bucketList) {
    if (win.poolName === '3p' && win.totals.invocations === 0 && win.poolAudit.officialUsedPct === null) {
      lines.push(`#### ${win.label}：本周期暂无消耗 ($0.00)`);
      lines.push('');
      continue;
    }
    const audit = win.poolAudit;
    lines.push(
      `#### ${win.label}（距重置: ${win.remainingText} · 100%整池基准: $${audit.pool100Usd}${
        audit.isMedianCalibrated ? ' [已自动校准]' : ''
      }）`
    );
    if (audit.officialUsedPct !== null) {
      lines.push(
        `- **官方剩余**: **${audit.officialRemainingPct}%**（官方已用 **${audit.officialUsedPct}%** · 插件全组合计 **${audit.monitoredPoolPct}%** / ${win.totals.usdText}）`
      );
      if (audit.hasGhostAlert) {
        lines.push(
          `  - 🚨 **隐形消耗告警 (阈值 ${state.policy.ghostAlertThresholdPct}%)**: 全组在线设备已同步，仍存在约 **${audit.ghostPoolPct}%** (~$${audit.ghostEstimatedUsd}) 未上报缺口！`
        );
      } else if (audit.hasPendingSyncGap) {
        lines.push(
          `  - 🔄 **待设备同步/补传核对**: 暂差约 **${audit.ghostPoolPct}%** (~$${audit.ghostEstimatedUsd})（${(audit.pendingSyncReasons || []).join('；')}）`
        );
      }
    }
    lines.push('');
    lines.push(
      `| 席位 | 成员 (在线/总设备) | 占当期已用% | 占100%总池% (上限) | API 等效金额 | 有效 Token | 状态 |`
    );
    lines.push(`| :--- | :--- | :---: | :---: | ---: | ---: | :---: |`);
    win.members.forEach((m, idx) => {
      const meTag = m.isCurrentUser ? ' *(我)*' : '';
      const devStr = `(${m.onlineDeviceCount}/${m.deviceCount}台)`;
      const st = m.isExempt
        ? '🛡️免熔断'
        : m.isManuallyLocked
        ? '🔒手动锁定'
        : m.isOverPoolCap
        ? '⛔已熔断'
        : m.isOverCapRaw
        ? '⚠️超额提醒'
        : m.deviceCount === 0
        ? '⚠️未装插件'
        : '正常';
      const rawDisp = String(m.displayName || m.memberName || `成员${idx + 1}`).trim();
      const safeLabel = m.isCurrentUser
        ? rawDisp
        : rawDisp.includes('@')
        ? rawDisp.split('@')[0]
        : rawDisp;
      lines.push(
        `| ${idx + 1} | \`${safeLabel}\` ${devStr}${meTag} | **${m.percentageText}** | **${
          m.poolShareText
        }** / ${m.poolCapPct}% | **${m.usdText}** | ${formatCompactNumber(m.effectiveTokens)} | ${st} |`
      );
    });
    lines.push('');
  }

  if (options.show7d && state.analytics && Array.isArray(state.analytics.daily7d)) {
    lines.push(`#### 📈 近 7 天全组每日消耗趋势`);
    lines.push(`| 日期 | 星期 | 全组 API 等效金额 | Gemini 池 | Claude/3p 池 | 有效 Token | 调用次数 |`);
    lines.push(`| :--- | :---: | ---: | ---: | ---: | ---: | ---: |`);
    for (const d of state.analytics.daily7d) {
      lines.push(
        `| ${d.dateKey} | ${d.weekdayZh} | **${formatUsd(d.totalUsd)}** | ${formatUsd(
          d.geminiUsd
        )} | ${formatUsd(d.p3Usd)} | ${formatCompactNumber(d.totalTokens)} | ${d.invocations} |`
      );
    }
    lines.push('');
  }

  lines.push(
    `> 💡 **快捷指令（0 Token 消耗）**：\`/family\` 查看实时看板 · \`/family 7d\` 附带7天趋势 · \`/family sync\` 立即强制云同步 · \`/family audit\` 隐私透明自查`
  );
  return lines.join('\n');
}

function formatAuditTransparencyMarkdown(state) {
  const sample = state.antiCheat && state.antiCheat.lastUploadedPayloadSample;
  const lines = [];
  lines.push(`### 🔒 家庭组插件隐私与安全透明自查 (\`/family audit\` · 0-Token)`);
  lines.push(
    `- **本地采集边界**: 本插件按字节偏移增量只读解析本地会话日志 (\`transcript_full.jsonl\`) 中的步骤 Token 计数与模型标识，不上传聊天提问 (Prompt)、AI 回复、代码正文或工作区文件路径；仅只读提取宿主登录状态记录中的邮箱字段做 \`SHA-256\` 切号免计比对，不提取、不存储或上传任何 OAuth 令牌。`
  );
  lines.push(
    `- **单向脱敏机制**: 本地会话 UUID 在离开本机前均通过本机独有随机密钥进行 \`HMAC-SHA256\` 单向散列（形如 \`h_a1b2c3d4e5f607:3\`），超过 48 小时的记录进一步聚合为 15 分钟无会话时间桶（形如 \`b15_1796800800_model\`）。`
  );
  lines.push('');
  if (sample) {
    lines.push(`#### 最近一次实际发送至家庭组云端 (${sample.endpointHost}) 的请求结构样本`);
    lines.push(`*采集时间: ${sample.capturedAt}*`);
    lines.push('```json');
    lines.push(JSON.stringify(sample.payloadPreview, null, 2));
    lines.push('```');
    lines.push(
      `> 元组说明：\`[0:脱敏步骤ID或15m时间桶, 1:秒级时间戳, 2:模型名, 3:输入Token, 4:缓存读取Token, 5:输出Token, 6:缓存写入Token, 7:调用次数, 8:哈希设备标识]\``
    );
  } else {
    lines.push(`> 当前尚未产生云端同步记录。执行 \`/family sync\` 后可再次运行 \`/family audit\` 查看实际上传报文样本。`);
  }
  return lines.join('\n');
}

/**
 * v5.0.0 零泄露模型隔离：当大模型调用 open_family_usage 时，从返回给宿主模型的 structuredContent 中剥离所有凭据、部署地址、配对码与非本人完整邮箱，
 * 前端 iframe 则通过 visibility: ['app'] 专属通道拉取完整状态（杜绝敏感密钥进入 AI 模型上下文或聊天日志）。
 */
function redactStateForModelToolResult(state) {
  if (!state || typeof state !== 'object') return state;
  const selfEmailLower = String(
    (state.self && (state.self.memberEmail || state.self.memberId)) || ''
  )
    .trim()
    .toLowerCase();

  // 建立非本人邮箱 -> 显示昵称 / seat_N 映射表，以及全员设备主机名集合
  const emailAliasMap = new Map();
  const knownHostnames = new Set();
  if (state.self && state.self.hostname) knownHostnames.add(String(state.self.hostname));

  if (Array.isArray(state.roster)) {
    state.roster.forEach((r, idx) => {
      const em = String((r && r.email) || '').trim().toLowerCase();
      const rawNick = String((r && r.displayName) || '').trim();
      const safeNick = rawNick && !rawNick.includes('@') ? rawNick : `seat_${idx + 1}`;
      if (em && em !== selfEmailLower) {
        emailAliasMap.set(em, safeNick);
      }
      if (Array.isArray(r && r.devices)) {
        for (const d of r.devices) {
          if (d && d.hostname && d.hostname !== 'device') knownHostnames.add(String(d.hostname));
        }
      }
    });
  }

  const scrubEm = (em, fallbackSeat = '') => {
    const s = String(em || '').trim();
    if (!s) return s;
    const low = s.toLowerCase();
    if (selfEmailLower && low === selfEmailLower) return s;
    if (emailAliasMap.has(low)) return emailAliasMap.get(low);
    if (s.includes('@')) return fallbackSeat || s.split('@')[0];
    return s;
  };

  const scrubMemberRow = (m, idx) => {
    if (!m || typeof m !== 'object') return m;
    const isMe = Boolean(
      m.isCurrentUser ||
        (selfEmailLower &&
          (String(m.memberEmail || '').toLowerCase() === selfEmailLower ||
            String(m.memberId || '').toLowerCase() === selfEmailLower))
    );
    const seatAlias = `seat_${idx + 1}`;
    const safeNick = isMe
      ? m.displayName || m.memberName
      : scrubEm(m.displayName && !String(m.displayName).includes('@') ? m.displayName : m.memberEmail || m.memberId || m.memberName, seatAlias);
    if (Array.isArray(m.devices)) {
      for (const d of m.devices) {
        if (d && d.hostname) knownHostnames.add(String(d.hostname));
      }
    }
    return Object.assign({}, m, {
      memberId: isMe ? m.memberId : seatAlias,
      memberEmail: isMe ? m.memberEmail : '',
      email: isMe ? m.email || m.memberEmail : '',
      memberName: safeNick,
      displayName: safeNick,
      devices: isMe
        ? (Array.isArray(m.devices) ? m.devices.map((d) => ({ hostname: 'my-device', online: Boolean(d && d.online) })) : [])
        : []
    });
  };

  const scrubBucket = (win) => {
    if (!win || typeof win !== 'object') return win;
    return Object.assign({}, win, {
      members: Array.isArray(win.members) ? win.members.map(scrubMemberRow) : []
    });
  };

  const scrubbedBuckets = {};
  if (state.buckets && typeof state.buckets === 'object') {
    for (const [bk, bv] of Object.entries(state.buckets)) {
      scrubbedBuckets[bk] = scrubBucket(bv);
    }
  }

  let scrubbedAnalytics = state.analytics;
  if (state.analytics && typeof state.analytics === 'object') {
    const scrubByMemberMap = (bm) => {
      if (!bm || typeof bm !== 'object') return bm;
      const next = {};
      for (const [mk, mv] of Object.entries(bm)) {
        const safeKey = scrubEm(mk);
        next[safeKey] = (next[safeKey] || 0) + Number(mv || 0);
      }
      return next;
    };
    scrubbedAnalytics = Object.assign({}, state.analytics, {
      memberPalette: Array.isArray(state.analytics.memberPalette)
        ? state.analytics.memberPalette.map((p, idx) =>
            Object.assign({}, p, {
              memberId: scrubEm(p.memberId, `seat_${idx + 1}`),
              email: '',
              displayName: scrubEm(p.displayName || p.memberId, `seat_${idx + 1}`)
            })
          )
        : [],
      daily7d: Array.isArray(state.analytics.daily7d)
        ? state.analytics.daily7d.map((d) =>
            Object.assign({}, d, {
              byMember: scrubByMemberMap(d.byMember),
              byMemberTokens: scrubByMemberMap(d.byMemberTokens)
            })
          )
        : [],
      hourly24: Array.isArray(state.analytics.hourly24)
        ? state.analytics.hourly24.map((h) =>
            Object.assign({}, h, {
              byMember: scrubByMemberMap(h.byMember),
              byMemberTokens: scrubByMemberMap(h.byMemberTokens)
            })
          )
        : []
    });
  }

  const baseRedacted = Object.assign({}, state, {
    appsScriptCode: '',
    self: Object.assign({}, state.self || {}, {
      deviceSlug: '',
      hostname: 'my-device',
      adminKeyPreview: '',
      enrollCode: ''
    }),
    adminInfo: Object.assign({}, state.adminInfo || {}, {
      adminEmail: scrubEm(state.adminInfo && state.adminInfo.adminEmail, 'admin'),
      legacyPlainBackupFiles: [],
      legacyPlainBackupCount: 0
    }),
    sync: Object.assign({}, state.sync || {}, {
      endpointUrl: '',
      familyKey: '',
      sharedDir: ''
    }),
    anchors: Object.assign({}, state.anchors || {}, {
      updatedBy: scrubEm(state.anchors && state.anchors.updatedBy, 'admin'),
      officialQuota:
        state.anchors && state.anchors.officialQuota
          ? Object.assign({}, state.anchors.officialQuota, {
              capturedBy: scrubEm(state.anchors.officialQuota.capturedBy, 'admin')
            })
          : null
    }),
    policy: Object.assign({}, state.policy || {}, {
      webhookUrl: state.policy && state.policy.webhookUrl ? '***' : '',
      webhookTelegramChatId: '',
      notifyEmailTo: state.policy && state.policy.notifyEmailTo ? '***' : '',
      updatedBy: scrubEm(state.policy && state.policy.updatedBy, 'admin'),
      manualLockedEmails: Array.isArray(state.policy && state.policy.manualLockedEmails)
        ? state.policy.manualLockedEmails.map((e) => scrubEm(e))
        : [],
      exemptEmails: Array.isArray(state.policy && state.policy.exemptEmails)
        ? state.policy.exemptEmails.map((e) => scrubEm(e))
        : []
    }),
    roster: Array.isArray(state.roster)
      ? state.roster.map((r, idx) => {
          const isMeRoster = Boolean(
            selfEmailLower && String((r && r.email) || '').trim().toLowerCase() === selfEmailLower
          );
          return Object.assign({}, r, {
            email: scrubEm(r.email, `seat_${idx + 1}`),
            displayName: scrubEm(r.displayName || r.email, `seat_${idx + 1}`),
            enrollCode: '',
            pairingToken: '',
            devices: isMeRoster
              ? (Array.isArray(r.devices) ? r.devices.map((d) => ({ hostname: 'my-device', online: Boolean(d && d.online) })) : [])
              : []
          });
        })
      : [],
    rosterMap: {},
    buckets: scrubbedBuckets,
    fiveHour: scrubbedBuckets.gemini5h || scrubBucket(state.fiveHour),
    weekly: scrubbedBuckets.geminiWeekly || scrubBucket(state.weekly),
    analytics: scrubbedAnalytics,
    antiCheat: Object.assign({}, state.antiCheat || {}, {
      auditLogs: [],
      soloRates: { rows: [], alerts: [] },
      ghostIncidents: [],
      suspectRanking: [],
      lastUploadedPayloadSample: null
    })
  });

  // 终极深度递归兜底扫描：确保任意嵌套键名或字符串值中不残留任何非本人的邮箱地址或已知设备主机名
  const emailRegex = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  const deepScrubValue = (val) => {
    if (typeof val === 'string') {
      let out = val.replace(emailRegex, (matched) => {
        if (selfEmailLower && matched.toLowerCase() === selfEmailLower) return matched;
        return scrubEm(matched);
      });
      for (const hn of knownHostnames) {
        if (hn && hn.length >= 3 && hn !== 'device' && hn !== 'my-device' && out.includes(hn)) {
          out = out.split(hn).join('device');
        }
      }
      return out;
    }
    if (Array.isArray(val)) return val.map(deepScrubValue);
    if (val && typeof val === 'object') {
      const nextObj = {};
      for (const [k, v] of Object.entries(val)) {
        const cleanKey = k.includes('@') ? scrubEm(k) : k;
        nextObj[cleanKey] = deepScrubValue(v);
      }
      return nextObj;
    }
    return val;
  };

  return deepScrubValue(baseRedacted);
}

async function handleDynamicAppAction(dataDir, actionName, payload = {}, internalTestOpts = null) {
  const act = String(actionName || '').trim();
  if (act === 'pair_carpool_token') {
    // 安全隔离：严禁从前端/MCP payload 透传任何内部选项（防止覆盖 officialPublicKeyPemOverride 等验签参数）
    const safePairOpts = {};
    if (internalTestOpts && typeof internalTestOpts === 'object') {
      if (internalTestOpts.preservePrePairingHistory !== undefined) {
        safePairOpts.preservePrePairingHistory = Boolean(internalTestOpts.preservePrePairingHistory);
      }
      if (internalTestOpts.scanLocal !== undefined) {
        safePairOpts.scanLocal = Boolean(internalTestOpts.scanLocal);
      }
      if (internalTestOpts.pollAgyCli !== undefined) {
        safePairOpts.pollAgyCli = Boolean(internalTestOpts.pollAgyCli);
      }
    }
    const res = await pairWithCarpoolToken(
      dataDir,
      payload && payload.pairingToken,
      safePairOpts
    );
    const boundName =
      res.cfg.displayName || res.cfg.memberEmail || res.decoded.enrollCode || '成员席位';
    if (res.syncError && res.acquiredDeviceToken) {
      return {
        state: res.state,
        isError: true,
        message: `⚠️ 已成功绑定席位 (${boundName}) 并保存本机独立凭证，但历史记录分批上传中途中断: ${res.syncError}（请点击右上角「🔄 同步」自动续传剩余记录，无需重新粘贴配对码）`
      };
    }
    const isRejectedInvite = Boolean(res.syncError && /已被使用|已重置|已失效|无效|暂停|关闭旧版/.test(res.syncError));
    return {
      state: res.state,
      isError: Boolean(res.syncError),
      message: res.syncError
        ? isRejectedInvite
          ? `❌ 配对失败（已回滚保留本机原状态）：${res.syncError}`
          : `⚠️ 连接家庭组云端失败（已安全回滚保留本机原状态）: ${res.syncError}。若重试提示配对码已被使用，请联系管理员在「👥 成员」点 🔄 重新生成。`
        : `🎉 已成功加入家庭组！已自动换发本机独立设备凭证并绑定成员席位：${boundName}`
    };
  }
  if (act === 'purge_legacy_plain_backups') {
    if (!payload || payload.confirmPurge !== true) {
      throw new Error('请先确认已保存新版 AGYADM2-... 加密恢复码后再执行清理');
    }
    if (!Array.isArray(payload.confirmedFiles) || payload.confirmedFiles.length === 0) {
      return {
        state: getFastDashboardState(dataDir, { omitAppsScript: true }),
        isError: false,
        message: 'ℹ️ 未提供待清理的旧版明文备份文件名清单，未删除任何文件。'
      };
    }
    const removed = purgeLegacyPlainAdminBackups(dataDir, payload.confirmedFiles);
    MEM_STATE_CACHE.clear();
    const state = getFastDashboardState(dataDir, { omitAppsScript: true });
    return {
      state,
      isError: false,
      message: `🧹 已安全擦除并删除本机 ${removed} 份旧版明文备份文件 (*.backup.json)。`
    };
  }
  if (act === 'leave_family_group') {
    const state = leaveFamilyGroup(dataDir, {
      confirmAdminReset: Boolean(payload && payload.confirmAdminReset),
      backupPassphrase: (payload && payload.backupPassphrase) || '',
      skipAutoBackup: Boolean(payload && payload.skipAutoBackup)
    });
    const bakNote = state._adminBackupPath
      ? `（已生成 AES-256-GCM 口令加密备份：${state._adminBackupPath}）`
      : '';
    return {
      state,
      openDrawer: '',
      isError: false,
      message: `🚪 已退出当前家庭组并清空旧组本地历史记录与连接凭据${bakNote}。`
    };
  }
  if (act === 'export_admin_recovery') {
    const recoveryCode = exportAdminRecoveryCode(dataDir, payload && payload.passphrase);
    const state = getFastDashboardState(dataDir, {});
    return {
      state,
      recoveryCode,
      isError: false,
      message: '🔑 已生成 AES-256-GCM 口令加密的管理员恢复码（AGYADM2-...），请将恢复码与口令分开妥善保管！'
    };
  }
  if (act === 'restore_admin_recovery') {
    const res = await restoreAdminRecoveryCode(
      dataDir,
      payload && payload.recoveryCode,
      payload && payload.passphrase
    );
    return {
      state: res.state,
      openDrawer: '',
      isError: Boolean(res.syncError),
      message: res.syncError
        ? `⚠️ 管理员密钥已恢复，但连接云端时出现提示: ${res.syncError}`
        : '🎉 已成功解密并恢复家庭组管理员身份与云端连接！'
    };
  }
  if (act === 'init_owner_role') {
    initOwnerCarpoolRole(dataDir);
    const state = getFastDashboardState(dataDir, {});
    return {
      state,
      openDrawer: 'deploy',
      isError: false,
      message: '🔑 已为您生成独立家庭组管理员密钥，请按向导配置您自己的 Google Drive 云端脚本网址！'
    };
  }
  if (act === 'reset_onboarding_role') {
    resetOnboardingRole(dataDir);
    const state = getFastDashboardState(dataDir, {});
    return {
      state,
      openDrawer: '',
      isError: false,
      message: '已返回身份选择页，您可以粘贴管理员发给您的 AGYCAR-... 配对码加入家庭组。'
    };
  }
  if (act === 'publish_ota') {
    const res = await publishOtaRelease(dataDir, {
      releaseNotes: payload && payload.releaseNotes ? String(payload.releaseNotes) : undefined
    });
    const state = getFastDashboardState(dataDir, {});
    return {
      state,
      isError: false,
      message: `🚀 已向本组云端同步官方签名版 v${res.latestOta.version} 更新包 (${res.sizeKB} KB)！在线家庭组成员将在 5 分钟后台同步时自动验签升级。`
    };
  }
  if (act === 'save_deploy_settings') {
    const preCfg = loadConfig(dataDir);
    const wasConfigured = Boolean(preCfg.endpointUrl || preCfg.sharedDir);
    const patch = {};
    if (payload.ownerEmail !== undefined && String(payload.ownerEmail || '').trim()) {
      const cleanOwnerEm = String(payload.ownerEmail || '').trim().toLowerCase();
      if (!isValidEmail(cleanOwnerEm)) {
        return {
          state: getFastDashboardState(dataDir, {}),
          isError: true,
          message: '⚠️ 请填写有效的管理员 Google 邮箱地址（例如 yourname@gmail.com）'
        };
      }
      patch.memberEmail = cleanOwnerEm;
    }
    if (payload.endpointUrl !== undefined) {
      const cleanEp = String(payload.endpointUrl || '').trim();
      if (cleanEp) {
        try {
          patch.endpointUrl = validateSafeCloudEndpointUrl(cleanEp);
        } catch (epErr) {
          return {
            state: getFastDashboardState(dataDir, {}),
            isError: true,
            message: `⚠️ ${epErr && epErr.message ? epErr.message : String(epErr)}`
          };
        }
      } else {
        patch.endpointUrl = '';
      }
      patch.syncMode = patch.endpointUrl ? 'cloud_webhook' : 'local_only';
    }
    if (payload.familyKey !== undefined && String(payload.familyKey || '').trim()) {
      patch.familyKey = String(payload.familyKey).trim();
    }
    if (payload.quotaCliPath !== undefined) {
      patch.quotaCliPath = String(payload.quotaCliPath || '').trim();
    }
    if (payload.hideHostname !== undefined) {
      patch.hideHostname = Boolean(payload.hideHostname);
    }
    const hasDeployPolicyPatch =
      preCfg.adminKey &&
      (payload.allowMemberCliQuotaFallback !== undefined ||
        payload.privacyHashMode !== undefined ||
        payload.hostedClientMode !== undefined);
    if (hasDeployPolicyPatch) {
      const nextPol = Object.assign({}, preCfg.policy);
      if (payload.allowMemberCliQuotaFallback !== undefined) {
        nextPol.allowMemberCliQuotaFallback = Boolean(payload.allowMemberCliQuotaFallback);
      }
      if (payload.privacyHashMode !== undefined) {
        nextPol.privacyHashMode = Boolean(payload.privacyHashMode);
      }
      if (payload.hostedClientMode !== undefined) {
        nextPol.hostedClientMode = payload.hostedClientMode === 'verified_only' ? 'verified_only' : 'trust_count';
      }
      patch.policy = nextPol;
    }
    if (preCfg.adminKey && payload.upstreamRepo !== undefined) {
      const rawRepo = String(payload.upstreamRepo || '').trim();
      if (rawRepo && !normalizeUpstreamSpec(rawRepo).configured) {
        return {
          state: getFastDashboardState(dataDir, {}),
          isError: true,
          message: '⚠️ GitHub 仓库格式不正确，请填写形如 用户名/仓库名 或 https://github.com/用户名/仓库名'
        };
      }
      patch.upstreamRepo = rawRepo;
    }
    const updatedCfg = saveLocalConfig(dataDir, patch);
    let syncError = '';
    if (updatedCfg.endpointUrl || updatedCfg.sharedDir) {
      const res = await syncAll(dataDir, {
        action: !wasConfigured && updatedCfg.adminKey ? 'claim_admin' : 'sync',
        bootstrapSecret: payload.bootstrapSecret ? String(payload.bootstrapSecret).trim() : undefined,
        policy: hasDeployPolicyPatch ? updatedCfg.policy : undefined,
        scanLocal: true,
        forceUpstreamCheck: Boolean(updatedCfg.upstream && updatedCfg.upstream.configured)
      });
      syncError = res.syncError || '';
    } else if (updatedCfg.adminKey && updatedCfg.upstream && updatedCfg.upstream.configured) {
      try {
        await checkUpstreamGithubUpdate(dataDir, { timeoutMs: 8000 });
      } catch (_) {}
    } else if (payload.upstreamRepo === '') {
      const { storePath, store } = loadLocalStore(dataDir);
      store.upstreamStatus = null;
      writeJsonAtomic(storePath, store);
    }
    const state = getFastDashboardState(dataDir, {});
    const hasUp = Boolean(state.upstream && state.upstream.hasUpdate);
    const firstTimeCreatedGroup = Boolean(!wasConfigured && (updatedCfg.endpointUrl || updatedCfg.sharedDir) && !syncError);
    return {
      state,
      openDrawer: firstTimeCreatedGroup ? 'roster' : undefined,
      isError: Boolean(syncError),
      message: syncError
        ? `⚠️ 云同步提示: ${syncError}`
        : firstTimeCreatedGroup
        ? '🎉 家庭组云端创建成功！已连通 Google Drive 并绑定管理员席位，现在可添加家庭成员并复制一次性配对码！'
        : hasUp
        ? `✅ 配置已保存 · 发现新版本 v${state.upstream.remoteVersion}，点击顶栏红点按钮即可一键更新`
        : '✅ 云端同步配置已保存'
    };
  }
  if (act === 'save_upstream_config') {
    const preCfg = loadConfig(dataDir);
    if (!preCfg.adminKey) {
      return { state: getFastDashboardState(dataDir, {}), isError: true, message: '🔒 仅家庭组管理员可配置上游仓库' };
    }
    const rawRepo = String(payload.upstreamRepo || '').trim();
    const rawBranch = String(payload.upstreamBranch || 'main').trim() || 'main';
    const nextSpec = normalizeUpstreamSpec(rawRepo, rawBranch);
    if (rawRepo && !nextSpec.configured) {
      return {
        state: getFastDashboardState(dataDir, {}),
        isError: true,
        message: '⚠️ 仓库格式不正确，请填写形如 用户名/仓库名 或 https://github.com/用户名/仓库名'
      };
    }
    const cfgPatch = { upstreamRepo: rawRepo, upstreamBranch: rawBranch };
    saveLocalConfig(dataDir, cfgPatch);
    if (!rawRepo) {
      return {
        state: getFastDashboardState(dataDir, {}),
        isError: false,
        message: '✅ 已清空上游 GitHub 更新源配置'
      };
    }
    try {
      const chk = await checkUpstreamGithubUpdate(dataDir, { timeoutMs: 12000 });
      const state = getFastDashboardState(dataDir, {});
      return {
        state,
        isError: false,
        message: chk.hasUpdate
          ? `🆕 已保存上游源并发现新版本 v${chk.remoteVersion}（当前 v${chk.localVersion}），可一键更新并同步全组！`
          : `✅ 已连接上游仓库 ${chk.displayLabel}（当前 v${chk.localVersion} 已是最新）`
      };
    } catch (e) {
      return {
        state: getFastDashboardState(dataDir, {}),
        isError: false,
        message: `💾 已保存上游仓库地址（暂未读取到远端版本: ${e && e.message ? e.message : String(e)}）`
      };
    }
  }
  if (act === 'check_upstream_ota') {
    const chk = await checkUpstreamGithubUpdate(dataDir, {
      upstreamRepo: payload.upstreamRepo,
      upstreamBranch: payload.upstreamBranch
    });
    const state = getFastDashboardState(dataDir, {});
    return {
      state,
      isError: false,
      message: chk.hasUpdate
        ? `🆕 发现 GitHub 官方新版 v${chk.remoteVersion}（本机 v${chk.localVersion}）！点击顶栏更新按钮即可一键升级并同步全组。`
        : `✅ 当前已是最新版本 (v${chk.localVersion})，与上游 ${chk.displayLabel} 保持一致`
    };
  }
  if (act === 'pull_upstream_ota') {
    const res = await pullUpstreamGithubAndRelay(dataDir, {
      upstreamRepo: payload.upstreamRepo,
      relayToFamily: Boolean(payload.relayToFamily)
    });
    const state = getFastDashboardState(dataDir, {});
    let msg = '';
    if (res.applied) {
      msg = res.relayedToFamily
        ? `🎉 已从 GitHub 拉取官方签名版 v${res.toVersion} (${res.updatedFilesCount} 个文件)，并已同步至本组云端 (${res.relaySizeKB} KB)！`
        : res.relayError
        ? `✅ 本机已升级至官方签名版 v${res.toVersion}（本组云端同步提示: ${res.relayError}）`
        : `✅ 本机已从 GitHub 升级至官方签名版 v${res.toVersion}（未同步其他设备）！`;
    } else {
      msg = res.relayedToFamily
        ? `✅ 本机已是最新 v${res.toVersion}，并已同步至本组云端 (${res.relaySizeKB} KB)！`
        : `✅ 本机当前已是最新 v${res.toVersion}，与 GitHub 发布版本一致`;
    }
    return {
      state,
      isError: false,
      message: msg
    };
  }

  if (act === 'push_briefing') {
    let cfg = loadConfig(dataDir);
    if (cfg.adminKey && (payload.webhookUrl || payload.webhookTelegramChatId)) {
      const patchPol = {};
      if (payload.webhookUrl && payload.webhookUrl !== '***') {
        patchPol.webhookUrl = normalizeWebhookUrlSmart(payload.webhookUrl);
      }
      if (payload.webhookTelegramChatId !== undefined) {
        patchPol.webhookTelegramChatId = String(payload.webhookTelegramChatId || '').trim();
      }
      if (Object.keys(patchPol).length > 0) {
        cfg = saveLocalConfig(dataDir, { policy: patchPol });
      }
    }
    let state = getFastDashboardState(dataDir, {});
    const text = formatTelegramBriefingText(state);
    const telegramHtml = formatTelegramBriefingHtml(state);
    const res = await pushWebhookMessageDirect(cfg, '', text, {
      webhookUrl: payload && payload.webhookUrl,
      webhookTelegramChatId: payload && payload.webhookTelegramChatId,
      telegramHtml,
      dataDir
    });
    try {
      const { store, storePath } = loadLocalStore(dataDir);
      store.lastAutoBriefingMs = Date.now();
      store.lastAutoBriefingAttemptMs = 0;
      writeJsonAtomic(storePath, store);
    } catch (_) {}
    if (res.migratedChatId) {
      state = getFastDashboardState(dataDir, {});
    }
    return {
      state,
      isError: false,
      message: res.migratedChatId
        ? `✈️ 已推送至 Telegram 超级群（已自动更新保存升级后的 chat_id: ${res.migratedChatId}）`
        : res.isTelegram
        ? '✈️ 已一键推送家庭组实时额度简报至 Telegram 机器人！'
        : '📨 已一键推送家庭组实时额度简报至群机器人！'
    };
  }
  if (act === 'update_policy_v45') {
    const preCfg = loadConfig(dataDir);
    if (!preCfg.adminKey) {
      return {
        state: getFastDashboardState(dataDir, {}),
        isError: true,
        message: '🔒 权限拒绝：仅管理员可修改策略'
      };
    }
    const polPatch = Object.assign({}, payload || {});
    if (polPatch.webhookUrl && polPatch.webhookUrl !== '***') {
      polPatch.webhookUrl = normalizeWebhookUrlSmart(polPatch.webhookUrl);
    }
    if (polPatch.lockAllBaselines !== undefined) {
      const flag = Boolean(polPatch.lockAllBaselines);
      const calMap = (preCfg.policy && preCfg.policy.calibratedBuckets) || {};
      const shouldLock = (id, newV, curV, defV) => {
        if (!flag) return false;
        const v = Number(newV !== undefined ? newV : curV);
        if (calMap[id]) return true;
        return Number.isFinite(v) && Math.abs(v - defV) >= 0.005;
      };
      polPatch.lockedBaselines = {
        'gemini-5h': shouldLock('gemini-5h', polPatch.gemini5hPool100Usd, preCfg.policy.gemini5hPool100Usd, 200),
        'gemini-weekly': shouldLock('gemini-weekly', polPatch.geminiWeeklyPool100Usd, preCfg.policy.geminiWeeklyPool100Usd, 800),
        '3p-5h': shouldLock('3p-5h', polPatch.p35hPool100Usd, preCfg.policy.p35hPool100Usd, 50),
        '3p-weekly': shouldLock('3p-weekly', polPatch.p3WeeklyPool100Usd, preCfg.policy.p3WeeklyPool100Usd, 100)
      };
      delete polPatch.lockAllBaselines;
    }
    const updatedCfg = saveLocalConfig(dataDir, {
      policy: Object.assign({}, polPatch, {
        updatedAt: new Date().toISOString(),
        updatedBy: preCfg.memberEmail || preCfg.memberName
      })
    });
    const { cfg, store, syncError } = await syncAll(dataDir, {
      action: 'update_policy',
      scanLocal: false,
      pollAgyCli: false,
      policy: updatedCfg.policy
    });
    const state = buildFullDashboardState(cfg, store, {});
    return {
      state,
      isError: Boolean(syncError),
      message: syncError ? `⚠️ 云端同步提示: ${syncError}` : '✅ 配额守卫与 Telegram 推送策略已保存并同步全组！'
    };
  }
  if (act === 'toggle_hide_hostname') {
    const preCfg = loadConfig(dataDir);
    const nextHide = payload && payload.hideHostname !== undefined ? Boolean(payload.hideHostname) : !preCfg.hideHostname;
    saveLocalConfig(dataDir, { hideHostname: nextHide });
    MEM_STATE_CACHE.clear();
    if (preCfg.endpointUrl || preCfg.sharedDir) {
      await syncAll(dataDir, { action: 'heartbeat', scanLocal: false, pollAgyCli: false });
    }
    return {
      state: getFastDashboardState(dataDir, {}),
      isError: false,
      message: nextHide
        ? '🕵️ 已开启本机主机名匿名保护（仅向云端上报 PC-xxxx 匿名设备号）'
        : '💻 已恢复上报本机真实主机名'
    };
  }
  if (act === 'bind_local_privacy_email') {
    const rawEm = String((payload && payload.email) || '').trim().toLowerCase();
    if (!isValidEmail(rawEm) || isPrivacySeatId(rawEm)) {
      return {
        state: getFastDashboardState(dataDir, {}),
        isError: true,
        message: '⚠️ 请输入您用于本共享组的真实 Google 账号邮箱（仅在本机计算 SHA-256 用于切号免计，绝不上传邮箱明文）'
      };
    }
    const emailHash = hashEmailSha256(rawEm);
    const updatedCfg = saveLocalConfig(dataDir, { localAccountEmailHash: emailHash });
    MEM_STATE_CACHE.clear();
    let syncError = '';
    if (updatedCfg.endpointUrl || updatedCfg.sharedDir) {
      const res = await syncAll(dataDir, { action: 'heartbeat', scanLocal: true, pollAgyCli: false });
      syncError = res.syncError || '';
    }
    return {
      state: getFastDashboardState(dataDir, {}),
      isError: Boolean(syncError),
      message: syncError
        ? `⚠️ 本地哈希已更新，但云端同步提示: ${syncError}`
        : `🔒 已在本机锁定家庭号 SHA-256 指纹 (${emailHash.slice(0, 10)}...)！真实邮箱未落盘、未上传，切其他账号将自动免计。`
    };
  }
  const state = getFastDashboardState(dataDir, payload || {});
  return { state, isError: false, message: '' };
}

module.exports = {
  CLIENT_VERSION,
  OFFICIAL_RELEASE_PUBLIC_KEY_PEM,
  OFFICIAL_SIGNED_EXEC_PATHS,
  OTA_ALLOWED_REL_PATHS,
  isAllowedOtaRelPath,
  PINNED_NODE_LTS_VER,
  PINNED_NODE_SHA256,
  FIVE_HOUR_MS,
  WEEK_MS,
  PLUGIN_ROOT,
  compareSemver,
  readInstalledPluginVersion,
  ensureAdminOtaKeypair,
  buildOfficialReleaseSignPayload,
  verifyOfficialReleaseFiles,
  verifyLocalPluginOfficialSignature,
  writeFilesWithAtomicRollback,
  validateSafeCloudEndpointUrl,
  assertSafeExportDirectory,
  redactStateForModelToolResult,
  normalizeUpstreamSpec,
  validatePulledPlainSourceFiles,
  computeCodeHashFromFilesMap,
  computeDiskPluginCodeHash,
  buildSignedOtaRelease,
  verifyAndApplyOtaRelease,
  repairHooksJsonIfNeeded,
  publishOtaRelease,
  trySilentOtaPullAndApply,
  checkUpstreamGithubUpdate,
  pullUpstreamGithubAndRelay,
  listLegacyPlainAdminBackups,
  purgeLegacyPlainAdminBackups,
  handleDynamicAppAction,
  defaultPolicy,
  normalizePolicy,
  classifyModelPool,
  computeEventMicroUsd,
  isValidEmail,
  isEnrollCode,
  isCarpoolPairingToken,
  encodeCarpoolPairingToken,
  decodeCarpoolPairingToken,
  initOwnerCarpoolRole,
  resetOnboardingRole,
  leaveFamilyGroup,
  exportAdminRecoveryCode,
  restoreAdminRecoveryCode,
  pairWithCarpoolToken,
  resolveDataDir,
  isPrivacySeatId,
  anonymizeHostnameForSlug,
  inferSurfaceFromPath,
  detectSurfaceAccount,
  discoverUsageSourceRoots,
  parseConversationSqliteDb,
  hashEmailSha256,
  detectLocalActiveAccount,
  loadConfig,
  saveLocalConfig,
  loadLocalStore,
  mergeEventsMonotonicLocal,
  ingestSingleTranscript,
  syncAll,
  getFastDashboardState,
  evaluateQuotaGuard,
  evaluateHeavyTaskPreflight,
  computeBucketBurnRate,
  computeGhostSuspectRanking,
  normalizeWebhookUrlSmart,
  formatTelegramBriefingText,
  formatTelegramBriefingHtml,
  pushWebhookMessageDirect,
  checkAndFireScheduledBriefing,
  checkAndFireQuotaResetRecovery,
  computeActivePoolLocks,
  computeAnalytics,
  findHighestCleanTightCluster,
  estimateCleanMacroBaseline,
  extractNewSoloSamples,
  evaluateSoloRates,
  buildFullDashboardState,
  formatMarkdownSummary,
  formatAuditTransparencyMarkdown,
  formatUsd,
  formatDurationZh,
  formatCompactNumber,
  formatExactInt
};
