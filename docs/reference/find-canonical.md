---
title: "Reference: findCanonical"
---

# findCanonical

The main function to find the canonical URL for a feed.

### `findCanonical()`

Finds the canonical URL for a given feed URL by fetching, parsing, and testing URL candidates.

#### Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `inputUrl` | `string` | The feed URL to canonicalize |
| `options` | `object` | Optional configuration |

#### Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `parser` | [`ParserAdapter`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) | [`defaultParser`](https://github.com/macieklamberski/feedcanon/blob/main/src/defaults.ts) | Custom feed parser. See [Feed Parsing](/guides/customization/feed-parsing) |
| `fetchFn` | [`FetchFn`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) | [`defaultFetch`](https://github.com/macieklamberski/feedcanon/blob/main/src/defaults.ts) | Custom fetch function. See [Data Fetching](/guides/customization/data-fetching) |
| `repairUrlFn` | [`RepairUrlFn`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) | `repairUrl` from [trousse](https://github.com/macieklamberski/trousse) | Repairs the input URL, the feed's `xml:base` and each self URL before they are resolved. `baseUrl` is the response URL for `xml:base`, and `xml:base` or the response URL for a self URL, the `Link` header's included. A redirect target or a response URL is not repaired. Pass `(url) => url` to turn the repair off. An input URL without a scheme, such as `example.com/feed`, gets `https://` either way. It can run more than once on one URL, so its own answer must come back from it unchanged |
| `resolveUrlFn` | [`ResolveUrlFn`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) | `resolveUrl` from [trousse](https://github.com/macieklamberski/trousse) | Joins a repaired URL to its base: the input URL, the feed's `xml:base` to the response URL, and each self URL to `xml:base` or the response URL. Only an absolute http(s) URL it returns is used. It also gets every other URL before it is fetched or returned, a redirect target, a response URL, a rewrite, a probe and a tier candidate included. A URL it returns `undefined` for is never fetched or returned. The one exception is a redirect followed inside `fetchFn`, which Feedcanon sees only once it has ended. When a successful response to the input URL ended on a refused URL, the call returns `undefined`. A later response that ended on one counts as a failed request. Like `repairUrlFn`, it must give its own answer back unchanged |
| `cleanUrlFn` | `(url: string) => string \| undefined` | — | Clean URLs before candidate generation (e.g. [urlpurify](https://github.com/macieklamberski/urlpurify)). Query edits are trusted, a changed host or path is verified first. A URL it answers `undefined` or blank for is never returned. See [URL Tiers](/guides/customization/url-tiers#strip-tracking-params) |
| `existsFn` | [`ExistsFn`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) | — | Database lookup function. See [Using Callbacks](/guides/callbacks#onexists) |
| `tiers` | [`Tier[]`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) | [`defaultTiers`](https://github.com/macieklamberski/feedcanon/blob/main/src/defaults.ts) | URL normalization tiers. See [URL Tiers](/guides/customization/url-tiers) |
| `rewrites` | [`Rewrite[]`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) | — | URL rewrites. See [URL Rewrites](/guides/customization/url-rewrites) |
| `probes` | [`Probe[]`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) | — | URL probes for testing alternate URL forms. See [URL Probes](/guides/customization/url-probes) |
| `maxHops` | `number` | `20` | After this many redirects in one call, the search stops moving to further redirect targets. Every redirect counts, temporary ones and those of failed requests included. With `0` the search never moves to a redirect target. The search also stops moving after twice as many targets, which only a `cleanUrlFn` that returns a new URL on every call reaches. A value that is not a finite number counts as the default. See [How It Works](/how-it-works) |
| `onFetch` | [`OnFetchFn`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) | — | Callback after each fetch. See [Using Callbacks](/guides/callbacks#onfetch) |
| `onMatch` | [`OnMatchFn`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) | — | Callback when URL matches. See [Using Callbacks](/guides/callbacks#onmatch) |
| `onExists` | [`OnExistsFn`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) | — | Callback when URL exists. See [Using Callbacks](/guides/callbacks#onexists) |
| `onCanonical` | [`OnCanonicalFn`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) | — | Callback with the returned URL and the response that served it, the place to read the canonical response. See [Using Callbacks](/guides/callbacks#oncanonical) |
| `onError` | [`OnErrorFn`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) |  | Callback with each error the lookup catches, and an `ErrorContext` naming the `phase` it came from and the `url` it was working on. An error `onError` throws is ignored |

#### Returns

`Promise<string | undefined>`: The canonical URL, or `undefined` if the feed is invalid or unreachable. An error thrown by `repairUrlFn`, `resolveUrlFn` or `cleanUrlFn` goes to `onError` with the option's name as the `phase`, which can hear the same error more than once, and the URL goes on as it arrived, or is dropped when `resolveUrlFn` fails on a relative URL. So does a promise any of them returns, since all three are sync. An error thrown by any other option you pass in, such as `existsFn` or `onMatch`, resolves to `undefined` as well, and goes to `onError`. A few errors only skip one step and the lookup carries on: a rewrite or probe that throws, and a parser that throws on a candidate's body. These go to `onError` too. A `fetchFn` that throws is a failed request and is not reported.

#### Example

```typescript
import { findCanonical } from 'feedcanon'

const url = await findCanonical('https://www.example.com/feed/?utm_source=rss')

// 'https://example.com/feed'
```
