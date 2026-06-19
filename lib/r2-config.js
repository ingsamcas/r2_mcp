import path from 'node:path';

function requireEnv(name, value) {
  const v = String(value || '').trim();
  if (!v) {
    throw new Error(`Missing ${name} (set R2 credentials in .env or mcp.json env)`);
  }
  return v;
}

function normalizeEndpoint(endpoint, accountId) {
  const raw = String(endpoint || '').trim();
  if (raw) {
    return raw.replace(/\/+$/, '');
  }
  if (accountId) {
    return `https://${accountId}.r2.cloudflarestorage.com`;
  }
  throw new Error('Set R2_ENDPOINT or R2_ACCOUNT_ID');
}

const DEFAULT_MAX_FILE_BYTES = 500 * 1024 * 1024;

export function getMaxFileBytes(env = process.env) {
  const n = Number(env.R2_MAX_FILE_BYTES);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_FILE_BYTES;
}

/** @returns {R2Config} */
export function loadR2Config(env = process.env) {
  const accountId = String(env.R2_ACCOUNT_ID || '').trim();
  const accessKeyId = requireEnv('R2_ACCESS_KEY_ID', env.R2_ACCESS_KEY_ID);
  const secretAccessKey = requireEnv(
    'R2_SECRET_ACCESS_KEY',
    env.R2_SECRET_ACCESS_KEY
  );
  const bucket = requireEnv('R2_BUCKET', env.R2_BUCKET || 'apks');
  const endpoint = normalizeEndpoint(env.R2_ENDPOINT, accountId);
  const prefix = String(env.R2_KEY_PREFIX || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  const publicBaseUrl = String(env.R2_PUBLIC_BASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const presignedTtlSecs = Number(env.R2_PRESIGNED_TTL_SECS || 7 * 24 * 3600);

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket,
    endpoint,
    prefix,
    publicBaseUrl,
    presignedTtlSecs: Number.isFinite(presignedTtlSecs)
      ? Math.max(60, presignedTtlSecs)
      : 7 * 24 * 3600,
  };
}

export function joinKey(prefix, key) {
  const clean = String(key || '')
    .trim()
    .replace(/^\/+/, '');
  if (!clean) {
    throw new Error('key is empty');
  }
  return prefix ? `${prefix}/${clean}` : clean;
}

/** Combines global R2_KEY_PREFIX with an optional list/filter prefix. */
export function resolvePrefix(config, userPrefix) {
  const user = String(userPrefix || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  const global = config.prefix;
  if (user && global) return `${global}/${user}`;
  if (user) return user;
  return global;
}

export function publicUrlForKey(config, key) {
  if (!config.publicBaseUrl) return null;
  return `${config.publicBaseUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

export function guessContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.apk': 'application/vnd.android.package-archive',
    '.aab': 'application/x-authorware-bin',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.json': 'application/json',
    '.txt': 'text/plain',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
  };
  return map[ext] || 'application/octet-stream';
}

/** @typedef {{
 *   accountId: string,
 *   accessKeyId: string,
 *   secretAccessKey: string,
 *   bucket: string,
 *   endpoint: string,
 *   prefix: string,
 *   publicBaseUrl: string,
 *   presignedTtlSecs: number
 * }} R2Config */
