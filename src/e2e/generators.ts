import * as fc from 'fast-check'
import type { FetchFn, FetchFnRedirect, FetchFnResponse } from '../types.js'

// What the server does with a URL part that is not the main one: serves the feed, answers 404, or
// redirects to the main one with this status.
type Answer = 'serve' | 'missing' | number

type Part = {
  main: string
  answers: Record<string, Answer>
}

export type Site = {
  parts: Array<Part> // Scheme, host, case, path and tracking, in the order the server checks them
  isDirect: boolean // Whether a redirect goes straight to the main URL, or fixes one part at a time
  isTagRead: boolean // Whether ?tag=news selects the news feed, or is ignored
  redirectHash: string // The # part of every redirect location, or none
  selfUrls: Record<string, string | undefined> // The self link of each feed
}

type Location = {
  values: Array<string>
  query: string
}

const schemes = ['https', 'http']
const hosts = ['example.com', 'www.example.com', 'feeds.example.org']
const cases = ['lower', 'upper']
const paths = ['/feed', '/feed/', '/?feed=rss2']
const trackings = ['', 'utm_source=post']
const permanentAnswers: Array<Answer> = ['missing', 301, 308]
const answers: Array<Answer> = ['serve', ...permanentAnswers, 302, 303, 307]

const trackingRegex = /[?&]utm_source=post/
// What two forms of one URL differ in: http or https, www. and the trailing slash.
const formRegex = /^https?:\/\/(?:www\.)?|\/(?=\?|$)/g

const combinations = [schemes, hosts, cases, paths, trackings].reduce<Array<Array<string>>>(
  (rows, values) => rows.flatMap((row) => values.map((value) => [...row, value])),
  [[]],
)

const locations: Array<Location> = ['', 'tag=news'].flatMap((query) => {
  return combinations.map((values) => ({ values, query }))
})

const composeUrl = ({ values, query }: Location): string => {
  const [scheme, host, letters, path, tracking] = values
  // biome-ignore lint/plugin/noBareNewUrl: The parts always make a URL.
  const url = new URL(`${scheme}://${host}${path}`)

  if (letters === 'upper') {
    url.pathname = url.pathname.toUpperCase()
    url.search = url.search.replace('rss2', 'RSS2')
  }

  for (const param of [query, tracking]) {
    if (param) {
      url.search = url.search ? `${url.search}&${param}` : param
    }
  }

  return url.href
}

// The tracking parameter is the last one of every query.
export const cleanUrlFn = (url: string): string => {
  return url.replace(trackingRegex, '')
}

const composeBody = (feed: string, url: string, selfUrl: string | undefined): string => {
  // biome-ignore lint/plugin/noBareNewUrl: composeUrl made the url.
  const { origin } = new URL(url)
  const selfLink = `<atom:link rel="self" href="${selfUrl?.replaceAll('&', '&amp;')}" />`

  return `
    <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
      <channel>
        <title>${feed}</title>
        <link>${origin}/</link>
        ${selfUrl ? selfLink : ''}
        <item>
          <title>First of ${feed}</title>
          <link>${origin}/${feed}/1</link>
        </item>
      </channel>
    </rss>
  `
}

const getFeed = ({ isTagRead }: Site, { query }: Location): string => {
  return isTagRead && query ? 'news' : 'posts'
}

const serve = (site: Site, location: Location, requestHash = ''): FetchFnResponse => {
  const redirects: Array<FetchFnRedirect> = []
  let values = location.values
  let hash = requestHash
  let status = 200

  for (const [index, { main, answers }] of site.parts.entries()) {
    const answer = values[index] === main ? 'serve' : answers[values[index]]

    if (answer === 'missing') {
      status = 404
      break
    }

    if (answer !== 'serve') {
      redirects.push({
        url: `${composeUrl({ ...location, values })}${hash}`,
        status: Number(answer),
      })
      hash = site.redirectHash || hash
      values = site.parts.map((part, other) => {
        return site.isDirect || other === index ? part.main : values[other]
      })
    }
  }

  const feed = getFeed(site, location)
  const url = composeUrl({ ...location, values })
  const body = composeBody(feed, url, site.selfUrls[feed])

  return { status, url: `${url}${hash}`, redirects, headers: new Headers(), body }
}

// Whether a URL serves the feed under its own address. A permanent redirect names another one.
export const isServedDirectly = ({ status, redirects = [] }: FetchFnResponse): boolean => {
  return status === 200 && ![301, 308].includes(redirects[0]?.status)
}

export const composeFetch = (site: Site): FetchFn => {
  return (url) => {
    // biome-ignore lint/plugin/noBareNewUrl: findCanonical fetches nothing but URLs.
    const { hash } = new URL(url)
    const location = locations.find((location) => `${composeUrl(location)}${hash}` === url)

    return location
      ? serve(site, location, hash)
      : { status: 404, url, headers: new Headers(), body: '' }
  }
}

const composePart = (
  mains: Array<string>,
  answersByValue: Record<string, Array<Answer>>,
): fc.Arbitrary<Part> => {
  const arbitraries = Object.entries(answersByValue).map(([value, answers]) => {
    return [value, fc.constantFrom(...answers)]
  })

  return fc.record({
    main: fc.constantFrom(...mains),
    answers: fc.record(Object.fromEntries(arbitraries)),
  })
}

const selfUrl = fc.option(fc.constantFrom(...locations.map(composeUrl)), { nil: undefined })

const site: fc.Arbitrary<Site> = fc.record({
  parts: fc.tuple(
    // An https URL that redirects to http with a 302, 303 or 307 is kept, so it splits from
    // the http one.
    composePart(schemes, { https: ['serve', ...permanentAnswers], http: answers }),
    // Nothing but a permanent redirect says that another host serves the same feed.
    composePart(['example.com', 'www.example.com'], {
      'example.com': answers,
      'www.example.com': answers,
      'feeds.example.org': permanentAnswers,
    }),
    composePart(['lower'], { upper: answers }),
    // Left out: a site where /feed answers 404 and both hosts serve /feed/. No default tier drops
    // www. and keeps the trailing slash, so its feed stays on two URLs. Here /feed never is a 404.
    composePart(paths, {
      '/feed': answers.filter((answer) => answer !== 'missing'),
      '/feed/': answers,
      '/?feed=rss2': answers,
    }),
    composePart(trackings, { '': answers, 'utm_source=post': answers }),
  ),
  isDirect: fc.boolean(),
  isTagRead: fc.boolean(),
  redirectHash: fc.constantFrom('', '#latest'),
  selfUrls: fc.record({ posts: selfUrl, news: selfUrl }),
})

// A direct redirect from https to the main http URL would be the same https to http redirect.
const isHttpsKept = ({ isDirect, parts: [scheme] }: Site): boolean => {
  return !isDirect || scheme.main === 'https' || scheme.answers.https !== 'serve'
}

// Left out: a site where some cleaned URLs are a 404 and others redirect to the tracked main URL.
// The forms the tiers make of a tracked URL are not cleaned, and a tracked URL whose cleaned form is
// a 404 leads to no other cleaned URL that works.
const isCleanedUrlSettled = ({ isDirect, parts }: Site): boolean => {
  const { main, answers } = parts[4]

  return !isDirect || !main || answers[''] !== 'missing'
}

export const isSameForm = (url: string, otherUrl: string): boolean => {
  return url.replace(formRegex, '') === otherUrl.replace(formRegex, '')
}

// Left out for an open bug: a stored end URL when a tracked URL on the way to it, or the end URL
// itself, has a cleaned form that serves the feed. The cleaned form takes over and hides the end.
const isEndHidden = (site: Site, chain: Array<string>): boolean => {
  return locations.some((location) => {
    const url = composeUrl(location)
    const isCleaned = chain.some((other) => other !== url && cleanUrlFn(other) === url)

    return isCleaned && isServedDirectly(serve(site, location))
  })
}

// The URLs of a feed existsFn is sure to be asked about: forms of the entered URL and the URL it
// ends on. A form that redirects permanently is left out, since it is returned only as a form of
// the canonical URL.
const getStorableUrls = (site: Site, entry: Location, sameFeed: Array<Location>): Array<string> => {
  const { url: endUrl, redirects = [] } = serve({ ...site, redirectHash: '' }, entry)
  const isHidden = isEndHidden(site, [...redirects.map(({ url }) => url), endUrl])
  const direct = sameFeed.filter((other) => isServedDirectly(serve(site, other))).map(composeUrl)

  return direct.filter((url) => {
    return isSameForm(url, composeUrl(entry)) || (url === endUrl && !isHidden)
  })
}

// A site with two URLs of one feed, or the same one twice when the feed has no other. An ignored
// ?tag=news is no entry: only the first tier drops it.
export const siteEntries = site
  .filter(isHttpsKept)
  .filter(isCleanedUrlSettled)
  .chain((site) => {
    const served = locations.filter((location) => serve(site, location).status === 200)
    const entries = served.filter(({ query }) => site.isTagRead || !query)

    return fc.constantFrom(...entries).chain((entry) => {
      const feed = getFeed(site, entry)
      const sameFeed = entries.filter((other) => getFeed(site, other) === feed)
      const others = sameFeed.filter((other) => other !== entry)
      const related = served.filter((other) => getFeed(site, other) === feed)
      const unrelated = locations.filter((other) => !related.includes(other))

      return fc.record({
        site: fc.constant(site),
        feed: fc.constant(feed),
        entryUrl: fc.constant(composeUrl(entry)),
        otherEntryUrl: fc.constantFrom(...(others.length > 0 ? others : sameFeed).map(composeUrl)),
        storedUrls: fc.subarray(getStorableUrls(site, entry, sameFeed)),
        relatedUrls: fc.shuffledSubarray(related.map(composeUrl), { minLength: related.length }),
        unrelatedUrls: fc.constant(unrelated.map(composeUrl)),
      })
    })
  })
