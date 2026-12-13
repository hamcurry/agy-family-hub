#!/usr/bin/env node
'use strict';

/**
 * 官方开源版本离线口令加密 Ed25519 数字签名工具 (Maintainer Release Signer v5.2)
 * - 私钥采用 scrypt (N=32768, r=8, p=1) + AES-256-GCM 口令加密保存在 ~/.agy-maintainer-keys/（独立于 ~/.gemini 目录之外）；
 * - npm run build 绝不自动调用签名，仅由项目维护者在正式发版时显式执行 npm run sign-release 输入口令解锁签名；
 * - 对全部 10 个允许 OTA 分发的文件做跨平台 LF 归一化 SHA-256 签名。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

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

const DEFAULT_KEY_DIR = path.join(os.homedir(), '.agy-maintainer-keys');
const DEFAULT_KEY_PATH = path.join(DEFAULT_KEY_DIR, 'family-usage-release-signing-key.enc.json');

function sha256NormalizedText(content) {
  const norm = String(content ?? '').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex');
}

function buildOfficialReleaseSignPayload(version, filesMap) {
  const entries = OFFICIAL_SIGNED_EXEC_PATHS.map((rel) => {
    const raw = filesMap && filesMap[rel];
    if (typeof raw !== 'string' || !raw.length) {
      throw new Error(`Missing required file for official release signature: ${rel}`);
    }
    return `${rel}:${sha256NormalizedText(raw)}`;
  });
  return Buffer.from(`agy-official-release-v5.1|${String(version).trim()}|${entries.join('|')}`, 'utf8');
}

function deriveAesKeyFromPassphrase(passphrase, saltBuf) {
  const pass = String(passphrase || '');
  if (pass.length < 8) {
    throw new Error('Maintainer key passphrase must be at least 8 characters');
  }
  return crypto.scryptSync(Buffer.from(pass, 'utf8'), saltBuf, 32, {
    N: 32768,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024
  });
}

function encryptKeypairObject(publicKeyPem, privateKeyPem, passphrase, createdAt) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const aesKey = deriveAesKeyFromPassphrase(passphrase, salt);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
    const enc = Buffer.concat([cipher.update(String(privateKeyPem), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      format: 'agy-maintainer-key-enc-v1',
      algorithm: 'ed25519',
      kdf: 'scrypt-N32768-r8-p1',
      cipher: 'aes-256-gcm',
      createdAt: createdAt || new Date().toISOString(),
      publicKeyPem: String(publicKeyPem),
      saltBase64: salt.toString('base64'),
      ivBase64: iv.toString('base64'),
      authTagBase64: tag.toString('base64'),
      encryptedPrivateKeyBase64: enc.toString('base64')
    };
  } finally {
    aesKey.fill(0);
  }
}

function decryptPrivateKeyPem(keyObj, passphrase) {
  if (!keyObj || typeof keyObj !== 'object') {
    throw new Error('Invalid maintainer key file JSON');
  }
  if (keyObj.privateKeyPem && !keyObj.encryptedPrivateKeyBase64) {
    throw new Error(
      'Plaintext maintainer key file is rejected in v5.1+. Please encrypt it via: node scripts/sign-release.cjs --change-passphrase'
    );
  }
  const salt = Buffer.from(String(keyObj.saltBase64 || ''), 'base64');
  const iv = Buffer.from(String(keyObj.ivBase64 || ''), 'base64');
  const tag = Buffer.from(String(keyObj.authTagBase64 || ''), 'base64');
  const enc = Buffer.from(String(keyObj.encryptedPrivateKeyBase64 || ''), 'base64');
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || !enc.length) {
    throw new Error('Corrupted encrypted maintainer key metadata');
  }
  const aesKey = deriveAesKeyFromPassphrase(passphrase, salt);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(enc), decipher.final()]);
    return dec.toString('utf8');
  } catch (_) {
    throw new Error('发版私钥解锁失败：口令错误或密钥文件已损坏');
  } finally {
    aesKey.fill(0);
  }
}

function promptHiddenPassphrase(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(
        new Error(
          'Interactive TTY required to prompt for maintainer key passphrase (or set AGY_RELEASE_KEY_PASSPHRASE in local shell environment).'
        )
      );
      return;
    }
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true
    });
    rl._writeToOutput = function _writeToOutput(strToWrite) {
      if (rl.stdoutMuted) {
        if (strToWrite.includes('\n') || strToWrite.includes('\r')) {
          rl.output.write(strToWrite);
        }
      } else {
        rl.output.write(strToWrite);
      }
    };
    rl.stdoutMuted = false;
    rl.question(promptText, (answer) => {
      rl.stdoutMuted = false;
      rl.output.write('\n');
      rl.close();
      resolve(String(answer || ''));
    });
    rl.stdoutMuted = true;
  });
}

function signPluginDirectory(pluginRoot, keyFilePath, options = {}) {
  const root = path.resolve(pluginRoot);
  if (options.ephemeralKeypair && options.ephemeralKeypair.privateKeyPem && options.ephemeralKeypair.publicKeyPem) {
    return signWithResolvedKeys(
      root,
      options.ephemeralKeypair.publicKeyPem,
      options.ephemeralKeypair.privateKeyPem
    );
  }

  const keyPath = keyFilePath || process.env.AGY_MAINTAINER_KEY_FILE || DEFAULT_KEY_PATH;
  if (!fs.existsSync(keyPath)) {
    throw new Error(
      `Maintainer encrypted signing key not found at ${keyPath}. Run "node scripts/sign-release.cjs --init-key" to generate a fork maintainer keypair.`
    );
  }
  const keyObj = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
  const passphrase = String(options.passphrase || '');
  if (!passphrase) {
    throw new Error(
      'Maintainer key passphrase required to sign release (run interactively via "npm run sign-release").'
    );
  }
  const privateKeyPem = decryptPrivateKeyPem(keyObj, passphrase);
  return signWithResolvedKeys(root, keyObj.publicKeyPem, privateKeyPem);
}

function signWithResolvedKeys(root, publicKeyPem, privateKeyPem) {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  const version = String(pkgJson.version || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Invalid semantic version in plugin.json: ${version}`);
  }

  const filesMap = {};
  const filesSha256 = {};
  for (const rel of OFFICIAL_SIGNED_EXEC_PATHS) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required file for official release signature: ${rel}`);
    }
    const content = fs.readFileSync(abs, 'utf8');
    filesMap[rel] = content;
    filesSha256[rel] = sha256NormalizedText(content);
  }

  const signPayload = buildOfficialReleaseSignPayload(version, filesMap);
  const signatureBase64 = crypto.sign(null, signPayload, privateKeyPem).toString('base64');
  const verified = crypto.verify(
    null,
    signPayload,
    publicKeyPem,
    Buffer.from(signatureBase64, 'base64')
  );
  if (!verified) {
    throw new Error('Self-verification of Ed25519 release signature failed');
  }

  const outObj = {
    format: 'agy-official-release-v5.1',
    version,
    signedAt: new Date().toISOString(),
    filesSha256,
    signatureBase64
  };
  const outPath = path.join(root, 'release-signature.json');
  fs.writeFileSync(outPath, JSON.stringify(outObj, null, 2) + '\n', 'utf8');
  return { outPath, outObj, publicKeyPem };
}

async function runCli() {
  const args = process.argv.slice(2);
  const keyPath = process.env.AGY_MAINTAINER_KEY_FILE || DEFAULT_KEY_PATH;

  if (args.includes('--init-key')) {
    fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(keyPath) && !args.includes('--force-rotate')) {
      console.log('Maintainer key already exists at:', keyPath, '(pass --force-rotate to replace with a brand-new keypair)');
      process.exit(0);
    }
    const pass1 = await promptHiddenPassphrase('请设置新的发版私钥加密口令 (至少 8 位): ');
    const pass2 = await promptHiddenPassphrase('请再次输入发版私钥加密口令确认: ');
    if (pass1 !== pass2) {
      throw new Error('两次输入的口令不一致，已取消生成');
    }
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const encObj = encryptKeypairObject(pubPem, privPem, pass1);
    fs.writeFileSync(keyPath, JSON.stringify(encObj, null, 2) + '\n', { mode: 0o600 });
    console.log('✅ 已生成口令加密的官方发版密钥:', keyPath);
    console.log('请将 lib/core.cjs 中的 OFFICIAL_RELEASE_PUBLIC_KEY_PEM 更新为:\n' + pubPem.trim());
    return;
  }

  if (args.includes('--change-passphrase')) {
    if (!fs.existsSync(keyPath)) {
      throw new Error(`未找到发版私钥文件: ${keyPath}`);
    }
    const rawObj = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
    let privPem = '';
    if (rawObj.encryptedPrivateKeyBase64) {
      const oldPass = await promptHiddenPassphrase('请输入当前发版私钥口令: ');
      privPem = decryptPrivateKeyPem(rawObj, oldPass);
    } else if (rawObj.privateKeyPem) {
      privPem = rawObj.privateKeyPem;
    } else {
      throw new Error('密钥文件结构无法识别');
    }
    const newPass1 = await promptHiddenPassphrase('请输入您自定义的新发版私钥口令 (至少 8 位): ');
    if (newPass1.length < 8) {
      throw new Error('新口令长度不能少于 8 位');
    }
    const newPass2 = await promptHiddenPassphrase('请再次输入新口令确认: ');
    if (newPass1 !== newPass2) {
      throw new Error('两次输入的新口令不一致，未修改原密钥');
    }
    const reEnc = encryptKeypairObject(rawObj.publicKeyPem, privPem, newPass1, rawObj.createdAt);
    fs.writeFileSync(keyPath, JSON.stringify(reEnc, null, 2) + '\n', { mode: 0o600 });
    console.log('✅ 发版私钥加密口令已更新（AES-256-GCM + scrypt）！');
    return;
  }

  const nonFlagArgs = args.filter((a) => !a.startsWith('--'));
  const targetDir = nonFlagArgs[0] ? path.resolve(nonFlagArgs[0]) : path.resolve(__dirname, '..');
  const pass = await promptHiddenPassphrase('请输入官方发版私钥口令以签发 release-signature.json: ');
  const res = signPluginDirectory(targetDir, keyPath, { passphrase: pass });
  console.log(`✅ Signed v${res.outObj.version} (${OFFICIAL_SIGNED_EXEC_PATHS.length} files) -> ${res.outPath}`);
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error('❌ Signer Error:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_KEY_DIR,
  DEFAULT_KEY_PATH,
  OFFICIAL_SIGNED_EXEC_PATHS,
  sha256NormalizedText,
  buildOfficialReleaseSignPayload,
  encryptKeypairObject,
  decryptPrivateKeyPem,
  signPluginDirectory
};
