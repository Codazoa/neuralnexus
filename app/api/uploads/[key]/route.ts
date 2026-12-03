import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireUser } from '@/lib/key';
import { storagePath } from '@/lib/uploads';
import { readFile } from 'fs/promises';

// GET /api/uploads/<key> — serve a stored post image (issue #65).
//
// Auth via requireUser, then the key must resolve to a PostImage row
// belonging to the requesting user's own posts — otherwise 404 (no IDOR,
// no existence leak for other users' keys). The key is looked up in the DB
// (never used as a raw path) and the resolved file path is re-checked
// against the uploads dir as defense in depth.

const KEY_RE = /^[A-Za-z0-9._-]+$/;

export async function GET(_req: NextRequest, { params }: { params: { key: string } }) {
  const user = await requireUser(_req);
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  }

  const key = String(params.key ?? '');
  if (!KEY_RE.test(key) || key.includes('..')) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const img = await prisma.postImage.findUnique({
    where: { storageKey: key },
    include: { post: { select: { userId: true } } },
  });
  if (!img || img.post.userId !== user.id) {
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
      'Content-Type': img.mimeType,
      'Content-Length': String(buf.byteLength),
      'Cache-Control': 'private, max-age=3600',
    },
  });
}
