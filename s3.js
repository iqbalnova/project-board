'use strict';
/*
 * Zero-dependency S3-compatible client (AWS Signature V4)
 * Mendukung Sakala.dev / MinIO / Cloudflare R2 / AWS S3 dengan fallback file lokal.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function encodeS3Key(key) {
  return String(key || '')
    .replace(/^\/+/, '')
    .split('/')
    .map(encodeRfc3986)
    .join('/');
}

function parseBoolEnv(v, def = false) {
  if (v === undefined || v === null || v === '') return def;
  const s = String(v).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  return def;
}

function createStorageClient({ dataDir, env = process.env }) {
  const endpointRaw = (env.AWS_ENDPOINT_URL_S3 || env.AWS_ENDPOINT || '').trim();
  const region = (env.AWS_REGION || env.AWS_DEFAULT_REGION || 'us-east-1').trim() || 'us-east-1';
  const bucket = (env.AWS_BUCKET || '').trim();
  const accessKeyId = (env.AWS_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (env.AWS_SECRET_ACCESS_KEY || '').trim();
  const usePathStyle = parseBoolEnv(env.AWS_USE_PATH_STYLE_ENDPOINT, Boolean(endpointRaw));

  const s3Configured = Boolean(bucket && accessKeyId && secretAccessKey);
  const localUploadsDir = path.join(dataDir, 'uploads');

  function buildObjectUrl(key) {
    const cleanKey = encodeS3Key(key);
    let baseUrl;
    if (endpointRaw) {
      const withProto = /^https?:\/\//i.test(endpointRaw) ? endpointRaw : `https://${endpointRaw}`;
      baseUrl = new URL(withProto);
    } else {
      baseUrl = new URL(`https://s3.${region}.amazonaws.com`);
    }

    if (usePathStyle) {
      const basePath = baseUrl.pathname.replace(/\/+$/, '');
      baseUrl.pathname = `${basePath}/${encodeRfc3986(bucket)}/${cleanKey}`;
    } else {
      baseUrl.hostname = `${bucket}.${baseUrl.hostname}`;
      const basePath = baseUrl.pathname.replace(/\/+$/, '');
      baseUrl.pathname = `${basePath}/${cleanKey}`;
    }
    return baseUrl;
  }

  async function s3Request(method, key, { body = Buffer.alloc(0), contentType = '' } = {}) {
    const urlObj = buildObjectUrl(key);
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
    const payloadHash = sha256Hex(payload);

    const nowDate = new Date();
    const amzDate = nowDate.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const host = urlObj.host;

    const headersToSign = {
      host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (contentType) headersToSign['content-type'] = contentType;

    const sortedKeys = Object.keys(headersToSign).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${String(headersToSign[k]).trim()}\n`).join('');
    const signedHeaders = sortedKeys.join(';');

    const canonicalQuery = Array.from(urlObj.searchParams.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
      .join('&');

    const canonicalRequest = [
      method.toUpperCase(),
      urlObj.pathname,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    const reqHeaders = {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (contentType) reqHeaders['Content-Type'] = contentType;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    if (timer.unref) timer.unref();
    try {
      const res = await fetch(urlObj.toString(), {
        method: method.toUpperCase(),
        headers: reqHeaders,
        body: method === 'PUT' || method === 'POST' ? payload : undefined,
        signal: ctrl.signal,
      });
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  function safeLocalPath(key) {
    const safeKey = String(key || '').replace(/[^a-zA-Z0-9._/-]/g, '_').replace(/\.\.+/g, '_');
    return path.join(localUploadsDir, safeKey);
  }

  async function putObject(key, buffer, contentType) {
    if (s3Configured) {
      const res = await s3Request('PUT', key, { body: buffer, contentType });
      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        throw new Error(`S3 PUT gagal (${res.status}): ${errTxt.slice(0, 160)}`);
      }
      return { backend: 's3', key };
    }
    const target = safeLocalPath(key);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, buffer);
    await fs.promises.writeFile(target + '.meta.json', JSON.stringify({ contentType }));
    return { backend: 'local', key };
  }

  async function getObject(key) {
    if (s3Configured) {
      const res = await s3Request('GET', key);
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`S3 GET gagal (${res.status})`);
      }
      const arr = await res.arrayBuffer();
      return {
        buffer: Buffer.from(arr),
        contentType: res.headers.get('content-type') || 'application/octet-stream',
        etag: res.headers.get('etag') || '',
      };
    }
    const target = safeLocalPath(key);
    try {
      const buffer = await fs.promises.readFile(target);
      let contentType = 'application/octet-stream';
      try {
        const meta = JSON.parse(await fs.promises.readFile(target + '.meta.json', 'utf8'));
        if (meta && meta.contentType) contentType = meta.contentType;
      } catch (_) { /* abaikan */ }
      return { buffer, contentType, etag: `"${sha256Hex(buffer).slice(0, 16)}"` };
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      throw e;
    }
  }

  async function deleteObject(key) {
    if (s3Configured) {
      const res = await s3Request('DELETE', key);
      if (!res.ok && res.status !== 404) {
        throw new Error(`S3 DELETE gagal (${res.status})`);
      }
      return true;
    }
    const target = safeLocalPath(key);
    await fs.promises.unlink(target).catch(() => {});
    await fs.promises.unlink(target + '.meta.json').catch(() => {});
    return true;
  }

  return {
    s3Configured,
    bucket,
    region,
    endpoint: endpointRaw,
    usePathStyle,
    putObject,
    getObject,
    deleteObject,
  };
}

module.exports = createStorageClient;
