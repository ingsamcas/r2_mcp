import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  loadR2Config,
  joinKey,
  resolvePrefix,
  publicUrlForKey,
  guessContentType,
  getMaxFileBytes,
} from './r2-config.js';

export function createR2Client(config) {
  return new S3Client({
    region: 'auto',
    endpoint: config.endpoint,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
}

/**
 * @param {string} filePath
 * @param {{ key?: string, prefix?: string, contentType?: string, env?: NodeJS.ProcessEnv }} [opts]
 */
export async function uploadFileToR2(filePath, opts = {}) {
  const env = opts.env || process.env;
  const config = loadR2Config(env);
  const maxBytes = getMaxFileBytes(env);
  const resolved = path.resolve(filePath);

  let stat;
  try {
    stat = await fs.promises.stat(resolved);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(`File not found: ${resolved}`);
    }
    throw new Error(`Cannot read file: ${resolved} (${err?.message || err})`);
  }

  if (!stat.isFile()) {
    throw new Error(`Not a file: ${resolved}`);
  }

  if (stat.size > maxBytes) {
    throw new Error(
      `File exceeds size limit (${stat.size} bytes > ${maxBytes} bytes). Raise R2_MAX_FILE_BYTES if needed.`
    );
  }

  const fileName = path.basename(resolved);
  const key = joinKey(
    opts.prefix != null
      ? String(opts.prefix).replace(/^\/+|\/+$/g, '')
      : config.prefix,
    opts.key || fileName
  );
  const contentType = opts.contentType || guessContentType(resolved);
  const body = fs.createReadStream(resolved);

  const client = createR2Client(config);
  await client.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
      ContentLength: stat.size,
    })
  );

  const publicUrl = publicUrlForKey(config, key);
  let presignedUrl = null;
  if (!publicUrl) {
    presignedUrl = await getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: config.bucket, Key: key }),
      { expiresIn: config.presignedTtlSecs }
    );
  }

  return {
    ok: true,
    bucket: config.bucket,
    key,
    size: stat.size,
    contentType,
    publicUrl,
    presignedUrl,
    downloadUrl: publicUrl || presignedUrl,
    endpoint: config.endpoint,
  };
}

/**
 * @param {{ prefix?: string, maxKeys?: number, continuationToken?: string, env?: NodeJS.ProcessEnv }} [opts]
 */
export async function listFilesInR2(opts = {}) {
  const env = opts.env || process.env;
  const config = loadR2Config(env);
  const listPrefix = resolvePrefix(config, opts.prefix);
  const maxKeys = Number(opts.maxKeys ?? 100);
  const boundedMaxKeys = Math.min(Math.max(1, maxKeys), 1000);

  const client = createR2Client(config);
  const response = await client.send(
    new ListObjectsV2Command({
      Bucket: config.bucket,
      Prefix: listPrefix || undefined,
      MaxKeys: boundedMaxKeys,
      ContinuationToken: opts.continuationToken || undefined,
    })
  );

  const files = (response.Contents || []).map((obj) => ({
    key: obj.Key,
    size: obj.Size,
    lastModified: obj.LastModified?.toISOString() ?? null,
    etag: obj.ETag ?? null,
  }));

  return {
    ok: true,
    bucket: config.bucket,
    prefix: listPrefix,
    count: files.length,
    files,
    isTruncated: response.IsTruncated ?? false,
    nextContinuationToken: response.NextContinuationToken ?? null,
  };
}

/**
 * @param {string} key
 * @param {{ env?: NodeJS.ProcessEnv }} [opts]
 */
export async function deleteFileFromR2(key, opts = {}) {
  const env = opts.env || process.env;
  const config = loadR2Config(env);
  const resolvedKey = joinKey(config.prefix, key);

  const client = createR2Client(config);

  try {
    await client.send(
      new HeadObjectCommand({ Bucket: config.bucket, Key: resolvedKey })
    );
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (err?.name === 'NotFound' || err?.name === 'NoSuchKey' || status === 404) {
      throw new Error(`Object not found in bucket: ${resolvedKey}`);
    }
    throw new Error(`Cannot check object: ${resolvedKey} (${err?.message || err})`);
  }

  await client.send(
    new DeleteObjectCommand({ Bucket: config.bucket, Key: resolvedKey })
  );

  return {
    ok: true,
    bucket: config.bucket,
    key: resolvedKey,
    deleted: true,
  };
}

function isNotFoundError(err) {
  const status = err?.$metadata?.httpStatusCode;
  return err?.name === 'NotFound' || err?.name === 'NoSuchKey' || status === 404;
}

async function buildDownloadUrls(client, config, key) {
  const publicUrl = publicUrlForKey(config, key);
  let presignedUrl = null;
  if (!publicUrl) {
    presignedUrl = await getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: config.bucket, Key: key }),
      { expiresIn: config.presignedTtlSecs }
    );
  }
  return { publicUrl, presignedUrl, downloadUrl: publicUrl || presignedUrl };
}

/**
 * @param {string} key
 * @param {{ filePath?: string, env?: NodeJS.ProcessEnv }} [opts]
 */
export async function getFileFromR2(key, opts = {}) {
  const env = opts.env || process.env;
  const config = loadR2Config(env);
  const maxBytes = getMaxFileBytes(env);
  const resolvedKey = joinKey(config.prefix, key);
  const client = createR2Client(config);

  let head;
  try {
    head = await client.send(
      new HeadObjectCommand({ Bucket: config.bucket, Key: resolvedKey })
    );
  } catch (err) {
    if (isNotFoundError(err)) {
      throw new Error(`Object not found in bucket: ${resolvedKey}`);
    }
    throw new Error(`Cannot check object: ${resolvedKey} (${err?.message || err})`);
  }

  const size = head.ContentLength ?? 0;
  if (size > maxBytes) {
    throw new Error(
      `Object exceeds size limit (${size} bytes > ${maxBytes} bytes). Raise R2_MAX_FILE_BYTES if needed.`
    );
  }

  const contentType =
    head.ContentType || guessContentType(resolvedKey);
  const { publicUrl, presignedUrl, downloadUrl } = await buildDownloadUrls(
    client,
    config,
    resolvedKey
  );

  let localPath = null;
  if (opts.filePath) {
    localPath = path.resolve(opts.filePath);
    await fs.promises.mkdir(path.dirname(localPath), { recursive: true });

    const response = await client.send(
      new GetObjectCommand({ Bucket: config.bucket, Key: resolvedKey })
    );
    if (!response.Body) {
      throw new Error(`Empty response body for: ${resolvedKey}`);
    }
    await pipeline(response.Body, fs.createWriteStream(localPath));
  }

  return {
    ok: true,
    bucket: config.bucket,
    key: resolvedKey,
    size,
    contentType,
    publicUrl,
    presignedUrl,
    downloadUrl,
    localPath,
    savedLocally: Boolean(localPath),
    lastModified: head.LastModified?.toISOString() ?? null,
    etag: head.ETag ?? null,
  };
}
