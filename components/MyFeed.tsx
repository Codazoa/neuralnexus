'use client';

import Feed from './Feed';
import MyPostCard from './MyPostCard';
import { REFRESH_EVENTS } from './RefreshButton';
import { POST_CREATED_EVENTS } from './NewPostButton';
import type { PostDto } from './PostComposer';
import { useCallback, useEffect, useRef, useState } from 'react';

interface Article {
  /** Stable feed-scoped id from the links route (`<feedId>::<link|guid|title>`);
   *  keys list items and read/unread state (issue #60). */
  id?: string;
  title?: string;
  link?: string;
  pubDate?: string;
  /** Display label for where this item came from (feed title or hostname). */
  source?: string | null;
  /** Image above the title (articles) — or the card visual for video feeds. */
  thumbnail?: string | null;
  /** YouTube video id (when present shows an embedded player below the title). */
  videoId?: string | null;
  /** Inline playable media (audio, issue #58) — renders a player below the title. */
  media?: { url: string; type?: string; length?: number } | null;
  /** Names of the categories this item's feed was filed under (issue #20). */
  feedCategories?: string[] | null;
  /** HTML content of the entry, shown when the card expands (issue #33). */
  content?: string | null;
}

// Pagination caps (issue #38): rendering the full feed at once (the #34
// "continuous scroll" change) loads every thumbnail image + every embedded
// YouTube iframe simultaneously, which overflows iOS WebKit's memory budget
// and crash-kills the page ("A problem repeatedly occurred on …"). Cap the
// mounted DOM: a page-size the user picks (issue #51, default 10), capped at
// MAX_PAGES reachable pages (issue #56: at most 10 pages — so the per-page
// choice sets how far back one can go, up to 500 entries at the max 50/page,
// and only one page's worth is ever mounted at a time).
const MAX_PAGES = 10;

/** A feed the server tried to load this cycle but couldn't (issue #25). */
interface FailedFeed {
  label: string;
  url: string;
  error?: string;
}

/**
 * Response shape of GET /api/feeds/links (issue #25). Old responses (bare
 * arrays) are normalised in `getArticles` for safety.
 */
interface FeedLinksPayload {
  items: Article[];
  failedFeeds?: FailedFeed[];
}

// Issue #42: the user's selected category filter survives across sessions.
// Stored as a JSON array of lower-cased category names in localStorage, keyed
// per browser (this is a single-user local app, so per-browser is the right
// scope — no server round trip, and it works offline).
const CATEGORIES_STORAGE_KEY = 'nn.myfeed.categories.v1';

// Issue #51: allowed entries-per-page values. 100 was dropped in issue #54:
// loading 100 entries per page (100 thumbnails + 100 iframes at once) caused
// Safari to crash, so the offered maximum is now 50.
const PAGE_SIZES = [10, 25, 50];
const DEFAULT_PAGE_SIZE = 10;
const PAGE_SIZE_STORAGE_KEY = 'nn.myfeed.pageSize.v1';

function readStoredPageSize(): number {
  if (typeof window === 'undefined') return DEFAULT_PAGE_SIZE;
  try {
    const raw = window.localStorage.getItem(PAGE_SIZE_STORAGE_KEY);
    const parsed = raw ? Number(raw) : DEFAULT_PAGE_SIZE;
    if (PAGE_SIZES.includes(parsed)) return parsed;
  } catch {
    // Corrupt / unavailable storage — fall back to the default.
  }
  return DEFAULT_PAGE_SIZE;
}

function readStoredCategories(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(CATEGORIES_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(
        parsed
          .filter((x): x is string => typeof x === 'string')
          .map((x) => x.toLowerCase())
      );
    }
  } catch {
    // Corrupt / unavailable storage — fall back to "All".
  }
  return new Set();
}

export default function MyFeed() {
  const [articles, setArticles] = useState<Article[]>([]);
  const [failedFeeds, setFailedFeeds] = useState<FailedFeed[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Ref guard to ignore a second Refresh click while the first fetch is
  // still in flight (setState hasn't landed by the time the closure was
  // captured — so we don't rely on the `loading` state here).
  const inFlight = useRef(false);
  // Active category filter (issue #36): a SET of names, not one. Empty set =
  // "All" (everything). Toggle as many categories as you like — an item
  // shows if it matches ANY of them (OR semantics), e.g. tech + gaming shows
  // both and still hides politics.
  // Issue #42: seeded from localStorage so the user's last selection
  // survives across sessions (lazy init keeps this client-only).
  const [activeCategories, setActiveCategories] = useState<Set<string>>(
    () => readStoredCategories()
  );
  // Page index (issue #38): restored from #34's removal — see the pagination
  // cap comment above.
  const [page, setPage] = useState(1);
  // Entries per page (issue #51): user selects from PAGE_SIZES; seeded from
  // localStorage (lazy init keeps this client-only) so the choice survives
  // across sessions — same per-browser scope as the category filter (#42).
  const [pageSize, setPageSize] = useState<number>(() =>
    readStoredPageSize()
  );
  // issue #60: read/unread. The set of item ids the user has marked read on
  // this device (the server is the source of truth; this is an optimistic
  // in-memory mirror). Loaded from the reader once on mount (#60) — NOT
  // localStorage, because read-state is deliberately scoped per reader, not
  // per browser, and must survive an app restart via the cache DB (ADR-002).
  const [readIds, setReadIds] = useState<Set<string>>(() => new Set());

  // issue #66: the user's own posts (newest first) — rendered at the top of
  // the list alongside feed items. Loaded from the posts API (issue #65)
  // once on mount and updated in place when the composer emits a
  // post-created event, so a new post shows up immediately.
  const [myPosts, setMyPosts] = useState<PostDto[]>([]);

  // Union of category names across loaded feeds (case-insensitively unique,
  // insertion order preserved — the order feeds were added in).
  const categoryNames: string[] = (() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const a of articles) {
      for (const name of (a.feedCategories || [])) {
        const key = name.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          out.push(name);
        }
      }
    }
    return out;
  })();

  // Issue #36: multiple selected categories at once (OR semantics) — an
  // item shows if it matches ANY of the selected names.
  const visible =
    activeCategories.size === 0
    ? articles
      : articles.filter((a) =>
          (a.feedCategories || []).some((n) =>
            activeCategories.has(n.toLowerCase())
          )
        );

  // issue #67: ONE timeline. The user's own posts are interleaved with feed
  // items by date (newest first), so the reader is a single list — posts are
  // first-class entries (their own "You" card), not a pinned block. Posts are
  // not category-filterable (they are authored content, not feed items), so
  // they stay in the timeline whatever the category selection is.
  type TimelineEntry =
    | { kind: 'feed'; key: string; article: Article }
    | { kind: 'post'; key: string; post: PostDto };
  const timeline: TimelineEntry[] = (() => {
    const entries: TimelineEntry[] = visible.map((a, i) => ({
      kind: 'feed' as const,
      key: `f:${i}:${a.id || a.link || a.title || ''}`,
      article: a,
    }));
    for (const p of myPosts) {
      entries.push({ kind: 'post', key: `p:${p.id}`, post: p });
    }
    const time = (e: TimelineEntry) =>
      e.kind === 'post'
        ? new Date(e.post.createdAt).getTime()
        : e.article.pubDate
          ? new Date(e.article.pubDate).getTime()
          : 0; // undated feed items sink to the bottom
    return entries.sort((a, b) => time(b) - time(a));
  })();

  // Issue #38: pagination restored (per-page cap from issue #51's selector,
  // capped at MAX_PAGES — issue #56). `timeline` is the category-filtered
  // feed items plus the user's own posts (issue #67), date-sorted; clamp the
  // page we render to what actually exists so a stale page index never shows
  // an empty list.
  const capped = Math.min(MAX_PAGES * pageSize, timeline.length);
  const max_pages = Math.max(1, Math.ceil(capped / pageSize));
  const safePage = Math.max(1, Math.min(page, max_pages));
  const changePage = (delta: number) =>
    setPage((p) => Math.max(1, Math.min(max_pages, p + delta)));
  const changePageTo = (target: number) =>
    setPage(Math.max(1, Math.min(max_pages, target)));
  // Issue #51: switching entries-per-page re-buckets the items — jump back
  // to the first page so we never land on a now-empty page.
  const changePageSize = (size: number) => {
    setPageSize(size);
    setPage(1);
  };

  const toggleCategory = (name: string | null) => {
    const next = new Set(activeCategories);
    if (name === null) {
      // "All" clears the selection.
      next.clear();
    } else {
      const key = name.toLowerCase();
      if (next.has(key)) next.delete(key);
      else next.add(key);
    }
    setActiveCategories(next);
    // A category toggle changes which items are visible — jump back to the
    // first page so we don't land on a now-empty page (issue #38).
    setPage(1);
  };

  const pageButton =
    'nn-btn nn-btn-ghost !px-3.5 !py-2 disabled:cursor-not-allowed';

  // Shared pagination controls (issue #38). Rendered at the BOTTOM of the
  // list and (when more than one page exists) at the TOP (issue #40) so
  // page switching works without scrolling. Entries-per-page from issue
  // #51's selector (default 10), capped at MAX_PAGES pages (issue #56) — caps the
  // mounted DOM so /myfeed does not overflow iOS WebKit's memory budget
  // and crash out a few seconds after load (the #34 "continuous scroll"
  // regression).
  const renderPagination = (withPerPageSelector = false) => (
    <div className="mt-8 flex flex-col items-center gap-3.5">
      <div className="flex items-center justify-center gap-2 sm:gap-3">
        <button className={pageButton} onClick={() => changePageTo(1)} disabled={safePage <= 1}>
          First
        </button>
        <button className={pageButton} onClick={() => changePage(-1)} disabled={safePage <= 1}>
          Prev
        </button>
        <span className="nn-text min-w-8 text-center text-2xl font-bold sm:text-3xl">
          {safePage}
        </span>
        <button className={pageButton} onClick={() => changePage(1)} disabled={safePage >= max_pages}>
          Next
        </button>
        <button className={pageButton} onClick={() => changePageTo(max_pages)} disabled={safePage >= max_pages}>
          Last
        </button>
      </div>
      {/* Per-page selector (issue #51): bottom row, right under the page
           controls, only on the bottom instance — the top one stays the
           lean First/Prev/Next/Last strip. */}
      {withPerPageSelector && (
        <label className="flex items-center gap-2 text-sm">
          <span className="nn-mut">Per page</span>
          <select
            className="nn-input !w-auto !px-2.5 !py-1.5 !text-sm"
            value={pageSize}
            onChange={(e) => changePageSize(Number(e.target.value))}
            aria-label="Entries per page"
          >
            {PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );

  const getArticles = useCallback(async () => {
    if (inFlight.current) return; // ignore a second Refresh while already fetching
    inFlight.current = true;
    setLoading(true); // keep the "loading…" indicator visible during a manual refresh
    try {
      const res = await fetch('/api/feeds/links', { method: 'GET' });
      if (res.status === 401) {
        setError('Locked — sign in again to view your feed.');
        return;
      }
      const data = (await res.json()) as unknown;
      // Normalise: the API returns { items, failedFeeds } (issue #25), but
      // tolerate a legacy bare-array response.
      const items: Article[] = Array.isArray(data)
        ? (data as Article[])
        : ((data as FeedLinksPayload)?.items || []);
      const failed = Array.isArray(data)
        ? []
        : ((data as FeedLinksPayload)?.failedFeeds || []);
      setArticles(items);
      setFailedFeeds(failed);
      setError(null);
    } catch {
      setError('Could not load your feed.');
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, []);

  // Issue #42: persist the selected category set across sessions. Runs on
  // every change to `activeCategories` (and once on mount to seed a
  // clean "All" if the user has never toggled anything).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(
        CATEGORIES_STORAGE_KEY,
        JSON.stringify(Array.from(activeCategories))
      );
    } catch {
      // Storage unavailable (private mode / quota) — ignore, the filter
      // still works in-session.
    }
  }, [activeCategories]);

  // Issue #51: persist the per-page choice across sessions (same shape as
  // the category persistence above).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(pageSize));
    } catch {
      // Storage unavailable (private mode / quota) — ignore, the selector
      // still works in-session.
    }
  }, [pageSize]);

  // Initial fetch.
  useEffect(() => {
    getArticles();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // issue #60: load the reader's read/unread set once on mount. Independent of
  // the articles fetch so a read-state hiccup never blocks the feed list.
  const loadReadState = useCallback(async () => {
    try {
      const res = await fetch('/api/readstate', { method: 'GET' });
      if (res.status === 401) return; // signed out — read-state is meaningless
      const data = (await res.json()) as { itemIds?: string[] };
      if (Array.isArray(data.itemIds)) {
        setReadIds(new Set(data.itemIds));
      }
    } catch {
      // Read-state is a nice-to-have; a failed load leaves everything "unread"
      // rather than hiding the list.
    }
  }, []);

  useEffect(() => {
    loadReadState();
  }, [loadReadState]);

  // issue #66: load the user's own posts once on mount. Independent of the
  // articles fetch so a posts hiccup never blocks the feed list; 401 (signed
  // out) or a failed load just leaves the list without posts.
  const loadMyPosts = useCallback(async () => {
    try {
      const res = await fetch('/api/posts?limit=10', { method: 'GET' });
      if (res.status === 401) return;
      const data = (await res.json().catch(() => null)) as
        | { posts?: PostDto[] }
        | null;
      if (data && Array.isArray(data.posts)) setMyPosts(data.posts);
    } catch {
      // Best-effort — same stance as the read-state load above.
    }
  }, []);

  useEffect(() => {
    loadMyPosts();
  }, [loadMyPosts]);

  // issue #66: when the composer (top nav) posts a new post, it broadcasts
  // the created post on a window event — prepend it here so it appears in
  // the feed immediately without a reload (deduped by id).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handler = (e: Event) => {
      const post = (e as CustomEvent<PostDto>).detail;
      if (post && typeof post === 'object' && post.id) {
        setMyPosts((prev) => [
          post,
          ...prev.filter((p) => p.id !== post.id),
        ]);
      }
    };
    for (const name of POST_CREATED_EVENTS) {
      window.addEventListener(name, handler);
    }
    return () => {
      for (const name of POST_CREATED_EVENTS) {
        window.removeEventListener(name, handler);
      }
    };
  }, []);

  // issue #60: flip one item. Optimistic (set local state first) then persist;
  // revert the row if the server refuses (e.g. 401) so the UI never lies.
  const toggleRead = useCallback((itemId: string, read: boolean) => {
    const prev = readIds;
    const next = new Set(prev);
    if (read) next.add(itemId);
    else next.delete(itemId);
    setReadIds(next);
    fetch('/api/readstate', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ itemId, read }),
    }).catch(() => {
      setReadIds(prev); // rollback on network failure
    });
  }, [readIds]);

  // issue #60: mark every cached item read (the reader's "Mark all as read").
  const markAllRead = useCallback(async () => {
    try {
      const res = await fetch('/api/readstate', { method: 'POST' });
      const data = (await res.json().catch(() => null)) as
        | { itemIds?: string[] }
        | null;
      if (data && Array.isArray(data.itemIds)) setReadIds(new Set(data.itemIds));
    } catch {
      // Best-effort: the server still marked what it could; the next load
      // (mount / refresh) reconciles with whatever actually landed.
    }
  }, []);

  // Re-fetch when the top-nav Refresh button fires a request (issue #25).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handler = () => getArticles();
    for (const name of REFRESH_EVENTS) window.addEventListener(name, handler);
    return () => {
      for (const name of REFRESH_EVENTS) window.removeEventListener(name, handler);
    };
  }, [getArticles]);

  return (
    <div className="nn-bg min-h-[70vh]">
      <div className="mx-auto max-w-3xl px-4 py-6 sm:py-8">
        <div className="nn-mut flex items-baseline justify-between">
          <h1 className="nn-text text-2xl font-bold tracking-tight sm:text-3xl">
            My Feed
          </h1>
          <div className="flex items-center gap-3">
            {loading && <span className="text-sm">loading…</span>}
            {/* issue #60: bulk read control (PLAN M1 "mark all read"). Sits in
                the header next to the list; per-feed scoping is P2. */}
            <button
              type="button"
              className="nn-btn nn-btn-ghost !px-3 !py-1.5 !text-xs disabled:cursor-not-allowed"
              onClick={() => void markAllRead()}
              disabled={loading || articles.length === 0}
            >
              Mark all as read
            </button>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            className={
              'nn-btn nn-btn-ghost !px-3 !py-1.5 !text-xs ' +
              (activeCategories.size === 0 ? 'nn-btn-active' : '')
            }
            onClick={() => toggleCategory(null)}
            aria-pressed={activeCategories.size === 0}
          >
            All
          </button>
          {categoryNames.map((name) => (
            <button
              key={name}
              className={
                'nn-btn nn-btn-ghost !px-3 !py-1.5 !text-xs ' +
                (activeCategories.has(name.toLowerCase())
                  ? 'nn-btn-active'
                  : '')
              }
              onClick={() => toggleCategory(name)}
              aria-pressed={activeCategories.has(name.toLowerCase())}
            >
              {name}
            </button>
          ))}
        </div>
        {activeCategories.size > 1 && (
          <p className="nn-mut mt-1.5 text-xs">
            Showing feeds in {activeCategories.size} selected categories —
            pick another to add it, or hit “All” to clear.
          </p>
        )}

        {/* Feeds that didn't load on this cycle (issue #25): the user can
             press the Refresh button above to retry — the server also
             automatically retries once before reporting a feed as failed. */}
        {!loading && failedFeeds.length > 0 && (
          <div className="mt-4 rounded-lg border amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
            <p className="font-medium text-amber-800 dark:text-amber-200">
              {failedFeeds.length === 1
                ? '1 feed didn’t load this time'
                : `${failedFeeds.length} feeds didn’t load this time`}
            </p>
            <ul className="mt-1 space-y-0.5">
              {failedFeeds.slice(0, 3).map((f, i) => (
                <li key={i} className="truncate text-amber-700 dark:text-amber-300">
                  <span className="font-mono">{f.label}</span>
                  {f.error && (
                    <span className="ml-2 opacity-75">
                      — {f.error.length > 60 ? f.error.slice(0, 60) + '…' : f.error}
                    </span>
                  )}
                </li>
              ))}
              {failedFeeds.length > 3 && (
                <li className="text-amber-700/70 dark:text-amber-300/70">
                  +{failedFeeds.length - 3} more
                </li>
              )}
            </ul>
            <p className="mt-1 text-amber-700/80 dark:text-amber-300/80">
              Use the <span className="font-medium">Refresh</span> button in the top nav to try again.
            </p>
          </div>
        )}

        <div className="mt-5 space-y-3">
          {/* Top pagination (issue #40): same First/Prev/Next/Last controls as
               the bottom, for quick page switching without scrolling. Only
               shown when more than one page exists. */}
          {max_pages > 1 && (
            <div className="mb-0 sm:mb-1 [&>div]:mt-0">{renderPagination()}</div>
          )}
          {error && (
            <p className="rounded-lg bg-red-500/10 px-4 py-3 text-sm text-red-600 dark:text-red-300">
              {error}
            </p>
          )}

          {!loading && timeline.length === 0 && !error && (
            <p className="nn-surface-2 nn-border rounded-lg px-4 py-6 text-center text-sm">
              <span className="nn-mut">
                {activeCategories.size > 0
                  ? 'Nothing in the selected categories yet — add a feed to one of them under Feeds, or pick a different category.'
                  : 'No feeds yet — add one from the menu → Feeds.'}
              </span>
            </p>
          )}

          {/* issue #67: the ONE timeline — feed items and the user's own
               posts interleaved by date (newest first). */}
          {timeline
            .slice((safePage - 1) * pageSize, safePage * pageSize)
            .map((entry) =>
              entry.kind === 'post' ? (
                <MyPostCard key={entry.key} post={entry.post} />
              ) : (
                <Feed
                  key={entry.key}
                  title={entry.article.title || '(untitled)'}
                  link={entry.article.link || '#'}
                  date={
                    entry.article.pubDate
                      ? new Date(entry.article.pubDate)
                      : new Date(0)
                  }
                  source={entry.article.source}
                  thumbnail={entry.article.thumbnail}
                  videoId={entry.article.videoId}
                  media={entry.article.media}
                  content={entry.article.content}
                  isRead={
                    entry.article.id
                      ? readIds.has(entry.article.id)
                      : false
                  }
                  onToggleRead={
                    entry.article.id
                      ? (read) => toggleRead(entry.article.id as string, read)
                      : undefined
                  }
                />
              )
            )}
        </div>

        {/* Bottom pagination (issue #38): caps the mounted DOM so /myfeed
             does not overflow iOS WebKit's memory budget and crash out a
             few seconds after load. The #34 "continuous scroll" change
             removed these controls — that was the regression this issue
             reports. Mirrored at the top of the list for issue #40. The
             per-page selector (issue #51) lives here, under the controls. */}
        <div className="[&>div]:mt-8">{renderPagination(true)}</div>
      </div>
    </div>
  );
}
