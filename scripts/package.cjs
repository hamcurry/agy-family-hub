#!/usr/bin/env node
'use strict';
/**
 * 按平台生成发布安装包（npm run package）
 *
 *   dist/AGY-Family-Hub-v<版本>-Windows.zip
 *   dist/AGY-Family-Hub-v<版本>-macOS.zip
 *   dist/AGY-Family-Hub-v<版本>-Linux.tar.gz
 *   dist/SHA256SUMS.txt
 *
 * - 版本号自动读取 plugin.json；
 * - 默认要求当前目录已通过官方发布签名校验，未签名时拒绝打包（调试可加 --allow-unsigned）；
 * - 每个包只含本平台的安装入口，文本文件统一换行符，时间戳固定为签名时间，便于复现。
 * - 不依赖第三方模块，仅使用 Node.js 内置 fs / path / zlib / crypto。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const allowUnsigned = process.argv.includes('--allow-unsigned');

// 安装包内的插件文件（与 setup 脚本中的复制清单一致）
const COMMON_FILES = [
  'plugin.json',
  'release-signature.json',
  'mcp_config.json',
  'hooks.json',
  'README.md',
  'README.en.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'CHANGELOG.md',
  'scripts/hook.cjs',
  'scripts/server.cjs'
];
const COMMON_DIRS = ['assets', 'lib', 'ui', 'skills', 'cloud'];

const LINUX_WRAPPER = '#!/usr/bin/env bash\n# AGY Family Hub - Linux setup (install / update / repair / uninstall)\nexec bash "$(cd "$(dirname "$0")" && pwd)/setup/agy-setup.sh" "$@"\n';

const PLATFORMS = [
  {
    id: 'Windows',
    format: 'zip',
    extra: [
      { rel: 'AGY Family Hub (Windows).cmd', src: 'AGY Family Hub (Windows).cmd' },
      { rel: 'setup/agy-setup.ps1', src: 'setup/agy-setup.ps1' }
    ]
  },
  {
    id: 'macOS',
    format: 'zip',
    extra: [
      { rel: 'AGY Family Hub (macOS).command', src: 'AGY Family Hub (macOS).command', exec: true },
      { rel: 'setup/agy-setup.sh', src: 'setup/agy-setup.sh', exec: true }
    ]
  },
  {
    id: 'Linux',
    format: 'tar.gz',
    extra: [
      { rel: 'agy-setup.sh', content: LINUX_WRAPPER, exec: true },
      { rel: 'setup/agy-setup.sh', src: 'setup/agy-setup.sh', exec: true }
    ]
  }
];

const TEXT_EXT = new Set(['.json', '.md', '.cjs', '.js', '.html', '.svg', '.gs', '.sh', '.command', '.cmd', '.ps1', '.txt', '']);

function normalizeText(rel, buf) {
  const ext = path.extname(rel).toLowerCase();
  const base = path.basename(rel);
  if (!TEXT_EXT.has(ext) || (ext === '' && base !== 'LICENSE')) return buf;
  let text = buf.toString('utf8').replace(/\r\n/g, '\n');
  if (ext === '.cmd' || ext === '.ps1') {
    text = text.replace(/\n/g, '\r\n');
  }
  return Buffer.from(text, 'utf8');
}

function walk(dirAbs, relBase, out) {
  for (const name of fs.readdirSync(dirAbs).sort()) {
    const abs = path.join(dirAbs, name);
    const rel = `${relBase}/${name}`;
    const st = fs.statSync(abs);
    if (st.isDirectory()) walk(abs, rel, out);
    else if (st.isFile()) out.push(rel);
  }
}

function collectEntries(platform) {
  const files = [...COMMON_FILES];
  for (const d of COMMON_DIRS) walk(path.join(ROOT, d), d, files);
  const entries = files.map((rel) => {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) throw new Error(`缺少文件：${rel}`);
    return { rel, data: normalizeText(rel, fs.readFileSync(abs)), exec: false };
  });
  for (const x of platform.extra) {
    const data = x.content !== undefined ? Buffer.from(x.content, 'utf8') : normalizeText(x.rel, fs.readFileSync(path.join(ROOT, x.src)));
    entries.push({ rel: x.rel, data, exec: Boolean(x.exec) });
  }
  return entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

function dirsOf(entries) {
  const set = new Set();
  for (const e of entries) {
    const parts = e.rel.split('/');
    for (let i = 1; i < parts.length; i++) set.add(parts.slice(0, i).join('/'));
  }
  return [...set].sort();
}

// ---------------------------------------------------------------- ZIP（deflate，保留 Unix 权限位）
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function dosTime(d) {
  const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2);
  const date = ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  return { time, date };
}
function buildZip(topDir, entries, mtime) {
  const { time, date } = dosTime(mtime);
  const locals = [];
  const centrals = [];
  let offset = 0;
  const items = [
    ...dirsOf(entries).map((d) => ({ name: `${topDir}/${d}/`, data: Buffer.alloc(0), mode: 0o40755, dir: true })),
    { name: `${topDir}/`, data: Buffer.alloc(0), mode: 0o40755, dir: true },
    ...entries.map((e) => ({ name: `${topDir}/${e.rel}`, data: e.data, mode: e.exec ? 0o100755 : 0o100644, dir: false }))
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const it of items) {
    const nameBuf = Buffer.from(it.name, 'utf8');
    const crc = it.dir ? 0 : crc32(it.data);
    const comp = it.dir ? Buffer.alloc(0) : zlib.deflateRawSync(it.data, { level: 9 });
    const method = it.dir ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(it.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // 由 Unix 创建，以便 macOS 解压时保留可执行权限
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(it.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(((it.mode << 16) | (it.dir ? 0x10 : 0)) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

// ---------------------------------------------------------------- TAR.GZ（ustar，保留可执行权限）
function tarHeader(name, size, mode, mtimeSec, type) {
  const h = Buffer.alloc(512);
  let prefix = '';
  let base = name;
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', name.length - 2);
    prefix = name.slice(0, cut);
    base = name.slice(cut + 1);
  }
  const put = (str, off, len) => h.write(str, off, Math.min(Buffer.byteLength(str), len), 'utf8');
  const oct = (n, len) => `${n.toString(8).padStart(len - 1, '0')}\0`;
  put(base, 0, 100);
  put(oct(mode & 0o7777, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(mtimeSec, 12), 136, 12);
  h.fill(0x20, 148, 156);
  put(type, 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  put('root', 265, 32);
  put('root', 297, 32);
  put(prefix, 345, 155);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return h;
}
function buildTarGz(topDir, entries, mtime) {
  const sec = Math.floor(mtime.getTime() / 1000);
  const parts = [tarHeader(`${topDir}/`, 0, 0o755, sec, '5')];
  for (const d of dirsOf(entries)) parts.push(tarHeader(`${topDir}/${d}/`, 0, 0o755, sec, '5'));
  for (const e of entries) {
    parts.push(tarHeader(`${topDir}/${e.rel}`, e.data.length, e.exec ? 0o755 : 0o644, sec, '0'));
    parts.push(e.data);
    const pad = (512 - (e.data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts), { level: 9 });
}

// ---------------------------------------------------------------- 主流程
function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  const version = String(manifest.version || '').trim();
  if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error(`plugin.json 版本号无效：${version}`);

  const sig = JSON.parse(fs.readFileSync(path.join(ROOT, 'release-signature.json'), 'utf8'));
  const core = require(path.join(ROOT, 'lib', 'core.cjs'));
  const signed = core.verifyLocalPluginOfficialSignature(ROOT);
  if (!signed && !allowUnsigned) {
    throw new Error('当前目录未通过官方发布签名校验，拒绝打包。请先运行 npm run build 并完成发版签名（调试可加 --allow-unsigned）。');
  }
  const mtime = new Date(sig.signedAt && !Number.isNaN(Date.parse(sig.signedAt)) ? sig.signedAt : '2026-01-01T00:00:00Z');

  fs.mkdirSync(DIST, { recursive: true });
  const sums = [];
  for (const platform of PLATFORMS) {
    const top = `AGY-Family-Hub-v${version}-${platform.id}`;
    const entries = collectEntries(platform);
    const fileName = `${top}.${platform.format}`;
    const buf = platform.format === 'zip' ? buildZip(top, entries, mtime) : buildTarGz(top, entries, mtime);
    fs.writeFileSync(path.join(DIST, fileName), buf);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    sums.push(`${sha}  ${fileName}`);
    console.log(`✔ ${fileName}  (${(buf.length / 1024).toFixed(0)} KB, ${entries.length} 个文件)`);
  }
  fs.writeFileSync(path.join(DIST, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
  console.log(`✔ SHA256SUMS.txt`);
  if (!signed) console.log('⚠ 已按 --allow-unsigned 打包：这些安装包未通过官方签名校验，安装时会被拒绝，仅供调试。');
}

try {
  main();
} catch (err) {
  console.error(`✘ ${err.message}`);
  process.exit(1);
}
