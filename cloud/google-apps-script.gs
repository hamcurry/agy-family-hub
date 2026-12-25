/**
 * AGY 家庭用量面板 (agy-family-hub) — Google Drive 云端服务 (v5.3)
 * Google Drive 高速分片缓存 + 强制预绑定/setupAdmin防抢注 + PropertiesService 分片吊销防回滚 + 成员最小数据脱敏 + 邮件/Telegram 通知中心
 *
 * 【升级部署方法（保持原网址不变！）】：
 * 1. 打开 https://script.google.com 进入原项目，全选粘贴本代码覆盖 代码.gs 并按 Ctrl+S 保存
 * 2. 点击右上角「部署」 -> 「管理部署」 -> 点击右上角「铅笔图标(编辑)」
 * 3. 在「版本」下拉框选择「新版本 (New version)」 -> 点击「部署」（若首次弹出邮件/外部请求授权点允许即可，网址不变！）
 */

// 从插件面板点击「📋 复制云端脚本」时会自动注入本机管理员密钥 SHA-256 摘要，实现零配置防空库抢注；
// 若您直接从 GitHub 仓库手动复制本文件，也可在粘贴后于 Apps Script 顶部运行一次 setupAdmin() 锁定部署者身份。
var PREBOUND_ADMIN_KEY_HASH = '';

var FOLDER_NAME = 'Antigravity-Family-Usage';
var DB_FILE_NAME = 'family-usage-db.json';
var DB_BACKUP_FILE_NAME = 'family-usage-db.backup.json';
var OTA_FILE_NAME = 'family-usage-ota-release.json';
var RETENTION_SECONDS = 35 * 24 * 3600;
var COMPACT_AFTER_SECONDS = 48 * 3600; // 超过 48 小时的历史明细自动按 15 分钟×模型聚合压缩 90%+ 体积
var MAX_QUOTA_SNAPSHOTS = 200;
var MAX_SOLO_SAMPLES = 200;
var MAX_AUDIT_LOGS = 120;
var MAX_ACTIVE_ROSTER = 6;
var MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
var MAX_EVENTS_PER_REQ = 3000;
var HEARTBEAT_DRIVE_FLUSH_MS = 8 * 60 * 1000;  // 纯心跳无数据变更时每 8 分钟合并落盘一次（远低于 30m 在线阈值，避免缓存刷新时闪现离线）
var BACKUP_INTERVAL_MS = 15 * 60 * 1000;       // 每 15 分钟自动滚动保存一份健康数据库备份
var COMPACT_BYTE_LIMIT = Math.floor(8.5 * 1024 * 1024); // 数据库序列化超过 8.5MB 时自动触发历史事件 15 分钟桶压缩
var ALERT_COOLDOWN_MS = 6 * 3600 * 1000;       // 同类告警 6 小时冷却防刷屏
var CACHE_KEY_CHUNKS = 'AGY_FAM_V5_CHUNKS';
var CACHE_MAX_CHUNKS = 12;
var CACHE_CHUNK_CHARS = 30000;                 // 单分片 <= 30,000 字符（即使全中文 UTF-8 也严格低于 GAS 单键 100KB 上限）
var CACHE_TTL_SEC = 21600;                     // 6 小时 Google 内存热缓存

function defaultPolicy() {
  return {
    policyVersion: 5,
    guardMode: 'notify_only',         // 'notify_only' (仅提醒) | 'manual_lock' (仅拦截手动锁定) | 'auto_lock' (超额自动熔断+手动锁定)
    enableQuotaGuard: false,          // 兼容布尔值 (guardMode === 'auto_lock')
    displayMetric: 'usd',             // 'usd' (按 API 等效金额 $) | 'tokens' (按纯有效 Token)
    maxGemini5hPoolPct: 25,
    maxGeminiWeeklyPoolPct: 25,
    max3p5hPoolPct: 25,
    max3pWeeklyPoolPct: 25,
    maxFiveHourPoolPct: 25,
    maxWeeklyPoolPct: 25,
    reservePoolRemainingPct: 20,
    exemptEmails: [],                 // 免熔断白名单（默认空）
    manualLockedEmails: [],           // 管理员手动一键锁定的成员邮箱列表
    strictRosterOnly: false,
    minClientVersion: '',             // 最低客户端版本门禁（如 '4.0.0'，留空不强制）
    requireEmailBinding: true,
    unboundBufferUsd: 1.5,
    unboundBufferTokens: 50000,
    ghostAlertThresholdPct: 8,        // v4.3.1 收紧至 8%（配合设备同步覆盖度双档判定）
    ghostAlertMinUsd: 4.0,
    gemini5hPool100Usd: 200,
    geminiWeeklyPool100Usd: 800,
    p35hPool100Usd: 50,
    p3WeeklyPool100Usd: 100,
    calibratedBuckets: {},
    lockedBaselines: {},              // 已锁定的整池基准桶 { 'gemini-5h': true, ... }，锁定后禁止后台自动漂移覆写
    cleanFloorBaselines: {},          // 纯净短窗口簇认证的防缩水下限 { 'gemini-5h': 553.56, ... }，严禁被偷跑脏账向下洗白
    baselineResetAtMs: 0,             // 移除错装设备或重置基准后的时间水位线，忽略此前污染快照
    autoCalibrateBaseline: true,
    allowMemberCliQuotaFallback: false, // 默认关闭；开启后当管理员超 15 分钟无 CLI 读数时，允许已核验家庭号成员的 agy CLI 辅助补采官方余量
    hostedClientMode: 'trust_count',   // 'trust_count' (默认计入 Orca/T3/ACP) | 'verified_only' (仅已核验槽位计入)
    privacyHashMode: false,            // 零明文隐私模式：不收集成员邮箱与真实电脑主机名
    collectionIntervalMinutes: 5,
    collectionPaused: false,
    // 告警通知配置（默认关闭，管理员按需开启）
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

function generateEnrollCode() {
  var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var part = function(len) {
    var s = '';
    for (var i = 0; i < len; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
    return s;
  };
  return 'AGY-' + part(4) + '-' + part(4);
}

var _SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];
var _RNG_SEQ = 0;

function sha256PureJsHex(input) {
  var utf8 = unescape(encodeURIComponent(String(input || '')));
  var msgLen = utf8.length;
  var bitLenHi = Math.floor((msgLen * 8) / 0x100000000);
  var bitLenLo = (msgLen * 8) >>> 0;
  var words = [];
  for (var i = 0; i < msgLen; i++) {
    words[i >> 2] |= (utf8.charCodeAt(i) & 0xff) << (24 - (i % 4) * 8);
  }
  words[msgLen >> 2] |= 0x80 << (24 - (msgLen % 4) * 8);
  var totalWords = (((msgLen + 8) >> 6) + 1) * 16;
  for (var z = 0; z < totalWords; z++) {
    if (words[z] === undefined) words[z] = 0;
  }
  words[totalWords - 2] = bitLenHi;
  words[totalWords - 1] = bitLenLo;

  var H0 = 0x6a09e667, H1 = 0xbb67ae85, H2 = 0x3c6ef372, H3 = 0xa54ff53a;
  var H4 = 0x510e527f, H5 = 0x9b05688c, H6 = 0x1f83d9ab, H7 = 0x5be0cd19;
  var W = new Array(64);

  for (var off = 0; off < totalWords; off += 16) {
    for (var t = 0; t < 16; t++) W[t] = words[off + t] | 0;
    for (var t2 = 16; t2 < 64; t2++) {
      var x1 = W[t2 - 15], x2 = W[t2 - 2];
      var s0 = ((x1 >>> 7) | (x1 << 25)) ^ ((x1 >>> 18) | (x1 << 14)) ^ (x1 >>> 3);
      var s1 = ((x2 >>> 17) | (x2 << 15)) ^ ((x2 >>> 19) | (x2 << 13)) ^ (x2 >>> 10);
      W[t2] = (W[t2 - 16] + s0 + W[t2 - 7] + s1) | 0;
    }
    var a = H0, b = H1, c = H2, d = H3, e = H4, f = H5, g = H6, h = H7;
    for (var r = 0; r < 64; r++) {
      var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      var ch = (e & f) ^ (~e & g);
      var temp1 = (h + S1 + ch + _SHA256_K[r] + W[r]) | 0;
      var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      var maj = (a & b) ^ (a & c) ^ (b & c);
      var temp2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    H0 = (H0 + a) | 0; H1 = (H1 + b) | 0; H2 = (H2 + c) | 0; H3 = (H3 + d) | 0;
    H4 = (H4 + e) | 0; H5 = (H5 + f) | 0; H6 = (H6 + g) | 0; H7 = (H7 + h) | 0;
  }

  var toHex = function(n) { return ('00000000' + (n >>> 0).toString(16)).slice(-8); };
  return toHex(H0) + toHex(H1) + toHex(H2) + toHex(H3) + toHex(H4) + toHex(H5) + toHex(H6) + toHex(H7);
}

function sha256HexServer(input) {
  var str = String(input || '');
  if (
    typeof Utilities !== 'undefined' &&
    Utilities &&
    typeof Utilities.computeDigest === 'function' &&
    Utilities.DigestAlgorithm &&
    Utilities.DigestAlgorithm.SHA_256
  ) {
    var raw = Utilities.Charset && Utilities.Charset.UTF_8
      ? Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str, Utilities.Charset.UTF_8)
      : Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str);
    var out = '';
    for (var i = 0; i < raw.length; i++) {
      var b = (raw[i] + 256) % 256;
      out += (b < 16 ? '0' : '') + b.toString(16);
    }
    return out;
  }
  return sha256PureJsHex(str);
}

function generateRandomHexServer(byteLen) {
  var targetChars = Math.max(8, (byteLen || 16) * 2);
  var out = '';
  while (out.length < targetChars) {
    _RNG_SEQ = (_RNG_SEQ + 1) % 1000000000;
    var uuidSeed =
      typeof Utilities !== 'undefined' && Utilities && typeof Utilities.getUuid === 'function'
        ? Utilities.getUuid() + ':' + Utilities.getUuid()
        : '';
    var entropy =
      uuidSeed + ':' + Date.now() + ':' + _RNG_SEQ + ':' + Math.random() + ':' + Math.random();
    out += sha256HexServer(entropy);
  }
  return out.slice(0, targetChars);
}

function generateInviteTokenServer() {
  return 'inv_' + generateRandomHexServer(16);
}

function generateDeviceTokenServer() {
  return 'dtok_' + generateRandomHexServer(24);
}

function compareSemver(vA, vB) {
  var a = String(vA || '0.0.0').split('.').map(function(x) { return parseInt(x, 10) || 0; });
  var b = String(vB || '0.0.0').split('.').map(function(x) { return parseInt(x, 10) || 0; });
  for (var i = 0; i < 3; i++) {
    var da = a[i] || 0;
    var db = b[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function classifyPoolServer(modelName) {
  var m = String(modelName || '').toLowerCase();
  if (/claude|opus|sonnet|haiku|fable|gpt-|o1-|o3-|o4-|chatgpt|deepseek|kimi|qwen|3p/.test(m)) {
    return '3p';
  }
  return 'gemini';
}

function isPrivacySeatServer(em) {
  return /^seat_[a-f0-9]{8,32}@privacy\.local$/i.test(String(em || '').trim());
}

function anonymizeHostnameServer(devSlug) {
  var c = String(devSlug || '').replace(/^dev-/, '').replace(/[^a-zA-Z0-9]/g, '');
  return 'PC-' + (c.slice(0, 6) || 'anon');
}

function doGet(e) {
  var params = (e && e.parameter) || {};
  return handleRequest({
    action: params.action || 'get',
    key: params.key || '',
    deviceToken: params.deviceToken || ''
  });
}

function doPost(e) {
  var body = {};
  try {
    if (e && e.postData && e.postData.contents) {
      var rawContents = String(e.postData.contents);
      if (rawContents.length > MAX_PAYLOAD_BYTES) {
        return jsonOut({ ok: false, code: 'PAYLOAD_TOO_LARGE', error: '请求体积超过上限 (2MB)' });
      }
      body = JSON.parse(rawContents);
    }
  } catch (err) {
    return jsonOut({ ok: false, error: 'Invalid JSON payload' });
  }
  return handleRequest(body);
}

function maskEmailServer(em) {
  var s = String(em || '').trim().toLowerCase();
  var at = s.indexOf('@');
  if (at <= 0) return s.slice(0, 24);
  var u = s.slice(0, at);
  var d = s.slice(at + 1);
  return (u.length <= 2 ? u.slice(0, 1) : u.slice(0, 2)) + '***@' + d;
}

function sanitizeSignalDetailServer(rawDetail, fallbackStr) {
  var s = String(rawDetail || fallbackStr || '')
    .replace(/[\r\n\t\x00-\x1f]+/g, ' ')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .trim();
  return s.length > 140 ? s.slice(0, 140) + '...' : s;
}

function getDeployerGoogleEmailServer() {
  try {
    if (typeof Session !== 'undefined' && Session && typeof Session.getEffectiveUser === 'function') {
      var u = Session.getEffectiveUser();
      var em = u && typeof u.getEmail === 'function' ? String(u.getEmail() || '').trim().toLowerCase() : '';
      if (em && em.indexOf('@') > 0) return em;
    }
  } catch (e) {}
  return '';
}

/**
 * 手动初始化入口（供直接从 GitHub 手动复制原始脚本、未通过插件按钮预绑定复制的用户使用）：
 * 在 Apps Script 编辑器顶部选择 setupAdmin 运行一次，系统会在底部「执行日志」输出一次性 SETUP-... 初始化口令并锁入 PropertiesService。
 */
function setupAdmin(optionalBootstrapSecret) {
  var props = PropertiesService.getScriptProperties();
  var depEm = getDeployerGoogleEmailServer();
  if (depEm) props.setProperty('BOUND_ADMIN_EMAIL', depEm);
  var rawSecret =
    optionalBootstrapSecret && String(optionalBootstrapSecret).trim()
      ? String(optionalBootstrapSecret).trim()
      : 'SETUP-' + generateRandomHexServer(12);
  props.setProperty('BOOTSTRAP_ADMIN_TOKEN_HASH', sha256HexServer(rawSecret));
  try {
    if (typeof Logger !== 'undefined' && Logger && typeof Logger.log === 'function') {
      Logger.log('=== 家庭组首次初始化一次性口令（请复制到插件部署页初始化口令框）：' + rawSecret + ' ===');
    }
  } catch (e) {}
  return { ok: true, boundDeployerEmail: depEm, bootstrapSecret: rawSecret };
}

var REVOKED_TOK_SHARD_COUNT = 4;
var REVOKED_TOK_PER_SHARD = 80; // 单分片最多 80 条 SHA-256 (~5.4KB)，严格低于 Google Apps Script PropertiesService 单键 9KB 限额

function readSecurityPropsMeta() {
  var meta = {
    boundAdminKeyHash: '',
    boundAdminEmail: '',
    bootstrapSecretHash: '',
    legacyKeyDisabled: null,
    revokedTokenHashes: {},
    revokedDevices: {}
  };
  try {
    var props = PropertiesService.getScriptProperties();
    meta.boundAdminKeyHash = String(props.getProperty('BOUND_ADMIN_KEY_HASH') || '').trim();
    meta.boundAdminEmail = String(props.getProperty('BOUND_ADMIN_EMAIL') || '').trim().toLowerCase();
    meta.bootstrapSecretHash = String(props.getProperty('BOOTSTRAP_ADMIN_TOKEN_HASH') || '').trim();
    var leg = props.getProperty('SECURITY_LEGACY_KEY_DISABLED');
    if (leg === 'true') meta.legacyKeyDisabled = true;
    else if (leg === 'false') meta.legacyKeyDisabled = false;
    var shardKeys = ['SECURITY_REVOKED_TOKEN_HASHES'];
    for (var s = 0; s < REVOKED_TOK_SHARD_COUNT; s++) {
      shardKeys.push('SECURITY_REVOKED_TOK_' + s);
    }
    for (var sk = 0; sk < shardKeys.length; sk++) {
      var rawToks = props.getProperty(shardKeys[sk]);
      if (rawToks) {
        try {
          var arr = JSON.parse(rawToks);
          if (Array.isArray(arr)) {
            for (var i = 0; i < arr.length; i++) {
              if (arr[i]) meta.revokedTokenHashes[String(arr[i])] = true;
            }
          }
        } catch (ignoreShardErr) {}
      }
    }
    var rawDevs = props.getProperty('SECURITY_REVOKED_DEVICES');
    if (rawDevs) {
      var devObj = JSON.parse(rawDevs);
      if (devObj && typeof devObj === 'object') meta.revokedDevices = devObj;
    }
  } catch (e) {}
  return meta;
}

function persistSecurityPropsMeta(db, consumeBootstrapToken) {
  if (!db || typeof db !== 'object') return;
  try {
    var props = PropertiesService.getScriptProperties();
    if (db.adminKey) {
      props.setProperty('BOUND_ADMIN_KEY_HASH', sha256HexServer(db.adminKey));
    }
    if (db.adminEmail) {
      props.setProperty('BOUND_ADMIN_EMAIL', String(db.adminEmail).trim().toLowerCase());
    }
    if (consumeBootstrapToken) {
      props.setProperty('BOOTSTRAP_ADMIN_TOKEN_HASH', '');
    }
    if (db.legacyKeyDisabled !== undefined) {
      props.setProperty('SECURITY_LEGACY_KEY_DISABLED', db.legacyKeyDisabled ? 'true' : 'false');
    }
    var maxTotal = REVOKED_TOK_SHARD_COUNT * REVOKED_TOK_PER_SHARD;
    var list = Array.isArray(db.revokedTokenHashes) ? db.revokedTokenHashes.slice(-maxTotal) : [];
    for (var s = 0; s < REVOKED_TOK_SHARD_COUNT; s++) {
      var slice = list.slice(s * REVOKED_TOK_PER_SHARD, (s + 1) * REVOKED_TOK_PER_SHARD);
      props.setProperty('SECURITY_REVOKED_TOK_' + s, JSON.stringify(slice));
    }
    var devMap = {};
    if (db.revokedDevices && typeof db.revokedDevices === 'object') {
      var dks = Object.keys(db.revokedDevices).slice(-100);
      for (var i = 0; i < dks.length; i++) {
        if (db.revokedDevices[dks[i]]) devMap[dks[i]] = true;
      }
    }
    props.setProperty('SECURITY_REVOKED_DEVICES', JSON.stringify(devMap));
    db.lastSecurityPropsError = '';
  } catch (e) {
    var errMsg = String((e && e.message) || 'props_write_failed').slice(0, 120);
    db.lastSecurityPropsError = errMsg;
    if (Array.isArray(db.auditLogs)) {
      db.auditLogs.push({
        id: 'aud_props_' + Date.now(),
        ts: new Date().toISOString(),
        type: 'security.props_warn',
        severity: 'warn',
        memberId: 'system',
        title: 'PropertiesService 安全元数据持久化告警',
        detail: '写入脚本属性时遇到限制: ' + errMsg
      });
    }
  }
}

/**
 * 单调高水位合并 (High-Water Mark MAX 锁定) + 设备归属标签 (ev[8] = deviceSlug)：
 * 元组: [0:id, 1:tsSec, 2:model, 3:inTok, 4:cacheRead, 5:outTok, 6:cacheWrite, 7:invocations, 8:deviceSlug]
 */
function mergeEventsMonotonic(existingList, incomingList, cutoffSec, nowSec, callerDevSlug) {
  var map = {};
  var i, ev;
  if (Array.isArray(existingList)) {
    for (i = 0; i < existingList.length; i++) {
      ev = existingList[i];
      if (Array.isArray(ev) && ev[0] && Number(ev[1]) >= cutoffSec) {
        map[ev[0]] = ev;
      }
    }
  }
  if (Array.isArray(incomingList)) {
    for (i = 0; i < incomingList.length; i++) {
      ev = incomingList[i];
      if (Array.isArray(ev) && ev[0] && Number(ev[1]) >= cutoffSec) {
        var id = String(ev[0]);
        var devTag = String(ev[8] || callerDevSlug || '');
        var prev = map[id];
        if (prev) {
          map[id] = [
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
        } else {
          map[id] = [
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
        }
      }
    }
  }

  // 自动将超过 48 小时的单步明细按 15分钟整点时间片×模型×设备 聚合压缩，既省 90% 体积又保留按设备剔除能力！
  var compactBeforeSec = Math.floor((nowSec - COMPACT_AFTER_SECONDS) / 900) * 900;
  var recent = [];
  var oldBuckets = {};
  for (var k in map) {
    if (!Object.prototype.hasOwnProperty.call(map, k)) continue;
    var item = map[k];
    var ts = Number(item[1] || 0);
    var itemDev = String(item[8] || '');
    if (ts < compactBeforeSec && String(item[0]).indexOf('b15_') !== 0) {
      var slotSec = Math.floor(ts / 900) * 900;
      var mod = String(item[2] || 'unknown');
      var bKey = 'b15_' + slotSec + '_' + mod + (itemDev ? '_' + itemDev : '');
      if (!oldBuckets[bKey]) {
        oldBuckets[bKey] = [bKey, ts, mod, 0, 0, 0, 0, 0, itemDev];
      } else if (ts > oldBuckets[bKey][1]) {
        oldBuckets[bKey][1] = ts;
      }
      oldBuckets[bKey][3] += Number(item[3] || 0);
      oldBuckets[bKey][4] += Number(item[4] || 0);
      oldBuckets[bKey][5] += Number(item[5] || 0);
      oldBuckets[bKey][6] += Number(item[6] || 0);
      oldBuckets[bKey][7] += Number(item[7] || 1);
    } else if (String(item[0]).indexOf('b15_') === 0) {
      var existB = oldBuckets[item[0]];
      if (!existB) {
        oldBuckets[item[0]] = item;
      } else {
        oldBuckets[item[0]] = [
          item[0],
          Math.max(Number(existB[1]) || 0, Number(item[1]) || 0),
          item[2],
          Math.max(existB[3], item[3]),
          Math.max(existB[4], item[4]),
          Math.max(existB[5], item[5]),
          Math.max(existB[6], item[6]),
          Math.max(existB[7] || 1, item[7] || 1),
          String(existB[8] || itemDev || '')
        ];
      }
    } else {
      recent.push(item);
    }
  }

  var merged = [];
  for (var bk in oldBuckets) {
    if (Object.prototype.hasOwnProperty.call(oldBuckets, bk)) merged.push(oldBuckets[bk]);
  }
  for (var ri = 0; ri < recent.length; ri++) merged.push(recent[ri]);
  merged.sort(function(a, b) { return a[1] - b[1]; });
  return merged;
}

function appendAuditLog(db, entry, forceAlert) {
  db.auditLogs = Array.isArray(db.auditLogs) ? db.auditLogs : [];
  var item = {
    id: 'aud_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
    tsIso: new Date().toISOString(),
    tsMs: Date.now(),
    type: entry.type || 'info',
    severity: entry.severity || 'warn',
    memberId: entry.memberId || '',
    title: entry.title || '',
    detail: entry.detail || ''
  };
  // 防止 10 分钟内完全相同的同类型同成员审计日志重复刷屏
  for (var i = db.auditLogs.length - 1; i >= 0 && i >= db.auditLogs.length - 15; i--) {
    var prev = db.auditLogs[i];
    if (prev && prev.type === item.type && prev.memberId === item.memberId && item.tsMs - prev.tsMs < 10 * 60 * 1000) {
      return;
    }
  }
  db.auditLogs.push(item);
  if (db.auditLogs.length > MAX_AUDIT_LOGS) {
    db.auditLogs = db.auditLogs.slice(db.auditLogs.length - MAX_AUDIT_LOGS);
  }
  if (forceAlert || item.severity === 'high') {
    var maskedTitle = String(item.title || '').replace(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
      function(m) { return maskEmailServer(m); }
    );
    var maskedDetail = String(item.detail || '').replace(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
      function(m) { return maskEmailServer(m); }
    );
    maybeDispatchAlert(db, item.type + ':' + item.memberId, '🚨 [家庭组安全与配额提醒] ' + maskedTitle, maskedDetail, false);
  }
}

function maybeDispatchAlert(db, dedupKey, title, detail, ignoreCooldown) {
  var p = db.policy || defaultPolicy();
  if (!p.notifyEmailEnabled && !p.webhookEnabled && !ignoreCooldown) return { sentEmail: false, sentWebhook: false };

  db.alertCooldowns = db.alertCooldowns || {};
  var nowMs = Date.now();
  if (!ignoreCooldown && db.alertCooldowns[dedupKey] && nowMs - db.alertCooldowns[dedupKey] < ALERT_COOLDOWN_MS) {
    return { sentEmail: false, sentWebhook: false, skippedByCooldown: true };
  }
  db.alertCooldowns[dedupKey] = nowMs;

  var fullText = title + '\n\n' + detail + '\n时间: ' + new Date().toISOString();
  var sentEmail = false;
  var sentWebhook = false;
  var errors = [];

  if (p.notifyEmailEnabled || (ignoreCooldown && (p.notifyEmailTo || db.adminEmail))) {
    var emailTo = String(p.notifyEmailTo || db.adminEmail || '').trim();
    if (emailTo && emailTo.indexOf('@') > 0) {
      try {
        MailApp.sendEmail(emailTo, title, fullText);
        sentEmail = true;
      } catch (e) {
        errors.push('邮件发送失败(请确认已在Apps Script重新部署授权MailApp): ' + e.message);
      }
    }
  }

  if (p.webhookEnabled || (ignoreCooldown && p.webhookUrl)) {
    var url = String(p.webhookUrl || '').trim();
    if (url) {
      try {
        var payload = {};
        if (url.indexOf('open.feishu.cn') >= 0 || url.indexOf('larksuite.com') >= 0) {
          payload = { msg_type: 'text', content: { text: fullText } };
        } else if (url.indexOf('oapi.dingtalk.com') >= 0 || url.indexOf('qyapi.weixin.qq.com') >= 0) {
          payload = { msgtype: 'text', text: { content: fullText } };
        } else if (url.indexOf('discord.com/api/webhooks') >= 0) {
          payload = { content: fullText };
        } else if (url.indexOf('api.telegram.org/') >= 0) {
          payload = { chat_id: String(p.webhookTelegramChatId || '').trim(), text: fullText };
        } else {
          payload = { title: title, message: detail, text: fullText, timestamp: new Date().toISOString() };
        }
        var tgResp = UrlFetchApp.fetch(url, {
          method: 'post',
          contentType: 'application/json; charset=utf-8',
          payload: JSON.stringify(payload),
          muteHttpExceptions: true
        });
        if (url.indexOf('api.telegram.org/') >= 0) {
          try {
            var tgJson = JSON.parse(tgResp.getContentText() || '{}');
            if (tgJson && !tgJson.ok && tgJson.parameters && tgJson.parameters.migrate_to_chat_id) {
              var nextCid = String(tgJson.parameters.migrate_to_chat_id).trim();
              if (nextCid) {
                p.webhookTelegramChatId = nextCid;
                payload.chat_id = nextCid;
                UrlFetchApp.fetch(url, {
                  method: 'post',
                  contentType: 'application/json; charset=utf-8',
                  payload: JSON.stringify(payload),
                  muteHttpExceptions: true
                });
              }
            }
          } catch (ignoreTgErr) {}
        }
        sentWebhook = true;
      } catch (e) {
        errors.push('Webhook推送失败: ' + e.message);
      }
    }
  }

  return { sentEmail: sentEmail, sentWebhook: sentWebhook, errors: errors };
}

function findRosterByCode(roster, code) {
  var clean = String(code || '').trim().toUpperCase();
  if (!clean) return null;
  for (var em in roster) {
    if (Object.prototype.hasOwnProperty.call(roster, em)) {
      if (String(roster[em].enrollCode || '').toUpperCase() === clean) return roster[em];
    }
  }
  return null;
}

function findRosterByInviteToken(roster, inviteToken) {
  var clean = String(inviteToken || '').trim();
  if (!clean || clean.length < 16) return null;
  for (var em in roster) {
    if (Object.prototype.hasOwnProperty.call(roster, em)) {
      var seat = roster[em];
      if (seat && seat.active !== false && seat.pendingInviteToken && String(seat.pendingInviteToken) === clean) {
        return seat;
      }
    }
  }
  return null;
}

function ensureRosterInviteTokens(roster) {
  var changed = false;
  if (!roster || typeof roster !== 'object') return false;
  for (var em in roster) {
    if (Object.prototype.hasOwnProperty.call(roster, em)) {
      var seat = roster[em];
      if (seat && seat.active !== false && !seat.pendingInviteToken) {
        seat.pendingInviteToken = generateInviteTokenServer();
        changed = true;
      }
    }
  }
  return changed;
}

function revokeDeviceCredentialsMatch(db, filterEmail, filterDeviceSlug) {
  if (!db.deviceCredentials || typeof db.deviceCredentials !== 'object') return 0;
  db.revokedTokenHashes = Array.isArray(db.revokedTokenHashes) ? db.revokedTokenHashes : [];
  var emNorm = filterEmail ? String(filterEmail).trim().toLowerCase() : '';
  var devNorm = filterDeviceSlug ? String(filterDeviceSlug).trim() : '';
  var removed = 0;
  for (var h in db.deviceCredentials) {
    if (!Object.prototype.hasOwnProperty.call(db.deviceCredentials, h)) continue;
    var cred = db.deviceCredentials[h];
    if (!cred) continue;
    var matchEm = emNorm && String(cred.email || '').toLowerCase() === emNorm;
    var matchDev = devNorm && String(cred.deviceSlug || '') === devNorm;
    if ((emNorm && !devNorm && matchEm) || (!emNorm && devNorm && matchDev) || (emNorm && devNorm && matchEm && matchDev)) {
      if (db.revokedTokenHashes.indexOf(h) < 0) {
        db.revokedTokenHashes.push(h);
        var maxRevKeep = REVOKED_TOK_SHARD_COUNT * REVOKED_TOK_PER_SHARD;
        if (db.revokedTokenHashes.length > maxRevKeep) {
          db.revokedTokenHashes = db.revokedTokenHashes.slice(db.revokedTokenHashes.length - maxRevKeep);
        }
      }
      delete db.deviceCredentials[h];
      removed++;
    }
  }
  return removed;
}

function issuePerDeviceCredential(db, email, deviceSlug, hostname, migrated) {
  db.deviceCredentials = db.deviceCredentials && typeof db.deviceCredentials === 'object' ? db.deviceCredentials : {};
  var emNorm = String(email || '').trim().toLowerCase();
  var devNorm = String(deviceSlug || '').trim();
  revokeDeviceCredentialsMatch(db, emNorm, devNorm);
  var plainToken = generateDeviceTokenServer();
  var hashKey = sha256HexServer(plainToken);
  var nowIso = new Date().toISOString();
  db.deviceCredentials[hashKey] = {
    email: emNorm,
    deviceSlug: devNorm,
    hostname: String(hostname || 'PC'),
    migratedFromLegacyKey: Boolean(migrated),
    createdAt: nowIso,
    lastUsedAt: nowIso
  };
  return { plainToken: plainToken, cred: db.deviceCredentials[hashKey] };
}

function buildCredentialedDeviceMap(db) {
  var map = {};
  if (!db || !db.deviceCredentials || typeof db.deviceCredentials !== 'object') return map;
  for (var h in db.deviceCredentials) {
    if (!Object.prototype.hasOwnProperty.call(db.deviceCredentials, h)) continue;
    var c = db.deviceCredentials[h];
    if (c && c.deviceSlug && c.email) {
      map[c.deviceSlug] = c.email;
    }
  }
  return map;
}

function countActiveRoster(roster) {
  var c = 0;
  for (var em in roster) {
    if (Object.prototype.hasOwnProperty.call(roster, em) && roster[em].active !== false) c++;
  }
  return c;
}

function handleRequest(req) {
  var action = req.action || 'get';

  // 快速内存只读通道：若只是无写入的拉取 (action === 'get') 且不含一次性配对兑换，校验凭证后免锁从 CacheService 秒回！
  if (action === 'get' && !req.inviteToken) {
    var cachedDb = readDbFromCache();
    if (cachedDb && (cachedDb.adminKey || cachedDb.familyKey)) {
      var fastSecProps = readSecurityPropsMeta();
      var inKey = String(req.key || '').trim();
      var inAdminKey = String(req.adminKey || '').trim();
      var inDevTok = String(req.deviceToken || '').trim();
      var inDevSlug = req.deviceInfo && req.deviceInfo.deviceSlug ? String(req.deviceInfo.deviceSlug) : '';
      var cachedIsAdmin = Boolean(cachedDb.adminKey && inAdminKey && cachedDb.adminKey === inAdminKey);
      var cachedDevAuthOk = false;
      if (!cachedIsAdmin && inDevTok && cachedDb.deviceCredentials) {
        var fastTokHash = sha256HexServer(inDevTok);
        var cCred = !fastSecProps.revokedTokenHashes[fastTokHash] ? cachedDb.deviceCredentials[fastTokHash] : null;
        var cSeat = cCred && cachedDb.roster ? cachedDb.roster[cCred.email] : null;
        var cRev =
          cCred &&
          cCred.deviceSlug &&
          ((cachedDb.revokedDevices && cachedDb.revokedDevices[cCred.deviceSlug]) ||
            fastSecProps.revokedDevices[cCred.deviceSlug]);
        if (cCred && cSeat && cSeat.active !== false && !cRev) {
          cachedDevAuthOk = true;
        }
      }
      if (cachedIsAdmin || cachedDevAuthOk) {
        return buildResponseJson(cachedDb, req, cachedIsAdmin, null);
      }
    }
  }

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
  } catch (err) {
    return jsonOut({ ok: false, error: 'Server busy, lock timeout' });
  }

  try {
    var store = loadDb(true);
    if (store.corrupted) {
      return jsonOut({
        ok: false,
        code: 'DB_CORRUPTED_PROTECTED',
        error: '云端数据库文件解析异常，已启动写保护拒绝覆盖原文件，请在 Google Drive 查看文件版本历史恢复'
      });
    }
    var db = store.db;
    db.deviceCredentials = db.deviceCredentials && typeof db.deviceCredentials === 'object' ? db.deviceCredentials : {};
    var incomingKey = String(req.key || '').trim();
    var incomingAdminKey = String(req.adminKey || '').trim();
    var incomingInviteToken = String(req.inviteToken || '').trim();
    var incomingDeviceToken = String(req.deviceToken || '').trim();
    var callerDevSlug = req.deviceInfo && req.deviceInfo.deviceSlug ? String(req.deviceInfo.deviceSlug) : '';

    var nowSec = Math.floor(Date.now() / 1000);
    var cutoffSec = nowSec - RETENTION_SECONDS;
    var dirty = false;
    var heartbeatOnlyDirty = false;
    var enrolledMemberInfo = null;
    var extraMeta = null;
    var authenticatedDeviceCred = null;
    var issuedDeviceToken = '';

    // 1) 防空库抢注 + 预绑定管理员密钥哈希 + PropertiesService 持久化锁：
    //    - 通过插件按钮复制的脚本内置 PREBOUND_ADMIN_KEY_HASH，部署瞬间仅该管理员本机密钥可绑定；
    //    - 首次绑定后将管理员密钥哈希锁入 PropertiesService，即使 Drive 上的 JSON 文件被误删也绝不允许他人重新抢注；
    //    - 直接手动复制原始脚本时，强制要求非空管理员邮箱且与部署者账号或 setupAdmin 口令匹配（禁止留空跳过校验）。
    var secProps = readSecurityPropsMeta();
    var isClaimingOwner = Boolean(
      incomingAdminKey && (req.claimAdmin || action === 'claim_admin' || action === 'update_policy')
    );
    var incomingAdminHash = incomingAdminKey ? sha256HexServer(incomingAdminKey) : '';
    var expectedPreboundHash = String(PREBOUND_ADMIN_KEY_HASH || '').trim().toLowerCase();

    if (!db.adminKey && !db.familyKey) {
      if (!isClaimingOwner) {
        return jsonOut({
          ok: false,
          code: secProps.boundAdminKeyHash ? 'CLOUD_DB_MISSING_ADMIN_LOCKED' : 'CLOUD_NOT_INITIALIZED',
          error: secProps.boundAdminKeyHash
            ? '云端数据库文件缺失且已锁定原管理员身份，请由原家庭组管理员同步恢复'
            : '该家庭组云端尚未由管理员完成首次初始化绑定'
        });
      }
      if (expectedPreboundHash && incomingAdminHash !== expectedPreboundHash) {
        return jsonOut({
          ok: false,
          code: 'ADMIN_PREBIND_MISMATCH',
          error: '管理员密钥与部署脚本预绑定指纹不匹配，拒绝绑定'
        });
      }
      if (secProps.boundAdminKeyHash && incomingAdminHash !== secProps.boundAdminKeyHash) {
        return jsonOut({
          ok: false,
          code: 'CLOUD_ALREADY_BOUND_DB_MISSING',
          error: '该云端实例已绑定原管理员密钥（即使删除 Drive 文件也无法重新抢注）'
        });
      }
      if (!expectedPreboundHash && !secProps.boundAdminKeyHash) {
        if (!secProps.bootstrapSecretHash) {
          return jsonOut({
            ok: false,
            code: 'PREBIND_OR_SETUP_REQUIRED',
            error:
              '安全保护：此云端脚本未包含预绑定指纹。请从插件「⚙️ 部署 → 📋 复制云端脚本」复制预绑定版本重新部署，或在 Apps Script 编辑器顶部运行一次 setupAdmin() 获取一次性初始化口令。'
          });
        }
        var inBootHash = sha256HexServer(String(req.bootstrapSecret || '').trim());
        if (!req.bootstrapSecret || inBootHash !== secProps.bootstrapSecretHash) {
          return jsonOut({
            ok: false,
            code: 'BOOTSTRAP_SECRET_REQUIRED',
            error: '请填写在 Apps Script 编辑器运行 setupAdmin() 输出的一次性 SETUP-... 初始化口令'
          });
        }
      }
      var deployerEmail = getDeployerGoogleEmailServer() || secProps.boundAdminEmail;
      var reqOwnerEm = String(req.memberEmail || req.memberName || '').trim().toLowerCase();
      if (!expectedPreboundHash && !secProps.boundAdminKeyHash) {
        if (!reqOwnerEm || reqOwnerEm.indexOf('@') <= 0) {
          return jsonOut({
            ok: false,
            code: 'ADMIN_EMAIL_REQUIRED',
            error: '首次初始化家庭组必须填写有效的管理员 Google 邮箱'
          });
        }
      }
      if (deployerEmail && (!reqOwnerEm || reqOwnerEm !== deployerEmail)) {
        return jsonOut({
          ok: false,
          code: 'DEPLOYER_EMAIL_MISMATCH',
          error: '管理员邮箱必须与部署该 Google Apps Script 的 Google 账号一致'
        });
      }
      db.adminKey = incomingAdminKey;
      db.adminEmail = deployerEmail || reqOwnerEm;
      if (incomingKey) db.familyKey = incomingKey;
      persistSecurityPropsMeta(db, true);
      dirty = true;
    } else if (!db.adminKey && isClaimingOwner) {
      if (expectedPreboundHash && incomingAdminHash !== expectedPreboundHash) {
        return jsonOut({ ok: false, code: 'ADMIN_PREBIND_MISMATCH', error: '管理员密钥与预绑定指纹不匹配' });
      }
      if (secProps.boundAdminKeyHash && incomingAdminHash !== secProps.boundAdminKeyHash) {
        return jsonOut({ ok: false, code: 'CLOUD_ALREADY_BOUND_DB_MISSING', error: '与原绑定管理员密钥不匹配' });
      }
      if (!expectedPreboundHash && !secProps.boundAdminKeyHash) {
        if (!secProps.bootstrapSecretHash) {
          return jsonOut({ ok: false, code: 'PREBIND_OR_SETUP_REQUIRED', error: '请先使用预绑定脚本或运行 setupAdmin()' });
        }
        if (sha256HexServer(String(req.bootstrapSecret || '').trim()) !== secProps.bootstrapSecretHash) {
          return jsonOut({ ok: false, code: 'BOOTSTRAP_SECRET_REQUIRED', error: 'setupAdmin 初始化口令不匹配' });
        }
      }
      if (db.familyKey && incomingKey && db.familyKey !== incomingKey) {
        return jsonOut({ ok: false, error: '家庭组密钥不匹配' });
      }
      var depEm2 = getDeployerGoogleEmailServer() || secProps.boundAdminEmail;
      var reqEm2 = String(req.memberEmail || req.memberName || '').trim().toLowerCase();
      if (!expectedPreboundHash && (!reqEm2 || reqEm2.indexOf('@') <= 0)) {
        return jsonOut({ ok: false, code: 'ADMIN_EMAIL_REQUIRED', error: '请填写有效的管理员 Google 邮箱' });
      }
      if (depEm2 && (!reqEm2 || reqEm2 !== depEm2)) {
        return jsonOut({
          ok: false,
          code: 'DEPLOYER_EMAIL_MISMATCH',
          error: '管理员邮箱必须与部署该 Google Apps Script 的 Google 账号一致'
        });
      }
      db.adminKey = incomingAdminKey;
      db.adminEmail = depEm2 || reqEm2;
      if (!db.familyKey && incomingKey) db.familyKey = incomingKey;
      persistSecurityPropsMeta(db, true);
      dirty = true;
    } else if (
      db.adminKey &&
      incomingAdminKey &&
      db.adminKey !== incomingAdminKey &&
      ((/^[a-f0-9]{64}$/.test(expectedPreboundHash) && incomingAdminHash === expectedPreboundHash) ||
        (secProps.bootstrapSecretHash &&
          req.bootstrapSecret &&
          sha256HexServer(String(req.bootstrapSecret).trim()) === secProps.bootstrapSecretHash))
    ) {
      // 管理员重装电脑/重置本地配置后，亲自在 script.google.com 粘贴部署了含本机新 PREBOUND_ADMIN_KEY_HASH 的云端脚本（或运行了 setupAdmin）：
      // 自动平滑接管 Google Drive 中已有的 family-usage-db.json，完整保留原有花名册、成员设备凭证与历史用量！
      var depEmRebind = getDeployerGoogleEmailServer() || secProps.boundAdminEmail || String(db.adminEmail || '').toLowerCase();
      var reqEmRebind = String(req.memberEmail || '').trim().toLowerCase();
      if (depEmRebind && reqEmRebind && reqEmRebind.indexOf('@') > 0 && reqEmRebind !== depEmRebind) {
        return jsonOut({
          ok: false,
          code: 'DEPLOYER_EMAIL_MISMATCH',
          error: '管理员邮箱必须与部署该 Google Apps Script 的 Google 账号 (' + depEmRebind + ') 一致'
        });
      }
      db.adminKey = incomingAdminKey;
      if (depEmRebind) db.adminEmail = depEmRebind;
      if (incomingKey) db.familyKey = incomingKey;
      persistSecurityPropsMeta(db, true);
      db.auditLogs = Array.isArray(db.auditLogs) ? db.auditLogs : [];
      db.auditLogs.push({
        id: 'aud_rebind_' + Date.now(),
        ts: new Date().toISOString(),
        tsMs: Date.now(),
        type: 'admin.key_rebound',
        severity: 'info',
        memberId: db.adminEmail || 'admin',
        title: '管理员通过重新部署预绑定云端脚本接管已有云端数据库',
        detail: '已将云端管理员密钥平滑更新为新部署脚本预绑定的本机密钥，原有成员席位、独立设备凭证与历史账本均完整保留。'
      });
      dirty = true;
    }

    var isAdmin = Boolean(db.adminKey && incomingAdminKey && db.adminKey === incomingAdminKey);
    if (isAdmin && incomingKey && db.familyKey !== incomingKey) {
      db.familyKey = incomingKey;
      dirty = true;
    }

    // 2) 非管理员强制鉴权：仅允许一次性邀请配对码兑换或每设备独立凭证 (SHA-256)，零共享密钥兼容后门
    if (!isAdmin) {
      if (incomingInviteToken || action === 'pair_invite') {
        var invSeat = findRosterByInviteToken(db.roster, incomingInviteToken);
        if (!invSeat) {
          return jsonOut({
            ok: false,
            code: 'INVITE_TOKEN_USED_OR_INVALID',
            error: '该一次性配对码已被使用或已重置失效，请联系家庭组管理员在「👥 成员」重新复制最新配对码'
          });
        }
        var prevPairedEm = String(req.previousPairedEmail || '').trim().toLowerCase();
        var freshCandSlug = String(req.freshCandidateDeviceSlug || '').trim();
        if (
          freshCandSlug &&
          /^[A-Za-z0-9._-]{4,80}$/.test(freshCandSlug) &&
          (!prevPairedEm || prevPairedEm !== invSeat.email)
        ) {
          callerDevSlug = freshCandSlug;
        }
        if (!callerDevSlug) {
          callerDevSlug = 'dev-paired-' + generateRandomHexServer(4);
        }
        req.deviceInfo = req.deviceInfo || {};
        req.deviceInfo.deviceSlug = callerDevSlug;
        if (db.revokedDevices && db.revokedDevices[callerDevSlug]) {
          delete db.revokedDevices[callerDevSlug];
        }
        // 一次性消费：立即轮换该席位的待用邀请码，使本次使用过的 AGYCAR-... 配对码永久作废！
        invSeat.pendingInviteToken = generateInviteTokenServer();
        invSeat.inviteConsumedAt = new Date().toISOString();

        var incomingEmHash = String(req.memberEmailHash || '').trim().toLowerCase();
        if (/^[a-f0-9]{64}$/.test(incomingEmHash) && !invSeat.boundEmailHash) {
          invSeat.boundEmailHash = incomingEmHash;
        }
        var isPrivPair = Boolean(
          invSeat.isPrivacySeat ||
            isPrivacySeatServer(invSeat.email) ||
            (db.policy && db.policy.privacyHashMode)
        );
        var pairCredHost = isPrivPair
          ? anonymizeHostnameServer(callerDevSlug)
          : req.deviceInfo && req.deviceInfo.hostname
          ? req.deviceInfo.hostname
          : 'PC';

        var issuedObj = issuePerDeviceCredential(
          db,
          invSeat.email,
          callerDevSlug,
          pairCredHost,
          false
        );
        issuedDeviceToken = issuedObj.plainToken;
        authenticatedDeviceCred = issuedObj.cred;

        req.memberId = invSeat.email;
        req.memberEmail = invSeat.email;
        req.memberName = invSeat.isPrivacySeat ? invSeat.displayName || '隐私席位' : invSeat.email;
        req.emailConfirmed = true;
        req.enrollCode = invSeat.enrollCode;
        enrolledMemberInfo = {
          email: invSeat.email,
          displayName: invSeat.displayName || invSeat.email,
          isPrivacySeat: Boolean(invSeat.isPrivacySeat || isPrivacySeatServer(invSeat.email)),
          boundEmailHash: invSeat.boundEmailHash || '',
          enrollCode: invSeat.enrollCode,
          assignedDeviceSlug: callerDevSlug
        };
        dirty = true;
      } else if (incomingDeviceToken) {
        var devTokHash = sha256HexServer(incomingDeviceToken);
        var cred = db.deviceCredentials[devTokHash] || null;
        if (!cred) {
          return jsonOut({
            ok: false,
            code: 'DEVICE_TOKEN_REVOKED',
            isDeviceRevoked: true,
            error: '设备访问凭证无效或已被家庭组管理员吊销，请联系管理员重新获取一次性配对码'
          });
        }
        var credSeat = db.roster ? db.roster[cred.email] : null;
        if (!credSeat || credSeat.active === false) {
          delete db.deviceCredentials[devTokHash];
          saveDb(store.file, store.folder, db);
          return jsonOut({
            ok: false,
            code: 'MEMBER_REMOVED',
            isDeviceRevoked: true,
            error: '您的家庭组成员席位已被管理员暂停或移除，访问凭证已失效'
          });
        }
        if (
          (cred.deviceSlug && db.revokedDevices && db.revokedDevices[cred.deviceSlug]) ||
          (callerDevSlug && cred.deviceSlug && callerDevSlug !== cred.deviceSlug)
        ) {
          return jsonOut({
            ok: false,
            code: 'DEVICE_REVOKED',
            isDeviceRevoked: true,
            error: '该电脑设备已被管理员吊销或设备标识不匹配'
          });
        }
        var incomingDevEmHash = String(req.memberEmailHash || '').trim().toLowerCase();
        if (/^[a-f0-9]{64}$/.test(incomingDevEmHash) && !credSeat.boundEmailHash) {
          credSeat.boundEmailHash = incomingDevEmHash;
          dirty = true;
        }
        cred.lastUsedAt = new Date().toISOString();
        heartbeatOnlyDirty = true;
        authenticatedDeviceCred = cred;
        callerDevSlug = cred.deviceSlug;
        req.deviceInfo = req.deviceInfo || {};
        req.deviceInfo.deviceSlug = cred.deviceSlug;
        req.memberId = cred.email;
        req.memberEmail = cred.email;
        req.memberName = credSeat.isPrivacySeat ? credSeat.displayName || '隐私席位' : cred.email;
        req.emailConfirmed = true;
        if (credSeat.enrollCode) req.enrollCode = credSeat.enrollCode;
      } else if (incomingAdminKey) {
        return jsonOut({
          ok: false,
          code: 'ADMIN_KEY_MISMATCH',
          error:
            '本机管理员密钥与您 Google Drive 中已有家庭组的旧密钥不一致：若需用本机新密钥直接接管原家庭组（保留全部成员与历史数据），请在「⚙️ 部署」点击「📋 复制云端脚本」粘贴覆盖到 script.google.com 并管理部署为新版本后再点同步；若您保存了旧恢复码 (AGYADM2-...)，也可先断开重置后导入恢复码。'
        });
      } else {
        return jsonOut({
          ok: false,
          code: 'AUTH_FAILED',
          error: '缺少独立设备访问凭证，请联系家庭组管理员获取一次性 AGYCAR-... 配对码'
        });
      }
    }

    if (isAdmin && req.otaPublicKeyPem && typeof req.otaPublicKeyPem === 'string') {
      if (db.otaPublicKeyPem !== req.otaPublicKeyPem) {
        db.otaPublicKeyPem = req.otaPublicKeyPem;
        dirty = true;
      }
    }

    // OTA 包拉取通道（需先通过上方设备凭证/密钥鉴权，被吊销或移出者无法拉取；免受最低版本门禁拦截以支持旧客户端自愈升级）
    if (action === 'fetch_ota') {
      var otaData = loadOtaReleaseFile(store.folder);
      if (!otaData) {
        return jsonOut({ ok: false, error: '云端尚无已发布的 OTA 热更新包' });
      }
      return jsonOut({
        ok: true,
        serverVersion: 5.0,
        otaPublicKeyPem: db.otaPublicKeyPem || otaData.otaPublicKeyPem || '',
        otaRelease: otaData
      });
    }

    // 最低客户端版本门禁 (426 拦截防卡旧版漏洞，附带 latestOta 供支持 OTA 的客户端自动静默自愈升级)
    if (
      !isAdmin &&
      db.policy &&
      db.policy.minClientVersion &&
      compareSemver(req.clientVersion || '1.0.0', db.policy.minClientVersion) < 0
    ) {
      return jsonOut({
        ok: false,
        code: 'CLIENT_VERSION_TOO_OLD',
        minClientVersion: db.policy.minClientVersion,
        latestOta: db.latestOta || null,
        otaPublicKeyPem: db.otaPublicKeyPem || '',
        error: '您的家庭组插件版本 (' + (req.clientVersion || '旧版') + ') 低于管理员要求的最低版本 v' + db.policy.minClientVersion + '，请稍候等待后台 OTA 自动升级或向管理员获取最新安装包。'
      });
    }

    if (isAdmin && req.memberEmail && req.memberEmail.indexOf('@') > 0) {
      var admEm = String(req.memberEmail).trim().toLowerCase();
      if (!db.roster[admEm]) {
        db.roster[admEm] = {
          email: admEm,
          displayName: String(req.displayName || admEm.split('@')[0]),
          role: 'admin',
          active: true,
          customQuotaPct: null,
          enrollCode: generateEnrollCode(),
          pendingInviteToken: generateInviteTokenServer(),
          createdAt: new Date().toISOString()
        };
        dirty = true;
      }
    }

    if (ensureRosterInviteTokens(db.roster)) {
      dirty = true;
    }

    if (action === 'claim_admin') {
      if (!incomingAdminKey) return jsonOut({ ok: false, error: '缺少 adminKey' });
      if (!db.adminKey) {
        db.adminKey = incomingAdminKey;
        db.adminEmail = String(req.memberEmail || '').trim().toLowerCase();
        isAdmin = true;
        dirty = true;
      } else if (db.adminKey !== incomingAdminKey) {
        return jsonOut({ ok: false, error: '管理员口令不匹配' });
      }
    }

    if (action === 'test_alert') {
      if (!isAdmin) return jsonOut({ ok: false, error: '仅管理员可测试告警通知' });
      if (req.policy) db.policy = mergePolicy(db.policy, req.policy);
      var testRes = maybeDispatchAlert(
        db,
        'test_' + Date.now(),
        '✅ [家庭组额度监控] 告警通道连通测试',
        '如果您收到此消息，说明 Google 邮件 / 群机器人 Webhook 推送已配置成功！',
        true
      );
      dirty = true;
      extraMeta = { testAlertResult: testRes };
    }

    if (action === 'publish_ota') {
      if (!isAdmin) return jsonOut({ ok: false, error: '仅管理员可发布全员 OTA 热更新包' });
      var otaPkg = req.otaRelease;
      if (!otaPkg || !otaPkg.version || !otaPkg.bundleGzipBase64 || !otaPkg.signatureBase64) {
        return jsonOut({ ok: false, error: 'OTA 热更新包结构不完整' });
      }
      saveOtaReleaseFile(store.folder, otaPkg);
      if (otaPkg.otaPublicKeyPem) {
        db.otaPublicKeyPem = String(otaPkg.otaPublicKeyPem);
      }
      db.officialCodeHashes = Array.isArray(db.officialCodeHashes) ? db.officialCodeHashes : [];
      if (db.latestOta && db.latestOta.codeHash && db.officialCodeHashes.indexOf(String(db.latestOta.codeHash)) < 0) {
        db.officialCodeHashes.push(String(db.latestOta.codeHash));
      }
      if (otaPkg.codeHash && db.officialCodeHashes.indexOf(String(otaPkg.codeHash)) < 0) {
        db.officialCodeHashes.push(String(otaPkg.codeHash));
      }
      if (db.officialCodeHashes.length > 30) {
        db.officialCodeHashes = db.officialCodeHashes.slice(-30);
      }
      db.latestOta = {
        version: String(otaPkg.version),
        sha256: String(otaPkg.sha256 || ''),
        codeHash: String(otaPkg.codeHash || ''),
        publishedAt: String(otaPkg.publishedAt || new Date().toISOString()),
        releaseNotes: String(otaPkg.releaseNotes || ''),
        sizeBytes: Number(otaPkg.sizeBytes || 0)
      };
      dirty = true;
    }

    if (action === 'clear_audit_logs') {
      if (!isAdmin) return jsonOut({ ok: false, error: '仅管理员可清空审计日志' });
      db.auditLogs = [];
      dirty = true;
    }

    if (!authenticatedDeviceCred && (action === 'enroll_by_code' || req.enrollCode)) {
      var matched = findRosterByCode(db.roster, req.enrollCode);
      if (!matched && action === 'enroll_by_code') {
        return jsonOut({ ok: false, error: '绑定码无效或已被管理员重置' });
      }
      if (matched) {
        if (matched.active === false) return jsonOut({ ok: false, error: '该家庭成员名额已被管理员暂停' });
        var curReqId = String(req.memberId || '').trim().toLowerCase();
        var canBindMatched =
          action === 'enroll_by_code' ||
          !curReqId ||
          curReqId.indexOf('@') < 0 ||
          curReqId === String(matched.email || '').toLowerCase();
        if (canBindMatched) {
          req.memberId = matched.email;
          req.memberEmail = matched.email;
          req.memberName = matched.email;
          req.emailConfirmed = true;
          enrolledMemberInfo = {
            email: matched.email,
            displayName: matched.displayName || matched.email,
            enrollCode: matched.enrollCode
          };
        }
      }
    }

    if (action === 'roster_upsert') {
      if (!isAdmin) return jsonOut({ ok: false, error: '仅管理员可管理花名册' });
      var rEmail = String(req.targetEmail || '').trim().toLowerCase();
      var wantPrivSeat = Boolean(req.createPrivacySeat) || !rEmail;
      if (wantPrivSeat && !rEmail) {
        rEmail = 'seat_' + generateRandomHexServer(5) + '@privacy.local';
      }
      if (!rEmail || rEmail.indexOf('@') < 1) return jsonOut({ ok: false, error: '请输入有效的 Google 邮箱，或留空创建零明文隐私席位' });
      var existingR = db.roster[rEmail];
      if (!existingR && countActiveRoster(db.roster) >= MAX_ACTIVE_ROSTER) {
        return jsonOut({ ok: false, error: '家庭组活跃成员已达 6 人上限' });
      }
      var customQ = req.customQuotaPct;
      if (customQ === '' || customQ === null) customQ = null;
      else if (customQ !== undefined && !isNaN(Number(customQ))) customQ = clampNum(customQ, 0, 100, null);
      else customQ = existingR && existingR.customQuotaPct !== undefined ? existingR.customQuotaPct : null;

      var isSeatPriv = Boolean(
        isPrivacySeatServer(rEmail) ||
          (existingR && existingR.isPrivacySeat) ||
          wantPrivSeat
      );
      var fallbackSeatNick = isSeatPriv
        ? '席位 #' + (existingR ? '' : countActiveRoster(db.roster) + 1)
        : rEmail.split('@')[0];
      var nextActive = req.targetActive !== undefined ? Boolean(req.targetActive) : (existingR ? existingR.active !== false : true);
      db.roster[rEmail] = {
        email: rEmail,
        displayName: String(req.targetDisplayName || (existingR && existingR.displayName) || fallbackSeatNick).trim(),
        role: rEmail === db.adminEmail ? 'admin' : 'member',
        isPrivacySeat: isSeatPriv,
        boundEmailHash: req.resetEmailHash ? '' : ((existingR && existingR.boundEmailHash) || ''),
        active: nextActive,
        customQuotaPct: customQ,
        enrollCode: req.regenerateCode || !existingR || !existingR.enrollCode ? generateEnrollCode() : existingR.enrollCode,
        pendingInviteToken:
          req.regenerateCode || !existingR || !existingR.pendingInviteToken
            ? generateInviteTokenServer()
            : existingR.pendingInviteToken,
        createdAt: (existingR && existingR.createdAt) || new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      if (!nextActive) {
        revokeDeviceCredentialsMatch(db, rEmail, '');
      }
      if (!db.members[rEmail]) {
        db.members[rEmail] = {
          memberId: rEmail,
          memberName: isSeatPriv ? db.roster[rEmail].displayName : rEmail,
          memberEmail: rEmail,
          displayName: db.roster[rEmail].displayName,
          emailConfirmed: true,
          devices: {},
          odometer: {},
          updatedAt: new Date().toISOString(),
          events: []
        };
      }
      dirty = true;
    }

    if (action === 'roster_remove') {
      if (!isAdmin) return jsonOut({ ok: false, error: '仅管理员可移除成员' });
      var delEm = String(req.targetEmail || '').trim().toLowerCase();
      delete db.roster[delEm];
      revokeDeviceCredentialsMatch(db, delEm, '');
      if (req.alsoDeleteEvents) delete db.members[delEm];
      dirty = true;
    }

    if (action === 'set_member_lock') {
      if (!isAdmin) return jsonOut({ ok: false, error: '仅管理员可手动锁定或解锁成员' });
      var lockEm = String(req.targetEmail || '').trim().toLowerCase();
      var shouldLock = Boolean(req.locked);
      var list = Array.isArray(db.policy.manualLockedEmails) ? db.policy.manualLockedEmails.slice() : [];
      list = list.filter(function(x) { return x !== lockEm; });
      if (shouldLock) list.push(lockEm);
      db.policy.manualLockedEmails = list;
      db.memberLocks = db.memberLocks || {};
      if (shouldLock) {
        db.memberLocks[lockEm] = Object.assign({}, db.memberLocks[lockEm] || {}, { manualLockAtMs: Date.now() });
      } else if (db.memberLocks[lockEm]) {
        delete db.memberLocks[lockEm].manualLockAtMs;
      }
      dirty = true;
    }

    if (action === 'set_device_revoked') {
      if (!isAdmin) return jsonOut({ ok: false, error: '仅管理员可吊销或恢复设备' });
      var tMem = String(req.targetMemberId || '').trim().toLowerCase();
      var tDev = String(req.targetDeviceSlug || '').trim();
      var revFlag = Boolean(req.revoked);
      db.revokedDevices = db.revokedDevices || {};
      if (revFlag) {
        db.revokedDevices[tDev] = { memberId: tMem, revokedAt: new Date().toISOString() };
        revokeDeviceCredentialsMatch(db, '', tDev);
      } else {
        delete db.revokedDevices[tDev];
      }
      if (db.members[tMem] && db.members[tMem].devices && db.members[tMem].devices[tDev]) {
        db.members[tMem].devices[tDev].revoked = revFlag;
      }
      dirty = true;
    }

    // 彻底移除装错的电脑设备条目及其上传的历史残留数据
    if (action === 'purge_device') {
      if (!isAdmin) return jsonOut({ ok: false, error: '仅管理员可移除设备及清理数据' });
      var pMem = String(req.targetMemberId || '').trim().toLowerCase();
      var pDev = String(req.targetDeviceSlug || '').trim();
      if (!pMem || !pDev) return jsonOut({ ok: false, error: '缺少成员或设备标识' });
      db.revokedDevices = db.revokedDevices || {};
      db.revokedDevices[pDev] = { memberId: pMem, revokedAt: new Date().toISOString(), purged: true };
      revokeDeviceCredentialsMatch(db, '', pDev);
      var removedCount = 0;
      if (db.members[pMem]) {
        if (db.members[pMem].devices) {
          delete db.members[pMem].devices[pDev];
        }
        var oldEvs = db.members[pMem].events || [];
        var clearUntagged = Boolean(req.alsoClearUntagged);
        db.members[pMem].events = oldEvs.filter(function(ev) {
          if (!Array.isArray(ev)) return false;
          var evDev = String(ev[8] || '');
          if (evDev === pDev) {
            removedCount++;
            return false;
          }
          if (clearUntagged && !evDev) {
            removedCount++;
            return false;
          }
          return true;
        });
        if (clearUntagged) {
          db.members[pMem].resyncEpoch = Date.now();
        }
      }
      db.policy.baselineResetAtMs = Date.now();
      extraMeta = { purgedEventsCount: removedCount };
      dirty = true;
    }

    // 重置某位成员的混杂历史记录（支持 'resync_online' 让在线正确设备干净重传，或 'cutoff_now' 从当前时刻重新起算）
    if (action === 'reset_member_events') {
      if (!isAdmin) return jsonOut({ ok: false, error: '仅管理员可重置成员历史记录' });
      var rstMem = String(req.targetMemberId || '').trim().toLowerCase();
      var rstMode = String(req.resetMode || 'resync_online');
      if (db.members[rstMem]) {
        db.members[rstMem].events = [];
        db.members[rstMem].resyncEpoch = Date.now();
        if (rstMode === 'cutoff_now') {
          db.members[rstMem].cutoffSec = nowSec;
        }
      }
      db.policy.baselineResetAtMs = Date.now();
      dirty = true;
    }

    if (action === 'update_policy' || (req.policy && typeof req.policy === 'object')) {
      if (!isAdmin) return jsonOut({ ok: false, error: '仅管理员可修改配额与采集策略' });
      var prevInterval = db.policy ? db.policy.collectionIntervalMinutes : 5;
      var prevPaused = db.policy ? db.policy.collectionPaused : false;
      db.policy = mergePolicy(db.policy, req.policy || {});
      db.policy.updatedAt = new Date().toISOString();
      db.policy.updatedBy = String(req.memberEmail || req.memberName || 'admin');
      if (db.policy.collectionIntervalMinutes !== prevInterval || db.policy.collectionPaused !== prevPaused) {
        db.quotaHistory = [];
      }
      dirty = true;
    }

    callerDevSlug = req.deviceInfo && req.deviceInfo.deviceSlug ? String(req.deviceInfo.deviceSlug) : callerDevSlug;
    var isCallerDeviceRevoked = Boolean(callerDevSlug && db.revokedDevices && db.revokedDevices[callerDevSlug]);

    // 同步成员数据 + 防作弊审计 (session.wipe & lock.bypassed)
    if ((action === 'sync' || action === 'enroll_by_code' || action === 'pair_invite' || action === 'heartbeat') && req.memberId) {
      var memberId = String(req.memberId).trim().toLowerCase();
      var memberEmail = String(req.memberEmail || req.memberName || memberId).trim();
      var rosterEntry = db.roster[memberId] || null;
      var isMemberDeactivated = Boolean(rosterEntry && rosterEntry.active === false);
      var providedCode = String(req.enrollCode || '').trim().toUpperCase();
      var expectedCode = rosterEntry && rosterEntry.enrollCode ? String(rosterEntry.enrollCode).trim().toUpperCase() : '';
      var isTargetAdminSeat = Boolean(db.adminEmail && memberId === String(db.adminEmail).toLowerCase());
      var isVerifiedByDeviceToken = Boolean(authenticatedDeviceCred && authenticatedDeviceCred.email === memberId);

      // 【防作弊 0：防改邮箱栽赃嫁祸】
      // 1) 非管理员口令访问管理员名额（如管理员的第二台 CLI 电脑），必须持有已绑定的独立设备凭证或管理员专属绑定码；
      // 2) 开启「仅凭绑定码接入 (strictRosterOnly)」或该成员已激活过 (codeBound)，每次同步均强校验设备凭证或专属绑定码！
      if (!isAdmin && !isVerifiedByDeviceToken && isTargetAdminSeat && (!expectedCode || providedCode !== expectedCode)) {
        appendAuditLog(db, {
          type: 'auth.impersonate',
          severity: 'high',
          memberId: memberId,
          title: '安全拦截：无有效凭证尝试写入管理员席位 (' + memberId + ')',
          detail: '设备 ' + (callerDevSlug || 'unknown') + ' 未提供管理员设备凭证或管理员口令，尝试向管理员席位同步数据，已被云端拒绝。'
        }, true);
        saveDb(store.file, store.folder, db);
        return jsonOut({
          ok: false,
          code: 'ENROLL_CODE_REQUIRED',
          error: '安全防伪拦截：访问管理员名额必须提供专属绑定码 (AGY-XXXX-XXXX)'
        });
      }

      if (db.policy && db.policy.strictRosterOnly && !isAdmin && !rosterEntry) {
        return jsonOut({
          ok: false,
          code: 'ROSTER_REQUIRED',
          error: '管理员已开启实名花名册准入，请输入管理员分配的专属绑定码 (AGY-XXXX-XXXX)'
        });
      }

      var existingMemForAuth = db.members[memberId] || null;
      var seatRequiresCode = Boolean(
        !isAdmin &&
        !isVerifiedByDeviceToken &&
        rosterEntry &&
        expectedCode &&
        ((db.policy && db.policy.strictRosterOnly) || (existingMemForAuth && existingMemForAuth.codeBound) || providedCode)
      );
      if (seatRequiresCode && providedCode !== expectedCode) {
        appendAuditLog(db, {
          type: 'auth.impersonate',
          severity: 'high',
          memberId: memberId,
          title: '高危拦截：专属绑定码不匹配，疑似改配置冒充他人 (' + memberId + ')',
          detail: '设备 ' + (callerDevSlug || 'unknown') + ' 未携带 ' + memberId + ' 的有效专属绑定码尝试写入数据，已被云端拦截拒绝。'
        }, true);
        saveDb(store.file, store.folder, db);
        return jsonOut({
          ok: false,
          code: 'ENROLL_CODE_REQUIRED',
          error: '安全防伪校验失败：请使用管理员分配给您的专属绑定码 (AGY-XXXX-XXXX) 重新绑定身份'
        });
      }

      if (!isCallerDeviceRevoked && !isMemberDeactivated) {
        var prevId = req.previousMemberId ? String(req.previousMemberId).trim().toLowerCase() : '';
        var migratedEvents = [];
        // 严格防越权合并：仅允许迁移本人当前设备尚未绑定邮箱前产生的临时设备号记录（不含 @ 且不在花名册中），严禁跨成员/跨邮箱删除或吞并数据！
        var canMigrateUnboundSelf = Boolean(
          prevId &&
          prevId !== memberId &&
          prevId.indexOf('@') < 0 &&
          callerDevSlug &&
          prevId === String(callerDevSlug).toLowerCase() &&
          !db.roster[prevId] &&
          db.members[prevId] &&
          !db.members[prevId].emailConfirmed
        );
        if (canMigrateUnboundSelf) {
          migratedEvents = db.members[prevId].events || [];
          delete db.members[prevId];
          dirty = true;
        }

        var isBrandNewMember = !db.members[memberId];
        if (isBrandNewMember) {
          db.members[memberId] = {
            memberId: memberId,
            memberName: memberEmail,
            memberEmail: memberEmail,
            displayName: rosterEntry ? rosterEntry.displayName : '',
            emailConfirmed: Boolean(req.emailConfirmed),
            devices: {},
            odometer: {},
            updatedAt: new Date().toISOString(),
            events: []
          };
          dirty = true;
        }

        var member = db.members[memberId];
        if (isVerifiedByDeviceToken || (providedCode && expectedCode && providedCode === expectedCode)) {
          if (!member.codeBound) {
            member.codeBound = true;
            dirty = true;
          }
        }
        if (memberEmail && member.memberEmail !== memberEmail) {
          member.memberName = memberEmail;
          member.memberEmail = memberEmail;
          dirty = true;
        }
        if (rosterEntry && rosterEntry.displayName && member.displayName !== rosterEntry.displayName) {
          member.displayName = rosterEntry.displayName;
          dirty = true;
        }
        if (req.emailConfirmed !== undefined && member.emailConfirmed !== Boolean(req.emailConfirmed)) {
          member.emailConfirmed = Boolean(req.emailConfirmed);
          dirty = true;
        }
        if (callerDevSlug) {
          member.devices = member.devices || {};
          var prevDev = member.devices[callerDevSlug] || {};
          var rawAcctSt = String(req.deviceInfo.accountStatus || prevDev.accountStatus || 'unverified');
          var validAcctSt =
            rawAcctSt === 'verified' ||
            rawAcctSt === 'mismatch' ||
            rawAcctSt === 'api_key' ||
            rawAcctSt === 'unbound'
              ? rawAcctSt
              : 'unverified';
          var repCodeHash = String(req.deviceInfo.codeHash || prevDev.codeHash || '');
          var repVer = String(req.clientVersion || prevDev.clientVersion || '');
          if (isAdmin && repCodeHash) {
            db.officialCodeHashes = Array.isArray(db.officialCodeHashes) ? db.officialCodeHashes : [];
            if (db.officialCodeHashes.indexOf(repCodeHash) < 0) {
              db.officialCodeHashes.push(repCodeHash);
              if (db.officialCodeHashes.length > 30) db.officialCodeHashes = db.officialCodeHashes.slice(-30);
            }
          }
          var isKnownHistoricalOfficialHash = Boolean(
            repCodeHash &&
            Array.isArray(db.officialCodeHashes) &&
            db.officialCodeHashes.indexOf(repCodeHash) >= 0
          );
          var isHashMismatchOnLatest = Boolean(
            !isAdmin &&
            db.latestOta &&
            db.latestOta.codeHash &&
            repCodeHash &&
            !isKnownHistoricalOfficialHash &&
            repVer === String(db.latestOta.version || '') &&
            repCodeHash !== String(db.latestOta.codeHash)
          );
          var forceAnonHost = Boolean(
            !isAdmin &&
              ((rosterEntry && rosterEntry.isPrivacySeat) ||
                isPrivacySeatServer(memberId) ||
                (db.policy && db.policy.privacyHashMode))
          );
          var nextHost = forceAnonHost
            ? anonymizeHostnameServer(callerDevSlug)
            : String(req.deviceInfo.hostname || prevDev.hostname || 'PC').slice(0, 64);
          var nextPlat = String(req.deviceInfo.platform || prevDev.platform || '').slice(0, 24);
          if (
            !member.devices[callerDevSlug] ||
            prevDev.clientVersion !== repVer ||
            prevDev.codeHash !== repCodeHash ||
            prevDev.accountStatus !== validAcctSt ||
            prevDev.hostname !== nextHost ||
            Boolean(prevDev.revoked) !== false
          ) {
            dirty = true;
          } else {
            heartbeatOnlyDirty = true;
          }
          member.devices[callerDevSlug] = {
            deviceSlug: callerDevSlug,
            hostname: nextHost,
            platform: nextPlat,
            clientVersion: repVer,
            codeHash: repCodeHash,
            codeTampered: isHashMismatchOnLatest,
            accountStatus: validAcctSt,
            lastSeenAt: new Date().toISOString(),
            revoked: false
          };
          if (isHashMismatchOnLatest) {
            appendAuditLog(db, {
              type: 'code.tamper',
              severity: 'high',
              memberId: memberId,
              title: '检测到成员设备核心代码指纹与官方签名版不一致 (' + memberId + ')',
              detail: '设备 ' + nextHost + ' (v' + repVer + ') 上报的代码哈希 (' + repCodeHash.slice(0, 10) + ') 与官方发布签名不符，疑似修改了本地插件文件。'
            }, true);
            dirty = true;
          }
        }
        member.updatedAt = new Date().toISOString();

        // 接收客户端上报的本地会话减少 (session.wipe，中性记录防误判) 或代码自愈 (code.tamper) 信号（单次最多处理 50 条并返回已处理条数防丢队列）
        if (Array.isArray(req.tamperSignals)) {
          var sigLimit = Math.min(50, req.tamperSignals.length);
          extraMeta = Object.assign({}, extraMeta || {}, { acceptedTamperSignals: sigLimit });
          for (var ti = 0; ti < sigLimit; ti++) {
            var sig = req.tamperSignals[ti];
            if (!sig) continue;
            if (sig.type === 'session.wipe') {
              appendAuditLog(db, {
                type: 'session.wipe',
                severity: 'warn',
                memberId: memberId,
                title: '本地历史会话文件减少 (' + memberId + ')',
                detail: sanitizeSignalDetailServer(
                  sig.detail,
                  '检测到本地历史对话文件清理或步骤减少；云端已按高水位保留此前已统计用量。'
                )
              }, false);
              dirty = true;
            } else if (sig.type === 'code.tamper') {
              appendAuditLog(db, {
                type: 'code.tamper',
                severity: 'high',
                memberId: memberId,
                title: '检测到本地插件配置或核心文件被修改，已自动恢复 (' + memberId + ')',
                detail: sanitizeSignalDetailServer(
                  sig.detail,
                  '客户端检测到核心脚本或钩子配置被改动，已通过官方 Ed25519 数字签名包恢复。'
                )
              }, true);
              dirty = true;
            }
          }
        }

        var incomingEvents = Array.isArray(req.events) ? req.events.slice(0, MAX_EVENTS_PER_REQ) : [];

        // 检查被熔断/手动锁定后是否绕过本地钩子继续调用 (lock.bypassed，留 3 分钟在途宽限期)
        db.memberLocks = db.memberLocks || {};
        var mLock = db.memberLocks[memberId];
        if (req.activePoolLocks && typeof req.activePoolLocks === 'object') {
          mLock = mLock || {};
          mLock.pools = mLock.pools || {};
          for (var pk in req.activePoolLocks) {
            if (req.activePoolLocks[pk] && !mLock.pools[pk]) {
              mLock.pools[pk] = Date.now();
              dirty = true;
            } else if (!req.activePoolLocks[pk] && mLock.pools && mLock.pools[pk]) {
              delete mLock.pools[pk];
              dirty = true;
            }
          }
          db.memberLocks[memberId] = mLock;
        }

        if (mLock && incomingEvents.length > 0) {
          var manualLockMs = mLock.manualLockAtMs || 0;
          for (var ei = 0; ei < incomingEvents.length; ei++) {
            var iev = incomingEvents[ei];
            if (!Array.isArray(iev)) continue;
            var evMs = Number(iev[1] || 0) * 1000;
            var evPool = classifyPoolServer(iev[2]);
            var poolLockMs = (mLock.pools && mLock.pools[evPool]) || 0;
            var effLockMs = manualLockMs > 0 ? manualLockMs : poolLockMs;
            if (effLockMs > 0 && evMs > effLockMs + 3 * 60 * 1000) {
              appendAuditLog(db, {
                type: 'lock.bypassed',
                severity: 'high',
                memberId: memberId,
                title: '锁定生效后仍产生新模型消耗 (' + memberId + ')',
                detail: '该成员在触发限额暂停或被管理员锁定 3 分钟宽限期后，仍在 ' + evPool + ' 池产生了新调用 (' + String(iev[2] || '').slice(0, 40) + ')。'
              }, true);
              dirty = true;
              break;
            }
          }
        }

        if (req.purgeLegacyUnhashedEvents) {
          member.events = (member.events || []).filter(function(ev) {
            return Array.isArray(ev) && (String(ev[0] || '').indexOf('h_') === 0 || String(ev[0] || '').indexOf('b15_') === 0);
          });
          dirty = true;
        }
        var memberCutoffSec = Math.max(cutoffSec, Number(member.cutoffSec || 0));
        if (migratedEvents.length > 0 || incomingEvents.length > 0) {
          var baseEvents = migratedEvents.length > 0
            ? mergeEventsMonotonic(member.events, migratedEvents, memberCutoffSec, nowSec, callerDevSlug)
            : (member.events || []);
          member.events = mergeEventsMonotonic(baseEvents, incomingEvents, memberCutoffSec, nowSec, callerDevSlug);
          dirty = true;
        }
      }
    }

    // 【官方配额读数与满池基准仅采信家庭组管理员授权设备（或管理员显式开启的已核验成员 CLI 辅助补采）】
    var admEmailNorm = db.adminEmail ? String(db.adminEmail).toLowerCase() : '';
    var admRosterObj = admEmailNorm && db.roster ? db.roster[admEmailNorm] : null;
    var reqMemNormForAuth = req.memberId ? String(req.memberId).trim().toLowerCase() : '';
    var reqCodeNormForAuth = String(req.enrollCode || '').trim().toUpperCase();
    var authedCredEmailNorm =
      authenticatedDeviceCred && authenticatedDeviceCred.email
        ? String(authenticatedDeviceCred.email).trim().toLowerCase()
        : '';
    var isCredBoundToAdminSeat = Boolean(
      !isCallerDeviceRevoked &&
      authedCredEmailNorm &&
      ((admEmailNorm && authedCredEmailNorm === admEmailNorm) ||
        (db.roster &&
          db.roster[authedCredEmailNorm] &&
          db.roster[authedCredEmailNorm].role === 'admin' &&
          db.roster[authedCredEmailNorm].active !== false))
    );
    var hasVerifiedAdminEnrollCode = Boolean(
      !isCallerDeviceRevoked &&
      (isCredBoundToAdminSeat ||
        (admEmailNorm &&
          reqMemNormForAuth === admEmailNorm &&
          admRosterObj &&
          admRosterObj.enrollCode &&
          reqCodeNormForAuth === String(admRosterObj.enrollCode).trim().toUpperCase()))
    );
    var isAdminOwnAuthority = Boolean(isAdmin || hasVerifiedAdminEnrollCode);

    var prevOffObj = db.anchors && db.anchors.officialQuota;
    var prevOffCapturedMs = (prevOffObj && prevOffObj.capturedAt && Date.parse(prevOffObj.capturedAt)) || 0;
    var hasFreshAdminOfficialQuota = Boolean(
      prevOffObj &&
      prevOffObj.authorityTier === 'admin' &&
      prevOffCapturedMs > 0 &&
      Date.now() - prevOffCapturedMs < 15 * 60 * 1000
    );
    var isVerifiedActiveMemberForCli = Boolean(
      !isCallerDeviceRevoked &&
      authenticatedDeviceCred &&
      authenticatedDeviceCred.email &&
      db.roster &&
      db.roster[authenticatedDeviceCred.email] &&
      db.roster[authenticatedDeviceCred.email].active !== false &&
      req.deviceInfo &&
      req.deviceInfo.accountStatus === 'verified'
    );
    var isMemberCliFallbackEnabled = Boolean(db.policy && db.policy.allowMemberCliQuotaFallback);
    var isAllowedMemberCliFallback = Boolean(
      !isAdminOwnAuthority &&
      isMemberCliFallbackEnabled &&
      isVerifiedActiveMemberForCli &&
      !hasFreshAdminOfficialQuota
    );
    var isTrustedQuotaAuthority = Boolean(isAdminOwnAuthority || isAllowedMemberCliFallback);

    if (!isTrustedQuotaAuthority && (req.quotaSnapshot || req.anchors)) {
      // 若管理员已开启成员 CLI 辅助补采，仅因管理员 15 分钟内刚上报过而忽略本次成员冗余快照时，不记为伪造告警
      var isBenignFallbackSkip = Boolean(
        !isAdminOwnAuthority &&
        isMemberCliFallbackEnabled &&
        isVerifiedActiveMemberForCli &&
        hasFreshAdminOfficialQuota
      );
      if (!isBenignFallbackSkip && compareSemver(String(req.clientVersion || '0.0.0'), '4.7.2') >= 0) {
        appendAuditLog(db, {
          type: 'quota.spoof',
          severity: 'high',
          memberId: reqMemNormForAuth || 'unknown',
          title: '拦截未授权成员设备上传全局官方配额读数 (' + (reqMemNormForAuth || 'unknown') + ')',
          detail: '非管理员配额权威源（或未通过家庭组账号核验）上传的 quotaSnapshot / anchors 已被云端丢弃拦截。'
        }, true);
        dirty = true;
      }
    }

    if (isTrustedQuotaAuthority && req.anchors && typeof req.anchors === 'object') {
      var sanitizedAnchors = sanitizeIncomingOfficialAnchorsServer(
        req.anchors,
        db.anchors || {},
        isAdminOwnAuthority ? 'admin' : 'member_fallback',
        String(req.memberEmail || req.memberName || 'agy_cli')
      );
      if (sanitizedAnchors) {
        db.anchors = sanitizedAnchors;
        dirty = true;
      }
    }

    // 接收单人掉额换算率样本 (solo-rate)：仅限持有 adminKey 的管理员主机（拥有完整非脱敏成员明细）
    if (isAdmin && Array.isArray(req.newSoloSamples) && req.newSoloSamples.length > 0) {
      db.soloSamples = Array.isArray(db.soloSamples) ? db.soloSamples : [];
      var existingSoloKeys = {};
      for (var si = 0; si < db.soloSamples.length; si++) {
        existingSoloKeys[db.soloSamples[si].key] = true;
      }
      for (var nsi = 0; nsi < req.newSoloSamples.length; nsi++) {
        var ns = req.newSoloSamples[nsi];
        if (ns && ns.key && !existingSoloKeys[ns.key]) {
          db.soloSamples.push(ns);
          existingSoloKeys[ns.key] = true;
          dirty = true;
        }
      }
      if (db.soloSamples.length > MAX_SOLO_SAMPLES) {
        db.soloSamples = db.soloSamples.slice(db.soloSamples.length - MAX_SOLO_SAMPLES);
      }
    }

    if (isTrustedQuotaAuthority && req.quotaSnapshot && typeof req.quotaSnapshot === 'object') {
      db.quotaHistory = Array.isArray(db.quotaHistory) ? db.quotaHistory : [];
      var snap = req.quotaSnapshot;
      var rawSnapTs = Number(snap.tsMs || 0);
      // 防止未来时间戳污染冻结历史队列
      if (!rawSnapTs || rawSnapTs > Date.now() + 2 * 60 * 1000) {
        snap.tsMs = Date.now();
      }
      if (snap.buckets && typeof snap.buckets === 'object') {
        for (var sbid in snap.buckets) {
          var sbObj = snap.buckets[sbid];
          if (sbObj && typeof sbObj === 'object') {
            if (sbObj.remainingPct !== null && sbObj.remainingPct !== undefined) {
              sbObj.remainingPct = clampNum(sbObj.remainingPct, 0, 100, 100);
            }
            if (sbObj.usedPct !== null && sbObj.usedPct !== undefined) {
              sbObj.usedPct = clampNum(sbObj.usedPct, 0, 100, 0);
            }
          }
        }
      }
      var lastSnap = db.quotaHistory.length > 0 ? db.quotaHistory[db.quotaHistory.length - 1] : null;
      if (!lastSnap || Number(snap.tsMs || 0) - Number(lastSnap.tsMs || 0) >= 60000) {
        db.quotaHistory.push(snap);
        if (db.quotaHistory.length > MAX_QUOTA_SNAPSHOTS) {
          db.quotaHistory = db.quotaHistory.slice(db.quotaHistory.length - MAX_QUOTA_SNAPSHOTS);
        }
        dirty = true;
      }
      // 官方池低余额保底告警推送
      if (db.policy && db.policy.reservePoolRemainingPct > 0 && snap.buckets) {
        for (var bid in snap.buckets) {
          var bInfo = snap.buckets[bid];
          if (bInfo && bInfo.remainingPct !== null && bInfo.remainingPct < db.policy.reservePoolRemainingPct) {
            maybeDispatchAlert(
              db,
              'low_pool:' + bid,
              '⚠️ [家庭组共享池低余额预警] ' + bid + ' 仅剩 ' + bInfo.remainingPct.toFixed(1) + '%',
              '官方 ' + bid + ' 共享池当前剩余额度 (' + bInfo.remainingPct.toFixed(1) + '%) 已低于设定的 ' + db.policy.reservePoolRemainingPct + '% 警戒线。',
              false
            );
          }
        }
      }
    }

    if (isAdmin && req.learnedBaselines && db.policy && db.policy.autoCalibrateBaseline) {
      var lb = req.learnedBaselines;
      var lockedB = (db.policy && db.policy.lockedBaselines) || {};
      var floors = (db.policy && db.policy.cleanFloorBaselines) || {};
      db.policy.cleanFloorBaselines = floors;
      if (lb.cleanFloorBaselines && typeof lb.cleanFloorBaselines === 'object') {
        for (var fk in lb.cleanFloorBaselines) {
          var fv = Number(lb.cleanFloorBaselines[fk] || 0);
          if (fv > 0 && (!floors[fk] || fv > floors[fk] * 0.95)) {
            floors[fk] = Math.round(fv * 100) / 100;
            dirty = true;
          }
        }
      }
      if (lb.lockedBaselines && typeof lb.lockedBaselines === 'object') {
        db.policy.lockedBaselines = Object.assign({}, lockedB, lb.lockedBaselines);
        lockedB = db.policy.lockedBaselines;
        dirty = true;
      }
      // 单向防缩水棘轮：后台学习绝不允许覆盖已锁定桶，也绝不允许跌破纯净簇下限的 88%（防偷跑洗白基准）
      var canApplyLearned = function(bid, val, minV) {
        if (lockedB[bid] || !(val >= minV)) return false;
        if (floors[bid] && val < floors[bid] * 0.88) return false;
        return true;
      };
      if (canApplyLearned('gemini-5h', lb.gemini5hPool100Usd, 10)) { db.policy.gemini5hPool100Usd = Math.round(lb.gemini5hPool100Usd * 100) / 100; dirty = true; }
      if (canApplyLearned('gemini-weekly', lb.geminiWeeklyPool100Usd, 20)) { db.policy.geminiWeeklyPool100Usd = Math.round(lb.geminiWeeklyPool100Usd * 100) / 100; dirty = true; }
      if (canApplyLearned('3p-5h', lb.p35hPool100Usd, 5)) { db.policy.p35hPool100Usd = Math.round(lb.p35hPool100Usd * 100) / 100; dirty = true; }
      if (canApplyLearned('3p-weekly', lb.p3WeeklyPool100Usd, 10)) { db.policy.p3WeeklyPool100Usd = Math.round(lb.p3WeeklyPool100Usd * 100) / 100; dirty = true; }
    }

    if (issuedDeviceToken) {
      extraMeta = Object.assign({}, extraMeta || {}, { issuedDeviceToken: issuedDeviceToken });
    }
    var nowMsForFlush = Date.now();
    var dueHeartbeatFlush =
      heartbeatOnlyDirty && nowMsForFlush - Number(db.lastDriveSaveMs || 0) >= HEARTBEAT_DRIVE_FLUSH_MS;
    if (dirty || !store.existed || dueHeartbeatFlush) {
      db.updatedAt = new Date().toISOString();
      db.lastDriveSaveMs = nowMsForFlush;
      saveDb(store.file, store.folder, db);
    } else {
      writeDbToCache(db);
    }

    return buildResponseJson(db, req, isAdmin, enrolledMemberInfo, extraMeta);
  } catch (err) {
    var safeErrMsg = String(err && err.message ? err.message : '服务器内部处理异常').slice(0, 180);
    return jsonOut({ ok: false, error: safeErrMsg });
  } finally {
    lock.releaseLock();
  }
}

function aggregatePeerEventsForMemberView(events, cutoffSec) {
  var buckets = {};
  if (!Array.isArray(events)) return [];
  for (var i = 0; i < events.length; i++) {
    var ev = events[i];
    if (!Array.isArray(ev)) continue;
    var ts = Number(ev[1] || 0);
    if (ts < cutoffSec) continue;
    var slotSec = Math.floor(ts / 900) * 900;
    var mod = String(ev[2] || 'unknown');
    var inTok = Math.max(0, Number(ev[3] || 0));
    var crTok = Math.max(0, Number(ev[4] || 0));
    var outTok = Math.max(0, Number(ev[5] || 0));
    var cwTok = Math.max(0, Number(ev[6] || 0));
    var inv = Math.max(1, Math.floor(Number(ev[7] || 1)));
    var isLongCtx = mod.toLowerCase().indexOf('carbon') >= 0 && (inTok + crTok) / inv > 200000;
    var bKey = 'b15_' + slotSec + '_' + mod + (isLongCtx ? '_lc' : '');
    if (!buckets[bKey]) {
      buckets[bKey] = [bKey, ts, mod, 0, 0, 0, 0, 0, ''];
    } else if (ts > buckets[bKey][1]) {
      buckets[bKey][1] = ts;
    }
    buckets[bKey][3] += inTok;
    buckets[bKey][4] += crTok;
    buckets[bKey][5] += outTok;
    buckets[bKey][6] += cwTok;
    buckets[bKey][7] += inv;
  }
  var out = [];
  for (var k in buckets) {
    if (Object.prototype.hasOwnProperty.call(buckets, k)) out.push(buckets[k]);
  }
  out.sort(function(a, b) { return a[1] - b[1]; });
  return out;
}

function stripEmailDomainForNickname(displayOrEmail, fallbackLabel) {
  var raw = String(displayOrEmail || '').trim();
  if (!raw || isPrivacySeatServer(raw)) return fallbackLabel;
  var at = raw.indexOf('@');
  if (at > 0) return raw.slice(0, at);
  return raw;
}

function buildResponseJson(db, req, isAdmin, enrolledMemberInfo, extraMeta) {
  var callerDevSlug = req.deviceInfo && req.deviceInfo.deviceSlug ? String(req.deviceInfo.deviceSlug) : '';
  var isCallerDeviceRevoked = Boolean(callerDevSlug && db.revokedDevices && db.revokedDevices[callerDevSlug]);
  var callerEmailNorm = String(req.memberEmail || req.memberId || '').trim().toLowerCase();
  var activeDevTokOut = String(req.deviceToken || (extraMeta && extraMeta.issuedDeviceToken) || '').trim();
  var verifiedCredOut =
    !isAdmin && activeDevTokOut && db.deviceCredentials
      ? db.deviceCredentials[sha256HexServer(activeDevTokOut)] || null
      : null;
  if (!isAdmin && verifiedCredOut && verifiedCredOut.email) {
    callerEmailNorm = String(verifiedCredOut.email).toLowerCase();
  } else if (!isAdmin && enrolledMemberInfo && enrolledMemberInfo.email) {
    callerEmailNorm = String(enrolledMemberInfo.email).toLowerCase();
  }
  var cutoffSec = Math.floor(Date.now() / 1000) - RETENTION_SECONDS;

  var safeRoster = {};
  var safeMembers = {};
  var safeMemberLocks = {};
  var safePolicy = Object.assign({}, db.policy || defaultPolicy());

  if (isAdmin) {
    for (var rk in db.roster) {
      if (Object.prototype.hasOwnProperty.call(db.roster, rk)) {
        var item = db.roster[rk];
        safeRoster[rk] = {
          email: item.email,
          displayName: item.displayName,
          role: item.role,
          isPrivacySeat: Boolean(item.isPrivacySeat || isPrivacySeatServer(item.email)),
          boundEmailHashPrefix: item.boundEmailHash ? String(item.boundEmailHash).slice(0, 12) : '',
          active: item.active !== false,
          customQuotaPct: item.customQuotaPct !== undefined ? item.customQuotaPct : null,
          enrollCode: item.enrollCode,
          inviteToken: item.pendingInviteToken,
          createdAt: item.createdAt
        };
      }
    }
    safeMembers = db.members || {};
    safeMemberLocks = db.memberLocks || {};
  } else {
    // 非管理员最小必要数据脱敏：隐藏其他成员邮箱、电脑主机名、设备列表、单步会话 ID 与防作弊审计明细，仅保留昵称、本人白名单状态与 15 分钟聚合统计桶
    safePolicy.webhookUrl = safePolicy.webhookUrl ? '***' : '';
    safePolicy.notifyEmailTo = safePolicy.notifyEmailTo ? '***' : '';
    safePolicy.webhookTelegramChatId = '';
    safePolicy.updatedBy = safePolicy.updatedBy ? 'admin' : '';
    safePolicy.exemptEmails =
      Array.isArray(safePolicy.exemptEmails) && callerEmailNorm
        ? safePolicy.exemptEmails.filter(function(em) {
            return String(em || '').trim().toLowerCase() === callerEmailNorm;
          })
        : [];

    var allKeysMap = {};
    var rk2, mk2;
    for (rk2 in db.roster) {
      if (Object.prototype.hasOwnProperty.call(db.roster, rk2)) allKeysMap[String(rk2).toLowerCase()] = true;
    }
    for (mk2 in db.members) {
      if (Object.prototype.hasOwnProperty.call(db.members, mk2)) allKeysMap[String(mk2).toLowerCase()] = true;
    }
    var sortedKeys = Object.keys(allKeysMap).sort(function(a, b) {
      var ra = db.roster && db.roster[a];
      var rb = db.roster && db.roster[b];
      var admA = (ra && ra.role === 'admin') || a === String(db.adminEmail || '').toLowerCase();
      var admB = (rb && rb.role === 'admin') || b === String(db.adminEmail || '').toLowerCase();
      if (admA !== admB) return admA ? -1 : 1;
      var ta = (ra && ra.createdAt && Date.parse(ra.createdAt)) || Number.MAX_SAFE_INTEGER;
      var tb = (rb && rb.createdAt && Date.parse(rb.createdAt)) || Number.MAX_SAFE_INTEGER;
      if (ta !== tb) return ta - tb;
      return a < b ? -1 : a > b ? 1 : 0;
    });

    var aliasMap = {};
    for (var idx = 0; idx < sortedKeys.length; idx++) {
      var origKey = sortedKeys[idx];
      var isSelfRow = Boolean(callerEmailNorm && origKey === callerEmailNorm);
      var outKey = isSelfRow ? origKey : 'member_seat_' + (idx + 1);
      aliasMap[origKey] = outKey;
      var rOrig = db.roster ? db.roster[origKey] : null;
      var mOrig = db.members ? db.members[origKey] : null;
      var synthCreatedIso = new Date(1700000000000 + (idx + 1) * 1000).toISOString();
      var nick = stripEmailDomainForNickname(
        (rOrig && rOrig.displayName) || (mOrig && mOrig.displayName) || origKey,
        '成员' + (idx + 1)
      );

      if (rOrig) {
        safeRoster[outKey] = {
          email: outKey,
          displayName: nick,
          role: rOrig.role,
          active: rOrig.active !== false,
          customQuotaPct: rOrig.customQuotaPct !== undefined ? rOrig.customQuotaPct : null,
          createdAt: isSelfRow ? rOrig.createdAt : synthCreatedIso
        };
      }
      if (mOrig) {
        if (isSelfRow) {
          safeMembers[outKey] = mOrig;
        } else {
          var latestPeerSeen = '';
          var pDevs = (mOrig && mOrig.devices) || {};
          for (var dk in pDevs) {
            if (Object.prototype.hasOwnProperty.call(pDevs, dk)) {
              var pd = pDevs[dk];
              if (pd && !pd.revoked && pd.lastSeenAt && pd.lastSeenAt > latestPeerSeen) {
                latestPeerSeen = pd.lastSeenAt;
              }
            }
          }
          safeMembers[outKey] = {
            memberId: outKey,
            memberName: nick,
            memberEmail: '',
            displayName: nick,
            emailConfirmed: true,
            devices: latestPeerSeen
              ? {
                  peer_dev: {
                    deviceSlug: 'peer_dev',
                    hostname: '已接入设备',
                    platform: '',
                    clientVersion: '',
                    accountStatus: 'verified',
                    lastSeenAt: latestPeerSeen,
                    revoked: false
                  }
                }
              : {},
            updatedAt: mOrig.updatedAt || null,
            events: aggregatePeerEventsForMemberView(mOrig.events, cutoffSec)
          };
        }
      }
      if (db.memberLocks && db.memberLocks[origKey]) {
        safeMemberLocks[outKey] = db.memberLocks[origKey];
      }
    }

    if (Array.isArray(safePolicy.manualLockedEmails)) {
      safePolicy.manualLockedEmails = safePolicy.manualLockedEmails.map(function(em) {
        var norm = String(em || '').toLowerCase();
        return aliasMap[norm] || (norm === callerEmailNorm ? norm : 'locked_member');
      });
    }
  }

  var safeRevoked = {};
  if (isAdmin) {
    safeRevoked = db.revokedDevices || {};
  } else if (isCallerDeviceRevoked && callerDevSlug) {
    safeRevoked[callerDevSlug] = { revoked: true };
  }

  var safeAnchors = Object.assign({}, db.anchors || {});
  if (!isAdmin) {
    if (safeAnchors.updatedBy) safeAnchors.updatedBy = 'admin';
    if (safeAnchors.officialQuota && typeof safeAnchors.officialQuota === 'object') {
      safeAnchors.officialQuota = Object.assign({}, safeAnchors.officialQuota);
      if (safeAnchors.officialQuota.capturedBy) safeAnchors.officialQuota.capturedBy = 'admin';
      if (safeAnchors.officialQuota.updatedBy) safeAnchors.officialQuota.updatedBy = 'admin';
    }
  }
  var safeQuotaHistory = db.quotaHistory || [];
  if (!isAdmin && Array.isArray(safeQuotaHistory)) {
    safeQuotaHistory = safeQuotaHistory.map(function(q) {
      if (!q || typeof q !== 'object') return q;
      var cq = Object.assign({}, q);
      if (cq.reportedBy) cq.reportedBy = 'admin';
      if (cq.updatedBy) cq.updatedBy = 'admin';
      return cq;
    });
  }

  var admEmNormOut = db.adminEmail ? String(db.adminEmail).toLowerCase() : '';
  var verifiedCredEmOut =
    verifiedCredOut && verifiedCredOut.email ? String(verifiedCredOut.email).toLowerCase() : '';
  var isCallerAdminSeatOut = Boolean(
    !isCallerDeviceRevoked &&
    (isAdmin ||
      (verifiedCredEmOut &&
        ((admEmNormOut && verifiedCredEmOut === admEmNormOut) ||
          (db.roster &&
            db.roster[verifiedCredEmOut] &&
            db.roster[verifiedCredEmOut].role === 'admin' &&
            db.roster[verifiedCredEmOut].active !== false))))
  );

  var out = {
    ok: true,
    serverVersion: 5.3,
    serverTimeMs: Date.now(),
    updatedAt: db.updatedAt,
    hasAdminClaimed: Boolean(db.adminKey),
    adminEmail: isAdmin || (isCallerAdminSeatOut && verifiedCredEmOut === admEmNormOut) ? db.adminEmail || '' : '',
    isAdmin: isAdmin,
    isQuotaAuthority: Boolean(isAdmin || isCallerAdminSeatOut),
    legacyKeyDisabled: Boolean(db.legacyKeyDisabled),
    credentialedDevices: isAdmin ? buildCredentialedDeviceMap(db) : undefined,
    isDeviceRevoked: isCallerDeviceRevoked,
    enrolledMember: enrolledMemberInfo || null,
    roster: safeRoster,
    revokedDevices: safeRevoked,
    memberLocks: safeMemberLocks,
    auditLogs: isAdmin ? db.auditLogs || [] : [],
    soloSamples: isAdmin ? db.soloSamples || [] : [],
    policy: safePolicy,
    quotaHistory: safeQuotaHistory,
    anchors: safeAnchors,
    latestOta: db.latestOta || null,
    otaPublicKeyPem: db.otaPublicKeyPem || '',
    members: safeMembers
  };
  if (extraMeta) {
    for (var mk in extraMeta) out[mk] = extraMeta[mk];
  }
  return jsonOut(out);
}

function mergePolicy(base, patch) {
  var res = defaultPolicy();
  var k;
  if (base && typeof base === 'object') {
    for (k in base) {
      if (Object.prototype.hasOwnProperty.call(base, k)) res[k] = base[k];
    }
  }
  if (patch && typeof patch === 'object') {
    var boolKeys = [
      'enableQuotaGuard',
      'strictRosterOnly',
      'requireEmailBinding',
      'autoCalibrateBaseline',
      'allowMemberCliQuotaFallback',
      'privacyHashMode',
      'collectionPaused',
      'notifyEmailEnabled',
      'webhookEnabled'
    ];
    for (var bi = 0; bi < boolKeys.length; bi++) {
      var bk = boolKeys[bi];
      if (patch[bk] !== undefined) res[bk] = Boolean(patch[bk]);
    }
    if (patch.hostedClientMode && ['trust_count', 'verified_only'].indexOf(patch.hostedClientMode) >= 0) {
      res.hostedClientMode = patch.hostedClientMode;
    }
    if (patch.guardMode && ['notify_only', 'manual_lock', 'auto_lock'].indexOf(patch.guardMode) >= 0) {
      res.guardMode = patch.guardMode;
      res.enableQuotaGuard = patch.guardMode === 'auto_lock';
    } else if (patch.enableQuotaGuard !== undefined) {
      res.guardMode = patch.enableQuotaGuard ? 'auto_lock' : 'notify_only';
    }
    if (patch.displayMetric && ['usd', 'tokens'].indexOf(patch.displayMetric) >= 0) {
      res.displayMetric = patch.displayMetric;
    }
    if (patch.minClientVersion !== undefined) res.minClientVersion = String(patch.minClientVersion || '').trim();
    if (patch.notifyEmailTo !== undefined && patch.notifyEmailTo !== '***') res.notifyEmailTo = String(patch.notifyEmailTo || '').trim();
    if (patch.webhookUrl !== undefined && patch.webhookUrl !== '***') res.webhookUrl = String(patch.webhookUrl || '').trim();
    if (patch.webhookTelegramChatId !== undefined) res.webhookTelegramChatId = String(patch.webhookTelegramChatId || '').trim();
    if (patch.notifyOnQuotaReset !== undefined) res.notifyOnQuotaReset = Boolean(patch.notifyOnQuotaReset);
    if (patch.autoBriefingEnabled !== undefined) res.autoBriefingEnabled = Boolean(patch.autoBriefingEnabled);
    if (patch.autoBriefingIntervalMinutes !== undefined) res.autoBriefingIntervalMinutes = Math.floor(clampNum(patch.autoBriefingIntervalMinutes, 15, 10080, 180));

    if (patch.maxGemini5hPoolPct !== undefined) res.maxGemini5hPoolPct = clampNum(patch.maxGemini5hPoolPct, 0, 100, 25);
    if (patch.maxGeminiWeeklyPoolPct !== undefined) res.maxGeminiWeeklyPoolPct = clampNum(patch.maxGeminiWeeklyPoolPct, 0, 100, 25);
    if (patch.max3p5hPoolPct !== undefined) res.max3p5hPoolPct = clampNum(patch.max3p5hPoolPct, 0, 100, 25);
    if (patch.max3pWeeklyPoolPct !== undefined) res.max3pWeeklyPoolPct = clampNum(patch.max3pWeeklyPoolPct, 0, 100, 25);
    res.maxFiveHourPoolPct = res.maxGemini5hPoolPct;
    res.maxWeeklyPoolPct = res.maxGeminiWeeklyPoolPct;
    if (patch.reservePoolRemainingPct !== undefined) res.reservePoolRemainingPct = clampNum(patch.reservePoolRemainingPct, 0, 95, 20);
    if (Array.isArray(patch.exemptEmails)) {
      res.exemptEmails = patch.exemptEmails.map(function(x) { return String(x || '').trim().toLowerCase(); }).filter(Boolean);
    }
    if (Array.isArray(patch.manualLockedEmails)) {
      res.manualLockedEmails = patch.manualLockedEmails.map(function(x) { return String(x || '').trim().toLowerCase(); }).filter(Boolean);
    }
    if (patch.unboundBufferUsd !== undefined) res.unboundBufferUsd = clampNum(patch.unboundBufferUsd, 0, 500, 1.5);
    if (patch.ghostAlertThresholdPct !== undefined) res.ghostAlertThresholdPct = clampNum(patch.ghostAlertThresholdPct, 1, 90, 20);
    if (patch.ghostAlertMinUsd !== undefined) res.ghostAlertMinUsd = clampNum(patch.ghostAlertMinUsd, 0.5, 500, 5.0);
    if (patch.gemini5hPool100Usd !== undefined) res.gemini5hPool100Usd = clampNum(patch.gemini5hPool100Usd, 10, 50000, 200);
    if (patch.geminiWeeklyPool100Usd !== undefined) res.geminiWeeklyPool100Usd = clampNum(patch.geminiWeeklyPool100Usd, 20, 200000, 800);
    if (patch.p35hPool100Usd !== undefined) res.p35hPool100Usd = clampNum(patch.p35hPool100Usd, 5, 50000, 50);
    if (patch.p3WeeklyPool100Usd !== undefined) res.p3WeeklyPool100Usd = clampNum(patch.p3WeeklyPool100Usd, 10, 200000, 100);
    if (patch.calibratedBuckets && typeof patch.calibratedBuckets === 'object') {
      res.calibratedBuckets = Object.assign({}, res.calibratedBuckets || {}, patch.calibratedBuckets);
    }
    if (patch.lockedBaselines && typeof patch.lockedBaselines === 'object') {
      res.lockedBaselines = Object.assign({}, res.lockedBaselines || {}, patch.lockedBaselines);
    }
    if (patch.cleanFloorBaselines && typeof patch.cleanFloorBaselines === 'object') {
      res.cleanFloorBaselines = Object.assign({}, res.cleanFloorBaselines || {}, patch.cleanFloorBaselines);
    }
    if (patch.baselineResetAtMs !== undefined) {
      res.baselineResetAtMs = Math.max(0, Number(patch.baselineResetAtMs) || 0);
    }
    if (patch.collectionIntervalMinutes !== undefined) res.collectionIntervalMinutes = clampNum(patch.collectionIntervalMinutes, 1, 60, 5);
  }
  return res;
}

function sanitizeIncomingOfficialAnchorsServer(rawAnchors, existingAnchors, authorityTier, updatedBy) {
  if (!rawAnchors || typeof rawAnchors !== 'object') return null;
  var nowMs = Date.now();
  var maxFutureResetMs = nowMs + 9 * 86400 * 1000;
  var sanitizeReset = function(v, fb) {
    if (v === null || v === undefined || v === '') return fb !== undefined ? fb : null;
    var n = Number(v);
    if (isNaN(n) || n <= 0 || n > maxFutureResetMs) return fb !== undefined ? fb : null;
    return Math.round(n);
  };
  var allowedBucketIds = { 'gemini-5h': true, 'gemini-weekly': true, '3p-5h': true, '3p-weekly': true };
  var cleanOff = existingAnchors.officialQuota || null;
  if (rawAnchors.officialQuota && typeof rawAnchors.officialQuota === 'object' && Array.isArray(rawAnchors.officialQuota.buckets)) {
    var cleanBuckets = [];
    for (var bi = 0; bi < rawAnchors.officialQuota.buckets.length; bi++) {
      var b = rawAnchors.officialQuota.buckets[bi];
      if (!b || typeof b !== 'object' || !allowedBucketIds[b.id]) continue;
      var rem = b.remainingPct !== null && b.remainingPct !== undefined ? clampNum(b.remainingPct, 0, 100, null) : null;
      var used = b.usedPct !== null && b.usedPct !== undefined ? clampNum(b.usedPct, 0, 100, rem !== null ? Math.round((100 - rem) * 1000) / 1000 : null) : null;
      var rMs = sanitizeReset(b.resetMs, null);
      if (rem === null && !rMs) continue;
      cleanBuckets.push({
        id: b.id,
        label: b.id,
        remainingPct: rem,
        usedPct: used,
        resetMs: rMs
      });
    }
    if (cleanBuckets.length === 0 && rawAnchors.officialQuota.buckets.length > 0) return null;
    var rawCapMs = rawAnchors.officialQuota.capturedAt ? Date.parse(String(rawAnchors.officialQuota.capturedAt)) : nowMs;
    if (isNaN(rawCapMs) || rawCapMs > nowMs + 2 * 60 * 1000 || rawCapMs < nowMs - 24 * 3600 * 1000) rawCapMs = nowMs;
    cleanOff = {
      capturedAt: new Date(rawCapMs).toISOString(),
      capturedBy: String(rawAnchors.officialQuota.capturedBy || updatedBy || 'agy_cli').slice(0, 64),
      authorityTier: authorityTier || 'admin',
      buckets: cleanBuckets
    };
  }
  return {
    source: rawAnchors.source === 'agy_cli' ? 'agy_cli' : (existingAnchors.source || 'rolling'),
    gemini5hResetMs: sanitizeReset(rawAnchors.gemini5hResetMs, existingAnchors.gemini5hResetMs || null),
    geminiWeeklyResetMs: sanitizeReset(rawAnchors.geminiWeeklyResetMs, existingAnchors.geminiWeeklyResetMs || null),
    p35hResetMs: sanitizeReset(rawAnchors.p35hResetMs, existingAnchors.p35hResetMs || null),
    p3WeeklyResetMs: sanitizeReset(rawAnchors.p3WeeklyResetMs, existingAnchors.p3WeeklyResetMs || null),
    fiveHourAnchorMs: sanitizeReset(rawAnchors.fiveHourAnchorMs, existingAnchors.fiveHourAnchorMs || null),
    weeklyAnchorMs: sanitizeReset(rawAnchors.weeklyAnchorMs, existingAnchors.weeklyAnchorMs || null),
    officialQuota: cleanOff,
    updatedAt: new Date().toISOString(),
    updatedBy: updatedBy
  };
}

function clampNum(val, minV, maxV, fallback) {
  var n = Number(val);
  if (isNaN(n)) return fallback;
  return Math.min(maxV, Math.max(minV, Math.round(n * 100) / 100));
}

// ======================== CacheService 内存分片缓存 + PropertiesService 文件ID直读加速 ========================

function clearDbCache() {
  try {
    var cache = CacheService.getScriptCache();
    var rmKeys = [CACHE_KEY_CHUNKS];
    for (var i = 0; i < CACHE_MAX_CHUNKS; i++) rmKeys.push(CACHE_KEY_CHUNKS + '_' + i);
    if (typeof cache.removeAll === 'function') {
      cache.removeAll(rmKeys);
    } else if (typeof cache.remove === 'function') {
      for (var k = 0; k < rmKeys.length; k++) cache.remove(rmKeys[k]);
    }
  } catch (e) {}
}

function writeDbToCache(db) {
  try {
    var cache = CacheService.getScriptCache();
    var raw = JSON.stringify(db);
    var utf8ByteLen = unescape(encodeURIComponent(raw)).length;
    var count = Math.ceil(raw.length / CACHE_CHUNK_CHARS);
    // 超过容量上限时立即主动清理旧分片缓存，绝不残留过期授权或旧账本状态
    if (count > CACHE_MAX_CHUNKS || utf8ByteLen > 850000) {
      clearDbCache();
      return;
    }
    var kv = {};
    kv[CACHE_KEY_CHUNKS] = String(count);
    for (var i = 0; i < count; i++) {
      kv[CACHE_KEY_CHUNKS + '_' + i] = raw.slice(i * CACHE_CHUNK_CHARS, (i + 1) * CACHE_CHUNK_CHARS);
    }
    cache.putAll(kv, CACHE_TTL_SEC);
  } catch (e) {
    clearDbCache();
  }
}

function readDbFromCache() {
  try {
    var cache = CacheService.getScriptCache();
    var countStr = cache.get(CACHE_KEY_CHUNKS);
    if (!countStr) return null;
    var count = parseInt(countStr, 10);
    if (!count || count < 1 || count > CACHE_MAX_CHUNKS) return null;
    var keys = [];
    for (var i = 0; i < count; i++) keys.push(CACHE_KEY_CHUNKS + '_' + i);
    var got = cache.getAll(keys);
    var parts = [];
    for (var j = 0; j < count; j++) {
      var seg = got[CACHE_KEY_CHUNKS + '_' + j];
      if (!seg) return null;
      parts.push(seg);
    }
    return JSON.parse(parts.join(''));
  } catch (e) {
    return null;
  }
}

function getOrCreateFolder() {
  var props = PropertiesService.getScriptProperties();
  var savedFolderId = props.getProperty('DB_FOLDER_ID');
  if (savedFolderId) {
    try {
      var f = DriveApp.getFolderById(savedFolderId);
      if (f && !f.isTrashed()) return f;
    } catch (e) {}
  }
  var folders = DriveApp.getFoldersByName(FOLDER_NAME);
  var folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(FOLDER_NAME);
  try { props.setProperty('DB_FOLDER_ID', folder.getId()); } catch (e) {}
  return folder;
}

function loadBackupDbJson(folder) {
  try {
    var targetFolder = folder || getOrCreateFolder();
    var bFiles = targetFolder.getFilesByName(DB_BACKUP_FILE_NAME);
    if (bFiles && bFiles.hasNext()) {
      var bf = bFiles.next();
      return JSON.parse(bf.getBlob().getDataAsString('UTF-8'));
    }
  } catch (e) {}
  return null;
}

function loadDb(inLock) {
  var defaultDb = {
    version: 5,
    familyKey: '',
    adminKey: '',
    adminEmail: '',
    legacyKeyDisabled: true, // v5.0 新建家庭组默认关闭旧版共享密钥通道，全程仅使用一次性邀请码与每设备独立凭证
    deviceCredentials: {},
    lastDriveSaveMs: 0,
    lastBackupAtMs: 0,
    updatedAt: new Date().toISOString(),
    roster: {},
    revokedDevices: {},
    memberLocks: {},
    auditLogs: [],
    soloSamples: [],
    alertCooldowns: {},
    policy: defaultPolicy(),
    quotaHistory: [],
    anchors: {
      gemini5hResetMs: null,
      geminiWeeklyResetMs: null,
      p35hResetMs: null,
      p3WeeklyResetMs: null,
      fiveHourAnchorMs: null,
      weeklyAnchorMs: null,
      source: 'rolling',
      officialQuota: null
    },
    officialCodeHashes: [],
    members: {}
  };

  var props = PropertiesService.getScriptProperties();
  var savedFileId = props.getProperty('DB_FILE_ID');
  var file = null;
  var folder = null;

  if (savedFileId) {
    try {
      var candidate = DriveApp.getFileById(savedFileId);
      if (candidate && !candidate.isTrashed()) file = candidate;
    } catch (e) {
      file = null;
    }
  }

  if (!file) {
    folder = getOrCreateFolder();
    var files = folder.getFilesByName(DB_FILE_NAME);
    if (files.hasNext()) {
      file = files.next();
      try { props.setProperty('DB_FILE_ID', file.getId()); } catch (e) {}
    }
  }

  if (file) {
    var parsed = null;
    var recoveredFromBackup = false;
    var cached = !inLock ? readDbFromCache() : null;
    if (cached && typeof cached === 'object') {
      parsed = cached;
    } else {
      var rawFileStr = '';
      try {
        var cachedInLock = readDbFromCache();
        rawFileStr = file.getBlob().getDataAsString('UTF-8');
        var diskParsed = JSON.parse(rawFileStr);
        // 若内存热缓存含有尚未节流刷盘的最新心跳时间，合并较新的设备在线时间
        if (
          cachedInLock &&
          cachedInLock.adminKey === diskParsed.adminKey &&
          Number(cachedInLock.lastDriveSaveMs || 0) >= Number(diskParsed.lastDriveSaveMs || 0)
        ) {
          parsed = cachedInLock;
        } else {
          parsed = diskParsed;
        }
      } catch (parseErr) {
        clearDbCache();
        parsed = loadBackupDbJson(folder);
        if (!parsed) {
          // 严禁在已有数据库文件损坏时返回空库覆盖原数据或允许重新抢注管理员！
          return { folder: folder || getOrCreateFolder(), file: file, existed: true, corrupted: true, db: null };
        }
        recoveredFromBackup = true;
        // 保留损坏的主库原始文本快照供管理员留证核查，绝不静默丢弃损坏现场
        try {
          var preserveFolder = folder || getOrCreateFolder();
          if (rawFileStr && preserveFolder && typeof preserveFolder.createFile === 'function') {
            preserveFolder.createFile(
              'family-usage-db.corrupted-' + Date.now() + '.txt',
              rawFileStr,
              MimeType.PLAIN_TEXT
            );
          }
        } catch (e) {}
      }
    }

    // 强制叠加 PropertiesService 持久化安全不变量：即使回退到旧备份，已吊销的设备凭证与关闭的旧密钥通道也绝不复活！
    var secMeta = readSecurityPropsMeta();
    var mergedCreds =
      parsed.deviceCredentials && typeof parsed.deviceCredentials === 'object' ? parsed.deviceCredentials : {};
    var mergedRevokedDevs = Object.assign({}, parsed.revokedDevices || {});
    for (var rdk in secMeta.revokedDevices) {
      if (Object.prototype.hasOwnProperty.call(secMeta.revokedDevices, rdk) && secMeta.revokedDevices[rdk]) {
        if (!mergedRevokedDevs[rdk]) {
          mergedRevokedDevs[rdk] = { revoked: true, restoredFromProps: true };
        }
      }
    }
    for (var th in mergedCreds) {
      if (!Object.prototype.hasOwnProperty.call(mergedCreds, th)) continue;
      var cItem = mergedCreds[th];
      if (secMeta.revokedTokenHashes[th] || (cItem && cItem.deviceSlug && mergedRevokedDevs[cItem.deviceSlug])) {
        delete mergedCreds[th];
      }
    }
    var mergedRevTokList = Array.isArray(parsed.revokedTokenHashes) ? parsed.revokedTokenHashes.slice() : [];
    for (var pth in secMeta.revokedTokenHashes) {
      if (Object.prototype.hasOwnProperty.call(secMeta.revokedTokenHashes, pth) && mergedRevTokList.indexOf(pth) < 0) {
        mergedRevTokList.push(pth);
      }
    }
    var mergedAuditLogs = Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [];
    var recoveredMembers = parsed.members || {};
    if (recoveredFromBackup) {
      var recEpoch = Date.now();
      for (var rmk in recoveredMembers) {
        if (Object.prototype.hasOwnProperty.call(recoveredMembers, rmk) && recoveredMembers[rmk] && typeof recoveredMembers[rmk] === 'object') {
          recoveredMembers[rmk].resyncEpoch = recEpoch;
        }
      }
      mergedAuditLogs.push({
        id: 'aud_rec_' + recEpoch,
        ts: new Date().toISOString(),
        type: 'db.backup_recovered',
        severity: 'warn',
        memberId: 'system',
        title: '云端主数据库解析异常，已从 15 分钟滚动备份恢复并触发客户端增量补传',
        detail: '原损坏文件已另存为 family-usage-db.corrupted-*.txt；所有已吊销设备凭证均受 PropertiesService 保护未发生回退，且已标记 resyncEpoch 通知在线设备补传最近增量。'
      });
    }

    return {
      folder: folder,
      file: file,
      existed: true,
      corrupted: false,
      recoveredFromBackup: recoveredFromBackup,
      db: {
        version: 5,
        familyKey: parsed.familyKey || '',
        adminKey: parsed.adminKey || '',
        adminEmail: parsed.adminEmail || secMeta.boundAdminEmail || '',
        legacyKeyDisabled: true,
        deviceCredentials: mergedCreds,
        revokedTokenHashes: mergedRevTokList.slice(-(REVOKED_TOK_SHARD_COUNT * REVOKED_TOK_PER_SHARD)),
        lastDriveSaveMs: Number(parsed.lastDriveSaveMs || 0),
        lastBackupAtMs: Number(parsed.lastBackupAtMs || 0),
        lastBackupError: parsed.lastBackupError || '',
        updatedAt: parsed.updatedAt || new Date().toISOString(),
        roster: parsed.roster || {},
        revokedDevices: mergedRevokedDevs,
        memberLocks: parsed.memberLocks || {},
        auditLogs: mergedAuditLogs.slice(-MAX_AUDIT_LOGS),
        soloSamples: Array.isArray(parsed.soloSamples) ? parsed.soloSamples : [],
        alertCooldowns: parsed.alertCooldowns || {},
        policy: mergePolicy(parsed.policy, {}),
        quotaHistory: Array.isArray(parsed.quotaHistory) ? parsed.quotaHistory : [],
        anchors: Object.assign({}, defaultDb.anchors, parsed.anchors || {}),
        otaPublicKeyPem: parsed.otaPublicKeyPem || '',
        latestOta: parsed.latestOta || null,
        officialCodeHashes: Array.isArray(parsed.officialCodeHashes) ? parsed.officialCodeHashes.slice(-30) : [],
        members: recoveredMembers
      }
    };
  }

  return { folder: folder || getOrCreateFolder(), file: null, existed: false, corrupted: false, db: defaultDb };
}

function compactDbIfOversized(db, currentSerializedBytes) {
  if (!db || !db.members) return false;
  var totalEvents = 0;
  var mk;
  for (mk in db.members) {
    if (Object.prototype.hasOwnProperty.call(db.members, mk) && db.members[mk] && Array.isArray(db.members[mk].events)) {
      totalEvents += db.members[mk].events.length;
    }
  }
  var overBytes = Number(currentSerializedBytes || 0) > COMPACT_BYTE_LIMIT;
  if (totalEvents < 18000 && !overBytes) return false;
  var nowSec = Math.floor(Date.now() / 1000);
  var aggressiveBeforeSec = Math.floor((nowSec - 6 * 3600) / 900) * 900;
  for (mk in db.members) {
    if (!Object.prototype.hasOwnProperty.call(db.members, mk) || !db.members[mk] || !Array.isArray(db.members[mk].events)) continue;
    var list = db.members[mk].events;
    var recent = [];
    var buckets = {};
    for (var i = 0; i < list.length; i++) {
      var ev = list[i];
      if (!Array.isArray(ev)) continue;
      var ts = Number(ev[1] || 0);
      if (ts < aggressiveBeforeSec && String(ev[0]).indexOf('b15_') !== 0) {
        var slot = Math.floor(ts / 900) * 900;
        var mod = String(ev[2] || 'unknown');
        var dev = String(ev[8] || '');
        var bk = 'b15_' + slot + '_' + mod + (dev ? '_' + dev : '');
        if (!buckets[bk]) buckets[bk] = [bk, ts, mod, 0, 0, 0, 0, 0, dev];
        else if (ts > buckets[bk][1]) buckets[bk][1] = ts;
        buckets[bk][3] += Number(ev[3] || 0);
        buckets[bk][4] += Number(ev[4] || 0);
        buckets[bk][5] += Number(ev[5] || 0);
        buckets[bk][6] += Number(ev[6] || 0);
        buckets[bk][7] += Number(ev[7] || 1);
      } else {
        recent.push(ev);
      }
    }
    var nextEvs = [];
    for (var b in buckets) {
      if (Object.prototype.hasOwnProperty.call(buckets, b)) nextEvs.push(buckets[b]);
    }
    for (var r = 0; r < recent.length; r++) nextEvs.push(recent[r]);
    nextEvs.sort(function(a, b) { return a[1] - b[1]; });
    db.members[mk].events = nextEvs;
  }
  return true;
}

function saveDb(file, folder, db) {
  persistSecurityPropsMeta(db);
  compactDbIfOversized(db, 0);
  var nowMs = Date.now();
  var shouldBackup = nowMs - Number(db.lastBackupAtMs || 0) >= BACKUP_INTERVAL_MS;
  if (shouldBackup) db.lastBackupAtMs = nowMs;
  var content = JSON.stringify(db);
  var utf8Len = unescape(encodeURIComponent(content)).length;
  if (utf8Len > COMPACT_BYTE_LIMIT) {
    if (compactDbIfOversized(db, utf8Len)) {
      content = JSON.stringify(db);
      utf8Len = unescape(encodeURIComponent(content)).length;
    }
  }
  // Google Drive File.setContent 单文件上限为 10MB，超过 8.5MB 已自动执行 15 分钟桶聚合，仍超 9.2MB 则报错保护
  if (utf8Len > Math.floor(9.2 * 1024 * 1024)) {
    throw new Error('云端账本数据接近 Google Drive 单文件 10MB 上限，请清理早期审计或旧设备记录');
  }
  var targetFolder = folder;
  if (file) {
    file.setContent(content);
  } else {
    targetFolder = targetFolder || getOrCreateFolder();
    var created = targetFolder.createFile(DB_FILE_NAME, content, MimeType.PLAIN_TEXT);
    try { PropertiesService.getScriptProperties().setProperty('DB_FILE_ID', created.getId()); } catch (e) {}
  }
  writeDbToCache(db);

  if (shouldBackup) {
    try {
      targetFolder = targetFolder || getOrCreateFolder();
      if (targetFolder && typeof targetFolder.getFilesByName === 'function') {
        var bFiles = targetFolder.getFilesByName(DB_BACKUP_FILE_NAME);
        if (bFiles && bFiles.hasNext()) {
          bFiles.next().setContent(content);
        } else if (typeof targetFolder.createFile === 'function') {
          targetFolder.createFile(DB_BACKUP_FILE_NAME, content, MimeType.PLAIN_TEXT);
        }
        db.lastBackupError = '';
      }
    } catch (e) {
      db.lastBackupError = String((e && e.message) || 'backup_write_failed').slice(0, 120);
    }
  }
}

function saveOtaReleaseFile(folder, otaObj) {
  var props = PropertiesService.getScriptProperties();
  var savedOtaId = props.getProperty('OTA_FILE_ID');
  var file = null;
  if (savedOtaId) {
    try {
      var cand = DriveApp.getFileById(savedOtaId);
      if (cand && !cand.isTrashed()) file = cand;
    } catch (e) {
      file = null;
    }
  }
  var targetFolder = folder || getOrCreateFolder();
  if (!file) {
    var files = targetFolder.getFilesByName(OTA_FILE_NAME);
    if (files.hasNext()) {
      file = files.next();
      try { props.setProperty('OTA_FILE_ID', file.getId()); } catch (e) {}
    }
  }
  var content = JSON.stringify(otaObj);
  if (file) {
    file.setContent(content);
  } else {
    var created = targetFolder.createFile(OTA_FILE_NAME, content, MimeType.PLAIN_TEXT);
    try { props.setProperty('OTA_FILE_ID', created.getId()); } catch (e) {}
  }
}

function loadOtaReleaseFile(folder) {
  var props = PropertiesService.getScriptProperties();
  var savedOtaId = props.getProperty('OTA_FILE_ID');
  var file = null;
  if (savedOtaId) {
    try {
      var cand = DriveApp.getFileById(savedOtaId);
      if (cand && !cand.isTrashed()) file = cand;
    } catch (e) {
      file = null;
    }
  }
  if (!file) {
    var targetFolder = folder || getOrCreateFolder();
    var files = targetFolder.getFilesByName(OTA_FILE_NAME);
    if (files.hasNext()) {
      file = files.next();
      try { props.setProperty('OTA_FILE_ID', file.getId()); } catch (e) {}
    }
  }
  if (!file) return null;
  try {
    return JSON.parse(file.getBlob().getDataAsString('UTF-8'));
  } catch (e) {
    return null;
  }
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
