#!/usr/bin/env node

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { getMaxFileBytes } from './lib/r2-config.js';
import {
  uploadFileToR2,
  listFilesInR2,
  deleteFileFromR2,
  getFileFromR2,
} from './lib/r2-upload.js';

/** Optional .env for local `node index.js` tests (Cursor uses mcp.json env). */
function loadLocalEnv() {
  const envPath = join(dirname(fileURLToPath(import.meta.url)), '.env');
  if (!existsSync(envPath)) return;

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

loadLocalEnv();

function validateFilePath(filePath) {
  const maxBytes = getMaxFileBytes();

  if (!filePath?.trim()) {
    return {
      ok: false,
      error: 'file_path_required',
      message: 'filePath is required (absolute path on the host running this MCP)',
    };
  }

  const resolved = filePath.trim();

  if (!existsSync(resolved)) {
    return {
      ok: false,
      error: 'file_not_found',
      message: `File not found: ${resolved}`,
    };
  }

  const st = statSync(resolved);
  if (!st.isFile()) {
    return {
      ok: false,
      error: 'not_a_file',
      message: `Not a file: ${resolved}`,
    };
  }

  if (st.size > maxBytes) {
    return {
      ok: false,
      error: 'file_too_large',
      message: `File exceeds size limit (${st.size} bytes > ${maxBytes} bytes). Raise R2_MAX_FILE_BYTES if needed.`,
    };
  }

  return { ok: true, filePath: resolved };
}

function formatR2Error(err, action = 'Operation') {
  const raw = String(err?.message || err);
  const hints = {
    'Missing R2_ACCESS_KEY_ID': 'Set R2_ACCESS_KEY_ID in ~/.cursor/mcp.json env or local .env',
    'Missing R2_SECRET_ACCESS_KEY':
      'Set R2_SECRET_ACCESS_KEY in ~/.cursor/mcp.json env or local .env',
    'Missing R2_BUCKET': 'Set R2_BUCKET (default: apks) in env',
    'Set R2_ENDPOINT or R2_ACCOUNT_ID':
      'Set R2_ENDPOINT or R2_ACCOUNT_ID in env',
    'File not found': 'Check filePath is absolute and exists on the same machine as the MCP',
    'Not a file': 'filePath must point to a regular file',
    'exceeds size limit': 'File is too large; raise R2_MAX_FILE_BYTES or upload a smaller file',
    'key is empty': 'Provide a non-empty key',
    'Object not found': 'Check the key matches an existing object (include project/version path)',
    'exceeds size limit': 'Object is too large; raise R2_MAX_FILE_BYTES or use downloadUrl only',
  };

  let errorCode = 'r2_failed';
  let hint = '';

  for (const [prefix, message] of Object.entries(hints)) {
    if (raw.includes(prefix)) {
      if (prefix === 'File not found') errorCode = 'file_not_found';
      else if (prefix === 'Not a file') errorCode = 'not_a_file';
      else if (prefix === 'exceeds size limit') errorCode = 'file_too_large';
      else if (prefix === 'Object not found') errorCode = 'object_not_found';
      else if (prefix === 'key is empty') errorCode = 'invalid_params';
      else if (prefix.startsWith('Missing') || prefix.startsWith('Set R2')) {
        errorCode = 'missing_credentials';
      }
      hint = message;
      break;
    }
  }

  const lines = [`${action} failed: ${raw}`];
  if (hint) lines.push(`Hint: ${hint}`);

  return {
    success: false,
    text: lines.join('\n'),
    detail: { ok: false, error: errorCode, message: raw },
  };
}

function formatUploadSuccess(result) {
  return {
    success: true,
    text: `Uploaded to R2: ${result.downloadUrl}`,
    detail: result,
  };
}

function mcpToolResponse(formatted) {
  return {
    content: [
      { type: 'text', text: formatted.text },
      { type: 'text', text: JSON.stringify(formatted.detail, null, 2) },
    ],
    isError: !formatted.success,
  };
}

const server = new McpServer({
  name: 'r2-bucket',
  version: '1.2.0',
});

server.registerTool(
  'upload_file',
  {
    description:
      'Upload a local file to Cloudflare R2. filePath must be an absolute path on the host where this MCP runs. ' +
      'Returns downloadUrl (public CDN URL if R2_PUBLIC_BASE_URL is set, otherwise a presigned URL).',
    inputSchema: {
      filePath: z
        .string()
        .describe('Absolute path to the local file on the MCP host'),
      key: z
        .string()
        .optional()
        .describe(
          'Destination key in the bucket (e.g. vitalo/2.1.0/app-release.apk). Default: file basename'
        ),
      prefix: z
        .string()
        .optional()
        .describe('Key prefix override (without global R2_KEY_PREFIX)'),
      contentType: z
        .string()
        .optional()
        .describe('Explicit MIME type; inferred from extension if omitted'),
    },
  },
  async ({ filePath, key, prefix, contentType }) => {
    const validation = validateFilePath(filePath);
    if (!validation.ok) {
      return mcpToolResponse({
        success: false,
        text: validation.message,
        detail: {
          ok: false,
          error: validation.error,
          message: validation.message,
        },
      });
    }

    try {
      const result = await uploadFileToR2(validation.filePath, {
        key,
        prefix,
        contentType,
      });
      return mcpToolResponse(formatUploadSuccess(result));
    } catch (err) {
      return mcpToolResponse(formatR2Error(err, 'Upload'));
    }
  }
);

server.registerTool(
  'upload_apk',
  {
    description:
      'Upload an Android APK to R2 using the convention {project}/{version}/{filename}. ' +
      'Prefer this tool for APK releases (vitalo, linkbox, nestle, diageo, contador, …).',
    inputSchema: {
      filePath: z
        .string()
        .describe('Absolute path to the APK on the MCP host'),
      project: z
        .string()
        .describe('Project alias (e.g. vitalo, linkbox, nestle, diageo, contador)'),
      version: z
        .string()
        .describe('Version or tag (e.g. 2.1.0)'),
      filename: z
        .string()
        .optional()
        .describe('APK filename in the bucket (default: app-release.apk)'),
    },
  },
  async ({ filePath, project, version, filename }) => {
    const validation = validateFilePath(filePath);
    if (!validation.ok) {
      return mcpToolResponse({
        success: false,
        text: validation.message,
        detail: {
          ok: false,
          error: validation.error,
          message: validation.message,
        },
      });
    }

    const projectSlug = project.trim().replace(/^\/+|\/+$/g, '');
    const versionSlug = version.trim().replace(/^\/+|\/+$/g, '');
    const apkName = (filename?.trim() || 'app-release.apk').replace(/^\/+/, '');

    if (!projectSlug || !versionSlug) {
      return mcpToolResponse({
        success: false,
        text: 'project and version are required',
        detail: {
          ok: false,
          error: 'invalid_params',
          message: 'project and version must be non-empty',
        },
      });
    }

    const key = `${projectSlug}/${versionSlug}/${apkName}`;

    try {
      const result = await uploadFileToR2(validation.filePath, {
        key,
        contentType: 'application/vnd.android.package-archive',
      });
      return mcpToolResponse(formatUploadSuccess(result));
    } catch (err) {
      return mcpToolResponse(formatR2Error(err, 'Upload'));
    }
  }
);

server.registerTool(
  'list_files',
  {
    description:
      'List objects in the R2 bucket. Optional prefix filters keys (e.g. vitalo/ or vitalo/2.1.0/). ' +
      'Combines with global R2_KEY_PREFIX if set. Use continuationToken to paginate.',
    inputSchema: {
      prefix: z
        .string()
        .optional()
        .describe('Key prefix filter (e.g. vitalo/ or vitalo/2.1.0/)'),
      maxKeys: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe('Max objects per page (default: 100, max: 1000)'),
      continuationToken: z
        .string()
        .optional()
        .describe('Pagination token from a previous list_files response'),
    },
  },
  async ({ prefix, maxKeys, continuationToken }) => {
    try {
      const result = await listFilesInR2({
        prefix,
        maxKeys,
        continuationToken,
      });
      const summary =
        result.isTruncated
          ? `Listed ${result.count} object(s) under ${result.prefix || '(root)'} (more available; use nextContinuationToken).`
          : `Listed ${result.count} object(s) under ${result.prefix || '(root)'}.`;
      return mcpToolResponse({
        success: true,
        text: summary,
        detail: result,
      });
    } catch (err) {
      return mcpToolResponse(formatR2Error(err, 'List'));
    }
  }
);

server.registerTool(
  'delete_file',
  {
    description:
      'Delete an object from R2 by key (e.g. vitalo/2.1.0/app-release.apk). ' +
      'Global R2_KEY_PREFIX is applied automatically if configured.',
    inputSchema: {
      key: z
        .string()
        .describe('Object key in the bucket (e.g. vitalo/2.1.0/app-release.apk)'),
    },
  },
  async ({ key }) => {
    const trimmed = key?.trim();
    if (!trimmed) {
      return mcpToolResponse({
        success: false,
        text: 'key is required',
        detail: {
          ok: false,
          error: 'invalid_params',
          message: 'key must be non-empty',
        },
      });
    }

    try {
      const result = await deleteFileFromR2(trimmed);
      return mcpToolResponse({
        success: true,
        text: `Deleted from R2: ${result.key}`,
        detail: result,
      });
    } catch (err) {
      return mcpToolResponse(formatR2Error(err, 'Delete'));
    }
  }
);

server.registerTool(
  'get_file',
  {
    description:
      'Get/download an object from R2 by key. Returns downloadUrl (public CDN or presigned). ' +
      'Optionally saves to a local filePath on the MCP host. Global R2_KEY_PREFIX is applied if configured.',
    inputSchema: {
      key: z
        .string()
        .describe('Object key in the bucket (e.g. vitalo/2.1.0/app-release.apk)'),
      filePath: z
        .string()
        .optional()
        .describe(
          'Absolute local path to save the file. If omitted, only returns URLs and metadata.'
        ),
    },
  },
  async ({ key, filePath }) => {
    const trimmed = key?.trim();
    if (!trimmed) {
      return mcpToolResponse({
        success: false,
        text: 'key is required',
        detail: {
          ok: false,
          error: 'invalid_params',
          message: 'key must be non-empty',
        },
      });
    }

    try {
      const result = await getFileFromR2(trimmed, {
        filePath: filePath?.trim() || undefined,
      });
      const text = result.savedLocally
        ? `Downloaded from R2 to ${result.localPath} (${result.downloadUrl})`
        : `R2 object ready: ${result.downloadUrl}`;
      return mcpToolResponse({
        success: true,
        text,
        detail: result,
      });
    } catch (err) {
      return mcpToolResponse(formatR2Error(err, 'Get'));
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[r2-bucket-mcp] ready (stdio)');
