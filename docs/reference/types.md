---
title: "Reference: Types"
---

# Types

All types below are exported from the main `feedcanon` package:

```typescript
import type { FetchFn, FindCanonicalOptions, ParserAdapter } from 'feedcanon'
```

## Options

### `FindCanonicalOptions`

The second argument of [`findCanonical`](/reference/find-canonical#options). It takes three type parameters:

| Parameter | Default | Description |
|-----------|---------|-------------|
| `TFeed` | [`DefaultParserResult`](#defaultparserresult) | What the `parser` returns, passed to `onMatch` and `onCanonical` as `feed` |
| `TResponse` | [`FetchFnResponse`](#fetchfnresponse) | What the `fetchFn` returns, passed to the callbacks as `response` |
| `TExisting` | `unknown` | What the `existsFn` returns, passed to `onExists` as `data` |

## URL Functions

All three are synchronous. See [`findCanonical`](/reference/find-canonical#options) for when each one runs.

### `RepairUrlFn`

Fixes a broken URL before it is resolved:

```typescript
type RepairUrlFn = (url: string, baseUrl?: string) => string
```

### `ResolveUrlFn`

Joins a URL to its base. A URL it returns `undefined` for is not used:

```typescript
type ResolveUrlFn = (url: string, baseUrl?: string) => string | undefined
```

### `CleanUrlFn`

Removes parts of a URL, such as tracking params. `undefined` or a blank string keeps the URL as it is:

```typescript
type CleanUrlFn = (url: string) => string | undefined
```

## Fetching

See [Data Fetching](/guides/customization/data-fetching) for examples with popular HTTP clients.

### `FetchFn`

```typescript
type FetchFn<TResponse extends FetchFnResponse = FetchFnResponse> = (
  url: string,
  options?: FetchFnOptions,
) => TResponse | Promise<TResponse>
```

### `FetchFnOptions`

Feedcanon itself never passes these. They let one fetch function serve other code too.

| Property | Type | Description |
|----------|------|-------------|
| `method` | `'GET' \| 'HEAD' \| 'POST'` | HTTP method |
| `headers` | `Record<string, string>` | Request headers |
| `body` | `string` | Request body |

### `FetchFnResponse`

| Property | Type | Description |
|----------|------|-------------|
| `url` | `string` | Final URL after redirects |
| `status` | `number` | HTTP status code |
| `headers` | `Headers` | Response headers |
| `body` | `string` | Response body |
| `redirects` | [`Array<FetchFnRedirect>`](#fetchfnredirect) | Optional. Redirects followed to reach `url`, in order. See [Redirects](/guides/customization/data-fetching#redirects) |

### `FetchFnRedirect`

| Property | Type | Description |
|----------|------|-------------|
| `url` | `string` | The URL that was requested |
| `status` | `number` | The 3xx status it returned |

## Parsing

### `ParserAdapter`

The methods of a custom parser. See [Feed Parsing](/guides/customization/feed-parsing) for what each one returns.

```typescript
type ParserAdapter<T> = {
  parse: (body: string) => T | undefined | Promise<T | undefined>
  getSelfUrl: (
    parsed: T,
    responseUrl?: string,
    repairUrlFn?: RepairUrlFn,
    resolveUrlFn?: ResolveUrlFn,
  ) => string | undefined
  getSignature: (parsed: T, responseUrl: string, comparedUrls?: Array<string>) => string
  getItemCount?: (parsed: T) => number
}
```

### `DefaultParserResult`

What the default parser returns: the result of `parseFeed` from [Feedsmith](https://github.com/macieklamberski/feedsmith). It holds the `format` of the feed and the parsed `feed`. Check `format` before reading a field, since each format has its own:

```typescript
import { type DefaultParserResult, findCanonical } from 'feedcanon'

const getTitle = (parsed: DefaultParserResult) => {
  if (parsed.format === 'atom') {
    return parsed.feed.title?.value
  }

  return parsed.feed.title
}

const url = await findCanonical('https://example.com/feed', {
  onCanonical: ({ url, feed }) => {
    console.log(url, getTitle(feed))
  },
})
```

## URL Forms

### `Tier`

The URL normalization options of one tier. All are optional booleans, and one that is left out is off. See [URL Tiers](/guides/customization/url-tiers#normalization-options) for the list.

### `Rewrite`

See [URL Rewrites](/guides/customization/url-rewrites).

```typescript
type Rewrite = {
  match: (url: URL) => boolean
  rewrite: (url: URL) => URL
}
```

### `Probe`

See [URL Probes](/guides/customization/url-probes).

```typescript
type Probe = {
  match: (url: URL) => boolean
  getCandidates: (url: URL) => Array<string>
}
```

## Database Lookup

### `ExistsFn`

Returns your data when the URL exists, `null` or `undefined` otherwise. See [`onExists`](/guides/callbacks#onexists) for the URLs it receives.

```typescript
type ExistsFn<T = unknown> = (
  url: string,
) => T | null | undefined | Promise<T | null | undefined>
```

## Callbacks

Each callback gets one object, except `onError`, which gets the error and its context. See [Using Callbacks](/guides/callbacks) for when each one fires.

| Type | Receives |
|------|----------|
| `OnFetchFn<TResponse>` | `{ url: string, response: TResponse }` |
| `OnMatchFn<TFeed, TResponse>` | `{ url: string, response: TResponse, feed: TFeed }` |
| `OnExistsFn<T>` | `{ url: string, data: T }` |
| `OnCanonicalFn<TFeed, TResponse>` | `{ url: string, response: TResponse, feed: TFeed }` |
| `OnErrorFn` | `error: unknown`, `context: ErrorContext` |

### `ErrorContext`

Tells where an error came from.

| Property | Type | Description |
|----------|------|-------------|
| `phase` | `string` | The part that failed, one of the values below |
| `url` | `string` | The URL it was working on. Missing when `phase` is `unknown` |

The `phase` also decides what happens next:

| `phase` | Error thrown by | What happens |
|---------|-----------------|--------------|
| `repairUrlFn` | The `repairUrlFn` option | The URL is used as it arrived |
| `resolveUrlFn` | The `resolveUrlFn` option | The URL is used as it arrived. A relative one is dropped |
| `cleanUrlFn` | The `cleanUrlFn` option | The URL is used as it arrived |
| `rewrite` | A method of a rewrite | The URL is not rewritten |
| `probe` | A method of a probe | No probe is used |
| `parser` | A method of the parser | On the first response, `findCanonical` returns `undefined`. When comparing another URL, that URL is skipped |
| `existsFn` | The `existsFn` option | `findCanonical` returns `undefined` |
| `onFetch`, `onMatch`, `onExists`, `onCanonical` | That callback | `findCanonical` returns `undefined`. When an async callback rejects, the search goes on |
| `unknown` | Anything else | `findCanonical` returns `undefined` |
