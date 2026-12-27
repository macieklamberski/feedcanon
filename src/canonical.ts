import {
  addMissingScheme,
  type ComposedUrlHooks,
  callQuietly,
  composeUrlHooks,
  createUrlSpellings,
  createUrlVariants,
  getWwwPair,
  isFiniteNumber,
  isFunction,
  isNullish,
  isPresent,
  isThenable,
  normalizeUrl,
  parseHttpUrl,
  parseUrl,
  setKey,
  type UrlHookThrowFn,
  upgradeScheme,
} from 'trousse'
import { defaultFetch, defaultParser, defaultTiers } from './defaults.js'
import type {
  DefaultParserResult,
  ErrorContext,
  ExistsFn,
  FetchFnResponse,
  FindCanonicalOptions,
  ParserAdapter,
} from './types.js'
import { getLinkHeaderSelfUrl } from './utils/links.js'
import { applyProbes, applyRewrites } from './utils/urls.js'

// A URL findCanonical returns, with the existsFn data when existsFn knows it, and the response
// that served it, with its feed.
type CanonicalResult = {
  url: string
  uncleanedUrl?: string // The URL the response came from, when url is its unfetched cleaned form
  data?: unknown
  response: FetchFnResponse
  feed: unknown
}

// What testing a list of candidates ends on. A result is moved when it is the target of a
// permanent redirect that existsFn does not know, which is where the search goes on.
type CandidateTest = {
  result: CanonicalResult
  isMoved: boolean
}

// The options resolveCanonical runs with: findCanonical composes the url hooks.
// biome-ignore lint/suspicious/noExplicitAny: Same as the findCanonical implementation.
type ResolveOptions = FindCanonicalOptions<any, FetchFnResponse, unknown> & {
  hooks: ComposedUrlHooks
  cleanServedUrl: ComposedUrlHooks['cleanUrl'] // cleanUrlFn alone, so resolveUrlFn edits nothing
}

const permanentRedirectStatuses = [301, 308]

// createUrlVariants gives a subdomain its www. form only when the URL is spelled with one, and a
// caller can have the feed stored under that form.
const addWww = (url: string): string => {
  // biome-ignore lint/plugin/noUrlHookBypass: Rewrites the host of a url the hooks already resolved.
  const parsed = parseHttpUrl(url)
  const hostname = parsed && getWwwPair(parsed.hostname).at(-1)

  if (hostname) {
    parsed.hostname = hostname
  }

  return parsed?.href ?? url
}

// The query of a URL with its parameters sorted and their encoding normalized, so two spellings of
// one query compare equal.
const getComparableQuery = (url: string): string | undefined => {
  const comparableUrl = normalizeUrl(url, { sortQueryParams: true, normalizeEncoding: true })

  // biome-ignore lint/plugin/noUrlHookBypass: Reads the query of a url the hooks already resolved.
  return parseUrl(comparableUrl)?.search
}

// A URL without the parts a server's redirects often change along the way, its parameters sorted.
const getComparableUrl = (url: string): string => {
  return normalizeUrl(url, {
    stripScheme: true,
    stripWww: true,
    stripTrailingSlash: true,
    sortQueryParams: true,
  })
}

// Overload 1: Default DefaultParserResult, parser optional.
export function findCanonical<
  TResponse extends FetchFnResponse = FetchFnResponse,
  TExisting = unknown,
>(
  inputUrl: string,
  options?: Omit<FindCanonicalOptions<DefaultParserResult, TResponse, TExisting>, 'parser'>,
): Promise<string | undefined>

// Overload 2: Custom TFeed, parser required.
export function findCanonical<
  TFeed,
  TResponse extends FetchFnResponse = FetchFnResponse,
  TExisting = unknown,
>(
  inputUrl: string,
  options: FindCanonicalOptions<TFeed, TResponse, TExisting> & { parser: ParserAdapter<TFeed> },
): Promise<string | undefined>

// Implementation uses 'any' for TFeed to avoid variance issues with parser default. Type safety is
// enforced by the overload signatures above. An error thrown by repairUrlFn, resolveUrlFn or
// cleanUrlFn goes to onError and the url goes on as it arrived. One thrown by existsFn or a
// callback resolves to undefined and goes to onError. A rejection of an async callback only goes to
// onError.
export async function findCanonical(
  inputUrl: string,
  // biome-ignore lint/suspicious/noExplicitAny: Necessary for function overloads.
  options?: FindCanonicalOptions<any, FetchFnResponse, unknown>,
): Promise<string | undefined> {
  const onThrow: UrlHookThrowFn = (error, { hook, url }) => {
    // findCanonical passes no match hook, so none can throw.
    if (hook !== 'matchUrlFn') {
      callQuietly(options?.onError, error, { phase: hook, url })
    }
  }

  const hooks = composeUrlHooks({
    repairUrlFn: options?.repairUrlFn,
    resolveUrlFn: options?.resolveUrlFn,
    cleanUrlFn: options?.cleanUrlFn,
    onThrow,
  })
  const cleaningHooks = composeUrlHooks({ cleanUrlFn: options?.cleanUrlFn, onThrow })

  // Set when existsFn or a callback throws, so the catch below reports where the error came from.
  let errorContext: ErrorContext | undefined

  const reportRejection = async (
    phase: ErrorContext['phase'],
    url: string,
    promise: PromiseLike<unknown>,
  ): Promise<void> => {
    try {
      await promise
    } catch (error) {
      callQuietly(options?.onError, error, { phase, url })
    }
  }

  const runCallback = (
    phase: ErrorContext['phase'],
    url: string,
    callback: () => unknown,
  ): void => {
    try {
      const returned = callback()

      // An async callback is not awaited, so its rejection is reported and stops nothing.
      if (isThenable(returned)) {
        void reportRejection(phase, url, returned)
      }
    } catch (error) {
      errorContext = { phase, url }
      throw error
    }
  }

  const guardedExistsFn: ExistsFn = async (url) => {
    try {
      return await options?.existsFn?.(url)
    } catch (error) {
      errorContext = { phase: 'existsFn', url }
      throw error
    }
  }

  try {
    const result = await resolveCanonical(inputUrl, {
      ...options,
      hooks,
      cleanServedUrl: cleaningHooks.unrepaired.cleanUrl,
      existsFn: options?.existsFn ? guardedExistsFn : undefined,
      onFetch: (data) => {
        runCallback('onFetch', data.url, () => options?.onFetch?.(data))
      },
      onMatch: (data) => {
        runCallback('onMatch', data.url, () => options?.onMatch?.(data))
      },
    })

    if (!result) {
      return
    }

    const { url, data, response, feed } = result

    if (isPresent(data)) {
      runCallback('onExists', url, () => options?.onExists?.({ url, data }))
    }

    runCallback('onCanonical', url, () => options?.onCanonical?.({ url, response, feed }))

    return url
  } catch (error) {
    callQuietly(options?.onError, error, errorContext ?? { phase: 'unknown' })
  }
}

const resolveCanonical = async (
  inputUrl: string,
  options: ResolveOptions,
): Promise<CanonicalResult | undefined> => {
  const {
    parser = defaultParser,
    fetchFn = defaultFetch,
    hooks,
    cleanServedUrl,
    existsFn,
    tiers = defaultTiers,
    rewrites = [],
    probes = [],
    maxHops: maxHopsOption,
    onFetch,
    onMatch,
    onError,
  } = options

  // A rewrite that throws leaves the URL as it was.
  const rewriteUrl = (url: string): string => {
    return applyRewrites(url, rewrites, (error) => {
      callQuietly(onError, error, { phase: 'rewrite', url })
    })
  }

  const rejections: Record<string, boolean> = {}

  const cleanUrl = (url: string): string | undefined => {
    const cleanedUrl = parseHttpHref(url) && cleanServedUrl(url)

    setKey(rejections, url, !cleanedUrl)

    // A cleaned url resolveUrlFn refuses is not used, and the url it was cleaned from is kept.
    if (!cleanedUrl || !parseHttpHref(cleanedUrl)) {
      return
    }

    return cleanedUrl
  }

  // A URL cleanUrlFn answers blank for is rejected: it counts as one that does not serve the feed.
  // A tier candidate is asked about only once it served the feed or existsFn knows it, since most
  // candidates do neither.
  const isRejected = (url: string): boolean => {
    if (!Object.hasOwn(rejections, url)) {
      cleanUrl(url)
    }

    return rejections[url]
  }

  // Infinity would never run out, so only a finite number replaces the default.
  let maxHops = 20

  if (isFiniteNumber(maxHopsOption)) {
    maxHops = maxHopsOption
  }

  // The href of a URL no repair may touch: a response or redirect URL, or one made from it. None
  // for a URL resolveUrlFn refuses. The href never comes from the answer of resolveUrlFn, which can
  // name another host, a URL nobody fetched.
  const parseHttpHref = (url: string): string | undefined => {
    if (!hooks.unrepaired.resolveUrl(url)) {
      return
    }

    // biome-ignore lint/plugin/noUrlHookBypass: A response or redirect url is read as the server sent it, never repaired.
    return parseHttpUrl(url)?.href
  }

  // Phase 1: Initial fetch.
  const initialRequestUrls: Array<string> = []

  // `example.com/feed` and feed:// name no transport, so an http-only host, which fails over https,
  // is tried over http too. Any other URL gives the same one twice.
  // See: https://www.iana.org/assignments/uri-schemes/prov/feed (draft-obasanjo-feed-uri-scheme).
  const typedUrls = new Set([
    hooks.resolveTypedUrl(inputUrl),
    hooks.resolveTypedUrl(inputUrl, 'http'),
  ])

  for (const typedUrl of typedUrls) {
    if (!typedUrl) {
      continue
    }

    const requestUrl = rewriteUrl(typedUrl)

    // A rewrite that writes one scheme maps both forms to one URL.
    if (!initialRequestUrls.includes(requestUrl)) {
      initialRequestUrls.push(requestUrl)
    }
  }

  let initialRequestUrl = initialRequestUrls[0]

  if (!initialRequestUrl) {
    return
  }

  // Redirects in every response the call has received.
  let hopCount = 0

  // Fetch a URL and report it to onFetch. Returns the response only when it is a 2xx.
  const fetchSuccess = async (url: string): Promise<FetchFnResponse | undefined> => {
    // A rewrite or a probe can hand over anything, and only an http URL is ever requested.
    if (!parseHttpHref(url)) {
      return
    }

    let response: FetchFnResponse

    try {
      response = await fetchFn(url)
    } catch {
      return
    }

    // A fetchFn written without types can resolve to nothing, which is a failed request.
    if (!response) {
      return
    }

    onFetch?.({ url, response })

    // A fetchFn that lists no redirects still shows one when the response ended elsewhere.
    let redirectCount = response.redirects?.length ?? 0

    if (redirectCount === 0 && parseHttpHref(response.url) !== url) {
      redirectCount = 1
    }

    hopCount += redirectCount

    if (response.status < 200 || response.status >= 300) {
      return
    }

    return response
  }

  let initialResponse: FetchFnResponse | undefined

  for (const requestUrl of initialRequestUrls) {
    const response = await fetchSuccess(requestUrl)

    if (response) {
      initialRequestUrl = requestUrl
      initialResponse = response
      break
    }
  }

  if (!initialResponse) {
    return
  }

  const initialResponseUrlRaw = parseHttpHref(initialResponse.url)

  if (!initialResponseUrlRaw) {
    return
  }

  // The URL that served the initial body. Self URLs resolve against it, and its signature uses it,
  // as a compared response's signature uses the URL that served that body.
  const initialBaseUrl = normalizeUrl(initialResponseUrlRaw, {
    sortQueryParams: true,
    stripEmptyQuery: true,
  })

  const initialResponseBody = initialResponse.body

  if (!initialResponseBody) {
    return
  }

  // Phase 2: Extract and normalize self URLs.
  const selfRequestUrls: Array<string> = []

  let initialResponseFeed: Awaited<ReturnType<typeof parser.parse>>

  try {
    initialResponseFeed = await parser.parse(initialResponseBody)
  } catch (error) {
    callQuietly(onError, error, { phase: 'parser', url: initialRequestUrl })

    return
  }

  if (!initialResponseFeed) {
    return
  }

  const matchedUrls: Array<string> = []

  // Every match receives initialResponseFeed, since a match serves the same feed, so consumers skip
  // a second parse. A later phase can reach a matched URL again through the fetch cache, so each
  // URL is reported once.
  const reportMatch = (url: string, response: FetchFnResponse): void => {
    if (matchedUrls.includes(url)) {
      return
    }

    matchedUrls.push(url)
    onMatch?.({ url, response, feed: initialResponseFeed })
  }

  reportMatch(initialRequestUrl, initialResponse)

  // A fetchFn written without types can return no Headers object, which carries no Link header.
  const hasHeaders = isFunction(initialResponse.headers?.get)
  const linkHeader = hasHeaders ? initialResponse.headers.get('link') : null

  // A self link in the Link header takes precedence over one in the feed body.
  // See: https://www.w3.org/TR/websub/#discovery.
  const linkHeaderSelfUrl = getLinkHeaderSelfUrl(linkHeader)
  let feedSelfUrl: string | undefined
  const joinedUrls: Array<string | undefined> = []

  const joinUrl: typeof hooks.resolveUrl = (url, baseUrl) => {
    const joinedUrl = hooks.resolveUrl(url, baseUrl)

    joinedUrls.push(joinedUrl)

    return joinedUrl
  }

  try {
    feedSelfUrl = parser.getSelfUrl(initialResponseFeed, initialBaseUrl, hooks.repairUrl, joinUrl)
  } catch (error) {
    callQuietly(onError, error, { phase: 'parser', url: initialRequestUrl })

    return
  }

  const resolvedHeaderSelfUrl = hooks.resolveUrl(linkHeaderSelfUrl, initialBaseUrl)
  // A URL the parser joined holds the server's spelling of its base, which a second repair breaks.
  const resolvedFeedSelfUrl = joinedUrls.includes(feedSelfUrl)
    ? feedSelfUrl
    : hooks.resolveUrl(feedSelfUrl, initialBaseUrl)

  for (const resolvedSelfUrl of [resolvedHeaderSelfUrl, resolvedFeedSelfUrl]) {
    if (!resolvedSelfUrl) {
      continue
    }

    const selfRequestUrl = rewriteUrl(resolvedSelfUrl)
    let cleanedSelfRequestUrl = cleanUrl(selfRequestUrl) ?? selfRequestUrl

    if (isRejected(cleanedSelfRequestUrl)) {
      cleanedSelfRequestUrl = selfRequestUrl
    }

    if (!selfRequestUrls.includes(cleanedSelfRequestUrl)) {
      selfRequestUrls.push(cleanedSelfRequestUrl)
    }
  }

  // Compare initial response against another response using 2-tier matching:
  // 1. Exact body match (fastest).
  // 2. Signature match (semantic equality via parser).
  const compareWithInitialResponse = async (
    comparedResponseBody: string | undefined,
    comparedResponseUrl: string,
  ): Promise<boolean> => {
    if (!comparedResponseBody) {
      return false
    }

    // Tier 1: Exact body match.
    if (initialResponseBody === comparedResponseBody) {
      return true
    }

    // Tier 2: Signature match via parser.
    let comparedResponseFeed: Awaited<ReturnType<typeof parser.parse>>

    try {
      comparedResponseFeed = await parser.parse(comparedResponseBody)
    } catch (error) {
      callQuietly(onError, error, { phase: 'parser', url: comparedResponseUrl })

      return false
    }

    if (!comparedResponseFeed) {
      return false
    }

    // A signature that throws fails this comparison only, as a parse that throws does.
    try {
      // Each feed with its own host dropped: copies that each link their own host match.
      const isSameWithOwnHosts =
        parser.getSignature(initialResponseFeed, initialBaseUrl) ===
        parser.getSignature(comparedResponseFeed, comparedResponseUrl)

      if (isSameWithOwnHosts) {
        return true
      }

      // Each side gets the URL of the other and keeps hosts, so copies that link the same hosts
      // and differ only in URL form match too. Feeds that link each other's host do not.
      const initialResponseSignature = parser.getSignature(initialResponseFeed, initialBaseUrl, [
        comparedResponseUrl,
      ])
      const comparedResponseSignature = parser.getSignature(
        comparedResponseFeed,
        comparedResponseUrl,
        [initialBaseUrl],
      )

      return initialResponseSignature === comparedResponseSignature
    } catch (error) {
      callQuietly(onError, error, { phase: 'parser', url: comparedResponseUrl })

      return false
    }
  }

  // A query can select what the feed holds, such as a search or a filter, and two empty feeds
  // compare equal. So an empty feed never proves that a URL with another query serves it.
  let isEmptyFeed: boolean

  try {
    isEmptyFeed = parser.hasItems?.(initialResponseFeed) === false
  } catch (error) {
    callQuietly(onError, error, { phase: 'parser', url: initialRequestUrl })

    return
  }

  // Phases can try the same URL again, so each URL is fetched once and its result reused.
  const comparedResponses = new Map<string, FetchFnResponse | undefined>([
    [initialRequestUrl, initialResponse],
  ])

  // An https form that failed in Phase 1 fails again when Phase 7 upgrades the http fallback.
  if (initialRequestUrl !== initialRequestUrls[0]) {
    comparedResponses.set(initialRequestUrls[0], undefined)
  }

  // The final URL of the initial response served it too, so a later phase does not fetch it again.
  // This also clears the failure above when the http fallback was served by that https form.
  comparedResponses.set(initialResponseUrlRaw, initialResponse)

  // Whether a URL is http: the final URL a response landed on, or the URL a result is kept under.
  const isServedOverHttp = (url: string): boolean => {
    // biome-ignore lint/plugin/noUrlHookBypass: Reads the scheme of a response or resolved url, never repaired.
    return parseHttpUrl(url)?.protocol === 'http:'
  }

  // A cleaned URL can carry the response of the URL it was cleaned from. Its own response, when
  // the call has one, is the one that says how it is served.
  const isResultOverHttps = (result: CanonicalResult): boolean => {
    const response = comparedResponses.get(result.url) ?? result.response

    return !isServedOverHttp(result.url) && !isServedOverHttp(response.url)
  }

  // Its final URL, or the URL before its first temporary redirect, since a client keeps using the
  // URI it requested through a 302, 303 or 307.
  // See: https://www.rfc-editor.org/rfc/rfc9110#section-15.4.
  const getKeptUrl = (response: FetchFnResponse): string => {
    const temporaryRedirect = response.redirects?.find((redirect) => {
      return !permanentRedirectStatuses.includes(redirect.status)
    })

    return temporaryRedirect?.url ?? response.url
  }

  // A response URL that is not http(s), such as the blank one of a fetchFn that reports none, is
  // not refused: the URL that was requested stands in for it.
  const isRefusedUrl = (url: string): boolean => {
    // biome-ignore lint/plugin/noUrlHookBypass: A response url is read as the server sent it, never repaired.
    return isPresent(parseHttpUrl(url)) && !parseHttpHref(url)
  }

  // The URL a response fetched for requestUrl is kept under. A response that ends at requestUrl,
  // such as the initial response cached under its final URL, is kept there, since the redirects
  // it carries came from another request.
  const getFetchedSourceUrl = (
    response: FetchFnResponse,
    requestUrl: string,
  ): string | undefined => {
    const finalUrl = parseHttpHref(response.url)

    if (finalUrl === requestUrl) {
      return isRejected(requestUrl) ? undefined : requestUrl
    }

    const sourceUrl = parseHttpHref(getKeptUrl(response))

    if (!sourceUrl) {
      return
    }

    const redirectUrls = response.redirects?.map((redirect) => parseHttpHref(redirect.url)) ?? []

    return [sourceUrl, finalUrl, requestUrl, ...redirectUrls.reverse()].find((url) => {
      return url && !isRejected(url)
    })
  }

  // Whether a match has a URL it can be kept under. A rejected URL that redirects to an accepted
  // one still leads there.
  const hasAcceptedUrl = (response: FetchFnResponse, requestUrl: string): boolean => {
    return !isRejected(requestUrl) || !!getFetchedSourceUrl(response, requestUrl)
  }

  // Phases can adopt the same URL again, so each URL is looked up in existsFn once.
  const existingData: Record<string, unknown> = {}

  // Every URL that served the feed, rejected ones included, for a search that ends on a rejected
  // URL to go on from.
  const servedResults: Array<CanonicalResult> = [
    { url: initialRequestUrl, response: initialResponse, feed: initialResponseFeed },
  ]

  // Fetch URL and compare with initial response. Returns response if match, undefined otherwise.
  // A match whose every URL is rejected is no match.
  const fetchAndCompare = async (url: string): Promise<FetchFnResponse | undefined> => {
    if (comparedResponses.has(url)) {
      const comparedResponse = comparedResponses.get(url)

      if (!comparedResponse || !hasAcceptedUrl(comparedResponse, url)) {
        return
      }

      reportMatch(url, comparedResponse)

      return comparedResponse
    }

    // Every exit below is a failure except the last, so the URL counts as failed until it matches.
    comparedResponses.set(url, undefined)

    const response = await fetchSuccess(url)

    if (!response) {
      return
    }

    if (isRefusedUrl(response.url) || isRefusedUrl(getKeptUrl(response))) {
      return
    }

    if (!(await compareWithInitialResponse(response.body, response.url))) {
      return
    }

    // A response that lands on a non-http URL is not trusted to search on from.
    if (parseHttpHref(response.url)) {
      servedResults.push({ url, response, feed: initialResponseFeed })
    }

    if (!hasAcceptedUrl(response, url)) {
      return
    }

    comparedResponses.set(url, response)
    reportMatch(url, response)

    return response
  }

  // Look a URL up in existsFn, including its form under the other protocol and the spellings of
  // both a server reads as the same url. A known form must serve the same feed in this call, unless
  // it is the URL of verifiedResult, which already did.
  const findExistingUrl = async (
    url: string,
    verifiedResult?: CanonicalResult,
  ): Promise<CanonicalResult | undefined> => {
    if (!existsFn) {
      return
    }

    const schemeUrls = [url]

    if (url.startsWith('https://')) {
      schemeUrls.push(upgradeScheme(url, 'http'))
    }

    if (url.startsWith('http://')) {
      schemeUrls.push(upgradeScheme(url, 'https'))
    }

    const lookupUrls = new Set(schemeUrls.flatMap((schemeUrl) => createUrlSpellings(schemeUrl)))

    for (const lookupUrl of lookupUrls) {
      if (!Object.hasOwn(existingData, lookupUrl)) {
        setKey(existingData, lookupUrl, await existsFn(lookupUrl))
      }

      const data = existingData[lookupUrl]

      if (isNullish(data) || isRejected(lookupUrl)) {
        continue
      }

      if (!verifiedResult || lookupUrl !== url) {
        const response = await fetchAndCompare(lookupUrl)

        if (!response) {
          continue
        }

        const sourceUrl = getFetchedSourceUrl(response, lookupUrl)

        // A candidate that redirects permanently is not where the feed lives, so its target is
        // tested instead, known or not.
        if (lookupUrl === url && sourceUrl && sourceUrl !== url) {
          continue
        }

        return { url: lookupUrl, data, response, feed: initialResponseFeed }
      }

      return { ...verifiedResult, data }
    }
  }

  // An adopted result with its existsFn data when existsFn knows its URL, or the final URL of
  // its response.
  const findCanonicalResult = async (result: CanonicalResult): Promise<CanonicalResult> => {
    const existingUrl = await findExistingUrl(result.url, result)

    if (existingUrl) {
      return existingUrl
    }

    // A response kept under the URL before a temporary redirect was served by its final URL too.
    // A final URL existsFn knows wins, so a feed stored under it is not stored twice.
    const finalUrl = parseHttpHref(result.response.url)

    if (!finalUrl) {
      return result
    }

    const finalResult = adoptQueryCleanedUrl(finalUrl, result.response)

    const existingFinalUrl = await findExistingUrl(finalResult.url, finalResult)

    if (!existingFinalUrl) {
      return result
    }

    return existingFinalUrl
  }

  // A rewrite of a fetched URL names a URL nobody fetched, so it is used only once verified to
  // serve the same feed. Otherwise the fetched URL is kept, with the response that served it.
  const adoptRewrittenUrl = async (
    fetchedUrl: string,
    requestUrl: string,
    response: FetchFnResponse,
  ): Promise<CanonicalResult> => {
    const rewrittenUrl = rewriteUrl(fetchedUrl)

    if (rewrittenUrl === fetchedUrl) {
      return adoptCleanedUrl(fetchedUrl, requestUrl, response)
    }

    const rewrittenResponse = await fetchAndCompare(rewrittenUrl)

    if (!rewrittenResponse) {
      return adoptCleanedUrl(fetchedUrl, requestUrl, response)
    }

    const targetUrl = getFetchedSourceUrl(rewrittenResponse, rewrittenUrl) ?? rewrittenUrl

    // A target the rewrites would change again undoes the rewrite, so the rewritten URL is kept.
    if (
      targetUrl === rewrittenUrl ||
      (rewriteUrl(targetUrl) !== targetUrl && !isRejected(rewrittenUrl))
    ) {
      return adoptCleanedUrl(rewrittenUrl, rewrittenUrl, rewrittenResponse)
    }

    // A rewritten URL that redirects permanently is not where the feed lives, so its target is.
    return adoptQueryCleanedUrl(targetUrl, rewrittenResponse)
  }

  const hasFailed = (url: string): boolean => {
    return isRejected(url) || (comparedResponses.has(url) && !comparedResponses.get(url))
  }

  const isSameLocation = (url: string, otherUrl: string): boolean => {
    // biome-ignore lint/plugin/noUrlHookBypass: A response or redirect url is read as the server sent it, never repaired.
    const parsed = parseUrl(url)
    // biome-ignore lint/plugin/noUrlHookBypass: The cleaned url is the answer of cleanUrlFn, the last hook.
    const otherParsed = parseUrl(otherUrl)

    return parsed?.origin === otherParsed?.origin && parsed?.pathname === otherParsed?.pathname
  }

  const createResult = (url: string, response: FetchFnResponse): CanonicalResult => {
    return { url, response, feed: initialResponseFeed }
  }

  // A redirect target or the final URL of a response, with its query cleaned. A URL the cleaner
  // moves to another origin or path names one more URL nobody fetched, so it is kept as it is.
  const adoptQueryCleanedUrl = (url: string, response: FetchFnResponse): CanonicalResult => {
    const cleanedUrl = cleanUrl(url)

    if (!cleanedUrl || !isSameLocation(url, cleanedUrl) || hasFailed(cleanedUrl)) {
      return createResult(url, response)
    }

    return { ...createResult(cleanedUrl, response), uncleanedUrl: url }
  }

  // A cleaner that only edits the query is trusted. One that moves the URL to another origin or
  // path (an unwrapped redirect link) is used only once verified to serve the same feed, even when
  // existsFn knows it. Otherwise the response URL is kept, with the response that served it.
  const adoptCleanedUrl = async (
    responseUrl: string,
    requestUrl: string,
    response: FetchFnResponse,
  ): Promise<CanonicalResult> => {
    const cleanedUrl = cleanUrl(responseUrl)

    // A cleaned URL that failed earlier in the call is not trusted, even for a query-only edit.
    if (!cleanedUrl || hasFailed(cleanedUrl)) {
      return createResult(responseUrl, response)
    }

    if (isSameLocation(responseUrl, cleanedUrl) || cleanedUrl === requestUrl) {
      return { ...createResult(cleanedUrl, response), uncleanedUrl: responseUrl }
    }

    const cleanedResponse = await fetchAndCompare(cleanedUrl)

    if (!cleanedResponse) {
      return createResult(responseUrl, response)
    }

    const targetUrl = getFetchedSourceUrl(cleanedResponse, cleanedUrl) ?? cleanedUrl

    if (targetUrl === cleanedUrl) {
      return createResult(cleanedUrl, cleanedResponse)
    }

    // A cleaned URL that redirects permanently is not where the feed lives, so its target is.
    return adoptQueryCleanedUrl(targetUrl, cleanedResponse)
  }

  // The URL a matched response is kept under: where it lives after permanent redirects, cleaned
  // when that is safe, with its existsFn data when existsFn knows it. A response URL that is not
  // http falls back to the fallback URL and the response that served it.
  const adoptResponseUrl = async (
    response: FetchFnResponse,
    requestUrl: string,
    fallback = { url: requestUrl, response },
  ): Promise<CanonicalResult> => {
    const sourceUrl = getFetchedSourceUrl(response, requestUrl)

    if (!sourceUrl) {
      return findCanonicalResult(
        await adoptRewrittenUrl(fallback.url, requestUrl, fallback.response),
      )
    }

    return findCanonicalResult(await adoptRewrittenUrl(sourceUrl, requestUrl, response))
  }

  // An https URL that redirects permanently to http leaves https, so the https form of its target
  // is used when that serves the feed. A target existsFn knows is kept as it is.
  const adoptHttpsTarget = async (
    requestUrl: string,
    targetResult: CanonicalResult,
  ): Promise<CanonicalResult> => {
    const isHttpsToHttp =
      requestUrl.startsWith('https://') && targetResult.url.startsWith('http://')

    if (isPresent(targetResult.data) || !isHttpsToHttp) {
      return targetResult
    }

    const httpsTargetUrl = upgradeScheme(targetResult.url)
    const httpsTargetResponse = await fetchAndCompare(httpsTargetUrl)

    if (!httpsTargetResponse || isServedOverHttp(httpsTargetResponse.url)) {
      return targetResult
    }

    if (getFetchedSourceUrl(httpsTargetResponse, httpsTargetUrl) !== httpsTargetUrl) {
      return targetResult
    }

    return findCanonicalResult(createResult(httpsTargetUrl, httpsTargetResponse))
  }

  const adoptInitialResponse = (): Promise<CanonicalResult> => {
    return adoptResponseUrl(initialResponse, initialRequestUrl, {
      url: initialResponseUrlRaw,
      response: initialResponse,
    })
  }

  // A server can add a query itself, such as WooCommerce redirecting /feed/ to /feed/?v=<hash>. When
  // the URL without the query ends on the URL that served the empty feed, and serves the same feed,
  // the URL without the query is adopted.
  const adoptUrlWithoutAddedQuery = async (result: CanonicalResult): Promise<CanonicalResult> => {
    const bareUrl = normalizeUrl(result.url, { stripQuery: true })

    if (!isEmptyFeed || isPresent(result.data) || bareUrl === result.url) {
      return result
    }

    const response = comparedResponses.get(bareUrl) ?? (await fetchSuccess(bareUrl))

    if (!response) {
      return result
    }

    const endUrl = getComparableUrl(response.url)
    const isQueryAdded = endUrl.startsWith(`${getComparableUrl(bareUrl)}?`)

    if (!isQueryAdded || endUrl !== getComparableUrl(result.response.url)) {
      return result
    }

    if (!(await compareWithInitialResponse(response.body, response.url))) {
      return result
    }

    comparedResponses.set(bareUrl, response)
    reportMatch(bareUrl, response)

    return adoptResponseUrl(response, bareUrl)
  }

  let initialResult = await adoptUrlWithoutAddedQuery(await adoptInitialResponse())

  if (isPresent(initialResult.data)) {
    return initialResult
  }

  // Phase 3: Validate self URLs.
  // Try each self URL, then its alternate protocol if it fails (e.g., feed:// resolved to https://
  // but only http:// works). This ensures we don't lose a valid self URL due to protocol mismatch.
  let candidateSource = initialResult
  const urlsToTry: Array<string> = []
  const isInitialQueryKept = isEmptyFeed && !isRejected(initialResult.url)
  const initialQuery = getComparableQuery(initialResult.url)
  const keptQueries = [initialQuery]

  // A URL without a query has none to lose, so a self URL can name the query it redirects to.
  if (!initialQuery) {
    keptQueries.push(getComparableQuery(initialResult.response.url))
  }

  for (const selfRequestUrl of selfRequestUrls) {
    if (isInitialQueryKept && !keptQueries.includes(getComparableQuery(selfRequestUrl))) {
      continue
    }

    // A rejected self URL is only a way to other URLs, needed when the response URL is rejected.
    if (isRejected(selfRequestUrl) && !isRejected(initialResult.url)) {
      continue
    }

    // A self URL equal to the response URL is already verified, so the ones after it are not tried.
    if (selfRequestUrl === initialResult.url && !isRejected(selfRequestUrl)) {
      break
    }

    urlsToTry.push(selfRequestUrl)

    if (selfRequestUrl.startsWith('https://')) {
      urlsToTry.push(upgradeScheme(selfRequestUrl, 'http'))
    } else if (selfRequestUrl.startsWith('http://')) {
      urlsToTry.push(upgradeScheme(selfRequestUrl))
    }
  }

  for (const urlToTry of urlsToTry) {
    const response = await fetchAndCompare(urlToTry)

    if (response) {
      // A self URL whose response lands on a non-http URL is not trusted.
      const selfResult = await adoptUrlWithoutAddedQuery(
        await adoptResponseUrl(response, urlToTry, initialResult),
      )

      if (isPresent(selfResult.data)) {
        return selfResult
      }

      candidateSource = selfResult
      break
    }
  }

  // Phase 4: Apply URL probes.
  // Test alternate URL forms (e.g., WordPress query param -> path conversion).
  const probeSourceUrl = candidateSource.url

  const testProbeCandidate = async (candidateUrl: string): Promise<CanonicalResult | undefined> => {
    // A probe hands over a string of its own making, so it is parsed like any URL a server sent.
    const probeUrl = parseHttpHref(candidateUrl)

    if (!probeUrl) {
      return
    }

    const response = await fetchAndCompare(probeUrl)

    if (response) {
      return adoptResponseUrl(response, probeUrl)
    }
  }

  const probeFrom = (url: string): Promise<CanonicalResult | undefined> => {
    return applyProbes(url, probes, testProbeCandidate, (error) => {
      callQuietly(onError, error, { phase: 'probe', url })
    })
  }

  const probeResult = await probeFrom(probeSourceUrl)

  if (isPresent(probeResult?.data)) {
    return probeResult
  }

  if (probeResult) {
    candidateSource = probeResult
  }

  // A cleaned response URL trusted without a fetch fails when a self URL or a probe names it and
  // it does not serve the feed. The response is adopted again, which keeps the URL it came from.
  if (hasFailed(initialResult.url)) {
    // A self URL can adopt the same cleaned URL as a result of its own.
    const isCandidateSource = candidateSource.url === initialResult.url

    initialResult = await adoptInitialResponse()

    if (isPresent(initialResult.data)) {
      return initialResult
    }

    if (isCandidateSource) {
      candidateSource = initialResult
    }
  }

  const startedUrls: Array<string> = []

  // A target is searched from once, and only while the call has seen no more than maxHops
  // redirects, so a server that names a new URL each time cannot keep the search going. A
  // cleanUrlFn that does so spends no redirect, so the searches are counted too: a redirect
  // gives two targets at most, the cleaned one and the one as sent.
  const isSearchable = (result: CanonicalResult): boolean => {
    if (startedUrls.includes(result.url)) {
      return false
    }

    return hopCount <= maxHops && startedUrls.length <= maxHops * 2
  }

  // Phase 6: Test Candidates (in tier order, first match wins).
  // Returns the first candidate that serves the feed, with its existsFn data when existsFn knows
  // it. A candidate that redirects permanently gives its target, marked as moved.
  const testCandidates = async (
    urls: Iterable<string>,
    source: CanonicalResult,
    { isVerifiedReused = true } = {},
  ): Promise<CandidateTest | undefined> => {
    for (const candidateUrl of urls) {
      // The source was verified when adopted. Reaching it means no earlier tier served the feed,
      // so it wins over every later one, unless cleanUrlFn rejects it.
      if (isVerifiedReused && candidateUrl === source.url && !isRejected(candidateUrl)) {
        return
      }

      const existingUrl = await findExistingUrl(candidateUrl)

      if (existingUrl) {
        return { result: existingUrl, isMoved: false }
      }

      const candidateResponse = await fetchAndCompare(candidateUrl)

      if (!candidateResponse) {
        const hasServed = servedResults.some(({ url }) => url === candidateUrl)

        // An http candidate that served the feed and is rejected can be accepted over https.
        if (hasServed && candidateUrl.startsWith('http://')) {
          const httpsTest = await testCandidates([upgradeScheme(candidateUrl)], source)

          if (httpsTest) {
            return httpsTest
          }
        }

        continue
      }

      const candidateResponseUrl = getFetchedSourceUrl(candidateResponse, candidateUrl)

      if (!candidateResponseUrl || candidateResponseUrl === candidateUrl) {
        return { result: createResult(candidateUrl, candidateResponse), isMoved: false }
      }

      // A candidate that redirects permanently is not where the feed lives, so the search moves
      // to its target, known or not. A response URL kept because its cleaned form failed
      // verification matches uncleaned. Both were looked up in existsFn when adopted.
      const adoptedResults = isVerifiedReused ? [source, initialResult] : []
      let adoptedResult = adoptedResults.find(({ url }) => {
        const isTarget = url === cleanUrl(candidateResponseUrl) || url === candidateResponseUrl

        return isTarget && !isRejected(url)
      })

      if (!adoptedResult) {
        adoptedResult = await findCanonicalResult(
          await adoptRewrittenUrl(candidateResponseUrl, candidateUrl, candidateResponse),
        )
      }

      const targetResult = await adoptHttpsTarget(candidateUrl, adoptedResult)

      // A target that is the source itself was tested already, so the search ends on it.
      if (targetResult.url === source.url) {
        return { result: source, isMoved: false }
      }

      return { result: targetResult, isMoved: isNullish(targetResult.data) }
    }
  }

  // Searches from one source: candidate testing, then the HTTPS upgrade. A permanent redirect
  // target the call has not searched from yet is searched in turn, as when the call starts there.
  const searchFrom = async (source: CanonicalResult): Promise<CanonicalResult> => {
    startedUrls.push(source.url)

    // Phase 5: Generate Candidates.
    // Each tier is tried in lowercase first. A server that ignores the case of the path and query
    // serves the same feed there, so every spelling of it ends on one URL. A server that reads
    // case serves another response, which does not match. Include the source so Phase 7 finds the
    // winning URL's place in the tier order.
    const baseUrls = [source.url]
    // biome-ignore lint/plugin/noUrlHookBypass: A response, redirect or tier url is read as the server sent it, never repaired.
    const lowercaseUrl = parseUrl(source.url)

    const isQueryKept = isEmptyFeed && !isRejected(source.url)

    if (lowercaseUrl) {
      lowercaseUrl.pathname = lowercaseUrl.pathname.toLowerCase()

      if (!isQueryKept) {
        lowercaseUrl.search = lowercaseUrl.search.toLowerCase()
      }

      baseUrls.unshift(lowercaseUrl.href)
    }

    const candidateUrls = new Set<string>()

    for (const { stripHash, stripProtocol, ...tier } of tiers) {
      // A tier spread from the default options holds both names, so either one turns it off.
      const isFragmentKept = stripHash === false || tier.stripFragment === false
      const normalizeOptions = {
        ...tier,
        stripScheme: tier.stripScheme ?? stripProtocol,
        stripFragment: !isFragmentKept && (stripHash ?? tier.stripFragment),
        // A tier that strips the query need not sort it, so a query it keeps is sorted here.
        sortQueryParams: tier.sortQueryParams || (isQueryKept && tier.stripQuery),
        stripQuery: !isQueryKept && tier.stripQuery,
        lowercaseQuery: !isQueryKept && tier.lowercaseQuery,
      }

      for (const url of baseUrls) {
        // A tier can strip the scheme, and the parser accepts only absolute URLs.
        const candidateUrl = parseHttpHref(addMissingScheme(normalizeUrl(url, normalizeOptions)))

        if (candidateUrl) {
          candidateUrls.add(rewriteUrl(candidateUrl))
        }
      }
    }

    candidateUrls.add(source.url)

    const candidateTest = await testCandidates(candidateUrls, source)

    if (isPresent(candidateTest?.result.data)) {
      return candidateTest.result
    }

    if (candidateTest?.isMoved && isSearchable(candidateTest.result)) {
      return searchFrom(candidateTest.result)
    }

    const winningResult = candidateTest?.result ?? source
    const winningUrl = winningResult.url

    // The tiers only remove www. and the trailing slash, and testing stops at the first candidate
    // that serves the feed. A feed stored under a form less clean than the winner is found here,
    // so the caller does not store it twice. A stored form that redirects permanently is kept.
    // The input and earlier search starts were left through a redirect or a self URL, so their
    // forms are asked too, and kept only when served directly, as for any stored URL.
    const leftUrls = [initialRequestUrl, ...startedUrls]

    for (const baseUrl of [...candidateUrls, winningUrl, ...leftUrls]) {
      for (const variantUrl of createUrlVariants(addWww(baseUrl))) {
        const existingUrl = await findExistingUrl(variantUrl)

        if (!existingUrl) {
          continue
        }

        const isLeftUrl = !candidateUrls.has(baseUrl) && baseUrl !== winningUrl
        const sourceUrl = getFetchedSourceUrl(existingUrl.response, existingUrl.url)

        if (isLeftUrl && sourceUrl !== existingUrl.url) {
          continue
        }

        return existingUrl
      }
    }

    // Phase 7: HTTPS Upgrade on winning URL.
    if (!winningUrl.startsWith('http://')) {
      return winningResult
    }

    // An https URL replaces an http winner when it serves the feed over https, or existsFn knows
    // it. Results verified earlier are not reused: they hold the response of another request,
    // which says nothing about how the URL itself is served.
    const testHttpsUrl = async (url: string): Promise<CanonicalResult | undefined> => {
      const httpsTest = await testCandidates([url], source, { isVerifiedReused: false })

      if (!httpsTest) {
        return
      }

      let result = httpsTest.result

      if (httpsTest.isMoved && isSearchable(result)) {
        result = await searchFrom(result)
      }

      if (isPresent(result.data)) {
        return result
      }

      if (isResultOverHttps(result)) {
        return result
      }
    }

    const httpsUrl = upgradeScheme(winningUrl)
    const httpsResult = await testHttpsUrl(httpsUrl)

    // The https form of the URL the winner's response ended on, then of the URL its https form's
    // response ended on, is tried next: rewritten and cleaned, then rewritten, then as it is.
    if (!httpsResult) {
      const httpsResponse = comparedResponses.get(httpsUrl)
      const endUrls = [winningResult.response.url]

      if (httpsResponse) {
        endUrls.push(httpsResponse.url)
      }

      for (const endUrl of endUrls) {
        const finalUrl = parseHttpHref(endUrl)

        if (!finalUrl) {
          continue
        }

        const httpsFinalUrl = upgradeScheme(finalUrl)
        const rewrittenFinalUrl = rewriteUrl(httpsFinalUrl)

        // Each form is tested alone, most wanted first: one that serves the feed but ends on
        // http must not end the search.
        for (const url of [cleanUrl(rewrittenFinalUrl), rewrittenFinalUrl, httpsFinalUrl]) {
          if (!url) {
            continue
          }

          const httpsFinalResult = await testHttpsUrl(url)

          if (
            httpsFinalResult &&
            isNullish(httpsFinalResult.data) &&
            isSearchable(httpsFinalResult)
          ) {
            // The first cleaner form that serves the feed wins, unless that one ends on http and
            // existsFn doesn't know it.
            const cleanerResult = await searchFrom(httpsFinalResult)

            if (isPresent(cleanerResult.data) || isResultOverHttps(cleanerResult)) {
              return cleanerResult
            }
          }

          if (httpsFinalResult) {
            return httpsFinalResult
          }
        }
      }

      return winningResult
    }

    // A cleaner candidate that failed over http can still serve the feed over https. A winner
    // that is not a candidate, or whose https form moved, gets no retry.
    if (httpsResult.url !== httpsUrl || !candidateUrls.has(winningUrl)) {
      return httpsResult
    }

    for (const candidateUrl of candidateUrls) {
      if (candidateUrl === winningUrl) {
        break
      }

      const httpsCandidateResult = await testHttpsUrl(upgradeScheme(candidateUrl))

      if (httpsCandidateResult) {
        return httpsCandidateResult
      }
    }

    return httpsResult
  }

  let searchResult = await searchFrom(candidateSource)

  // A search can end on a rejected URL only when it started there. It goes on from each other URL
  // that served the feed, which the searches add to.
  for (const servedResult of servedResults) {
    if (!isRejected(searchResult.url)) {
      break
    }

    if (isSearchable(servedResult)) {
      searchResult = await searchFrom(servedResult)
    } else if (!isRejected(servedResult.url)) {
      searchResult = await findCanonicalResult(servedResult)
    }
  }

  if (isRejected(searchResult.url)) {
    return
  }

  // The winner can be a URL no probe has seen, such as the source without its www.
  if (isNullish(searchResult.data) && searchResult.url !== probeSourceUrl) {
    const winnerProbeResult = await probeFrom(searchResult.url)

    if (isPresent(winnerProbeResult?.data)) {
      return winnerProbeResult
    }

    if (winnerProbeResult && isSearchable(winnerProbeResult)) {
      searchResult = await searchFrom(winnerProbeResult)
    }
  }

  if (!searchResult.uncleanedUrl || !hasFailed(searchResult.url)) {
    return searchResult
  }

  // A cleaned URL trusted without a fetch was fetched later and did not serve the feed, so the
  // URL its response came from is returned.
  return findCanonicalResult(createResult(searchResult.uncleanedUrl, searchResult.response))
}
