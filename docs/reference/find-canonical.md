---
title: "Reference: findCanonical"
---

# `findCanonical`

The main function to find the canonical URL for a feed.

### `findCanonical()`

Finds the canonical URL for a given feed URL by fetching, parsing, and testing URL candidates.

#### Parameters

| Parameter | Type | Description |
|-----------|------|-------------|
| `inputUrl` | `string` | The feed URL to canonicalize |
| `options` | [`FindCanonicalOptions`](/reference/types#findcanonicaloptions) | Optional configuration |

#### Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `parser` | [`ParserAdapter`](/reference/types#parseradapter) | [`defaultParser`](#defaults) | Custom feed parser. See [Feed Parsing](/guides/customization/feed-parsing) |
| `fetchFn` | [`FetchFn`](/reference/types#fetchfn) | [`defaultFetch`](#defaults) | Custom fetch function. See [Data Fetching](/guides/customization/data-fetching) |
| `repairUrlFn` | [`RepairUrlFn`](/reference/types#repairurlfn) | `repairUrl` from [trousse](https://github.com/macieklamberski/trousse) | Repairs the input URL, the feed's `xml:base` and each self URL before they are resolved. `baseUrl` is the response URL for `xml:base`, and `xml:base` or the response URL for a self URL, the `Link` header's included. A redirect target or a response URL is not repaired. Pass `(url) => url` to turn the repair off |
| `resolveUrlFn` | [`ResolveUrlFn`](/reference/types#resolveurlfn) | `resolveUrl` from [trousse](https://github.com/macieklamberski/trousse) | Joins a repaired URL to its base: the input URL, the feed's `xml:base` to the response URL, and each self URL to `xml:base` or the response URL. Only an absolute http(s) URL it returns is used. A URL it returns `undefined` for is never fetched or returned |
| `cleanUrlFn` | [`CleanUrlFn`](/reference/types#cleanurlfn) | — | Clean URLs before candidate generation (e.g. [urlpurifier](https://github.com/macieklamberski/urlpurifier)). A changed URL is used only once it serves the same feed. A blank answer keeps the URL as it is. See [URL Tiers](/guides/customization/url-tiers#strip-tracking-params) |
| `existsFn` | [`ExistsFn`](/reference/types#existsfn) | — | Database lookup function. See [Using Callbacks](/guides/callbacks#onexists) |
| `tiers` | [`Array<Tier>`](/reference/types#tier) | [`defaultTiers`](#defaults) | URL normalization tiers. See [URL Tiers](/guides/customization/url-tiers) |
| `rewrites` | [`Array<Rewrite>`](/reference/types#rewrite) | — | URL rewrites. See [URL Rewrites](/guides/customization/url-rewrites) |
| `probes` | [`Array<Probe>`](/reference/types#probe) | — | URL probes for testing alternate URL forms. See [URL Probes](/guides/customization/url-probes) |
| `minItems` | `number` | `1` | A feed with fewer items keeps its query, since two feeds with few or no items can look the same. With `0` every feed is compared the same way, however few items it has. A value that is not a finite number counts as the default. It needs a parser with [`getItemCount`](/guides/customization/feed-parsing#getitemcount), which the default one has |
| `maxHops` | `number` | `20` | After this many redirects in one call, the search stops moving to further redirect targets. Every redirect counts, temporary ones and those of failed requests included. With `0` the search runs once and never moves to a redirect target. The search also runs again from at most twice as many further URLs, such as redirect targets. A value that is not a finite number counts as the default. See [How It Works](/how-it-works) |
| `onFetch` | [`OnFetchFn`](/reference/types#callbacks) | — | Callback after each fetch. See [Using Callbacks](/guides/callbacks#onfetch) |
| `onMatch` | [`OnMatchFn`](/reference/types#callbacks) | — | Callback when URL matches. See [Using Callbacks](/guides/callbacks#onmatch) |
| `onExists` | [`OnExistsFn`](/reference/types#callbacks) | — | Callback when URL exists. See [Using Callbacks](/guides/callbacks#onexists) |
| `onCanonical` | [`OnCanonicalFn`](/reference/types#callbacks) | — | Callback with the returned URL and the response that served it, the place to read the canonical response. See [Using Callbacks](/guides/callbacks#oncanonical) |
| `onError` | [`OnErrorFn`](/reference/types#callbacks) | — | Callback with each error the lookup catches, and an [`ErrorContext`](/reference/types#errorcontext) naming the `phase` it came from and the `url` it was working on. An error `onError` throws is ignored. See [Using Callbacks](/guides/callbacks#onerror) |

#### Defaults

The default values are exported, so your own options can build on them:

| Export | Description |
|--------|-------------|
| `defaultParser` | Parses the feed with Feedsmith |
| `defaultFetch` | Fetches with native `fetch`. See [Data Fetching](/guides/customization/data-fetching) |
| `defaultTiers` | The four tiers listed in [URL Tiers](/guides/customization/url-tiers) |

For example, a parser that ignores the self URL of the feed:

```typescript
import { defaultParser, findCanonical } from 'feedcanon'

const url = await findCanonical('https://example.com/feed', {
  parser: {
    ...defaultParser,
    getSelfUrl: () => undefined,
  },
})
```

The `feedcanon/defaults` entry point exports the same three and `defaultNormalizeOptions`. Those are options for `normalizeUrl` from [trousse](https://github.com/macieklamberski/trousse), which turn a URL into a short form for comparing. `findCanonical` does not use them.

```typescript
import { defaultNormalizeOptions } from 'feedcanon/defaults'
import { normalizeUrl } from 'trousse'

normalizeUrl('https://www.example.com/feed/?b=2&a=1#top', defaultNormalizeOptions)
// 'example.com/feed?a=1&b=2'
```

#### Returns

`Promise<string | undefined>`: The canonical URL, or `undefined` if the feed is invalid or unreachable. An error thrown by `repairUrlFn`, `resolveUrlFn` or `cleanUrlFn` goes to `onError` with the option's name as the `phase`, and the URL goes on as it arrived, or is dropped when `resolveUrlFn` fails on a relative URL. A promise any of them returns goes to `onError` too, since all three are sync, but a URL that `resolveUrlFn` answers with a promise is always dropped. An error thrown by any other option you pass in, such as `existsFn` or `onMatch`, resolves to `undefined` as well, and goes to `onError`. A few errors only skip one step and the lookup carries on: a rewrite or probe that throws, and a parser that throws on a candidate's body. These go to `onError` too, and so does a rejection of an async callback, which is not awaited. A `fetchFn` that throws is a failed request and is not reported.

#### Example

```typescript
import { findCanonical } from 'feedcanon'

const url = await findCanonical('https://www.example.com/feed/?utm_source=rss')

// 'https://example.com/feed'
```
