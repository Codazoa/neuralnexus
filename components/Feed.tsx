import React from "react";
import DOMPurify from "dompurify";
import { relativeAge } from "@/lib/relativeAge";
import { decodeHtmlEntities } from "@/lib/htmlentities";

interface FeedProps {
  title: string;
  link: string;
  date: Date;
  /** HTML or text body of the entry (issue #33). */
  content?: string | null;
  /** Human-facing label of where this item came from (e.g. "The Verge"). */
  source?: string | null;
  /** Image to show above the title (articles) — or used as the card visual. */
  thumbnail?: string | null;
  /** YouTube video id; when present we render an embedded player below the title. */
  videoId?: string | null;
  /** Inline playable media (audio, issue #58); renders a native player below the title. */
  media?: { url: string; type?: string; length?: number } | null;
  /** Whether the item is marked read (issue #60). De-emphasises the card. */
  isRead?: boolean;
  /** Toggle this item's read state (issue #60). */
  onToggleRead?: (read: boolean) => void;
}

/** Hide broken images instead of showing the browser's broken-icon glyph. */
function Thumbnail({ src }: { src: string }) {
  const [broken, setBroken] = React.useState(false);
  if (broken) return null;
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setBroken(true)}
      className="h-48 w-full rounded-t-2xl object-cover sm:h-56"
    />
  );
}

function SourceChip({ label }: { label: string }) {
  return (
    <span className="nn-chip inline-flex max-w-full items-center gap-1.5 px-2 py-0.5 text-[11px] font-medium">
      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18" />
      </svg>
      <span className="nn-mut truncate">{label}</span>
    </span>
  );
}

function YoutubeFrame({ videoId, title }: { videoId: string; title: string }) {
  return (
    <div className="mx-5 mb-4 mt-3">
      <div className="aspect-video w-full overflow-hidden rounded-lg border nn-border bg-black">
        <iframe
          src={`https://www.youtube-nocookie.com/embed/${videoId}?rel=0&color=white`}
          title={title || "YouTube video"}
          width="100%"
          height="100%"
          allow="accelerometer;autoplay;clipboard-write;encrypted-media;gyroscope;picture-in-picture;web-share"
          allowFullScreen
          className="h-full w-full"
        />
      </div>
      <p className="nn-mut mt-1.5 truncate px-0.5 text-xs">
        {title || "Video"}
      </p>
    </div>
  );
}

/**
 * Inline audio player (issue #58) for items carrying a `media` enclosure —
 * a podcast episode. Rendered below the title, mirroring `YoutubeFrame`.
 *
 * `preload="none"` is deliberate: mounting many `<audio>` elements per page has
 * already cost us an iOS WebKit crash (issues #38 / #54 / #56); a no-preload
 * player fetches nothing until the user presses play, so a full page of
 * (empty) players stays cheap and only the active episode streams.
 */
function AudioFrame({
  media,
  title,
}: {
  media: { url: string; type?: string; length?: number };
  title: string;
}) {
  return (
    <div className="mx-5 mb-4 mt-3">
      <div className="rounded-lg border nn-border bg-black/5 px-3 py-2 dark:bg-white/5">
        <audio
          controls
          preload="none"
          src={media.url}
          title={title || "Audio"}
          className="h-11 w-full"
        />
      </div>
      <p className="nn-mut mt-1.5 flex items-center gap-1.5 px-0.5 text-xs">
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M9 18V5l12-2v13" />
          <circle cx="6" cy="18" r="3" />
          <circle cx="18" cy="16" r="3" />
        </svg>
        <span className="truncate">{title || "Audio"}</span>
        {typeof media.length === "number" && media.length > 0 && (
          <span className="nn-mut ml-auto shrink-0 tabular-nums">
            {formatDuration(media.length)}
          </span>
        )}
      </p>
    </div>
  );
}

/** 95 -> "1:35", 3725 -> "1:02:05". Used for the AudioFrame caption. */
function formatDuration(total: number): string {
  const s = Math.max(0, Math.round(total));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

const Feed: React.FC<FeedProps> = ({
  title,
  link,
  date,
  content,
  source,
  thumbnail,
  videoId,
  media,
  isRead = false,
  onToggleRead,
}) => {
  // issue #33: clicking a feed entry expands it and shows the content field.
  const [expanded, setExpanded] = React.useState(false);

  // issue #62 (stored XSS): `content` is raw HTML from an arbitrary remote
  // feed, previously handed straight to dangerouslySetInnerHTML — any feed
  // (or an injected feed) could execute script in the app's origin with the
  // session cookie attached. Sanitize with DOMPurify before render.
  //
  // This is a client-only guard: DOMPurify needs a DOM, and the content div
  // is only rendered after a user click (client-side state), so the SSR HTML
  // never contains feed HTML. On the server we return null and simply render
  // nothing (the card body is collapsed there regardless).
  const safeContent = React.useMemo(() => {
    if (!content) return null;
    if (typeof window === "undefined") return null; // SSR — never emitted
    return DOMPurify.sanitize(content, { ADD_ATTR: ["target"] });
  }, [content]);

  // issue #44: feed titles routinely arrive with (double) HTML character
  // references — e.g. a curly apostrophe as the literal 7 chars `&#8217;`.
  // The title is rendered as plain React text (not innerHTML), so React shows
  // those characters verbatim. Decode the safe set to real characters. Runs
  // once (SSR + client) so the title, the expand arrow, and the YouTube
  // frame caption below all show the correct glyphs.
  const displayTitle = decodeHtmlEntities(title);

  const safeDate = Number.isNaN(new Date(date).getTime()) ? new Date(0) : new Date(date);
  const formattedDate = safeDate.toLocaleDateString("en-US", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });

  // issue #45: compact relative age ("10m", "1hr", "1d5h"...) for the small
  // badge in the top-right corner of the card. Runs in SSR + client (pure fn).
  const age = relativeAge(safeDate);

  const isVideo = !!(videoId && /^[A-Za-z0-9_-]{6,}$/.test(videoId));

  // Video entries carry the embed itself below — the thumbnail above it
  // just duplicates it (issue #19), so it stays hidden for those.
  const showThumbnail = !!thumbnail && !isVideo;
  const hasContent = !!(content && content.trim());

  // issue #60: read-state de-emphasis. The title drops weight + saturates
  // down; a small toggle in the meta row flips read/unread.
  const titleClass = isRead
    ? "nn-mut mt-2 flex items-start gap-2 text-base font-normal leading-snug sm:text-lg"
    : "nn-text mt-2 flex items-start gap-2 text-base font-semibold leading-snug sm:text-lg";

  const readToggle = (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        onToggleRead?.(!isRead);
      }}
      aria-pressed={isRead}
      aria-label={isRead ? "Mark as unread" : "Mark as read"}
      title={isRead ? "Mark as unread" : "Mark as read"}
      className={
        "ml-auto inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border transition-colors " +
        (isRead
          ? "nn-border bg-transparent text-current opacity-70"
          : "nn-border opacity-60 hover:opacity-100")
      }
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={isRead ? 2.75 : 2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {isRead ? (
          <>
            <circle cx="12" cy="12" r="9" fill="currentColor" fillOpacity="0.15" />
            <path d="m8 12 3 3 5-6" />
          </>
        ) : (
          <>
            <circle cx="12" cy="12" r="9" />
          </>
        )}
      </svg>
    </button>
  );

  return (
    <article
      className={
        "nn-card nn-text relative overflow-hidden px-0 " +
        (showThumbnail ? "pb-4" : "py-4")
      }
    >
      {/* issue #45: compact relative age in the top-right of the card, e.g.
        "10m", "1hr", "1d5h". Absolutely positioned so it works with or without
        a thumbnail, and does not participate in the flex layout below. */}
      {age && (
        <span
          className="nn-mut pointer-events-none absolute right-2 top-2 select-none rounded-full bg-black/5 px-1.5 py-0.5 text-[10px] font-medium tabular-nums dark:bg-white/10"
          aria-label={`posted ${age}`}
        >
          {age}
        </span>
      )}
      {showThumbnail && <Thumbnail src={thumbnail!} />}

      <div className="px-5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          {source && <SourceChip label={source} />}
          <span className="nn-mut text-xs">{formattedDate}</span>
          {onToggleRead && readToggle}
        </div>

        <h3 className={titleClass}>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="text-left hover:underline"
          >
            {displayTitle}
          </button>
          <span
            className={
              "nn-mut mt-1 shrink-0 transition-transform duration-150 " +
              (expanded ? "rotate-180" : "")
            }
            aria-hidden="true"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </span>
        </h3>

        {expanded && (
          <div className="mt-3 border-t nn-border pt-3">
            {hasContent ? (
              <div
                className="nn-article space-y-2 pr-1 text-sm leading-relaxed"
                dangerouslySetInnerHTML={{ __html: safeContent ?? "" }}
              />
            ) : (
              <p className="nn-mut text-sm italic">
                This feed doesn’t include the entry’s body text.
              </p>
            )}
            <div className="mt-4 flex items-center gap-2">
              <a
                className="nn-btn nn-btn-primary"
                href={link}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open original
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M7 17 17 7M9 7h8v8" />
                </svg>
              </a>
            </div>
          </div>
        )}
      </div>

      {isVideo && <YoutubeFrame videoId={videoId!} title={displayTitle} />}
      {media && <AudioFrame media={media} title={displayTitle} />}
    </article>
  );
};

export default Feed;
