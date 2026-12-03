// Local upload storage for post images (issue #65, M2 posting core).
//
// Bytes live as **files** under <db-dir>/uploads — /data/uploads in Docker,
// <repo>/data/uploads in local dev — so the volume that holds the SQLite DB
// also holds the blobs (see PostImage comment in prisma/schema.prisma).
//
// The storageKey is a random filename generated here; it is never derived
// from user input, so a stored key cannot carry a path traversal.
import path from 'path';
import crypto from 'crypto';

export const IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
] as const;

export type ImageMime = (typeof IMAGE_MIME_TYPES)[number];

/** Per-image size cap (bytes). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
/** Cap on images per post. */
export const MAX_IMAGES_PER_POST = 10;

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

export function isAllowedImageMime(mime: string): mime is ImageMime {
  return (IMAGE_MIME_TYPES as readonly string[]).includes(mime.toLowerCase());
}

function mimeExtension(mime: string): string {
  return MIME_EXT[mime.toLowerCase()] ?? 'bin';
}

/**
 * <db-dir>/uploads. Derived from DATABASE_URL so the uploads dir always sits
 * next to the SQLite file: file:/data/dev.db -> /data/uploads (Docker),
 * file:/home/.../data/dev.db -> /home/.../data/uploads (local dev).
 */
export function uploadsDir(): string {
  const url = (process.env.DATABASE_URL || '').trim();
  const m = /^file:(.+)$/.exec(url);
  if (m && m[1] && !m[1].startsWith(':memory:')) {
    return path.join(path.dirname(path.resolve(m[1])), 'uploads');
  }
  return path.join(process.cwd(), 'data', 'uploads');
}

/** Random unique storage filename (hex + real extension). */
export function newStorageKey(mime: string): string {
  return `${crypto.randomBytes(16).toString('hex')}.${mimeExtension(mime)}`;
}

/**
 * MIME type for a storageKey, from its generated extension (issue #67:
 * serving the user avatar, whose row stores only the key). Null when the
 * extension is not one we would have generated (foreign/corrupt key).
 */
export function mimeFromStorageKey(key: string): string | null {
  const ext = path.extname(key).slice(1).toLowerCase();
  for (const [mime, e] of Object.entries(MIME_EXT)) {
    if (e === ext) return mime;
  }
  return null;
}

/**
 * Absolute path for a storageKey, confined to the uploads dir.
 * Throws on anything that would escape it (corrupt/foreign row).
 */
export function storagePath(storageKey: string): string {
  const dir = path.resolve(uploadsDir());
  const p = path.resolve(dir, storageKey);
  if (p !== dir && !p.startsWith(dir + path.sep)) {
    throw new Error('invalid storage key');
  }
  return p;
}
