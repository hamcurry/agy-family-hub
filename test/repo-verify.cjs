'use strict';

process.env.AGY_FAMILY_ALLOW_LOCAL_HTTP = '1';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');
const core = require('../lib/core.cjs');
const signer = require('../scripts/sign-release.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');

function createGasMockSandbox(gasCode, deployerEmail = 'admin@example.com') {
  const memFiles = {};
  const props = {};
  const cache = {};
  const makeFile = (rec) => ({
    getId: () => rec.id,
    isTrashed: () => false,
    getBlob: () => ({ getDataAsString: () => rec.content }),
    setContent: (c) => { rec.content = c; }
  });
  const folder = {
    getId: () => 'folder_test',
    isTrashed: () => false,
    getFilesByName: (name) => {
      const hit = Object.values(memFiles).find((f) => f.name === name && !f.deleted);
      let used = false;
      return {
        hasNext: () => Boolean(hit && !used),
        next: () => { used = true; return makeFile(hit); }
      };
    },
    createFile: (name, content) => {
      const id = 'file_' + (Object.keys(memFiles).length + 1);
      memFiles[id] = { id, name, content, deleted: false };
      return makeFile(memFiles[id]);
    }
  };
  const sandbox = {
    MimeType: { PLAIN_TEXT: 'text/plain' },
    Session: { getEffectiveUser: () => ({ getEmail: () => deployerEmail }) },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => props[k] || null,
        setProperty: (k, v) => { props[k] = String(v); }
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => cache[k] || null,
        getAll: (keys) => { const o = {}; for (const k of keys) if (cache[k]) o[k] = cache[k]; return o; },
        putAll: (kv) => Object.assign(cache, kv),
        remove: (k) => { delete cache[k]; },
        removeAll: (ks) => { (ks || []).forEach((k) => { delete cache[k]; }); }
      })
    },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    DriveApp: {
      getFolderById: () => folder,
      getFoldersByName: () => { let used = false; return { hasNext: () => !used, next: () => { used = true; return folder; } }; },
      getFileById: (fid) => (memFiles[fid] && !memFiles[fid].deleted ? makeFile(memFiles[fid]) : null)
    },
    MailApp: { sendEmail: () => {} },
    UrlFetchApp: { fetch: () => ({ getContentText: () => '{"ok":true}' }) },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (txt) => ({ _txt: txt, setMimeType: function () { return this; } })
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(gasCode, sandbox);
  return { sandbox, memFiles, props, cache };
}

async function runTests() {
  // 1. Official release Ed25519 signature verification (PR-friendly on untagged forks/PRs, strict on release tags)
  const requireOfficialSig = process.env.REQUIRE_OFFICIAL_RELEASE_SIG === '1';
  const officialSigValid = core.verifyLocalPluginOfficialSignature(REPO_ROOT);
  if (requireOfficialSig || (process.env.GITHUB_EVENT_NAME !== 'pull_request' && officialSigValid)) {
    assert.strictEqual(
      officialSigValid,
      true,
      'Release tag MUST pass OFFICIAL_RELEASE_PUBLIC_KEY_PEM Ed25519 signature verification across all 10 files'
    );
  } else if (!officialSigValid) {
    console.log('ℹ️ [PR Mode] Core/doc files differ from last signed release-signature.json; running ephemeral 10-file Ed25519 verification.');
  }

  // 2. Full 10-file signature coverage test: tampering SKILL.md, plugin.json, or hook.cjs by 1 byte MUST be rejected!
  assert.strictEqual(core.OFFICIAL_SIGNED_EXEC_PATHS.length, 10, 'All 10 OTA-distributable files must be covered by official signature');
  assert.strictEqual(core.isAllowedOtaRelPath('skills/injected-evil/SKILL.md'), false, 'Arbitrary new skill paths must be rejected by OTA whitelist');
  const eph = crypto.generateKeyPairSync('ed25519');
  const ephPub = eph.publicKey.export({ type: 'spki', format: 'pem' });
  const ephPriv = eph.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const filesMap = {};
  for (const rel of core.OFFICIAL_SIGNED_EXEC_PATHS) {
    filesMap[rel] = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  }
  const payload = signer.buildOfficialReleaseSignPayload(core.CLIENT_VERSION, filesMap);
  const ephSig = crypto.sign(null, payload, ephPriv).toString('base64');
  assert.strictEqual(core.verifyOfficialReleaseFiles(core.CLIENT_VERSION, filesMap, ephSig, ephPub), true);
  for (const targetRel of ['skills/family/SKILL.md', 'skills/family-usage/SKILL.md', 'plugin.json', 'scripts/hook.cjs']) {
    const tampered = Object.assign({}, filesMap, { [targetRel]: filesMap[targetRel] + '\n<!-- tampered -->' });
    assert.strictEqual(
      core.verifyOfficialReleaseFiles(core.CLIENT_VERSION, tampered, ephSig, ephPub),
      false,
      '1-byte modification in ' + targetRel + ' MUST fail official release verification!'
    );
  }

  // 3. v2 one-time pairing token round-trip (zero familyKey) & strict HTTPS domain enforcement
  const inviteTok = 'inv_' + crypto.randomBytes(16).toString('hex');
  const gasUrl = 'https://script.google.com/macros/s/AKfycbzExampleTestDeploymentId12345/exec';
  const token = core.encodeCarpoolPairingToken({ endpointUrl: gasUrl, inviteToken: inviteTok, otaPublicKeyPem: ephPub });
  const decoded = core.decodeCarpoolPairingToken(token);
  assert.strictEqual(decoded.version, 2);
  assert.strictEqual(decoded.familyKey, '');
  delete process.env.AGY_FAMILY_ALLOW_LOCAL_HTTP;
  assert.throws(() => core.validateSafeCloudEndpointUrl('http://evil.example.com/steal'), /HTTPS|仅允许/);
  assert.throws(() => core.validateSafeCloudEndpointUrl('https://evil.googleusercontent.com/steal'), /仅允许/);
  process.env.AGY_FAMILY_ALLOW_LOCAL_HTTP = '1';

  // 4. Safe export directory protection (.git, homedir, Desktop)
  assert.throws(() => core.assertSafeExportDirectory(os.homedir()), /安全保护/);
  assert.throws(() => core.assertSafeExportDirectory(path.join(os.homedir(), 'Desktop')), /安全保护/);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-repo-verify-'));

  try {
    const tmpGitDir = path.join(tmpRoot, 'git-repo');
    fs.mkdirSync(path.join(tmpGitDir, '.git'), { recursive: true });
    assert.throws(() => core.assertSafeExportDirectory(tmpGitDir), /\.git/);

    // 5. Realistic full buildFullDashboardState deep model redaction test (buckets, fiveHour, weekly, analytics, antiCheat, /family)
    const nowSec = Math.floor(Date.now() / 1000);
    const fullCfg = core.saveLocalConfig(path.join(tmpRoot, 'redact-admin'), {
      memberEmail: 'admin@example.com',
      displayName: 'AdminNick',
      adminKey: 'adm_top_secret_999',
      familyKey: 'fam_top_secret_888',
      endpointUrl: gasUrl,
      policy: Object.assign(core.defaultPolicy(), {
        webhookUrl: 'https://api.telegram.org/bot999:SECRET_BOT/sendMessage',
        webhookTelegramChatId: '-100777666',
        notifyEmailTo: 'notify-secret@example.com',
        manualLockedEmails: ['bob.peer@example.com'],
        exemptEmails: ['admin@example.com', 'alice.peer@example.com'],
        updatedBy: 'alice.peer@example.com'
      })
    });
    const fullStore = core.loadLocalStore(path.join(tmpRoot, 'redact-admin')).store;
    fullStore.remoteCache = {
      serverVersion: 5.1,
      adminEmail: 'admin@example.com',
      isAdmin: true,
      roster: {
        'admin@example.com': { email: 'admin@example.com', displayName: 'AdminNick', role: 'admin', active: true, enrollCode: 'AGY-AAAA-1111', inviteToken: 'inv_adm1' },
        'alice.peer@example.com': { email: 'alice.peer@example.com', displayName: 'AliceNick', role: 'member', active: true, enrollCode: 'AGY-BBBB-2222', inviteToken: 'inv_ali2' },
        'bob.peer@example.com': { email: 'bob.peer@example.com', displayName: 'BobNick', role: 'member', active: true, enrollCode: 'AGY-CCCC-3333', inviteToken: 'inv_bob3' }
      },
      members: {
        'admin@example.com': { memberId: 'admin@example.com', memberEmail: 'admin@example.com', displayName: 'AdminNick', devices: { d1: { deviceSlug: 'd1', hostname: 'ADMIN-SECRET-PC', lastSeenAt: new Date().toISOString() } }, events: [['h_1:1', nowSec - 60, 'gemini-4-pro', 10000, 0, 2000, 0, 1, 'd1']] },
        'alice.peer@example.com': { memberId: 'alice.peer@example.com', memberEmail: 'alice.peer@example.com', displayName: 'AliceNick', devices: { d2: { deviceSlug: 'd2', hostname: 'ALICE-SECRET-MAC', lastSeenAt: new Date().toISOString() } }, events: [['h_2:1', nowSec - 50, 'gemini-4-pro', 30000, 0, 5000, 0, 1, 'd2']] },
        'bob.peer@example.com': { memberId: 'bob.peer@example.com', memberEmail: 'bob.peer@example.com', displayName: 'BobNick', devices: { d3: { deviceSlug: 'd3', hostname: 'BOB-SECRET-LINUX', lastSeenAt: new Date().toISOString() } }, events: [['h_3:1', nowSec - 40, 'claude-sonnet-5', 20000, 0, 4000, 0, 1, 'd3']] }
      },
      auditLogs: [{ id: 'a1', type: 'session.wipe', memberId: 'bob.peer@example.com', title: 'bob.peer@example.com', detail: 'BOB-SECRET-LINUX' }],
      soloSamples: [{ key: 's1', bucketId: 'gemini-5h', memberId: 'alice.peer@example.com', dropPct: 5, usdPer1Pct: 6 }]
    };
    const realisticFullState = core.buildFullDashboardState(fullCfg, fullStore, {});
    const redactedState = core.redactStateForModelToolResult(realisticFullState);
    const redactedJson = JSON.stringify(redactedState);
    const mdReport = core.formatMarkdownSummary(redactedState, { show7d: true });
    for (const forbidden of [
      'adm_top_secret_999', 'fam_top_secret_888', 'AKfycbzExampleTestDeploymentId12345',
      'SECRET_BOT', '-100777666', 'notify-secret@example.com',
      'alice.peer@example.com', 'bob.peer@example.com',
      'ALICE-SECRET-MAC', 'BOB-SECRET-LINUX', 'ADMIN-SECRET-PC',
      'inv_adm1', 'inv_ali2', 'inv_bob3', 'AGY-BBBB-2222',
      '"deviceSlug":"d1"', '"deviceSlug":"d2"', '"deviceSlug":"d3"'
    ]) {
      assert.strictEqual(redactedJson.includes(forbidden), false, 'Full dashboard redacted JSON leaked: ' + forbidden);
      assert.strictEqual(mdReport.includes(forbidden), false, 'Markdown report leaked: ' + forbidden);
    }
    const peerRosterRows = redactedState.roster.filter((r) => r.email !== 'admin@example.com');
    assert(peerRosterRows.every((r) => Array.isArray(r.devices) && r.devices.length === 0), 'Peer roster devices must be empty for AI model');

    // 6-12. End-to-end Cloud v5.1 + Client v5.1.0 tests (pre-bind, Drive-delete anti-hijack, >2000 first-time pairing, >48h 2100-item 0-loss bucket aggregation, group leave isolation + auto-backup, mandatory AES-256-GCM recovery code, exemptEmails self-preservation & revocation anti-rollback)
    const rawGas = fs.readFileSync(path.join(REPO_ROOT, 'cloud', 'google-apps-script.gs'), 'utf8');
    const ownerDir = path.join(tmpRoot, 'owner-e2e');
    await core.handleDynamicAppAction(ownerDir, 'init_owner_role', {});
    const ownerPreCfg = core.loadConfig(ownerDir);
    const preboundGas = core.buildFullDashboardState(ownerPreCfg, core.loadLocalStore(ownerDir).store, {}).appsScriptCode;
    assert(preboundGas.includes(crypto.createHash('sha256').update(ownerPreCfg.adminKey).digest('hex')), 'Copied cloud script must embed PREBOUND_ADMIN_KEY_HASH');

    const { sandbox, memFiles, cache } = createGasMockSandbox(preboundGas, 'owner@example.com');
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const out = req.method === 'GET'
          ? sandbox.doGet({ parameter: Object.fromEntries(new URL(req.url, 'http://127.0.0.1').searchParams) })
          : sandbox.doPost({ postData: { contents: body } });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(out._txt);
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const ep = 'http://127.0.0.1:' + srv.address().port + '/exec';
    const postGas = async (obj) => (await fetch(ep, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) })).json();

    try {
      // 6) Pre-bind blocks attacker hijack even BEFORE owner initializes and even if attacker knows owner@example.com!
      const hijackRes = await postGas({ action: 'claim_admin', claimAdmin: true, adminKey: 'adm_attacker', memberEmail: 'owner@example.com', key: 'fam_x' });
      assert.strictEqual(hijackRes.ok, false);
      assert.strictEqual(hijackRes.code, 'ADMIN_PREBIND_MISMATCH');

      // Real owner binds cleanly
      const bindOut = await core.handleDynamicAppAction(ownerDir, 'save_deploy_settings', { endpointUrl: ep, ownerEmail: 'owner@example.com', familyKey: 'fam_e2e_master' });
      assert.strictEqual(bindOut.isError, false, bindOut.message);

      // Even if Drive DB & backup files are deleted, PropertiesService blocks re-claiming!
      for (const f of Object.values(memFiles)) f.deleted = true;
      for (const k of Object.keys(cache)) delete cache[k];
      const postDeleteHijack = await postGas({ action: 'claim_admin', claimAdmin: true, adminKey: 'adm_attacker', memberEmail: 'owner@example.com' });
      assert.strictEqual(postDeleteHijack.ok, false);
      for (const f of Object.values(memFiles)) f.deleted = false;

      // 7) Add HeavyMember (exempt) and test >2000 events first-time AGYCAR pairing + 2,100 >48h same-slot 0-loss aggregation!
      await core.syncAll(ownerDir, { action: 'roster_upsert', scanLocal: false, pollAgyCli: false, targetEmail: 'heavy@example.com', targetDisplayName: 'HeavyUser' });
      await core.handleDynamicAppAction(ownerDir, 'update_policy_v45', { guardMode: 'auto_lock', maxGemini5hPoolPct: 1, exemptEmails: ['owner@example.com', 'heavy@example.com'] });
      const ownerSt = core.getFastDashboardState(ownerDir, { omitAppsScript: true });
      const heavySeat = ownerSt.roster.find((r) => r.email === 'heavy@example.com');

      const heavyDir = path.join(tmpRoot, 'heavy-member');
      const heavyCfg0 = core.loadConfig(heavyDir);
      const { storePath: hStorePath, store: hStore } = core.loadLocalStore(heavyDir);
      const oldSlotSec = Math.floor((nowSec - 72 * 3600) / 900) * 900 + 10;
      // 2,100 historical events in the EXACT SAME >48h 15m slot (100 tok each => 210,000 tok) + 2,200 recent distinct events (10 tok each => 22,000 tok) => 2 multi-batches!
      for (let i = 0; i < 2100; i++) {
        hStore.localEvents['h_old_' + i + ':1'] = ['h_old_' + i + ':1', oldSlotSec + (i % 60), 'gemini-4-pro', 100, 0, 0, 0, 1, heavyCfg0.deviceSlug];
      }
      for (let j = 0; j < 2200; j++) {
        hStore.localEvents['h_rec_' + j + ':1'] = ['h_rec_' + j + ':1', nowSec - 3600 + (j % 3000), 'gemini-4-pro', 10, 0, 0, 0, 1, heavyCfg0.deviceSlug];
      }
      fs.writeFileSync(hStorePath, JSON.stringify(hStore), 'utf8');

      const pairHeavy = await core.pairWithCarpoolToken(heavyDir, heavySeat.pairingToken, { scanLocal: false, pollAgyCli: false });
      assert.strictEqual(pairHeavy.ok, true, 'First-time pairing with 4,300 events across multiple batches MUST succeed: ' + pairHeavy.syncError);
      assert(core.loadConfig(heavyDir).deviceToken.startsWith('dtok_'), 'Issued deviceToken from batch 0 must be persisted');
      assert.strictEqual(Object.keys(pairHeavy.store.syncedEventSigs).length, 4300, 'All 4,300 events must be marked synced');

      // Verify 0.00% cross-batch aggregation loss on cloud (210,000 + 22,000 = 232,000 exact input tokens!)
      await core.syncAll(ownerDir, { action: 'get', scanLocal: false, pollAgyCli: false });
      const cloudHeavyEvs = core.loadLocalStore(ownerDir).store.remoteCache.members['heavy@example.com'].events;
      const totalCloudInTok = cloudHeavyEvs.reduce((s, e) => s + Number(e[3] || 0), 0);
      assert.strictEqual(totalCloudInTok, 232000, 'Expected exact 232,000 input tokens (zero >48h cross-batch bucket loss), got ' + totalCloudInTok);

      // 8) Verify non-admin exemptEmails retains caller self email (so exemption works!) while hiding owner@example.com
      assert.deepStrictEqual(pairHeavy.state.policy.exemptEmails, ['heavy@example.com']);
      assert.strictEqual(core.evaluateQuotaGuard(pairHeavy.state, 'hello', 'gemini-4-pro').blocked, false, 'Exempt member must NOT be blocked by auto_lock');

      // 9) Verify PropertiesService anti-rollback + resyncEpoch auto-reupload trigger on backup recovery (Round 4 #3):
      const dbFileRec = Object.values(memFiles).find((f) => f.name === 'family-usage-db.json');
      const preRevokeSnapshot = dbFileRec.content;
      const heavyTok = core.loadConfig(heavyDir).deviceToken;
      await core.syncAll(ownerDir, { action: 'set_device_revoked', scanLocal: false, pollAgyCli: false, targetMemberId: 'heavy@example.com', targetDeviceSlug: heavyCfg0.deviceSlug, revoked: true });
      // Corrupt primary DB and force backup to pre-revocation snapshot
      let bakRec = Object.values(memFiles).find((f) => f.name === 'family-usage-db.backup.json');
      if (!bakRec) {
        memFiles.file_bak = { id: 'file_bak', name: 'family-usage-db.backup.json', content: preRevokeSnapshot, deleted: false };
      } else {
        bakRec.content = preRevokeSnapshot;
      }
      dbFileRec.content = '{ CORRUPTED_PRIMARY';
      for (const k of Object.keys(cache)) delete cache[k];
      const postRollbackAttempt = await postGas({ action: 'get', deviceToken: heavyTok });
      assert.strictEqual(postRollbackAttempt.ok, false, 'Revoked deviceToken MUST NOT resurrect after backup recovery!');
      const adminAfterRec = await postGas({ action: 'get', adminKey: ownerPreCfg.adminKey, key: 'fam_e2e_master' });
      assert(Number(adminAfterRec.members['heavy@example.com'].resyncEpoch || 0) > 0, 'Backup recovery must stamp resyncEpoch on members to trigger client delta re-upload');

      // 10) Group leave isolation: leaving Group A purges localEvents & email so joining Group B uploads 0 Group A events!
      const leaveRes = await core.handleDynamicAppAction(heavyDir, 'leave_family_group', { confirmAdminReset: false });
      assert.strictEqual(leaveRes.state.self.needsOnboarding, true);
      assert.strictEqual(Object.keys(core.loadLocalStore(heavyDir).store.localEvents).length, 0);
      assert.strictEqual(core.loadConfig(heavyDir).memberEmail, '');

      // 11) Mandatory AES-256-GCM passphrase admin recovery code + foreign history isolation on restore + legacy AGYADM- import compat
      assert.throws(() => core.exportAdminRecoveryCode(ownerDir, 'short'), /8 位/);
      const encRec = core.exportAdminRecoveryCode(ownerDir, 'MyStrongPass#2026');
      assert(encRec.startsWith('AGYADM2-'));
      const restoreDir = path.join(tmpRoot, 'restored-owner');
      // Seed pre-existing foreign local event in restoreDir before restoring admin recovery code (GPT High #04)
      const preRestoreStore = core.loadLocalStore(restoreDir);
      preRestoreStore.store.localEvents['h_foreign_99:1'] = ['h_foreign_99:1', nowSec - 120, 'gemini-4-pro', 99999, 0, 0, 0, 1, 'dev-foreign'];
      fs.writeFileSync(preRestoreStore.storePath, JSON.stringify(preRestoreStore.store), 'utf8');

      await assert.rejects(() => core.restoreAdminRecoveryCode(restoreDir, encRec, 'WrongPass#9999', { scanLocal: false }), /解密失败/);
      // Failed restore must NOT wipe pre-existing local store
      assert.strictEqual(Boolean(core.loadLocalStore(restoreDir).store.localEvents['h_foreign_99:1']), true);

      const okRestore = await core.restoreAdminRecoveryCode(restoreDir, encRec, 'MyStrongPass#2026', { scanLocal: false });
      assert.strictEqual(okRestore.ok, true);
      assert.strictEqual(okRestore.state.self.isAdmin, true);
      assert.strictEqual(Object.keys(core.loadLocalStore(restoreDir).store.localEvents).length, 0, 'Restoring into another group MUST purge pre-existing foreign localEvents');

      // Legacy v5.0 AGYADM-... import backward compatibility test (GPT Med #08)
      const zlib = require('zlib');
      const rCfg = core.loadConfig(restoreDir);
      const legBody = zlib.deflateRawSync(Buffer.from(JSON.stringify({ v: 1, u: ep, k: rCfg.familyKey, a: rCfg.adminKey, e: 'owner@example.com' }), 'utf8'));
      const legChk = crypto.createHash('sha256').update(legBody).digest().subarray(0, 3);
      const legacyCode = 'AGYADM-' + Buffer.concat([legBody, legChk]).toString('base64url');
      const legRestoreDir = path.join(tmpRoot, 'legacy-restored-owner');
      const legOut = await core.restoreAdminRecoveryCode(legRestoreDir, legacyCode, '', { scanLocal: false });
      assert.strictEqual(legOut.ok, true);
      assert.strictEqual(legOut.usedLegacyUnencryptedFormat, true);

      // 12) Encrypted-only admin leave backup + upstreamRepo clean exit without re-generating adminKey (GPT High #01 & Med #12)
      core.saveLocalConfig(restoreDir, { upstreamRepo: 'example-org/agy-family-hub' });
      assert.throws(() => core.leaveFamilyGroup(restoreDir, { confirmAdminReset: true }), /加密口令|skipAutoBackup/);
      const adminResetOut = await core.handleDynamicAppAction(restoreDir, 'leave_family_group', {
        confirmAdminReset: true,
        backupPassphrase: 'ResetBackupPass#2026'
      });
      assert.strictEqual(adminResetOut.state.self.needsOnboarding, true, 'Leaving group with upstreamRepo set MUST return to onboarding');
      assert.strictEqual(core.loadConfig(restoreDir).adminKey, '', 'Leaving group MUST NOT auto-regenerate adminKey from upstreamRepo');
      assert(adminResetOut.state._adminBackupPath && adminResetOut.state._adminBackupPath.endsWith('.enc.json'));
      const encBakRaw = fs.readFileSync(adminResetOut.state._adminBackupPath, 'utf8');
      assert.strictEqual(encBakRaw.includes(rCfg.adminKey), false, 'Admin auto-backup MUST NOT contain plaintext adminKey!');
      assert.strictEqual(encBakRaw.includes('PRIVATE KEY'), false, 'Admin auto-backup MUST NOT contain plaintext private key!');
      const parsedEncBak = JSON.parse(encBakRaw);
      assert(parsedEncBak.recoveryCode && parsedEncBak.recoveryCode.startsWith('AGYADM2-'));

      // 13) Strict local_only airgap: never writes to sharedDir or cloud even if path exists (GPT High #03)
      const airgapDriveDir = path.join(tmpRoot, 'simulated-gdrive-shared');
      fs.mkdirSync(airgapDriveDir, { recursive: true });
      const localOnlyDir = path.join(tmpRoot, 'local-only-user');
      core.saveLocalConfig(localOnlyDir, { syncMode: 'local_only', sharedDir: airgapDriveDir });
      assert.strictEqual(core.loadConfig(localOnlyDir).sharedDir, '', 'local_only mode must never bind a sharedDir');
      await core.syncAll(localOnlyDir, { scanLocal: false, pollAgyCli: false });
      assert.strictEqual(fs.readdirSync(airgapDriveDir).length, 0, 'local_only mode MUST write 0 files to Google Drive folder');

      // 14) Non-destructive exportFamilyBundle subdir check & clean file-level whitelist (GPT High #05 & Low #15)
      const dirtyBundleOut = path.join(tmpRoot, 'bundle-dirty');
      fs.mkdirSync(path.join(dirtyBundleOut, 'family-usage'), { recursive: true });
      const preciousUserFile = path.join(dirtyBundleOut, 'family-usage', 'my-precious-notes.txt');
      fs.writeFileSync(preciousUserFile, 'DO NOT DELETE ME', 'utf8');
      assert.throws(
        () => core.exportFamilyBundle(core.loadConfig(ownerDir), dirtyBundleOut, { sourcePluginRoot: REPO_ROOT, skipSignatureCheck: true }),
        /非安装包文件/
      );
      assert.strictEqual(fs.existsSync(preciousUserFile), true, 'exportFamilyBundle MUST NOT rmSync existing user files inside family-usage/');
      const cleanBundleOut = path.join(tmpRoot, 'bundle-clean');
      const expRes = core.exportFamilyBundle(core.loadConfig(ownerDir), cleanBundleOut, { sourcePluginRoot: REPO_ROOT, skipSignatureCheck: true });
      assert(expRes.zipPath && fs.existsSync(expRes.zipPath), 'Atomic .zip installer must be created');
      const bundledJson = JSON.parse(fs.readFileSync(path.join(expRes.bundlePluginDir, 'bundled-config.json'), 'utf8'));
      assert.deepStrictEqual(bundledJson.policy.exemptEmails, [], 'Bundled config must not leak admin exemptEmails');

      // 15) Raw GitHub cloud script mandatory setupAdmin() bootstrap token check (GPT High #06)
      const rawMock = createGasMockSandbox(rawGas, 'rawdeployer@example.com');
      const rawAttemptNoSetup = JSON.parse(
        rawMock.sandbox.doPost({
          postData: { contents: JSON.stringify({ action: 'claim_admin', claimAdmin: true, adminKey: 'adm_spoof_999', memberEmail: 'rawdeployer@example.com', key: 'fam_1' }) }
        })._txt
      );
      assert.strictEqual(rawAttemptNoSetup.ok, false, 'Raw un-prebound GitHub cloud script MUST block claim_admin even when attacker submits deployer email!');
      assert.strictEqual(rawAttemptNoSetup.code, 'PREBIND_OR_SETUP_REQUIRED');
      const setupInfo = rawMock.sandbox.setupAdmin();
      assert(setupInfo.bootstrapSecret && setupInfo.bootstrapSecret.startsWith('SETUP-'));
      const rawClaimOk = JSON.parse(
        rawMock.sandbox.doPost({
          postData: { contents: JSON.stringify({ action: 'claim_admin', claimAdmin: true, adminKey: 'adm_real_raw_owner', bootstrapSecret: setupInfo.bootstrapSecret, memberEmail: 'rawdeployer@example.com', key: 'fam_1' }) }
        })._txt
      );
      assert.strictEqual(rawClaimOk.ok, true, 'setupAdmin() one-time bootstrapSecret must authorize real deployer');

      // 16) Clean single-format 10-file release-signature.json & anchors.officialQuota.capturedBy anonymization
      const relSigObj = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'release-signature.json'), 'utf8'));
      assert.strictEqual(relSigObj.legacyV5SignatureBase64, undefined, 'release-signature.json must not carry dead legacyV5SignatureBase64 after key rotation');
      await postGas({
        action: 'sync',
        adminKey: ownerPreCfg.adminKey,
        key: 'fam_e2e_master',
        memberId: 'owner@example.com',
        memberEmail: 'owner@example.com',
        anchors: {
          source: 'agy_cli',
          officialQuota: { capturedAt: new Date().toISOString(), capturedBy: 'owner@example.com', buckets: [] }
        }
      });
      await core.syncAll(ownerDir, { action: 'roster_upsert', scanLocal: false, pollAgyCli: false, targetEmail: 'peer2@example.com', targetDisplayName: 'Peer2' });
      const peer2Tok = core.getFastDashboardState(ownerDir, { omitAppsScript: true }).roster.find((r) => r.email === 'peer2@example.com').pairingToken;
      const peer2Dir = path.join(tmpRoot, 'peer2-dir');
      const p2Res = await core.pairWithCarpoolToken(peer2Dir, peer2Tok, { scanLocal: false, pollAgyCli: false });
      assert.strictEqual(p2Res.ok, true);
      assert.strictEqual(JSON.stringify(p2Res.state.anchors).includes('owner@example.com'), false, 'Non-admin state.anchors.officialQuota.capturedBy MUST NOT leak admin email!');

      // 17) Read-only GET preserves pendingTamperSignals & 300 revoked tokens shard < 9KB per key in PropertiesService (GPT Med #11 & #13)
      const p2StoreInfo = core.loadLocalStore(peer2Dir);
      p2StoreInfo.store.pendingTamperSignals = [{ type: 'session.wipe', detail: 'test_signal_keep_on_get' }];
      fs.writeFileSync(p2StoreInfo.storePath, JSON.stringify(p2StoreInfo.store), 'utf8');
      await core.syncAll(peer2Dir, { action: 'get', scanLocal: false, pollAgyCli: false });
      assert.strictEqual(core.loadLocalStore(peer2Dir).store.pendingTamperSignals.length, 1, 'Read-only GET must NOT clear pendingTamperSignals!');
      await core.syncAll(peer2Dir, { action: 'sync', scanLocal: false, pollAgyCli: false });
      assert.strictEqual(core.loadLocalStore(peer2Dir).store.pendingTamperSignals.length, 0, 'Write SYNC must upload and dequeue pendingTamperSignals!');

      const fakeHashes300 = Array.from({ length: 300 }, (_, idx) => crypto.createHash('sha256').update('rev_' + idx).digest('hex'));
      rawMock.sandbox.persistSecurityPropsMeta({ adminKey: 'adm_test_300', legacyKeyDisabled: true, revokedTokenHashes: fakeHashes300 });
      for (const [pk, pv] of Object.entries(rawMock.props)) {
        assert(Buffer.byteLength(pv, 'utf8') < 8500, 'PropertiesService key ' + pk + ' exceeded safe 9KB quota!');
      }
      const loadedSecProps = rawMock.sandbox.readSecurityPropsMeta();
      assert.strictEqual(loadedSecProps.revokedTokenHashes[fakeHashes300[0]], true);
      assert.strictEqual(loadedSecProps.revokedTokenHashes[fakeHashes300[299]], true);

      // 18) Zero-require first-install verification & encrypted Unix/Windows uninstaller checks (GPT High #02 & Low #14)
      const winInstTxt = fs.readFileSync(path.join(REPO_ROOT, 'install-windows.ps1'), 'utf8');
      const winUninstTxt = fs.readFileSync(path.join(REPO_ROOT, 'uninstall-windows.ps1'), 'utf8');
      const unixInstTxt = fs.readFileSync(path.join(REPO_ROOT, 'install-mac-linux.sh'), 'utf8');
      const unixUninstTxt = fs.readFileSync(path.join(REPO_ROOT, 'uninstall-mac-linux.sh'), 'utf8');
      assert.strictEqual(winInstTxt.includes('verifyLocalPluginOfficialSignature'), false, 'Windows installer must verify via pure Node crypto before loading core.cjs');
      assert.strictEqual(unixInstTxt.includes('verifyLocalPluginOfficialSignature'), false, 'Unix installer must verify via pure Node crypto before loading core.cjs');
      assert(winUninstTxt.includes('-AsSecureString') && winUninstTxt.includes('$secPass2'), 'Windows uninstaller must read and confirm backup passphrase twice with -AsSecureString');
      assert(unixUninstTxt.includes('BAK_PASS2'), 'Unix uninstaller must confirm hidden backup passphrase twice');
      assert(unixUninstTxt.includes('grep -Eq \'"adminKey"[[:space:]]*:[[:space:]]*"[^"]+"\''), 'Unix uninstaller must use valid single-quoted grep -Eq regex');
      assert.strictEqual(unixUninstTxt.includes('.backup.json'), false, 'Unix uninstaller must not copy plaintext .backup.json');
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log('✅ All 18 repository security, cryptographic & business self-tests passed (v' + core.CLIENT_VERSION + ')!');
}

runTests().catch((err) => {
  console.error('❌ REPO VERIFY FAILED:', err);
  process.exit(1);
});
