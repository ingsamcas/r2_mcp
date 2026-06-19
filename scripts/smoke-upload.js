#!/usr/bin/env node

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { uploadFileToR2 } from '../lib/r2-upload.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const envPath = join(root, '.env');

if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

const fixturePath = join(root, '.smoke-test.txt');
writeFileSync(fixturePath, `r2-bucket-mcp smoke test ${new Date().toISOString()}\n`);

try {
  const result = await uploadFileToR2(fixturePath, {
    key: `smoke-tests/${Date.now()}-smoke-test.txt`,
    contentType: 'text/plain',
  });
  console.log(JSON.stringify(result, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }, null, 2));
  process.exit(1);
}
