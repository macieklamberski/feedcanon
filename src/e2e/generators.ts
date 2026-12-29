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
  parts: Array<Part> // Scheme, host, letter case and path, in the order the server checks them
  isDirect: boolean // Whether a redirect goes straight to the main URL, or fixes one part at a time
  isTagRead: boolean // Whether ?tag=news selects the news feed, or is ignored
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
const permanentAnswers: Array<Answer> = ['missing', 301, 308]
const answers: Array<Answer> = ['serve', ...permanentAnswers, 302, 307]

const locations: Array<Location> = ['', 'tag=news'].flatMap((query) => {
  return schemes.flatMap((scheme) => {
    return hosts.flatMap((host) => {
      return cases.flatMap((letters) => {
        return paths.map((path) => ({ values: [scheme, host, letters, path], query }))
      })
    })
  })
})

const composeUrl = ({ values: [scheme, host, letters, path], query }: Location): string => {
  // biome-ignore lint/plugin/noBareNewUrl: The parts always make a URL.
  const url = new URL(`${scheme}://${host}${path}`)

  if (letters === 'upper') {
    url.pathname = url.pathname.toUpperCase()
    url.search = url.search.replace('rss2', 'RSS2')
  }

  if (query) {
    url.search = url.search ? `${url.search}&${query}` : query
  }

  return url.href
}

const composeBody = (feed: string, url: string, selfUrl: string | undefined): string => {
  // biome-ignore lint/plugin/noBareNewUrl: composeUrl made the url.
  const { origin } = new URL(url)
  const selfLink = `<atom:link rel="self" href="${selfUrl?.replace('&', '&amp;')}" />`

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

const serve = (site: Site, location: Location): FetchFnResponse => {
  const redirects: Array<FetchFnRedirect> = []
  let values = location.values
  let status = 200

  for (const [index, { main, answers }] of site.parts.entries()) {
    const answer = values[index] === main ? 'serve' : answers[values[index]]

    if (answer === 'missing') {
      status = 404
      break
    }

    if (answer !== 'serve') {
      redirects.push({ url: composeUrl({ ...location, values }), status: Number(answer) })
      values = site.parts.map((part, other) => {
        return site.isDirect || other === index ? part.main : values[other]
      })
    }
  }

  const feed = getFeed(site, location)
  const url = composeUrl({ ...location, values })
  const body = composeBody(feed, url, site.selfUrls[feed])

  return { status, url, redirects, headers: new Headers(), body }
}

export const composeFetch = (site: Site): FetchFn => {
  return (url) => {
    const location = locations.find((location) => composeUrl(location) === url)

    return location ? serve(site, location) : { status: 404, url, headers: new Headers(), body: '' }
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
    // An https URL that redirects to http with a 302 or 307 is kept, so it splits from the http one.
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
  ),
  isDirect: fc.boolean(),
  isTagRead: fc.boolean(),
  selfUrls: fc.record({ posts: selfUrl, news: selfUrl }),
})

// A direct redirect from https to the main http URL would be the same https to http redirect.
const isHttpsKept = ({ isDirect, parts: [scheme] }: Site): boolean => {
  return !isDirect || scheme.main === 'https' || scheme.answers.https !== 'serve'
}

// A site with two URLs of one feed, or the same one twice when the feed has no other. An ignored
// ?tag=news is no entry: only the first tier drops it.
export const siteEntries = site.filter(isHttpsKept).chain((site) => {
  const served = locations.filter((location) => serve(site, location).status === 200)
  const entries = served.filter(({ query }) => site.isTagRead || !query)

  return fc.constantFrom(...entries).chain((entry) => {
    const sameFeed = entries.filter((other) => getFeed(site, other) === getFeed(site, entry))
    const others = sameFeed.filter((other) => other !== entry)

    return fc.record({
      site: fc.constant(site),
      feed: fc.constant(getFeed(site, entry)),
      entryUrl: fc.constant(composeUrl(entry)),
      otherEntryUrl: fc.constantFrom(...(others.length > 0 ? others : sameFeed).map(composeUrl)),
    })
  })
})
