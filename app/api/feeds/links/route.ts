import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireUser } from '@/lib/key';
import { assertSafeFeedUrl, safeFeedError } from '@/lib/ssrf';
import Parser from 'rss-parser';
import { channelFromFeedUrl, extractChannelNameFromHtml } from '@/lib/youtube';

// GET /api/feeds/links
// Returns the user's feeds' items (newest-first), aggregated across feeds.
//
//   items:          Item[]            sorted newest-first
//   failedFeeds:    { label, url, error? }[]
//                   feeds that could not be fetched this cycle AND had no
//                   usable cache to fall back to (see `staleNote`).
//   servedFromCache?: 'fresh' | 'stale'
//                   'fresh'  — every item was cached within the TTL (no
//                              upstream request was made at all; this is the
//                              anti rate-limit path of issue #27).
//                   'stale'  — at least one item came from the last successful
//                              fetch because the upstream fetch failed this
//                              time.
//
// Caching (issue #27): for each subscribed feed, if we have a cache row from
// within CACHE_TTL_MS we serve it without touching the upstream provider.
// This is what stops "YouTube rate-limits me once I hammer refresh" — the
// provider is only hit once per TTL window regardless of how many times the
// user reloads or hits Refresh.
//
// On a fresh-fetch failure we fall back to the last successful fetch up to
// STALE_MAX_AGE_MS in the past — so a transient blip does not empty the feed.
// After that we report the feed as failed and the Refresh button (issue #25)
// is the way the user retries.
//
// Optional `?category=<name>` filter: only include items from feeds filed
// under that category (case-insensitive match on the category name).

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

const PARSER_OPTS = {
  timeout: 20000,
  headers: { 'User-Agent': 'Mozilla/5.0 (compatible; neuralnexus/0.0; RSS)' },
  customFields: {
    item: ['media:thumbnail', 'media:content', 'enclosure', 'yt:videoId', 'itunes:duration'],
  },
};

// --- helpers ----------------------------------------------------------------

/**
 * Self-heals YouTube feeds that arrived with a null name (the issue #26 code
 * path that leaves the UI showing "youtube.com"). When we have a canonical
 * channel feed url but no stored name, we fetch the channel page to learn its
 * display name, then persist it. Best-effort: any failure returns null so the
 * caller keeps the hostname fallback exactly as it did before.
 *
 * `rowName` is the currently-stored name (may be null). We only attempt the
 * fetch when it's still unset — once a name is present (user-entered or learned)
 * we never overwrite it here.
 */
async function learnYouTubeName(
  feedUrl: string,
  rowName: string | null
): Promise<string | null> {
  if ((rowName || '').trim()) return null; // respect existing name (user or learned)
  const ch = channelFromFeedUrl(feedUrl);
  if (!ch) return null;
  try {
    // Fetch the channel's /about page — the document <title>/og:title there is
    // the channel name, and it does not depend on the YouTube RSS feed being
    // reachable (which is what failed in issue #29).
    const aboutUrl = `https://www.youtube.com/channel/${ch}/about`;
    const r = await fetch(aboutUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (compatible; neuralnexus/0.0; RSS feed name)',
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (!r.ok) return null;
    const html = await r.text();
    const name = extractChannelNameFromHtml(html);
    if (name && /^\d/.test(name) === false) return name; // skip accidental pure-numeric
    return null;
  } catch {
    return null;
  }
}

/**
 * Pull a thumbnail url out of the various shapes a feed can expose:
 *  - a plain string
 *  - { url: string }
 *  - an array of either of the above (keepArray or multi-element)
 */
function thumbnailFromAny(val: unknown): string | null {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    for (const v of val) {
      const t = thumbnailFromAny(v);
      if (t) return t;
    }
    return null;
  }
  if (typeof val === 'object') {
    const v = (val as Record<string, unknown>).url;
    if (typeof v === 'string') return v;
  }
  return null;
}

/**
 * Pull playable audio out of an item's enclosure (issue #58).
 * rss-parser exposes `enclosure` as one of:
 *   - a string (bare URL)
 *   - `{ url, type, length }`
 *   - an array of the above (feeds that carry several enclosures)
 *
 * We only surface enclosures that declare an `audio/*` MIME type. That keeps
 * the existing `thumbnailFromAny` thumbnail fallback authoritative for image /
 * untyped enclosures, so an image never accidentally becomes an audio player.
 * Returns `null` when the item has no audio enclosure (articles, YouTube, news).
 */
function extractMedia(rawItem: any): ItemMedia | null {
  const enclosure = rawItem?.enclosure;
  if (!enclosure) return null;
  const candidates: Array<Record<string, unknown>> = [];
  if (Array.isArray(enclosure)) {
    for (const e of enclosure) {
      if (e && typeof e === 'object') candidates.push(e as Record<string, unknown>);
    }
  } else if (typeof enclosure === 'object') {
    candidates.push(enclosure as Record<string, unknown>);
  } else {
    // Bare URL with no declared type — we cannot confirm it is audio, so leave
    // it to the thumbnail path (it may well be the cover image).
    return null;
  }
  const audio = candidates.find((e) => String(e.type || '').startsWith('audio/'));
  if (!audio) return null;
  const url = thumbnailFromAny(audio);
  if (!url) return null;
  return {
    url,
    type: String(audio.type || 'audio/'),
    length: parseItunesDuration(rawItem),
  };
}

/**
 * Normalise an `itunes:duration` value to whole seconds. Podcasts encode the
 * MP3 length as "SS", "MM:SS", "H:MM:SS", or a float like "42.5" — best effort,
 * returns `undefined` when absent or unparseable so the player just omits it.
 */
function parseItunesDuration(rawItem: any): number | undefined {
  const raw = rawItem?.['itunes:duration'];
  if (raw == null) return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  if (s.includes(':')) {
    const parts = s.split(':').map((p) => parseInt(p, 10));
    if (parts.some((n) => Number.isNaN(n))) return undefined;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0];
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

/**
 * A human label for a feed that cannot be resolved any cleaner way.
 * Hostname of the feed URL, with the leading `www.` stripped.
 */
function hostnameLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/**
 * Inline playable media (issue #58, ADR-008 `media` extension). Today this is
 * audio: a podcast episode's RSS `<enclosure type="audio/…">`. `length` is the
 * MP3 duration in seconds when the `itunes:duration` extension is present.
 * Only audio/* enclosures are surfaced — image enclosures keep using the
 * existing `thumbnail` path.
 */
export interface ItemMedia {
  url: string;
  type?: string;
  length?: number;
}

interface FeedItem {
  /**
   * Stable, feed-scoped item id (issue #60): `<feedId>::<link|title>`.
   * Used as the key for read/unread state and as the React list key, so an
   * item keeps the same id whether it was served fresh or from cache and
   * regardless of its position in the aggregate list.
   */
  id: string;
  title: string | undefined;
  link: string | undefined;
  pubDate: string | undefined;
  categories: string[] | undefined;
  source: string;
  thumbnail: string | null;
  videoId: string | null;
  feedCategories: string[];
  /** HTML content of the entry (issue #33) — shown when the card expands. */
  content: string | null;
  /** Attachable media (audio, issue #58); null when the item has none. */
  media: ItemMedia | null;
}

export interface FailedFeed {
  label: string;
  url: string;
  error?: string;
}

export interface FeedLinksResponse {
  items: FeedItem[];
  failedFeeds: FailedFeed[];
  servedFromCache?: 'fresh' | 'stale';
}

interface ParsedRow {
  id: string;
  userId: string;
  feed_url: string;
  name: string | null;
  categories: { category: { name: string } }[];
}

interface CacheRow {
  name: string | null;
  source: string;
  items: string; // JSON array of FeedItem (without feedCategories — that
                  // is re-attached to each item below so the response rows
                  // carry the live category list from the db.)
  lastFetchedAt: Date;
}

/**
 * Shape a parsed feed's raw items into the annotated rows the API returns.
 */
function shapeItems(
  rawItems: any[],
  source: string,
  feedCats: string[],
  feedId: string
): FeedItem[] {
  return rawItems.map((rawIt: any): FeedItem => {
    const videoId = (rawIt['yt:videoId'] && String(rawIt['yt:videoId'])) || null;

    let thumbnail: string | null = null;
    thumbnail =
      thumbnailFromAny(rawIt['media:thumbnail']) ||
      thumbnailFromAny(rawIt['media:content']) ||
      null;
    if (!thumbnail && rawIt.enclosure) {
      const enc = rawIt.enclosure as Record<string, unknown>;
      const encType = String(enc.type || '');
      // Prefer enclosures that are actually images.
      if (!encType || encType.startsWith('image/')) {
        thumbnail =
          thumbnailFromAny(enc) || (typeof enc.url === 'string' ? enc.url : null);
      }
    }
    // YouTube video entries always have a thumbnail at this well-known URL
    // even when the feed nests it inside <media:group>.
    if (!thumbnail && videoId) {
      thumbnail = `https://i1.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    }

    return {
      id: itemId(feedId, rawIt),
      title: rawIt.title,
      link: rawIt.link,
      pubDate: rawIt.pubDate,
      categories: rawIt.categories,
      source,
      thumbnail,
      videoId,
      feedCategories: feedCats,
      // Entry body (issue #33): rss-parser exposes `content` (html) or
      // `contentSnippet` (text) by default; normalise to a single field.
      content: (typeof rawIt.content === 'string' && rawIt.content.trim())
        ? rawIt.content
        : (typeof rawIt.contentSnippet === 'string' && rawIt.contentSnippet.trim())
        ? rawIt.contentSnippet
        : null,
      // Inline media (issue #58): audio enclosure → `media`; null for non-audio
      // items. `extractMedia` reads rawIt.enclosure (normally an object or an
      // array of objects; a bare URL can't be confirmed as audio, so it is
      // left to the thumbnail path above).
      media: extractMedia(rawIt),
    };
  });
}

/**
 * Derive a stable, feed-scoped item id (issue #60). The same formula is
 * applied at every push site (fresh fetch, cache fallback, stale fallback)
 * so an item's id is independent of whether it was served fresh or from the
 * cache and of its position in the aggregate list.
 *
 * `<link>` (the canonical item URL) is the primary key; `<guid>` / a
 * truncated `<title>` fall back for feeds whose items omit `link`.
 * Namespaced by `feedId` so two feeds that happen to reuse a title never
 * collide.
 */
function itemId(feedId: string, it: { link?: unknown; guid?: unknown; title?: unknown }): string {
  const link = typeof it.link === 'string' && it.link.trim() ? it.link.trim() : undefined;
  const guid = typeof it.guid === 'string' && it.guid.trim() ? it.guid.trim() : undefined;
  const title = typeof it.title === 'string' ? it.title.trim().slice(0, 120) : '';
  const stem = link || guid || title || 'item';
  return `${feedId}::${stem}`;
}

function sortByPubDateDesc(items: FeedItem[]): FeedItem[] {
  return [...items].sort((a, b) => {
    const pa = a.pubDate ? new Date(a.pubDate) : new Date(0);
    const pb = b.pubDate ? new Date(b.pubDate) : new Date(0);
    return pb.getTime() - pa.getTime();
  });
}

/** Fetch + parse a remote feed. Throws on any failure (network or parse). */
async function freshFeed(url: string) {
  // issue #62 (SSRF): re-check at fetch time. The url was validated when the
  // feed was added, but re-validating here (a) covers feeds added before the
  // guard existed, and (b) shrinks the DNS-rebinding window to the
  // check-then-connect moment. A rejected url surfaces as a generic
  // failedFeeds entry via safeFeedError below.
  await assertSafeFeedUrl(url);
  const parser = new Parser(PARSER_OPTS);
  const feed = await parser.parseURL(url);
  if (!feed) throw new Error('empty feed');
  return feed;
}

/** Resolve the label shown for a feed. Stored name > feed <title> > hostname. */
function labelFor(row: ParsedRow, feed: { title?: string } | null): string {
  const stored = (row.name || '').trim();
  if (stored) return stored;
  if (feed?.title) {
    const t = feed.title.trim();
    if (t) return t;
  }
  return hostnameLabel(row.feed_url);
}

/**
 * Try to write (or update) this feed's cache row.
 * Never throws — a cache write failure must not take down the GET.
 */
async function upsertCache(params: {
  userId: string;
  feedId: string;
  name: string | null;
  source: string;
  items: FeedItem[];
}) {
  try {
    await prisma.feedCache.upsert({
      where: {
        userId_feedId: {
          userId: params.userId,
          feedId: params.feedId,
        },
      },
      create: {
        userId: params.userId,
        feedId: params.feedId,
        name: params.name,
        source: params.source,
        items: JSON.stringify(params.items),
        lastFetchedAt: new Date(),
      },
      update: {
        name: params.name,
        source: params.source,
        items: JSON.stringify(params.items),
        lastFetchedAt: new Date(),
      },
    });
  } catch {
    // Swallow a cache-write error: we still have the in-memory items to serve.
  }
}

// --- route -------------------------------------------------------------------

export async function GET(req: NextRequest) {
  const user = await requireUser(req);
  if (!user) {
    return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
  }

  const wanted = (req.nextUrl.searchParams.get('category') || '').trim().toLowerCase();

  const feed_list: ParsedRow[] = await prisma.feeds.findMany({
    where: { userId: user.id },
    include: {
      categories: {
        select: { category: { select: { name: true } } },
        orderBy: { categoryId: 'asc' },
      },
    },
  });

  const rows: ParsedRow[] = wanted
    ? feed_list.filter((f) =>
        f.categories.some((c) => c.category.name.toLowerCase() === wanted)
      )
    : feed_list;

  const feed_rows = rows.slice(0, 100);

  // Cache rows for everything we might serve.
  // (Map: userId_feedId -> row)
  const cacheRows = feed_rows.length
    ? await prisma.feedCache.findMany({
        where: { userId: user.id, feedId: { in: feed_rows.map((r) => r.id) } },
      })
    : [];
  const cacheFor = new Map<string, CacheRow>(
    cacheRows.map((c) => [`${c.userId}|${c.feedId}`, c])
  );

  const now = Date.now();
  const items: FeedItem[] = [];
  const failedFeeds: FailedFeed[] = [];
  let anythingFromCached = false; // true when any item we serve came from cache
  let anyStale = false; // true when any item we serve is from a stale cache

  await Promise.all(
    feed_rows.map(async (row) => {
      const feedCats = row.categories.map((c) => c.category.name);
      const cached = cacheFor.get(`${user.id}|${row.id}`);

      // (1) Serve fresh-from-cache if within the TTL (issue #27: the
      //     anti rate-limit path). No upstream request is made at all.
      if (cached && now - cached.lastFetchedAt.getTime() < CACHE_TTL_MS) {
        let rawIt: FeedItem[] = [];
        try {
          const parsed = JSON.parse(cached.items) as FeedItem[];
          if (Array.isArray(parsed)) rawIt = parsed;
        } catch {
          rawIt = [];
        }
        for (const it of rawIt) {
          items.push({ ...it, id: it.id || itemId(row.id, it), feedCategories: feedCats, source: it.source || cached.source });
        }
        anythingFromCached = true;
        return;
      }

      // (2) Fresh fetch (+ one retry after a short backoff — this is the
      //     issue-25 fix for transient timeouts: a flake gets a second
      //     chance, and if it still fails we fall back to (3)).
      const label = labelFor(row, null);
      let attemptError: unknown = null;
      let parsed: any = null;

      try {
        parsed = await freshFeed(row.feed_url);
      } catch (e) {
        attemptError = e;
      }
      if (!parsed && attemptError) {
        await new Promise((r) => setTimeout(r, 250));
        try {
          parsed = await freshFeed(row.feed_url);
        } catch (e2) {
          attemptError = e2;
        }
      }

      if (parsed) {
        let source = labelFor(row, parsed as any);
        // Self-heal: a YouTube feed that has no stored name (issue #29 left it
        // as "youtube.com") gets its channel name learned + persisted now that we
        // have a successful fetch to hook onto. This is the path that fixes the
        // *existing* feeds the user is complaining about.
        if (!(row.name || '').trim() && channelFromFeedUrl(row.feed_url)) {
          const learned = await learnYouTubeName(row.feed_url, row.name);
          if (learned) {
            await prisma.feeds.update({ where: { id: row.id }, data: { name: learned } }).catch(() => {});
            source = learned;
          }
        }
        const raw = parsed.items || [];
        if (raw.length === 0) {
          // Reachable but empty — treat as "failed" unless we have a cache.
          if (cached && now - cached.lastFetchedAt.getTime() < STALE_MAX_AGE_MS) {
            let cachedItems: FeedItem[] = [];
            try { cachedItems = JSON.parse(cached.items) as FeedItem[]; } catch { cachedItems = []; }
            for (const it of cachedItems) {
              items.push({ ...it, id: it.id || itemId(row.id, it), feedCategories: feedCats, source: it.source || cached.source });
            }
            anythingFromCached = true;
            anyStale = true;
            return;
          }
          failedFeeds.push({ label, url: row.feed_url, error: 'empty feed' });
          return;
        }
        const shaped = shapeItems(raw, source, feedCats, row.id);
        items.push(...shaped);
        // Persist the fresh pull so the next request within the TTL is served
        // straight from disk (issue #27).
        await upsertCache({
          userId: user.id,
          feedId: row.id,
          name: cached?.name ?? row.name,
          source,
          items: shaped,
        });
        return;
      }

      // (3) Fresh fetch failed — use stale cache if we have one within the
      //     window, else report the feed as failed.
      if (cached && now - cached.lastFetchedAt.getTime() < STALE_MAX_AGE_MS) {
        let cachedItems: FeedItem[] = [];
        try { cachedItems = JSON.parse(cached.items) as FeedItem[]; } catch { cachedItems = []; }
        for (const it of cachedItems) {
          items.push({ ...it, id: it.id || itemId(row.id, it), feedCategories: feedCats, source: it.source || cached.source });
        }
        anythingFromCached = true;
        anyStale = true;
        return;
      }

      failedFeeds.push({
        label,
        url: row.feed_url,
        // issue #62: generic error only — the raw upstream error text used to
        // be echoed here, which made this endpoint a port-scan oracle.
        error: safeFeedError(attemptError),
      });
    })
  );

  const body: FeedLinksResponse = {
    items: sortByPubDateDesc(items),
    failedFeeds,
  };
  if (anythingFromCached) {
    body.servedFromCache = anyStale ? 'stale' : 'fresh';
  }
  // If every item came from a fresh fetch this cycle but some feeds failed,
  // those feeds are already in `failedFeeds` above. If every item we served
  // came from the (possibly stale) cache, `servedFromCache` is set.
  return NextResponse.json(body);
}
