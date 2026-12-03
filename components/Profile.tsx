'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import MyPostCard from './MyPostCard';
import type { PostDto } from './PostComposer';

/**
 * /profile — the reader's own page (issue #67, M2 posting core).
 *
 * Shows the user's posts (newest first, sanitized markdown, images inline
 * via the shared MyPostCard) plus an editable bio and avatar. Bio and
 * avatar edits hit PATCH /api/profile and PUT /api/avatar and persist to
 * the User row; both are re-read from the DB on every page load (the
 * server page passes the current values as initial props).
 */

// Client-side mirrors of the server limits (PATCH /api/profile,
// PUT /api/avatar) so the user gets feedback before the round trip.
const MAX_BIO_LENGTH = 500;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
];

type Props = {
  /** Current bio from the DB (server-read on page load). */
  initialBio: string;
  /** Whether the DB row has an avatar storage key (server-read). */
  hasAvatar: boolean;
};

export default function Profile({ initialBio, hasAvatar: initialHasAvatar }: Props) {
  const [posts, setPosts] = useState<PostDto[]>([]);
  const [postsLoaded, setPostsLoaded] = useState(false);

  const [bio, setBio] = useState(initialBio);
  const [bioBusy, setBioBusy] = useState(false);
  const [bioSaved, setBioSaved] = useState(false);

  const [hasAvatar, setHasAvatar] = useState(initialHasAvatar);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);

  const bioDirty = bio.trim() !== initialBio.trim();

  // Load the user's posts once on mount (newest first, cap 100 — the
  // posts API's own limit). A failure leaves the list empty rather than
  // blocking the profile edits.
  const loadPosts = useCallback(async () => {
    try {
      const res = await fetch('/api/posts?limit=100', { method: 'GET' });
      if (res.status === 401) {
        setPostsLoaded(true);
        return;
      }
      const data = (await res.json().catch(() => null)) as
        | { posts?: PostDto[] }
        | null;
      if (data && Array.isArray(data.posts)) setPosts(data.posts);
    } catch {
      // Best-effort — the edits below don't depend on the post list.
    } finally {
      setPostsLoaded(true);
    }
  }, []);

  useEffect(() => {
    loadPosts();
  }, [loadPosts]);

  // Baseline for dirty-tracking: the last value the SERVER saved (starts
  // at the page-load value, re-based on each successful save) — comparing
  // against `initialBio` directly would leave the Save button stuck after
  // the first edit-save cycle.
  const [savedBio, setSavedBio] = useState(initialBio);
  const dirty = bio.trim() !== savedBio.trim();

  const saveBio = async () => {
    if (bioBusy) return;
    setBioBusy(true);
    setError(null);
    setBioSaved(false);
    try {
      const res = await fetch('/api/profile', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bio }),
      });
      const data = (await res.json().catch(() => null)) as
        | { bio?: string | null; error?: string }
        | null;
      if (!res.ok || !data) {
        setError(data?.error || `Could not save bio (HTTP ${res.status}).`);
        return;
      }
      // Server stored it — rebase the dirty baseline on the value it kept
      // (it trims and nulls empties).
      setSavedBio(data.bio ?? '');
      setBioSaved(true);
    } finally {
      setBioBusy(false);
    }
  };

  const uploadAvatar = async (file: File) => {
    if (avatarBusy) return;
    if (file.size > MAX_IMAGE_BYTES) {
      setError('That image is larger than 10 MB.');
      return;
    }
    if (file.type && !ALLOWED_MIME.includes(file.type)) {
      setError('That file type is not supported (use PNG, JPEG, WebP, GIF, or AVIF).');
      return;
    }
    setAvatarBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.append('avatar', file);
      const res = await fetch('/api/avatar', { method: 'PUT', body: form });
      const data = (await res.json().catch(() => null)) as
        | { url?: string; error?: string }
        | null;
      if (!res.ok || !data?.url) {
        setError(data?.error || `Could not upload avatar (HTTP ${res.status}).`);
        return;
      }
      setHasAvatar(true);
    } catch {
      setError('Could not upload avatar — check your connection and try again.');
    } finally {
      setAvatarBusy(false);
    }
  };

  return (
    <div className="nn-bg min-h-[70vh]">
      <div className="mx-auto max-w-3xl px-4 py-6 sm:py-8">
        <h1 className="nn-text text-2xl font-bold tracking-tight sm:text-3xl">
          Profile
        </h1>

        {/* Identity card: avatar + bio (both editable in place, issue #67). */}
        <div className="nn-card mt-5 p-5">
          <div className="flex items-center gap-4">
            <div className="flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-full border border-nn-border bg-nn-surface-2">
              {hasAvatar ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src="/api/avatar"
                  alt="Your avatar"
                  className="h-full w-full object-cover"
                />
              ) : (
                <svg
                  width="34"
                  height="34"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="nn-mut"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="8" r="4" />
                  <path d="M4 21c0-4 3.6-6 8-6s8 2 8 6" />
                </svg>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <p className="nn-text text-sm font-semibold">This device</p>
              <p className="nn-mut mt-0.5 text-xs">
                Bio and avatar are stored on this reader’s database.
              </p>
            </div>
            <input
              ref={avatarInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void uploadAvatar(f);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              className="nn-btn nn-btn-ghost !px-3 !py-1.5 !text-xs disabled:cursor-not-allowed"
              onClick={() => avatarInputRef.current?.click()}
              disabled={avatarBusy}
            >
              {avatarBusy ? 'Uploading…' : hasAvatar ? 'Change photo' : 'Add photo'}
            </button>
          </div>

          <div className="mt-5">
            <label
              htmlFor="bio"
              className="nn-text text-sm font-semibold"
            >
              Bio
            </label>
            <textarea
              id="bio"
              value={bio}
              onChange={(e) => {
                setBio(e.target.value);
                setBioSaved(false);
                if (error) setError(null);
              }}
              placeholder="Tell people a little about yourself…"
              rows={3}
              className="nn-input mt-1.5 resize-y"
            />
            <div className="mt-2 flex items-center gap-3">
              <button
                type="button"
                className="nn-btn nn-btn-primary !px-4 !py-1.5 !text-xs disabled:cursor-not-allowed"
                onClick={() => void saveBio()}
                disabled={!dirty || bioBusy || bio.length > MAX_BIO_LENGTH}
              >
                {bioBusy ? 'Saving…' : 'Save bio'}
              </button>
              {bioSaved && <span className="nn-mut text-xs">Saved.</span>}
              <span className="nn-mut ml-auto text-xs">
                {bio.length}/{MAX_BIO_LENGTH}
              </span>
            </div>
          </div>

          {error && (
            <p
              role="alert"
              className="mt-4 rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-300"
            >
              {error}
            </p>
          )}
        </div>

        {/* The user's posts (newest first, sanitized markdown + images). */}
        <div className="mt-8">
          <h2 className="nn-mut text-sm font-semibold uppercase tracking-wide">
            Posts{postsLoaded && posts.length > 0 ? ` (${posts.length})` : ''}
          </h2>
          <div className="mt-3 space-y-3">
            {!postsLoaded && <p className="nn-mut text-sm">Loading posts…</p>}
            {postsLoaded && posts.length === 0 && (
              <p className="nn-surface-2 nn-border rounded-lg px-4 py-6 text-center text-sm">
                <span className="nn-mut">
                  No posts yet — hit the + button in the top nav to write one.
                </span>
              </p>
            )}
            {posts.map((post) => (
              <MyPostCard key={post.id} post={post} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
