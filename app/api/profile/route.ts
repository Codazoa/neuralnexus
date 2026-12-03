import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireUser } from '@/lib/key';

// /api/profile — edit this reader's profile (issue #67).
//
//   PATCH /api/profile   JSON { bio } -> { bio }
//
// The bio is the only field edited here; the avatar has its own endpoint
// (PUT /api/avatar, multipart — file uploads don't belong in JSON).
// Errors are generic, matching the rest of the API (issue #62 posture).

/** Hard cap on bio length (keeps the profile page + cards sane). */
const MAX_BIO_LENGTH = 500;

export async function PATCH(req: NextRequest) {
  const user = await requireUser(req);
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'JSON body required' }, { status: 400 });
  }
  if (typeof body !== 'object' || body === null || !('bio' in body)) {
    return NextResponse.json({ error: 'bio is required' }, { status: 400 });
  }
  if (typeof (body as { bio?: unknown }).bio !== 'string') {
    return NextResponse.json({ error: 'bio must be a string' }, { status: 400 });
  }
  const bio = (body as { bio: string }).bio.trim();
  if (bio.length > MAX_BIO_LENGTH) {
    return NextResponse.json(
      { error: `bio is too long (max ${MAX_BIO_LENGTH} characters)` },
      { status: 400 }
    );
  }

  try {
    await prisma.user.update({
      where: { id: user.id },
      data: { bio: bio || null },
    });
    return NextResponse.json({ bio: bio || null });
  } catch {
    return NextResponse.json({ error: 'could not update profile' }, { status: 500 });
  }
}
