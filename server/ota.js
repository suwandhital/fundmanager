/**
 * Self-hosted Expo Updates (protocol v1) server.
 *
 * Manifests are generated AND signed in CI (scripts/build-ota.mjs), so the
 * code-signing private key never lives on this server. At startup we load every
 * `updates/<runtimeVersion>/ota.json` into memory; requests are then served
 * from memory with no disk hashing per request.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UPDATES_DIR = path.join(__dirname, 'updates');
const RUNTIME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PLATFORMS = new Set(['android', 'ios']);

/** runtimeVersion -> { dir, platforms: { [p]: { manifest, signature } }, files: Map<path, contentType> } */
const releases = new Map();

function loadReleases() {
  releases.clear();
  if (!fs.existsSync(UPDATES_DIR)) return;
  for (const entry of fs.readdirSync(UPDATES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || !RUNTIME_RE.test(entry.name) || entry.name.includes('..')) continue;
    const dir = path.join(UPDATES_DIR, entry.name);
    const otaPath = path.join(dir, 'ota.json');
    if (!fs.existsSync(otaPath)) continue;
    try {
      const ota = JSON.parse(fs.readFileSync(otaPath, 'utf8'));
      releases.set(entry.name, { dir, platforms: ota.platforms || {}, files: new Map(Object.entries(ota.files || {})) });
    } catch (err) {
      console.error(`[OTA] Invalid ota.json for runtime ${entry.name}:`, err.message);
    }
  }
  console.log(`[OTA] Loaded runtimes: ${[...releases.keys()].join(', ') || '(none)'}`);
}

function buildMultipart(parts) {
  const boundary = `fm-${crypto.randomBytes(12).toString('hex')}`;
  const chunks = [];
  for (const part of parts) {
    let head = `--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Disposition: form-data; name="${part.name}"\r\n`;
    if (part.signature) head += `expo-signature: ${part.signature}\r\n`;
    chunks.push(head + '\r\n' + part.body + '\r\n');
  }
  chunks.push(`--${boundary}--\r\n`);
  return { boundary, body: Buffer.from(chunks.join(''), 'utf8') };
}

function noUpdate(res) {
  // Protocol v1: 204 with no body means "no update"; it needs no signature.
  res.setHeader('expo-protocol-version', '1');
  res.setHeader('expo-sfv-version', '0');
  res.setHeader('cache-control', 'private, max-age=0');
  return res.status(204).end();
}

function manifestHandler(req, res) {
  const platform = String(req.get('expo-platform') || req.query.platform || '');
  const runtimeVersion = String(req.get('expo-runtime-version') || req.query['runtime-version'] || '');
  if (!PLATFORMS.has(platform) || !RUNTIME_RE.test(runtimeVersion)) {
    return res.status(400).json({ error: 'Missing or invalid expo-platform / expo-runtime-version' });
  }

  const release = releases.get(runtimeVersion);
  const entry = release && release.platforms[platform];
  if (!entry) return noUpdate(res);

  const manifest = JSON.parse(entry.manifest);
  if (req.get('expo-current-update-id') === manifest.id) return noUpdate(res);

  const wantsSignature = !!req.get('expo-expect-signature');
  if (wantsSignature && !entry.signature) {
    console.error(`[OTA] Client expects a signed manifest but runtime ${runtimeVersion} is unsigned`);
    return noUpdate(res);
  }

  const assetRequestHeaders = {};
  for (const a of [manifest.launchAsset, ...manifest.assets]) assetRequestHeaders[a.key] = {};

  const { boundary, body } = buildMultipart([
    { name: 'manifest', body: entry.manifest, signature: wantsSignature ? `sig="${entry.signature}", keyid="main"` : null },
    { name: 'extensions', body: JSON.stringify({ assetRequestHeaders }) },
  ]);

  res.setHeader('expo-protocol-version', '1');
  res.setHeader('expo-sfv-version', '0');
  res.setHeader('cache-control', 'private, max-age=0');
  res.setHeader('content-type', `multipart/mixed; boundary=${boundary}`);
  return res.status(200).send(body);
}

const MIME = {
  '.hbc': 'application/javascript', '.js': 'application/javascript', '.bundle': 'application/javascript',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.otf': 'font/otf',
};

function assetHandler(req, res) {
  const runtimeVersion = typeof req.query.runtimeVersion === 'string' ? req.query.runtimeVersion : '';
  const asset = typeof req.query.asset === 'string' ? req.query.asset : '';
  const release = RUNTIME_RE.test(runtimeVersion) ? releases.get(runtimeVersion) : null;

  // Whitelist: only files listed in the release's ota.json can ever be served.
  if (!release || !release.files.has(asset)) return res.status(404).json({ error: 'Asset not found' });

  const filePath = path.join(release.dir, asset);
  const ext = path.extname(filePath).toLowerCase();
  res.setHeader('content-type', release.files.get(asset) || MIME[ext] || 'application/octet-stream');
  res.setHeader('cache-control', 'public, max-age=31536000, immutable');
  return res.sendFile(filePath, err => {
    if (err && !res.headersSent) res.status(404).json({ error: 'Asset not found' });
  });
}

function availableRuntimes() {
  return [...releases.keys()];
}

module.exports = { loadReleases, manifestHandler, assetHandler, availableRuntimes };
