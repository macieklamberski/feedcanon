import assert from 'node:assert/strict'
import * as fc from 'fast-check'
import { isHostOf, isNumber, normalizeUrl } from 'trousse'
import type { FetchFn, FetchFnRedirect, FetchFnResponse, Rewrite } from '../types.js'

// How the server answers a URL: the feed, another feed, a page that is no feed, no answer at all,
// or an error or redirect with this status.
type Answer = 'serve' | 'other' | 'page' | 'down' | number

type Part = {
  main: string
  answers: Record<string, Answer>
}

type Location = {
  values: Array<string> // Scheme, host, spelling, path and tracking
  query: string
}

type Detour = {
  from: Location
  to: Location
  answer: Answer
}

type Step = {
  answer: Answer
  to: Location // Where a redirect goes
}

type Hooks = {
  isRepaired: boolean
  isRewritten: boolean // Whether a rewrite turns feeds.example.org into the main host
  isProbed: boolean
  isCleaned: boolean
  minItems: number
}

export type Site = {
  parts: Array<Part> // One per value of a location, in the order the server checks them
  detours: Array<Detour> // Single URLs that redirect elsewhere, whatever the parts say
  isDirect: boolean // Whether a redirect goes straight to the main URL, or fixes one part at a time
  isTagRead: boolean // Whether ?tag=news selects the news feed, or is ignored
  redirectHash: string // The # part of every redirect location, or none
  selfUrls: Record<string, string | undefined> // The self link of each feed, or 'own' for its URL
  hooks: Hooks // The options every search on the site runs with
}

const schemes = ['https', 'http']
const siteHosts = ['blog.example.com', 'www.blog.example.com']
const movedHosts = ['feeds.example.org', 'blog.example.com:8080']
const spellings = ['plain', 'upper', 'encoded', 'doubled', 'reversed']
const paths = ['/feed', '/feed/', '/?feed=rss2']
const trackings = ['', 'utm_source=post']
const deadAnswers: Array<Answer> = [404, 500, 'other', 'page', 'down']
const permanentStatuses: Array<Answer> = [301, 308]
const temporaryStatuses: Array<Answer> = [302, 303, 307]

const feedParamRegex = /(?:f|%66)eed=/i
const trackingParamRegex = /utm_/
const letterRegex = /^\/feed|rss2/
const feedRegex = /<title>(posts|news)</
const schemeRegex = /^https?/
const originRegex = /^https?:\/\/[^/]+/
// What two forms of one URL differ in: http or https, www. and the trailing slash.
const formRegex = /^https?:\/\/(?:www\.)?|\/(?=\?|$)/g

const composeUrl = ({ values, query }: Location): string => {
  const [scheme, host, spelling, path, tracking] = values
  const [pathname, feedParam] = path.split('?')
  const params = [feedParam, query, tracking].filter(Boolean)
  const search = spelling === 'reversed' ? params.reverse().join('&') : params.join('&')
  const resource = search ? `${pathname}?${search}` : pathname
  const origin = `${scheme}://${host}`

  switch (spelling) {
    case 'upper':
      return `${origin}${resource.replace(letterRegex, (text) => text.toUpperCase())}`
    case 'encoded':
      return `${origin}${resource.replace('feed', '%66eed')}`
    case 'doubled':
      return `${origin}/${resource}`
    default:
      return `${origin}${resource}`
  }
}

const combinations = [schemes, [...siteHosts, ...movedHosts], spellings, paths, trackings].reduce<
  Array<Array<string>>
>((rows, values) => rows.flatMap((row) => values.map((value) => [...row, value])), [[]])

// The plain location comes last, as a query of one parameter reads the same reversed.
const locationsByUrl: Record<string, Location> = Object.fromEntries(
  ['', 'tag=news']
    .flatMap((query) => combinations.map((values): Location => ({ values, query })))
    .toReversed()
    .map((location) => [composeUrl(location), location]),
)
const locations = Object.values(locationsByUrl)

export const cleanUrlFn = (url: string): string => {
  return normalizeUrl(url, { stripQueryParams: ['utm_source'] })
}

export const composeRewrite = ({ parts: [, host] }: Site): Rewrite => {
  return {
    match: (url) => isHostOf(url, movedHosts[0]),
    rewrite: (url) => Object.assign(url, { host: host.main }),
  }
}

const composeBody = (feed: string, url: string, selfUrl: string | undefined): string => {
  const origin = originRegex.exec(url)?.[0]
  const href = (selfUrl === 'own' ? url : selfUrl)?.replaceAll('&', '&amp;')

  return `
    <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
      <channel>
        <title>${feed}</title>
        <link>${origin}/</link>
        ${href === undefined ? '' : `<atom:link rel="self" href="${href}" />`}
        <item>
          <title>First of ${feed}</title>
          <link>${origin}/${feed}/1</link>
        </item>
      </channel>
    </rss>
  `
}

const answerOnce = (site: Site, location: Location): Step => {
  const detour = site.detours.find(({ from }) => composeUrl(from) === composeUrl(location))

  if (detour) {
    // The table holds one location per URL, so the target is served as when it is requested.
    const url = composeUrl({ ...detour.to, query: location.query })

    return { answer: detour.answer, to: locationsByUrl[url] }
  }

  for (const [index, { main, answers }] of site.parts.entries()) {
    const answer = location.values[index] === main ? 'serve' : answers[location.values[index]]

    if (answer !== 'serve') {
      const mains = site.parts.map((part) => part.main)
      const values = site.isDirect ? mains : location.values.with(index, main)

      return { answer, to: { ...location, values } }
    }
  }

  return { answer: 'serve', to: location }
}

// The response of a URL, or nothing from a server that is down or redirects in a loop.
const serve = (site: Site, start: Location, requestHash = ''): FetchFnResponse | undefined => {
  const redirects: Array<FetchFnRedirect> = []
  let location = start
  let hash = requestHash
  let step = answerOnce(site, location)

  while (isNumber(step.answer) && step.answer < 400) {
    if (redirects.length === 20) {
      return
    }

    redirects.push({ url: `${composeUrl(location)}${hash}`, status: step.answer })
    hash = site.redirectHash || hash
    location = step.to
    step = answerOnce(site, location)
  }

  if (step.answer === 'down') {
    return
  }

  const { answer } = step
  const url = composeUrl(location)
  const ownFeed = site.isTagRead && location.query ? 'news' : 'posts'
  const feed = answer === 'other' ? 'other' : ownFeed

  return {
    status: isNumber(answer) ? answer : 200,
    url: `${url}${hash}`,
    redirects,
    headers: new Headers(),
    body: answer === 'page' ? '<html></html>' : composeBody(feed, url, site.selfUrls[feed]),
  }
}

export const composeFetch = (site: Site): FetchFn => {
  return (url) => {
    const [address, hash] = url.split('#')
    const location = locationsByUrl[address]

    if (!location) {
      return { status: 404, url, headers: new Headers(), body: '' }
    }

    const response = serve(site, location, hash ? `#${hash}` : '')

    assert(response, 'The server does not answer')

    return response
  }
}

const getFeed = (response: FetchFnResponse | undefined): string | undefined => {
  if (response?.status === 200) {
    return feedRegex.exec(response.body)?.[1]
  }
}

const getServedFeed = (site: Site, location: Location): string | undefined => {
  return getFeed(serve(site, location))
}

// The URL a search starts from.
const rewriteLocation = ({ parts, hooks }: Site, { values, query }: Location): Location => {
  const isRewritten = hooks.isRewritten && values[1] === movedHosts[0]

  return { values: isRewritten ? values.with(1, parts[1].main) : values, query }
}

const isPermanent = (answer: Answer): boolean => permanentStatuses.includes(answer)

const isServed = (site: Site, url: string): boolean => {
  return (
    Object.hasOwn(locationsByUrl, url) && getServedFeed(site, locationsByUrl[url]) !== undefined
  )
}

// Whether a URL serves its feed under its own address. A permanent redirect names another one.
export const isServedDirectly = (site: Site, url: string): boolean => {
  return isServed(site, url) && !isPermanent(answerOnce(site, locationsByUrl[url]).answer)
}

const permanent = fc.constantFrom(...permanentStatuses)
const moved = fc.oneof(fc.constantFrom(...deadAnswers), permanent)
const working = fc.oneof(
  fc.constant<Answer>('serve'),
  permanent,
  fc.constantFrom(...temporaryStatuses),
)
const any = fc.oneof(working, moved)

const composePart = (
  mains: Array<string>,
  answers: Record<string, fc.Arbitrary<Answer>>,
): fc.Arbitrary<Part> => {
  return fc.record({ main: fc.constantFrom(...mains), answers: fc.record(answers) })
}

const location = fc.constantFrom(...locations)

const detour: fc.Arbitrary<Detour> = fc.record({
  from: location,
  to: location,
  answer: fc.constantFrom(...permanentStatuses, ...temporaryStatuses),
})

const selfUrl = fc.oneof(
  location.map(composeUrl),
  location.map((location) => composeUrl(location).replace(originRegex, '')),
  fc.constantFrom(undefined, 'own', '', 'feed', 'mailto:author@example.com'),
  fc.constantFrom('https://nowhere.example.net/feed', '//www.blog.example.com/feed#self'),
)

const schemeAnswer = fc.oneof(fc.constant<Answer>('serve'), moved)

const site: fc.Arbitrary<Site> = fc.record({
  parts: fc.tuple(
    // Left out: a temporary redirect between http and https. An https URL that redirects to http
    // with a 302, 303 or 307 is kept, so it splits from the http one. An https URL reached from
    // http that way is returned as it is, and its cleaner forms are not tried.
    composePart(schemes, { https: schemeAnswer, http: schemeAnswer }),
    composePart(siteHosts, {
      'blog.example.com': any,
      'www.blog.example.com': any,
      'feeds.example.org': any,
      // Nothing but a permanent redirect says that another port serves the same feed.
      'blog.example.com:8080': moved,
    }),
    composePart(['plain'], { upper: any, encoded: any, doubled: any, reversed: any }),
    // Left out: a site where /feed is dead, so here it never is. The default tiers lead to /feed
    // and not from one of its other spellings to the next, such as from /feed/ to /%66eed.
    composePart(paths, { '/feed': working, '/feed/': any, '/?feed=rss2': any }),
    composePart(trackings, { '': any, 'utm_source=post': any }),
  ),
  detours: fc.array(detour, { maxLength: 2 }),
  isDirect: fc.boolean(),
  isTagRead: fc.boolean(),
  redirectHash: fc.constantFrom('', '#latest'),
  selfUrls: fc.record({ posts: selfUrl, news: selfUrl }),
  hooks: fc.record({
    isRepaired: fc.boolean(),
    isRewritten: fc.boolean(),
    isProbed: fc.boolean(),
    isCleaned: fc.boolean(),
    minItems: fc.constantFrom(1, 5),
  }),
})

// Nothing but a permanent redirect, a rewrite or a self link says that feeds.example.org serves
// the same feed, so a site without the first two gets a self link to its main URL.
const isJoinedByLink = ({ hooks, parts }: Site): boolean => {
  const answer = parts[1].answers[movedHosts[0]]

  return !hooks.isRewritten && !deadAnswers.includes(answer) && !isPermanent(answer)
}

const addSelfLinks = (site: Site): Site => {
  if (!isJoinedByLink(site)) {
    return site
  }

  const values = site.parts.map(({ main }) => main)
  const posts = composeUrl({ values, query: '' })
  const news = composeUrl({ values, query: 'tag=news' })

  return { ...site, selfUrls: { posts, news } }
}

// Left out, a known limit: a self link to another host, in a feed below minItems. It is refused
// when the entered URL has another query, and not tried again once the probe drops that query.
const isLinkRetried = (site: Site): boolean => {
  return site.hooks.minItems === 1 || !site.hooks.isProbed || !isJoinedByLink(site)
}

// Below minItems, a self link with another query counts only from a URL that ends where it does.
// So one with a parameter that only a hook that is off removes depends on the entered URL.
const isLinkQueryRemoved = ({ hooks, selfUrls }: Site, feed: string): boolean => {
  const link = `${selfUrls[feed]}`
  const isFeedKept = !hooks.isProbed && feedParamRegex.test(link)
  const isTrackingKept = !hooks.isCleaned && trackingParamRegex.test(link)

  return hooks.minItems === 1 || !(isFeedKept || isTrackingKept)
}

// Left out, a known limit: a self link to another host whose cleaned form does not serve. The
// link is only tried cleaned, so the URL it names is never reached.
const isLinkServedCleaned = (site: Site, feed: string): boolean => {
  const cleanedUrl = cleanUrlFn(`${site.selfUrls[feed]}`)

  return !isJoinedByLink(site) || !site.hooks.isCleaned || isServed(site, cleanedUrl)
}

// A direct redirect to the main URL would be the same redirect between http and https.
const isSchemeKept = ({ isDirect, parts: [{ main, answers }] }: Site): boolean => {
  return !isDirect || answers[main === 'https' ? 'http' : 'https'] !== 'serve'
}

// Left out, a known limit: a self link written as a path, on a host where a detour leaves it dead.
// From a host where it works, the feed ends on another URL.
const isRelativeLinkAlive = (site: Site, feed: string): boolean => {
  return site.detours.every(({ from }) => {
    const url = composeUrl(from)
    const selfUrl = `${originRegex.exec(url)?.[0]}${site.selfUrls[feed]}`
    const isLinked = url === selfUrl || (site.hooks.isCleaned && url === cleanUrlFn(selfUrl))

    return !isLinked || isServed(site, url)
  })
}

// Left out: a detour from https to http, a temporary one from http to https or to or from another
// host, and one that leaves a URL of the site dead.
const isDetourSettled = (site: Site): boolean => {
  return site.detours.every(({ from, to, answer }) => {
    const [scheme, host, , path] = from.values
    const [, , , toPath] = to.values
    // Left out, a known limit: a detour from a URL whose plain spelling is dead, such as from /FEED
    // to /FEED of another host. The search ends there, and /feed of that host is not tried.
    const plainFrom = { ...from, values: from.values.with(2, 'plain') }
    const isSiteHost = siteHosts.includes(host)
    const isAlive = !isSiteHost || getServedFeed(site, plainFrom)
    const end = serve({ ...site, redirectHash: '' }, from)
    const endScheme = end?.url.split(':')[0]
    const isSameScheme = [to.values[0], endScheme].every((other) => other === scheme)
    const isSameHost = isSiteHost && isSameScheme && host === to.values[1]
    // Left out, a known limit: a redirect target the rewrite breaks. It is returned as the server
    // sent it, and gives nothing when it is entered again.
    const target = rewriteLocation(site, to)
    const isRewriteAlive = target.values === to.values || getServedFeed(site, target)
    // Left out, a known limit: a permanent redirect to /?feed=rss2 from /feed or /feed/, which the
    // probe tries for it. The probe runs once, before the search, so the search can end on a URL it
    // would still change.
    const isProbeUndone = site.hooks.isProbed && path !== '/?feed=rss2' && toPath === '/?feed=rss2'

    // Left out, a known limit: a permanent redirect to a URL of the feed that is no form of the one
    // the same path leads to over the other scheme or on the other of siteHosts, such as one that
    // adds a tracking parameter over http alone. A search can end on either.
    const hosts = isSiteHost ? siteHosts : [host]
    const isSplit =
      isPermanent(answer) &&
      getFeed(end) &&
      schemes.some((otherScheme) => {
        return hosts.some((otherHost) => {
          const values = from.values.with(0, otherScheme).with(1, otherHost)
          const otherEnd = serve({ ...site, redirectHash: '' }, { ...from, values })

          return getFeed(otherEnd) && !isSameForm(`${end?.url}`, `${otherEnd?.url}`)
        })
      })

    if (!isAlive || !isRewriteAlive || isSplit) {
      return false
    }

    return isPermanent(answer) ? (scheme === 'http' || isSameScheme) && !isProbeUndone : isSameHost
  })
}

// Left out: a site whose main URL is the /?feed=rss2 the probe turns into /feed. The search can end
// on the /?feed=rss2 of another host, which no probe has seen.
const isProbeSettled = ({ hooks, parts: [, , , path] }: Site): boolean => {
  return !hooks.isProbed || path.main !== '/?feed=rss2'
}

export const isSameForm = (url: string, otherUrl: string): boolean => {
  return url.replace(formRegex, '') === otherUrl.replace(formRegex, '')
}

const isSameAddress = (url: string, otherUrl: string): boolean => {
  return url.replace(schemeRegex, '') === otherUrl.replace(schemeRegex, '')
}

// The URLs existsFn is sure to be asked about: forms of the entered URL, the URL its permanent
// redirects lead to, and the URL it ends on, cleaned and as it is. Left out: one that redirects
// permanently, since the search can end on the URL it moved to.
const getPromisedUrls = (site: Site, entry: Location, feedUrls: Array<string>): Array<string> => {
  const { isCleaned } = site.hooks
  const start = rewriteLocation(site, entry)
  const { url: endUrl = '', redirects } = serve({ ...site, redirectHash: '' }, start) ?? {}
  const movedUrl = redirects?.find(({ status }) => !isPermanent(status))?.url ?? endUrl
  const ends = [movedUrl, endUrl, isCleaned ? cleanUrlFn(endUrl) : endUrl]

  return feedUrls.filter((url) => {
    const isForm = isSameForm(url, composeUrl(start))
    const isEnd = ends.some((end) => isSameAddress(url, end))

    return (isForm || isEnd) && isServedDirectly(site, url)
  })
}

// Which URLs of a feed end on one: only the first tier drops an ignored ?tag=news, only cleanUrlFn
// a tracking parameter beside other ones, and only the probe turns /?feed=rss2 into /feed.
const isJoined = ({ isTagRead, hooks }: Site, { values, query }: Location): boolean => {
  const [, , , path, tracking] = values

  return (
    (isTagRead || !query) &&
    (hooks.isProbed || path !== '/?feed=rss2') &&
    (hooks.isCleaned || !tracking)
  )
}

// The rewrite can turn a URL that serves the feed into one that does not.
const isEntry = (site: Site, feed: string, location: Location): boolean => {
  return isJoined(site, location) && getServedFeed(site, rewriteLocation(site, location)) === feed
}

// A redirect of an entry can leave it with a URL on the way that is no entry, or end on one.
const isEveryStopEntry = (site: Site, feed: string, entries: Array<Location>): boolean => {
  return entries.every((entry) => {
    const { url, redirects = [] } = serve({ ...site, redirectHash: '' }, entry) ?? { url: '' }
    const urls = [...redirects.map(({ url }) => url), url]

    return urls.every((url) => {
      return !isServedDirectly(site, url) || isEntry(site, feed, locationsByUrl[url])
    })
  })
}

// Left out, a known limit: a site that serves a tracked URL, not its cleaned form, and another
// untracked one. The forms the tiers make of a tracked URL are not cleaned, and a tracked URL whose
// cleaned form does not serve leads to no other cleaned URL that works.
const isCleanedUrlSettled = (entries: Array<Location>, urls: Array<string>): boolean => {
  const isUntracked = entries.some(({ values }) => !values[4])

  return !isUntracked || entries.every((entry) => urls.includes(cleanUrlFn(composeUrl(entry))))
}

const composeEntries = (site: Site, feed: string) => {
  const related = locations.filter((location) => getServedFeed(site, location) === feed)
  const relatedUrls = related.map(composeUrl)
  const entries = related.filter((location) => isEntry(site, feed, location))

  return { site, feed, entries, relatedUrls }
}

// A site with two URLs of one feed, or the same one twice when the feed has no other.
export const siteEntries = fc
  .tuple(site.filter(isSchemeKept).map(addSelfLinks), fc.constantFrom('posts', 'news'))
  .filter(([site, feed]) => {
    return (
      isProbeSettled(site) &&
      isLinkRetried(site) &&
      isLinkQueryRemoved(site, feed) &&
      isLinkServedCleaned(site, feed)
    )
  })
  .filter(([site, feed]) => isDetourSettled(site) && isRelativeLinkAlive(site, feed))
  .map(([site, feed]) => composeEntries(site, feed))
  .filter(({ site, feed, entries, relatedUrls }) => {
    return (
      entries.length > 0 &&
      isEveryStopEntry(site, feed, entries) &&
      isCleanedUrlSettled(entries, relatedUrls)
    )
  })
  .chain(({ site, feed, entries, relatedUrls }) => {
    const unrelatedUrls = Object.keys(locationsByUrl).filter((url) => !relatedUrls.includes(url))

    return fc.constantFrom(...entries).chain((entry) => {
      const others = entries.filter((other) => other !== entry)

      return fc.record({
        site: fc.constant(site),
        feed: fc.constant(feed),
        entryUrl: fc.constant(composeUrl(entry)),
        otherEntryUrl: fc.constantFrom(...(others.length > 0 ? others : entries).map(composeUrl)),
        promisedUrls: fc.subarray(getPromisedUrls(site, entry, relatedUrls)),
        relatedUrls: fc.shuffledSubarray(relatedUrls, { minLength: relatedUrls.length }),
        unrelatedUrls: fc.constant(unrelatedUrls),
      })
    })
  })
