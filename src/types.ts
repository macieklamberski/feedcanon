import type { MaybePromise, NormalizeOptions, Nullish } from 'trousse'

// Default feed type from feedsmith parser. Uses inline typeof import() because tsdown strips
// `import type` in .d.ts files, breaking type resolution. Can be simplified once feedsmith exports
// a ParsedFeed type directly.
export type DefaultParserResult = ReturnType<typeof import('feedsmith').parseFeed<string>>

// Parser adapter interface for generic feed parser support.
export type ParserAdapter<T> = {
  parse: (body: string) => MaybePromise<T | undefined>
  getSelfUrl: (parsed: T, responseUrl?: string) => string | undefined
  getSignature: (parsed: T, responseUrl: string, comparedUrls?: Array<string>) => string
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
export type Tier = Omit<
  NormalizeOptions,
  'stripQueryParams' | 'stripRootSlash' | 'normalizeUnicode'
> & {
  /** @deprecated No effect in a tier: candidates are parsed as URLs, restoring the root `/`. */
  stripRootSlash?: boolean
  /** @deprecated No effect in a tier: candidates come from a parsed, percent-encoded URL. */
  normalizeUnicode?: boolean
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

// The step of findCanonical a fetch or a match belongs to. A step's own lookups, such as the
// rewritten or cleaned form of a URL it adopts, belong to it too.
export type SearchPhase = 'initial' | 'selfUrl' | 'probe' | 'candidate' | 'httpsUpgrade'

export type PhaseData = {
  phase: SearchPhase
}

export type CompleteData = {
  inputUrl: string
  url: string | undefined // The URL findCanonical returns
  fetchCount: number // Requests made, failed ones included
  matchedUrls: Array<string> // URLs that served the same feed, in the order they matched
}

// Callback fired after each fetch operation.
export type OnFetchFn<TResponse extends FetchFnResponse = FetchFnResponse> = (
  data: FetchResponseData<TResponse> & PhaseData,
) => void

// Callback fired when a URL successfully matches the initial response.
export type OnMatchFn<TFeed = unknown, TResponse extends FetchFnResponse = FetchFnResponse> = (
  data: FeedResponseData<TFeed, TResponse> & PhaseData,
) => void

// Callback fired once when findCanonical ends, whether it found a URL or not.
export type OnCompleteFn = (data: CompleteData) => void

// Callback fired when existsFn found the URL findCanonical returns.
export type OnExistsFn<T> = (data: ExistsData<T>) => void

// Callback fired once with the URL findCanonical returns, and the response that served it.
export type OnCanonicalFn<TFeed = unknown, TResponse extends FetchFnResponse = FetchFnResponse> = (
  data: FeedResponseData<TFeed, TResponse>,
) => void

// Options for findCanonical function.
export type FindCanonicalOptions<
  TFeed = DefaultParserResult,
  TResponse extends FetchFnResponse = FetchFnResponse,
  TExisting = unknown,
> = {
  parser?: ParserAdapter<TFeed> // Required to extract selfUrl from feed
  fetchFn?: FetchFn<TResponse>
  cleanUrlFn?: (url: string) => string // Clean URLs before candidate generation (e.g., strip tracking params)
  existsFn?: ExistsFn<TExisting> // Check if URLs exist in database
  rewrites?: Array<Rewrite> // URL rewrites (e.g., FeedBurner)
  probes?: Array<Probe> // URL probes (e.g., WordPress query param → path)
  tiers?: Array<Tier> // Normalization tiers (cleanest to least clean)
  maxHops?: number // After this many redirects in one call, stop searching from further redirect targets (default: 20)
  onFetch?: OnFetchFn<TResponse> // Called after each fetch operation
  onMatch?: OnMatchFn<TFeed, TResponse> // Called when a URL matches the initial response
  onExists?: OnExistsFn<TExisting> // Called when existsFn found the returned URL
  onCanonical?: OnCanonicalFn<TFeed, TResponse> // Called with the returned URL and its response
  onComplete?: OnCompleteFn // Called once at the end, with or without a URL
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
