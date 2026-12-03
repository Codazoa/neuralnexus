import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireUser } from '@/lib/key';
import {
  isAllowedImageMime,
  MAX_IMAGES_PER_POST,
  newStorageKey,
  uploadsDir,
} from '@/lib/uploads';
import { mkdir, writeFile, unlink } from 'fs/promises';
import path from 'path';

// /api/posts — user-authored posts CRUD (issue #65, M2 posting core).
//
//   POST   /api/posts               multipart: bodyMarkdown, visibility?, images[]
//   GET    /api/posts?limit&before  newest-first, createdAt cursor pagination
//   PATCH  /api/posts?postId=       edit bodyMarkdown and/or visibility
//   DELETE /api/posts?postId=       delete post + image rows + image files
//
// All routes auth via the local device-key scheme (requireUser). Images are
// stored as files under <db-dir>/uploads (lib/uploads.ts); the DB holds index
// rows only. Non-owner access to another user's post or upload key is 404
// (no existence leak). Errors are generic — no stack traces or paths.

const DEFAULT_PAGE = 50;
const MAX_PAGE = 100;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB per image

/** Validation failure with a client-safe message. */
class ValidationError extends Error {}

type ImageRow = {
  id: string;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  sortOrder: number;
};

type PostRow = {
  id: string;
  bodyMarkdown: string;
  visibility: string;
  createdAt: Date;
  updatedAt: Date;
  images: ImageRow[];
};

/** Shape shipped to the client (dates as ISO strings, stable image order). */
function postDto(p: PostRow) {
  return {
    id: p.id,
    bodyMarkdown: p.bodyMarkdown,
    visibility: p.visibility,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
    images: [...p.images]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((i) => ({
        id: i.id,
        storageKey: i.storageKey,
        mimeType: i.mimeType,
        sizeBytes: i.sizeBytes,
        url: `/api/uploads/${i.storageKey}`,
      })),
  };
}

const POST_INCLUDE = { images: { orderBy: { sortOrder: 'asc' } as const } };

export async function POST(req: NextRequest) {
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

  const bodyMarkdown =
    typeof form.get('bodyMarkdown') === 'string'
      ? (form.get('bodyMarkdown') as string).trim()
      : '';
  if (!bodyMarkdown) {
    return NextResponse.json({ error: 'bodyMarkdown is required' }, { status: 400 });
  }

  let visibility = 'public';
  const rawVis = form.get('visibility');
  if (typeof rawVis === 'string' && rawVis.trim()) {
    visibility = rawVis.trim();
    if (visibility !== 'public' && visibility !== 'locked') {
      return NextResponse.json(
        { error: 'visibility must be "public" or "locked"' },
        { status: 400 }
      );
    }
  }

  // Collect file entries (duck-typed: undici's File vs DOM lib typings).
  const files: Array<{ type: string; size: number; arrayBuffer(): Promise<ArrayBuffer> }> =
    [];
  for (const v of form.getAll('images')) {
    if (
      typeof v === 'object' &&
      v !== null &&
      typeof (v as { type?: unknown }).type === 'string' &&
      typeof (v as { size?: unknown }).size === 'number' &&
      typeof (v as { arrayBuffer?: unknown }).arrayBuffer === 'function'
    ) {
      files.push(v as unknown as (typeof files)[number]);
    }
  }
  if (files.length > MAX_IMAGES_PER_POST) {
    return NextResponse.json(
      { error: `too many images (max ${MAX_IMAGES_PER_POST})` },
      { status: 400 }
    );
  }

  // Validate + persist every image BEFORE touching the DB; on any failure
  // remove the partially-written files and return 400.
  const dir = uploadsDir();
  const saved: Array<{ storageKey: string; mimeType: string; sizeBytes: number }> = [];
  try {
    await mkdir(dir, { recursive: true });
    for (const f of files) {
      const mime = (f.type || '').toLowerCase();
      if (!isAllowedImageMime(mime)) {
        throw new ValidationError('unsupported image type');
      }
      if (f.size > MAX_IMAGE_BYTES) {
        throw new ValidationError('image too large (max 10 MiB)');
      }
      const buf = Buffer.from(await f.arrayBuffer());
      if (buf.byteLength > MAX_IMAGE_BYTES) {
        throw new ValidationError('image too large (max 10 MiB)');
      }
      const storageKey = newStorageKey(mime);
      await writeFile(path.join(dir, storageKey), buf);
      saved.push({ storageKey, mimeType: mime, sizeBytes: buf.byteLength });
    }
  } catch (e) {
    for (const s of saved) await unlink(path.join(dir, s.storageKey)).catch(() => {});
    return NextResponse.json(
      { error: e instanceof ValidationError ? e.message : 'could not save images' },
      { status: 400 }
    );
  }

  // DB write; if it fails, the orphaned files are removed again.
  try {
    const post = await prisma.post.create({
      data: {
        userId: user.id,
        bodyMarkdown,
        visibility,
        images: {
          create: saved.map((s, i) => ({
            storageKey: s.storageKey,
            mimeType: s.mimeType,
            sizeBytes: s.sizeBytes,
            sortOrder: i,
          })),
        },
      },
      include: POST_INCLUDE,
    });
    return NextResponse.json({ post: postDto(post) }, { status: 201 });
  } catch {
    for (const s of saved) await unlink(path.join(dir, s.storageKey)).catch(() => {});
    return NextResponse.json({ error: 'could not create post' }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const user = await requireUser(req);
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  }

  const url = new URL(req.url);
  const limitRaw = Number(url.searchParams.get('limit') ?? DEFAULT_PAGE);
  const limit =
    Number.isInteger(limitRaw) && limitRaw > 0
      ? Math.min(limitRaw, MAX_PAGE)
      : DEFAULT_PAGE;

  const where: Record<string, unknown> = { userId: user.id };
  const beforeRaw = url.searchParams.get('before');
  if (beforeRaw !== null && beforeRaw !== '') {
    const d = new Date(beforeRaw);
    if (Number.isNaN(d.getTime())) {
      return NextResponse.json(
        { error: 'before must be an ISO timestamp' },
        { status: 400 }
      );
    }
    where.createdAt = { lt: d };
  }

  const posts = await prisma.post.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: limit,
    include: POST_INCLUDE,
  });

  // Cursor for the next page: oldest createdAt seen. null = no more (or the
  // last page). Millisecond ties at the boundary are possible in theory; a
  // personal feed doesn't create two posts in the same millisecond.
  const nextBefore =
    posts.length === limit
      ? posts[posts.length - 1].createdAt.toISOString()
      : null;

  return NextResponse.json({ posts: posts.map(postDto), nextBefore });
}

export async function PATCH(req: NextRequest) {
  const user = await requireUser(req);
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  }

  const postId = (new URL(req.url).searchParams.get('postId') || '').trim();
  if (!postId) {
    return NextResponse.json({ error: 'postId is required' }, { status: 400 });
  }

  const post = await prisma.post.findUnique({ where: { id: postId } });
  if (!post || post.userId !== user.id) {
    // 404 (not 403) so a non-owner can't probe which post ids exist.
    return NextResponse.json({ error: 'Post not found' }, { status: 404 });
  }

  const body = (await req.json().catch(() => null)) as
    | { bodyMarkdown?: unknown; visibility?: unknown }
    | null;
  if (!body) {
    return NextResponse.json({ error: 'JSON body required' }, { status: 400 });
  }

  const changes: { bodyMarkdown?: string; visibility?: string } = {};
  if (body.bodyMarkdown !== undefined) {
    const md = typeof body.bodyMarkdown === 'string' ? body.bodyMarkdown.trim() : '';
    if (!md) {
      return NextResponse.json(
        { error: 'bodyMarkdown cannot be empty' },
        { status: 400 }
      );
    }
    changes.bodyMarkdown = md;
  }
  if (body.visibility !== undefined) {
    if (body.visibility !== 'public' && body.visibility !== 'locked') {
      return NextResponse.json(
        { error: 'visibility must be "public" or "locked"' },
        { status: 400 }
      );
    }
    changes.visibility = body.visibility as string;
  }
  if (Object.keys(changes).length === 0) {
    return NextResponse.json(
      { error: 'nothing to update (send bodyMarkdown and/or visibility)' },
      { status: 400 }
    );
  }

  const updated = await prisma.post.update({
    where: { id: postId },
    data: changes,
    include: POST_INCLUDE,
  });
  return NextResponse.json({ post: postDto(updated) });
}

export async function DELETE(req: NextRequest) {
  const user = await requireUser(req);
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  }

  const postId = (new URL(req.url).searchParams.get('postId') || '').trim();
  if (!postId) {
    return NextResponse.json({ error: 'postId is required' }, { status: 400 });
  }

  const post = await prisma.post.findUnique({
    where: { id: postId },
    include: { images: true },
  });
  if (!post || post.userId !== user.id) {
    return NextResponse.json({ error: 'Post not found' }, { status: 404 });
  }

  try {
    // Cascade removes the PostImage rows; files are removed best-effort
    // afterwards (the DB row is the source of truth for serving).
    await prisma.post.delete({ where: { id: postId } });
    for (const img of post.images) {
      await unlink(path.join(uploadsDir(), img.storageKey)).catch(() => {});
    }
  } catch {
    return NextResponse.json({ error: 'could not delete post' }, { status: 500 });
  }

  return NextResponse.json({ deleted: true, postId });
}
