import { parseFeed } from 'feedsmith'
import {
  composeUrlHooks,
  createAcceptHeader,
  createFetchFn,
  feedMimeTypes,
  genericFeedMimeTypes,
  isRelation,
  type NormalizeOptions,
} from 'trousse'
import type { DefaultParserResult, FetchFn, ParserAdapter, Tier } from './types.js'
import { createSignature, neutralizeUrls } from './utils/signatures.js'

export const defaultNormalizeOptions: NormalizeOptions = {
  stripScheme: true,
  stripAuthentication: false,
  stripWww: true,
  stripTrailingSlash: true,
  stripRootSlash: true,
  collapseSlashes: true,
  stripFragment: true,
  sortQueryParams: true,
  stripQuery: false,
  stripEmptyQuery: true,
  lowercaseQuery: false,
  normalizeEncoding: true,
  normalizeUnicode: true,
}

// See: https://www.rfc-editor.org/rfc/rfc9110#section-12.5.1.
const defaultAccept = createAcceptHeader([...feedMimeTypes, ...genericFeedMimeTypes])

export const defaultFetch: FetchFn = createFetchFn({ accept: defaultAccept, timeout: 30_000 })

const retrieveSelfLink = (parsed: DefaultParserResult) => {
  switch (parsed.format) {
    case 'atom':
      return parsed.feed.links?.find((link) => link.rel && isRelation(link.rel, 'self'))
    case 'rss':
    case 'rdf':
      return parsed.feed.atom?.links?.find((link) => link.rel && isRelation(link.rel, 'self'))
  }
}

export const defaultParser: ParserAdapter<DefaultParserResult> = {
  parse: (body) => {
    try {
      return parseFeed(body)
    } catch {}
  },
  getSelfUrl: (parsed, responseUrl, repairUrlFn, resolveUrlFn) => {
    const hooks = composeUrlHooks({ repairUrlFn, resolveUrlFn })

    // See: https://www.jsonfeed.org/version/1.1/, the feed_url field.
    if (parsed.format === 'json') {
      return hooks.repairUrl(parsed.feed.feed_url, responseUrl)
    }

    // A relative href resolves against xml:base, itself resolved against the response URL (RFC 4287
    // §2, RFC 3986 §5.1). Feedsmith keeps only the root element's xml:base.
    const href = retrieveSelfLink(parsed)?.href
    const xmlBaseUrl = hooks.resolveUrl(parsed.feed.xml?.base, responseUrl)

    if (!xmlBaseUrl) {
      return hooks.repairUrl(href, responseUrl)
    }

    return hooks.resolveUrl(href, xmlBaseUrl)
  },
  getItemCount: (parsed) => {
    const items = parsed.format === 'atom' ? parsed.feed.entries : parsed.feed.items

    return items?.length ?? 0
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
          [parsed.feed.dc, 'dates'],
          [selfLink, 'href'],
          [alternateLink, 'href'],
        ])
      }
    }

    const urls = [responseUrl, ...comparedUrls]
    // Feeds write the site link without a scheme too, which a join would read as a path. A refused
    // link, such as a mail address, still names the host the item links are on.
    const siteUrl = composeUrlHooks().resolveTypedUrl(contentUrl) ?? contentUrl

    if (siteUrl) {
      urls.push(siteUrl)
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
    stripFragment: true,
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
    stripFragment: true,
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
    stripFragment: true,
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
    stripFragment: true,
    sortQueryParams: true,
    stripQuery: false,
    stripEmptyQuery: true,
    normalizeEncoding: true,
  },
]
