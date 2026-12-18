#!/usr/bin/env node
/**
 * Turns an `expo export` output directory into a signed, self-hosted OTA release.
 *
 *   node scripts/build-ota.mjs --dir server/updates/<runtime> --runtime <runtime> \
 *        --public-url https://example.azurewebsites.net --expo-config expo-config.json [--require-signature]
 *
 * Env: EXPO_UPDATES_PRIVATE_KEY  PEM private key matching certs/certificate.pem
 *
 * Writes <dir>/ota.json, which server/ota.js serves from memory.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const arg = name => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const dir = arg('dir');
const runtimeVersion = arg('runtime');
const publicUrl = (arg('public-url') || '').replace(/\/$/, '');
const expoConfigPath = arg('expo-config');
const requireSignature = args.includes('--require-signature');

if (!dir || !runtimeVersion || !publicUrl) {
  console.error('Usage: build-ota.mjs --dir <dir> --runtime <runtime> --public-url <url> [--expo-config <file>] [--require-signature]');
  process.exit(1);
}
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(runtimeVersion)) {
  console.error(`Invalid runtime version: ${runtimeVersion}`);
  process.exit(1);
}

const privateKey = (process.env.EXPO_UPDATES_PRIVATE_KEY || '').trim();
if (requireSignature && !privateKey) {
  console.error('EXPO_UPDATES_PRIVATE_KEY is required: the app only accepts signed updates (certs/certificate.pem).');
  process.exit(1);
}

const metadata = JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8'));
const expoClient = expoConfigPath ? JSON.parse(fs.readFileSync(expoConfigPath, 'utf8')) : {};

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', ttf: 'font/ttf', otf: 'font/otf', json: 'application/json',
};
const b64url = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const assetUrl = rel =>
  `${publicUrl}/api/assets?runtimeVersion=${encodeURIComponent(runtimeVersion)}&asset=${encodeURIComponent(rel)}`;

const files = {};
function describe(rel, ext, contentType, fileExtension) {
  const buf = fs.readFileSync(path.join(dir, rel));
  files[rel] = contentType;
  return {
    hash: b64url(crypto.createHash('sha256').update(buf).digest()),
    key: crypto.createHash('md5').update(buf).digest('hex'),
    contentType,
    fileExtension,
    url: assetUrl(rel),
  };
}

const platforms = {};
for (const [platform, meta] of Object.entries(metadata.fileMetadata || {})) {
  const launchAsset = describe(meta.bundle, 'bundle', 'application/javascript', '.bundle');
  const assets = (meta.assets || []).map(a => {
    const ext = String(a.ext || '').replace(/^\./, '').toLowerCase();
    return describe(a.path, ext, MIME[ext] || 'application/octet-stream', ext ? `.${ext}` : undefined);
  });

  // Content-addressed id: identical code => identical id => clients don't re-download.
  const idHash = crypto
    .createHash('sha256')
    .update([runtimeVersion, platform, launchAsset.hash, ...assets.map(a => a.hash)].join('|'))
    .digest('hex');
  const id = [idHash.slice(0, 8), idHash.slice(8, 12), `4${idHash.slice(13, 16)}`, `8${idHash.slice(17, 20)}`, idHash.slice(20, 32)].join('-');

  const manifest = JSON.stringify({
    id,
    createdAt: new Date().toISOString(),
    runtimeVersion,
    launchAsset,
    assets,
    metadata: {},
    extra: { expoClient },
  });

  const signature = privateKey
    ? crypto.createSign('RSA-SHA256').update(manifest, 'utf8').sign(privateKey, 'base64')
    : null;
  platforms[platform] = { manifest, signature };
  console.log(`[ota] ${platform}: update ${id} (${assets.length} assets, ${signature ? 'signed' : 'UNSIGNED'})`);
}

if (!Object.keys(platforms).length) {
  console.error('No platforms found in metadata.json');
  process.exit(1);
}

fs.writeFileSync(path.join(dir, 'ota.json'), JSON.stringify({ runtimeVersion, platforms, files }));
console.log(`[ota] Wrote ${path.join(dir, 'ota.json')}`);
