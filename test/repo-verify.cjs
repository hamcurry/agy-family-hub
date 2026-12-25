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

      const pairHeavy = await core.pairWithCarpoolToken(heavyDir, heavySeat.pairingToken, {
        scanLocal: false,
        pollAgyCli: false,
        preservePrePairingHistory: true
      });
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

      // 14) Local export functions removed: installers are only built by `npm run package` from a signed repo
      for (const removedFn of ['exportFamilyBundle', 'generateInstallerScriptsInto', 'createCrossPlatformZip']) {
        assert.strictEqual(core[removedFn], undefined, `Removed local export function ${removedFn} must stay removed`);
      }
      const removedExportActRes = await core.handleDynamicAppAction(ownerDir, 'export_family_installer', {});
      assert.strictEqual(String(removedExportActRes.message || ''), '', 'export_family_installer action must fall through as an unknown no-op');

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
      // v5.2.1: install / update / repair / uninstall are merged into one setup script per platform
      const winInstTxt = fs.readFileSync(path.join(REPO_ROOT, 'setup', 'agy-setup.ps1'), 'utf8');
      const winUninstTxt = winInstTxt;
      const unixInstTxt = fs.readFileSync(path.join(REPO_ROOT, 'setup', 'agy-setup.sh'), 'utf8');
      const unixUninstTxt = unixInstTxt;
      const winLauncherTxt = fs.readFileSync(path.join(REPO_ROOT, 'AGY Family Hub (Windows).cmd'), 'utf8');
      const macLauncherTxt = fs.readFileSync(path.join(REPO_ROOT, 'AGY Family Hub (macOS).command'), 'utf8');
      assert(winLauncherTxt.includes('setup\\agy-setup.ps1'), 'Windows launcher must run setup\\agy-setup.ps1');
      assert(macLauncherTxt.startsWith('#!/bin/bash\n') && macLauncherTxt.includes('./setup/agy-setup.sh') && !macLauncherTxt.includes('\r'), 'macOS launcher must be an LF bash script running ./setup/agy-setup.sh');
      const coreSrcTxt = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'core.cjs'), 'utf8');
      const corePubKeyB64 = (coreSrcTxt.match(/OFFICIAL_RELEASE_PUBLIC_KEY_PEM = \[\s*'-----BEGIN PUBLIC KEY-----',\s*'([A-Za-z0-9+/=]+)'/) || [])[1];
      assert(corePubKeyB64, 'core.cjs must declare the official release public key');
      for (const [setupName, setupTxt] of [['agy-setup.ps1', winInstTxt], ['agy-setup.sh', unixInstTxt]]) {
        const keysInSetup = setupTxt.match(/MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=/g) || [];
        assert(keysInSetup.length >= 1 && keysInSetup.every((k) => k === corePubKeyB64), `${setupName} official public key must match lib/core.cjs`);
      }
      for (const oldInstaller of ['install-windows.ps1', 'uninstall-windows.ps1', 'install-mac-linux.sh', 'uninstall-mac-linux.sh', 'install-windows.cmd', 'uninstall-windows.cmd']) {
        assert.strictEqual(fs.existsSync(path.join(REPO_ROOT, oldInstaller)), false, `Legacy installer ${oldInstaller} must be removed`);
      }
      assert.strictEqual(winInstTxt.includes('verifyLocalPluginOfficialSignature'), false, 'Windows installer must verify via pure Node crypto before loading core.cjs');
      assert.strictEqual(unixInstTxt.includes('verifyLocalPluginOfficialSignature'), false, 'Unix installer must verify via pure Node crypto before loading core.cjs');
      assert(winUninstTxt.includes('-AsSecureString') && winUninstTxt.includes('$bakPass2'), 'Windows uninstaller must read and confirm backup passphrase twice with -AsSecureString');
      assert(winUninstTxt.includes('$bakPass -cne $bakPass2'), 'Windows uninstaller must compare backup passphrases case-sensitively with -cne');
      assert(winUninstTxt.includes('$hasOrphanOtaKey') && winUninstTxt.includes('if(!cfg.adminKey)process.exit(0);'), 'Windows uninstaller must skip orphan ota-signing-key without adminKey');
      assert(unixUninstTxt.includes('BAK_PASS2'), 'Unix uninstaller must confirm hidden backup passphrase twice');
      assert(unixUninstTxt.includes('HAS_ORPHAN_OTA') && unixUninstTxt.includes('if(!cfg.adminKey)process.exit(0);'), 'Unix uninstaller must skip orphan ota-signing-key without adminKey');
      assert(unixUninstTxt.includes('grep -Eq \'"adminKey"[[:space:]]*:[[:space:]]*"[^"]+"\''), 'Unix uninstaller must use valid single-quoted grep -Eq regex');
      assert.strictEqual(unixUninstTxt.includes('.backup.json'), false, 'Unix uninstaller must not copy plaintext .backup.json');

      // 19) Multi-batch (>2,000 events) first-time pairing mid-stream network drop MUST preserve issued deviceToken & resume cleanly (v5.2.1 #1 & #8)
      await core.syncAll(ownerDir, { action: 'roster_upsert', scanLocal: false, pollAgyCli: false, targetEmail: 'partial@example.com', targetDisplayName: 'PartialUser' });
      const partialSeatTok = core.getFastDashboardState(ownerDir, { omitAppsScript: true }).roster.find((r) => r.email === 'partial@example.com').pairingToken;

      let failNextSyncPost = false;
      const flakySrv = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const parsedReq = body ? JSON.parse(body) : {};
          if (failNextSyncPost) {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            res.end('Bad Gateway simulated drop');
            return;
          }
          // After batch 0 (pair_invite) succeeds and issues deviceToken, fail batch 1!
          if (parsedReq.action === 'pair_invite') {
            failNextSyncPost = true;
          }
          const out = sandbox.doPost({ postData: { contents: body } });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(out._txt);
        });
      });
      await new Promise((r) => flakySrv.listen(0, '127.0.0.1', r));
      const flakyEp = 'http://127.0.0.1:' + flakySrv.address().port + '/exec';
      try {
        const decodedPartial = core.decodeCarpoolPairingToken(partialSeatTok);
        const flakyToken = core.encodeCarpoolPairingToken({
          endpointUrl: flakyEp,
          inviteToken: decodedPartial.inviteToken,
          otaPublicKeyPem: decodedPartial.otaPublicKeyPem
        });
        const partialDir = path.join(tmpRoot, 'partial-member');
        const pCfg0 = core.loadConfig(partialDir);
        const pStore0 = core.loadLocalStore(partialDir);
        for (let k = 0; k < 2500; k++) {
          pStore0.store.localEvents['h_part_' + k + ':1'] = ['h_part_' + k + ':1', nowSec - 3000 + (k % 2500), 'gemini-4-pro', 10, 0, 0, 0, 1, pCfg0.deviceSlug];
        }
        fs.writeFileSync(pStore0.storePath, JSON.stringify(pStore0.store), 'utf8');

        const midDropAct = await core.handleDynamicAppAction(
          partialDir,
          'pair_carpool_token',
          { pairingToken: flakyToken },
          { preservePrePairingHistory: true, scanLocal: false, pollAgyCli: false }
        );
        assert.strictEqual(midDropAct.isError, true, 'Batch 1 HTTP 502 must report partial sync error');
        assert(midDropAct.message.includes('无需重新粘贴配对码'), 'Partial batch failure after token issuance must tell user to click sync without re-pairing');
        const savedAfterDropCfg = core.loadConfig(partialDir);
        assert(savedAfterDropCfg.deviceToken && savedAfterDropCfg.deviceToken.startsWith('dtok_'), 'Issued deviceToken from batch 0 MUST NOT be wiped by rollback!');
        assert.strictEqual(savedAfterDropCfg.memberEmail, 'partial@example.com');
        const storeAfterDrop = core.loadLocalStore(partialDir).store;
        const totalLocalEventsCount = Object.keys(storeAfterDrop.localEvents).length;
        assert(totalLocalEventsCount >= 2500, 'All 2,500 seeded events must remain in local store');
        assert.strictEqual(Object.keys(storeAfterDrop.syncedEventSigs).length, 2000, 'Batch 0 (2,000 events) must stay marked synced');

        // Lift network drop -> next normal sync resumes remaining batches with saved deviceToken!
        failNextSyncPost = false;
        const resumeRes = await core.syncAll(partialDir, { action: 'sync', scanLocal: false, pollAgyCli: false });
        assert.strictEqual(resumeRes.syncError, '', 'Resumed sync after transient drop must succeed: ' + resumeRes.syncError);
        assert.strictEqual(Object.keys(resumeRes.store.syncedEventSigs).length, totalLocalEventsCount, 'All remaining events must complete on resume');

        // Conversely, if batch 0 ITSELF fails before any deviceToken is acquired, full rollback MUST restore both config.json and usage-store.json + Item #8 guidance shown
        failNextSyncPost = true;
        const batch0FailDir = path.join(tmpRoot, 'batch0-fail-member');
        const b0PreStore = core.loadLocalStore(batch0FailDir);
        b0PreStore.store.localEvents['h_b0_keep:1'] = ['h_b0_keep:1', nowSec - 120, 'gemini-4-pro', 100, 0, 0, 0, 1, 'dev-b0'];
        fs.writeFileSync(b0PreStore.storePath, JSON.stringify(b0PreStore.store), 'utf8');
        const fakeUnusedTok = core.encodeCarpoolPairingToken({
          endpointUrl: flakyEp,
          inviteToken: 'inv_' + crypto.randomBytes(16).toString('hex'),
          otaPublicKeyPem: decodedPartial.otaPublicKeyPem
        });
        const b0FailAct = await core.handleDynamicAppAction(
          batch0FailDir,
          'pair_carpool_token',
          { pairingToken: fakeUnusedTok },
          { scanLocal: false, pollAgyCli: false }
        );
        assert.strictEqual(b0FailAct.isError, true);
        assert.strictEqual(b0FailAct.state.self.needsOnboarding, true, 'Batch 0 failure with 0 acquired token must roll back to onboarding');
        assert.strictEqual(Boolean(core.loadLocalStore(batch0FailDir).store.localEvents['h_b0_keep:1']), true, 'Batch 0 failure rollback MUST restore pre-existing usage-store.json history');
        assert(b0FailAct.message.includes('请联系管理员在「👥 成员」点 🔄 重新生成'), 'Batch 0 network failure message must include Item #8 regen guidance');
      } finally {
        await new Promise((r) => flakySrv.close(r));
      }

      // 20) Redistribution license compliance (LICENSE + THIRD_PARTY_NOTICES.md in bundle, ZIP, installers & server.cjs legal header) + removal of obsolete exportOpenSourceGithubRepo (v5.2.1 #2 & #6)
      assert.strictEqual(core.exportOpenSourceGithubRepo, undefined, 'Obsolete incomplete exportOpenSourceGithubRepo must be removed');
      assert(winInstTxt.includes("'LICENSE', 'THIRD_PARTY_NOTICES.md'"), 'Windows installer copy list must include LICENSE and THIRD_PARTY_NOTICES.md');
      const packagerTxt = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'package.cjs'), 'utf8');
      assert(packagerTxt.includes("'LICENSE',") && packagerTxt.includes("'THIRD_PARTY_NOTICES.md',"), 'Release packager must ship LICENSE and THIRD_PARTY_NOTICES.md');
      assert(unixInstTxt.includes('LICENSE THIRD_PARTY_NOTICES.md'), 'Unix installer copy list must include LICENSE and THIRD_PARTY_NOTICES.md');
      const serverBundleHead = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'server.cjs'), 'utf8').slice(0, 300);
      assert(serverBundleHead.includes('MIT License') && serverBundleHead.includes('THIRD_PARTY_NOTICES.md'), 'Bundled scripts/server.cjs must retain top-level license & third-party notice comment');

      // 21) Legacy plain backup file listing & redaction + restoreAdminRecoveryCode 3-file rollback on rejected adminKey (v5.2.1 #4 & #7)
      const bakTestDataDir = path.join(tmpRoot, 'bak-list-check', 'plugin-data');
      core.saveLocalConfig(bakTestDataDir, { adminKey: 'adm_list_check_123' });
      const siblingBakDir = path.join(tmpRoot, 'bak-list-check', 'family-usage-admin-backup');
      fs.mkdirSync(siblingBakDir, { recursive: true });
      fs.writeFileSync(path.join(siblingBakDir, 'admin-groupA-old.backup.json'), '{"a":"legacy1"}', 'utf8');
      fs.writeFileSync(path.join(siblingBakDir, 'admin-groupB-old.backup.json'), '{"a":"legacy2"}', 'utf8');
      fs.writeFileSync(path.join(siblingBakDir, 'admin-groupA-new.enc.json'), '{"format":"v2"}', 'utf8');
      assert.deepStrictEqual(core.listLegacyPlainAdminBackups(bakTestDataDir), ['admin-groupA-old.backup.json', 'admin-groupB-old.backup.json']);
      const bakAdminState = core.getFastDashboardState(bakTestDataDir, { omitAppsScript: true });
      assert.strictEqual(bakAdminState.adminInfo.legacyPlainBackupCount, 2);
      assert.strictEqual(core.redactStateForModelToolResult(bakAdminState).adminInfo.legacyPlainBackupFiles.length, 0, 'Model-redacted state must not expose local backup filenames');

      // Failed cloud verification during restoreAdminRecoveryCode must cleanly roll back config.json, ota-signing-key.json, and usage-store.json
      const badRecPayload = zlib.deflateRawSync(Buffer.from(JSON.stringify({ v: 3, u: ep, k: 'fam_e2e_master', a: 'adm_wrong_key_00000', e: 'owner@example.com', pk: ephPub, sk: ephPriv }), 'utf8'));
      const badSalt = crypto.randomBytes(16);
      const badIv = crypto.randomBytes(12);
      const badAes = crypto.scryptSync('ValidPass#12345', badSalt, 32, { N: 32768, r: 8, p: 1, maxmem: 67108864 });
      const badCipher = crypto.createCipheriv('aes-256-gcm', badAes, badIv);
      const badEnc = Buffer.concat([badCipher.update(badRecPayload), badCipher.final()]);
      const badCode = 'AGYADM2-' + Buffer.concat([Buffer.from([3]), badSalt, badIv, badCipher.getAuthTag(), badEnc]).toString('base64url');
      const rbTargetDir = path.join(tmpRoot, 'rb-three-files');
      core.saveLocalConfig(rbTargetDir, { memberEmail: 'keepme@example.com', displayName: 'KeepMe' });
      const rbStore = core.loadLocalStore(rbTargetDir);
      rbStore.store.localEvents['h_keep_1:1'] = ['h_keep_1:1', nowSec - 30, 'gemini-4-pro', 500, 0, 100, 0, 1, 'dev-keep'];
      fs.writeFileSync(rbStore.storePath, JSON.stringify(rbStore.store), 'utf8');
      await assert.rejects(() => core.restoreAdminRecoveryCode(rbTargetDir, badCode, 'ValidPass#12345'), /管理员身份云端核验未通过/);
      assert.strictEqual(core.loadConfig(rbTargetDir).memberEmail, 'keepme@example.com', 'config.json must roll back after rejected recovery');
      assert.strictEqual(fs.existsSync(path.join(rbTargetDir, 'ota-signing-key.json')), false, 'Newly written ota-signing-key.json must be removed on rollback');
      assert.strictEqual(Boolean(core.loadLocalStore(rbTargetDir).store.localEvents['h_keep_1:1']), true, 'usage-store.json events must roll back intact');

      // 22) v5.2.2: Default first-time pairing timestamp cutoff + calibration anti-inflation guard + cloud officialCodeHashes whitelist + mobile TG Option B format
      await core.syncAll(ownerDir, { action: 'roster_upsert', scanLocal: false, pollAgyCli: false, targetEmail: 'freshjoin@example.com', targetDisplayName: 'FreshJoin' });
      const freshJoinTok = core.getFastDashboardState(ownerDir, { omitAppsScript: true }).roster.find((r) => r.email === 'freshjoin@example.com').pairingToken;
      const freshJoinDir = path.join(tmpRoot, 'fresh-join-cutoff');
      const fjStore0 = core.loadLocalStore(freshJoinDir);
      // Seed $400 of pre-joining personal logs (2 days before joining) — MUST NOT leak into family group on default first-time pairing!
      fjStore0.store.localEvents['h_prejoin_1:1'] = ['h_prejoin_1:1', nowSec - 172800, 'gemini-4-carbon-high', 5000000, 0, 1000000, 0, 1, 'dev-pre'];
      fs.writeFileSync(fjStore0.storePath, JSON.stringify(fjStore0.store), 'utf8');
      const beforeJoinSec = Math.floor(Date.now() / 1000);
      const fjRes = await core.pairWithCarpoolToken(freshJoinDir, freshJoinTok, { scanLocal: false, pollAgyCli: false });
      assert.strictEqual(fjRes.ok, true);
      assert.strictEqual(Object.keys(core.loadLocalStore(freshJoinDir).store.localEvents).length, 0, 'Default first-time pairing MUST purge pre-join local history');
      assert(core.loadLocalStore(freshJoinDir).store.memberCutoffSec >= beforeJoinSec, 'Default first-time pairing MUST set memberCutoffSec to join timestamp');
      await core.syncAll(ownerDir, { action: 'get', scanLocal: false, pollAgyCli: false });
      const cloudFreshEvs = (core.loadLocalStore(ownerDir).store.remoteCache.members['freshjoin@example.com'] || {}).events || [];
      assert.strictEqual(cloudFreshEvs.length, 0, 'Zero pre-join historical logs may enter cloud family pool');

      // Calibration anti-inflation guard: when pre-install logs inflate cumulative impliedPool100Usd ($5,377) >25% above cleanBenchmarkUsd ($2,975), safeCalibrateUsd redirects to $2,975!
      const calStore = core.loadLocalStore(path.join(tmpRoot, 'cal-anti-inflate')).store;
      const calCfg = core.saveLocalConfig(path.join(tmpRoot, 'cal-anti-inflate'), {
        memberEmail: 'cal@example.com',
        adminKey: 'adm_cal_1',
        anchors: {
          source: 'agy_cli',
          geminiWeeklyResetMs: (nowSec + 4 * 86400) * 1000,
          officialQuota: {
            capturedAt: new Date(nowSec * 1000).toISOString(),
            capturedBy: 'cal',
            buckets: [{ id: 'gemini-weekly', remainingPct: 65.85, usedPct: 34.15, resetMs: (nowSec + 4 * 86400) * 1000 }]
          }
        }
      });
      calStore.calibrationAlgoVersion = 2;
      calStore.calibrationSamples = { 'gemini-5h': [], 'gemini-weekly': [2968.8, 2975.0, 2980.75], '3p-5h': [], '3p-weekly': [] };
      // ~1836 USD in gemini-weekly at 34.15% officialUsedPct -> implied ~$5376 (> 2975 * 1.25)
      calStore.localEvents['h_inflated:1'] = ['h_inflated:1', nowSec - 600, 'gemini-4-neon-high', 0, 0, 91800000, 0, 10, calCfg.deviceSlug];
      const calSt = core.buildFullDashboardState(calCfg, calStore, { omitAppsScript: true, nowMs: nowSec * 1000 });
      assert.strictEqual(calSt.buckets.geminiWeekly.poolAudit.isCumulativePolluted, true, 'Inflated cumulative baseline (>1.25x clean median) must be flagged polluted');
      assert.strictEqual(calSt.buckets.geminiWeekly.poolAudit.safeCalibrateUsd, 2975, 'safeCalibrateUsd must redirect to cleanBenchmarkUsd ($2,975) instead of inflated $5,376');

      // Mobile Telegram 3-line non-wrapping briefing check
      const tgHtmlSample = core.formatTelegramBriefingHtml(calSt);
      assert(tgHtmlSample.includes('成员占池明细') && !tgHtmlSample.includes('→') && !tgHtmlSample.includes('└'), 'Telegram briefing must use 2-3 line per-member mobile layout');
      const tgBarLines = tgHtmlSample.split('\n').filter((l) => l.includes('█') || l.includes('░'));
      assert(tgBarLines.length > 0 && tgBarLines.every((l) => !l.includes('（') && !l.includes('(')), 'Battery bar lines must NOT append parenthesized reset text on the same line (prevents mobile wrapping)');

      // MCP sandboxed iframe safety: zero native window.confirm / window.alert / window.prompt in UI source & bundle
      const appJsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'app.js'), 'utf8');
      const appHtmlBuilt = fs.readFileSync(path.join(REPO_ROOT, 'ui', 'app.html'), 'utf8');
      assert(!/window\.(confirm|alert|prompt)\s*\(/.test(appJsSrc), 'src/app.js must NOT call window.confirm/alert/prompt inside sandboxed MCP iframe');
      assert(!/window\.(confirm|alert|prompt)\s*\(/.test(appHtmlBuilt), 'ui/app.html must NOT contain window.confirm/alert/prompt');
      assert(appJsSrc.includes('askAppConfirm(') && !appJsSrc.includes('临时开启旧版兼容') && !appJsSrc.includes('toggle-legacy-key'), 'src/app.js must use askAppConfirm modal and have zero legacy key toggle');

      // Zero legacy shared-key member auth channel: non-admin request carrying only shared familyKey must be rejected
      const legacySharedAttempt = await postGas({ action: 'get', key: 'fam_e2e_master', memberId: 'freshjoin@example.com' });
      assert.strictEqual(legacySharedAttempt.ok, false, 'Legacy shared familyKey member request MUST be rejected');
      assert.strictEqual(legacySharedAttempt.code, 'AUTH_FAILED');

      // Cloud officialCodeHashes whitelist: re-publishing same version with a new codeHash must NOT false-alarm devices still reporting previous official codeHash
      await postGas({
        action: 'publish_ota',
        adminKey: ownerPreCfg.adminKey,
        key: 'fam_e2e_master',
        otaRelease: { version: '5.2.2', sha256: 'a'.repeat(64), codeHash: 'hash_build_1_aaaaaaaa', bundleGzipBase64: 'H4sIAAAAAAAAA6tWKkktLlGyUlAqS8wpTtVRKi1OLYrPTFGyUjI0MlaqBQB7W7+LIwAAAA==', signatureBase64: 'c2lnMQ==' }
      });
      await postGas({
        action: 'publish_ota',
        adminKey: ownerPreCfg.adminKey,
        key: 'fam_e2e_master',
        otaRelease: { version: '5.2.2', sha256: 'b'.repeat(64), codeHash: 'hash_build_2_bbbbbbbb', bundleGzipBase64: 'H4sIAAAAAAAAA6tWKkktLlGyUlAqS8wpTtVRKi1OLYrPTFGyUjI0MlaqBQB7W7+LIwAAAA==', signatureBase64: 'c2lnMg==' }
      });
      const logsBeforeCheckin = ((await postGas({ action: 'get', adminKey: ownerPreCfg.adminKey, key: 'fam_e2e_master' })).auditLogs || []).length;
      const fjTok = core.loadConfig(freshJoinDir).deviceToken;
      const prevHashSync = await postGas({
        action: 'heartbeat',
        deviceToken: fjTok,
        clientVersion: '5.2.2',
        memberId: 'freshjoin@example.com',
        deviceInfo: { deviceSlug: core.loadConfig(freshJoinDir).deviceSlug, hostname: 'FRESH-PC', platform: 'win32', codeHash: 'hash_build_1_aaaaaaaa', accountStatus: 'verified' }
      });
      assert.strictEqual(prevHashSync.ok, true);
      const afterAdminView = await postGas({ action: 'get', adminKey: ownerPreCfg.adminKey, key: 'fam_e2e_master' });
      assert.strictEqual((afterAdminView.auditLogs || []).length, logsBeforeCheckin, 'Previously published official codeHash on same version MUST NOT trigger code.tamper false alarm!');

      // 23) Security & edge-case regressions:
      // (a) payload._testOptions in handleDynamicAppAction MUST be ignored (blocks officialPublicKeyPemOverride / targetPluginRoot injection)
      const attackerKeys = crypto.generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
      });
      await core.syncAll(ownerDir, { action: 'roster_upsert', scanLocal: false, pollAgyCli: false, targetEmail: 'injectcheck@example.com', targetDisplayName: 'InjectCheck' });
      const injTok = core.getFastDashboardState(ownerDir, { omitAppsScript: true }).roster.find((r) => r.email === 'injectcheck@example.com').pairingToken;
      const injDir = path.join(tmpRoot, 'inject-test-member');
      const injVictimRoot = path.join(tmpRoot, 'inject-victim-plugin');
      fs.mkdirSync(injVictimRoot, { recursive: true });
      const injStore0 = core.loadLocalStore(injDir);
      injStore0.store.localEvents['h_should_purge:1'] = ['h_should_purge:1', nowSec - 5000, 'gemini-4-pro', 500, 0, 0, 0, 1, 'dev-inj'];
      fs.writeFileSync(injStore0.storePath, JSON.stringify(injStore0.store), 'utf8');
      await core.handleDynamicAppAction(
        injDir,
        'pair_carpool_token',
        {
          pairingToken: injTok,
          _testOptions: {
            preservePrePairingHistory: true,
            officialPublicKeyPemOverride: attackerKeys.publicKey,
            targetPluginRoot: injVictimRoot
          }
        },
        { scanLocal: false, pollAgyCli: false }
      );
      assert.strictEqual(
        Boolean(core.loadLocalStore(injDir).store.localEvents['h_should_purge:1']),
        false,
        'payload._testOptions MUST be completely ignored by handleDynamicAppAction'
      );
      assert.strictEqual(fs.readdirSync(injVictimRoot).length, 0, 'payload._testOptions.targetPluginRoot MUST never be honored');

      // (b) Re-pairing within the SAME family group preserves post-join local history & deviceSlug (Item 04)
      const fjOrigSlug = core.loadConfig(freshJoinDir).deviceSlug;
      const fjStoreBefore = core.loadLocalStore(freshJoinDir);
      fjStoreBefore.store.localEvents['h_same_grp_keep:1'] = ['h_same_grp_keep:1', nowSec - 5, 'gemini-4-pro', 300, 0, 0, 0, 1, fjOrigSlug];
      fs.writeFileSync(fjStoreBefore.storePath, JSON.stringify(fjStoreBefore.store), 'utf8');
      await core.syncAll(ownerDir, { action: 'roster_upsert', scanLocal: false, pollAgyCli: false, targetEmail: 'freshjoin@example.com', regenerateCode: true });
      const sameGrpNewTok = core.getFastDashboardState(ownerDir, { omitAppsScript: true }).roster.find((r) => r.email === 'freshjoin@example.com').pairingToken;
      const sameGrpRepair = await core.handleDynamicAppAction(
        freshJoinDir,
        'pair_carpool_token',
        { pairingToken: sameGrpNewTok },
        { scanLocal: false, pollAgyCli: false }
      );
      assert.strictEqual(sameGrpRepair.isError, false, sameGrpRepair.message);
      assert.strictEqual(core.loadConfig(freshJoinDir).deviceSlug, fjOrigSlug, 'Same-group same-seat re-pair must preserve deviceSlug');
      assert.strictEqual(Boolean(core.loadLocalStore(freshJoinDir).store.localEvents['h_same_grp_keep:1']), true, 'Same-group same-seat re-pair must NOT wipe post-join local history');
      const fjCloudAfterSameRepair = (await postGas({ action: 'get', adminKey: ownerPreCfg.adminKey, key: 'fam_e2e_master' })).members['freshjoin@example.com'];
      assert(
        fjCloudAfterSameRepair && (fjCloudAfterSameRepair.events || []).some((e) => e[0] === 'h_same_grp_keep:1'),
        'Same-group same-seat re-pair follow-up sync must upload preserved unsynced events to that same member'
      );

      // (b2) Re-pairing on a shared PC to a DIFFERENT member seat in the SAME family group MUST NOT upload Member A's unsynced events to Member B, and MUST assign a new deviceSlug
      const fjUnsyncedStore = core.loadLocalStore(freshJoinDir);
      fjUnsyncedStore.store.localEvents['h_memberA_unsynced:1'] = ['h_memberA_unsynced:1', nowSec - 2, 'gemini-4-pro', 99999, 0, 0, 0, 1, fjOrigSlug];
      fs.writeFileSync(fjUnsyncedStore.storePath, JSON.stringify(fjUnsyncedStore.store), 'utf8');
      await core.syncAll(ownerDir, { action: 'roster_upsert', scanLocal: false, pollAgyCli: false, targetEmail: 'injectcheck@example.com', regenerateCode: true });
      const siblingTok = core.getFastDashboardState(ownerDir, { omitAppsScript: true }).roster.find((r) => r.email === 'injectcheck@example.com').pairingToken;
      const seatSwitchAct = await core.handleDynamicAppAction(
        freshJoinDir,
        'pair_carpool_token',
        { pairingToken: siblingTok },
        { scanLocal: false, pollAgyCli: false }
      );
      assert.strictEqual(seatSwitchAct.isError, false, seatSwitchAct.message);
      const siblingCfg = core.loadConfig(freshJoinDir);
      assert.strictEqual(siblingCfg.memberEmail, 'injectcheck@example.com');
      assert.notStrictEqual(siblingCfg.deviceSlug, fjOrigSlug, 'Same-group seat switch to another member MUST assign a distinct deviceSlug');
      assert.strictEqual(Object.keys(core.loadLocalStore(freshJoinDir).store.localEvents).length, 0, 'Same-group seat switch to another member MUST purge previous member local history');
      const siblingCloudMember = (await postGas({ action: 'get', adminKey: ownerPreCfg.adminKey, key: 'fam_e2e_master' })).members['injectcheck@example.com'];
      assert.strictEqual(
        ((siblingCloudMember && siblingCloudMember.events) || []).length,
        0,
        'Previous member unsynced events MUST NEVER be uploaded to the new member seat!'
      );
      assert.strictEqual(siblingCfg.pendingHistoryOwnerEmail, '', 'Normal seat switch must clear pendingHistoryOwnerEmail after purge');

      // (b3) Crash / disk-full fault injection during same-group seat switch:
      //      1) Handshake writes new member B credential, then usage-store.json write fails (ENOSPC) -> pairing throws, pendingHistoryOwnerEmail stays Member A;
      //      2) Next sync while disk is still unwritable sends heartbeat ONLY (0 Member A events uploaded);
      //      3) Once disk recovers writable, next sync auto-purges Member A local history and clears pendingHistoryOwnerEmail!
      const crashProbeStore = core.loadLocalStore(freshJoinDir);
      crashProbeStore.store.localEvents['h_crash_leak_probe:1'] = [
        'h_crash_leak_probe:1',
        nowSec - 1,
        'gemini-4-pro',
        88888,
        0,
        0,
        0,
        1,
        siblingCfg.deviceSlug
      ];
      fs.writeFileSync(crashProbeStore.storePath, JSON.stringify(crashProbeStore.store), 'utf8');
      await core.syncAll(ownerDir, {
        action: 'roster_upsert',
        scanLocal: false,
        pollAgyCli: false,
        targetEmail: 'freshjoin@example.com',
        regenerateCode: true
      });
      const backToFjTok = core
        .getFastDashboardState(ownerDir, { omitAppsScript: true })
        .roster.find((r) => r.email === 'freshjoin@example.com').pairingToken;

      const origWriteFileSync = fs.writeFileSync;
      const targetStorePrefix = path.resolve(path.join(freshJoinDir, 'usage-store.json'));
      const targetCfgPrefix = path.resolve(path.join(freshJoinDir, 'config.json'));
      let blockFreshJoinStoreWrite = true;
      let blockConfigClearPendingOwner = false;
      fs.writeFileSync = function patchedWriteFileSync(fileArg, contentArg, ...rest) {
        const resolvedArg = path.resolve(String(fileArg));
        if (blockFreshJoinStoreWrite && resolvedArg.startsWith(targetStorePrefix)) {
          const ioErr = new Error('ENOSPC: simulated disk full writing usage-store.json');
          ioErr.code = 'ENOSPC';
          throw ioErr;
        }
        if (
          blockConfigClearPendingOwner &&
          resolvedArg.startsWith(targetCfgPrefix) &&
          typeof contentArg === 'string' &&
          contentArg.includes('"pendingHistoryOwnerEmail": ""')
        ) {
          const cfgErr = new Error('ENOSPC: simulated disk full clearing pendingHistoryOwnerEmail in config.json');
          cfgErr.code = 'ENOSPC';
          throw cfgErr;
        }
        return origWriteFileSync.call(fs, fileArg, contentArg, ...rest);
      };
      try {
        await assert.rejects(
          () =>
            core.handleDynamicAppAction(
              freshJoinDir,
              'pair_carpool_token',
              { pairingToken: backToFjTok },
              { scanLocal: false, pollAgyCli: false }
            ),
          /ENOSPC/
        );
        // Check 1: Credential belongs to new seat, unpurged event still on disk, AND pendingHistoryOwnerEmail records true owner ('injectcheck@example.com')!
        const cfgAfterCrash = core.loadConfig(freshJoinDir);
        assert.strictEqual(cfgAfterCrash.memberEmail, 'freshjoin@example.com');
        assert.strictEqual(
          cfgAfterCrash.pendingHistoryOwnerEmail,
          'injectcheck@example.com',
          'pendingHistoryOwnerEmail MUST record previous owner when store purge fails'
        );
        assert.strictEqual(
          Boolean(core.loadLocalStore(freshJoinDir).store.localEvents['h_crash_leak_probe:1']),
          true,
          'Disk store still holds unpurged event while unwritable'
        );

        // Check 2: Subsequent sync while disk is STILL unwritable degrades to pure heartbeat and uploads 0 leaked events!
        const degradedSync = await core.syncAll(freshJoinDir, { action: 'sync', scanLocal: false, pollAgyCli: false });
        assert.strictEqual(degradedSync.syncError, '');
        assert.strictEqual(
          core.loadConfig(freshJoinDir).pendingHistoryOwnerEmail,
          'injectcheck@example.com',
          'pendingHistoryOwnerEmail must persist until purge actually writes to disk'
        );
        const fjCloudDuringOutage = (await postGas({ action: 'get', adminKey: ownerPreCfg.adminKey, key: 'fam_e2e_master' })).members['freshjoin@example.com'];
        assert.strictEqual(
          (fjCloudDuringOutage.events || []).some((e) => e[0] === 'h_crash_leak_probe:1'),
          false,
          'Unpurged previous-member event MUST NEVER be uploaded while pendingHistoryOwnerEmail differs from current member!'
        );

        // Check 3: Disk recovers writable -> next sync automatically completes purge and clears pendingHistoryOwnerEmail!
        blockFreshJoinStoreWrite = false;
        const healedSync = await core.syncAll(freshJoinDir, { action: 'sync', scanLocal: false, pollAgyCli: false });
        assert.strictEqual(healedSync.syncError, '');
        const cfgAfterHeal = core.loadConfig(freshJoinDir);
        assert.strictEqual(cfgAfterHeal.pendingHistoryOwnerEmail, '', 'pendingHistoryOwnerEmail must auto-clear once disk purge succeeds');
        assert.strictEqual(cfgAfterHeal.pendingSeatSwitchSalt, '');
        assert.strictEqual(
          Object.keys(core.loadLocalStore(freshJoinDir).store.localEvents).length,
          0,
          'Previous member localEvents must be purged on disk after recovery'
        );
        const fjCloudAfterHeal = (await postGas({ action: 'get', adminKey: ownerPreCfg.adminKey, key: 'fam_e2e_master' })).members['freshjoin@example.com'];
        assert.strictEqual(
          (fjCloudAfterHeal.events || []).some((e) => e[0] === 'h_crash_leak_probe:1'),
          false,
          'Leaked event must remain 0% uploaded after self-healing purge!'
        );

        // (b4) GPT-01 regression: A -> B store purge fails (ENOSPC), then disk recovers and user IMMEDIATELY re-pairs with B's 2nd pairing code (WITHOUT syncing first):
        //      B on cloud MUST remain 0 tokens, and A's 9 unsynced local events MUST be purged!
        const gpt01Store = core.loadLocalStore(freshJoinDir);
        const fjSlugForA = core.loadConfig(freshJoinDir).deviceSlug;
        for (let aIdx = 0; aIdx < 9; aIdx++) {
          gpt01Store.store.localEvents['h_gpt01_a_' + aIdx + ':1'] = [
            'h_gpt01_a_' + aIdx + ':1',
            nowSec - 10 + aIdx,
            'gemini-4-pro',
            4444,
            0,
            0,
            0,
            1,
            fjSlugForA
          ];
        }
        origWriteFileSync.call(fs, gpt01Store.storePath, JSON.stringify(gpt01Store.store), 'utf8');
        await core.syncAll(ownerDir, {
          action: 'roster_upsert',
          scanLocal: false,
          pollAgyCli: false,
          targetEmail: 'injectcheck@example.com',
          regenerateCode: true
        });
        const bTok1 = core
          .getFastDashboardState(ownerDir, { omitAppsScript: true })
          .roster.find((r) => r.email === 'injectcheck@example.com').pairingToken;
        blockFreshJoinStoreWrite = true;
        await assert.rejects(
          () =>
            core.handleDynamicAppAction(
              freshJoinDir,
              'pair_carpool_token',
              { pairingToken: bTok1 },
              { scanLocal: false, pollAgyCli: false }
            ),
          /ENOSPC/
        );
        assert.strictEqual(core.loadConfig(freshJoinDir).memberEmail, 'injectcheck@example.com');
        assert.strictEqual(core.loadConfig(freshJoinDir).pendingHistoryOwnerEmail, 'freshjoin@example.com');

        // Disk recovers, user does NOT sync — directly re-pairs with B's brand-new 2nd pairing code!
        blockFreshJoinStoreWrite = false;
        await core.syncAll(ownerDir, {
          action: 'roster_upsert',
          scanLocal: false,
          pollAgyCli: false,
          targetEmail: 'injectcheck@example.com',
          regenerateCode: true
        });
        const bTok2 = core
          .getFastDashboardState(ownerDir, { omitAppsScript: true })
          .roster.find((r) => r.email === 'injectcheck@example.com').pairingToken;
        const directRePairB = await core.handleDynamicAppAction(
          freshJoinDir,
          'pair_carpool_token',
          { pairingToken: bTok2 },
          { scanLocal: false, pollAgyCli: false }
        );
        assert.strictEqual(directRePairB.isError, false, directRePairB.message);
        assert.strictEqual(core.loadConfig(freshJoinDir).pendingHistoryOwnerEmail, '');
        assert.strictEqual(
          Object.keys(core.loadLocalStore(freshJoinDir).store.localEvents).length,
          0,
          'GPT-01: Re-pairing B again after disk recovery MUST still purge A local history!'
        );
        const bCloudAfterGpt01 = (await postGas({ action: 'get', adminKey: ownerPreCfg.adminKey, key: 'fam_e2e_master' })).members['injectcheck@example.com'];
        assert.strictEqual(
          ((bCloudAfterGpt01 && bCloudAfterGpt01.events) || []).length,
          0,
          'GPT-01: Member B on cloud MUST have 0 leaked events from Member A!'
        );

        // (b5) GPT-02 regression: Same-member re-pair (B -> B) fails writing config.json when clearing pendingHistoryOwnerEmail:
        //      After restart / disk recovery, next sync MUST preserve B's own unsynced records (NOT purge them!) and upload them cleanly!
        const bOwnStore = core.loadLocalStore(freshJoinDir);
        const bOwnSlug = core.loadConfig(freshJoinDir).deviceSlug;
        bOwnStore.store.localEvents['h_gpt02_own_keep:1'] = [
          'h_gpt02_own_keep:1',
          nowSec - 1,
          'gemini-4-pro',
          12345,
          0,
          0,
          0,
          1,
          bOwnSlug
        ];
        origWriteFileSync.call(fs, bOwnStore.storePath, JSON.stringify(bOwnStore.store), 'utf8');
        await core.syncAll(ownerDir, {
          action: 'roster_upsert',
          scanLocal: false,
          pollAgyCli: false,
          targetEmail: 'injectcheck@example.com',
          regenerateCode: true
        });
        const bSameTok = core
          .getFastDashboardState(ownerDir, { omitAppsScript: true })
          .roster.find((r) => r.email === 'injectcheck@example.com').pairingToken;
        blockConfigClearPendingOwner = true;
        await assert.rejects(
          () =>
            core.handleDynamicAppAction(
              freshJoinDir,
              'pair_carpool_token',
              { pairingToken: bSameTok },
              { scanLocal: false, pollAgyCli: false }
            ),
          /ENOSPC/
        );
        assert.strictEqual(core.loadConfig(freshJoinDir).memberEmail, 'injectcheck@example.com');
        assert.strictEqual(
          core.loadConfig(freshJoinDir).pendingHistoryOwnerEmail,
          'injectcheck@example.com',
          'GPT-02: Failed flag-clear leaves pendingHistoryOwnerEmail equal to current member'
        );

        // Disk recovers (simulated restart) -> next sync sees pendingHistoryOwnerEmail === memberEmail, preserves B's records & uploads them!
        blockConfigClearPendingOwner = false;
        const bRecoveredSync = await core.syncAll(freshJoinDir, { action: 'sync', scanLocal: false, pollAgyCli: false });
        assert.strictEqual(bRecoveredSync.syncError, '');
        assert.strictEqual(core.loadConfig(freshJoinDir).pendingHistoryOwnerEmail, '');
        assert.strictEqual(
          Boolean(core.loadLocalStore(freshJoinDir).store.localEvents['h_gpt02_own_keep:1']),
          true,
          'GPT-02: Same member own unsynced history MUST NOT be deleted after flag-clear crash!'
        );
        const bCloudAfterGpt02 = (await postGas({ action: 'get', adminKey: ownerPreCfg.adminKey, key: 'fam_e2e_master' })).members['injectcheck@example.com'];
        assert.strictEqual(
          ((bCloudAfterGpt02 && bCloudAfterGpt02.events) || []).some((e) => e[0] === 'h_gpt02_own_keep:1' && Number(e[3]) === 12345),
          true,
          'GPT-02: Same member preserved records MUST be uploaded to cloud after recovery!'
        );
      } finally {
        fs.writeFileSync = origWriteFileSync;
      }

      // (b6) Scenario 03a regression: Process exits AFTER pairPatch saved to config.json (inviteToken set, deviceToken='', memberEmail still A) BEFORE cloud responds on A -> B code:
      //      Next background syncAll MUST treat identity as unconfirmed, complete 0-event handshake first, purge A's local events, and upload 0 of A's events to B!
      //      Right now freshJoinDir is 'injectcheck@example.com'. Let's seed unsynced events under 'injectcheck@example.com' and write interrupted pairPatch for 'freshjoin@example.com'!
      const midExitStoreA = core.loadLocalStore(freshJoinDir);
      const slugBeforeMidExit = core.loadConfig(freshJoinDir).deviceSlug;
      midExitStoreA.store.localEvents['h_midexit_a_unsynced:1'] = [
        'h_midexit_a_unsynced:1',
        nowSec - 1,
        'gemini-4-pro',
        77777,
        0,
        0,
        0,
        1,
        slugBeforeMidExit
      ];
      fs.writeFileSync(midExitStoreA.storePath, JSON.stringify(midExitStoreA.store), 'utf8');
      await core.syncAll(ownerDir, {
        action: 'roster_upsert',
        scanLocal: false,
        pollAgyCli: false,
        targetEmail: 'freshjoin@example.com',
        regenerateCode: true
      });
      const decodedMidB = core.decodeCarpoolPairingToken(
        core.getFastDashboardState(ownerDir, { omitAppsScript: true }).roster.find((r) => r.email === 'freshjoin@example.com').pairingToken
      );
      core.saveLocalConfig(freshJoinDir, {
        isFromFamilyBundle: true,
        onboardingRole: 'member',
        adminKey: '',
        syncMode: decodedMidB.syncMode,
        endpointUrl: decodedMidB.endpointUrl,
        sharedDir: decodedMidB.sharedDir,
        familyKey: '',
        deviceToken: '',
        inviteToken: decodedMidB.inviteToken,
        otaPublicKeyPem: decodedMidB.otaPublicKeyPem || '',
        enrollCode: '',
        previousMemberId: '',
        pendingHistoryOwnerEmail: 'injectcheck@example.com',
        pendingSeatSwitchPurge: false,
        pendingSeatSwitchSalt: 'cd'.repeat(16)
      });
      // Verify local fast dashboard also refuses to show A's localEvents while inviteToken is unconfirmed
      const preResumeFastSt = core.getFastDashboardState(freshJoinDir, { omitAppsScript: true });
      assert.strictEqual(
        (preResumeFastSt.buckets.geminiWeekly.members.find((m) => m.memberId === 'injectcheck@example.com') || { inputTokens: 0 }).inputTokens !== 77777 + 12345,
        true,
        'Unconfirmed invite state must NOT attribute unpurged localEvents in fast dashboard'
      );
      const midExitResumedB = await core.syncAll(freshJoinDir, { scanLocal: false, pollAgyCli: false });
      assert.strictEqual(midExitResumedB.syncError, '');
      const cfgAfterMidExitB = core.loadConfig(freshJoinDir);
      assert.strictEqual(cfgAfterMidExitB.memberEmail, 'freshjoin@example.com');
      assert(cfgAfterMidExitB.deviceToken && cfgAfterMidExitB.deviceToken.startsWith('dtok_'));
      assert.strictEqual(cfgAfterMidExitB.pendingHistoryOwnerEmail, '');
      assert.notStrictEqual(cfgAfterMidExitB.deviceSlug, slugBeforeMidExit, 'Interrupted A->B resume must assign distinct deviceSlug to B');
      assert.strictEqual(
        Object.keys(core.loadLocalStore(freshJoinDir).store.localEvents).length,
        0,
        'Scenario 03a: Interrupted A->B resume MUST purge A local history!'
      );
      const fjCloudAfter03a = (await postGas({ action: 'get', adminKey: ownerPreCfg.adminKey, key: 'fam_e2e_master' })).members['freshjoin@example.com'];
      assert.strictEqual(
        ((fjCloudAfter03a && fjCloudAfter03a.events) || []).some((e) => e[0] === 'h_midexit_a_unsynced:1'),
        false,
        'Scenario 03a: Interrupted A->B resume MUST NEVER upload A unsynced events to B!'
      );

      // (b7) Scenario 03b regression: Process exits AFTER pairPatch saved to config.json BEFORE cloud responds on SAME-MEMBER (B -> B) code:
      //      Next background syncAll completes 0-event handshake, sees confirmed member matches pendingHistoryOwnerEmail, preserves unsynced events & uploads them!
      const midExitSameStore = core.loadLocalStore(freshJoinDir);
      const slugFor03b = core.loadConfig(freshJoinDir).deviceSlug;
      midExitSameStore.store.localEvents['h_midexit_same_keep:1'] = [
        'h_midexit_same_keep:1',
        nowSec - 1,
        'gemini-4-pro',
        31415,
        0,
        0,
        0,
        1,
        slugFor03b
      ];
      fs.writeFileSync(midExitSameStore.storePath, JSON.stringify(midExitSameStore.store), 'utf8');
      await core.syncAll(ownerDir, {
        action: 'roster_upsert',
        scanLocal: false,
        pollAgyCli: false,
        targetEmail: 'freshjoin@example.com',
        regenerateCode: true
      });
      const decodedMidSame = core.decodeCarpoolPairingToken(
        core.getFastDashboardState(ownerDir, { omitAppsScript: true }).roster.find((r) => r.email === 'freshjoin@example.com').pairingToken
      );
      core.saveLocalConfig(freshJoinDir, {
        isFromFamilyBundle: true,
        onboardingRole: 'member',
        adminKey: '',
        syncMode: decodedMidSame.syncMode,
        endpointUrl: decodedMidSame.endpointUrl,
        sharedDir: decodedMidSame.sharedDir,
        familyKey: '',
        deviceToken: '',
        inviteToken: decodedMidSame.inviteToken,
        otaPublicKeyPem: decodedMidSame.otaPublicKeyPem || '',
        enrollCode: '',
        previousMemberId: '',
        pendingHistoryOwnerEmail: 'freshjoin@example.com',
        pendingSeatSwitchPurge: false,
        pendingSeatSwitchSalt: 'ef'.repeat(16)
      });
      const midExitResumedSame = await core.syncAll(freshJoinDir, { scanLocal: false, pollAgyCli: false });
      assert.strictEqual(midExitResumedSame.syncError, '');
      assert.strictEqual(core.loadConfig(freshJoinDir).pendingHistoryOwnerEmail, '');
      assert.strictEqual(core.loadConfig(freshJoinDir).deviceSlug, slugFor03b, 'Interrupted same-member resume must preserve deviceSlug');
      assert.strictEqual(
        Boolean(core.loadLocalStore(freshJoinDir).store.localEvents['h_midexit_same_keep:1']),
        true,
        'Scenario 03b: Interrupted same-member resume must preserve unsynced local events!'
      );
      const fjCloudAfter03b = (await postGas({ action: 'get', adminKey: ownerPreCfg.adminKey, key: 'fam_e2e_master' })).members['freshjoin@example.com'];
      assert.strictEqual(
        ((fjCloudAfter03b && fjCloudAfter03b.events) || []).some((e) => e[0] === 'h_midexit_same_keep:1' && Number(e[3]) === 31415),
        true,
        'Scenario 03b: Interrupted same-member resume must upload preserved events after confirming identity!'
      );

      // (c) purge_legacy_plain_backups confirmedFiles mandatory whitelist (Item 03)
      const ownerBakRoot = path.join(path.dirname(path.resolve(ownerDir)), 'family-usage-admin-backup');
      fs.mkdirSync(ownerBakRoot, { recursive: true });
      fs.writeFileSync(path.join(ownerBakRoot, 'confirmed-a.backup.json'), '{"legacy":1}', 'utf8');
      fs.writeFileSync(path.join(ownerBakRoot, 'unconfirmed-b.backup.json'), '{"legacy":2}', 'utf8');
      await core.handleDynamicAppAction(ownerDir, 'purge_legacy_plain_backups', { confirmPurge: true });
      assert.strictEqual(core.purgeLegacyPlainAdminBackups(ownerDir), 0, 'Direct call without confirmedFiles list must delete 0 files');
      assert.strictEqual(fs.existsSync(path.join(ownerBakRoot, 'confirmed-a.backup.json')), true, 'Missing confirmedFiles in RPC payload must delete 0 files');
      await core.handleDynamicAppAction(ownerDir, 'purge_legacy_plain_backups', {
        confirmPurge: true,
        confirmedFiles: ['confirmed-a.backup.json']
      });
      assert.strictEqual(fs.existsSync(path.join(ownerBakRoot, 'confirmed-a.backup.json')), false, 'Confirmed legacy backup must be erased');
      assert.strictEqual(fs.existsSync(path.join(ownerBakRoot, 'unconfirmed-b.backup.json')), true, 'Unconfirmed legacy backup must NOT be deleted');

      // (d) Setup scripts abort repair on failed signature, require mcp_config.json, & verify repairHooksJsonIfNeeded return object (Item 02)
      const shInstTxt = fs.readFileSync(path.join(REPO_ROOT, 'setup', 'agy-setup.sh'), 'utf8');
      assert(winInstTxt.includes('已中止修复') && shInstTxt.includes('已中止修复'), 'Both Windows and macOS/Linux repair flows must abort when signature check fails');
      assert(
        winInstTxt.includes('缺少 mcp_config.json') &&
          winInstTxt.includes('if(!r||r.error)') &&
          shInstTxt.includes('if(!r||r.error)'),
        'Setup scripts must fail loudly when mcp_config.json is missing or repairHooksJsonIfNeeded returns an error'
      );

      // (e) v5.2.3: Admin's 2nd computer paired via AGYCAR-... (isFromFamilyBundle=true, deviceToken, no adminKey)
      //     MUST receive isQuotaAuthority=true & poll/upload official agy CLI quota, while regular members still get adminEmail='' & isQuotaAuthority=false!
      const actualOwnerEmail = String(ownerPreCfg.memberEmail || 'owner@example.com').toLowerCase();
      await core.syncAll(ownerDir, {
        action: 'roster_upsert',
        scanLocal: false,
        pollAgyCli: false,
        targetEmail: actualOwnerEmail,
        regenerateCode: true
      });
      const adminSeatPairTok = core
        .getFastDashboardState(ownerDir, { omitAppsScript: true })
        .roster.find((r) => r.email === actualOwnerEmail).pairingToken;
      assert(adminSeatPairTok && adminSeatPairTok.startsWith('AGYCAR-'), 'Admin seat must generate valid v2 pairing token for admin 2nd PC');

      const adminSecondPcDir = path.join(tmpRoot, 'admin-second-pc');
      const pairAdmin2Res = await core.handleDynamicAppAction(
        adminSecondPcDir,
        'pair_carpool_token',
        { pairingToken: adminSeatPairTok },
        { scanLocal: false, pollAgyCli: false }
      );
      assert.strictEqual(pairAdmin2Res.isError, false, pairAdmin2Res.message);
      const admin2Cfg = core.loadConfig(adminSecondPcDir);
      assert.strictEqual(admin2Cfg.isFromFamilyBundle, true);
      assert.strictEqual(admin2Cfg.adminKey, '');
      assert(admin2Cfg.deviceToken && admin2Cfg.deviceToken.startsWith('dtok_'));
      const admin2Store = core.loadLocalStore(adminSecondPcDir).store;
      assert.strictEqual(admin2Store.remoteCache.isQuotaAuthority, true, 'Admin 2nd paired PC must receive isQuotaAuthority=true');
      const admin2AppStorage = path.join(adminSecondPcDir, 'mock-app-storage.json');
      fs.writeFileSync(admin2AppStorage, JSON.stringify({ 'agy.auth.currentUserEmail': actualOwnerEmail }), 'utf8');
      core.saveLocalConfig(adminSecondPcDir, {
        customAccountMeta: { appStoragePath: admin2AppStorage, vscdbPath: '', cliSettingsPath: '' }
      });

      // Regular member must STILL have adminEmail hidden and isQuotaAuthority=false!
      await core.syncAll(freshJoinDir, { scanLocal: false, pollAgyCli: false });
      const fjRemoteCache = core.loadLocalStore(freshJoinDir).store.remoteCache;
      assert.strictEqual(fjRemoteCache.isQuotaAuthority, false, 'Regular member must receive isQuotaAuthority=false');
      assert.strictEqual(fjRemoteCache.adminEmail, '', 'Regular member must still have adminEmail redacted');

      let admin2CliPollCalls = 0;
      const g5ResetFutureMs = Date.now() + 3 * 3600 * 1000;
      const gwResetFutureMs = Date.now() + 5 * 86400 * 1000;
      await core.syncAll(adminSecondPcDir, {
        scanLocal: false,
        pollAgyCli: true,
        forceAgyPoll: true,
        _testPollAgyFn: async () => {
          admin2CliPollCalls++;
          return {
            available: true,
            parsed: true,
            observedAtMs: Date.now(),
            gemini5h: { id: 'gemini-5h', label: 'gemini-5h', remainingPct: 77.5, usedPct: 22.5, resetMs: g5ResetFutureMs },
            geminiWeekly: { id: 'gemini-weekly', label: 'gemini-weekly', remainingPct: 61.2, usedPct: 38.8, resetMs: gwResetFutureMs },
            p35h: null,
            p3Weekly: null,
            buckets: [
              { id: 'gemini-5h', label: 'gemini-5h', remainingPct: 77.5, usedPct: 22.5, resetMs: g5ResetFutureMs },
              { id: 'gemini-weekly', label: 'gemini-weekly', remainingPct: 61.2, usedPct: 38.8, resetMs: gwResetFutureMs }
            ]
          };
        }
      });
      assert.strictEqual(admin2CliPollCalls, 1, 'Admin 2nd paired PC must actively poll agy CLI');
      await core.syncAll(ownerDir, { scanLocal: false, pollAgyCli: false });
      const ownerStateAfterAdmin2Cli = core.getFastDashboardState(ownerDir, { omitAppsScript: true });
      assert.strictEqual(
        ownerStateAfterAdmin2Cli.buckets.gemini5h.poolAudit.officialRemainingPct,
        77.5,
        'Official 5h remaining % uploaded by admin 2nd paired PC must sync to entire family group!'
      );
      assert.strictEqual(ownerStateAfterAdmin2Cli.buckets.gemini5h.poolAudit.isOfflineEstimated, false);

      // (f) v5.2.3: allowMemberCliQuotaFallback (default false -> strict block; true -> verified member fallback ONLY when admin CLI >15m stale)
      let memberCliCallsWhenDisabled = 0;
      await core.syncAll(freshJoinDir, {
        scanLocal: false,
        pollAgyCli: true,
        forceAgyPoll: true,
        _testPollAgyFn: async () => {
          memberCliCallsWhenDisabled++;
          return { available: true, parsed: true, observedAtMs: Date.now(), buckets: [] };
        }
      });
      assert.strictEqual(memberCliCallsWhenDisabled, 0, 'Regular member must NOT poll agy CLI when allowMemberCliQuotaFallback is false');

      // Enable allowMemberCliQuotaFallback from admin deploy settings
      const enableFallbackRes = await core.handleDynamicAppAction(ownerDir, 'save_deploy_settings', {
        allowMemberCliQuotaFallback: true
      });
      assert.strictEqual(enableFallbackRes.isError, false, enableFallbackRes.message);
      assert.strictEqual(enableFallbackRes.state.policy.allowMemberCliQuotaFallback, true);

      // Sync member so it receives allowMemberCliQuotaFallback=true AND fresh (<15m) admin officialQuota
      await core.syncAll(freshJoinDir, { scanLocal: false, pollAgyCli: false });
      let memberCliCallsWhileAdminFresh = 0;
      await core.syncAll(freshJoinDir, {
        scanLocal: false,
        pollAgyCli: true,
        forceAgyPoll: true,
        _testPollAgyFn: async () => {
          memberCliCallsWhileAdminFresh++;
          return { available: true, parsed: true, observedAtMs: Date.now(), buckets: [] };
        }
      });
      assert.strictEqual(memberCliCallsWhileAdminFresh, 0, 'Member fallback must NOT poll while admin CLI snapshot is <15m fresh');

      // Simulate admin's officialQuota aging past 20 minutes on both cloud (via admin sync) and member
      const staleIso = new Date(Date.now() - 20 * 60 * 1000).toISOString();
      const staleAnchors = Object.assign({}, core.loadConfig(ownerDir).anchors, {
        officialQuota: {
          capturedAt: staleIso,
          capturedBy: 'admin',
          authorityTier: 'admin',
          buckets: [
            { id: 'gemini-5h', label: 'gemini-5h', remainingPct: 77.5, usedPct: 22.5, resetMs: g5ResetFutureMs }
          ]
        }
      });
      await core.syncAll(ownerDir, { scanLocal: false, pollAgyCli: false, anchors: staleAnchors });
      // Bind verified account metadata on freshJoinDir so accountStatus === 'verified'
      const fjAppStorage = path.join(freshJoinDir, 'mock-app-storage.json');
      // First verify mismatch (non-family personal account) is STRICTLY blocked even when admin snapshot is stale!
      fs.writeFileSync(fjAppStorage, JSON.stringify({ 'agy.auth.currentUserEmail': 'personal-other@gmail.com' }), 'utf8');
      core.saveLocalConfig(freshJoinDir, {
        customAccountMeta: { appStoragePath: fjAppStorage, vscdbPath: '', cliSettingsPath: '' }
      });
      let mismatchFallbackCalls = 0;
      await core.syncAll(freshJoinDir, {
        scanLocal: false,
        pollAgyCli: true,
        forceAgyPoll: true,
        _testPollAgyFn: async () => {
          mismatchFallbackCalls++;
          return { available: true, parsed: true, observedAtMs: Date.now(), buckets: [] };
        }
      });
      assert.strictEqual(mismatchFallbackCalls, 0, 'Non-family switched account MUST NEVER poll fallback CLI!');

      // Now sign in with verified family group email ('freshjoin@example.com')
      fs.writeFileSync(fjAppStorage, JSON.stringify({ 'agy.auth.currentUserEmail': 'freshjoin@example.com' }), 'utf8');
      await core.syncAll(freshJoinDir, { scanLocal: false, pollAgyCli: false });

      let memberFallbackPollCalls = 0;
      await core.syncAll(freshJoinDir, {
        scanLocal: false,
        pollAgyCli: true,
        forceAgyPoll: true,
        _testPollAgyFn: async () => {
          memberFallbackPollCalls++;
          return {
            available: true,
            parsed: true,
            observedAtMs: Date.now(),
            gemini5h: { id: 'gemini-5h', label: 'gemini-5h', remainingPct: 64.2, usedPct: 35.8, resetMs: g5ResetFutureMs },
            geminiWeekly: { id: 'gemini-weekly', label: 'gemini-weekly', remainingPct: 55.0, usedPct: 45.0, resetMs: gwResetFutureMs },
            p35h: null,
            p3Weekly: null,
            buckets: [
              { id: 'gemini-5h', label: 'gemini-5h', remainingPct: 64.2, usedPct: 35.8, resetMs: g5ResetFutureMs },
              { id: 'gemini-weekly', label: 'gemini-weekly', remainingPct: 55.0, usedPct: 45.0, resetMs: gwResetFutureMs }
            ]
          };
        }
      });
      assert.strictEqual(memberFallbackPollCalls, 1, 'Verified member fallback MUST poll agy CLI once admin snapshot is >15m stale');
      await core.syncAll(ownerDir, { scanLocal: false, pollAgyCli: false });
      const ownerStateAfterFallback = core.getFastDashboardState(ownerDir, { omitAppsScript: true });
      assert.strictEqual(
        ownerStateAfterFallback.buckets.gemini5h.poolAudit.officialRemainingPct,
        64.2,
        'Verified member fallback CLI reading must update family group official remaining % when admin has no fresh CLI!'
      );

      // (g) v5.2.3: Full UI render smoke test across all 5 drawers & modals (prevents any ReferenceError like undeclared local vars in drawer templates)
      const esbuild = require('esbuild');
      const uiShimPath = path.join(tmpRoot, 'mcp-ext-apps-shim.js');
      fs.writeFileSync(
        uiShimPath,
        [
          'export class App {',
          '  constructor() { globalThis.__LAST_APP__ = this; }',
          '  async connect() {}',
          '  getHostContext() { return { theme: "dark" }; }',
          '  async callServerTool() { return { structuredContent: { state: globalThis.__UI_TEST_STATE__ } }; }',
          '}',
          'export function applyDocumentTheme() {}',
          'export function applyHostStyleVariables() {}'
        ].join('\n'),
        'utf8'
      );
      const uiBundle = await esbuild.build({
        entryPoints: [path.join(REPO_ROOT, 'src', 'app.js')],
        bundle: true,
        format: 'iife',
        platform: 'browser',
        target: ['es2020'],
        alias: { '@modelcontextprotocol/ext-apps': uiShimPath },
        write: false
      });
      const rootEl = { innerHTML: '' };
      const clickListeners = [];
      const uiSandbox = {
        console,
        setTimeout: () => 1,
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        Promise,
        Date,
        Math,
        JSON,
        Number,
        String,
        Boolean,
        Array,
        Object,
        RegExp,
        Error,
        encodeURIComponent,
        navigator: { clipboard: { writeText: async () => {} } },
        window: {},
        document: {
          documentElement: { style: { setProperty: () => {} }, setAttribute: () => {} },
          getElementById: (id) => (id === 'app' ? rootEl : null),
          querySelector: () => null,
          addEventListener: (ev, fn) => {
            if (ev === 'click') clickListeners.push(fn);
          }
        },
        __UI_TEST_STATE__: ownerStateAfterFallback
      };
      uiSandbox.window = uiSandbox;
      uiSandbox.globalThis = uiSandbox;
      vm.createContext(uiSandbox);
      vm.runInContext(uiBundle.outputFiles[0].text, uiSandbox);
      assert(uiSandbox.__LAST_APP__ && typeof uiSandbox.__LAST_APP__.ontoolresult === 'function', 'UI App instance must register ontoolresult');
      uiSandbox.__LAST_APP__.ontoolresult({ structuredContent: { state: ownerStateAfterFallback } });
      assert(rootEl.innerHTML.includes('AGY 家庭用量面板'), 'Main dashboard must render without error');

      const fireUiAction = async (actionAttr, extraAttrs = {}) => {
        const fakeBtn = {
          getAttribute: (k) => (k === 'data-action' ? actionAttr : extraAttrs[k] || null),
          closest: (sel) => (sel === '[data-action]' ? fakeBtn : null)
        };
        for (const fn of clickListeners) {
          await fn({ target: fakeBtn, preventDefault: () => {}, stopPropagation: () => {} });
        }
      };

      for (const [drawerName, expectedMarker] of [
        ['roster', '留空=创建🔒零明文隐私席位'],
        ['trends', '全组汇总'],
        ['audit', '用量对账与完整性核查中心'],
        ['guard', 'Telegram 机器人简报'],
        ['deploy', '零明文隐私模式']
      ]) {
        await fireUiAction('nav-drawer', { 'data-drawer': drawerName });
        assert(
          rootEl.innerHTML.includes(expectedMarker),
          `Drawer "${drawerName}" failed to render expected marker "${expectedMarker}"`
        );
      }
      await fireUiAction('open-export-recovery-modal');
      assert(rootEl.innerHTML.includes('AGYADM2'), 'Export admin recovery modal must render');
      await fireUiAction('close-export-recovery-modal');
      await fireUiAction('leave-family-group-admin');
      assert(rootEl.innerHTML.includes('断开/重置管理员设备'), 'Admin leave modal must render');
      await fireUiAction('close-admin-leave-modal');

      // (h) v5.2.3: >48h 15-minute bucket compaction (b15_) at non-aligned cycle activation boundary MUST NOT drop first-15m events or trigger false zero-report!
      const b15BoundaryDir = path.join(tmpRoot, 'b15-cycle-boundary');
      const cycleStartSec = Math.floor((Math.floor(Date.now() / 1000) - 54 * 3600) / 900) * 900 + 167; // e.g. :02:47 inside a 15m slot (:00:00..:15:00)
      const cycleResetMs = (cycleStartSec + 7 * 86400) * 1000;
      const b15Cfg = core.saveLocalConfig(b15BoundaryDir, {
        adminKey: 'adm_b15_test_123456',
        memberEmail: 'owner@example.com',
        anchors: {
          source: 'agy_cli',
          p3WeeklyResetMs: cycleResetMs,
          officialQuota: {
            capturedAt: new Date().toISOString(),
            capturedBy: 'owner',
            authorityTier: 'admin',
            buckets: [{ id: '3p-weekly', label: '3p-weekly', remainingPct: 80.0, usedPct: 20.0, resetMs: cycleResetMs }]
          }
        },
        policy: Object.assign(core.defaultPolicy(), {
          p3WeeklyPool100Usd: 50,
          calibratedBuckets: { '3p-weekly': true },
          lockedBaselines: { '3p-weekly': true }
        })
      });
      const b15Store = {
        version: 4,
        usingHmacIds: true,
        localEvents: {},
        syncedEventSigs: {},
        // Pre-seed a stale false-positive ghostIncidentHistory inside the active cycle to verify auto-healing
        ghostIncidentHistory: [
          {
            fromIso: new Date((cycleStartSec + 240) * 1000).toISOString(),
            toIso: new Date((cycleStartSec + 840) * 1000).toISOString(),
            officialDropPct: 8.7,
            pluginUsdText: '$0.00',
            onlineIdleMembers: ['owner@example.com'],
            bucketId: '3p-weekly',
            label: 'Claude 每周共享池'
          }
        ],
        quotaHistory: [
          { tsMs: (cycleStartSec + 240) * 1000, buckets: { '3p-weekly': { usedPct: 10.0, remainingPct: 90.0, resetMs: cycleResetMs } } },
          { tsMs: (cycleStartSec + 840) * 1000, buckets: { '3p-weekly': { usedPct: 20.0, remainingPct: 80.0, resetMs: cycleResetMs } } }
        ],
        remoteCache: {
          isAdmin: true,
          roster: { 'owner@example.com': { email: 'owner@example.com', displayName: 'Owner', role: 'admin', active: true } },
          members: {
            'owner@example.com': {
              memberId: 'owner@example.com',
              memberEmail: 'owner@example.com',
              emailConfirmed: true,
              devices: { d1: { deviceSlug: 'd1', hostname: 'PC', lastSeenAt: new Date().toISOString(), revoked: false } },
              // Event at cycleStartSec + 300 (:07:47, >48h old) -> compacts into b15_<slotSec> where slotSec < cycleStartSec!
              events: [['h_b15_1:1', cycleStartSec + 300, 'claude-opus-5-5-high', 500000, 0, 400000, 0, 5, 'd1']]
            }
          }
        }
      };
      const b15State = core.buildFullDashboardState(b15Cfg, b15Store, { omitAppsScript: true });
      assert.strictEqual(b15State.buckets.p3Weekly.totals.invocations, 5, '>48h compacted b15_ events inside first 15m of cycle MUST NOT be dropped');
      assert.strictEqual(b15State.buckets.p3Weekly.poolAudit.hasGhostAlert, false, '>48h compacted b15_ bucket MUST match 10-minute quotaHistory interval without false ghost alert');
      assert.strictEqual(b15State.antiCheat.suspectRanking.length, 0, 'Active-cycle resolved ghostIncidentHistory false positive MUST auto-clear from suspectRanking');

      // (i) v5.3.0: Orca / T3 Code / ACP dual-track SQLite (.db) discovery, protobuf metadata parsing & fork/cross-source step fingerprint deduplication
      const { DatabaseSync } = require('node:sqlite');
      const encodePbVarint = (num) => {
        let v = BigInt(Math.max(0, Math.floor(Number(num) || 0)));
        const out = [];
        do {
          let b = Number(v & 127n);
          v >>= 7n;
          if (v > 0n) b |= 128;
          out.push(b);
        } while (v > 0n);
        return Buffer.from(out);
      };
      const encodePbFieldVarint = (fieldNo, val) => Buffer.concat([encodePbVarint((fieldNo << 3) | 0), encodePbVarint(val)]);
      const encodePbFieldBytes = (fieldNo, buf) => Buffer.concat([encodePbVarint((fieldNo << 3) | 2), encodePbVarint(buf.length), buf]);
      const buildStepMetadataBlob = ({ tsSec, modelEnum, inTok = 0, outTok = 0, cacheReadTok = 0, thinkingTok = 0 }) => {
        const tsMsg = encodePbFieldVarint(1, tsSec);
        const usageParts = [encodePbFieldVarint(1, modelEnum)];
        if (inTok > 0) usageParts.push(encodePbFieldVarint(2, inTok));
        if (outTok > 0) usageParts.push(encodePbFieldVarint(3, outTok));
        if (cacheReadTok > 0) usageParts.push(encodePbFieldVarint(5, cacheReadTok));
        if (thinkingTok > 0) usageParts.push(encodePbFieldVarint(10, thinkingTok));
        return Buffer.concat([encodePbFieldBytes(8, tsMsg), encodePbFieldBytes(9, Buffer.concat(usageParts))]);
      };
      const createStepsSqliteDb = (dbFilePath, rows) => {
        fs.mkdirSync(path.dirname(dbFilePath), { recursive: true });
        const db = new DatabaseSync(dbFilePath);
        try {
          db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)');
          const stmt = db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)');
          for (const r of rows) {
            stmt.run(r.idx, r.stepType, r.status, buildStepMetadataBlob(r));
          }
        } finally {
          db.close();
        }
      };

      const prevOrcaEnv = process.env.ORCA_USER_DATA_PATH;
      const prevT3Env = process.env.T3CODE_HOME;
      const prevGemEnv = process.env.GEMINI_HOME;
      try {
        const mockOrcaRoot = path.join(tmpRoot, 'orca-data');
        const mockT3Root = path.join(tmpRoot, 't3code-home');
        const mockGemHome = path.join(tmpRoot, 'custom-gemini-home');
        const orcaSlotHex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
        const t3SlotHex = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        const orcaSlotAppDir = path.join(mockOrcaRoot, 'agy-sessions', orcaSlotHex);
        const t3SlotAppDir = path.join(mockT3Root, 'userdata', 'providers', 'antigravity', t3SlotHex, 'antigravity-acp');
        const acpAppDir = path.join(mockGemHome, 'antigravity-acp');
        fs.mkdirSync(path.join(orcaSlotAppDir, 'conversations'), { recursive: true });
        fs.mkdirSync(path.join(t3SlotAppDir, 'conversations'), { recursive: true });
        fs.mkdirSync(path.join(acpAppDir, 'conversations'), { recursive: true });

        process.env.ORCA_USER_DATA_PATH = mockOrcaRoot;
        process.env.T3CODE_HOME = mockT3Root;
        process.env.GEMINI_HOME = mockGemHome;

        const discoveredRoots = core.discoverUsageSourceRoots({});
        assert(discoveredRoots.some((r) => r.surface === 'orca' && r.appDir === path.resolve(orcaSlotAppDir)), 'discoverUsageSourceRoots must discover Orca 32-hex slot');
        assert(discoveredRoots.some((r) => r.surface === 't3code' && r.appDir === path.resolve(t3SlotAppDir)), 'discoverUsageSourceRoots must discover T3 Code 64-hex ACP slot');
        assert(discoveredRoots.some((r) => r.surface === 'acp' && r.appDir === path.resolve(acpAppDir)), 'discoverUsageSourceRoots must discover standalone GEMINI_HOME ACP root');

        const stepTs1 = nowSec - 600;
        const stepTs2 = nowSec - 540;
        const stepTs3 = nowSec - 480;
        const orcaDbPath = path.join(orcaSlotAppDir, 'conversations', 'conv_orca_1.db');
        createStepsSqliteDb(orcaDbPath, [
          { idx: 3, stepType: 15, status: 3, tsSec: stepTs1, modelEnum: 1400, inTok: 12000, outTok: 3000, cacheReadTok: 8000 },
          // Context compaction step (step_type=23) with archived status=5 and thinking-only output tokens
          { idx: 6, stepType: 23, status: 5, tsSec: stepTs2, modelEnum: 1525, inTok: 5000, outTok: 0, cacheReadTok: 2000, thinkingTok: 1500 }
        ]);
        // Co-existing JSONL for conv_orca_1 step 3 with more specific model name — must merge 1:1 without double counting!
        const orcaJsonlDir = path.join(orcaSlotAppDir, 'brain', 'conv_orca_1', '.system_generated', 'logs');
        fs.mkdirSync(orcaJsonlDir, { recursive: true });
        fs.writeFileSync(
          path.join(orcaJsonlDir, 'transcript_full.jsonl'),
          JSON.stringify({
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(stepTs1 * 1000).toISOString(),
            model: 'claude-opus-5-5-thinking',
            input_tokens: 12000,
            cache_read_tokens: 8000,
            output_tokens: 3000
          }) + '\n',
          'utf8'
        );
        // T3 Code SQLite-only conversation: 1 unique Helium step + 1 forked clone of Orca step 3 (same tsSec, pool & tokens)
        const t3DbPath = path.join(t3SlotAppDir, 'conversations', 'conv_t3_fork.db');
        createStepsSqliteDb(t3DbPath, [
          { idx: 2, stepType: 15, status: 3, tsSec: stepTs3, modelEnum: 1556, inTok: 4000, outTok: 1000, cacheReadTok: 500 },
          { idx: 9, stepType: 15, status: 3, tsSec: stepTs1, modelEnum: 1400, inTok: 12000, outTok: 3000, cacheReadTok: 8000 }
        ]);

        const parsedOrcaDb = core.parseConversationSqliteDb(orcaDbPath, 'conv_orca_1', { useHmacId: false });
        assert.strictEqual(parsedOrcaDb.events.length, 2, 'parseConversationSqliteDb must capture both step_type=15 and compacted step_type=23/status=5');
        assert.strictEqual(parsedOrcaDb.events[0][2], 'claude-opus-5-5');
        assert.strictEqual(parsedOrcaDb.events[1][2], 'gemini-4-hydrogen');
        assert.strictEqual(parsedOrcaDb.events[1][5], 1500, 'Compacted step with 0 raw output must capture thinking tokens');

        const dualTrackDir = path.join(tmpRoot, 'dual-track-member');
        core.saveLocalConfig(dualTrackDir, {
          memberEmail: 'dual@example.com',
          customBrainRoots: [path.join(orcaSlotAppDir, 'brain'), path.join(t3SlotAppDir, 'brain')]
        });
        const dtSync = await core.syncAll(dualTrackDir, { scanLocal: true, pollAgyCli: false });
        const dtEvents = Object.values(dtSync.store.localEvents);
        assert.strictEqual(
          dtEvents.length,
          3,
          'Dual-track JSONL+SQLite coexistence and forked conversation step fingerprint deduplication MUST produce exact 3 unique steps'
        );
        const opusEv = dtEvents.find((e) => Number(e[3]) === 12000);
        assert.strictEqual(opusEv[2], 'claude-opus-5-5-thinking', 'Co-existing JSONL+SQLite must preserve the more specific JSONL model name');
      } finally {
        if (prevOrcaEnv === undefined) delete process.env.ORCA_USER_DATA_PATH;
        else process.env.ORCA_USER_DATA_PATH = prevOrcaEnv;
        if (prevT3Env === undefined) delete process.env.T3CODE_HOME;
        else process.env.T3CODE_HOME = prevT3Env;
        if (prevGemEnv === undefined) delete process.env.GEMINI_HOME;
        else process.env.GEMINI_HOME = prevGemEnv;
      }

      // (j) v5.3.0: Per-surface multi-account isolation (Desktop backup account MUST NOT exempt CLI/Orca or bypass auto_lock) + Antigravity 2.x IDE state.vscdb + verified_only hosted mode
      const surfRoot = path.join(tmpRoot, 'per-surface-isolation');
      fs.mkdirSync(surfRoot, { recursive: true });
      const fakeDeskApp = path.join(surfRoot, '.gemini', 'antigravity');
      const fakeIdeApp = path.join(surfRoot, '.gemini', 'antigravity-ide');
      const fakeCliApp = path.join(surfRoot, '.gemini', 'antigravity-cli');
      const fakeOrcaUnvApp = path.join(surfRoot, 'orca', 'agy-sessions', '11111111111111111111111111111111');
      const fakeOrcaVerApp = path.join(surfRoot, 'orca', 'agy-sessions', '22222222222222222222222222222222');

      const writeJsonlStep = (appDir, convId, stepIdx, tsSec, inTok, outTok) => {
        const p = path.join(appDir, 'brain', convId, '.system_generated', 'logs', 'transcript_full.jsonl');
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(
          p,
          JSON.stringify({
            step_index: stepIdx,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(tsSec * 1000).toISOString(),
            model: 'gemini-4-pro',
            input_tokens: inTok,
            output_tokens: outTok
          }) + '\n',
          'utf8'
        );
        return p;
      };

      // Desktop switched to non-family personal backup account!
      const deskStoragePath = path.join(surfRoot, 'desktop-app_storage.json');
      fs.writeFileSync(deskStoragePath, JSON.stringify({ 'agy.auth.currentUserEmail': 'personal-backup@gmail.com' }), 'utf8');
      // CLI settings.json has NO email field (realistic default on Windows/macOS CLI)
      fs.mkdirSync(fakeCliApp, { recursive: true });
      fs.writeFileSync(path.join(fakeCliApp, 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8');
      // Antigravity 2.x IDE state.vscdb with 'google.google-antigravity' nested 'antigravity-storage' JSON string
      const ideVscdbPath = path.join(surfRoot, 'ide-state.vscdb');
      const vscdb = new DatabaseSync(ideVscdbPath);
      try {
        vscdb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
        vscdb
          .prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)')
          .run(
            'google.google-antigravity',
            JSON.stringify({
              'antigravity-storage': JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'surfmember@example.com' })
            })
          );
      } finally {
        vscdb.close();
      }
      // Verified Orca slot has a local OAuth token file with id_token JWT email payload
      fs.mkdirSync(fakeOrcaVerApp, { recursive: true });
      const fakeJwtPayload = Buffer.from(JSON.stringify({ email: 'surfmember@example.com' }), 'utf8').toString('base64url');
      fs.writeFileSync(
        path.join(fakeOrcaVerApp, 'antigravity-oauth-token'),
        JSON.stringify({ id_token: `eyJhbGciOiJSUzI1NiJ9.${fakeJwtPayload}.sig` }),
        'utf8'
      );

      const deskTp = writeJsonlStep(fakeDeskApp, 'c_desk', 1, nowSec - 60, 10000, 2000);
      const ideTp = writeJsonlStep(fakeIdeApp, 'c_ide', 1, nowSec - 55, 20000, 4000);
      const cliTp = writeJsonlStep(fakeCliApp, 'c_cli', 1, nowSec - 50, 30000, 6000);
      const orcaUnvTp = writeJsonlStep(fakeOrcaUnvApp, 'c_orca_unv', 1, nowSec - 45, 40000, 8000);
      const orcaVerTp = writeJsonlStep(fakeOrcaVerApp, 'c_orca_ver', 1, nowSec - 40, 50000, 10000);

      const surfDataDir = path.join(tmpRoot, 'surf-member-data');
      core.saveLocalConfig(surfDataDir, {
        memberEmail: 'surfmember@example.com',
        deviceToken: 'dtok_local_surface_test',
        customAccountMeta: {
          appStoragePath: deskStoragePath,
          vscdbPath: ideVscdbPath,
          cliSettingsPath: path.join(fakeCliApp, 'settings.json')
        },
        customBrainRoots: [
          path.join(fakeDeskApp, 'brain'),
          path.join(fakeIdeApp, 'brain'),
          path.join(fakeCliApp, 'brain'),
          path.join(fakeOrcaUnvApp, 'brain'),
          path.join(fakeOrcaVerApp, 'brain')
        ],
        policy: Object.assign(core.defaultPolicy(), {
          guardMode: 'auto_lock',
          gemini5hPool100Usd: 1, // $1 pool so counted usage immediately exceeds 10% cap
          maxGemini5hPoolPct: 10,
          hostedClientMode: 'trust_count'
        })
      });

      const surfCfg = core.loadConfig(surfDataDir);
      assert.strictEqual(core.detectLocalActiveAccount(surfCfg, null, { transcriptPath: deskTp }).status, 'mismatch');
      assert.strictEqual(core.detectLocalActiveAccount(surfCfg, null, { transcriptPath: ideTp }).status, 'verified', 'Antigravity 2.x google.google-antigravity key in state.vscdb must verify IDE surface');
      assert.strictEqual(core.detectLocalActiveAccount(surfCfg, null, { transcriptPath: cliTp }).isNonFamilyExempt, false, 'Desktop backup account MUST NOT leak exemption to CLI surface');
      assert.strictEqual(core.detectLocalActiveAccount(surfCfg, null, { transcriptPath: orcaVerTp }).status, 'verified', 'Slot token JWT payload email must verify Orca slot');

      const surfSync1 = await core.syncAll(surfDataDir, { scanLocal: true, pollAgyCli: false });
      assert.strictEqual(Object.keys(surfSync1.store.excludedNonFamilySteps).length, 1, 'Only Desktop backup-account step may be exempted');
      assert.strictEqual(Object.keys(surfSync1.store.localEvents).length, 4, 'IDE, CLI, and both Orca slots MUST be counted under trust_count despite Desktop backup account');

      // Verify Hook per-surface quota guard: Desktop backup account bypasses auto_lock, whereas CLI & Orca remain strictly blocked!
      const deskFastState = core.getFastDashboardState(surfDataDir, { transcriptPath: deskTp, omitAppsScript: true });
      const cliFastState = core.getFastDashboardState(surfDataDir, { transcriptPath: cliTp, omitAppsScript: true });
      const orcaFastState = core.getFastDashboardState(surfDataDir, { transcriptPath: orcaUnvTp, omitAppsScript: true });
      assert.strictEqual(deskFastState.guardStatus.blocked, false, 'Desktop non-family backup account must bypass family auto_lock');
      assert.strictEqual(deskFastState.guardStatus.reasonCode, 'non_family_account_bypass');
      assert.strictEqual(cliFastState.guardStatus.blocked, true, 'CLI surface MUST enforce auto_lock even while Desktop is on backup account!');
      assert.strictEqual(orcaFastState.guardStatus.blocked, true, 'Orca surface MUST enforce auto_lock even while Desktop is on backup account!');

      // Switch policy to hostedClientMode: 'verified_only' -> new unverified Orca step is skipped, new verified Orca step is counted!
      core.saveLocalConfig(surfDataDir, {
        policy: Object.assign(core.loadConfig(surfDataDir).policy, { hostedClientMode: 'verified_only' })
      });
      writeJsonlStep(fakeOrcaUnvApp, 'c_orca_unv_2', 1, nowSec - 20, 15000, 3000);
      writeJsonlStep(fakeOrcaVerApp, 'c_orca_ver_2', 1, nowSec - 15, 25000, 5000);
      const surfSync2 = await core.syncAll(surfDataDir, { scanLocal: true, pollAgyCli: false });
      assert.strictEqual(Object.keys(surfSync2.store.excludedNonFamilySteps).length, 2, 'Unverified Orca slot step must be skipped when hostedClientMode=verified_only');
      assert.strictEqual(Object.keys(surfSync2.store.localEvents).length, 5, 'Token-verified Orca slot step must still count when hostedClientMode=verified_only');

      // (k) & (l) v5.3.0: Zero-plaintext privacy hash-seat mode + /macros/u/N/s/ URL canonicalization + pre-bound admin takeover on PC reset
      assert.strictEqual(
        core.validateSafeCloudEndpointUrl('https://script.google.com/macros/u/5/s/AKfycbzExampleTestDeploymentId12345/exec'),
        'https://script.google.com/macros/s/AKfycbzExampleTestDeploymentId12345/exec',
        'validateSafeCloudEndpointUrl must strip /macros/u/<N>/s/ multi-account prefix'
      );
      const privOwnerDir = path.join(tmpRoot, 'priv-owner-dir');
      const privOwnerCfg = core.initOwnerCarpoolRole(privOwnerDir);
      const privGasCode = core.buildFullDashboardState(privOwnerCfg, core.loadLocalStore(privOwnerDir).store, {}).appsScriptCode;
      const privMock = createGasMockSandbox(privGasCode, 'priv-admin@example.com');
      const privSrv = http.createServer((req, res) => {
        if (req.method === 'GET') {
          const parsedUrl = new URL(req.url, 'http://127.0.0.1');
          const parameter = Object.fromEntries(parsedUrl.searchParams.entries());
          const out = privMock.sandbox.doGet({ parameter });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end((out && out._txt) || '{}');
          return;
        }
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const out = privMock.sandbox.doPost({ postData: { contents: body } });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(out._txt);
        });
      });
      await new Promise((r) => privSrv.listen(0, '127.0.0.1', r));
      const privEp = 'http://127.0.0.1:' + privSrv.address().port + '/exec';
      try {
        const realMachineHost = os.hostname();
        await core.handleDynamicAppAction(privOwnerDir, 'toggle_hide_hostname', { hideHostname: true });
        const privBind = await core.handleDynamicAppAction(privOwnerDir, 'save_deploy_settings', {
          endpointUrl: privEp,
          ownerEmail: 'priv-admin@example.com',
          familyKey: 'fam_priv_master_530',
          privacyHashMode: true
        });
        assert.strictEqual(privBind.isError, false, privBind.message);

        // Create an email-free privacy seat (no member Google email needed!)
        await core.syncAll(privOwnerDir, {
          action: 'roster_upsert',
          scanLocal: false,
          pollAgyCli: false,
          targetEmail: '',
          createPrivacySeat: true,
          targetDisplayName: '2号匿名席位'
        });
        const privOwnerSt = core.getFastDashboardState(privOwnerDir, { omitAppsScript: true });
        const privSeat = privOwnerSt.roster.find((r) => r.isPrivacySeat);
        assert(privSeat && /^seat_[a-f0-9]{10}@privacy\.local$/.test(privSeat.email), 'Email-optional roster_upsert must create seat_<10hex>@privacy.local');

        // Stranger member pairs, binds local account SHA-256 fingerprint, and syncs usage
        const strangerDir = path.join(tmpRoot, 'stranger-privacy-member');
        const strangerAppStorage = path.join(tmpRoot, 'stranger-app-storage.json');
        const strangerSecretEmail = 'stranger-real-private@gmail.com';
        fs.writeFileSync(strangerAppStorage, JSON.stringify({ 'agy.auth.currentUserEmail': strangerSecretEmail }), 'utf8');
        const strangerBrainRoot = path.join(tmpRoot, 'stranger-home', '.gemini', 'antigravity');
        writeJsonlStep(strangerBrainRoot, 'conv_stranger_1', 1, nowSec - 30, 80000, 15000);

        const pairStranger = await core.pairWithCarpoolToken(strangerDir, privSeat.pairingToken, {
          scanLocal: false,
          pollAgyCli: false
        });
        assert.strictEqual(pairStranger.ok, true, pairStranger.syncError);
        core.saveLocalConfig(strangerDir, {
          customAccountMeta: { appStoragePath: strangerAppStorage, vscdbPath: '', cliSettingsPath: '' },
          customBrainRoots: [path.join(strangerBrainRoot, 'brain')]
        });
        // Write step AFTER pairing cutoff so it counts in the shared group
        writeJsonlStep(strangerBrainRoot, 'conv_stranger_postjoin', 1, Math.floor(Date.now() / 1000) + 1, 90000, 18000);
        const hashBindAct = await core.handleDynamicAppAction(strangerDir, 'bind_local_privacy_email', {
          email: strangerSecretEmail
        });
        assert.strictEqual(hashBindAct.isError, false, hashBindAct.message);

        // Verify ZERO plaintext member email in local config.json AND ZERO plaintext member email or hostname in Google Drive DB!
        const strangerCfgRaw = fs.readFileSync(path.join(strangerDir, 'config.json'), 'utf8');
        assert.strictEqual(strangerCfgRaw.includes(strangerSecretEmail), false, 'Privacy seat local config.json MUST NOT store plaintext email!');
        assert(strangerCfgRaw.includes(core.hashEmailSha256(strangerSecretEmail)), 'Privacy seat local config.json must store SHA-256 fingerprint');

        const allDriveJsonStr = JSON.stringify(privMock.memFiles);
        assert.strictEqual(allDriveJsonStr.includes(strangerSecretEmail), false, 'Cloud Google Drive DB MUST contain ZERO bytes of privacy member plaintext email!');
        if (realMachineHost && realMachineHost.length >= 4 && !/^PC-/i.test(realMachineHost)) {
          assert.strictEqual(allDriveJsonStr.includes(realMachineHost), false, 'Cloud Google Drive DB MUST contain ZERO bytes of real machine hostname under privacyHashMode!');
        }

        // Verify cloud locked boundEmailHash (admin UI only sees 12-char prefix; full 64-char SHA-256 is locked in Drive DB) and local hash-only account switch exemption works
        assert(allDriveJsonStr.includes(core.hashEmailSha256(strangerSecretEmail)), 'Cloud Drive DB must store 64-char SHA-256 boundEmailHash');
        await core.syncAll(privOwnerDir, { action: 'get', scanLocal: false, pollAgyCli: false });
        const refreshedPrivSeat = core.getFastDashboardState(privOwnerDir, { omitAppsScript: true }).roster.find((r) => r.email === privSeat.email);
        assert.strictEqual(refreshedPrivSeat.boundEmailHashPrefix, core.hashEmailSha256(strangerSecretEmail).slice(0, 12), 'Cloud privacy seat must lock SHA-256 account fingerprint prefix on first verified report');

        fs.writeFileSync(strangerAppStorage, JSON.stringify({ 'agy.auth.currentUserEmail': 'stranger-other-alt@gmail.com' }), 'utf8');
        const strangerSwitchedDet = core.detectLocalActiveAccount(core.loadConfig(strangerDir), null, {});
        assert.strictEqual(strangerSwitchedDet.status, 'mismatch', 'Privacy seat must detect account switch mismatch purely via SHA-256 hash');
        assert.strictEqual(strangerSwitchedDet.isNonFamilyExempt, true);

        // (l) v5.3.0: Admin PC reset against existing Google Drive DB:
        // 1) Wrong adminKey against old prebound GAS returns actionable ADMIN_KEY_MISMATCH (never confusing member pairing error, never hijacks);
        // 2) Owner re-deploying newly copied pre-bound Code.gs seamlessly re-binds adminKey while preserving existing roster & paired members!
        const resetAdminDir = path.join(tmpRoot, 'reinstalled-admin-pc');
        const resetAdminCfg = core.initOwnerCarpoolRole(resetAdminDir);
        const mismatchBind = await core.handleDynamicAppAction(resetAdminDir, 'save_deploy_settings', {
          endpointUrl: privEp,
          ownerEmail: 'priv-admin@example.com'
        });
        assert.strictEqual(mismatchBind.isError, true, 'Un-redeployed GAS must reject unknown new adminKey');
        assert(mismatchBind.message.includes('本机管理员密钥与您 Google Drive 中已有家庭组的旧密钥不一致'), 'Must show clear ADMIN_KEY_MISMATCH guidance instead of member AGYCAR prompt');

        // Now simulate owner copying pre-bound v5.3 script from resetAdminDir and deploying new version on script.google.com (same Drive memFiles & props!)
        const redeployedGasCode = core.buildFullDashboardState(resetAdminCfg, core.loadLocalStore(resetAdminDir).store, {}).appsScriptCode;
        vm.runInContext(redeployedGasCode, privMock.sandbox);
        const takeoverSync = await core.syncAll(resetAdminDir, { action: 'sync', scanLocal: false, pollAgyCli: false });
        assert.strictEqual(takeoverSync.syncError, '', 'Owner re-deploying pre-bound Code.gs must seamlessly re-bind existing Drive DB: ' + takeoverSync.syncError);
        const takeoverState = core.getFastDashboardState(resetAdminDir, { omitAppsScript: true });
        assert.strictEqual(takeoverState.self.isAdmin, true);
        assert(takeoverState.roster.some((r) => r.email === privSeat.email), 'Existing Drive roster seats MUST be preserved across pre-bound admin takeover');
        const postTakeoverMemberSync = await core.syncAll(strangerDir, { action: 'get', scanLocal: false, pollAgyCli: false });
        assert.strictEqual(postTakeoverMemberSync.syncError, '', 'Existing paired member deviceToken MUST continue working seamlessly after owner pre-bound re-bind');
      } finally {
        await new Promise((r) => privSrv.close(r));
      }
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log('✅ All 36 repository security, cryptographic, UI & business self-tests passed (v' + core.CLIENT_VERSION + ')!');
}

runTests().catch((err) => {
  console.error('❌ REPO VERIFY FAILED:', err);
  process.exit(1);
});
