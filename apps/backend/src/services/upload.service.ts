import { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, CopyObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'crypto';
import path from 'path';
import sharp from 'sharp';

/**
 * Largest dimension (px) we keep for uploaded photos. Anything bigger is
 * downscaled (aspect-ratio preserved, never upscaled). 2560px comfortably
 * covers full-bleed hero images on 2x retina displays while cutting the
 * multi-MB phone-camera originals down to a few hundred KB.
 */
// 2048px covers a full-bleed hero at 2x retina on virtually every screen while
// keeping the stored *source* light — which is what next/image transcodes from
// (faster first-hit) and what any raw <img> surface downloads directly.
const MAX_IMAGE_DIMENSION = 2048;

// Recompression quality. Lowered from 82 → 74: for photos, mozjpeg at 74 is
// visually near-indistinguishable from 82 but ~35–45% smaller. next/image still
// re-encodes delivery variants, so the on-screen quality is governed there.
const JPEG_QUALITY = 74;
const WEBP_QUALITY = 74;
const AVIF_QUALITY = 50;

/** MIME types we run through sharp. PDFs/Office docs are passed through untouched. */
export const RESIZABLE_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif']);

/**
 * Resize + recompress an image buffer in-place, preserving its format.
 *
 * Why format-preserving (not "convert everything to webp"): some images are
 * embedded into client-side PDF exports (jsPDF/html2canvas) which choke on
 * webp/avif. Keeping jpeg→jpeg / png→png is the zero-surprise choice ahead of
 * launch. We still get the bulk of the win — downscaling to MAX_IMAGE_DIMENSION
 * and stripping EXIF/camera metadata typically shrinks originals by 70–90%.
 *
 * Returns the original buffer untouched if the type isn't a resizable image or
 * if processing fails for any reason (corrupt upload, unexpected format) — an
 * upload should never hard-fail just because optimization didn't apply.
 */
export async function processImageBuffer(buffer: Buffer, contentType: string): Promise<Buffer> {
  if (!RESIZABLE_IMAGE_TYPES.has(contentType)) return buffer;
  try {
    const pipeline = sharp(buffer, { failOn: 'none' })
      .rotate() // bake in EXIF orientation before we strip metadata
      .resize({
        width: MAX_IMAGE_DIMENSION,
        height: MAX_IMAGE_DIMENSION,
        fit: 'inside',
        withoutEnlargement: true,
      });

    let out: Buffer;
    switch (contentType) {
      case 'image/jpeg':
        out = await pipeline.jpeg({ quality: JPEG_QUALITY, mozjpeg: true }).toBuffer();
        break;
      case 'image/png':
        out = await pipeline.png({ compressionLevel: 9, palette: true }).toBuffer();
        break;
      case 'image/webp':
        out = await pipeline.webp({ quality: WEBP_QUALITY }).toBuffer();
        break;
      case 'image/avif':
        out = await pipeline.avif({ quality: AVIF_QUALITY }).toBuffer();
        break;
      default:
        return buffer;
    }
    // Never return a *larger* buffer than we started with (can happen for tiny
    // already-optimized images or simple PNGs).
    return out.length < buffer.length ? out : buffer;
  } catch {
    return buffer;
  }
}

export const s3Client = new S3Client({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
  },
});

/**
 * Storage model (see STORAGE-MIGRATION.md at the workspace root).
 *
 *   R2_BUCKET_NAME          public bucket, served at R2_PUBLIC_URL
 *                           (media.propgrouplb.com): property media, site chrome,
 *                           owner submissions
 *   R2_PRIVATE_BUCKET_NAME  optional private bucket with NO public domain:
 *                           chat media and property documents. Read only
 *                           through /api/files: staff, or anyone for a
 *                           document marked public.
 *                           Unset → chat media is written to the public bucket as
 *                           before (still staff-only through the proxy).
 *
 * Reads of a private key try the private bucket, then the public one, so chat
 * files written before the private bucket existed keep working.
 */
export const BUCKET_NAME = process.env.R2_BUCKET_NAME || '';
const PRIVATE_BUCKET_NAME = process.env.R2_PRIVATE_BUCKET_NAME || '';
const PUBLIC_URL = process.env.R2_PUBLIC_URL || '';

/** Ensure a URL/host has an https:// scheme and no trailing slash. */
function ensureAbsoluteHttps(value: string): string {
  let v = value.trim().replace(/\/$/, '');
  if (!/^https?:\/\//i.test(v)) v = `https://${v}`;
  return v;
}

/**
 * Keys only staff may read: chat attachments (client photos, voice notes,
 * documents people send us). The folder name used to hold the client's phone
 * number, so even the key is personal data.
 */
export function isPrivateKey(key: string): boolean {
  // …including a chat file the storage migration moved to _trash/<date>/<bucket>/chats/…
  return key.startsWith('chats/') || (key.startsWith('_trash/') && key.includes('/chats/')) || isDocumentKey(key);
}

/**
 * Property documents: contracts, title deeds, certificates, and the floor
 * plans and brochures shown on the site. They used to sit on the public CDN
 * whatever `PropertyDocument.isPublic` said, so a private contract was one
 * guessed or leaked URL away. Now they are private keys; /api/files serves one
 * to the public only while its document row is public.
 */
export function isDocumentKey(key: string): boolean {
  return key.startsWith('documents/') || (key.startsWith('properties/') && key.includes('/documents/'));
}

/** The bucket a new object with this key is written to. */
function bucketForWrite(key: string): string {
  return PRIVATE_BUCKET_NAME && isPrivateKey(key) ? PRIVATE_BUCKET_NAME : BUCKET_NAME;
}

/** Buckets to try, in order, when reading this key. */
function bucketsForRead(key: string): string[] {
  if (isPrivateKey(key) && PRIVATE_BUCKET_NAME) return [PRIVATE_BUCKET_NAME, BUCKET_NAME];
  return [BUCKET_NAME];
}

/**
 * Base of the backend file proxy (`https://api.…/api/files`).
 *
 * Always a fully-qualified https URL — never protocol-less, never
 * trailing-slashed. Stored values were silently broken before because a
 * misconfigured R2_PUBLIC_URL (e.g. just "media.propgrouplb.com") flowed
 * straight through; browsers then treated those URLs as relative paths.
 */
function proxyBaseUrl(): string {
  // API_URL (backend env var), NOT NEXT_PUBLIC_API_URL — that prefix is a
  // Next.js build-time convention and may be undefined in a plain Node process.
  const apiUrl = process.env.API_URL || process.env.NEXT_PUBLIC_API_URL;
  if (apiUrl) {
    const base = ensureAbsoluteHttps(apiUrl.replace(/\/api\/?$/, ''));
    return `${base}/api/files`;
  }
  if (PUBLIC_URL) return ensureAbsoluteHttps(PUBLIC_URL);
  // Dev fallback only — in production, silently returning a localhost URL
  // produces broken image links for every uploaded file. Fail loudly so the
  // misconfiguration is caught at first upload instead of after launch.
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'Upload service misconfigured: set NEXT_PUBLIC_API_URL, API_URL, or R2_PUBLIC_URL in production'
    );
  }
  return 'http://localhost:3001/api/files';
}

/**
 * The URL stored for an object.
 *
 * Public objects get their CDN URL (`https://media.propgrouplb.com/<key>`):
 * absolute, says which bucket it lives in, and served from Cloudflare's edge
 * without a hop through this backend. They used to be stored as proxy URLs on
 * the API host, which tied every stored link to that hostname.
 *
 * Private objects get a proxy URL — the proxy is the only way to read them.
 * Without R2_PUBLIC_URL everything falls back to the proxy, as before.
 */
export function urlForKey(key: string): string {
  if (!isPrivateKey(key) && PUBLIC_URL) return `${ensureAbsoluteHttps(PUBLIC_URL)}/${key}`;
  return `${proxyBaseUrl()}/${key}`;
}

/**
 * Sanitize a string for use in file paths (slug-like)
 */
export function sanitizeForPath(str: string): string {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 60);
}

/** What a property's media folder is named after. */
export interface MediaOwner {
  id: string;
  ref: string | null;
  slug: string | null;
  title: string;
}

/**
 * One folder per property, named `<reference code>_<slug>`:
 * `properties/PG-1042_sea-view-flat-jbeil`.
 *
 * The reference code never changes, so the folder can always be found from
 * the admin even after the property is renamed (the slug part then goes
 * stale; that is cosmetic). It used to be the slug — or the title typed so
 * far — alone, which is how one property ended up in several folders.
 */
export function propertyFolder(owner: MediaOwner): string {
  const code = owner.ref || owner.id;
  const name = sanitizeForPath(owner.slug || owner.title) || 'property';
  return `properties/${code}_${name}`;
}

/** Upload folders that hold property media. */
const PROPERTY_FOLDERS = new Set(['properties', 'buildings', 'units', 'videos', 'documents']);
/** Upload folders that hold this site's own chrome. */
const SITE_FOLDERS = new Set(['branding', 'general', 'users']);

/** Sub-folder inside a property folder, by what is being uploaded. */
function propertySubfolder(folder: string, documentType?: string): string {
  if (folder === 'videos') return 'videos';
  if (folder === 'units') return 'unit-photos';
  if (folder === 'documents') return `documents/${sanitizeForPath(documentType || 'other') || 'other'}`;
  return 'photos';
}

/** Where a property upload goes while its property does not exist yet. */
export const STAGING_PREFIX = 'properties/_staging/';

/**
 * Upload a file buffer to Cloudflare R2.
 *
 * Key layout (one shape per kind of file):
 *
 *   properties/<PG-ref>_<slug>/photos/<file>            property photos
 *   properties/<PG-ref>_<slug>/unit-photos/<file>       unit photos
 *   properties/<PG-ref>_<slug>/videos/<file>            videos
 *   properties/<PG-ref>_<slug>/documents/<type>/<file>  documents
 *   properties/_staging/<yyyy-mm>/<kind>/<file>         uploaded on a property
 *                                                       that isn't saved yet;
 *                                                       moved into its folder on
 *                                                       save (utils/media-layout.ts)
 *   site/propgrouplb/<branding|general|users>/<file>    site chrome
 *   submissions/<yyyy-mm>/<file>                        owner submissions
 *   <folder>/<file>                                     anything else
 *
 * <file> is `<timestamp>-<name>-<shortid>.<ext>`.
 */
export async function uploadFile(
  buffer: Buffer,
  originalName: string,
  contentType: string,
  folder: string,
  options?: {
    /** The property this file belongs to. Resolve it with resolveMediaOwner(). */
    owner?: MediaOwner | null;
    documentType?: string;
    customName?: string;
  }
): Promise<{ url: string; key: string }> {
  const ext = path.extname(originalName).toLowerCase();
  const baseName =
    (options?.customName
      ? sanitizeForPath(options.customName)
      : sanitizeForPath(path.basename(originalName, ext))) || 'file';
  const fileName = `${Date.now()}-${baseName}-${randomUUID().substring(0, 8)}${ext}`;
  const month = new Date().toISOString().slice(0, 7);

  let key: string;
  if (PROPERTY_FOLDERS.has(folder)) {
    const sub = propertySubfolder(folder, options?.documentType);
    key = options?.owner
      ? `${propertyFolder(options.owner)}/${sub}/${fileName}`
      : `${STAGING_PREFIX}${month}/${sub}/${fileName}`;
  } else if (SITE_FOLDERS.has(folder)) {
    key = `site/propgrouplb/${folder}/${fileName}`;
  } else if (folder === 'submissions') {
    key = `submissions/${month}/${fileName}`;
  } else {
    key = `${sanitizeForPath(folder) || 'general'}/${fileName}`;
  }

  // Sanitize filename for Content-Disposition to avoid R2 signature issues with special chars
  const safeFilename = path.basename(originalName).replace(/[^\w.\-]/g, '_');

  // Downscale + recompress images before they ever hit R2 (no-op for PDFs/docs).
  const body = await processImageBuffer(buffer, contentType);

  await s3Client.send(
    new PutObjectCommand({
      Bucket: bucketForWrite(key),
      Key: key,
      Body: body,
      ContentType: contentType,
      ContentDisposition: `inline; filename="${safeFilename}"`,
      CacheControl: isPrivateKey(key) ? 'private, max-age=3600' : 'public, max-age=31536000, immutable',
    })
  );

  return { url: urlForKey(key), key };
}

/**
 * Upload a buffer to an exact, caller-chosen key. For files whose place in the
 * bucket is decided by what they belong to (a chat thread) rather than by an
 * upload folder.
 */
export async function uploadFileAtKey(
  buffer: Buffer,
  key: string,
  contentType: string
): Promise<{ url: string; key: string }> {
  await s3Client.send(
    new PutObjectCommand({
      Bucket: bucketForWrite(key),
      Key: key,
      Body: buffer,
      ContentType: contentType,
      CacheControl: isPrivateKey(key) ? 'private, max-age=3600' : 'public, max-age=31536000, immutable',
    })
  );
  return { url: urlForKey(key), key };
}

/**
 * Copy an object to a new key, server-side (no download). Reads the source
 * from whichever bucket holds it; writes the destination to the bucket its key
 * belongs in. Returns false if the source doesn't exist.
 */
export async function copyObject(srcKey: string, destKey: string): Promise<boolean> {
  for (const bucket of bucketsForRead(srcKey)) {
    if (!(await existsIn(bucket, srcKey))) continue;
    await s3Client.send(
      new CopyObjectCommand({
        Bucket: bucketForWrite(destKey),
        Key: destKey,
        CopySource: encodeURI(`${bucket}/${srcKey}`),
        CacheControl: isPrivateKey(destKey) ? 'private, max-age=3600' : 'public, max-age=31536000, immutable',
        MetadataDirective: 'REPLACE',
        ...(await sourceHeaders(bucket, srcKey)),
      })
    );
    return true;
  }
  return false;
}

/** Content type/disposition of an object, carried over when MetadataDirective is REPLACE. */
async function sourceHeaders(bucket: string, key: string) {
  const head = await s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  return {
    ...(head.ContentType ? { ContentType: head.ContentType } : {}),
    ...(head.ContentDisposition ? { ContentDisposition: head.ContentDisposition } : {}),
  };
}

async function existsIn(bucket: string, key: string): Promise<boolean> {
  try {
    await s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Move a private key that is still in the public bucket into the private one,
 * then delete the public copy. Returns 'moved', 'already' (not in the public
 * bucket), or 'no-private-bucket' (nothing to move it to; left alone).
 */
export async function movePublicToPrivate(key: string): Promise<'moved' | 'already' | 'no-private-bucket'> {
  if (!PRIVATE_BUCKET_NAME || !isPrivateKey(key)) return 'no-private-bucket';
  if (!(await existsIn(BUCKET_NAME, key))) return 'already';
  if (!(await existsIn(PRIVATE_BUCKET_NAME, key))) {
    await s3Client.send(
      new CopyObjectCommand({
        Bucket: PRIVATE_BUCKET_NAME,
        Key: key,
        CopySource: encodeURI(`${BUCKET_NAME}/${key}`),
        CacheControl: 'private, max-age=3600',
        MetadataDirective: 'REPLACE',
        ...(await sourceHeaders(BUCKET_NAME, key)),
      })
    );
    // Never delete the public copy unless the private one is really there.
    if (!(await existsIn(PRIVATE_BUCKET_NAME, key))) throw new Error(`Copy of ${key} to the private bucket did not land`);
  }
  await s3Client.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
  return 'moved';
}

/**
 * Delete a file from every bucket it may live in (a delete of a missing key
 * is not an error in R2).
 */
export async function deleteFile(key: string): Promise<void> {
  for (const bucket of bucketsForRead(key)) {
    await s3Client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  }
}

/**
 * Generate a signed URL for reading an object (valid for 1 hour)
 */
export async function getSignedFileUrl(key: string, expiresIn = 3600): Promise<string> {
  const buckets = bucketsForRead(key);
  let bucket = buckets[0];
  for (const b of buckets) {
    if (await existsIn(b, key)) {
      bucket = b;
      break;
    }
  }
  return getSignedUrl(s3Client, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn });
}

/**
 * Get the file stream from R2 for proxying.
 * Accepts an optional Range header (e.g. "bytes=0-1023") so the proxy
 * can forward byte-range requests — required for video seeking and
 * PDF byte-range loading in the browser.
 *
 * The result carries `servedFrom`, the bucket that held the object.
 */
export async function getFileStream(key: string, range?: string) {
  const buckets = bucketsForRead(key);
  let lastError: unknown;
  for (const bucket of buckets) {
    try {
      const result = await s3Client.send(
        new GetObjectCommand({ Bucket: bucket, Key: key, ...(range ? { Range: range } : {}) })
      );
      return Object.assign(result, { servedFrom: bucket });
    } catch (err: any) {
      lastError = err;
      const missing = err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404;
      if (!missing) throw err;
    }
  }
  throw lastError;
}

/**
 * Check if a file exists in R2
 */
export async function fileExists(key: string): Promise<boolean> {
  for (const bucket of bucketsForRead(key)) {
    if (await existsIn(bucket, key)) return true;
  }
  return false;
}

/**
 * Extract the R2 key from a full public URL or a proxied URL.
 * Returns null for external URLs (e.g. unsplash) that are not stored in R2.
 */
export function extractKeyFromUrl(url: string): string | null {
  // Handle R2 public URL / custom domain (https://media.propgrouplb.com/<key>)
  if (PUBLIC_URL) {
    const base = ensureAbsoluteHttps(PUBLIC_URL);
    if (url.startsWith(`${base}/`)) return url.slice(base.length + 1);
  }
  // Also handle custom domain if R2_PUBLIC_URL wasn't set at delete time
  // but the URL was stored with the custom domain
  const customDomainMatch = url.match(/^https:\/\/media\.propgrouplb\.com\/(.+)$/);
  if (customDomainMatch) return customDomainMatch[1];
  // Handle proxy URL format: …/api/files/<key>
  const proxyMatch = url.match(/\/api\/files\/(.+)$/);
  if (proxyMatch) return proxyMatch[1];
  // Handle raw R2 key format (no URL prefix, just path like "buildings/...")
  if (!url.startsWith('http') && !url.startsWith('/')) {
    return url;
  }
  return null;
}
