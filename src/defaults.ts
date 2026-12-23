import { parseFeed } from 'feedsmith'
import {
  createAcceptHeader,
  feedMimeTypes,
  genericFeedMimeTypes,
  getOrigin,
  isRelation,
  type NormalizeOptions,
  parseHttpUrl,
  type RepairUrlFn,
  type ResolveUrlFn,
  repairUrl,
  resolveUrl,
  t,
} from 'trousse'
import locales from './locales.json' with { type: 'json' }
import type { DefaultParserResult, FetchFn, FetchFnRedirect, ParserAdapter, Tier } from './types.js'
import { createSignature, neutralizeUrls } from './utils/signatures.js'

export const defaultNormalizeOptions: NormalizeOptions = {
  stripScheme: true,
  stripAuthentication: false,
  stripWww: true,
  stripTrailingSlash: true,
  stripRootSlash: true,
  collapseSlashes: true,
  stripHash: true,
  sortQueryParams: true,
  stripQuery: false,
  stripEmptyQuery: true,
  lowercaseQuery: false,
  normalizeEncoding: true,
  normalizeUnicode: true,
}

// See: https://www.rfc-editor.org/rfc/rfc9110#section-12.5.1.
const defaultAccept = createAcceptHeader([...feedMimeTypes, ...genericFeedMimeTypes])
const redirectStatuses = [301, 302, 303, 307, 308]
const maxRedirects = 20
const requestBodyHeaders = [
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-type',
]
const credentialHeaders = ['authorization', 'cookie', 'proxy-authorization']
const postToGetStatuses = [301, 302]

// findCanonical needs the status of every redirect, which fetch hides when it follows them, so
// redirects are followed here, by the same rules fetch applies.
// See: https://fetch.spec.whatwg.org/#http-redirect-fetch.
export const defaultFetch: FetchFn = async (url, options) => {
  const signal = AbortSignal.timeout(30_000)
  const redirects: Array<FetchFnRedirect> = []
  let requestUrl = url
  let method = options?.method ?? 'GET'
  let body = options?.body
  const headers = new Headers(options?.headers)

  if (!headers.has('accept')) {
    headers.set('accept', defaultAccept)
  }

  while (true) {
    const response = await fetch(requestUrl, {
      method,
      headers,
      body,
      signal,
      redirect: 'manual',
    })

    // A browser hides a manual redirect behind an opaque response without a status or Location,
    // so the request is repeated with fetch following redirects. Their statuses stay unknown.
    if (response.type === 'opaqueredirect') {
      const followedResponse = await fetch(requestUrl, { method, headers, body, signal })

      return {
        headers: followedResponse.headers,
        body: await followedResponse.text(),
        url: followedResponse.url,
        status: followedResponse.status,
      }
    }

    const location = response.headers.get('location')

    if (!redirectStatuses.includes(response.status) || !location) {
      return {
        headers: response.headers,
        body: await response.text(),
        url: response.url,
        status: response.status,
        redirects,
      }
    }

    if (redirects.length === maxRedirects) {
      throw new TypeError(t(locales.errors.tooManyRedirects, { url }))
    }

    redirects.push({ url: requestUrl, status: response.status })
    await response.body?.cancel()
    // A redirect is followed only to another http or https URL, never to data: or file:.
    // biome-ignore lint/plugin/noUrlHookBypass: A redirect target is resolved as the server sent it, never repaired.
    const locationUrl = parseHttpUrl(location, requestUrl)

    if (!locationUrl) {
      throw new TypeError(t(locales.errors.redirectToNonHttpUrl, { url }))
    }

    // Credentials for one origin never reach another.
    if (locationUrl.origin !== getOrigin(requestUrl)) {
      for (const name of credentialHeaders) {
        headers.delete(name)
      }
    }

    requestUrl = locationUrl.href

    const isPostToGet = method === 'POST' && postToGetStatuses.includes(response.status)

    if ((response.status === 303 && method !== 'HEAD') || isPostToGet) {
      method = 'GET'
      body = undefined

      for (const name of requestBodyHeaders) {
        headers.delete(name)
      }
    }
  }
}

const retrieveSelfLink = (parsed: DefaultParserResult) => {
  switch (parsed.format) {
    case 'atom':
      return parsed.feed.links?.find((link) => link.rel && isRelation(link.rel, 'self'))
    case 'rss':
    case 'rdf':
      return parsed.feed.atom?.links?.find((link) => link.rel && isRelation(link.rel, 'self'))
  }
}

// A relative href resolves against xml:base, itself resolved against the response URL (RFC 4287
// §2, RFC 3986 §5.1). Without it, only an absolute http(s) xml:base applies. Feedsmith keeps only
// the root element's xml:base, which is repaired before the join like the self href.
const getXmlBaseUrl = (
  base: string | undefined,
  responseUrl: string | undefined,
  repairUrlFn: RepairUrlFn,
  resolveUrlFn: ResolveUrlFn,
): string | undefined => {
  if (!base) {
    return
  }

  // With no response URL, the repair would add a scheme to `example.com/blog/`, a guess.
  // biome-ignore lint/plugin/noUrlHookBypass: Tests whether xml:base is absolute as written, before any hook.
  if (!responseUrl && !parseHttpUrl(base)) {
    return
  }

  return resolveUrlFn(repairUrlFn(base, responseUrl), responseUrl) ?? responseUrl
}

export const defaultParser: ParserAdapter<DefaultParserResult> = {
  parse: (body) => {
    try {
      return parseFeed(body)
    } catch {}
  },
  getSelfUrl: (parsed, responseUrl, repairUrlFn = repairUrl, resolveUrlFn = resolveUrl) => {
    // See: https://www.jsonfeed.org/version/1.1/, the feed_url field.
    if (parsed.format === 'json') {
      const feedUrl = parsed.feed.feed_url

      if (!feedUrl || !responseUrl) {
        return feedUrl
      }

      return repairUrlFn(feedUrl, responseUrl)
    }

    const href = retrieveSelfLink(parsed)?.href

    if (!href) {
      return
    }

    const xmlBaseUrl = getXmlBaseUrl(parsed.feed.xml?.base, responseUrl, repairUrlFn, resolveUrlFn)

    if (!xmlBaseUrl) {
      // With no base, the repair would read a relative href such as `feed.atom` as a host.
      if (!responseUrl) {
        return href
      }

      return repairUrlFn(href, responseUrl)
    }

    // A broken href such as `http//example.com/feed.xml` joins as a path under the base, so it is
    // repaired first. One the join refuses stays as the repair left it.
    const repaired = repairUrlFn(href, xmlBaseUrl)

    return resolveUrlFn(repaired, xmlBaseUrl) ?? repaired
  },
  getSignature: (parsed, responseUrl, comparedUrls = []) => {
    // Neutralize dynamic fields before generating signature to ensure feeds that differ only in
    // self URL or timestamps are considered semantically identical.

    let signature: string
    let contentUrl: string | undefined

    if (parsed.format === 'json') {
      contentUrl = parsed.feed.home_page_url
      signature = createSignature(parsed.feed, [
        [parsed.feed, 'feed_url'],
        [parsed.feed, 'home_page_url'],
      ])
    } else {
      const selfLink = retrieveSelfLink(parsed)

      if (parsed.format === 'rss') {
        contentUrl = parsed.feed.link
        signature = createSignature(parsed.feed, [
          [parsed.feed, 'lastBuildDate'],
          [parsed.feed, 'pubDate'],
          [parsed.feed, 'link'],
          [parsed.feed, 'generator'],
          [parsed.feed.dc, 'dates'],
          [selfLink, 'href'],
        ])
      } else if (parsed.format === 'rdf') {
        contentUrl = parsed.feed.link
        signature = createSignature(parsed.feed, [
          [parsed.feed, 'link'],
          [parsed.feed.dc, 'dates'],
          [selfLink, 'href'],
        ])
      } else {
        // A link without rel is an alternate link per RFC 4287 §4.2.7.2.
        const alternateLink = parsed.feed.links?.find((link) => {
          return isRelation(link.rel ?? 'alternate', 'alternate')
        })

        contentUrl = alternateLink?.href
        signature = createSignature(parsed.feed, [
          [parsed.feed, 'updated'],
          [parsed.feed, 'generator'],
          [selfLink, 'href'],
          [alternateLink, 'href'],
        ])
      }
    }

    const urls = [responseUrl, ...comparedUrls]

    if (contentUrl) {
      urls.push(contentUrl)
    }

    // With compared URLs the hosts are kept and only the URL form is neutralized, so a link to
    // one host never equals a link to the other.
    return neutralizeUrls(signature, urls, comparedUrls.length > 0)
  },
}

// URL tiers ordered from cleanest to least clean.
export const defaultTiers: Array<Tier> = [
  // Tier 1: Most aggressive - strip query, www, and trailing slash.
  {
    stripScheme: false,
    stripAuthentication: false,
    stripWww: true,
    stripHostTrailingDot: true,
    stripTrailingSlash: true,
    collapseSlashes: true,
    stripHash: true,
    sortQueryParams: false,
    stripQuery: true,
    stripEmptyQuery: true,
    normalizeEncoding: true,
  },
  // Tier 2: Strip www and trailing slash, keep query.
  {
    stripScheme: false,
    stripAuthentication: false,
    stripWww: true,
    stripHostTrailingDot: true,
    stripTrailingSlash: true,
    collapseSlashes: true,
    stripHash: true,
    sortQueryParams: true,
    stripQuery: false,
    stripEmptyQuery: true,
    normalizeEncoding: true,
  },
  // Tier 3: Keep www, strip trailing slash, keep query.
  {
    stripScheme: false,
    stripAuthentication: false,
    stripWww: false,
    stripHostTrailingDot: true,
    stripTrailingSlash: true,
    collapseSlashes: true,
    stripHash: true,
    sortQueryParams: true,
    stripQuery: false,
    stripEmptyQuery: true,
    normalizeEncoding: true,
  },
  // Tier 4: Keep www and trailing slash, keep query.
  {
    stripScheme: false,
    stripAuthentication: false,
    stripWww: false,
    stripHostTrailingDot: true,
    stripTrailingSlash: false,
    collapseSlashes: true,
    stripHash: true,
    sortQueryParams: true,
    stripQuery: false,
    stripEmptyQuery: true,
    normalizeEncoding: true,
  },
]
