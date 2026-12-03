import { relativeAge } from '@/lib/relativeAge';
import type { PostDto } from './PostComposer';

/**
 * Minimal reader card for one of the user's own posts (issue #66).
 *
 * It renders the markdown source as plain text (full markdown rendering is
 * issue #67's reader integration), the attached images via the uploads
 * route, and a lock chip when the post is locked. The "You" chip mirrors the
 * Feed's SourceChip so posts read as first-class entries in the timeline.
 */
export default function MyPostCard({ post }: { post: PostDto }) {
  return (
    <article className="nn-card overflow-hidden">
      <div className="flex items-center gap-2 px-5 pt-4">
        <span className="nn-chip inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-medium">
          <svg
            width="10"
            height="10"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="8" r="4" />
            <path d="M4 21c0-4 3.6-6 8-6s8 2 8 6" />
          </svg>
          <span className="nn-mut">You</span>
        </span>
        {post.visibility === 'locked' && (
          <span className="nn-chip inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium">
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="4" y="11" width="16" height="10" rx="2" />
              <path d="M8 11V7a4 4 0 0 1 8 0v4" />
            </svg>
            <span className="nn-mut">Locked</span>
          </span>
        )}
        <span className="nn-mut ml-auto text-xs">
          {relativeAge(new Date(post.createdAt))}
        </span>
      </div>
      <div className="px-5 py-4">
        <p className="nn-text whitespace-pre-wrap break-words text-[15px] leading-relaxed">
          {post.bodyMarkdown}
        </p>
      </div>
      {post.images.length > 0 && (
        <div
          className={
            'gap-1 px-5 pb-5 ' +
            (post.images.length === 1
              ? 'grid grid-cols-1'
              : 'grid grid-cols-2')
          }
        >
          {post.images.map((img) => (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              key={img.id}
              src={img.url}
              alt=""
              loading="lazy"
              className="max-h-96 w-full rounded-lg object-cover"
            />
          ))}
        </div>
      )}
    </article>
  );
}
