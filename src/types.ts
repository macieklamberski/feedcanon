import type {
  CleanUrlFn,
  MaybePromise,
  NormalizeOptions,
  Nullish,
  RepairUrlFn,
  ResolveUrlFn,
  UrlHookName,
} from 'trousse'

export type { CleanUrlFn, RepairUrlFn, ResolveUrlFn } from 'trousse'

// Default feed type from feedsmith parser. Uses inline typeof import() because tsdown strips
// `import type` in .d.ts files, breaking type resolution. Can be simplified once feedsmith exports
// a ParsedFeed type directly.
export type DefaultParserResult = ReturnType<typeof import('feedsmith').parseFeed<string>>

// Parser adapter interface for generic feed parser support. findCanonical repairs and resolves the
// self URL getSelfUrl returns. A join getSelfUrl makes itself, such as one against xml:base, goes
// through the resolveUrlFn it gets, which repairs the URL first.
export type ParserAdapter<T> = {
  parse: (body: string) => MaybePromise<T | undefined>
  getSelfUrl: (
    parsed: T,
    responseUrl?: string,
    repairUrlFn?: RepairUrlFn,
    resolveUrlFn?: ResolveUrlFn,
  ) => string | undefined
  getSignature: (parsed: T, responseUrl: string, comparedUrls?: Array<string>) => string
  getItemCount?: (parsed: T) => number
}

// URL rewrite for domain-specific normalization (e.g., FeedBurner domain aliasing).
export type Rewrite = {
  match: (url: URL) => boolean
  rewrite: (url: URL) => URL
}

// URL Probe for generating and validating alternate URL candidates.
export type Probe = {
  match: (url: URL) => boolean
  getCandidates: (url: URL) => Array<string>
}

// Normalization tier options for findCanonical. Removing query params is left to cleanUrlFn.
// Candidates are parsed as URLs, which restores the root `/`, and come from a parsed URL that is
// already percent-encoded, so stripRootSlash and normalizeUnicode would have no effect.
export type Tier = Omit<
  NormalizeOptions,
  'stripQueryParams' | 'stripRootSlash' | 'normalizeUnicode'
> & {
  /** @deprecated Use `stripFragment` instead. Removed in 4.0.0. */
  stripHash?: boolean
  /** @deprecated Use `stripScheme` instead, which wins when both are set. Removed in 4.0.0. */
  stripProtocol?: boolean
}

export type FetchResponseData<TResponse extends FetchFnResponse = FetchFnResponse> = {
  url: string
  response: TResponse
}

export type FeedResponseData<
  TFeed = unknown,
  TResponse extends FetchFnResponse = FetchFnResponse,
> = {
  url: string
  response: TResponse
  feed: TFeed
}

export type ExistsData<T> = {
  url: string
  data: T
}

// Callback fired after each fetch operation.
export type OnFetchFn<TResponse extends FetchFnResponse = FetchFnResponse> = (
  data: FetchResponseData<TResponse>,
) => void

// Callback fired when a URL successfully matches the initial response.
export type OnMatchFn<TFeed = unknown, TResponse extends FetchFnResponse = FetchFnResponse> = (
  data: FeedResponseData<TFeed, TResponse>,
) => void

// Callback fired when existsFn found the URL findCanonical returns.
export type OnExistsFn<T> = (data: ExistsData<T>) => void

// Callback fired once with the URL findCanonical returns, and the response that served it.
export type OnCanonicalFn<TFeed = unknown, TResponse extends FetchFnResponse = FetchFnResponse> = (
  data: FeedResponseData<TFeed, TResponse>,
) => void

// Where findCanonical caught an error, and the URL it was working on.
export type ErrorContext = {
  phase:
    | Extract<UrlHookName, 'repairUrlFn' | 'resolveUrlFn' | 'cleanUrlFn'>
    | 'existsFn'
    | 'parser'
    | 'rewrite'
    | 'probe'
    | 'onFetch'
    | 'onMatch'
    | 'onExists'
    | 'onCanonical'
    | 'unknown'
  url?: string
}

// Callback fired with each error findCanonical catches instead of passing on.
export type OnErrorFn = (error: unknown, context: ErrorContext) => void

// Options for findCanonical function.
export type FindCanonicalOptions<
  TFeed = DefaultParserResult,
  TResponse extends FetchFnResponse = FetchFnResponse,
  TExisting = unknown,
> = {
  parser?: ParserAdapter<TFeed> // Required to extract selfUrl from feed
  fetchFn?: FetchFn<TResponse>
  repairUrlFn?: RepairUrlFn // Repair the input URL, xml:base and self URLs before resolving them (default: repairUrl from trousse)
  resolveUrlFn?: ResolveUrlFn // Join the input URL, xml:base and self URLs to their base, and refuse any URL (default: resolveUrl from trousse)
  cleanUrlFn?: CleanUrlFn // Clean URLs before candidate generation (e.g., strip tracking params)
  existsFn?: ExistsFn<TExisting> // Check if URLs exist in database
  rewrites?: Array<Rewrite> // URL rewrites (e.g., FeedBurner)
  probes?: Array<Probe> // URL probes (e.g., WordPress query param → path)
  tiers?: Array<Tier> // Normalization tiers (cleanest to least clean)
  minItems?: number // A feed with fewer items keeps its query, when the parser counts items (default: 1)
  maxHops?: number // After this many redirects in one call, stop searching from further redirect targets (default: 20)
  onFetch?: OnFetchFn<TResponse> // Called after each fetch operation
  onMatch?: OnMatchFn<TFeed, TResponse> // Called when a URL matches the initial response
  onExists?: OnExistsFn<TExisting> // Called when existsFn found the returned URL
  onCanonical?: OnCanonicalFn<TFeed, TResponse> // Called with the returned URL and its response
  onError?: OnErrorFn // Called with an error thrown by a url hook, existsFn, a callback, the parser, a rewrite or a probe
}

// Options for fetch function.
export type FetchFnOptions = {
  method?: 'GET' | 'HEAD' | 'POST'
  headers?: Record<string, string>
  body?: string
}

// Callback to check if URLs exist in database (early termination). Returns data if URL exists,
// null or undefined otherwise.
export type ExistsFn<T = unknown> = (url: string) => MaybePromise<Nullish<T>>

// One redirect response in a chain: the URL that was requested and the 3xx status it returned.
export type FetchFnRedirect = {
  url: string
  status: number
}

// Response from fetch function (normalized across adapters).
export type FetchFnResponse = {
  headers: Headers
  body: string
  url: string // Final URL after redirects
  status: number
  redirects?: Array<FetchFnRedirect> // Redirects followed to reach url, in order
}

// Custom fetch function type (adapter interface).
export type FetchFn<TResponse extends FetchFnResponse = FetchFnResponse> = (
  url: string,
  options?: FetchFnOptions,
) => MaybePromise<TResponse>
