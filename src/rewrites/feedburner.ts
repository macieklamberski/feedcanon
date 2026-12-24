import { normalizeUrl, parseBuiltUrl, toBuiltUrl } from 'trousse'
import { feedburner, getMainFeedUrl } from 'urlatlas'
import type { Rewrite } from '../types.js'

const platforms = [feedburner]

const cleanUrl = (url: URL): URL => {
  const normalized = normalizeUrl(url.href, {
    stripTrailingSlash: true,
    collapseSlashes: true,
    stripFragment: true,
    normalizeEncoding: true,
    normalizeUnicode: true,
    stripEmptyQuery: true,
  })

  return parseBuiltUrl(toBuiltUrl(normalized)) ?? url
}

export const feedburnerRewrite: Rewrite = {
  match: (url) => {
    return feedburner.isOwnHost(url.href)
  },

  rewrite: (url) => {
    const cleanedUrl = cleanUrl(url)
    // The older hosts of a feed and the parameters it drops come from urlatlas's rows. A URL is
    // tried as given first, then cleaned, since a row can write what cleaning removes.
    const mainUrl = parseBuiltUrl(
      toBuiltUrl(getMainFeedUrl(url.href, platforms) ?? getMainFeedUrl(cleanedUrl.href, platforms)),
    )

    if (!mainUrl) {
      return cleanedUrl
    }

    return cleanUrl(mainUrl)
  },
}
