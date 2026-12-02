// Server-side auth core for the locally-generated private key scheme.
//
// - The key is created on the client (browser crypto) and never stored
//   in plaintext anywhere: the server keeps only sha256(key) in the DB.
// - Unlocking (POST /api/auth/login) mints an HttpOnly cookie carrying
//   an HMAC-signed session token, so server components/routes can
//   authenticate without the raw key.
// - API routes also accept `Authorization: Bearer <key>` as a fallback.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { cookies } from 'next/headers';
import type { NextRequest } from 'next/server';
import { prisma } from './prisma';

export const AUTH_COOKIE = 'nn_auth';
export const SESSION_MAX_AGE = 60 * 60 * 24 * 30; // 30 days

// Session signing secret.
//
// Security: sessions are stateless HMAC-signed tokens (see signSession /
// verifySession) with no server-side store and no revocation. The signing
// secret is therefore the ONLY thing standing between an attacker and
// minting a valid session cookie.
//
// There used to be a hardcoded insecure default here that kept the app
// working with zero config. That default was committed to a public repo,
// so anyone could read it and forge session cookies for any user — the
// "convenience" was an account-takeover hole. We no longer fall back to a
// shared constant: in production we refuse to run without an explicit
// secret, and in non-production we derive a per-process secret (still
// unique, still not a known constant) so local/dev keeps working with zero
// config while never shipping the same guessable value.
function sessionSecret(): string {
  const fromEnv = process.env.NN_SESSION_SECRET;
  if (fromEnv && fromEnv.trim()) {
    return fromEnv;
  }
  if (process.env.NODE_ENV === 'production') {
    // Fail closed: an unconfigured production instance would otherwise let
    // anyone forge sessions. Crash loudly at the first authenticated call
    // (boot path in practice) rather than silently running insecurely.
    throw new Error(
      'NN_SESSION_SECRET is not set. Refusing to run: session cookies are ' +
        'HMAC-signed with this secret, and without it the instance is ' +
        'trivially forgeable. Set NN_SESSION_SECRET to a random string of ' +
        '32+ characters (e.g. `openssl rand -hex 32`) and restart.'
    );
  }
  // Non-production: per-process random secret. Changes on every restart,
  // which invalidates in-flight dev sessions — acceptable for local use,
  // and strictly safer than a committed constant.
  return randomSessionSecret();
}

let _devSecret: string | null = null;
function randomSessionSecret(): string {
  if (!_devSecret) {
    _devSecret = `dev-${randomBytes(32).toString('base64url')}`;
  }
  return _devSecret;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function signSession(userId: string, apiKeyId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ u: userId, k: apiKeyId, exp: Date.now() + SESSION_MAX_AGE * 1000 })
  ).toString('base64url');
  const sig = createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySession(token: string): { userId: string; apiKeyId: string } | null {
  const idx = token.lastIndexOf('.');
  if (idx === -1) return null;
  const payload = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expected = createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof data.u !== 'string' || typeof data.k !== 'string') return null;
    if (typeof data.exp !== 'number' || data.exp < Date.now()) return null;
    return { userId: data.u, apiKeyId: data.k };
  } catch {
    return null;
  }
}

// Shape safe to ship to the client.
export type PublicUser = {
  id: string;
  name: string | null;
  age: number | null;
  bio: string | null;
  image: string | null;
};

export function publicUser(u: {
  id: string;
  name: string | null;
  age: number | null;
  bio: string | null;
  image: string | null;
}): PublicUser {
  return { id: u.id, name: u.name, age: u.age, bio: u.bio, image: u.image };
}

// Server components + route handlers: resolve the signed cookie to a User.
export async function getCurrentUser() {
  const token = cookies().get(AUTH_COOKIE)?.value;
  if (!token) return null;
  const sess = verifySession(token);
  if (!sess) return null;
  const apiKey = await prisma.apiKey.findUnique({ where: { id: sess.apiKeyId } });
  if (!apiKey) return null;
  const user = await prisma.user.findUnique({ where: { id: apiKey.userId } });
  return user;
}

// Route handlers: cookie session first, then an explicit Bearer key.
export async function apiKeyFromRequest(req: NextRequest) {
  const token = cookies().get(AUTH_COOKIE)?.value;
  const sess = token ? verifySession(token) : null;
  if (sess) {
    const apiKey = await prisma.apiKey.findUnique({ where: { id: sess.apiKeyId } });
    if (apiKey) return apiKey;
  }
  const header = req.headers.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (match) {
    const apiKey = await prisma.apiKey.findFirst({
      where: { keyHash: sha256Hex(match[1].trim()) },
    });
    if (apiKey) return apiKey;
  }
  return null;
}

// Returns the User for this request, or null (callers respond 401).
export async function requireUser(req: NextRequest) {
  const apiKey = await apiKeyFromRequest(req);
  if (!apiKey) return null;
  return prisma.user.findUnique({ where: { id: apiKey.userId } });
}
