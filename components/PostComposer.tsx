'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * Post composer (issue #66, M2 posting core) — a phone-first sheet for
 * writing a post: markdown body, image attach (multiple, with preview
 * thumbnails + remove), a public/locked visibility toggle (default public),
 * and Post / Cancel.
 *
 * It posts multipart to the posts API (issue #65) and hands the created
 * post to `onPosted` — the reader (MyFeed) listens for the resulting
 * window event and shows the post in the feed immediately.
 */

/** Shape shipped by /api/posts (issue #65). */
export interface PostImageDto {
  id: string;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  /** Ready-made URL to serve the image: `/api/uploads/<key>`. */
  url: string;
}

export interface PostDto {
  id: string;
  bodyMarkdown: string;
  visibility: 'public' | 'locked';
  createdAt: string;
  updatedAt: string;
  images: PostImageDto[];
}

// Client-side mirrors of the server limits (issue #65): flag problems before
// upload so the user isn't waiting on a request only to get a 400.
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
];

interface Attached {
  file: File;
  preview: string; // object URL, revoked on remove/unmount
}

type Props = {
  onClose: () => void;
  /** Called with the created post once the API accepts it. */
  onPosted: (post: PostDto) => void;
};

export default function PostComposer({ onClose, onPosted }: Props) {
  const [body, setBody] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'locked'>('public');
  const [attached, setAttached] = useState<Attached[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Focus the body on open so the keyboard is ready (phone-first).
  useEffect(() => {
    bodyRef.current?.focus();
  }, []);

  // Escape closes the sheet (keyboard path for desktop).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Revoke object URLs when files are removed…
  const removeAttached = (index: number) => {
    setAttached((prev) => {
      const gone = prev[index];
      if (gone) URL.revokeObjectURL(gone.preview);
      return prev.filter((_, i) => i !== index);
    });
  };

  // …and on unmount (cancel or submit success).
  useEffect(() => {
    return () => {
      for (const a of attached) URL.revokeObjectURL(a.preview);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const addFiles = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    setError(null);
    setAttached((prev) => {
      const next = [...prev];
      for (const file of Array.from(list)) {
        if (next.length >= MAX_IMAGES) {
          setError(`Maximum ${MAX_IMAGES} images per post.`);
          break;
        }
        if (file.size > MAX_IMAGE_BYTES) {
          setError(`"${file.name}" is larger than 10 MB.`);
          continue;
        }
        // file.type can be '' for some images — let the server decide.
        if (file.type && !ALLOWED_MIME.includes(file.type)) {
          setError(`"${file.name}" is not a supported image type.`);
          continue;
        }
        next.push({ file, preview: URL.createObjectURL(file) });
      }
      return next;
    });
  };

  const canPost = body.trim().length > 0 && !busy;

  const submit = async () => {
    if (!canPost) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.append('bodyMarkdown', body);
      form.append('visibility', visibility);
      for (const a of attached) form.append('images', a.file);
      const res = await fetch('/api/posts', { method: 'POST', body: form });
      if (res.status === 401) {
        setError('Locked — sign in again to post.');
        setBusy(false);
        return;
      }
      const data = (await res.json().catch(() => null)) as
        | { post?: PostDto; error?: string }
        | null;
      if (!res.ok || !data?.post) {
        setError(data?.error || `Could not post (HTTP ${res.status}).`);
        setBusy(false);
        return;
      }
      // Success: hand the post to the reader and clear the composer.
      onPosted(data.post);
      setBody('');
      setVisibility('public');
      for (const a of attached) URL.revokeObjectURL(a.preview);
      setAttached([]);
      setBusy(false);
    } catch {
      setError('Could not post — check your connection and try again.');
      setBusy(false);
    }
  };

  const visibilityButton = (value: 'public' | 'locked', label: React.ReactNode) => (
    <button
      type="button"
      aria-pressed={visibility === value}
      className={
        'flex-1 rounded-md px-3 py-2 text-sm font-semibold transition-colors ' +
        (visibility === value
          ? 'nn-accent-soft'
          : 'nn-mut')
      }
      onClick={() => setVisibility(value)}
    >
      {label}
    </button>
  );

  return (
    <div
      className="fixed inset-0 z-50"
      role="dialog"
      aria-modal="true"
      aria-labelledby="post-composer-title"
    >
      {/* Backdrop — tap to close (phone-first). */}
      <div
        className="absolute inset-0 bg-black/50"
        onClick={busy ? undefined : onClose}
        aria-hidden="true"
      />

      {/* Sheet: full screen on phones, centered card from sm up. */}
      <div className="nn-surface nn-border absolute inset-x-0 top-0 bottom-0 flex flex-col sm:inset-x-auto sm:bottom-16 sm:top-16 sm:mx-auto sm:w-full sm:max-w-lg sm:rounded-2xl sm:shadow-2xl">
        <div className="flex items-center justify-between border-b border-nn-border px-4 py-3">
          <h2
            id="post-composer-title"
            className="nn-text text-lg font-bold"
          >
            New post
          </h2>
          <button
            type="button"
            className="nn-btn nn-btn-ghost !px-2.5 !py-2"
            onClick={onClose}
            disabled={busy}
            aria-label="Close composer"
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto px-4 py-4">
          <div>
            <textarea
              ref={bodyRef}
              value={body}
              onChange={(e) => {
                setBody(e.target.value);
                if (error) setError(null);
              }}
              placeholder="What's on your mind?"
              aria-label="Post body (markdown)"
              className="nn-input min-h-36 resize-y"
            />
            <p className="nn-mut mt-1.5 text-xs">
              Markdown supported — **bold**, *italic*, lists, # headings.
            </p>
          </div>

          <div>
            <div className="flex items-center justify-between">
              <span className="nn-text text-sm font-semibold">Images</span>
              {attached.length > 0 && (
                <span className="nn-mut text-xs">
                  {attached.length} of {MAX_IMAGES}
                </span>
              )}
            </div>
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
              multiple
              className="hidden"
              onChange={(e) => {
                addFiles(e.target.files);
                e.target.value = ''; // allow re-adding the same file
              }}
            />
            {attached.length > 0 && (
              <div className="mt-2 grid grid-cols-3 gap-2">
                {attached.map((a, i) => (
                  <div
                    key={a.preview}
                    className="relative aspect-square overflow-hidden rounded-lg border border-nn-border"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={a.preview}
                      alt={a.file.name}
                      className="h-full w-full object-cover"
                    />
                    <button
                      type="button"
                      onClick={() => removeAttached(i)}
                      aria-label={`Remove ${a.file.name}`}
                      className="absolute right-1 top-1 flex h-7 w-7 items-center justify-center rounded-full bg-black/60 text-white"
                    >
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.5"
                        strokeLinecap="round"
                        aria-hidden="true"
                      >
                        <path d="M18 6 6 18M6 6l12 12" />
                      </svg>
                    </button>
                  </div>
                ))}
              </div>
            )}
            {attached.length < MAX_IMAGES && (
              <button
                type="button"
                className="nn-btn nn-btn-ghost mt-2 w-full"
                onClick={() => fileRef.current?.click()}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="3" y="3" width="18" height="18" rx="2" />
                  <circle cx="8.5" cy="8.5" r="1.5" />
                  <path d="m21 15-5-5L5 21" />
                </svg>
                Add images
              </button>
            )}
          </div>

          <div>
            <span className="nn-text text-sm font-semibold">Visibility</span>
            <div className="nn-surface-2 nn-border mt-1.5 flex gap-1 rounded-lg p-1">
              {visibilityButton('public', 'Public')}
              {visibilityButton(
                'locked',
                <span className="flex items-center gap-1.5">
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <rect x="4" y="11" width="16" height="10" rx="2" />
                    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                  </svg>
                  Locked
                </span>
              )}
            </div>
            <p className="nn-mut mt-1.5 text-xs">
              {visibility === 'public'
                ? 'Anyone on this device can read it.'
                : 'Only you can read it.'}
            </p>
          </div>
        </div>

        <div className="space-y-3 border-t border-nn-border px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {error && (
            <p
              role="alert"
              className="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-300"
            >
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              className="nn-btn nn-btn-ghost flex-1"
              onClick={onClose}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              type="button"
              className="nn-btn nn-btn-primary flex-[2]"
              onClick={() => void submit()}
              disabled={!canPost}
            >
              {busy ? 'Posting…' : 'Post'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
