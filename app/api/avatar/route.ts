import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireUser } from '@/lib/key';
import {
  isAllowedImageMime,
  MAX_IMAGE_BYTES,
  mimeFromStorageKey,
  newStorageKey,
  storagePath,
  uploadsDir,
} from '@/lib/uploads';
import { mkdir, readFile, unlink, writeFile } from 'fs/promises';
import path from 'path';

// /api/avatar — the reader's avatar (issue #67).
//
//   GET /api/avatar   serves the stored avatar (404 when none is set)
//   PUT /api/avatar   multipart { avatar: file } — replaces the avatar
//
// The file lives on the same uploads volume as post images (issue #65);
// User.image stores only the storageKey. Serving goes through the DB row +
// a path-confined read — the key is never used as a raw path.

class ValidationError extends Error {}

const KEY_RE = /^[A-Za-z0-9._-]+$/;

export async function GET(_req: NextRequest) {
  const user = await requireUser(_req);
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  }
  const key = user.image;
  if (!key || !KEY_RE.test(key)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  const mime = mimeFromStorageKey(key);
  if (!mime) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  let buf: Buffer;
  try {
    buf = await readFile(storagePath(key));
  } catch {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  return new NextResponse(buf, {
    status: 200,
    headers: {
      'Content-Type': mime,
      'Content-Length': String(buf.byteLength),
      'Cache-Control': 'private, max-age=3600',
    },
  });
}

export async function PUT(req: NextRequest) {
  const user = await requireUser(req);
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json(
      { error: 'multipart/form-data body required' },
      { status: 400 }
    );
  }
  const v = form.get('avatar');
  if (
    typeof v !== 'object' ||
    v === null ||
    typeof (v as { type?: unknown }).type !== 'string' ||
    typeof (v as { size?: unknown }).size !== 'number' ||
    typeof (v as { arrayBuffer?: unknown }).arrayBuffer !== 'function'
  ) {
    return NextResponse.json({ error: 'avatar file is required' }, { status: 400 });
  }
  const file = v as unknown as {
    type: string;
    size: number;
    arrayBuffer(): Promise<ArrayBuffer>;
  };

  const mime = (file.type || '').toLowerCase();
  if (!isAllowedImageMime(mime)) {
    return NextResponse.json({ error: 'unsupported image type' }, { status: 400 });
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return NextResponse.json(
      { error: 'image too large (max 10 MiB)' },
      { status: 400 }
    );
  }

  // Save the new file BEFORE touching the DB; on any failure remove the
  // partially-written file (same stance as the post-images path, #65).
  const dir = uploadsDir();
  const storageKey = newStorageKey(mime);
  try {
    await mkdir(dir, { recursive: true });
    const buf = Buffer.from(await file.arrayBuffer());
    if (buf.byteLength > MAX_IMAGE_BYTES) {
      throw new ValidationError('image too large (max 10 MiB)');
    }
    await writeFile(path.join(dir, storageKey), buf);
  } catch (e) {
    await unlink(path.join(dir, storageKey)).catch(() => {});
    return NextResponse.json(
      { error: e instanceof ValidationError ? e.message : 'could not save avatar' },
      { status: 400 }
    );
  }

  try {
    await prisma.user.update({
      where: { id: user.id },
      data: { image: storageKey },
    });
  } catch {
    await unlink(path.join(dir, storageKey)).catch(() => {});
    return NextResponse.json({ error: 'could not update avatar' }, { status: 500 });
  }

  // The previous avatar file is orphaned by the DB update — remove it
  // best-effort (a missing old file is fine; the new one is committed).
  if (user.image && user.image !== storageKey) {
    await unlink(path.join(dir, user.image)).catch(() => {});
  }

  return NextResponse.json({ url: '/api/avatar' });
}
