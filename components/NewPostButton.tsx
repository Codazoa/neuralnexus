'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useState } from 'react';
import PostComposer, { type PostDto } from './PostComposer';

/**
 * Top-nav "New post" button (issue #66, M2 posting core).
 *
 * Icon-only on phones (a standard, thumb-reachable "+"), with the label from
 * `sm` up. Opens the PostComposer sheet; on success it broadcasts the
 * created post on a window event — the mounted MyFeed (the reader) listens
 * for it and shows the post in the feed immediately, so posting from the
 * reader needs no navigation.
 *
 * The event is a no-op on pages that don't render MyFeed, so this is safe to
 * mount globally in the nav bar (same pattern as RefreshButton).
 */
export const POST_CREATED_EVENTS = [
  'neuralnexus:post-created',
  'nnx:post-created',
];

export function emitPostCreated(post: PostDto) {
  if (typeof window === 'undefined') return;
  for (const name of POST_CREATED_EVENTS) {
    window.dispatchEvent(new CustomEvent(name, { detail: post }));
  }
}

export default function NewPostButton() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const router = useRouter();

  const onPosted = (post: PostDto) => {
    emitPostCreated(post);
    setOpen(false);
    // Posted from another page — go to the feed so the post is visible.
    if (!pathname || !pathname.startsWith('/myfeed')) {
      router.push('/myfeed');
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="New post"
        title="New post"
        className="nn-btn nn-btn-ghost !px-2.5 !py-2 text-base leading-none"
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M12 5v14M5 12h14" />
        </svg>
        <span className="hidden sm:inline">New post</span>
      </button>
      {open && (
        <PostComposer onClose={() => setOpen(false)} onPosted={onPosted} />
      )}
    </>
  );
}
