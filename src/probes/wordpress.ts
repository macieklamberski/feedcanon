import { coerceArray, isPresent, parseBuiltUrl, toBuiltUrl } from 'trousse'
import { type FeedFormat, wordpress } from 'urlatlas'
import type { Probe } from '../types.js'

type FeedParam = {
  isComment: boolean
  value: string
}

const commentsFeedPathRegex = /\/comments\/feed(\/|$)/
const feedPathRegex = /\/feed(\/|$)/
const trailingSlashRegex = /\/$/

const feedFormats: Array<FeedFormat> = ['rss', 'atom', 'rdf']

const parseFeedParam = (url: URL): FeedParam | undefined => {
  const feed = url.searchParams.get('feed')?.toLowerCase()

  if (!feed) {
    return
  }

  return {
    isComment: feed.startsWith('comments-'),
    value: feed,
  }
}

// The path urlatlas writes for the feed a `?feed=` value names, when it lists that value.
const getFeedPath = (url: URL, feedParam: FeedParam): string | undefined => {
  const key = feedParam.isComment ? 'comments' : 'posts'
  const values = { scheme: url.protocol.slice(0, -1), host: url.host }

  for (const format of feedFormats) {
    const spellings = wordpress.feeds.getFeedSpellings(key, { values, format, variant: 'site' })

    if (!spellings) {
      continue
    }

    const [mainUrl, ...aliasUrls] = coerceArray(spellings.uri)
    const isListed = aliasUrls.some((aliasUrl) => {
      return parseBuiltUrl(toBuiltUrl(aliasUrl))?.searchParams.get('feed') === feedParam.value
    })

    if (isListed) {
      return parseBuiltUrl(toBuiltUrl(mainUrl))?.pathname
    }
  }
}

const createCandidate = (url: URL, pathname: string): string => {
  // biome-ignore lint/plugin/noBareNewUrl: Copies a parsed url, so this cannot throw.
  const candidate = new URL(url)

  candidate.pathname = pathname
  candidate.searchParams.delete('feed')

  return candidate.href
}

export const wordpressProbe: Probe = {
  match: (url) => {
    const feedParam = parseFeedParam(url)

    if (!feedParam) {
      return false
    }

    return isPresent(getFeedPath(url, feedParam))
  },

  getCandidates: (url) => {
    const feedParam = parseFeedParam(url)

    if (!feedParam) {
      return []
    }

    const feedPath = getFeedPath(url, feedParam)

    if (!feedPath) {
      return []
    }

    const basePath = url.pathname.replace(trailingSlashRegex, '')
    const pathRegex = feedParam.isComment ? commentsFeedPathRegex : feedPathRegex
    let candidatePath = basePath

    // A path that already contains the feed segment only loses the redundant param.
    if (!pathRegex.test(url.pathname)) {
      candidatePath = `${basePath}${feedPath.replace(trailingSlashRegex, '')}`
    }

    return [createCandidate(url, candidatePath), createCandidate(url, `${candidatePath}/`)]
  },
}
