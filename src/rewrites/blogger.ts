import { isAnyOf, normalizeUrl, parseBuiltUrl, type QueryParamPredicate, toBuiltUrl } from 'trousse'
import { blogger, blogspot, getMainFeedUrl, getMainSiteUrl } from 'urlatlas'
import type { Rewrite } from '../types.js'

const platforms = [blogger, blogspot]

// Blogger answers alt=json with JSON and an empty alt with a 400, never with a feed.
const isFeedlessAlt: QueryParamPredicate = (name, value) => {
  return name === 'alt' && (!value || isAnyOf(value, 'json'))
}

const cleanUrl = (url: URL): URL => {
  const normalized = normalizeUrl(url.href, {
    stripTrailingSlash: true,
    collapseSlashes: true,
    stripFragment: true,
    normalizeEncoding: true,
    normalizeUnicode: true,
    stripEmptyQuery: true,
    stripQueryParams: isFeedlessAlt,
    sortQueryParams: true,
  })

  return parseBuiltUrl(toBuiltUrl(normalized)) ?? url
}

export const bloggerRewrite: Rewrite = {
  match: (url) => {
    return blogger.isOwnHost(url.href) || blogspot.isOwnHost(url.href)
  },

  rewrite: (url) => {
    const cleanedUrl = cleanUrl(url)
    // The feeds, their legacy paths and their parameters come from urlatlas's rows, as do the
    // host and scheme of any page. A URL is tried as given first, then cleaned, since a row can
    // write what cleaning removes.
    const mainUrl = parseBuiltUrl(
      toBuiltUrl(
        getMainFeedUrl(url.href, platforms) ??
          getMainFeedUrl(cleanedUrl.href, platforms) ??
          getMainSiteUrl(cleanedUrl.href, platforms),
      ),
    )

    if (!mainUrl) {
      return cleanedUrl
    }

    return cleanUrl(mainUrl)
  },
}
