---
title: How It Works
---

# How It Works

Feedcanon finds the canonical URL for a feed through a multi-phase process. Each phase builds on the previous one to ensure the cleanest URL is returned.

## Phases

Below is an overview of the default behavior. Many aspects can be customized. See the [Guides](/guides/callbacks) for available options.

### 1. Initial Fetch

The process starts by fetching the input URL:

1. Resolve the URL protocol (`feed://` → `https://`)
2. Apply rewrites (e.g., normalize FeedBurner domains)
3. Fetch the content and verify it returns a successful response (2xx)
4. Parse the feed to ensure it's valid
5. Keep the URL the response came from, following only permanent redirects (see [Redirects](/guides/customization/data-fetching#redirects))

If any step fails, the function returns `undefined`. A URL your `existsFn` knows ends the search, at whichever phase adopts it.

::: details Errors and feed pseudo-schemes
- **Errors.** An error thrown by `repairUrlFn`, `resolveUrlFn` or `cleanUrlFn` at any phase goes to `onError`, and the URL goes on as it arrived. After a `resolveUrlFn` error, a relative URL is dropped, since it has no join. An error thrown by `existsFn` or a callback at any phase, or by the parser's `parse`, `getSelfUrl` or `getItemCount` on the initial response, makes the function return `undefined`. An async callback is not awaited, so its rejection only goes to `onError`. A `getSignature` error, or a `parse` error on a later response, only skips that URL, and the search continues.
- **`feed://` and `itpc://`.** A feed pseudo-scheme doesn't say which transport to use. When the `https://` fetch throws or returns a non-2xx status, Feedcanon tries the same URL over `http://` once before giving up, so a host that only serves http still resolves. When a rewrite maps both forms to the same URL, that URL is fetched once. An explicit `https://` input, or `feed:https://`, is never retried over http. The `feed` scheme is [provisionally registered with IANA](https://www.iana.org/assignments/uri-schemes/prov/feed), from draft-obasanjo-feed-uri-scheme.
:::

### 2. Self URL Extraction

Many feeds declare their canonical URL using `atom:link rel="self"`:

```xml
<feed xmlns="http://www.w3.org/2005/Atom">
  <link
    href="https://example.com/feed.xml"
    rel="self"
    type="application/atom+xml"
  />
  ...
</feed>
```

The parser extracts this self URL from the feed content. This declared URL often represents the feed author's preferred canonical form. A server can also declare it in the HTTP `Link` response header.

::: details Self URL sources and the Link header
The default parser reads the self URL from:

- The Atom link whose `rel` is `self` or its IANA form `http://www.iana.org/assignments/relation/self`, in any case for the short name ([RFC 4287 §4.2.7.2](https://www.rfc-editor.org/rfc/rfc4287#section-4.2.7.2), [RFC 8288 §2.1.1](https://www.rfc-editor.org/rfc/rfc8288#section-2.1.1))
- `atom:link` in RSS and RDF, with the same matching
- `feed_url` in [JSON Feed 1.1](https://www.jsonfeed.org/version/1.1/)

A relative self URL resolves against the root element's `xml:base`, which itself resolves against the URL the feed came from ([RFC 3986 §5.1](https://www.rfc-editor.org/rfc/rfc3986#section-5.1)).

A server can also declare the self URL in the HTTP `Link` response header ([RFC 8288](https://www.rfc-editor.org/rfc/rfc8288#section-3)):

```
Link: <https://example.com/feed.xml>; rel="self"
```

When the header has a self link, it takes precedence over the one in the feed, as [WebSub](https://www.w3.org/TR/websub/#discovery) specifies. The feed's self link is tried only when the header's fails validation. The header's `rel` matches the same way as the feed's, IANA form included. A relative URL in the header is resolved against the response URL. Both go through the same repair, rewrites and cleaning.
:::

### 3. Self URL Validation

If a self URL exists and differs from the URL kept in Phase 1, Feedcanon validates it:

1. Fetch the self URL
2. Compare the response with the initial fetch
3. If it matches, use the self URL as the base for URL normalization

The comparison uses a two-tier matching strategy:
- **Exact match**: responses are byte-for-byte identical
- **Signature match**: the parsed feeds are the same once volatile fields are left out

If the self URL fails (e.g., wrong protocol), Feedcanon tries the alternate protocol (`https://` ↔ `http://`).

### 4. URL Probes

If probes are configured, Feedcanon tests alternate URL forms:

1. Check if any probe matches the current URL
2. Generate candidate URLs from the matching probe
3. Test each candidate sequentially via fetch + content comparison
4. If a candidate returns equivalent content, use it as the new base

This is useful for converting query parameter URLs to cleaner path-based forms:

```
https://example.com/?feed=rss2
  ↓ WordPress probe generates candidate
https://example.com/feed
  ↓ Fetch and compare → matches ✓
Use /feed as base for URL normalization
```

::: details A second probe
The search can end on a URL no probe has seen, such as the input URL without its `www.`. The probes then run once more, from that URL, unless `existsFn` knows it. A probe candidate that serves the feed becomes the new base, and the search runs again from it, within the `maxHops` limit.
:::

### 5. URL Tiers

Using the validated base URL, Feedcanon generates URL candidates by applying URL normalization tiers. Candidates are ordered from cleanest (most normalized) to least clean.

```
https://www.example.com/feed/?id=123&utm_source=twitter
  ↓ Tier 1: Strip query, www, trailing slash
https://example.com/feed
  ↓ Tier 2: Strip www, trailing slash
https://example.com/feed?id=123&utm_source=twitter
  ↓ Tier 3: Strip trailing slash
https://www.example.com/feed?id=123&utm_source=twitter
  ↓ Tier 4: Keep www and trailing slash
https://www.example.com/feed/?id=123&utm_source=twitter
```

Only Tier 1 drops the query. To remove tracking params from the other tiers too, pass a `cleanUrlFn`, which runs on the response URL before the tiers (see [URL Tiers](/guides/customization/url-tiers#strip-tracking-params)).

A feed with no items keeps its query parameters. Two empty feeds look the same, so a search or a filter that returns nothing would otherwise match the URL without it. Raise `minItems` to do the same for a feed with only a few items. Parameters your `cleanUrlFn`, a rewrite, a probe or a permanent redirect removes are still dropped, `cleanUrlFn` ones only when the cleaned URL serves the feed. So is a query the server adds itself: when `/feed` redirects temporarily to `/feed?v=123`, both end on `/feed`. After a permanent redirect, both end on `/feed?v=123`.

::: details Deviations from URI equivalence
Some tiers drop parts of a URL that [RFC 3986](https://www.rfc-editor.org/rfc/rfc3986) and [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110) treat as significant. That's safe because Feedcanon never returns such a candidate unseen: it fetches each one and keeps it only if it serves the same feed, even when your `existsFn` already knows the URL.

- **Empty query.** A bare `?` is dropped, though [RFC 3986 §6.2.3](https://www.rfc-editor.org/rfc/rfc3986#section-6.2.3) keeps it significant.
- **`www.` and trailing slash.** A host and a path segment are significant ([RFC 3986 §3.3](https://www.rfc-editor.org/rfc/rfc3986#section-3.3)), so `/feed/` and `/feed` can be different resources. Feedcanon tries the shorter form and keeps it only when the feed matches.
- **http and https.** Different protocols name different origins ([RFC 9110 §4.2.2](https://www.rfc-editor.org/rfc/rfc9110#section-4.2.2)). Feedcanon treats them as one feed when both serve it and prefers https.
:::

### 6. Candidate Testing

Each candidate is tested in order:

1. Check if the URL exists in your database (via `existsFn`)
   - If found and it serves the same feed, return it
2. Fetch the candidate URL
3. Compare with the initial response using the two-tier matching
4. Return the first candidate that matches

This ensures the cleanest working URL is selected.

::: details Known candidates and redirects
- **A candidate `existsFn` knows** is fetched before it is returned, or its response reused if this call already fetched it. One that serves a different feed or fails to fetch is skipped.
- **A candidate that redirects permanently** is not where the feed lives, so the search moves to its redirect target, whether `existsFn` knows the candidate or not. The target is checked against your `existsFn` like any candidate, and candidate testing and the HTTPS upgrade then run again from it, so entry URLs that redirect to one another reach the same result. Each target is searched from once, so two URLs that redirect to each other end the search. Once the call has seen more redirects than `maxHops`, 20 by default, the search stops moving to further targets and returns what it has. When the target is the candidate's own form under the other protocol, the URL your `existsFn` knows is returned, so the feed is not stored twice.
- **A form less clean than the winner** is looked up in `existsFn` once testing ends without a known URL: each candidate with `www.`, with a trailing slash, and with both. A known form that serves the same feed is returned in place of the winner. The forms of the input URL and of each URL the search moved away from are looked up too, and used only when they serve the feed without a permanent redirect, except one to their own form under the other protocol.
- **An HTTPS candidate that redirects permanently to HTTP** uses the HTTPS form of that target when it serves the feed. Otherwise the HTTP target is used.
:::

### 7. HTTPS Upgrade

If the winning URL uses HTTP, Feedcanon attempts an HTTPS upgrade:

1. Replace `http://` with `https://`
2. Fetch and compare with the initial response
3. If it matches, return the HTTPS URL

This ensures secure connections when available.

::: details Redirects and cleaner candidates
- **An HTTPS URL that redirects back to HTTP** is not served over HTTPS. The HTTPS form of the URL it ended on is tried next, and the HTTP URL is kept when that does not serve the feed.
- **An HTTP winner whose HTTPS form does not serve the feed** gets the HTTPS form of the URL its response ended on tried next, then of the URL its HTTPS form ended on, then of an HTTP URL `cleanUrlFn` turned into the winner. Each is tried in three forms and in this order: rewritten and cleaned, rewritten, then as it is. The first form that serves the feed over HTTPS is searched from in turn, and the cleanest form that serves the feed is returned in its place. When that form ends on an HTTP URL, the form that was searched from is returned, unless `existsFn` knows that form under either scheme, or the URL it redirects to permanently.
- **Cleaner candidates that failed over HTTP** get their HTTPS forms tested once the upgrade matches, each one alone. The first that serves the feed over HTTPS is returned, otherwise the HTTPS URL. One that ends on an HTTP URL is passed over, unless `existsFn` knows it. An HTTP and an HTTPS entry URL of the same feed usually reach the same result this way. They can differ when an HTTPS URL redirects to HTTP. Entered directly, it is kept through a temporary redirect and replaced by its HTTP target after a permanent one, while the upgrade passes it over in both cases.
- **An HTTPS URL that redirects permanently** moves the search to its target, as in candidate testing.
- **Cost.** When the HTTP winner is already the cleanest candidate and its HTTPS form serves the feed, the upgrade costs one request. Each further URL it tries costs one more, and one that redirects permanently costs a search from its target.
- **A permanent redirect target served over HTTP** is returned under its HTTPS form when that serves the feed.
:::

## Matching Strategy

Feedcanon uses two methods to compare feed responses:

### Exact Body Match

The fastest comparison: responses must be byte-for-byte identical. This catches most cases where servers return the same content for different URLs.

### Signature Match

When bodies differ (e.g., timestamps, cache headers in content), Feedcanon falls back to comparing feed signatures. The default parser serializes the whole parsed feed, with the parts that change between requests or between URLs taken out:

- Volatile fields are left out: `lastBuildDate`, `pubDate`, `link`, `generator` and `dc:date` in RSS, `updated`, `generator`, `dc:date` and the alternate link in Atom, `link` and `dc:date` in RDF, `feed_url` and `home_page_url` in JSON Feed
- The self link is cleared
- URLs on the feed's own host or on the site's host are reduced to their path, so differences in protocol, `www` or trailing slash do not count
- URLs on other hosts lose their protocol, since some feeds write those links with the protocol of the request
- Feeds on two different hosts also match when they link the same URLs and their links to those hosts or to the site's host differ only in protocol, `www` or trailing slash. Feeds that link each other's host do not, unless that host is the one their site link names

If signatures match, the feeds are considered equivalent even if the raw content differs.

::: warning Limitation
Fields inside items stay in the signature, even ones that change on every request, such as the view counts YouTube puts in `media:statistics`. Two fetches of such a feed a moment apart can then fail to match. A URL your `existsFn` knows is skipped as another feed, and the result can differ between calls. A [custom parser](/guides/customization/feed-parsing#getsignature) can leave those fields out of its signature.
:::

## Example Flow

With `rewrites: [feedburnerRewrite]`:

```
Input: https://feedproxy.google.com/example?utm_source=rss

Phase 1: Rewrite → https://feeds.feedburner.com/example (domain normalized, query cleared), then fetch
Phase 2: Extract self URL → https://feeds.feedburner.com/example
Phase 3: Validate self URL → same as response URL, skip
Phase 4: URL probes → no probes configured, skip
Phase 5: Generate candidates → every tier gives https://feeds.feedburner.com/example
Phase 6: Test candidates → same as the URL already fetched, no extra request
Phase 7: HTTPS upgrade → already HTTPS ✓

Result: https://feeds.feedburner.com/example
```

With WordPress probe enabled:

```
Input: https://example.com/?feed=rss2

Phase 1: Fetch → https://example.com/?feed=rss2
Phase 2: Extract self URL → https://example.com/?feed=rss2
Phase 3: Validate self URL → same as response URL, skip
Phase 4: URL probes → WordPress probe matches
  - Candidate: https://example.com/feed → matches ✓
  - Use /feed as base
Phase 5: Generate candidates from https://example.com/feed
Phase 6: Test candidates → https://example.com/feed works ✓
Phase 7: HTTPS upgrade → already HTTPS ✓

Result: https://example.com/feed
```
