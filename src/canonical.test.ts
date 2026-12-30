import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { resolveUrl, sleep } from 'trousse'
import { findCanonical } from './canonical.js'
import { defaultNormalizeOptions, defaultParser, defaultTiers } from './defaults.js'
import { wordpressProbe } from './probes/wordpress.js'
import { bloggerRewrite } from './rewrites/blogger.js'
import { feedburnerRewrite } from './rewrites/feedburner.js'
import type {
  ErrorContext,
  FetchFn,
  FetchFnResponse,
  FindCanonicalOptions,
  ParserAdapter,
  Probe,
  RepairUrlFn,
  ResolveUrlFn,
  Rewrite,
} from './types.js'

// A hook must leave its own answer as it is, so a marked url is not marked again.
const markUrl = (url: string, mark: string): string => {
  return url.endsWith(mark) ? url : `${url}${mark}`
}

// Refuses every url on blocked.example.com and joins the rest.
const refuseBlockedUrl: ResolveUrlFn = (url, baseUrl) => {
  const resolvedUrl = resolveUrl(url, baseUrl)

  return resolvedUrl?.includes('blocked.example.com') ? undefined : resolvedUrl
}

// Stand-in for an injected cleaner (e.g. urlpurifier): removes doing_wp_cron.
const stripWpCron = (url: string): string => {
  const parsed = new URL(url)
  parsed.searchParams.delete('doing_wp_cron')
  return parsed.toString()
}

const aliasRewrite: Rewrite = {
  match: (url) => url.hostname === 'alias.example.org',
  rewrite: (url) => {
    url.hostname = 'example.org'

    return url
  },
}

const compareStrings = (left: string, right: string): number => {
  return left.localeCompare(right)
}

describe('findCanonical', () => {
  // Helper that provides type context for options, enabling proper callback typing.
  const toOptions = <T>(o: FindCanonicalOptions<T> & { parser: ParserAdapter<T> }) => o

  const createMockParser = (selfUrl: string | undefined): ParserAdapter<string> => {
    return {
      parse: (body) => body,
      getSelfUrl: (_parsed, responseUrl, repairUrlFn) => {
        if (!selfUrl || !repairUrlFn) {
          return selfUrl
        }

        return repairUrlFn(selfUrl, responseUrl)
      },
      getSignature: (parsed) => parsed,
    }
  }

  const createMockFetch = (responses: Record<string, Partial<FetchFnResponse>>) => {
    return (url: string): FetchFnResponse => {
      const response = responses[url]

      if (!response) {
        throw new Error(`No mock for ${url}`)
      }

      return {
        status: response.status ?? 200,
        url: response.url ?? url,
        body: response.body ?? '',
        headers: response.headers ?? new Headers(),
        redirects: response.redirects,
      }
    }
  }

  describe('core behavior', () => {
    describe('self URL handling', () => {
      it('should ignore a Link header self URL that is not http', async () => {
        const value = 'https://example.com/feed'
        const fetchCalls: Array<string> = []
        const mockFetch = createMockFetch({
          'https://example.com/feed': {
            body: '<feed></feed>',
            headers: new Headers({ link: '<ftp://example.com/feed>; rel="self"' }),
          },
        })
        const options = toOptions({
          fetchFn: (url) => {
            fetchCalls.push(url)
            return mockFetch(url)
          },
          parser: createMockParser(undefined),
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual([value])
      })

      it('should not fetch a self URL equal to the final URL of a temporary redirect', async () => {
        const value = 'http://example.com/feed'
        const expected = ['http://example.com/feed']
        const fetchCalls: Array<string> = []
        const body = '<feed></feed>'
        const mockFetch = createMockFetch({
          'http://example.com/feed': {
            body,
            url: 'https://example.com/feed',
            redirects: [{ url: 'http://example.com/feed', status: 302 }],
          },
          'https://example.com/feed': { body },
        })
        const options = toOptions({
          fetchFn: (url) => {
            fetchCalls.push(url)
            return mockFetch(url)
          },
          parser: createMockParser('https://example.com/feed'),
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      it('should return a self URL equal to the final URL of a temporary redirect', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': {
              body,
              url: 'https://example.com/feed',
              redirects: [{ url: 'http://example.com/feed', status: 302 }],
            },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('https://example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should match self URL when initial feed came through a temporary redirect', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://feeds.example.net/feed'
        const createBody = (date: string) => `
          <?xml version="1.0"?>
          <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
            <channel>
              <title>Example</title>
              <link>https://example.com</link>
              <lastBuildDate>${date}</lastBuildDate>
              <atom:link rel="self" href="https://feeds.example.net/feed"/>
              <item>
                <title>Post</title>
                <link>https://feeds.example.net/~r/post</link>
              </item>
            </channel>
          </rss>
        `
        const fetchFn = createMockFetch({
          'https://example.com/feed': {
            body: createBody('Mon, 01 Jan 2024 00:00:00 GMT'),
            url: 'https://feeds.example.net/feed',
            redirects: [{ url: 'https://example.com/feed', status: 302 }],
          },
          'https://feeds.example.net/feed': { body: createBody('Tue, 02 Jan 2024 00:00:00 GMT') },
        })

        expect(await findCanonical(value, { fetchFn })).toBe(expected)
      })

      it('should adopt cleaner self URL when valid', async () => {
        const value = 'http://www.blog.example.com/rss.xml?source=homepage&_=1702934567'
        const expected = 'https://blog.example.com/rss.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.blog.example.com/rss.xml?source=homepage&_=1702934567': { body },
            'https://blog.example.com/rss.xml': { body },
          }),
          parser: createMockParser('https://blog.example.com/rss.xml'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use initialResponseUrl when self URL does not work', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://old.example.com/feed': { status: 404 },
          }),
          parser: createMockParser('https://old.example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should use initialResponseUrl when self URL produces different content', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed>summary</feed>' },
            'https://example.com/feed/full': { body: '<feed>full content</feed>' },
          }),
          parser: createMockParser('https://example.com/feed/full'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should prefer non-www when both work', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('https://example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should handle feed:// protocol in self URL', async () => {
        const value = 'https://example.com/rss.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/rss.xml': { body },
          }),
          parser: createMockParser('feed://example.com/rss.xml'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should resolve relative self URL', async () => {
        const value = 'https://example.com/blog/feed.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/blog/feed.xml': { body },
          }),
          parser: createMockParser('feed.xml'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should resolve relative self URL against xml:base', async () => {
        const value = 'https://example.com/old/feed.xml'
        const expected = 'https://example.com/blog/feed.xml'
        const body = `
          <?xml version="1.0"?>
          <feed xmlns="http://www.w3.org/2005/Atom" xml:base="/blog/">
            <title>Test</title>
            <link rel="self" href="feed.xml"/>
          </feed>
        `
        const fetchFn = createMockFetch({
          'https://example.com/old/feed.xml': { body },
          'https://example.com/blog/feed.xml': { body },
        })

        expect(await findCanonical(value, { fetchFn })).toBe(expected)
      })

      it('should keep the spelling of the response URL when joining xml:base and the self URL', async () => {
        const value = 'https://example.com/rss'
        const expected = 'https://example.com/a&amp;b/blog/feed.xml'
        const body = `
          <?xml version="1.0"?>
          <feed xmlns="http://www.w3.org/2005/Atom" xml:base="blog/">
            <title>Test</title>
            <link rel="self" href="feed.xml"/>
          </feed>
        `
        const options: FindCanonicalOptions = {
          fetchFn: createMockFetch({
            'https://example.com/rss': { body, url: 'https://example.com/a&amp;b/' },
            'https://example.com/a&amp;b/blog/feed.xml': { body },
          }),
        }

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should resolve relative self URL against scheme-less xml:base with a port', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.org:8080/blog/feed.atom'
        const body = `
          <?xml version="1.0"?>
          <feed xmlns="http://www.w3.org/2005/Atom" xml:base="example.org:8080/blog/">
            <title>Test</title>
            <link rel="self" href="feed.atom"/>
          </feed>
        `
        const fetchFn = createMockFetch({
          'https://example.com/feed': { body },
          'https://example.org:8080/blog/feed.atom': { body },
        })

        expect(await findCanonical(value, { fetchFn })).toBe(expected)
      })

      it('should repair self URL before resolving it against xml:base', async () => {
        const value = 'https://example.com/old/feed.xml'
        const expected = 'https://example.com/feed.xml'
        const body = `
          <?xml version="1.0"?>
          <feed xmlns="http://www.w3.org/2005/Atom" xml:base="/blog/">
            <title>Test</title>
            <link rel="self" href="https//example.com/feed.xml"/>
          </feed>
        `
        const fetchFn = createMockFetch({
          'https://example.com/old/feed.xml': { body },
          'https://example.com/feed.xml': { body },
        })

        expect(await findCanonical(value, { fetchFn })).toBe(expected)
      })

      it('should run every URL read from input through repairUrlFn', async () => {
        const value = 'https://example.com/feed'
        const expected = [
          'https://example.com/feed/repaired',
          'https://example.com/linked/repaired',
          'http://example.com/linked/repaired',
          'https://example.com/blog//feed.xml/repaired',
          'http://example.com/blog//feed.xml/repaired',
        ]
        const body = `
          <?xml version="1.0"?>
          <feed xmlns="http://www.w3.org/2005/Atom" xml:base="/blog/">
            <title>Test</title>
            <link rel="self" href="feed.xml"/>
          </feed>
        `
        const fetchedUrls: Array<string> = []
        const fetchFn: FetchFn = (url) => {
          fetchedUrls.push(url)

          return {
            url,
            status: url === 'https://example.com/feed/repaired' ? 200 : 404,
            headers: new Headers({ link: '</linked>; rel="self"' }),
            body,
          }
        }
        const markingRepairUrlFn: RepairUrlFn = (url) => markUrl(url, '/repaired')

        await findCanonical(value, { fetchFn, repairUrlFn: markingRepairUrlFn, tiers: [] })

        expect(fetchedUrls).toEqual(expected)
      })

      it('should prefer Link header self URL over feed self URL', async () => {
        const value = 'https://example.com/feed?format=rss'
        const expected = 'https://example.com/rss.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': {
              body,
              headers: new Headers({ link: '<https://example.com/rss.xml>; rel="self"' }),
            },
            'https://example.com/rss.xml': { body },
            'https://example.com/atom.xml': { body },
          }),
          parser: createMockParser('https://example.com/atom.xml'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should fetch a self URL named by the Link header and the feed once', async () => {
        const value = 'https://example.com/feed.xml'
        const expected = [value, 'https://example.com/rss.xml', 'http://example.com/rss.xml']
        const fetchedUrls: Array<string> = []
        const options = toOptions({
          fetchFn: (url: string) => {
            fetchedUrls.push(url)

            return createMockFetch({
              [value]: {
                body: '<feed></feed>',
                headers: new Headers({ link: '<https://example.com/rss.xml>; rel="self"' }),
              },
              'https://example.com/rss.xml': { status: 404 },
            })(url)
          },
          parser: createMockParser('https://example.com/rss.xml'),
          tiers: [],
        })

        await findCanonical(value, options)

        expect(fetchedUrls).toEqual(expected)
      })

      it('should stop at Link header self URL equal to response URL with unsorted query', async () => {
        const value = 'https://example.com/feed?b=1&a=2'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?b=1&a=2': {
              body,
              headers: new Headers({ link: '<https://example.com/feed?b=1&a=2>; rel="self"' }),
            },
            'https://example.com/atom.xml': { body },
          }),
          parser: createMockParser('https://example.com/atom.xml'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep self URL query in declared order', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com/rss?b=1&a=2'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.com/rss?b=1&a=2': { body },
          }),
          parser: createMockParser('https://example.com/rss?b=1&a=2'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use feed self URL when Link header has no self link', async () => {
        const value = 'https://example.com/feed?format=rss'
        const expected = 'https://example.com/rss.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': {
              body,
              headers: new Headers({ link: '<https://hub.example.com/>; rel="hub"' }),
            },
            'https://example.com/rss.xml': { body },
          }),
          parser: createMockParser('https://example.com/rss.xml'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use self URL from Link header with several links', async () => {
        const value = 'https://example.com/feed?format=rss'
        const expected = 'https://example.com/rss.xml'
        const body = '<feed></feed>'
        const link =
          '<https://hub.example.com/>; rel="hub", <https://example.com/rss.xml>; rel=self'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': { body, headers: new Headers({ link }) },
            'https://example.com/rss.xml': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should ignore rel inside a quoted Link header parameter', async () => {
        const value = 'https://example.com/feed?format=rss'
        const expected = 'https://example.com/rss.xml'
        const body = '<feed></feed>'
        const link =
          '<https://example.com/atom.xml>; title="News; rel=self daily"; rel="alternate", <https://example.com/rss.xml>; rel="self"'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': { body, headers: new Headers({ link }) },
            'https://example.com/atom.xml': { body },
            'https://example.com/rss.xml': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use the Link header self link after a link without rel', async () => {
        const value = 'https://example.com/feed?format=rss'
        const expected = 'https://example.com/rss.xml'
        const body = '<feed></feed>'
        const link =
          '<https://example.com/style.css>; type="text/css", <https://example.com/rss.xml>; rel="self"'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': { body, headers: new Headers({ link }) },
            'https://example.com/rss.xml': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should skip a Link header self link with an empty target', async () => {
        const value = 'https://example.com/feed?format=rss'
        const expected = 'https://example.com/rss.xml'
        const body = '<feed></feed>'
        const link = '<>; rel="self", <https://example.com/rss.xml>; rel="self"'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': { body, headers: new Headers({ link }) },
            'https://example.com/rss.xml': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should resolve relative Link header self URL against response URL', async () => {
        const value = 'https://example.com/feed?format=rss'
        const expected = 'https://feeds.example.com/blog/rss.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': {
              body,
              url: 'https://feeds.example.com/blog/feed?format=rss',
              headers: new Headers({ link: '<rss.xml>; rel="self"' }),
            },
            'https://feeds.example.com/blog/rss.xml': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should repair a Link header self URL before resolving it', async () => {
        const value = 'https://example.com/feed?format=rss'
        const expected = 'https://example.com/a&b/rss.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': {
              body,
              headers: new Headers({ link: '<https://example.com/a&amp;b/rss.xml>; rel="self"' }),
            },
            'https://example.com/a&b/rss.xml': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should repair a Link header self URL that equals the joined self URL of the feed', async () => {
        const value = 'https://example.com/rss'
        const expected = 'https://example.com/a&b/blog/feed.xml'
        const body = `
          <?xml version="1.0"?>
          <feed xmlns="http://www.w3.org/2005/Atom" xml:base="blog/">
            <title>Test</title>
            <link rel="self" href="feed.xml"/>
          </feed>
        `
        const options: FindCanonicalOptions = {
          fetchFn: createMockFetch({
            'https://example.com/rss': {
              body,
              url: 'https://example.com/a&amp;b/',
              headers: new Headers({
                link: '<https://example.com/a&amp;b/blog/feed.xml>; rel="self"',
              }),
            },
            'https://example.com/a&b/blog/feed.xml': { body },
          }),
        }

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should fetch a Link header self URL in parsed form when a rewrite throws', async () => {
        const value = 'https://example.com/feed?format=rss'
        const expected = 'https://example.com/rss.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': {
              body,
              headers: new Headers({ link: '<HTTPS://Example.COM/rss.xml>; rel="self"' }),
            },
            'https://example.com/rss.xml': { body },
          }),
          parser: createMockParser(undefined),
          rewrites: [
            {
              match: () => true,
              rewrite: () => {
                throw new Error('Rewrite failed')
              },
            },
          ],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should fetch a Link header self URL with an uppercase scheme and host in parsed form', async () => {
        const value = 'https://example.com/feed?format=rss'
        const expected = 'https://example.com/rss.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': {
              body,
              headers: new Headers({ link: '<HTTPS://Example.COM/rss.xml>; rel="self"' }),
            },
            'https://example.com/rss.xml': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should try feed self URL when Link header self URL fails', async () => {
        const value = 'https://example.com/feed?format=rss'
        const expected = 'https://example.com/rss.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': {
              body,
              headers: new Headers({ link: '<https://example.com/old.xml>; rel="self"' }),
            },
            'https://example.com/old.xml': { status: 404 },
            'http://example.com/old.xml': { status: 404 },
            'https://example.com/rss.xml': { body },
          }),
          parser: createMockParser('https://example.com/rss.xml'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not fetch feed self URL when Link header self URL verifies', async () => {
        const value = 'https://example.com/feed?format=rss'
        const fetchedUrls: Array<string> = []
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': {
              body,
              headers: new Headers({ link: '<https://example.com/rss.xml>; rel="self"' }),
            },
            'https://example.com/rss.xml': { body },
            'https://example.com/atom.xml': { body },
          }),
          parser: createMockParser('https://example.com/atom.xml'),
          onFetch: ({ url }) => {
            fetchedUrls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(fetchedUrls).not.toContain('https://example.com/atom.xml')
      })

      it('should use initialResponseUrl when no self URL present', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should ignore self URL that points to non-feed content', async () => {
        const value = 'https://example.com/feed.xml'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed.xml': { body: '<feed></feed>' },
            'https://example.com/blog': { body: '<!DOCTYPE html><html></html>' },
          }),
          parser: createMockParser('https://example.com/blog'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should use redirect destination when self URL redirects', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://old.example.com/rss': { body, url: 'https://example.com/feed' },
          }),
          parser: createMockParser('https://old.example.com/rss'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should prefer lowercase URL path when content matches', async () => {
        const value = 'https://example.com/Blog/Feed.XML'
        const expected = 'https://example.com/blog/feed.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/Blog/Feed.XML': { body },
            'https://example.com/blog/feed.xml': { body },
          }),
          parser: createMockParser('https://example.com/blog/feed.xml'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should handle scheme-relative URL by defaulting to HTTPS', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('//example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should strip fragment from self URL', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('https://example.com/feed#section'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should handle self URL with different protocol', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'http://example.com/feed': { body },
          }),
          parser: createMockParser('http://example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should use self URL redirect destination as candidate source', async () => {
        const value = 'https://old.example.com/feed'
        const expected = 'https://new.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://old.example.com/feed': { body },
            'https://alias.example.com/feed': { body, url: 'https://new.example.com/feed' },
            'https://new.example.com/feed': { body },
          }),
          parser: createMockParser('https://alias.example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })
    })

    describe('protocol handling', () => {
      it('should not retry an https candidate that redirects temporarily to http', async () => {
        const value = 'http://example.com/feed/'
        const expected = 'https://example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed/': { body },
            'https://example.com/feed/': { body },
            'https://example.com/feed': {
              body,
              url: 'http://example.com/other',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep http when the https URL redirects temporarily to another http URL', async () => {
        const value = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'http://example.com/other',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep http when the https URL lands on a URL with an uppercase HTTP scheme', async () => {
        const value = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'HTTP://example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should upgrade HTTP to HTTPS when content matches', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should upgrade HTTP to HTTPS when share links encode the request protocol', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://example.com/feed'
        const createBody = (protocol: string) => {
          return `
            <rss version="2.0">
              <channel>
                <title>Example</title>
                <item>
                  <title>Post</title>
                  <description>https://share.example.org/share?url=${protocol}%3A%2F%2Fexample.com%2Fpost</description>
                </item>
              </channel>
            </rss>
          `
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body: createBody('http') },
            'https://example.com/feed': { body: createBody('https') },
          }),
          parser: defaultParser,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should fetch no other HTTPS candidate when HTTP wins with the cleanest URL', async () => {
        const value = 'http://example.com/feed'
        const fetchedUrls: Array<string> = []
        const expected = ['http://example.com/feed', 'https://example.com/feed']
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          onFetch: ({ url }) => {
            fetchedUrls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(fetchedUrls).toEqual(expected)
      })

      it('should keep HTTP when HTTPS fails', async () => {
        const value = 'http://legacy.example.com/feed.rss'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://legacy.example.com/feed.rss': { body },
            'https://legacy.example.com/feed.rss': { status: 500 },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep HTTP when HTTPS redirects back to it', async () => {
        const value = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': { body, url: 'http://example.com/feed' },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return the HTTPS form of the URL an HTTP self URL redirects to temporarily', async () => {
        const value = 'https://feeds.example.org/blog'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://feeds.example.org/blog': { body },
            'http://www.example.com/feed/': {
              body,
              url: 'http://feeds.example.org/blog',
              redirects: [{ url: 'http://www.example.com/feed/', status: 307 }],
            },
            'https://www.example.com/feed/': {
              body,
              url: 'http://feeds.example.org/blog',
              redirects: [{ url: 'https://www.example.com/feed/', status: 307 }],
            },
          }),
          parser: createMockParser('http://www.example.com/feed/'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should rewrite the URL an HTTP self URL redirects to temporarily before returning it', async () => {
        const value = 'https://feeds.example.org/blog'
        const body = '<feed></feed>'
        const hostRewrite: Rewrite = {
          match: (url) => url.hostname === 'feeds2.example.org',
          rewrite: (url) => {
            url.hostname = 'feeds.example.org'
            return url
          },
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://feeds.example.org/blog': { body },
            'http://www.example.com/feed/': {
              body,
              url: 'http://feeds2.example.org/blog',
              redirects: [{ url: 'http://www.example.com/feed/', status: 302 }],
            },
          }),
          parser: createMockParser('http://www.example.com/feed/'),
          rewrites: [hostRewrite],
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep an HTTP URL that redirects temporarily when no HTTPS form serves the feed', async () => {
        const value = 'http://www.example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed/': {
              body,
              url: 'http://feeds.example.org/blog',
              redirects: [{ url: 'http://www.example.com/feed/', status: 302 }],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return the HTTPS URL the final URL of an HTTP winner has moved to', async () => {
        const value = 'http://www.example.com/feed/'
        const expected = 'https://feeds.example.org/new'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed/': {
              body,
              url: 'http://feeds.example.org/blog',
              redirects: [{ url: 'http://www.example.com/feed/', status: 302 }],
            },
            'https://feeds.example.org/blog': {
              body,
              url: 'https://feeds.example.org/new',
              redirects: [{ url: 'https://feeds.example.org/blog', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the HTTPS form of the final URL as it is when its rewritten form ends on HTTP', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const hostRewrite: Rewrite = {
          match: (url) => url.hostname === 'www.example.com',
          rewrite: (url) => {
            url.hostname = 'example.com'
            return url
          },
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': {
              body,
              url: 'http://www.example.com/feed',
              redirects: [{ url: 'http://example.com/feed', status: 302 }],
            },
            'https://example.com/feed': {
              body,
              url: 'http://www.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
            'https://www.example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          rewrites: [hostRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the HTTPS form of the URL the HTTPS form of an HTTP winner ends on', async () => {
        const value = 'https://feeds.example.org/blog'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://feeds.example.org/blog': { body },
            'http://www.example.com/feed/': { body },
            'https://www.example.com/feed/': {
              body,
              url: 'http://feeds.example.org/blog',
              redirects: [{ url: 'https://www.example.com/feed/', status: 302 }],
            },
          }),
          parser: createMockParser('http://www.example.com/feed/'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep an HTTP winner when the URL its HTTPS form ends on has no HTTPS form that serves the feed', async () => {
        const value = 'http://www.example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed/': { body },
            'https://www.example.com/feed/': {
              body,
              url: 'http://feeds.example.org/blog',
              redirects: [{ url: 'https://www.example.com/feed/', status: 302 }],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return the HTTPS URL an HTTP winner ends on when its cleaner form moved to HTTP', async () => {
        const value = 'http://example.org/feed'
        const expected = 'https://www.example.com/feed/'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.org/feed': {
              body: '<feed></feed>',
              url: 'https://www.example.com/feed/',
              redirects: [{ url: 'http://example.org/feed', status: 302 }],
            },
            'https://www.example.com/feed/': { body: '<feed></feed>' },
            'https://www.example.com/feed': {
              body: '<feed></feed>',
              url: 'https://cdn.example.com/feed?token=1',
              redirects: [
                { url: 'https://www.example.com/feed', status: 301 },
                { url: 'http://www.example.com/feed', status: 302 },
              ],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the HTTP URL existsFn knows that the cleaner form of an HTTPS URL moved to', async () => {
        const value = 'http://example.org/feed'
        const expected = 'http://www.example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.org/feed': {
              body: '<feed></feed>',
              url: 'https://www.example.com/feed/',
              redirects: [{ url: 'http://example.org/feed', status: 302 }],
            },
            'https://www.example.com/feed/': { body: '<feed></feed>' },
            'https://www.example.com/feed': {
              body: '<feed></feed>',
              url: 'https://cdn.example.com/feed?token=1',
              redirects: [
                { url: 'https://www.example.com/feed', status: 301 },
                { url: 'http://www.example.com/feed', status: 302 },
              ],
            },
          }),
          existsFn: (url) => (url === 'http://www.example.com/feed' ? { id: 1 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the HTTPS form of the URL an HTTPS input URL redirects to temporarily over HTTP', async () => {
        const value = 'https://example.com/feed/'
        const expected = 'https://feeds.example.org/blog'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://feeds.example.org/blog': { body },
            'https://example.com/feed/': {
              body,
              url: 'http://feeds.example.org/blog',
              redirects: [{ url: 'https://example.com/feed/', status: 302 }],
            },
            'http://example.com/feed/': {
              body,
              url: 'http://feeds.example.org/blog',
              redirects: [{ url: 'http://example.com/feed/', status: 302 }],
            },
          }),
          parser: createMockParser('http://example.com/feed/'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the HTTPS form of the URL a cleaner HTTP candidate redirects to temporarily', async () => {
        const value = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'http://www.example.com/feed': { body },
            'http://example.com/feed': {
              body,
              url: 'http://www.example.com/feed',
              redirects: [{ url: 'http://example.com/feed', status: 302 }],
            },
            'https://example.com/feed': {
              body,
              url: 'http://www.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
          }),
          parser: createMockParser('http://www.example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return the HTTPS URL an HTTP redirect target redirects to permanently over HTTPS', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': {
              body,
              url: 'https://www.example.com/feed/',
              redirects: [
                { url: 'https://example.com/feed', status: 301 },
                { url: 'http://www.example.com/feed', status: 302 },
                { url: 'https://www.example.com/feed', status: 301 },
              ],
            },
            'https://www.example.com/feed': {
              body,
              url: 'https://www.example.com/feed/',
              redirects: [{ url: 'https://www.example.com/feed', status: 301 }],
            },
            'http://example.com/feed': {
              body,
              url: 'https://www.example.com/feed/',
              redirects: [
                { url: 'http://example.com/feed', status: 302 },
                { url: 'https://example.com/feed', status: 301 },
                { url: 'http://www.example.com/feed', status: 302 },
                { url: 'https://www.example.com/feed', status: 301 },
              ],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return a cleaner HTTPS candidate after one that ends on HTTP', async () => {
        const value = 'http://www.example.com/feed/'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed/': { body },
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': {
              body,
              url: 'http://example.org/feed',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
            'https://www.example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the HTTPS URL an HTTP winner ends on when candidate testing restarted from it', async () => {
        const value = 'http://example.net/feed/'
        const expected = 'https://example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.net/feed/': { body },
            'http://example.net/feed': {
              body,
              url: 'https://example.com/feed/',
              redirects: [{ url: 'http://example.net/feed', status: 301 }],
            },
            'https://example.com/feed': {
              body,
              url: 'https://example.com/feed/',
              redirects: [
                { url: 'https://example.com/feed', status: 301 },
                { url: 'http://example.org/feed', status: 302 },
              ],
            },
            'http://example.org/feed': {
              body,
              url: 'https://example.com/feed/',
              redirects: [{ url: 'http://example.org/feed', status: 302 }],
            },
            'https://example.com/feed/': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the rewritten HTTPS form of an HTTP winner whose own HTTPS form fails', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://new.example.com/feed'
        const body = '<feed></feed>'
        const hostRewrite: Rewrite = {
          match: (url) => url.hostname === 'old.example.com',
          rewrite: (url) => {
            url.hostname = 'new.example.com'
            return url
          },
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': {
              body,
              url: 'http://old.example.com/feed',
              redirects: [{ url: 'http://example.com/feed', status: 301 }],
            },
            'https://new.example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          rewrites: [hostRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep an HTTP winner whose response URL is not an HTTP URL', async () => {
        const value = 'http://www.example.com/feed/'
        const expected = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed/': { body },
            'http://example.com/feed': { body, url: 'about:blank' },
          }),
          existsFn: () => undefined,
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep HTTP when HTTPS redirects back to it temporarily', async () => {
        const value = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'http://example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return the HTTPS URL an HTTP redirect target redirects to temporarily', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://www.example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body: '<feed></feed>',
              url: 'https://www.example.com/feed',
              redirects: [
                { url: 'https://example.com/feed', status: 301 },
                { url: 'http://example.com/feed', status: 302 },
              ],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the HTTP target when its HTTPS form redirects temporarily to HTTP', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'http://example.com/rss'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'http://example.com/rss',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://example.com/rss': {
              body,
              url: 'http://example.com/rss',
              redirects: [{ url: 'https://example.com/rss', status: 302 }],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return known URL when HTTPS redirects permanently to it', async () => {
        const value = 'http://example.com/feed'
        const expected = 'http://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'http://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://www.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          existsFn: (url) => (url === 'http://www.example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep HTTPS winner when cleaner HTTPS candidate redirects back to HTTP', async () => {
        const value = 'http://www.example.com/feed'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed': { body },
            'http://example.com/feed': { status: 404 },
            'https://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'http://www.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep HTTPS winner when cleaner HTTPS candidate redirects back to HTTP served from HTTPS', async () => {
        const value = 'http://www.example.com/feed'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed': {
              body,
              url: 'https://cdn.example.com/feed',
              redirects: [{ url: 'http://www.example.com/feed', status: 302 }],
            },
            'http://example.com/feed': { status: 404 },
            'https://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://cdn.example.com/feed',
              redirects: [
                { url: 'https://example.com/feed', status: 301 },
                { url: 'http://www.example.com/feed', status: 302 },
              ],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep HTTPS winner when cleaner HTTPS candidate redirects permanently to another HTTP URL', async () => {
        const value = 'http://www.example.com/feed'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed': { body },
            'https://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://cdn.example.com/feed',
              redirects: [
                { url: 'https://example.com/feed', status: 301 },
                { url: 'http://feeds.example.org/feed', status: 302 },
              ],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return stored HTTP URL when cleaner HTTPS candidate redirects permanently to it', async () => {
        const value = 'http://www.example.com/feed'
        const expected = 'http://feeds.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed': { body },
            'http://example.com/feed': { status: 404 },
            'https://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'http://feeds.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          existsFn: (url) => {
            if (url !== 'http://feeds.example.com/feed') {
              return
            }

            return { id: 1 }
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should retry cleaner candidates over HTTPS when the HTTP URL has unsorted query params', async () => {
        const value = 'http://example.com/feed?b=1&a=2'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed?b=1&a=2': { body },
            'https://example.com/feed?b=1&a=2': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not retry cleaner candidates over HTTPS when a redirect target won', async () => {
        const value = 'http://www.example.com/feed'
        const expected = 'https://feeds.example.org/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed': { body },
            'http://example.com/feed': {
              body,
              url: 'http://feeds.example.org/feed',
              redirects: [{ url: 'http://example.com/feed', status: 301 }],
            },
            'https://feeds.example.org/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not retry cleaner candidates over HTTPS when a second redirect target won', async () => {
        const value = 'http://www.example.com/feed/'
        const expected = 'https://feeds.example.org/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed/': { body },
            'http://example.com/feed': {
              body,
              url: 'http://www.example.com/rss/',
              redirects: [{ url: 'http://example.com/feed', status: 301 }],
            },
            'http://example.com/rss': {
              body,
              url: 'http://feeds.example.org/feed',
              redirects: [{ url: 'http://example.com/rss', status: 301 }],
            },
            'https://feeds.example.org/feed': { body },
            'https://www.example.com/rss/': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep HTTP when HTTPS returns different content', async () => {
        const value = 'http://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body: '<feed>http version</feed>' },
            'https://example.com/feed': { body: '<feed>https version</feed>' },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should use HTTPS when HTTP redirects to it', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body, url: 'https://example.com/feed' },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should try HTTP when self URL HTTPS fails', async () => {
        const value = 'https://example.com/feed'
        const expected = 'http://example.com/rss.xml'
        const body = '<feed><link rel="self" href="feed://example.com/rss.xml"/></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'http://example.com/rss.xml': { body },
          }),
          parser: createMockParser('feed://example.com/rss.xml'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should try HTTPS when self URL HTTP fails', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://example.com/rss.xml'
        const body = '<feed><link rel="self" href="http://example.com/rss.xml"/></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/rss.xml': { body },
          }),
          parser: createMockParser('http://example.com/rss.xml'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should fall back to initialResponseUrl when both protocols fail', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed><link rel="self" href="feed://other.example.com/rss.xml"/></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('feed://other.example.com/rss.xml'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should use redirect destination from HTTP fallback', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com/rss.xml'
        const body = '<feed><link rel="self" href="feed://cdn.example.com/rss.xml"/></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'http://cdn.example.com/rss.xml': { body, url: 'https://example.com/rss.xml' },
            'https://example.com/rss.xml': { body },
          }),
          parser: createMockParser('feed://cdn.example.com/rss.xml'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep HTTP when HTTPS upgrade throws', async () => {
        const value = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: (url: string) => {
            if (url.startsWith('https://')) {
              throw new Error('SSL handshake failed')
            }
            return { status: 200, url, body, headers: new Headers() }
          },
        })

        expect(await findCanonical(value, options)).toBe(value)
      })
    })

    describe('redirect handling', () => {
      it('should follow redirects and use final destination', async () => {
        const value = 'http://old-blog.example.com/rss'
        const expected = 'https://blog.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://old-blog.example.com/rss': { body, url: 'https://blog.example.com/feed' },
            'https://blog.example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should fetch a URL with a fragment once when the response URL repeats it', async () => {
        const value = 'https://example.com/feed#latest'
        const expected = ['https://example.com/feed#latest']
        const fetchCalls: Array<string> = []
        const mockFetch = createMockFetch({
          'https://example.com/feed#latest': { body: '<feed></feed>', redirects: [] },
          'https://example.com/feed': { body: '<feed></feed>' },
        })
        const options = toOptions({
          fetchFn: (url) => {
            fetchCalls.push(url)
            return mockFetch(url)
          },
          parser: createMockParser(undefined),
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      it('should look a redirect target up without the fragment it inherited', async () => {
        const value = 'https://example.com/feed#latest'
        const expected = 'https://cdn.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed#latest': {
              body,
              url: 'https://cdn.example.com/feed#latest',
              redirects: [{ url: 'https://example.com/feed#latest', status: 302 }],
            },
            'https://example.com/feed': { body },
            'https://cdn.example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          existsFn: (url) => (url === expected ? { id: 1 } : undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should try the HTTPS form of a redirect target without the fragment it inherited', async () => {
        const value = 'http://example.com/feed#latest'
        const expected = [
          'http://example.com/feed#latest',
          'https://example.com/feed',
          'https://cdn.example.com/p?id=5&b=1',
          'https://cdn.example.com/p',
          'https://cdn.example.com/p?b=1&id=5',
        ]
        const body = '<feed></feed>'
        const fetchCalls: Array<string> = []
        const mockFetch = createMockFetch({
          'http://example.com/feed#latest': {
            body,
            url: 'http://cdn.example.com/p?id=5&b=1#latest',
            redirects: [{ url: 'http://example.com/feed#latest', status: 302 }],
          },
          'https://cdn.example.com/p?id=5&b=1': { body },
        })
        const options = toOptions({
          fetchFn: (url) => {
            fetchCalls.push(url)
            return mockFetch(url)
          },
          parser: createMockParser(undefined),
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      it('should return no fragment when no cleaner form serves the feed', async () => {
        const value = 'https://example.com/p?id=5&b=1#latest'
        const expected = 'https://example.com/p?id=5&b=1'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/p?id=5&b=1#latest': { body, redirects: [] },
            'https://example.com/p?id=5&b=1': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep character reference text in the final destination', async () => {
        const value = 'https://example.com/rss'
        const expected = 'https://example.com/a&amp;b/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/rss': { body, url: 'https://example.com/a&amp;b/feed' },
            'https://example.com/a&amp;b/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep HTTP when the rewritten HTTPS redirect target redirects temporarily to HTTP', async () => {
        const value = 'http://example.com/feed'
        const body = '<feed></feed>'
        const hostRewrite: Rewrite = {
          match: (url) => url.hostname === 'old.example.com',
          rewrite: (url) => {
            url.hostname = 'example.com'
            return url
          },
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://old.example.com/feed/',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://example.com/feed/': {
              body,
              url: 'http://old.example.com/feed/',
              redirects: [{ url: 'https://example.com/feed/', status: 302 }],
            },
          }),
          parser: createMockParser(undefined),
          rewrites: [hostRewrite],
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should use the redirect target of a candidate', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'https://canonical.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body, url: 'https://canonical.example.com/feed' },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should test the candidates of a second redirect target', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'https://example.net/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body, url: 'https://www.example.org/feed' },
            'https://example.org/feed': { body, url: 'https://www.example.net/feed' },
            'https://example.net/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should stop moving to redirect targets once the call has seen more redirects than maxHops', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'https://www.example.com/feed/4/'
        const fetchCalls: Array<string> = []
        const options = toOptions({
          fetchFn: (url) => {
            fetchCalls.push(url)

            if (url === 'https://www.example.com/feed') {
              return { status: 200, url, body: '<feed></feed>', headers: new Headers() }
            }

            return {
              status: 200,
              url: `https://www.example.com/feed/${fetchCalls.length}/`,
              body: '<feed></feed>',
              headers: new Headers(),
              redirects: [{ url, status: 301 }],
            }
          },
          parser: createMockParser(undefined),
          maxHops: 2,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should allow 20 redirects by default', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 22
        const fetchCalls: Array<string> = []
        const options = toOptions({
          fetchFn: (url) => {
            fetchCalls.push(url)

            if (url === 'https://www.example.com/feed') {
              return { status: 200, url, body: '<feed></feed>', headers: new Headers() }
            }

            return {
              status: 200,
              url: `https://www.example.com/feed/${fetchCalls.length}/`,
              body: '<feed></feed>',
              headers: new Headers(),
              redirects: [{ url, status: 301 }],
            }
          },
          parser: createMockParser(undefined),
        })

        await findCanonical(value, options)

        expect(fetchCalls.length).toBe(expected)
      })

      it('should use the default when maxHops is Infinity', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 22
        const fetchCalls: Array<string> = []
        const options = toOptions({
          fetchFn: (url) => {
            fetchCalls.push(url)

            if (url === 'https://www.example.com/feed') {
              return { status: 200, url, body: '<feed></feed>', headers: new Headers() }
            }

            return {
              status: 200,
              url: `https://www.example.com/feed/${fetchCalls.length}/`,
              body: '<feed></feed>',
              headers: new Headers(),
              redirects: [{ url, status: 301 }],
            }
          },
          parser: createMockParser(undefined),
          maxHops: Number.POSITIVE_INFINITY,
        })

        await findCanonical(value, options)

        expect(fetchCalls.length).toBe(expected)
      })

      it('should use the default when maxHops is NaN', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 22
        const fetchCalls: Array<string> = []
        const options = toOptions({
          fetchFn: (url) => {
            fetchCalls.push(url)

            if (url === 'https://www.example.com/feed') {
              return { status: 200, url, body: '<feed></feed>', headers: new Headers() }
            }

            return {
              status: 200,
              url: `https://www.example.com/feed/${fetchCalls.length}/`,
              body: '<feed></feed>',
              headers: new Headers(),
              redirects: [{ url, status: 301 }],
            }
          },
          parser: createMockParser(undefined),
          maxHops: Number.NaN,
        })

        await findCanonical(value, options)

        expect(fetchCalls.length).toBe(expected)
      })

      it('should stop when cleanUrlFn names a new redirect target on every call', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://www.example.com/feed/?version=18'
        let cleanCallCount = 0
        const options = toOptions({
          fetchFn: (url) => {
            if (url === 'https://example.com/feed') {
              return {
                status: 200,
                url: value,
                body: '<feed></feed>',
                headers: new Headers(),
                redirects: [{ url, status: 301 }],
              }
            }

            if (url.startsWith(value)) {
              return { status: 200, url, body: '<feed></feed>', headers: new Headers() }
            }

            return { status: 404, url, body: '', headers: new Headers() }
          },
          cleanUrlFn: (url) => {
            cleanCallCount++

            if (cleanCallCount > 1000) {
              throw new Error('The search did not stop')
            }

            const cleanedUrl = new URL(url)
            cleanedUrl.searchParams.set('version', String(cleanCallCount))

            return cleanedUrl.href
          },
          parser: createMockParser(undefined),
          maxHops: 1,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use a redirect target uncleaned when its cleaned form fails', async () => {
        const value = 'http://example.com/feed/?utm=1'
        const expected = 'https://www.example.com/feed?utm=1'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed/?utm=1': { body },
            'http://example.com/feed': {
              body,
              url: 'https://www.example.com/feed?utm=1',
              redirects: [{ url: 'http://example.com/feed', status: 301 }],
            },
            'https://www.example.com/feed?utm=1': { body },
            'https://example.com/feed': {
              body,
              url: 'http://www.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'http://www.example.com/feed': { body },
          }),
          cleanUrlFn: (url) => url.replace('?utm=1', ''),
          parser: createMockParser(undefined),
          maxHops: 2,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not move to a redirect target when maxHops is zero', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'https://www.example.org/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body, url: 'https://www.example.org/feed' },
            'https://example.org/feed': { body },
          }),
          parser: createMockParser(undefined),
          maxHops: 0,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should stop when two redirect targets point at each other', async () => {
        const value = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body, url: 'https://www.example.org/feed' },
            'https://example.org/feed': { body, url: 'https://www.example.com/feed' },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should test the candidates of a redirect target the HTTPS upgrade reaches', async () => {
        const value = 'http://www.example.com/feed/'
        const expected = 'https://example.org/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed/': { body },
            'https://www.example.com/feed/': { body },
            'https://www.example.com/feed': { body, url: 'https://www.example.org/feed/' },
            'https://example.org/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not return a cleaned input URL that fails when a self URL names it as a candidate', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=1'
        const expected = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=1': { body },
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { status: 404 },
          }),
          parser: createMockParser('https://www.example.com/feed/'),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the uncleaned URL when its cleaned form turns out to serve another feed', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=1&id=2'
        const expected = 'http://example.com/feed?doing_wp_cron=1&id=2'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=1&id=2': {
              body,
              url: 'http://example.com/feed?doing_wp_cron=1&id=2',
              redirects: [{ url: 'https://example.com/feed?doing_wp_cron=1&id=2', status: 301 }],
            },
            'https://example.com/feed?id=2': {
              body,
              url: 'http://www.example.com/feed?id=2',
              redirects: [{ url: 'https://example.com/feed?id=2', status: 307 }],
            },
            'https://www.example.com/feed?id=2': {
              body,
              url: 'http://www.example.com/feed?id=2',
              redirects: [{ url: 'https://www.example.com/feed?id=2', status: 301 }],
            },
            'http://www.example.com/feed?id=2': { body },
            'http://example.com/feed?id=2': { body: '<feed><title>Other</title></feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not trust a cleaned input URL the call saw redirect permanently', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=1'
        const expected = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=1': { body },
            'https://example.com/feed': { body, url: 'https://www.example.com/feed/' },
          }),
          parser: createMockParser('http://example.com/feed'),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should strip params even when added by redirect', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://example.com/feed?doing_wp_cron=123',
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should strip doing_wp_cron but keep functional params', async () => {
        const value = 'https://example.com/?feed=rss2'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/?feed=rss2': {
              body,
              url: 'https://example.com/?doing_wp_cron=1746970623&feed=rss2',
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should strip doing_wp_cron from self URL', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('https://example.com/feed?doing_wp_cron=123'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should strip multiple tracking params from redirect', async () => {
        const value = 'https://example.com/comments/feed/'
        const expected = 'https://example.com/comments/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/comments/feed/': {
              body,
              url: 'https://example.com/comments/feed/?doing_wp_cron=123&utm_source=rss',
            },
            'https://example.com/comments/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use redirect destination domain', async () => {
        const value = 'https://old.example.com/feed'
        const expected = 'https://new.example.org/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://old.example.com/feed': { body, url: 'https://new.example.org/feed' },
            'https://new.example.org/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should reject self URL redirect when content differs', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed>original</feed>' },
            'https://self.example.com/feed': {
              body: '<feed>different</feed>',
              url: 'https://redirect.example.com/feed',
            },
          }),
          parser: createMockParser('https://self.example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should preserve credentials added by redirect', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://user:token@example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body, url: 'https://user:token@example.com/feed' },
            'https://user:token@example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should preserve non-standard port from redirect', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com:8443/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body, url: 'https://example.com:8443/feed' },
            'https://example.com:8443/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should skip candidate that redirects back to candidateSourceUrl', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body, url: 'https://www.example.com/feed' },
            'https://www.example.com/feed': { body },
          }),
          parser: createMockParser('https://www.example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should adopt destination reached through permanent redirects', async () => {
        const value = 'http://old.example.com/rss'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://old.example.com/rss': {
              body,
              url: 'https://example.com/feed',
              redirects: [
                { url: 'http://old.example.com/rss', status: 301 },
                { url: 'https://old.example.com/rss', status: 308 },
              ],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep requested URL when it redirects temporarily', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://cdn.example.net/feed?token=abc',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should adopt permanent redirect target up to first temporary redirect', async () => {
        const value = 'https://old.example.com/rss'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://old.example.com/rss': {
              body,
              url: 'https://cdn.example.net/feed?token=abc',
              redirects: [
                { url: 'https://old.example.com/rss', status: 301 },
                { url: 'https://example.com/feed', status: 302 },
              ],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep requested URL when a temporary redirect precedes a permanent one', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://feeds.example.net/feed',
              redirects: [
                { url: 'https://example.com/feed', status: 302 },
                { url: 'https://cdn.example.net/feed', status: 301 },
              ],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep requested URL when it redirects with 303', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://cdn.example.net/feed?token=abc',
              redirects: [{ url: 'https://example.com/feed', status: 303 }],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep candidate URL when it redirects temporarily', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://cdn.example.net/feed?token=abc',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep self URL when it redirects temporarily', async () => {
        const value = 'https://www.example.com/feed?ref=home'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed?ref=home': { body },
            'https://example.com/feed': {
              body,
              url: 'https://cdn.example.net/feed?token=abc',
              redirects: [{ url: 'https://example.com/feed', status: 307 }],
            },
          }),
          parser: createMockParser('https://example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })
    })

    describe('same result from every entry URL', () => {
      const body = '<feed></feed>'

      describe('non-www redirecting to www', () => {
        const entryUrls: Array<string> = [
          'https://example.com/feed',
          'https://www.example.com/feed',
        ]

        it.each(entryUrls)('should resolve %s to the www URL', async (value) => {
          const expected = 'https://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': {
                body,
                url: 'https://www.example.com/feed',
                redirects: [{ url: 'https://example.com/feed', status: 301 }],
              },
              'https://www.example.com/feed': { body },
            }),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })

      describe('www redirecting to non-www', () => {
        const entryUrls: Array<string> = [
          'https://example.com/feed',
          'https://www.example.com/feed',
        ]

        it.each(entryUrls)('should resolve %s to the non-www URL', async (value) => {
          const expected = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/feed': {
                body,
                url: 'https://example.com/feed',
                redirects: [{ url: 'https://www.example.com/feed', status: 301 }],
              },
              'https://example.com/feed': { body },
            }),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })

      describe('http redirecting to https with a trailing slash', () => {
        const entryUrls: Array<string> = [
          'http://example.com/feed',
          'http://example.com/feed/',
          'https://example.com/feed',
          'https://example.com/feed/',
        ]

        it.each(entryUrls)('should resolve %s to the https URL with no slash', async (value) => {
          const expected = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'http://example.com/feed': {
                body,
                url: 'https://example.com/feed/',
                redirects: [{ url: 'http://example.com/feed', status: 301 }],
              },
              'http://example.com/feed/': { body },
              'https://example.com/feed': { body },
              'https://example.com/feed/': { body },
            }),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })

      describe('http redirecting to https', () => {
        const entryUrls: Array<string> = ['http://example.com/feed', 'https://example.com/feed']

        it.each(entryUrls)('should resolve %s to the https URL', async (value) => {
          const expected = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'http://example.com/feed': {
                body,
                url: 'https://example.com/feed',
                redirects: [{ url: 'http://example.com/feed', status: 301 }],
              },
              'https://example.com/feed': { body },
            }),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })

      describe('http redirecting temporarily to https www with a trailing slash', () => {
        const entryUrls: Array<string> = [
          'http://example.com/feed',
          'http://www.example.com/feed',
          'http://www.example.com/feed/',
          'https://www.example.com/feed',
          'https://www.example.com/feed/',
        ]

        it.each(entryUrls)(
          'should resolve %s to the https www URL with no slash',
          async (value) => {
            const expected = 'https://www.example.com/feed'
            const url = 'https://www.example.com/feed/'
            const options = toOptions({
              fetchFn: createMockFetch({
                'http://example.com/feed': {
                  body,
                  url,
                  redirects: [{ url: 'http://example.com/feed', status: 302 }],
                },
                'http://www.example.com/feed': {
                  body,
                  url,
                  redirects: [{ url: 'http://www.example.com/feed', status: 302 }],
                },
                'http://www.example.com/feed/': {
                  body,
                  url,
                  redirects: [{ url: 'http://www.example.com/feed/', status: 302 }],
                },
                'https://www.example.com/feed': { body },
                'https://www.example.com/feed/': { body },
              }),
              parser: createMockParser(undefined),
            })

            expect(await findCanonical(value, options)).toBe(expected)
          },
        )
      })

      describe('non-www redirecting temporarily to www and /feed permanently to ?feed=rss2', () => {
        const entryUrls: Array<string> = [
          'https://example.com/feed',
          'https://example.com/?feed=rss2',
          'https://www.example.com/feed',
          'https://www.example.com/?feed=rss2',
        ]

        it.each(entryUrls)('should resolve %s to the non-www /feed URL', async (value) => {
          const expected = 'https://example.com/feed'
          const url = 'https://www.example.com/?feed=rss2'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': {
                body,
                url,
                redirects: [
                  { url: 'https://example.com/feed', status: 302 },
                  { url: 'https://www.example.com/feed', status: 301 },
                ],
              },
              'https://example.com/?feed=rss2': {
                body,
                url,
                redirects: [{ url: 'https://example.com/?feed=rss2', status: 302 }],
              },
              'https://www.example.com/feed': {
                body,
                url,
                redirects: [{ url: 'https://www.example.com/feed', status: 301 }],
              },
              'https://www.example.com/?feed=rss2': { body },
            }),
            probes: [wordpressProbe],
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })

      describe('http serving the feed and https redirecting to www', () => {
        const entryUrls: Array<string> = [
          'http://example.com/feed',
          'https://example.com/feed',
          'http://www.example.com/feed',
          'https://www.example.com/feed',
        ]

        it.each(entryUrls)('should resolve %s to the https www URL', async (value) => {
          const expected = 'https://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'http://example.com/feed': { body },
              'https://example.com/feed': {
                body,
                url: 'https://www.example.com/feed',
                redirects: [{ url: 'https://example.com/feed', status: 301 }],
              },
              'http://www.example.com/feed': {
                body,
                url: 'https://www.example.com/feed',
                redirects: [{ url: 'http://www.example.com/feed', status: 301 }],
              },
              'https://www.example.com/feed': { body },
            }),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })

      describe('https redirecting permanently to http www', () => {
        const entryUrls: Array<string> = [
          'http://example.com/feed',
          'https://example.com/feed',
          'http://www.example.com/feed',
          'https://www.example.com/feed',
        ]

        it.each(entryUrls)('should resolve %s to the https www URL', async (value) => {
          const expected = 'https://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'http://example.com/feed': { body },
              'https://example.com/feed': {
                body,
                url: 'http://www.example.com/feed',
                redirects: [{ url: 'https://example.com/feed', status: 301 }],
              },
              'http://www.example.com/feed': { body },
              'https://www.example.com/feed': { body },
            }),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })

      describe('https redirecting permanently to http www, then temporarily to https', () => {
        const entryUrls: Array<string> = [
          'http://example.com/feed',
          'https://example.com/feed',
          'http://www.example.com/feed',
          'https://www.example.com/feed',
        ]

        it.each(entryUrls)('should resolve %s to the https www URL', async (value) => {
          const expected = 'https://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'http://example.com/feed': { body },
              'https://example.com/feed': {
                body,
                url: 'https://www.example.com/feed',
                redirects: [
                  { url: 'https://example.com/feed', status: 301 },
                  { url: 'http://www.example.com/feed', status: 302 },
                ],
              },
              'http://www.example.com/feed': {
                body,
                url: 'https://www.example.com/feed',
                redirects: [{ url: 'http://www.example.com/feed', status: 302 }],
              },
              'https://www.example.com/feed': { body },
            }),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })

      describe('self URL candidate redirecting to the URL with the trailing slash', () => {
        const entryUrls: Array<string> = ['https://example.com/feed', 'https://example.com/feed/']

        it.each(entryUrls)('should resolve %s to the URL with no slash', async (value) => {
          const expected = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body },
              'https://example.com/feed/': { body },
              'https://www.example.com/rss/': { body },
              'https://example.com/rss': {
                body,
                url: 'https://example.com/feed/',
                redirects: [{ url: 'https://example.com/rss', status: 301 }],
              },
            }),
            parser: createMockParser('https://www.example.com/rss/'),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })

      describe('trailing slash added by a redirect', () => {
        const entryUrls: Array<string> = ['https://example.com/feed', 'https://example.com/feed/']

        it.each(entryUrls)(
          'should resolve %s to the URL with the trailing slash',
          async (value) => {
            const expected = 'https://example.com/feed/'
            const options = toOptions({
              fetchFn: createMockFetch({
                'https://example.com/feed': {
                  body,
                  url: 'https://example.com/feed/',
                  redirects: [{ url: 'https://example.com/feed', status: 301 }],
                },
                'https://example.com/feed/': { body },
              }),
              parser: createMockParser(undefined),
            })

            expect(await findCanonical(value, options)).toBe(expected)
          },
        )
      })

      describe('self URL with a query and a shorter URL redirecting to www', () => {
        const entryUrls: Array<string> = [
          'https://example.com/rss',
          'https://www.example.com/rss',
          'https://www.example.com/rss?section=/',
        ]

        it.each(entryUrls)('should resolve %s to the www URL without the query', async (value) => {
          const expected = 'https://www.example.com/rss'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/rss': {
                body,
                url: 'https://www.example.com/rss',
                redirects: [{ url: 'https://example.com/rss', status: 301 }],
              },
              'https://example.com/rss?section=/': {
                body,
                url: 'https://www.example.com/rss?section=/',
                redirects: [{ url: 'https://example.com/rss?section=/', status: 301 }],
              },
              'https://www.example.com/rss': { body },
              'https://www.example.com/rss?section=/': { body },
            }),
            parser: createMockParser('https://www.example.com/rss?section=/'),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })

      describe('shorter URL redirecting to another host', () => {
        const entryUrls: Array<string> = [
          'https://example.com/feed',
          'https://www.example.com/feed',
          'https://feeds.example.org/feed',
        ]

        it.each(entryUrls)('should resolve %s to the redirect target', async (value) => {
          const expected = 'https://feeds.example.org/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/feed': { body },
              'https://example.com/feed': {
                body,
                url: 'https://feeds.example.org/feed',
                redirects: [{ url: 'https://example.com/feed', status: 301 }],
              },
              'https://feeds.example.org/feed': { body },
            }),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })

      describe('https serving a shorter URL that http does not', () => {
        const entryUrls: Array<string> = [
          'http://www.example.com/feed',
          'https://www.example.com/feed',
          'https://example.com/feed',
        ]
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed': { body },
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        it.each(entryUrls)('should resolve %s to the shorter https URL', async (value) => {
          const expected = 'https://example.com/feed'

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should resolve its own result to the same URL', async () => {
          const value = 'http://www.example.com/feed'
          const expected = ['https://example.com/feed', 'https://example.com/feed']
          const result = await findCanonical(value, options)
          const rerunResult = await findCanonical(result as string, options)

          expect([result, rerunResult]).toEqual(expected)
        })
      })

      describe('every URL serving the feed without a redirect', () => {
        const entryUrls: Array<string> = [
          'https://example.com/feed',
          'https://example.com/feed/',
          'https://www.example.com/feed',
          'https://www.example.com/feed/',
        ]

        it.each(entryUrls)('should resolve %s to the shortest URL', async (value) => {
          const expected = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body },
              'https://example.com/feed/': { body },
              'https://www.example.com/feed': { body },
              'https://www.example.com/feed/': { body },
            }),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })

      describe('case variants of the path and query', () => {
        const entryUrls: Array<string> = [
          'https://example.com/Feed?sort=Newest',
          'https://example.com/feed?sort=newest',
        ]

        it.each(entryUrls)('should resolve %s to the lowercase URL', async (value) => {
          const expected = 'https://example.com/feed?sort=newest'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/Feed?sort=Newest': { body },
              'https://example.com/feed?sort=newest': { body },
            }),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })
    })

    describe('candidate selection', () => {
      it('should clean polluted URL and upgrade to HTTPS', async () => {
        const value = 'http://www.example.com/feed/?utm_source=twitter&utm_medium=social'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed/?utm_source=twitter&utm_medium=social': { body },
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep the case of a URL whose lowercase form serves other content', async () => {
        const value = 'https://example.com/feed?tag=Go'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?tag=Go': { body: '<feed>Go</feed>' },
            'https://example.com/feed?tag=go': { body: '<feed>go</feed>' },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep functional query params when candidate returns different content', async () => {
        const value = 'https://example.com/feed?format=rss'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss': { body: '<feed>rss format</feed>' },
            'https://example.com/feed': { body: '<feed>default format</feed>' },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should drop the trailing dot of a fully qualified host', async () => {
        const value = 'https://example.com./feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com./feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep character reference text in a candidate query', async () => {
        const value = 'https://example.com/rss'
        const expected = 'https://example.com/feed?a=&amp;b'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/rss': { body, url: 'https://example.com/feed?a=&amp;b' },
            'https://example.com/feed?a=&b': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should try a candidate from a tier that strips the scheme', async () => {
        const value = 'http://www.example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          tiers: [{ stripScheme: true, stripWww: true }],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep the source when it matches an earlier tier than a candidate that serves the feed', async () => {
        const value = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          tiers: [{ stripWww: false }, { stripWww: true }],
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should strip the fragment for a tier with the deprecated stripHash', async () => {
        const value = 'https://example.com/feed#latest'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed#latest': { body },
            'https://example.com/feed': { body },
          }),
          tiers: [{ stripHash: true }],
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep the fragment when the deprecated stripHash turns off a default tier', async () => {
        const value = 'https://example.com/feed#latest'
        const expected = 'https://example.com/feed#latest'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed#latest': { body },
            'https://example.com/feed': { body },
          }),
          tiers: [{ ...defaultTiers[0], stripHash: false }],
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep the fragment when stripFragment turns off the default options', async () => {
        const value = 'https://example.com/feed#latest'
        const expected = 'https://example.com/feed#latest'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed#latest': { body },
            'https://example.com/feed': { body },
          }),
          tiers: [{ ...defaultNormalizeOptions, stripScheme: false, stripFragment: false }],
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should strip the scheme for a tier with the deprecated stripProtocol', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          tiers: [{ stripProtocol: true }],
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should follow stripScheme when a tier sets the deprecated stripProtocol too', async () => {
        const value = 'http://www.example.com/feed'
        const expected = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed': { body },
            'http://example.com/feed': { body },
          }),
          tiers: [{ stripScheme: false, stripProtocol: true, stripWww: true }],
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should fall back to original when all candidates fail', async () => {
        const value = 'https://special.example.com:8443/api/v2/feed.json?auth=token123'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://special.example.com:8443/api/v2/feed.json?auth=token123': { body },
            'https://special.example.com/api/v2/feed.json': { status: 404 },
            'https://special.example.com:8443/api/v2/feed.json': { status: 401 },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should reject candidate when content differs', async () => {
        const value = 'https://www.example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body: '<feed><title>Blog Feed</title></feed>' },
            'https://example.com/feed': { body: '<feed><title>Company News</title></feed>' },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should strip default port from URL', async () => {
        const value = 'https://example.com:443/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com:443/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should fall back to candidateSourceUrl when all candidates fail', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { status: 404 },
            'https://www.example.com/feed': { status: 404 },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return first matching candidate when multiple match', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body },
            'https://www.example.com/feed': { body },
          }),
          tiers: [
            { stripWww: true, stripTrailingSlash: true },
            { stripWww: false, stripTrailingSlash: true },
          ],
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should strip tracking params from input URL when candidate works', async () => {
        const value = 'https://example.com/feed?utm_source=twitter&utm_medium=social'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?utm_source=twitter&utm_medium=social': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use initialResponseUrl when candidate matches it', async () => {
        const value = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: (url: string) => {
            if (url === 'https://www.example.com/feed') {
              return { status: 200, url, body, headers: new Headers() }
            }
            throw new Error(`Unexpected fetch: ${url}`)
          },
          parser: createMockParser('https://other.example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should use initialResponseUrl when normalized candidate matches it', async () => {
        const value = 'http://www.example.com/feed/'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: (url: string) => {
            if (url === 'http://www.example.com/feed/') {
              return { status: 200, url: 'https://example.com/feed', body, headers: new Headers() }
            }
            if (url === 'https://www.example.com/feed/') {
              return { status: 200, url, body, headers: new Headers() }
            }
            throw new Error(`Unexpected fetch: ${url}`)
          },
          parser: createMockParser('https://www.example.com/feed/'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should handle when all tiers produce identical URL', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const fetchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: (url: string) => {
            fetchCalls.push(url)
            return { status: 200, url, body, headers: new Headers() }
          },
          tiers: [{ stripWww: true }, { stripWww: false }],
        })

        expect(await findCanonical(value, options)).toBe(value)
        expect(fetchCalls).toEqual(['https://example.com/feed'])
      })

      it('should fall back to candidateSourceUrl when all candidates return different content', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const differentBody = '<feed><different/></feed>'
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: (url: string) => {
            if (url === 'https://www.example.com/feed/') {
              return { status: 200, url, body, headers: new Headers() }
            }
            return { status: 200, url, body: differentBody, headers: new Headers() }
          },
          tiers: [
            { stripWww: true, stripTrailingSlash: true },
            { stripWww: false, stripTrailingSlash: true },
          ],
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should prefer query-stripped URL when content matches', async () => {
        const value = 'https://example.com/feed?format=rss&v=1'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?format=rss&v=1': { body },
            'https://example.com/feed': { body },
          }),
          tiers: [
            { stripQuery: true, stripWww: true, stripTrailingSlash: true },
            { stripQuery: false, stripWww: true, stripTrailingSlash: true },
          ],
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should preserve query when stripping breaks feed', async () => {
        const value = 'https://example.com/feed?type=rss'
        const body = '<feed></feed>'
        const differentBody = '<html>Not a feed</html>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?type=rss': { body },
            'https://example.com/feed': { body: differentBody },
          }),
          tiers: [
            { stripQuery: true, stripWww: true, stripTrailingSlash: true },
            { stripQuery: false, stripWww: true, stripTrailingSlash: true },
          ],
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should preserve query when stripped URL returns error', async () => {
        const value = 'https://example.com/api?feed=posts'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: (url: string) => {
            if (url === 'https://example.com/api?feed=posts') {
              return { status: 200, url, body, headers: new Headers() }
            }
            return { status: 404, url, body: '', headers: new Headers() }
          },
          tiers: [
            { stripQuery: true, stripWww: true, stripTrailingSlash: true },
            { stripQuery: false, stripWww: true, stripTrailingSlash: true },
          ],
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep query param order when the sorted URL was not verified', async () => {
        const value = 'https://example.com/feed?b=1&a=2'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?b=1&a=2': { body: '<feed></feed>' },
            'https://example.com/feed': { status: 404 },
            'https://example.com/feed?a=2&b=1': { status: 404 },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep an empty query when the URL without it was not verified', async () => {
        const value = 'https://example.com/feed?'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?': { body: '<feed></feed>' },
            'https://example.com/feed': { status: 404 },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return sorted query params when the sorted URL serves the same feed', async () => {
        const value = 'https://example.com/feed?b=1&a=2'
        const expected = 'https://example.com/feed?a=2&b=1'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?b=1&a=2': { body },
            'https://example.com/feed': { status: 404 },
            'https://example.com/feed?a=2&b=1': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should skip a candidate that redirects to the unsorted response URL', async () => {
        const value = 'https://example.com/feed?b=1&a=2'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?b=1&a=2': { body },
            'https://example.com/feed': { body, url: 'https://example.com/feed?b=1&a=2' },
            'https://example.com/feed?a=2&b=1': { status: 404 },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      describe('empty feed with a query', () => {
        const emptyBody = `
          <rss version="2.0">
            <channel>
              <title>Merge requests</title>
            </channel>
          </rss>
        `
        const fullBody = `
          <rss version="2.0">
            <channel>
              <title>Merge requests</title>
              <item>
                <guid>https://example.com/merge_requests/1</guid>
              </item>
            </channel>
          </rss>
        `

        it('should keep a filter parameter when both feeds are empty', async () => {
          const value = 'https://example.com/merge_requests.atom?state=closed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/merge_requests.atom?state=closed': { body: emptyBody },
              'https://example.com/merge_requests.atom': { body: emptyBody },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should strip a parameter the server ignores when the feed has items', async () => {
          const value = 'https://example.com/merge_requests.atom?state=opened'
          const expected = 'https://example.com/merge_requests.atom'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/merge_requests.atom?state=opened': { body: fullBody },
              'https://example.com/merge_requests.atom': { body: fullBody },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should keep a tracking parameter on an empty feed without cleanUrlFn', async () => {
          const value = 'https://example.com/feed?utm_source=newsletter'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed?utm_source=newsletter': { body: emptyBody },
              'https://example.com/feed': { body: emptyBody },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should strip a parameter cleanUrlFn removes on an empty feed', async () => {
          const value = 'https://www.example.com/feed?doing_wp_cron=123'
          const expected = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/feed?doing_wp_cron=123': { body: emptyBody },
              'https://www.example.com/feed': { body: emptyBody },
              'https://example.com/feed': { body: emptyBody },
            }),
            parser: defaultParser,
            cleanUrlFn: stripWpCron,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should keep a filter parameter when an empty feed declares a self URL without it', async () => {
          const value = 'https://example.com/search_rss?SearchableText=physics'
          const body = `
            <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
              <channel>
                <title>Search results</title>
                <atom:link rel="self" href="https://example.com/search_rss"/>
              </channel>
            </rss>
          `
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/search_rss?SearchableText=physics': { body },
              'https://example.com/search_rss': { body },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should upgrade an empty feed whose input redirect dropped the parameter', async () => {
          const value = 'http://example.com/?feed=comments-rss2'
          const expected = 'https://example.com/comments/feed/'
          const options = toOptions({
            fetchFn: createMockFetch({
              'http://example.com/?feed=comments-rss2': {
                body: emptyBody,
                url: 'http://example.com/comments/feed/',
                redirects: [{ url: 'http://example.com/?feed=comments-rss2', status: 301 }],
              },
              'http://example.com/comments/feed': { status: 404 },
              'https://example.com/comments/feed/': { body: emptyBody },
              'https://example.com/comments/feed': { status: 404 },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should keep the case of a filter value when both feeds are empty', async () => {
          const value = 'https://example.com/feed?tag=News'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed?tag=News': { body: emptyBody },
              'https://example.com/feed?tag=news': { body: emptyBody },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        const pathCaseUrls = [
          'https://example.com/ECW/News.aspx?Kind=6',
          'https://example.com/ecw/News.aspx?Kind=6',
          'https://example.com/ecw/news.aspx?Kind=6',
        ]

        it.each(pathCaseUrls)(
          'should lowercase only the path of an empty feed (%s)',
          async (value) => {
            const expected = 'https://example.com/ecw/news.aspx?Kind=6'
            const options = toOptions({
              fetchFn: createMockFetch({
                'https://example.com/ECW/News.aspx?Kind=6': { body: emptyBody },
                'https://example.com/ecw/News.aspx?Kind=6': { body: emptyBody },
                'https://example.com/ecw/news.aspx?Kind=6': { body: emptyBody },
                'https://example.com/ecw/news.aspx?kind=6': { body: emptyBody },
              }),
              parser: defaultParser,
            })

            expect(await findCanonical(value, options)).toBe(expected)
          },
        )

        it('should refuse a self URL with another filter value on an empty feed', async () => {
          const value = 'https://example.com/search_rss?state=closed'
          const body = `
            <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
              <channel>
                <title>Search results</title>
                <atom:link rel="self" href="https://example.com/search_rss?state=opened"/>
              </channel>
            </rss>
          `
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/search_rss?state=closed': { body },
              'https://example.com/search_rss?state=opened': { body },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should refuse a self URL that adds a filter to an empty feed', async () => {
          const value = 'https://example.com/merge_requests.atom'
          const body = `
            <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
              <channel>
                <title>Merge requests</title>
                <atom:link rel="self" href="https://example.com/merge_requests.atom?state=opened"/>
              </channel>
            </rss>
          `
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/merge_requests.atom': { body },
              'https://example.com/merge_requests.atom?state=opened': { body },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should adopt a self URL that encodes the query differently', async () => {
          const value = 'https://www.example.com/old.rss?tag=caf%c3%a9'
          const expected = 'https://example.com/new.rss?tag=caf%C3%A9'
          const body = `
            <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
              <channel>
                <title>Merge requests</title>
                <atom:link rel="self" href="https://example.com/new.rss?tag=caf%C3%A9"/>
              </channel>
            </rss>
          `
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/old.rss?tag=caf%c3%a9': { body },
              'https://example.com/new.rss?tag=caf%C3%A9': { body },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should keep the case of a filter value under a tier that lowercases the query', async () => {
          const value = 'https://example.com/feed?tag=News'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed?tag=News': { body: emptyBody },
              'https://example.com/feed?tag=news': { body: emptyBody },
            }),
            parser: defaultParser,
            tiers: [{ stripWww: true, lowercaseQuery: true }],
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should sort the kept parameters of an empty feed', async () => {
          const value = 'https://example.com/index.php?module=rss&act=rss'
          const expected = 'https://example.com/index.php?act=rss&module=rss'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/index.php?module=rss&act=rss': { body: emptyBody },
              'https://example.com/index.php?act=rss&module=rss': { body: emptyBody },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should adopt a self URL that orders the parameters differently', async () => {
          const value = 'https://www.example.com/old.rss?tag=a&page=2'
          const expected = 'https://example.com/new.rss?page=2&tag=a'
          const body = `
            <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
              <channel>
                <title>Merge requests</title>
                <atom:link rel="self" href="https://example.com/new.rss?page=2&amp;tag=a"/>
              </channel>
            </rss>
          `
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/old.rss?tag=a&page=2': { body },
              'https://example.com/new.rss?page=2&tag=a': { body },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should keep a filter the input redirect adds to an empty feed', async () => {
          const value = 'https://example.com/search/physics/feed'
          const expected = 'https://example.com/search.rss?q=physics'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/search/physics/feed': {
                body: emptyBody,
                url: 'https://example.com/search.rss?q=physics',
                redirects: [{ url: 'https://example.com/search/physics/feed', status: 301 }],
              },
              'https://example.com/search.rss?q=physics': { body: emptyBody },
              'https://example.com/search.rss': { body: emptyBody },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should keep the filter of an empty feed behind a temporary redirect', async () => {
          const value = 'https://example.com/search.rss?q=physics'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/search.rss?q=physics': {
                body: emptyBody,
                url: 'https://example.com/cache/abc.xml',
                redirects: [{ url: 'https://example.com/search.rss?q=physics', status: 302 }],
              },
              'https://example.com/search.rss': { body: emptyBody },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should apply a probe that drops a parameter to an empty feed', async () => {
          const value = 'https://www.example.com/?feed=comments-rss2'
          const expected = 'https://example.com/comments/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/?feed=comments-rss2': { body: emptyBody },
              'https://www.example.com/comments/feed': { body: emptyBody },
              'https://example.com/comments/feed': { body: emptyBody },
            }),
            parser: defaultParser,
            probes: [wordpressProbe],
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should leave a URL cleanUrlFn rejects on an empty feed', async () => {
          const value = 'https://example.com/feed?preview=1'
          const expected = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed?preview=1': { body: emptyBody },
              'https://example.com/feed': { body: emptyBody },
            }),
            parser: defaultParser,
            cleanUrlFn: (url) => {
              return url.includes('preview=') ? '' : url
            },
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should fetch the URL without the filter parameter once when the feed is empty', async () => {
          const value = 'https://example.com/merge_requests.atom?state=closed'
          const expected = [value, 'https://example.com/merge_requests.atom']
          const fetchedUrls: Array<string> = []
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/merge_requests.atom?state=closed': { body: emptyBody },
              'https://example.com/merge_requests.atom': { body: emptyBody },
            }),
            parser: defaultParser,
            onFetch: ({ url }) => {
              fetchedUrls.push(url)
            },
          })

          await findCanonical(value, options)

          expect(fetchedUrls).toEqual(expected)
        })

        it('should not report the URL without the filter parameter as a match of an empty feed', async () => {
          const value = 'https://example.com/merge_requests.atom?state=closed'
          const matchedUrls: Array<string> = []
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/merge_requests.atom?state=closed': { body: emptyBody },
              'https://example.com/merge_requests.atom': { body: emptyBody },
            }),
            parser: defaultParser,
            onMatch: ({ url }) => {
              matchedUrls.push(url)
            },
          })

          await findCanonical(value, options)

          expect(matchedUrls).toEqual([value])
        })

        const addedQuerySpellings: Array<string> = [
          'https://example.com/feed',
          'https://example.com/feed?v=6cc98ba2045f',
          'https://example.com/feed?v=79cba1185463', // An older value the server replaces
        ]

        it.each(addedQuerySpellings)(
          'should drop a query the server adds to an empty feed from %s',
          async (value) => {
            const expected = 'https://example.com/feed'
            const body = `
            <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
              <channel>
                <title>Shop news</title>
                <atom:link rel="self" href="https://example.com/feed?v=6cc98ba2045f"/>
              </channel>
            </rss>
          `
            const url = 'https://example.com/feed?v=6cc98ba2045f'
            const options = toOptions({
              fetchFn: createMockFetch({
                'https://example.com/feed': {
                  body,
                  url,
                  redirects: [{ url: 'https://example.com/feed', status: 307 }],
                },
                'https://example.com/feed?v=6cc98ba2045f': { body },
                'https://example.com/feed?v=79cba1185463': {
                  body,
                  url,
                  redirects: [{ url: 'https://example.com/feed?v=79cba1185463', status: 307 }],
                },
              }),
              parser: defaultParser,
            })

            expect(await findCanonical(value, options)).toBe(expected)
          },
        )

        it('should drop a query added by a redirect that also changes the scheme, www. and slash', async () => {
          const value = 'http://example.com/feed?v=6cc98ba2045f'
          const expected = 'https://www.example.com/feed/'
          const response = {
            body: emptyBody,
            url: 'https://www.example.com/feed/?v=6cc98ba2045f',
          }
          const options = toOptions({
            fetchFn: createMockFetch({
              'http://example.com/feed?v=6cc98ba2045f': { body: emptyBody },
              'http://example.com/feed': {
                ...response,
                redirects: [
                  { url: 'http://example.com/feed', status: 301 },
                  { url: 'https://www.example.com/feed/', status: 307 },
                ],
              },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should drop a query the server adds when only the build date of the empty feed differs', async () => {
          const value = 'https://example.com/feed?v=6cc98ba2045f'
          const expected = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed?v=6cc98ba2045f': {
                body: `
                  <rss version="2.0">
                    <channel>
                      <title>Shop news</title>
                      <lastBuildDate>Tue, 01 Dec 2026 10:00:00 GMT</lastBuildDate>
                    </channel>
                  </rss>
                `,
              },
              'https://example.com/feed': {
                body: `
                  <rss version="2.0">
                    <channel>
                      <title>Shop news</title>
                      <lastBuildDate>Tue, 01 Dec 2026 10:00:05 GMT</lastBuildDate>
                    </channel>
                  </rss>
                `,
                url: 'https://example.com/feed?v=6cc98ba2045f',
                redirects: [{ url: 'https://example.com/feed', status: 307 }],
              },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should keep a query when the URL without it redirects to it and serves an HTML page', async () => {
          const value = 'https://example.com/feed?q=a'
          const expected = [{ url: value, body: emptyBody }]
          const canonicals: Array<{ url: string; body: string }> = []
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed?q=a': { body: emptyBody },
              'https://example.com/feed': {
                body: '<!doctype html><html><body><p>Please wait.</p></body></html>',
                url: value,
                redirects: [{ url: 'https://example.com/feed', status: 302 }],
              },
            }),
            parser: defaultParser,
            onCanonical: ({ url, response }) => {
              canonicals.push({ url, body: response.body })
            },
          })

          await findCanonical(value, options)

          expect(canonicals).toEqual(expected)
        })

        const addedQueryOrders: Array<string> = [
          'https://example.com/index.php?format=feed&type=rss',
          'https://example.com/index.php?type=rss&format=feed',
        ]

        it.each(addedQueryOrders)(
          'should drop a query the server adds in any order from %s',
          async (value) => {
            const expected = 'https://example.com/index.php'
            const options = toOptions({
              fetchFn: createMockFetch({
                'https://example.com/index.php?format=feed&type=rss': { body: emptyBody },
                'https://example.com/index.php?type=rss&format=feed': { body: emptyBody },
                'https://example.com/index.php': {
                  body: emptyBody,
                  url: 'https://example.com/index.php?format=feed&type=rss',
                  redirects: [{ url: 'https://example.com/index.php', status: 302 }],
                },
              }),
              parser: defaultParser,
            })

            expect(await findCanonical(value, options)).toBe(expected)
          },
        )

        const movedQuerySpellings: Array<string> = [
          'https://example.com/feed',
          'https://example.com/index.php?format=feed&type=rss',
        ]

        it.each(movedQuerySpellings)(
          'should adopt the self URL an empty feed redirects to from %s',
          async (value) => {
            const expected = 'https://example.com/index.php?format=feed&type=rss'
            const body = `
            <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
              <channel>
                <title>Club news</title>
                <atom:link rel="self" href="https://example.com/index.php?format=feed&amp;type=rss"/>
              </channel>
            </rss>
          `
            const options = toOptions({
              fetchFn: createMockFetch({
                'https://example.com/feed': {
                  body,
                  url: 'https://example.com/index.php?format=feed&type=rss',
                  redirects: [{ url: 'https://example.com/feed', status: 302 }],
                },
                'https://example.com/index.php?format=feed&type=rss': { body },
                'https://example.com/index.php': { body },
              }),
              parser: defaultParser,
            })

            expect(await findCanonical(value, options)).toBe(expected)
          },
        )

        it('should keep a filter when the URL without it redirects to another filter', async () => {
          const value = 'https://example.com/merge_requests.atom?state=closed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/merge_requests.atom?state=closed': { body: emptyBody },
              'https://example.com/merge_requests.atom': {
                body: emptyBody,
                url: 'https://example.com/merge_requests.atom?state=opened',
                redirects: [{ url: 'https://example.com/merge_requests.atom', status: 302 }],
              },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should keep a filter when both URLs redirect to one shared empty feed', async () => {
          const value = 'https://example.com/search.rss?q=physics'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/search.rss?q=physics': {
                body: emptyBody,
                url: 'https://example.com/empty.rss',
                redirects: [{ url: 'https://example.com/search.rss?q=physics', status: 302 }],
              },
              'https://example.com/search.rss': {
                body: emptyBody,
                url: 'https://example.com/empty.rss',
                redirects: [{ url: 'https://example.com/search.rss', status: 302 }],
              },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should keep a filter when an empty feed names the shared URL it redirects to', async () => {
          const value = 'https://example.com/search.rss?q=physics'
          const body = `
            <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
              <channel>
                <title>Search results</title>
                <atom:link rel="self" href="https://example.com/empty.rss"/>
              </channel>
            </rss>
          `
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/search.rss?q=physics': {
                body,
                url: 'https://example.com/empty.rss',
                redirects: [{ url: 'https://example.com/search.rss?q=physics', status: 302 }],
              },
              'https://example.com/search.rss': { body },
              'https://example.com/empty.rss': { body },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should fetch each URL once when the server adds a query to an empty feed', async () => {
          const value = 'https://example.com/feed?v=6cc98ba2045f'
          const expected = [value, 'https://example.com/feed']
          const fetchedUrls: Array<string> = []
          const body = `
            <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
              <channel>
                <title>Shop news</title>
                <atom:link rel="self" href="https://example.com/feed?v=6cc98ba2045f"/>
              </channel>
            </rss>
          `
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed?v=6cc98ba2045f': { body },
              'https://example.com/feed': {
                body,
                url: 'https://example.com/feed?v=6cc98ba2045f',
                redirects: [{ url: 'https://example.com/feed', status: 307 }],
              },
            }),
            parser: defaultParser,
            onFetch: ({ url }) => {
              fetchedUrls.push(url)
            },
          })

          await findCanonical(value, options)

          expect(fetchedUrls).toEqual(expected)
        })

        it('should try a self URL with another query when cleanUrlFn rejects the URL of an empty feed', async () => {
          const value = 'https://example.com/feed?preview=1'
          const expected = 'https://example.com/news.rss?tag=physics'
          const body = `
            <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
              <channel>
                <title>Physics news</title>
                <atom:link rel="self" href="https://example.com/news.rss?tag=physics"/>
              </channel>
            </rss>
          `
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed?preview=1': { body },
              'https://example.com/feed': { status: 404 },
              'https://example.com/news.rss?tag=physics': { body },
            }),
            parser: defaultParser,
            cleanUrlFn: (url) => {
              return url.includes('preview=') ? '' : url
            },
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        const minItemsCases: Array<[number | undefined, string]> = [
          [3, 'https://example.com/feed?category=music'],
          [2, 'https://example.com/feed'],
          [undefined, 'https://example.com/feed'],
        ]

        it.each(minItemsCases)(
          'should read the query of a feed with two items with minItems %p',
          async (minItems, expected) => {
            const value = 'https://example.com/feed?category=music'
            const body = `
              <rss version="2.0">
                <channel>
                  <title>Test Feed</title>
                  <item><guid>https://example.com/one</guid></item>
                  <item><guid>https://example.com/two</guid></item>
                </channel>
              </rss>
            `
            const options = toOptions({
              fetchFn: createMockFetch({
                'https://example.com/feed?category=music': { body },
                'https://example.com/feed': { body },
              }),
              parser: defaultParser,
              minItems,
            })

            expect(await findCanonical(value, options)).toBe(expected)
          },
        )

        const emptyFeedMinItemsCases: Array<[number, string]> = [
          [0, 'https://example.com/feed'],
          [Number.NaN, 'https://example.com/feed?category=music'],
          [Number.POSITIVE_INFINITY, 'https://example.com/feed?category=music'],
        ]

        it.each(emptyFeedMinItemsCases)(
          'should read the query of an empty feed with minItems %p',
          async (minItems, expected) => {
            const value = 'https://example.com/feed?category=music'
            const options = toOptions({
              fetchFn: createMockFetch({
                'https://example.com/feed?category=music': { body: emptyBody },
                'https://example.com/feed': { body: emptyBody },
              }),
              parser: defaultParser,
              minItems,
            })

            expect(await findCanonical(value, options)).toBe(expected)
          },
        )

        it('should strip the query when the parser counts no items', async () => {
          const value = 'https://example.com/feed?category=music'
          const expected = 'https://example.com/feed'
          const { getItemCount: _, ...parser } = defaultParser
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed?category=music': { body: emptyBody },
              'https://example.com/feed': { body: emptyBody },
            }),
            parser,
            minItems: 5,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should apply a probe that names the same URL as the self URL of an empty feed', async () => {
          const value = 'https://example.com/?feed=comments-rss2'
          const expected = 'https://example.com/comments/feed'
          const body = `
            <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
              <channel>
                <title>Comments</title>
                <atom:link rel="self" href="https://example.com/comments/feed"/>
              </channel>
            </rss>
          `
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/?feed=comments-rss2': { body },
              'https://example.com/comments/feed': { body },
              'https://example.com/': { status: 404 },
            }),
            parser: defaultParser,
            probes: [wordpressProbe],
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should drop a query the server adds to an empty feed entered with a fragment', async () => {
          const value = 'https://example.com/feed?v=79cba1185463#top'
          const expected = 'https://example.com/feed'
          const response = {
            body: emptyBody,
            url: 'https://example.com/feed?v=6cc98ba2045f',
          }
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed?v=79cba1185463#top': {
                ...response,
                redirects: [{ url: value, status: 307 }],
              },
              'https://example.com/feed': {
                ...response,
                redirects: [{ url: expected, status: 307 }],
              },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should find a stored URL that redirects permanently to an added query', async () => {
          const value = 'https://example.com/feed?v=6cc98ba2045f'
          const expected = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed?v=6cc98ba2045f': { body: emptyBody },
              'https://example.com/feed': {
                body: emptyBody,
                url: value,
                redirects: [{ url: expected, status: 301 }],
              },
            }),
            parser: defaultParser,
            existsFn: (url) => (url === expected ? { id: 1 } : undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })
    })

    describe('response comparison', () => {
      it('should match when bodies are exactly identical', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com/rss.xml'
        const body = '<feed><title>Test</title></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.com/rss.xml': { body },
          }),
          parser: createMockParser('https://example.com/rss.xml'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should match when signatures are identical despite different content', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com/rss.xml'
        const body1 = '<feed><updated>2024-01-01T00:00:00Z</updated><title>Test</title></feed>'
        const body2 = '<feed><updated>2024-01-02T00:00:00Z</updated><title>Test</title></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: body1 },
            'https://example.com/rss.xml': { body: body2 },
          }),
          parser: {
            parse: (body) => body,
            getSelfUrl: () => 'https://example.com/rss.xml',
            getSignature: () => 'Test',
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should accept candidate when signatures match but content differs', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://example.com/feed'
        const body1 = '<feed><cachebuster>123</cachebuster><title>Test</title></feed>'
        const body2 = '<feed><cachebuster>456</cachebuster><title>Test</title></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body: body1 },
            'https://example.com/feed': { body: body2 },
          }),
          parser: {
            parse: (body) => body,
            getSelfUrl: () => undefined,
            getSignature: () => 'Test',
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should reject URL when both content and signature differ', async () => {
        const value = 'https://example.com/feed'
        const body1 = '<feed><title>Feed A</title></feed>'
        const body2 = '<feed><title>Feed B</title></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: body1 },
            'https://example.com/other': { body: body2 },
          }),
          parser: {
            parse: (body) => body,
            getSelfUrl: () => 'https://example.com/other',
            getSignature: (feed) => (feed?.includes('Feed A') ? 'A' : 'B'),
          },
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should match feeds when only self URL differs', async () => {
        const value = 'https://example.com/feed/'
        const expected = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: async (url: string) => ({
            status: 200,
            url,
            body: `self:${url}`,
            headers: new Headers(),
          }),
          parser: {
            parse: (body) => body,
            getSelfUrl: (body) => body.replace('self:', ''),
            getSignature: (body) => {
              // Neutralize self URL by replacing it with placeholder.
              const selfUrl = body.replace('self:', '')
              return JSON.stringify({ body: body.replaceAll(selfUrl, '__SELF_URL__') })
            },
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should match http and https copies whose links to another host differ only in scheme', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://example.com/feed'
        const createBody = (scheme: string) => {
          return `
            <rss version="2.0">
              <channel>
                <title>Test</title>
                <link>https://example.com/</link>
                <item>
                  <title>Post</title>
                  <link>https://example.com/post</link>
                  <enclosure url="${scheme}://cdn.example.net/episode.mp3" length="1" type="audio/mpeg"/>
                </item>
              </channel>
            </rss>
          `
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body: createBody('http') },
            'https://example.com/feed': { body: createBody('https') },
          }),
          parser: defaultParser,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      const siteLinks = [
        'http//example.com/',
        'example.com',
        'info@example.com',
        'ftp://example.com/',
      ]

      it.each(siteLinks)(
        'should match a body whose item links differ only in scheme and www under the site link %s',
        async (siteLink) => {
          const value = 'http://feeds.example.net/feed'
          const expected = 'https://feeds.example.net/feed'
          const createBody = (origin: string) => {
            return `
              <rss version="2.0">
                <channel>
                  <title>Test</title>
                  <link>${siteLink}</link>
                  <item>
                    <title>Post</title>
                    <link>${origin}/post</link>
                  </item>
                </channel>
              </rss>
            `
          }
          const options = toOptions({
            fetchFn: createMockFetch({
              'http://feeds.example.net/feed': { body: createBody('http://www.example.com') },
              'https://feeds.example.net/feed': { body: createBody('https://example.com') },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        },
      )

      describe('feed served from two hosts', () => {
        it('should upgrade a self URL on another host to https when the bodies differ only in link scheme', async () => {
          const value = 'http://blog.example.org/feeds/comments/default'
          const expected = 'https://feeds.example.com/1/comments/default'
          const createBody = (protocol: string) => {
            return `
              <feed xmlns="http://www.w3.org/2005/Atom">
                <id>tag:example.com,1999:blog-1.comments</id>
                <title>Example Blog</title>
                <link rel="self" href="${protocol}://feeds.example.com/1/comments/default"/>
                <link rel="alternate" href="http://blog.example.org/"/>
                <author>
                  <name>Jane</name>
                  <uri>http://feeds.example.com/profile/1</uri>
                </author>
              </feed>
            `
          }
          const options = toOptions({
            fetchFn: createMockFetch({
              'http://blog.example.org/feeds/comments/default': { body: createBody('http') },
              'http://feeds.example.com/1/comments/default': { body: createBody('http') },
              'https://feeds.example.com/1/comments/default': { body: createBody('https') },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should match a second self URL on another host after the first one fails', async () => {
          const value = 'https://blog.example.org/feed'
          const expected = 'https://feeds.example.com/feed'
          const createBody = (updated: string) => {
            return `
              <feed xmlns="http://www.w3.org/2005/Atom">
                <title>Example Blog</title>
                <updated>${updated}</updated>
                <link rel="self" href="https://feeds.example.com/feed"/>
                <link rel="alternate" href="https://blog.example.org/"/>
                <author>
                  <name>Jane</name>
                  <uri>https://feeds.example.com/profile/1</uri>
                </author>
              </feed>
            `
          }
          const otherBody = `
            <feed xmlns="http://www.w3.org/2005/Atom">
              <title>Another Blog</title>
            </feed>
          `
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://blog.example.org/feed': {
                body: createBody('2024-01-01T00:00:00Z'),
                headers: new Headers({ link: '<https://mirror.example.net/feed>; rel="self"' }),
              },
              'https://mirror.example.net/feed': { body: otherBody },
              'https://feeds.example.com/feed': { body: createBody('2024-01-02T00:00:00Z') },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should match a self URL on another host when each feed links its own host', async () => {
          const value = 'https://blog.example.org/feed'
          const expected = 'https://feeds.example.com/feed'
          const createBody = (host: string) => {
            return `
              <feed xmlns="http://www.w3.org/2005/Atom">
                <title>Example Blog</title>
                <link rel="self" href="https://feeds.example.com/feed"/>
                <link rel="alternate" href="https://www.example.net/"/>
                <entry>
                  <id>tag:example.net,2024:1</id>
                  <title>First post</title>
                  <link href="https://${host}/post/1"/>
                </entry>
              </feed>
            `
          }
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://blog.example.org/feed': { body: createBody('blog.example.org') },
              'https://feeds.example.com/feed': { body: createBody('feeds.example.com') },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should match an Atom self URL on another host when only the site link differs', async () => {
          const value = 'https://blog.example.org/feed'
          const expected = 'https://feeds.example.com/feed'
          const createBody = (host: string) => {
            return `
              <feed xmlns="http://www.w3.org/2005/Atom">
                <title>Example Blog</title>
                <link rel="self" href="https://feeds.example.com/feed"/>
                <link rel="alternate" href="https://${host}/"/>
                <entry>
                  <id>tag:example.org,2024:1</id>
                  <title>First post</title>
                  <link href="https://blog.example.org/post/1"/>
                </entry>
              </feed>
            `
          }
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://blog.example.org/feed': { body: createBody('blog.example.org') },
              'https://feeds.example.com/feed': { body: createBody('feeds.example.com') },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should match a JSON Feed self URL on another host when only the site link differs', async () => {
          const value = 'https://blog.example.org/feed'
          const expected = 'https://feeds.example.com/feed'
          const createBody = (host: string) => {
            return JSON.stringify({
              version: 'https://jsonfeed.org/version/1.1',
              title: 'Example Blog',
              home_page_url: `https://${host}/`,
              feed_url: 'https://feeds.example.com/feed',
              items: [{ id: '1', title: 'First post', url: 'https://blog.example.org/post/1' }],
            })
          }
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://blog.example.org/feed': { body: createBody('blog.example.org') },
              'https://feeds.example.com/feed': { body: createBody('feeds.example.com') },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it("should not match a self URL on another host when the feeds link each other's host", async () => {
          const value = 'https://blog.example.org/feed'
          const createBody = (host: string) => {
            return `
              <feed xmlns="http://www.w3.org/2005/Atom">
                <title>Example Blog</title>
                <link rel="self" href="https://feeds.example.com/feed"/>
                <link rel="alternate" href="https://www.example.net/"/>
                <entry>
                  <id>tag:example.net,2024:1</id>
                  <title>First post</title>
                  <link href="https://${host}/post/1"/>
                </entry>
              </feed>
            `
          }
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://blog.example.org/feed': { body: createBody('feeds.example.com') },
              'https://feeds.example.com/feed': { body: createBody('blog.example.org') },
              'http://feeds.example.com/feed': { status: 404 },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should not match a self URL on another host when one feed links both hosts', async () => {
          const value = 'https://blog.example.org/feed'
          const createBody = (firstHost: string) => {
            return `
              <feed xmlns="http://www.w3.org/2005/Atom">
                <title>Example Blog</title>
                <link rel="self" href="https://feeds.example.com/feed"/>
                <link rel="alternate" href="https://www.example.net/"/>
                <entry>
                  <id>tag:example.net,2024:1</id>
                  <title>First post</title>
                  <link href="https://${firstHost}/post/1"/>
                </entry>
                <entry>
                  <id>tag:example.net,2024:2</id>
                  <title>Second post</title>
                  <link href="https://blog.example.org/post/2"/>
                </entry>
              </feed>
            `
          }
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://blog.example.org/feed': { body: createBody('blog.example.org') },
              'https://feeds.example.com/feed': { body: createBody('feeds.example.com') },
              'http://feeds.example.com/feed': { status: 404 },
            }),
            parser: defaultParser,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should pass the URL of the other feed to a custom parser', async () => {
          const value = 'https://blog.example.org/feed'
          const expected = 'https://feeds.example.com/feed'
          const parser: ParserAdapter<string> = {
            parse: (body) => body,
            getSelfUrl: () => 'https://feeds.example.com/feed',
            getSignature: (_parsed, responseUrl, comparedUrls = []) => {
              return [responseUrl, ...comparedUrls].sort(compareStrings).join(' ')
            },
          }
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://blog.example.org/feed': { body: '<feed>a</feed>' },
              'https://feeds.example.com/feed': { body: '<feed>b</feed>' },
            }),
            parser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should pass each URL of the other feed to a custom parser when two share a host', async () => {
          const value = 'https://blog.example.org/feed'
          const expected = 'https://feeds.example.com/feed'
          const parser: ParserAdapter<string> = {
            parse: (body) => body,
            getSelfUrl: () => 'https://feeds.example.com/feed',
            getSignature: (parsed, responseUrl, comparedUrls = []) => {
              return [parsed.split(' ')[0], responseUrl, ...comparedUrls]
                .sort(compareStrings)
                .join(' ')
            },
          }
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://blog.example.org/feed': {
                body: 'blog one',
                headers: new Headers({ link: '<https://feeds.example.com/old>; rel="self"' }),
              },
              'https://feeds.example.com/old': { body: 'shop one' },
              'https://feeds.example.com/feed': { body: 'blog two' },
            }),
            parser,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })
      })
    })
  })

  describe('rewrites', () => {
    it('should keep a fetched URL when its rewritten form does not serve the feed', async () => {
      const value = 'https://example.com/feed'
      const expected = 'https://feeds2.feedburner.com/example'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': {
            body: '<feed></feed>',
            url: 'https://feeds2.feedburner.com/example',
            redirects: [{ url: 'https://example.com/feed', status: 301 }],
          },
          'https://feeds.feedburner.com/example': { status: 404 },
        }),
        parser: createMockParser(undefined),
        rewrites: [feedburnerRewrite],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should return a rewritten fetched URL with its response once it serves the same feed', async () => {
      const value = 'https://example.com/feed'
      const expected = {
        url: 'https://feeds.feedburner.com/example',
        responseUrl: 'https://feeds.feedburner.com/example',
      }
      const body = '<feed></feed>'
      let canonicalData: { url: string; responseUrl?: string } | undefined
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': {
            body,
            url: 'https://feeds2.feedburner.com/example',
            redirects: [{ url: 'https://example.com/feed', status: 301 }],
          },
          'https://feeds.feedburner.com/example': { body },
        }),
        parser: createMockParser(undefined),
        rewrites: [feedburnerRewrite],
        onCanonical: ({ url, response }) => {
          canonicalData = { url, responseUrl: response?.url }
        },
      })

      await findCanonical(value, options)

      expect(canonicalData).toEqual(expected)
    })

    it('should use the permanent redirect target of a rewritten fetched URL', async () => {
      const value = 'https://example.com/feed'
      const expected = 'https://example.org/feed'
      const body = '<feed></feed>'
      const hostRewrite: Rewrite = {
        match: (url) => url.hostname === 'old.example.com',
        rewrite: (url) => {
          url.hostname = 'new.example.com'
          return url
        },
      }
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': {
            body,
            url: 'https://old.example.com/feed',
            redirects: [{ url: 'https://example.com/feed', status: 301 }],
          },
          'https://new.example.com/feed': {
            body,
            url: 'https://example.org/feed',
            redirects: [{ url: 'https://new.example.com/feed', status: 301 }],
          },
        }),
        parser: createMockParser(undefined),
        rewrites: [hostRewrite],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should keep a rewritten URL that redirects permanently back to a URL the rewrite matches', async () => {
      const value = 'https://example.com/feed'
      const expected = 'https://new.example.com/feed'
      const body = '<feed></feed>'
      const hostRewrite: Rewrite = {
        match: (url) => url.hostname === 'old.example.com',
        rewrite: (url) => {
          url.hostname = 'new.example.com'
          return url
        },
      }
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': {
            body,
            url: 'https://old.example.com/feed',
            redirects: [{ url: 'https://example.com/feed', status: 301 }],
          },
          'https://new.example.com/feed': {
            body,
            url: 'https://old.example.com/feed',
            redirects: [{ url: 'https://new.example.com/feed', status: 301 }],
          },
        }),
        parser: createMockParser(undefined),
        rewrites: [hostRewrite],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should clean the permanent redirect target of a rewritten fetched URL', async () => {
      const value = 'https://example.com/feed'
      const expected = 'https://moved.example.com/feed'
      const body = '<feed></feed>'
      const hostRewrite: Rewrite = {
        match: (url) => url.hostname === 'old.example.com',
        rewrite: (url) => {
          url.hostname = 'new.example.com'
          return url
        },
      }
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': {
            body,
            url: 'https://old.example.com/feed',
            redirects: [{ url: 'https://example.com/feed', status: 301 }],
          },
          'https://new.example.com/feed': {
            body,
            url: 'https://www.example.com/feed',
            redirects: [{ url: 'https://new.example.com/feed', status: 301 }],
          },
          'https://moved.example.com/feed': { body },
        }),
        parser: createMockParser(undefined),
        rewrites: [hostRewrite],
        tiers: [],
        cleanUrlFn: (url) => {
          return url.replace('https://www.example.com/', 'https://moved.example.com/')
        },
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should resolve an http www Blogspot URL without www, on https when it serves the same feed', async () => {
      const value = 'http://www.example.blogspot.com/feeds/posts/default'
      const expected = 'https://example.blogspot.com/feeds/posts/default'
      const options = toOptions({
        fetchFn: createMockFetch({
          'http://example.blogspot.com/feeds/posts/default': { body: '<feed></feed>' },
          'https://example.blogspot.com/feeds/posts/default': { body: '<feed></feed>' },
        }),
        parser: createMockParser(undefined),
        rewrites: [bloggerRewrite],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should normalize FeedBurner aliases to canonical domain', async () => {
      const value = 'https://feedproxy.google.com/ExampleNews?format=xml'
      const expected = 'https://feeds.feedburner.com/ExampleNews'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://feedproxy.google.com/ExampleNews?format=xml': { body },
          'https://feeds.feedburner.com/ExampleNews': { body },
        }),
        parser: createMockParser(undefined),
        rewrites: [feedburnerRewrite],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should normalize different FeedBurner aliases to same canonical domain', async () => {
      const expected = 'https://feeds.feedburner.com/blog'
      const body = '<feed></feed>'

      const optionsA = toOptions({
        fetchFn: createMockFetch({
          'https://feeds2.feedburner.com/blog': { body },
          'https://feeds.feedburner.com/blog': { body },
        }),
        parser: createMockParser(undefined),
        rewrites: [feedburnerRewrite],
      })
      const optionsB = toOptions({
        fetchFn: createMockFetch({
          'https://feedproxy.google.com/blog?format=rss': { body },
          'https://feeds.feedburner.com/blog': { body },
        }),
        parser: createMockParser(undefined),
        rewrites: [feedburnerRewrite],
      })
      const optionsC = toOptions({
        fetchFn: createMockFetch({
          'https://feeds.feedburner.com/blog?format=xml': { body },
          'https://feeds.feedburner.com/blog': { body },
        }),
        parser: createMockParser(undefined),
        rewrites: [feedburnerRewrite],
      })

      expect(await findCanonical('https://feeds2.feedburner.com/blog', optionsA)).toBe(expected)
      expect(await findCanonical('https://feedproxy.google.com/blog?format=rss', optionsB)).toBe(
        expected,
      )
      expect(await findCanonical('https://feeds.feedburner.com/blog?format=xml', optionsC)).toBe(
        expected,
      )
    })

    it('should return undefined when platform canonical is dead', async () => {
      const value = 'https://feedproxy.google.com/MyBlog'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://feeds.feedburner.com/MyBlog': { status: 404 },
        }),
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBeUndefined()
    })

    it('should apply rewrite when response redirects to FeedBurner', async () => {
      const value = 'https://example.com/feed'
      const expected = 'https://feeds.feedburner.com/ExampleBlog'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': { body, url: 'https://feedproxy.google.com/ExampleBlog' },
          'https://feeds.feedburner.com/ExampleBlog': { body },
        }),
        parser: createMockParser(undefined),
        rewrites: [feedburnerRewrite],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should apply rewrite to FeedBurner self URL', async () => {
      const value = 'https://example.com/feed'
      const expected = 'https://feeds.feedburner.com/ExampleBlog'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': { body },
          'https://feeds.feedburner.com/ExampleBlog': { body },
        }),
        parser: createMockParser('https://feedproxy.google.com/ExampleBlog'),
        rewrites: [feedburnerRewrite],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should apply rewrite to self URL redirect destination', async () => {
      const value = 'https://example.com/feed'
      const expected = 'https://feeds.feedburner.com/ExampleBlog'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': { body },
          'https://old.example.com/rss': { body, url: 'https://feedproxy.google.com/ExampleBlog' },
          'https://feeds.feedburner.com/ExampleBlog': { body },
        }),
        parser: createMockParser('https://old.example.com/rss'),
        rewrites: [feedburnerRewrite],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should continue gracefully when rewrite throws', async () => {
      const value = 'https://example.com/feed'
      const body = '<feed></feed>'
      const throwingRewrite: Rewrite = {
        match: () => {
          throw new Error('Rewrite error')
        },
        rewrite: (url) => url,
      }
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': { body },
        }),
        rewrites: [throwingRewrite],
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(value)
    })

    it('should apply only first matching rewrite', async () => {
      const value = 'https://multi.example.com/feed'
      const expected = 'https://first.example.com/feed'
      const body = '<feed></feed>'
      const firstRewrite: Rewrite = {
        match: (url) => url.hostname === 'multi.example.com',
        rewrite: (url) => {
          url.hostname = 'first.example.com'
          return url
        },
      }
      const secondRewrite: Rewrite = {
        match: (url) => url.hostname === 'multi.example.com',
        rewrite: (url) => {
          url.hostname = 'second.example.com'
          return url
        },
      }
      const options = toOptions({
        parser: createMockParser(undefined),
        fetchFn: createMockFetch({
          'https://first.example.com/feed': { body },
        }),
        rewrites: [firstRewrite, secondRewrite],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should apply rewrite to generated candidates', async () => {
      const value = 'https://feeds2.feedburner.com/Example?format=xml'
      const expected = 'https://feeds.feedburner.com/Example'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://feeds2.feedburner.com/Example?format=xml': { body },
          'https://feeds.feedburner.com/Example': { body },
        }),
        parser: createMockParser(undefined),
        rewrites: [feedburnerRewrite],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should return undefined when response URL is invalid after rewrite', async () => {
      const value = 'https://example.com/feed'
      const badRewrite: Rewrite = {
        match: () => true,
        rewrite: () => {
          return new URL('file:///invalid')
        },
      }
      const options = toOptions({
        parser: createMockParser(undefined),
        fetchFn: createMockFetch({
          'https://example.com/feed': { body: '<feed/>' },
        }),
        rewrites: [badRewrite],
      })

      expect(await findCanonical(value, options)).toBeUndefined()
    })
  })

  describe('options', () => {
    describe('existsFn', () => {
      it('should return matching URL when existsFn finds match', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not match a known URL decoded from character reference text', async () => {
        const value = 'https://example.com/rss'
        const expected = 'https://example.com/a&amp;b/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/rss': { body, url: 'https://example.com/a&amp;b/feed' },
          }),
          existsFn: (url) => (url === 'https://example.com/a&b/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should check candidates in tier order after the response URL', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = [
          'https://www.example.com/feed/',
          'http://www.example.com/feed/',
          'https://example.com/feed',
          'http://example.com/feed',
          'https://www.example.com/feed',
          'http://www.example.com/feed',
          'https://example.com/feed/',
          'http://example.com/feed/',
        ]
        const body = '<feed></feed>'
        const checkedUrls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
          }),
          existsFn: (url) => {
            checkedUrls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(checkedUrls).toEqual(expected)
      })

      it('should continue testing when existsFn returns false', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body },
          }),
          existsFn: () => undefined,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return non-first candidate when existsFn matches it', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const checkedUrls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://www.example.com/feed': { body },
          }),
          existsFn: (url) => {
            checkedUrls.push(url)

            if (url !== 'https://www.example.com/feed') {
              return
            }

            return { id: 99 }
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
        expect(checkedUrls).toContain('https://example.com/feed')
        expect(checkedUrls).toContain('https://www.example.com/feed')
      })

      it('should treat null from existsFn as not found', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
          }),
          existsFn: () => null,
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should treat falsy-but-defined existsFn results as "exists"', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? 0 : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return undefined when existsFn throws', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
          }),
          existsFn: () => {
            throw new Error('DB connection failed')
          },
          parser: createMockParser(undefined),
        })
        expect(await findCanonical(value, options)).toBeUndefined()
      })

      it('should skip existing URL without query when it serves a different feed', async () => {
        const value = 'https://example.com/feed.php?cat=1'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed.php?cat=1': { body: '<feed>category</feed>' },
            'https://example.com/feed.php': { body: '<feed>all</feed>' },
          }),
          existsFn: (url) => (url === 'https://example.com/feed.php' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return existing URL without query when it serves the same feed', async () => {
        const value = 'https://example.com/feed.php?utm_source=rss'
        const expected = 'https://example.com/feed.php'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed.php?utm_source=rss': { body },
            'https://example.com/feed.php': { body },
          }),
          existsFn: (url) => (url === 'https://example.com/feed.php' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return existing URL without query when the feed came through a temporary redirect', async () => {
        const value = 'https://example.com/podcast?show=1'
        const expected = 'https://example.com/podcast'
        const createBody = (date: string) => `
          <?xml version="1.0"?>
          <rss version="2.0">
            <channel>
              <title>Podcast</title>
              <link>https://example.com</link>
              <lastBuildDate>${date}</lastBuildDate>
              <item>
                <title>Episode</title>
                <guid>episode-1</guid>
                <enclosure url="https://media.example.net/episode-1.mp3" type="audio/mpeg"/>
              </item>
            </channel>
          </rss>
        `
        const fetchFn = createMockFetch({
          'https://example.com/podcast?show=1': {
            body: createBody('Mon, 01 Jan 2024 00:00:00 GMT'),
            url: 'https://media.example.net/feed.xml',
            redirects: [{ url: 'https://example.com/podcast?show=1', status: 302 }],
          },
          'https://example.com/podcast': {
            body: createBody('Tue, 02 Jan 2024 00:00:00 GMT'),
            url: 'https://media.example.net/feed.xml',
            redirects: [{ url: 'https://example.com/podcast', status: 302 }],
          },
        })
        const existsFn = (url: string) => {
          if (url !== 'https://example.com/podcast') {
            return
          }

          return { id: 42 }
        }

        expect(await findCanonical(value, { fetchFn, existsFn })).toBe(expected)
      })

      it('should return existing http URL for https input', async () => {
        const value = 'https://example.com/feed'
        const expected = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'http://example.com/feed': { body },
          }),
          existsFn: (url) => (url === 'http://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return existing URL spelled with a plus sign for %20 input', async () => {
        const value = 'https://example.com/search?q=a%20b'
        const expected = 'https://example.com/search?q=a+b'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/search?q=a%20b': { body },
            'https://example.com/search?q=a+b': { body },
          }),
          existsFn: (url) => (url === 'https://example.com/search?q=a+b' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return existing URL spelled with %3A for colon input', async () => {
        const value = 'https://example.com/search?q=by:user'
        const expected = 'https://example.com/search?q=by%3Auser'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/search?q=by:user': { body },
            'https://example.com/search?q=by%3Auser': { body },
          }),
          existsFn: (url) => {
            if (url !== 'https://example.com/search?q=by%3Auser') {
              return
            }

            return { id: 42 }
          },
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should skip existing URL spelled with a plus sign when it serves a different feed', async () => {
        const value = 'https://example.com/search?q=a%20b'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/search?q=a%20b': { body: '<feed>search</feed>' },
            'https://example.com/search?q=a+b': { body: '<feed>other</feed>' },
          }),
          existsFn: (url) => (url === 'https://example.com/search?q=a+b' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should fetch https candidate when only its http form is known and serves a different feed', async () => {
        const value = 'https://example.com/feed?cat=1'
        const expected = 'https://example.com/feed'
        const body = '<feed>category</feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?cat=1': { body },
            'https://example.com/feed': { body },
            'http://example.com/feed': { body: '<feed>all</feed>' },
          }),
          existsFn: (url) => (url === 'http://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should prefer existing https URL over its http form', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          existsFn: () => ({ id: 42 }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should not return existing https URL for http input when https fails', async () => {
        const value = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': { status: 503 },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return existing https URL for http input when https serves the feed', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return existing https URL over its permanent redirect target', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://www.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known final URL of a temporary redirect', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://feeds.example.org/blog'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body: '<feed></feed>',
              url: 'https://feeds.example.org/blog',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
          }),
          existsFn: (url) => (url === 'https://feeds.example.org/blog' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known https form of the http final URL of a temporary redirect', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://feeds.example.org/blog'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'http://feeds.example.org/blog',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
            'https://feeds.example.org/blog': { body },
          }),
          existsFn: (url) => (url === 'https://feeds.example.org/blog' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known final URL of a temporary redirect with its query cleaned', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://feeds.example.org/blog'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body: '<feed></feed>',
              url: 'https://feeds.example.org/blog?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
            'https://feeds.example.org/blog': { body: '<feed></feed>' },
          }),
          existsFn: (url) => (url === 'https://feeds.example.org/blog' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not return a known cleaned final URL that serves another feed', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body: '<feed></feed>',
              url: 'https://feeds.example.org/blog?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
            'https://feeds.example.org/blog': { body: '<feed>other</feed>' },
          }),
          existsFn: (url) => (url === 'https://feeds.example.org/blog' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return the known requested URL over the known final URL of a temporary redirect', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body: '<feed></feed>',
              url: 'https://feeds.example.org/blog',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
          }),
          existsFn: () => ({ id: 42 }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should not fetch a known final URL of a temporary redirect again', async () => {
        const value = 'https://example.com/feed'
        const expected = ['https://example.com/feed']
        const fetchCalls: Array<string> = []
        const mockFetch = createMockFetch({
          'https://example.com/feed': {
            body: '<feed></feed>',
            url: 'https://feeds.example.org/blog',
            redirects: [{ url: 'https://example.com/feed', status: 302 }],
          },
        })
        const options = toOptions({
          fetchFn: (url) => {
            fetchCalls.push(url)
            return mockFetch(url)
          },
          existsFn: (url) => (url === 'https://feeds.example.org/blog' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      it('should return a known final URL when the cleaned requested URL serves the feed too', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const expected = 'https://example.org/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': {
              body,
              url: 'https://example.org/feed',
              redirects: [{ url: 'https://example.com/feed?doing_wp_cron=123', status: 302 }],
            },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => (url === 'https://example.org/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the known requested URL over its known final URL when its cleaned form serves the feed too', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const knownUrls = ['https://example.com/feed?doing_wp_cron=123', 'https://example.org/feed']
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': {
              body,
              url: 'https://example.org/feed',
              redirects: [{ url: 'https://example.com/feed?doing_wp_cron=123', status: 302 }],
            },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => (knownUrls.includes(url) ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return the cleaned URL when existsFn knows no URL', async () => {
        const value = 'https://example.com/?feed=rss2&doing_wp_cron=123'
        const expected = 'https://example.com/?feed=rss2'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/?feed=rss2&doing_wp_cron=123': { body },
            'https://example.com/?feed=rss2': { body },
          }),
          existsFn: () => undefined,
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the known requested URL when its cleaned form redirects to a known URL', async () => {
        const value = 'https://www.example.com/feed?doing_wp_cron=123'
        const finalUrl = 'https://www.example.com/?feed=rss2'
        const knownUrls = [value, finalUrl]
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed?doing_wp_cron=123': {
              body,
              url: finalUrl,
              redirects: [{ url: 'https://www.example.com/feed?doing_wp_cron=123', status: 302 }],
            },
            'https://www.example.com/feed': {
              body,
              url: finalUrl,
              redirects: [{ url: 'https://www.example.com/feed', status: 302 }],
            },
          }),
          existsFn: (url) => (knownUrls.includes(url) ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return a known redirect target that cleans back to the requested URL', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com/feed?doing_wp_cron=123'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body: '<feed></feed>',
              url: 'https://feeds.example.net/blog',
              redirects: [
                { url: 'https://example.com/feed', status: 301 },
                { url: 'https://example.com/feed?doing_wp_cron=123', status: 302 },
              ],
            },
          }),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known redirect target when two later URLs share a response object', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://alias.example.org/feed?doing_wp_cron=123'
        const body = '<feed></feed>'
        const sharedResponse: FetchFnResponse = {
          status: 200,
          url: 'https://feeds.example.net/blog',
          body,
          headers: new Headers(),
          redirects: [{ url: 'https://example.org/feed?doing_wp_cron=123', status: 302 }],
        }
        const mockFetch = createMockFetch({
          'https://example.com/feed': {
            body,
            url: 'https://example.net/posts',
            redirects: [
              { url: 'https://example.com/feed', status: 301 },
              { url: 'https://alias.example.org/feed?doing_wp_cron=123', status: 302 },
            ],
          },
        })
        const options = toOptions({
          fetchFn: (url) => (url === value ? mockFetch(url) : sharedResponse),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
          rewrites: [aliasRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known redirect target when its cleaned form serves the feed too', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.org/feed?doing_wp_cron=123'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://example.org/feed?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://example.org/feed': { body },
          }),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known final URL when the redirect target of a cleaned URL is cleaned again', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const expected = 'https://feeds.example.net/blog'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': {
              body,
              url: 'https://feeds.example.net/blog',
              redirects: [{ url: 'https://example.com/feed?doing_wp_cron=123', status: 302 }],
            },
            'https://example.com/feed': {
              body,
              url: 'https://example.org/feed?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://example.org/feed': { body },
          }),
          existsFn: (url) => (url === 'https://feeds.example.net/blog' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known final URL when a rewrite changes the URL before the redirect', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://feeds.example.net/blog'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://feeds.example.net/blog',
              redirects: [
                { url: 'https://example.com/feed', status: 301 },
                { url: 'https://alias.example.org/feed', status: 302 },
              ],
            },
            'https://example.org/feed': { body },
          }),
          existsFn: (url) => (url === 'https://feeds.example.net/blog' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          rewrites: [aliasRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known entered URL that a rewrite changes before the first fetch', async () => {
        const value = 'https://example.blogspot.com/atom.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.blogspot.com/atom.xml': { body },
            'https://example.blogspot.com/feeds/posts/default': { body },
          }),
          existsFn: (url) => (url === value ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          rewrites: [bloggerRewrite],
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return a known www form of the entered URL that redirects to its https form', async () => {
        const value = 'https://example.com/feed'
        const expected = 'http://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.org/feed': { body },
            'http://www.example.com/feed': {
              body,
              url: 'https://www.example.com/feed',
              redirects: [{ url: 'http://www.example.com/feed', status: 301 }],
            },
            'https://www.example.com/feed': { body },
          }),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          parser: createMockParser('https://example.org/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the rewritten URL when the known entered one serves another feed', async () => {
        const value = 'https://example.blogspot.com/atom.xml'
        const expected = 'https://example.blogspot.com/feeds/posts/default'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.blogspot.com/atom.xml': { body: '<feed>other</feed>' },
            'https://example.blogspot.com/feeds/posts/default': { body: '<feed></feed>' },
          }),
          existsFn: (url) => (url === value ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          rewrites: [bloggerRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the rewritten URL when the known entered one redirects to it permanently', async () => {
        const value = 'https://example.blogspot.com/atom.xml'
        const expected = 'https://example.blogspot.com/feeds/posts/default'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.blogspot.com/atom.xml': {
              body,
              url: expected,
              redirects: [{ url: value, status: 301 }],
            },
            'https://example.blogspot.com/feeds/posts/default': { body },
          }),
          existsFn: (url) => (url === value ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          rewrites: [bloggerRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the known rewritten URL when the entered one is known too', async () => {
        const value = 'https://example.blogspot.com/atom.xml'
        const expected = 'https://example.blogspot.com/feeds/posts/default'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.blogspot.com/atom.xml': { body },
            'https://example.blogspot.com/feeds/posts/default': { body },
          }),
          existsFn: () => ({ id: 42 }),
          parser: createMockParser(undefined),
          rewrites: [bloggerRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known entered URL without its tracking parameter when a rewrite changes it', async () => {
        const value = 'https://example.blogspot.com/atom.xml?utm_source=newsletter'
        const expected = 'https://example.blogspot.com/atom.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.blogspot.com/atom.xml': { body },
            'https://example.blogspot.com/feeds/posts/default': { body },
            'https://example.blogspot.com/feeds/posts/default?utm_source=newsletter': { body },
          }),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          cleanUrlFn: (url) => url.replace('?utm_source=newsletter', ''),
          parser: createMockParser(undefined),
          rewrites: [bloggerRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known http form of a rewritten entered URL when it redirects permanently to it', async () => {
        const value = 'https://example.blogspot.com/atom.xml'
        const expected = 'http://example.blogspot.com/atom.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.blogspot.com/atom.xml': {
              body,
              url: value,
              redirects: [{ url: expected, status: 301 }],
            },
            'https://example.blogspot.com/atom.xml': { body },
            'https://example.blogspot.com/feeds/posts/default': { body },
          }),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          rewrites: [bloggerRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known http form of an entered URL when it redirects permanently to it', async () => {
        const value = 'https://example.com/feed'
        const expected = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': {
              body,
              url: value,
              redirects: [{ url: expected, status: 301 }],
            },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known form of the rewritten URL when the entered one is known too', async () => {
        const value = 'https://example.blogspot.com/atom.xml'
        const expected = 'https://example.blogspot.com/feeds/posts/default/'
        const knownUrls = [value, expected]
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.blogspot.com/atom.xml': { body },
            'https://example.blogspot.com/feeds/posts/default': { body },
            'https://example.blogspot.com/feeds/posts/default/': { body },
            'https://example.org/feed': { body },
          }),
          existsFn: (url) => (knownUrls.includes(url) ? { id: 42 } : undefined),
          parser: createMockParser('https://example.org/feed'),
          rewrites: [bloggerRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known URL when its rewritten form redirects permanently', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://alias.example.org/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://feeds.example.net/blog',
              redirects: [
                { url: 'https://example.com/feed', status: 301 },
                { url: 'https://alias.example.org/feed', status: 302 },
              ],
            },
            'https://example.org/feed': {
              body,
              url: 'https://example.org/blog',
              redirects: [{ url: 'https://example.org/feed', status: 301 }],
            },
          }),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
          rewrites: [aliasRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known redirect target that a rewrite would undo', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://alias.example.org/blog'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://alias.example.org/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://example.org/feed': {
              body,
              url: 'https://feeds.example.net/blog',
              redirects: [
                { url: 'https://example.org/feed', status: 301 },
                { url: 'https://alias.example.org/blog', status: 302 },
              ],
            },
          }),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
          rewrites: [aliasRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known redirect target that a rewrite turns back into the cleaned URL', async () => {
        const value = 'https://example.org/feed?doing_wp_cron=123'
        const expected = 'https://alias.example.org/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.org/feed?doing_wp_cron=123': { body },
            'https://example.org/feed': {
              body,
              url: 'https://feeds.example.net/blog',
              redirects: [
                { url: 'https://example.org/feed', status: 301 },
                { url: 'https://alias.example.org/feed', status: 302 },
              ],
            },
          }),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
          rewrites: [aliasRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known final URL of a candidate whose redirect target cleans to the source', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://feeds.example.net/blog'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': {
              body,
              url: 'https://feeds.example.net/blog',
              redirects: [
                { url: 'https://example.com/feed', status: 301 },
                { url: 'https://www.example.com/feed/?doing_wp_cron=123', status: 302 },
              ],
            },
          }),
          existsFn: (url) => (url === 'https://feeds.example.net/blog' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known redirect target of a candidate that cleans to the source', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://www.example.com/feed/?doing_wp_cron=123'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': {
              body,
              url: 'https://feeds.example.net/blog',
              redirects: [
                { url: 'https://example.com/feed', status: 301 },
                { url: 'https://www.example.com/feed/?doing_wp_cron=123', status: 302 },
              ],
            },
          }),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known URL whose cleaned form redirects to a URL a rewrite turns back', async () => {
        const value = 'https://example.net/posts'
        const expected = 'https://example.org/feed?doing_wp_cron=123'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.net/posts': {
              body,
              url: 'https://feeds.example.net/blog',
              redirects: [
                { url: 'https://example.net/posts', status: 301 },
                { url: 'https://example.org/feed?doing_wp_cron=123', status: 302 },
              ],
            },
            'https://example.org/feed': {
              body,
              url: 'https://alias.example.org/feed',
              redirects: [{ url: 'https://example.org/feed', status: 301 }],
            },
          }),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
          rewrites: [aliasRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known redirect hop without its fragment', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.org/feed'
        const rejectedUrls = ['https://example.com/feed', 'https://example.net/feed']
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body: '<feed></feed>',
              url: 'https://example.net/feed',
              redirects: [
                { url: 'https://example.com/feed', status: 301 },
                { url: 'https://example.org/feed#latest', status: 301 },
              ],
            },
          }),
          existsFn: (url) => (url === 'https://example.org/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => (rejectedUrls.includes(url) ? '' : url),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should look up each URL in existsFn once', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const lookups: Array<string> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'http://example.com/feed': {
              body,
              url: 'https://example.com/feed',
              redirects: [{ url: 'http://example.com/feed', status: 301 }],
            },
          }),
          existsFn: (url) => {
            lookups.push(url)
          },
          parser: createMockParser('http://example.com/feed'),
        })
        const expected = [
          'https://example.com/feed',
          'http://example.com/feed',
          'https://example.com/feed/',
          'http://example.com/feed/',
          'https://www.example.com/feed',
          'http://www.example.com/feed',
          'https://www.example.com/feed/',
          'http://www.example.com/feed/',
        ]

        await findCanonical(value, options)

        expect(lookups).toEqual(expected)
      })

      it('should return a known candidate that redirects permanently to its https form', async () => {
        const value = 'http://www.example.com/feed/'
        const expected = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed/': { body },
            'http://example.com/feed': {
              body,
              url: 'https://example.com/feed',
              redirects: [{ url: 'http://example.com/feed', status: 301 }],
            },
          }),
          existsFn: (url) => (url === 'http://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the target of a known candidate that redirects permanently', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://example.com/feed.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': {
              body,
              url: 'https://example.com/feed.xml',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should prefer existing http URL over its https form', async () => {
        const value = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
          }),
          existsFn: () => ({ id: 42 }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return existing URL when a candidate redirects to a known URL', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'http://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'http://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://www.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          existsFn: (url) => (url === 'http://www.example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return existing URL when a candidate redirects to a new URL', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'http://feeds.example.org/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'http://feeds.example.org/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://feeds.example.org/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          existsFn: (url) => (url === 'http://feeds.example.org/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known redirect target of a candidate over a cleaner URL of the target', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'https://example.org/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body, url: 'https://example.org/feed/' },
            'https://example.org/feed': { body },
          }),
          existsFn: (url) => (url === 'https://example.org/feed/' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known http redirect target of a candidate over its https form', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'http://example.org/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body, url: 'http://example.org/feed' },
            'https://example.org/feed': { body },
          }),
          existsFn: (url) => (url === 'http://example.org/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known http candidate over its https form', async () => {
        const value = 'http://www.example.com/feed'
        const expected = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed': { body },
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => (url === 'http://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known candidate that matched earlier in the call', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body, url: 'ftp://example.com/feed' },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser('https://example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not fetch a known candidate again when it matched earlier in the call', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = ['https://www.example.com/feed/', 'https://example.com/feed']
        const fetchCalls: Array<string> = []
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body, url: 'ftp://example.com/feed' },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser('https://example.com/feed'),
          onFetch: ({ url }) => {
            fetchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      it('should skip a known candidate that served a different feed earlier in the call', async () => {
        const value = 'https://example.com/feed?id=1'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?id=1': { body: '<feed>category</feed>' },
            'https://example.com/feed': { body: '<feed>all</feed>' },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser('https://example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should skip a known candidate that fails to fetch and continue', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { status: 404 },
            'https://www.example.com/feed': { body },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should skip a known https form of the response URL when it serves a different feed', async () => {
        const value = 'http://www.example.com/feed'
        const expected = 'http://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed': { body: '<feed>blog</feed>' },
            'http://example.com/feed': { body: '<feed>blog</feed>' },
            'https://www.example.com/feed': { body: '<feed>shop</feed>' },
          }),
          existsFn: (url) => (url === 'https://www.example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should skip a known http form of a self URL that served a different feed', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed>blog</feed>' },
            'http://www.example.com/feed/': { body: '<feed>shop</feed>' },
            'https://www.example.com/feed/': { body: '<feed>blog</feed>' },
          }),
          existsFn: (url) => (url === 'http://www.example.com/feed/' ? { id: 42 } : undefined),
          parser: createMockParser('http://www.example.com/feed/'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should not fetch a known http form again when it served a different feed', async () => {
        const value = 'https://example.com/feed'
        const expected = [
          'https://example.com/feed',
          'http://www.example.com/feed/',
          'https://www.example.com/feed/',
        ]
        const fetchCalls: Array<string> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed>blog</feed>' },
            'http://www.example.com/feed/': { body: '<feed>shop</feed>' },
            'https://www.example.com/feed/': { body: '<feed>blog</feed>' },
          }),
          existsFn: (url) => (url === 'http://www.example.com/feed/' ? { id: 42 } : undefined),
          parser: createMockParser('http://www.example.com/feed/'),
          onFetch: ({ url }) => {
            fetchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      it('should skip a known https form of a redirect target when it serves a different feed', async () => {
        const value = 'http://www.example.com/feed?id=1'
        const expected = 'http://example.com/other'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed?id=1': { body: '<feed>blog</feed>' },
            'http://example.com/feed': {
              body: '<feed>blog</feed>',
              url: 'http://example.com/other',
              redirects: [{ url: 'http://example.com/feed', status: 301 }],
            },
            'https://example.com/other': { body: '<feed>shop</feed>' },
          }),
          existsFn: (url) => (url === 'https://example.com/other' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should skip a known https form of a cleaned URL when it serves a different feed', async () => {
        const value = 'http://example.com/go/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/go/feed': { body: '<feed>blog</feed>' },
            'https://example.com/feed': { body: '<feed>shop</feed>' },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => url.replace('/go/feed', '/feed'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should not return a known https form that failed to fetch earlier', async () => {
        const value = 'feed://example.com/feed'
        const expected = 'http://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { status: 503 },
            'http://example.com/feed': { body: '<feed></feed>' },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not fetch a known https form again when it failed to fetch earlier', async () => {
        const value = 'feed://example.com/feed'
        const expected = ['https://example.com/feed', 'http://example.com/feed']
        const fetchCalls: Array<string> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { status: 503 },
            'http://example.com/feed': { body: '<feed></feed>' },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          onFetch: ({ url }) => {
            fetchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      describe('forms less clean than the result', () => {
        const body = '<feed></feed>'

        it('should return a known www form of the result', async () => {
          const value = 'https://example.com/feed'
          const expected = 'https://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body },
              'https://www.example.com/feed': { body },
            }),
            existsFn: (url) => (url === 'https://www.example.com/feed' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return a known www form of a result on a subdomain', async () => {
          const value = 'https://blog.example.com/feed'
          const expected = 'https://www.blog.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://blog.example.com/feed': { body },
              'https://www.blog.example.com/feed': { body },
            }),
            existsFn: (url) => {
              if (url !== 'https://www.blog.example.com/feed') {
                return
              }

              return { id: 42 }
            },
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return a known form in the case of the input', async () => {
          const value = 'https://example.com/Feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/Feed': { body },
              'https://example.com/feed': { body },
            }),
            existsFn: (url) => (url === 'https://example.com/Feed' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should return a known trailing slash form of the result', async () => {
          const value = 'https://example.com/feed'
          const expected = 'https://example.com/feed/'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body },
              'https://example.com/feed/': { body },
            }),
            existsFn: (url) => (url === 'https://example.com/feed/' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return a known candidate that comes after the result in tier order', async () => {
          const value = 'https://www.example.com/feed/'
          const expected = 'https://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/feed/': { body },
              'https://example.com/feed': { body },
              'https://www.example.com/feed': { body },
            }),
            existsFn: (url) => (url === 'https://www.example.com/feed' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return a known http form of a less clean form', async () => {
          const value = 'https://example.com/feed'
          const expected = 'http://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body },
              'http://www.example.com/feed': { body },
            }),
            existsFn: (url) => (url === 'http://www.example.com/feed' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return a known less clean form that redirects permanently to the result', async () => {
          const value = 'https://example.com/feed'
          const expected = 'https://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body },
              'https://www.example.com/feed': {
                body,
                url: 'https://example.com/feed',
                redirects: [{ url: 'https://www.example.com/feed', status: 301 }],
              },
            }),
            existsFn: (url) => (url === 'https://www.example.com/feed' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return a known less clean form that redirects permanently to another host', async () => {
          const value = 'https://example.com/feed'
          const expected = 'https://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body },
              'https://www.example.com/feed': {
                body,
                url: 'https://cdn.example.net/feed',
                redirects: [{ url: 'https://www.example.com/feed', status: 301 }],
              },
            }),
            existsFn: (url) => (url === 'https://www.example.com/feed' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should skip a known less clean form that serves a different feed', async () => {
          const value = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body },
              'https://www.example.com/feed': { body: '<feed>other</feed>' },
            }),
            existsFn: (url) => (url === 'https://www.example.com/feed' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should return a known form of an input that redirects permanently', async () => {
          const value = 'http://example.com/feed'
          const expected = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'http://example.com/feed': {
                body,
                url: 'https://example.com/posts/feed',
                redirects: [{ url: 'http://example.com/feed', status: 301 }],
              },
              'https://example.com/posts/feed': { body },
              'https://example.com/feed': { body },
            }),
            existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return a known form of an input whose self URL moves the search', async () => {
          const value = 'https://www.example.com/feed'
          const expected = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/feed': { body },
              'https://example.org/feed': { body },
              'https://example.com/feed': { body },
            }),
            existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
            parser: createMockParser('https://example.org/feed'),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return a known form of a search start left for a redirect target', async () => {
          const value = 'https://www.example.com/feed/'
          const expected = 'https://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/feed/': { body },
              'https://example.com/feed': {
                body,
                url: 'https://example.com/blog/feed',
                redirects: [{ url: 'https://example.com/feed', status: 301 }],
              },
              'https://example.com/blog/feed': { body },
              'https://www.example.com/feed': { body },
            }),
            existsFn: (url) => (url === 'https://www.example.com/feed' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return a known form of an input with a fragment that redirects permanently', async () => {
          const value = 'https://www.example.com/feed/#latest'
          const expected = 'http://www.example.com/feed/'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/feed/#latest': {
                body,
                url: 'https://example.org/feed#latest',
                redirects: [{ url: 'https://www.example.com/feed/#latest', status: 301 }],
              },
              'http://www.example.com/feed/': { body },
              'https://example.org/feed': { body },
            }),
            existsFn: (url) => (url === 'http://www.example.com/feed/' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should not fetch a known input again without its fragment', async () => {
          const value = 'https://example.com/feed#latest'
          const fetchedUrls: Array<string> = []
          const expected = ['https://example.com/feed#latest']
          const mockFetch = createMockFetch({
            'https://example.com/feed#latest': {
              body,
              url: 'https://example.org/feed#latest',
              redirects: [{ url: 'https://example.com/feed#latest', status: 301 }],
            },
          })
          const options = toOptions({
            fetchFn: (url) => {
              fetchedUrls.push(url)

              return mockFetch(url)
            },
            existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          await findCanonical(value, options)

          expect(fetchedUrls).toEqual(expected)
        })

        it('should return the HTTPS URL when only its first request with a fragment fails', async () => {
          const value = 'example.com/feed#latest'
          const expected = 'https://example.com/feed'
          let fetchCount = 0
          const options = toOptions({
            fetchFn: (url) => {
              fetchCount++

              if (fetchCount === 1) {
                return { status: 503, url, body: '', headers: new Headers() }
              }

              return { status: 200, url, body, headers: new Headers() }
            },
            existsFn: () => undefined,
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return the HTTPS URL an HTTP URL with a fragment redirects to after HTTPS fails once', async () => {
          const value = 'example.com/feed#latest'
          const expected = 'https://example.com/feed'
          let fetchCount = 0
          const options = toOptions({
            fetchFn: (url) => {
              fetchCount++

              if (fetchCount === 1) {
                return { status: 503, url, body: '', headers: new Headers() }
              }

              if (url === 'http://example.com/feed#latest') {
                return {
                  status: 200,
                  url: 'https://example.com/feed',
                  body,
                  headers: new Headers(),
                  redirects: [{ url, status: 302 }],
                }
              }

              return { status: 200, url, body, headers: new Headers() }
            },
            existsFn: () => undefined,
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return a known form of a redirect target left for a self URL', async () => {
          const value = 'https://example.com/feed'
          const expected = 'https://www.example.org/feed/'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': {
                body,
                url: 'https://example.org/feed',
                redirects: [{ url: 'https://example.com/feed', status: 301 }],
              },
              'https://www.example.org/feed/': { body },
              'https://feeds.example.net/blog': { body },
            }),
            existsFn: (url) => (url === 'https://www.example.org/feed/' ? { id: 42 } : undefined),
            parser: createMockParser('https://feeds.example.net/blog'),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return a known form of a self URL left for a probe result', async () => {
          const value = 'https://example.com/feed'
          const expected = 'https://www.example.org/feed/'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body },
              'https://example.org/feed': { body },
              'https://www.example.org/feed/': { body },
              'https://feeds.example.net/blog': { body },
            }),
            existsFn: (url) => (url === 'https://www.example.org/feed/' ? { id: 42 } : undefined),
            parser: createMockParser('https://example.org/feed'),
            probes: [
              {
                match: (url) => url.hostname === 'example.org',
                getCandidates: () => ['https://feeds.example.net/blog'],
              },
            ],
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should skip a known form of an input when it redirects permanently', async () => {
          const value = 'http://example.com/feed'
          const expected = 'https://example.com/posts/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'http://example.com/feed': {
                body,
                url: 'https://example.com/posts/feed',
                redirects: [{ url: 'http://example.com/feed', status: 301 }],
              },
              'https://example.com/posts/feed': { body },
              'https://example.com/feed': {
                body,
                url: 'https://example.com/posts/feed',
                redirects: [{ url: 'https://example.com/feed', status: 301 }],
              },
            }),
            existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should fetch no less clean form when existsFn knows none', async () => {
          const value = 'https://example.com/feed'
          const fetchedUrls: Array<string> = []
          const expected = ['https://example.com/feed']
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body },
              'https://www.example.com/feed': { body },
              'https://example.com/feed/': { body },
              'https://www.example.com/feed/': { body },
            }),
            existsFn: () => undefined,
            parser: createMockParser(undefined),
            onFetch: ({ url }) => {
              fetchedUrls.push(url)
            },
          })

          await findCanonical(value, options)

          expect(fetchedUrls).toEqual(expected)
        })

        it('should look up no trailing slash form after a file extension', async () => {
          const value = 'https://example.com/feed.xml'
          const lookups: Array<string> = []
          const expected = [
            'https://example.com/feed.xml',
            'http://example.com/feed.xml',
            'https://www.example.com/feed.xml',
            'http://www.example.com/feed.xml',
          ]
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed.xml': { body },
            }),
            existsFn: (url) => {
              lookups.push(url)
            },
            parser: createMockParser(undefined),
          })

          await findCanonical(value, options)

          expect(lookups).toEqual(expected)
        })
      })
    })

    describe('parser', () => {
      it('should skip a candidate whose signature throws and continue', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body: '<feed> </feed>' },
            'https://www.example.com/feed': { body },
          }),
          parser: {
            parse: (body) => body,
            getSelfUrl: () => undefined,
            getSignature: (_feed, url) => {
              if (url === 'https://example.com/feed') {
                throw new Error('Signature failed')
              }

              return 'signature'
            },
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use selfUrl as candidate source when valid', async () => {
        const value = 'https://cdn.example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://cdn.example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('https://example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should await async parser on initial parse', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        let parseCompleted = false
        const asyncParser: ParserAdapter<string> = {
          parse: async (body) => {
            await sleep(10)
            parseCompleted = true
            return body
          },
          getSelfUrl: () => undefined,
          getSignature: (parsed) => parsed,
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          parser: asyncParser,
        })

        const result = await findCanonical(value, options)
        expect(parseCompleted).toBe(true)
        expect(result).toBe(value)
      })

      it('should await async parser during signature comparison', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'https://example.com/feed'
        let comparisonParseCount = 0
        const asyncParser: ParserAdapter<{ id: string }> = {
          parse: async () => {
            await sleep(10)
            comparisonParseCount++
            return { id: 'same-feed' }
          },
          getSelfUrl: () => undefined,
          getSignature: (parsed) => JSON.stringify(parsed),
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body: '<feed>a</feed>' },
            'https://example.com/feed': { body: '<feed>b</feed>' },
          }),
          parser: asyncParser,
        })

        const result = await findCanonical(value, options)
        expect(comparisonParseCount).toBeGreaterThan(1)
        expect(result).toBe(expected)
      })
    })

    describe('onFetch', () => {
      it('should call onFetch for initial fetch', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const fetchCalls: Array<{ url: string; status: number }> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          onFetch: ({ url, response }) => {
            fetchCalls.push({ url, status: response.status })
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual([{ url: 'https://example.com/feed', status: 200 }])
      })

      it('should call onFetch for each candidate attempt', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const fetchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body },
          }),
          onFetch: ({ url }) => {
            fetchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(['https://www.example.com/feed/', 'https://example.com/feed'])
      })

      it('should fetch a URL tried in two phases only once', async () => {
        const value = 'http://example.com/feed?source=home'
        const body = '<feed></feed>'
        const fetchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser('https://example.com/feed'),
          fetchFn: (url: string) => {
            fetchCalls.push(url)

            if (url.startsWith('https://')) {
              throw new Error('SSL handshake failed')
            }

            return { status: 200, url, body, headers: new Headers() }
          },
        })
        const expected = [
          'http://example.com/feed?source=home',
          'https://example.com/feed',
          'http://example.com/feed',
        ]

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      it('should not fetch the entry URL again when it is a tier candidate', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const fetchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://example.com/feed/',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://example.com/feed/': { body },
          }),
          onFetch: ({ url }) => {
            fetchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(['https://example.com/feed'])
      })

      it('should not fetch the entry URL again when it is the self URL', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const fetchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser('https://example.com/feed'),
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://example.com/feed/',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://example.com/feed/': { body },
          }),
          onFetch: ({ url }) => {
            fetchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(['https://example.com/feed'])
      })

      it('should call onFetch for both attempts of feed:// input URL', async () => {
        const value = 'feed://example.com/feed'
        const body = '<feed></feed>'
        const fetchCalls: Array<{ url: string; status: number }> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://example.com/feed': { status: 404 },
            'http://example.com/feed': { body },
          }),
          onFetch: ({ url, response }) => {
            fetchCalls.push({ url, status: response.status })
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual([
          { url: 'https://example.com/feed', status: 404 },
          { url: 'http://example.com/feed', status: 200 },
        ])
      })

      it('should call onFetch for failed requests', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const fetchCalls: Array<{ url: string; status: number }> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body: '', status: 404 },
          }),
          onFetch: ({ url, response }) => {
            fetchCalls.push({ url, status: response.status })
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual([
          { url: 'https://www.example.com/feed/', status: 200 },
          { url: 'https://example.com/feed', status: 404 },
        ])
      })

      it('should return undefined when onFetch throws', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          onFetch: () => {
            throw new Error('Callback error')
          },
        })
        expect(await findCanonical(value, options)).toBeUndefined()
      })
    })

    describe('onMatch', () => {
      it('should call onMatch for initial response', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const matchCalls: Array<{ url: string; body: string }> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          onMatch: ({ url, response }) => {
            matchCalls.push({ url, body: response.body })
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual([{ url: 'https://example.com/feed', body }])
      })

      it('should not call onMatch when parsing fails', async () => {
        const value = 'https://example.com/feed'
        const matchCalls: Array<string> = []
        const options = toOptions({
          parser: {
            parse: () => undefined,
            getSelfUrl: () => undefined,
            getSignature: () => 'Test',
          },
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: 'not a valid feed' },
          }),
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        const result = await findCanonical(value, options)

        expect(result).toBeUndefined()
        expect(matchCalls).toHaveLength(0)
      })

      it('should call onMatch for self URL validation', async () => {
        const value = 'https://cdn.example.com/feed'
        const body = '<feed></feed>'
        const matchCalls: Array<string> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://cdn.example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('https://example.com/feed'),
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual(['https://cdn.example.com/feed', 'https://example.com/feed'])
      })

      it('should call onMatch for candidate match', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const matchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body },
          }),
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual(['https://www.example.com/feed/', 'https://example.com/feed'])
      })

      it('should call onMatch for HTTPS upgrade', async () => {
        const value = 'http://example.com/feed'
        const body = '<feed></feed>'
        const matchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual(['http://example.com/feed', 'https://example.com/feed'])
      })

      it('should call onMatch for a known candidate', async () => {
        const value = 'https://www.example.com/feed'
        const expected = ['https://www.example.com/feed', 'https://example.com/feed']
        const body = '<feed></feed>'
        const matchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 42 } : undefined),
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual(expected)
      })

      it('should call onMatch for a rewritten redirect target', async () => {
        const value = 'https://example.org/feed'
        const expected = ['https://example.org/feed', 'https://example.com/feed']
        const body = '<feed></feed>'
        const matchCalls: Array<string> = []
        const hostRewrite: Rewrite = {
          match: (url) => url.hostname === 'old.example.com',
          rewrite: (url) => {
            url.hostname = 'example.com'
            return url
          },
        }
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://example.org/feed': { body, url: 'https://old.example.com/feed' },
            'https://example.com/feed': { body },
          }),
          rewrites: [hostRewrite],
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual(expected)
      })

      it('should call onMatch for an HTTPS URL that serves the feed but ends on HTTP', async () => {
        const value = 'http://example.com/feed'
        const expected = ['http://example.com/feed', 'https://example.com/feed']
        const body = '<feed></feed>'
        const matchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'http://example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
          }),
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual(expected)
      })

      it('should call onMatch for the HTTPS form of an HTTP redirect target that ends on HTTP', async () => {
        const value = 'https://www.example.com/feed'
        const expected = [
          'https://www.example.com/feed',
          'https://example.com/feed',
          'https://www.example.org/feed',
          'http://example.org/feed',
          'https://example.org/feed',
        ]
        const body = '<feed></feed>'
        const matchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'http://www.example.org/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://www.example.org/feed': {
              body,
              url: 'http://www.example.org/feed',
              redirects: [{ url: 'https://www.example.org/feed', status: 302 }],
            },
            'http://example.org/feed': { body },
            'https://example.org/feed': { body },
          }),
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual(expected)
      })

      it('should call onMatch for the HTTPS form of an HTTP redirect target', async () => {
        const value = 'https://www.example.com/feed'
        const expected = [
          'https://www.example.com/feed',
          'https://example.com/feed',
          'https://example.org/feed',
        ]
        const body = '<feed></feed>'
        const matchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body, url: 'http://example.org/feed' },
            'https://example.org/feed': { body },
          }),
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual(expected)
      })

      it('should call onMatch once for a URL a later phase reaches again', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const matchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser('https://example.com/?feed=rss2'),
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.com/?feed=rss2': { body },
          }),
          probes: [wordpressProbe],
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual(['https://example.com/feed', 'https://example.com/?feed=rss2'])
      })

      it('should call onMatch for a candidate the input URL redirected to temporarily', async () => {
        const value = 'https://www.example.com/feed'
        const expected = ['https://www.example.com/feed', 'https://example.com/feed']
        const matchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed': {
              body: '<feed></feed>',
              url: 'https://example.com/feed',
              redirects: [{ url: 'https://www.example.com/feed', status: 302 }],
            },
          }),
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual(expected)
      })

      it('should include full response and feed in onMatch', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        let matchData: unknown | undefined
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          onMatch: (data) => {
            matchData = data
          },
        })

        await findCanonical(value, options)

        expect(matchData).toEqual({
          url: value,
          response: { body, url: value, status: 200, headers: new Headers() },
          feed: body,
        })
      })

      it('should return undefined when onMatch throws', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          onMatch: () => {
            throw new Error('Callback error')
          },
        })
        expect(await findCanonical(value, options)).toBeUndefined()
      })
    })

    describe('onExists', () => {
      it('should call onExists for a known final URL of a temporary redirect', async () => {
        const value = 'https://example.com/feed'
        const expected = [{ url: 'https://feeds.example.org/blog', data: { id: 42 } }]
        const existsCalls: Array<{ url: string; data: unknown }> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body: '<feed></feed>',
              url: 'https://feeds.example.org/blog',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
          }),
          existsFn: (url) => (url === 'https://feeds.example.org/blog' ? { id: 42 } : undefined),
          onExists: ({ url, data }) => {
            existsCalls.push({ url, data })
          },
          parser: createMockParser(undefined),
        })

        await findCanonical(value, options)

        expect(existsCalls).toEqual(expected)
      })

      it('should call onExists when existsFn finds match with data', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const existingData = {
          id: 123,
          savedAt: '2024-01-01',
        }
        let existsCallData: { url: string; data: unknown } | undefined
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => {
            if (url === 'https://example.com/feed') {
              return existingData
            }
          },
          onExists: ({ url, data }) => {
            existsCallData = { url, data }
          },
        })

        await findCanonical(value, options)

        expect(existsCallData).toEqual({ url: 'https://example.com/feed', data: existingData })
      })

      it('should call onExists for a stored http URL a cleaner HTTPS candidate redirects to', async () => {
        const value = 'http://www.example.com/feed'
        const expected = [{ url: 'http://example.org/feed', data: { id: 1 } }]
        const existsCalls: Array<{ url: string; data: unknown }> = []
        const body = '<feed></feed>'
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'http://www.example.com/feed': { body },
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body, url: 'http://example.org/feed' },
          }),
          existsFn: (url) => {
            if (url !== 'http://example.org/feed') {
              return
            }

            return { id: 1 }
          },
          onExists: ({ url, data }) => {
            existsCalls.push({ url, data })
          },
        })

        await findCanonical(value, options)

        expect(existsCalls).toEqual(expected)
      })

      it('should return undefined when onExists throws', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => (url === 'https://example.com/feed' ? { id: 55 } : undefined),
          onExists: () => {
            throw new Error('Callback error')
          },
        })
        expect(await findCanonical(value, options)).toBeUndefined()
      })
    })

    describe('onCanonical', () => {
      it('should call onCanonical once with the returned URL', async () => {
        const value = 'http://www.example.com/feed/'
        const body = '<feed></feed>'
        const canonicalCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'http://www.example.com/feed/': { body },
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          onCanonical: ({ url }) => {
            canonicalCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(canonicalCalls).toEqual(['https://example.com/feed'])
      })

      it('should pass the initial response when the initial URL is returned', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        let canonicalData: unknown | undefined
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          onCanonical: (data) => {
            canonicalData = data
          },
        })
        const expected = {
          url: 'https://example.com/feed',
          response: {
            body,
            url: 'https://example.com/feed',
            status: 200,
            headers: new Headers(),
          },
          feed: body,
        }

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should pass the candidate response when a cleaner tier candidate is returned', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        let canonicalData: unknown | undefined
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body },
          }),
          onCanonical: (data) => {
            canonicalData = data
          },
        })
        const expected = {
          url: 'https://example.com/feed',
          response: {
            body,
            url: 'https://example.com/feed',
            status: 200,
            headers: new Headers(),
          },
          feed: body,
        }

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should pass the self URL response when the self URL is returned', async () => {
        const value = 'https://cdn.example.com/feed'
        const body = '<feed></feed>'
        let canonicalData: unknown | undefined
        const options = toOptions({
          parser: createMockParser('https://example.com/feed'),
          fetchFn: createMockFetch({
            'https://cdn.example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          onCanonical: (data) => {
            canonicalData = data
          },
        })
        const expected = {
          url: 'https://example.com/feed',
          response: {
            body,
            url: 'https://example.com/feed',
            status: 200,
            headers: new Headers(),
          },
          feed: body,
        }

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should pass the initial response when a self URL lands on a non-http URL', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        let canonicalData: unknown | undefined
        const options = toOptions({
          parser: createMockParser('https://www.example.com/feed'),
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://www.example.com/feed': { body, url: 'ftp://example.com/feed' },
          }),
          onCanonical: (data) => {
            canonicalData = data
          },
        })
        const expected = {
          url: 'https://example.com/feed',
          response: {
            body,
            url: 'https://example.com/feed',
            status: 200,
            headers: new Headers(),
          },
          feed: body,
        }

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should pass the cleaned URL response when a self URL lands on a non-http URL', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const body = '<feed></feed>'
        let canonicalData: unknown | undefined
        const options = toOptions({
          parser: createMockParser('https://www.example.com/feed'),
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/feed': { body },
            'https://www.example.com/feed': { body, url: 'ftp://example.com/feed' },
          }),
          cleanUrlFn: (url) => url.replace('https://track.example.org/click?url=', ''),
          onCanonical: (data) => {
            canonicalData = data
          },
        })
        const expected = {
          url: 'https://example.com/feed',
          response: {
            body,
            url: 'https://example.com/feed',
            status: 200,
            headers: new Headers(),
          },
          feed: body,
        }

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should pass the redirect response when a candidate redirects permanently', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const redirects = [{ url: 'https://example.com/feed', status: 301 }]
        let canonicalData: unknown | undefined
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': {
              body,
              url: 'https://example.com/rss',
              redirects,
            },
          }),
          onCanonical: (data) => {
            canonicalData = data
          },
        })
        const expected = {
          url: 'https://example.com/rss',
          response: {
            body,
            url: 'https://example.com/rss',
            status: 200,
            headers: new Headers(),
            redirects,
          },
          feed: body,
        }

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should pass the response of the cleaned URL when a candidate redirects back to it', async () => {
        const value = 'https://www.example.com/feed?doing_wp_cron=123'
        const body = '<feed></feed>'
        let canonicalData: unknown | undefined
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed?doing_wp_cron=123': { body },
            'https://example.com/feed': {
              body,
              url: 'http://www.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://www.example.com/feed': { body },
          }),
          cleanUrlFn: stripWpCron,
          onCanonical: (data) => {
            canonicalData = data
          },
        })
        const expected = {
          url: 'https://www.example.com/feed',
          response: {
            body,
            url: 'https://www.example.com/feed',
            status: 200,
            headers: new Headers(),
          },
          feed: body,
        }

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should pass the HTTPS response when the HTTPS upgrade is returned', async () => {
        const value = 'http://example.com/feed'
        const body = '<feed></feed>'
        let canonicalData: unknown | undefined
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          onCanonical: (data) => {
            canonicalData = data
          },
        })
        const expected = {
          url: 'https://example.com/feed',
          response: {
            body,
            url: 'https://example.com/feed',
            status: 200,
            headers: new Headers(),
          },
          feed: body,
        }

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should pass the returned URL response when onMatch last reported another URL', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        let canonicalData: unknown | undefined
        const options = toOptions({
          parser: createMockParser('https://example.com/?feed=rss2'),
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.com/?feed=rss2': { body },
          }),
          probes: [wordpressProbe],
          onCanonical: (data) => {
            canonicalData = data
          },
        })
        const expected = {
          url: 'https://example.com/feed',
          response: {
            body,
            url: 'https://example.com/feed',
            status: 200,
            headers: new Headers(),
          },
          feed: body,
        }

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should pass the response of a verified other protocol form existsFn knows', async () => {
        const value = 'http://example.com/feed'
        const body = '<feed></feed>'
        let canonicalData: unknown | undefined
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => {
            if (url !== 'https://example.com/feed') {
              return
            }

            return { id: 1 }
          },
          onCanonical: (data) => {
            canonicalData = data
          },
        })
        const expected = {
          url: 'https://example.com/feed',
          response: {
            body,
            url: 'https://example.com/feed',
            status: 200,
            headers: new Headers(),
          },
          feed: body,
        }

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should pass the verifying response for a tier candidate existsFn knows', async () => {
        const value = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        let canonicalData: unknown | undefined
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => {
            if (url !== 'https://example.com/feed') {
              return
            }

            return { id: 1 }
          },
          onCanonical: (data) => {
            canonicalData = data
          },
        })
        const expected = {
          url: 'https://example.com/feed',
          response: {
            body,
            url: 'https://example.com/feed',
            status: 200,
            headers: new Headers(),
          },
          feed: body,
        }

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should call onCanonical with the response of a known URL whose cleaned form serves the feed too', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const expected = {
          url: value,
          responseUrl: value,
        }
        let canonicalData: { url: string; responseUrl?: string } | undefined
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': { body },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => (url === value ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
          onCanonical: ({ url, response }) => {
            canonicalData = { url, responseUrl: response.url }
          },
        })

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should call onCanonical with the response that ended on a known final URL', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const finalUrl = 'https://example.org/feed'
        const expected = {
          url: finalUrl,
          responseUrl: finalUrl,
        }
        let canonicalData: { url: string; responseUrl?: string } | undefined
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': {
              body,
              url: finalUrl,
              redirects: [{ url: 'https://example.com/feed?doing_wp_cron=123', status: 302 }],
            },
            'https://example.com/feed': { body },
          }),
          existsFn: (url) => (url === finalUrl ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
          onCanonical: ({ url, response }) => {
            canonicalData = { url, responseUrl: response.url }
          },
        })

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should not call onCanonical when no URL is returned', async () => {
        const value = 'https://example.com/feed'
        const canonicalCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://example.com/feed': { status: 404 },
          }),
          onCanonical: ({ url }) => {
            canonicalCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(canonicalCalls).toHaveLength(0)
      })

      it('should return undefined when onCanonical throws', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          onCanonical: () => {
            throw new Error('Callback error')
          },
        })

        expect(await findCanonical(value, options)).toBeUndefined()
      })
    })

    describe('onError', () => {
      type Report = { error: unknown; context: ErrorContext }

      it('should report an error existsFn throws', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('DB connection failed')
        const expected: Array<Report> = [
          { error, context: { phase: 'existsFn', url: 'https://example.com/feed' } },
        ]
        const reports: Array<Report> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          existsFn: () => {
            throw error
          },
          onError: (error, context) => {
            reports.push({ error, context })
          },
          parser: createMockParser(undefined),
        })

        await findCanonical(value, options)

        expect(reports).toEqual(expected)
      })

      it('should report an error an async existsFn rejects with', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('DB connection failed')
        const expected: Array<Report> = [
          { error, context: { phase: 'existsFn', url: 'https://example.com/feed' } },
        ]
        const reports: Array<Report> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          existsFn: () => Promise.reject(error),
          onError: (error, context) => {
            reports.push({ error, context })
          },
          parser: createMockParser(undefined),
        })

        await findCanonical(value, options)

        expect(reports).toEqual(expected)
      })

      it('should report an error a callback throws', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('Callback error')
        const expected: Array<Report> = [
          { error, context: { phase: 'onMatch', url: 'https://example.com/feed' } },
        ]
        const reports: Array<Report> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          onMatch: () => {
            throw error
          },
          onError: (error, context) => {
            reports.push({ error, context })
          },
          parser: createMockParser(undefined),
        })

        await findCanonical(value, options)

        expect(reports).toEqual(expected)
      })

      it('should report an error onCanonical throws', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('Callback error')
        const expected: Array<Report> = [
          { error, context: { phase: 'onCanonical', url: 'https://example.com/feed' } },
        ]
        const reports: Array<Report> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          onCanonical: () => {
            throw error
          },
          onError: (error, context) => {
            reports.push({ error, context })
          },
          parser: createMockParser(undefined),
        })

        await findCanonical(value, options)

        expect(reports).toEqual(expected)
      })

      it('should report the rejection of an async callback and return the URL', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('Callback error')
        const expected: { url: string; reports: Array<Report> } = {
          url: 'https://example.com/feed',
          reports: [
            { error, context: { phase: 'onFetch', url: 'https://example.com/feed' } },
            { error, context: { phase: 'onMatch', url: 'https://example.com/feed' } },
            { error, context: { phase: 'onCanonical', url: 'https://example.com/feed' } },
          ],
        }
        const reports: Array<Report> = []
        const rejecting = () => {
          return Promise.reject(error)
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          onFetch: rejecting,
          onMatch: rejecting,
          onCanonical: rejecting,
          onError: (error, context) => {
            reports.push({ error, context })
          },
          parser: createMockParser(undefined),
        })
        const url = await findCanonical(value, options)

        await sleep(0)

        expect({ url, reports }).toEqual(expected)
      })

      it('should report the rejection of an async onExists', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('Callback error')
        const expected: Array<Report> = [
          { error, context: { phase: 'onExists', url: 'https://example.com/feed' } },
        ]
        const reports: Array<Report> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          existsFn: () => ({ id: 1 }),
          onExists: () => {
            return Promise.reject(error)
          },
          onError: (error, context) => {
            reports.push({ error, context })
          },
          parser: createMockParser(undefined),
        })

        await findCanonical(value, options)
        await sleep(0)

        expect(reports).toEqual(expected)
      })

      it('should return the URL when an async callback rejects without onError', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          onMatch: () => {
            return Promise.reject(new Error('Callback error'))
          },
          parser: createMockParser(undefined),
        })
        const url = await findCanonical(value, options)

        await sleep(0)

        expect(url).toBe(expected)
      })

      it('should report an error the parser throws on the initial body', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('Malformed feed')
        const expected: Array<Report> = [
          { error, context: { phase: 'parser', url: 'https://example.com/feed' } },
        ]
        const reports: Array<Report> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          onError: (error, context) => {
            reports.push({ error, context })
          },
          parser: {
            parse: () => {
              throw error
            },
            getSelfUrl: () => undefined,
            getSignature: () => 'Test',
          },
        })

        await findCanonical(value, options)

        expect(reports).toEqual(expected)
      })

      it('should report an error getItemCount throws on the initial feed', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('Malformed feed')
        const expected: Array<Report> = [
          { error, context: { phase: 'parser', url: 'https://example.com/feed' } },
        ]
        const reports: Array<Report> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          onError: (error, context) => {
            reports.push({ error, context })
          },
          parser: {
            parse: (body) => body,
            getSelfUrl: () => undefined,
            getSignature: () => 'Test',
            getItemCount: () => {
              throw error
            },
          },
        })

        await findCanonical(value, options)

        expect(reports).toEqual(expected)
      })

      it('should report an error the parser throws on a candidate body and keep searching', async () => {
        const value = 'https://www.example.com/feed'
        const error = new Error('Malformed feed')
        const expected: { url: string; reports: Array<Report> } = {
          url: 'https://www.example.com/feed',
          reports: [{ error, context: { phase: 'parser', url: 'https://example.com/feed' } }],
        }
        const reports: Array<Report> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body: '<feed>www</feed>' },
            'https://example.com/feed': { body: '<feed>bare</feed>' },
          }),
          onError: (error, context) => {
            reports.push({ error, context })
          },
          parser: {
            parse: (body) => {
              if (body === '<feed>bare</feed>') {
                throw error
              }

              return body
            },
            getSelfUrl: () => undefined,
            getSignature: (parsed) => parsed,
          },
        })
        const url = await findCanonical(value, options)

        expect({ url, reports }).toEqual(expected)
      })

      it('should report an error a rewrite throws and keep the URL', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('Rewrite error')
        const expected: { url: string; phases: Array<ErrorContext['phase']> } = {
          url: 'https://example.com/feed',
          phases: ['rewrite'],
        }
        const reports: Array<Report> = []
        const throwingRewrite: Rewrite = {
          match: () => {
            throw error
          },
          rewrite: (url) => url,
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          onError: (error, context) => {
            reports.push({ error, context })
          },
          rewrites: [throwingRewrite],
          parser: createMockParser(undefined),
        })
        const url = await findCanonical(value, options)
        const phases = [...new Set(reports.map((report) => report.context.phase))]

        expect({ url, phases }).toEqual(expected)
      })

      it('should report an error a probe throws and keep the URL', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('Probe error')
        const expected: { url: string; reports: Array<Report> } = {
          url: 'https://example.com/feed',
          reports: [{ error, context: { phase: 'probe', url: 'https://example.com/feed' } }],
        }
        const reports: Array<Report> = []
        const throwingProbe: Probe = {
          match: () => {
            throw error
          },
          getCandidates: () => [],
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          onError: (error, context) => {
            reports.push({ error, context })
          },
          probes: [throwingProbe],
          parser: createMockParser(undefined),
        })
        const url = await findCanonical(value, options)

        expect({ url, reports }).toEqual(expected)
      })

      it('should report an error a probe throws only for the winning URL', async () => {
        const value = 'https://www.example.com/feed'
        const error = new Error('Probe error')
        const expected: { url: string; reports: Array<Report> } = {
          url: 'https://example.com/feed',
          reports: [{ error, context: { phase: 'probe', url: 'https://example.com/feed' } }],
        }
        const reports: Array<Report> = []
        const throwingProbe: Probe = {
          match: (url) => {
            if (url.host === 'example.com') {
              throw error
            }

            return false
          },
          getCandidates: () => [],
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
            'https://www.example.com/feed': { body: '<feed></feed>' },
          }),
          onError: (error, context) => {
            reports.push({ error, context })
          },
          probes: [throwingProbe],
          parser: createMockParser(undefined),
        })
        const url = await findCanonical(value, options)

        expect({ url, reports }).toEqual(expected)
      })

      it('should return undefined when an error is reported', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          existsFn: () => {
            throw new Error('DB connection failed')
          },
          onError: () => {},
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBeUndefined()
      })

      it('should return undefined when onError throws', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          existsFn: () => {
            throw new Error('DB connection failed')
          },
          onError: () => {
            throw new Error('Reporter error')
          },
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBeUndefined()
      })

      it('should keep the URL when onError throws on an error that skips one step', async () => {
        const value = 'https://example.com/feed'
        const throwingProbe: Probe = {
          match: () => {
            throw new Error('Probe error')
          },
          getCandidates: () => [],
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          onError: () => {
            throw new Error('Reporter error')
          },
          probes: [throwingProbe],
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should return undefined when an async onError rejects', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          existsFn: () => {
            throw new Error('DB connection failed')
          },
          onError: () => Promise.reject(new Error('Reporter error')),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBeUndefined()
      })

      it('should return undefined when onError rejects with a promise from another realm', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          existsFn: () => {
            throw new Error('DB connection failed')
          },
          onError: () => runInNewContext('Promise.reject(new Error("Reporter error"))'),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBeUndefined()
      })

      it('should report the error a url hook throws with the hook and its url', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('Repair failed')
        const reports: Array<[unknown, ErrorContext]> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          repairUrlFn: () => {
            throw error
          },
          onError: (error, context) => {
            reports.push([error, context])
          },
          parser: createMockParser(undefined),
        })
        const expected: Array<[unknown, ErrorContext]> = [
          [error, { phase: 'repairUrlFn', url: 'https://example.com/feed' }],
        ]

        await findCanonical(value, options)

        expect(reports).toEqual(expect.arrayContaining(expected))
      })
    })

    describe('repairUrlFn', () => {
      it('should fetch the input URL repairUrlFn returns', async () => {
        const value = 'hxxps://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          parser: createMockParser(undefined),
          repairUrlFn: (url) => url.replace('hxxps://', 'https://'),
        })
        const expected = 'https://example.com/feed'

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should pass each self URL to repairUrlFn with the response URL as its base', async () => {
        const value = 'https://example.com/feed'
        const repairedUrls: Array<[string, string | undefined]> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          parser: createMockParser('/rss'),
          repairUrlFn: (url, baseUrl) => {
            repairedUrls.push([url, baseUrl])

            return url
          },
        })
        const expected: Array<[string, string | undefined]> = [
          ['https://example.com/feed', undefined],
          ['/rss', 'https://example.com/feed'],
        ]

        await findCanonical(value, options)

        expect(repairedUrls).toEqual(expect.arrayContaining(expected))
      })

      it('should repair a self URL a custom parser returns as written', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.org/rss': { body },
          }),
          parser: {
            parse: (body) => body,
            getSelfUrl: () => 'hxxps://example.org/rss',
            getSignature: (parsed) => parsed,
          },
          repairUrlFn: (url) => url.replace('hxxps://', 'https://'),
        })
        const expected = 'https://example.org/rss'

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not repair a response URL', async () => {
        const value = 'https://example.com/feed/repaired'
        const expected = 'https://example.com/rss'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed/repaired': { body, url: 'https://example.com/rss' },
          }),
          parser: createMockParser(undefined),
          repairUrlFn: (url) => markUrl(url, '/repaired'),
          tiers: [],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should fetch the input URL as given when repairUrlFn throws', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          parser: createMockParser(undefined),
          repairUrlFn: () => {
            throw new Error('Repair failed')
          },
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should resolve a self URL under xml:base as given when repairUrlFn throws', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com/blog/feed.xml'
        const body = `
          <?xml version="1.0"?>
          <feed xmlns="http://www.w3.org/2005/Atom" xml:base="/blog/">
            <title>Test</title>
            <link rel="self" href="feed.xml"/>
          </feed>
        `
        const options: FindCanonicalOptions = {
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.com/blog/feed.xml': { body },
          }),
          repairUrlFn: (url) => {
            if (url === value) {
              return url
            }

            throw new Error('Repair failed')
          },
        }

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should join the self URL to the xml:base repairUrlFn returns', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com/archive/feed.xml'
        const body = `
          <?xml version="1.0"?>
          <feed xmlns="http://www.w3.org/2005/Atom" xml:base="/blog/">
            <title>Test</title>
            <link rel="self" href="feed.xml"/>
          </feed>
        `
        const options: FindCanonicalOptions = {
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.com/archive/feed.xml': { body },
          }),
          repairUrlFn: (url) => {
            if (url === '/blog/') {
              return '/archive/'
            }

            return url
          },
        }

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not repair the input URL when repairUrlFn returns it as given', async () => {
        const value = 'httpss://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          parser: createMockParser(undefined),
          repairUrlFn: (url) => url,
        })

        expect(await findCanonical(value, options)).toBeUndefined()
      })

      it('should add the scheme to an input URL without one when the repair is off', async () => {
        const value = 'example.com/feed'
        const expected = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          parser: createMockParser(undefined),
          repairUrlFn: (url) => url,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })
    })

    describe('resolveUrlFn', () => {
      const body = `
        <?xml version="1.0"?>
        <feed xmlns="http://www.w3.org/2005/Atom" xml:base="/blog/">
          <title>Test</title>
          <link rel="self" href="feed.xml"/>
        </feed>
      `

      it('should fetch the input URL resolveUrlFn returns', async () => {
        const value = 'http://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          parser: createMockParser(undefined),
          resolveUrlFn: (url, baseUrl) => {
            return resolveUrl(url.replace('http://', 'https://'), baseUrl)
          },
        })
        const expected = 'https://example.com/feed'

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should join the self URL to the xml:base resolveUrlFn returns', async () => {
        const value = 'https://example.com/feed'
        const options: FindCanonicalOptions = {
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.com/archive/feed.xml': { body },
          }),
          resolveUrlFn: (url, baseUrl) => {
            if (url === '/blog/') {
              return 'https://example.com/archive/'
            }

            return resolveUrl(url, baseUrl)
          },
        }
        const expected = 'https://example.com/archive/feed.xml'

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use the self URL under xml:base resolveUrlFn returns', async () => {
        const value = 'https://example.com/feed'
        const options: FindCanonicalOptions = {
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.com/archive/feed.xml': { body },
          }),
          resolveUrlFn: (url, baseUrl) => {
            if (url === 'feed.xml') {
              return 'https://example.com/archive/feed.xml'
            }

            return resolveUrl(url, baseUrl)
          },
        }
        const expected = 'https://example.com/archive/feed.xml'

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should pass xml:base and the self URL under it to resolveUrlFn with their bases', async () => {
        const value = 'https://example.com/feed'
        const resolvedUrls: Array<[string, string | undefined]> = []
        const options: FindCanonicalOptions = {
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.com/blog/feed.xml': { body },
          }),
          resolveUrlFn: (url, baseUrl) => {
            resolvedUrls.push([url, baseUrl])

            return resolveUrl(url, baseUrl)
          },
        }
        const expected: Array<[string, string | undefined]> = [
          ['https://example.com/feed', undefined],
          ['/blog/', 'https://example.com/feed'],
          ['feed.xml', 'https://example.com/blog/'],
        ]

        await findCanonical(value, options)

        expect(resolvedUrls).toEqual(expect.arrayContaining(expected))
      })

      it('should report the error resolveUrlFn throws with its url', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('Resolve failed')
        const reports: Array<[unknown, ErrorContext]> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          resolveUrlFn: () => {
            throw error
          },
          onError: (error, context) => {
            reports.push([error, context])
          },
          parser: createMockParser(undefined),
        })
        const expected: Array<[unknown, ErrorContext]> = [
          [error, { phase: 'resolveUrlFn', url: 'https://example.com/feed' }],
        ]

        await findCanonical(value, options)

        expect(reports).toEqual(expect.arrayContaining(expected))
      })

      describe('refused URLs', () => {
        const feedBody = '<feed></feed>'

        it('should not fetch an input URL resolveUrlFn refuses', async () => {
          const value = 'https://blocked.example.com/feed'
          const expected: Array<string> = []
          const fetchedUrls: Array<string> = []
          const options = toOptions({
            fetchFn: (url) => {
              fetchedUrls.push(url)

              return createMockFetch({ [value]: { body: feedBody } })(url)
            },
            parser: createMockParser(undefined),
            resolveUrlFn: refuseBlockedUrl,
          })

          await findCanonical(value, options)

          expect(fetchedUrls).toEqual(expected)
        })

        it('should not return a redirect target resolveUrlFn refuses', async () => {
          const value = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': {
                body: feedBody,
                url: 'https://blocked.example.com/feed',
                redirects: [{ url: 'https://example.com/feed', status: 301 }],
              },
              'https://blocked.example.com/feed': { body: feedBody },
            }),
            parser: createMockParser(undefined),
            resolveUrlFn: refuseBlockedUrl,
          })

          expect(await findCanonical(value, options)).toBeUndefined()
        })

        it('should return the final URL when resolveUrlFn refuses the one before its temporary redirect', async () => {
          const value = 'https://example.com/feed'
          const expected = 'https://cdn.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': {
                body: feedBody,
                url: 'https://cdn.example.com/feed',
                redirects: [
                  { url: 'https://example.com/feed', status: 301 },
                  { url: 'https://blocked.example.com/feed', status: 302 },
                ],
              },
              'https://cdn.example.com/feed': { body: feedBody },
            }),
            parser: createMockParser(undefined),
            resolveUrlFn: refuseBlockedUrl,
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return the redirect target as answered when resolveUrlFn moves it', async () => {
          const value = 'https://example.com/feed'
          const expected = 'https://old.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': {
                body: feedBody,
                url: 'https://old.example.com/feed',
                redirects: [{ url: 'https://example.com/feed', status: 301 }],
              },
              'https://old.example.com/feed': { body: feedBody },
            }),
            parser: createMockParser(undefined),
            resolveUrlFn: (url, baseUrl) => {
              return resolveUrl(url, baseUrl)?.replace('old.example.com', 'new.example.com')
            },
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should return the redirect target as answered when resolveUrlFn edits its query', async () => {
          const value = 'https://example.com/feed'
          const expected = 'https://example.com/rss?session=1&id=7'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body: feedBody, url: expected },
              [expected]: { body: feedBody },
            }),
            parser: createMockParser(undefined),
            resolveUrlFn: (url, baseUrl) => {
              return resolveUrl(url, baseUrl)?.replace('session=1&', '')
            },
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should pass the redirect target as answered to cleanUrlFn when resolveUrlFn edits its query', async () => {
          const value = 'https://example.com/feed'
          const responseUrl = 'https://example.com/rss?session=1&id=7&utm_source=rss'
          const expected = 'https://example.com/rss?session=1&id=7'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body: feedBody, url: responseUrl },
              [expected]: { body: feedBody },
            }),
            parser: createMockParser(undefined),
            resolveUrlFn: (url, baseUrl) => {
              return resolveUrl(url, baseUrl)?.replace('session=1&', '')
            },
            cleanUrlFn: (url) => url.replace('&utm_source=rss', ''),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should not fetch a rewritten URL resolveUrlFn refuses', async () => {
          const value = 'https://example.com/feed'
          const expected: Array<string> = []
          const fetchedUrls: Array<string> = []
          const rewrite: Rewrite = {
            match: () => true,
            rewrite: () => new URL('https://blocked.example.com/feed'),
          }
          const options = toOptions({
            fetchFn: (url) => {
              fetchedUrls.push(url)

              return createMockFetch({
                'https://blocked.example.com/feed': { body: feedBody },
              })(url)
            },
            parser: createMockParser(undefined),
            resolveUrlFn: refuseBlockedUrl,
            rewrites: [rewrite],
          })

          await findCanonical(value, options)

          expect(fetchedUrls).toEqual(expected)
        })

        it('should skip a probe candidate resolveUrlFn refuses', async () => {
          const value = 'https://example.com/feed'
          const probe: Probe = {
            match: () => true,
            getCandidates: () => ['https://blocked.example.com/feed'],
          }
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body: feedBody },
              'https://blocked.example.com/feed': { body: feedBody },
            }),
            parser: createMockParser(undefined),
            resolveUrlFn: refuseBlockedUrl,
            probes: [probe],
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should skip a tier candidate resolveUrlFn refuses', async () => {
          const value = 'https://www.blocked.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.blocked.example.com/feed': { body: feedBody },
              'https://blocked.example.com/feed': { body: feedBody },
            }),
            parser: createMockParser(undefined),
            resolveUrlFn: (url, baseUrl) => {
              const resolvedUrl = resolveUrl(url, baseUrl)

              return resolvedUrl?.includes('//blocked.') ? undefined : resolvedUrl
            },
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should keep the response URL when resolveUrlFn refuses its cleaned form', async () => {
          const value = 'https://example.com/feed?utm_source=rss'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed?utm_source=rss': { body: feedBody },
              'https://example.com/feed': { body: feedBody },
            }),
            parser: createMockParser(undefined),
            resolveUrlFn: (url, baseUrl) => {
              const resolvedUrl = resolveUrl(url, baseUrl)

              return resolvedUrl === 'https://example.com/feed' ? undefined : resolvedUrl
            },
            cleanUrlFn: (url) => url.replace('?utm_source=rss', ''),
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should skip a tier candidate that redirects to a URL resolveUrlFn refuses', async () => {
          const value = 'https://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/feed': { body: feedBody },
              'https://example.com/feed': {
                body: feedBody,
                url: 'https://blocked.example.com/feed',
                redirects: [{ url: 'https://example.com/feed', status: 301 }],
              },
            }),
            parser: createMockParser(undefined),
            resolveUrlFn: refuseBlockedUrl,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should skip a tier candidate that redirects temporarily to a URL resolveUrlFn refuses', async () => {
          const value = 'https://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/feed': { body: feedBody },
              'https://example.com/feed': {
                body: feedBody,
                url: 'https://blocked.example.com/feed',
                redirects: [{ url: 'https://example.com/feed', status: 302 }],
              },
            }),
            parser: createMockParser(undefined),
            resolveUrlFn: refuseBlockedUrl,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should skip a known URL that redirects to a URL resolveUrlFn refuses', async () => {
          const value = 'https://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/feed': { body: feedBody },
              'https://www.example.com/feed': {
                body: feedBody,
                url: 'https://blocked.example.com/feed',
                redirects: [{ url: 'https://www.example.com/feed', status: 301 }],
              },
            }),
            existsFn: (url) => (url === 'https://www.example.com/feed' ? { id: 42 } : undefined),
            parser: createMockParser(undefined),
            resolveUrlFn: refuseBlockedUrl,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should skip a tier candidate redirected through a URL resolveUrlFn refuses', async () => {
          const value = 'https://www.example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://www.example.com/feed': { body: feedBody },
              'https://example.com/feed': {
                body: feedBody,
                url: 'https://cdn.example.com/feed',
                redirects: [
                  { url: 'https://example.com/feed', status: 301 },
                  { url: 'https://blocked.example.com/feed', status: 302 },
                ],
              },
            }),
            parser: createMockParser(undefined),
            resolveUrlFn: refuseBlockedUrl,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should keep an http URL whose https form ends on a URL resolveUrlFn refuses', async () => {
          const value = 'http://example.com/feed'
          const options = toOptions({
            fetchFn: createMockFetch({
              'http://example.com/feed': { body: feedBody },
              'https://example.com/feed': {
                body: feedBody,
                url: 'http://blocked.example.com/feed',
                redirects: [{ url: 'https://example.com/feed', status: 302 }],
              },
            }),
            parser: createMockParser(undefined),
            resolveUrlFn: refuseBlockedUrl,
          })

          expect(await findCanonical(value, options)).toBe(value)
        })

        it('should use the self URL when resolveUrlFn refuses only its cleaned form', async () => {
          const value = 'https://example.com/main'
          const expected = 'https://example.com/feed?utm_source=rss'
          const options = toOptions({
            fetchFn: createMockFetch({
              'https://example.com/main': { body: feedBody },
              'https://example.com/feed?utm_source=rss': { body: feedBody },
            }),
            parser: createMockParser(expected),
            resolveUrlFn: (url, baseUrl) => {
              const resolvedUrl = resolveUrl(url, baseUrl)

              return resolvedUrl === 'https://example.com/feed' ? undefined : resolvedUrl
            },
            cleanUrlFn: (url) => url.replace('?utm_source=rss', ''),
          })

          expect(await findCanonical(value, options)).toBe(expected)
        })

        it('should not join a self URL refused under xml:base to the response URL', async () => {
          const value = 'https://example.com/feeds/main'
          const expected = ['https://example.com/feeds/main']
          const fetchedUrls: Array<string> = []
          const blockedBody = `
            <?xml version="1.0"?>
            <feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://example.org/blog/">
              <title>Test</title>
              <link rel="self" href="feed.xml"/>
            </feed>
          `
          const options: FindCanonicalOptions = {
            fetchFn: (url) => {
              fetchedUrls.push(url)

              return createMockFetch({ [value]: { body: blockedBody } })(url)
            },
            resolveUrlFn: (url, baseUrl) => {
              const resolvedUrl = resolveUrl(url, baseUrl)

              return resolvedUrl === 'https://example.org/blog/feed.xml' ? undefined : resolvedUrl
            },
            tiers: [],
          }

          await findCanonical(value, options)

          expect(fetchedUrls).toEqual(expected)
        })
      })
    })

    describe('cleanUrlFn', () => {
      // Stand-in for an unwrapping cleaner: returns the URL a click tracker carries in `url`.
      const unwrapTracker = (url: string): string => {
        return new URL(url).searchParams.get('url') ?? url
      }

      it('should fetch the HTTPS form of an HTTP winner that equals the cleaned input URL', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=1'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=1': {
              body,
              url: 'http://example.com/feed?doing_wp_cron=1',
              redirects: [{ url: 'https://example.com/feed?doing_wp_cron=1', status: 302 }],
            },
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('http://example.com/feed'),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should fetch the cleaned input URL the HTTPS form of an HTTP winner redirects to', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=1'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=1': {
              body,
              url: 'http://example.com/feed?doing_wp_cron=1',
              redirects: [{ url: 'https://example.com/feed?doing_wp_cron=1', status: 302 }],
            },
            'http://example.com/rss': { body },
            'https://example.com/rss': {
              body,
              url: 'https://example.com/feed',
              redirects: [{ url: 'https://example.com/rss', status: 301 }],
            },
          }),
          parser: createMockParser('http://example.com/rss'),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not upgrade an HTTP winner to a cleaned input URL that failed', async () => {
        const value = 'https://www.example.com/feed?doing_wp_cron=1'
        const expected = 'http://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed?doing_wp_cron=1': { body },
            'https://example.com/feed': {
              body,
              url: 'http://www.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://www.example.com/feed': { status: 500 },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not upgrade an HTTP winner to a cleaned input URL that redirects to HTTP', async () => {
        const value = 'https://www.example.com/feed?doing_wp_cron=1'
        const expected = 'http://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed?doing_wp_cron=1': { body },
            'https://example.com/feed': {
              body,
              url: 'http://www.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://www.example.com/feed': {
              body,
              url: 'http://www.example.com/feed',
              redirects: [{ url: 'https://www.example.com/feed', status: 308 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not upgrade an HTTP winner to a cleaned URL whose own response ends on HTTP', async () => {
        const value = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'http://example.com/feed/?doing_wp_cron=1',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
            'https://example.com/feed/': { status: 404 },
            'https://example.com/feed/?doing_wp_cron=1': {
              body,
              url: 'https://example.com/feed?doing_wp_cron=1',
              redirects: [{ url: 'https://example.com/feed/?doing_wp_cron=1', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should clean the final URL of an HTTP winner before its HTTPS form is tried', async () => {
        const value = 'http://example.com/rss'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/rss': {
              body,
              url: 'http://example.com/feed?doing_wp_cron=1',
              redirects: [{ url: 'http://example.com/rss', status: 302 }],
            },
            'https://example.com/rss': { status: 404 },
            'https://example.com/feed?doing_wp_cron=1': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the rewritten HTTPS form of the final URL of an HTTP winner when its cleaned form fails', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://new.example.com/feed?doing_wp_cron=1'
        const body = '<feed></feed>'
        const hostRewrite: Rewrite = {
          match: (url) => url.hostname === 'old.example.com',
          rewrite: (url) => {
            url.hostname = 'new.example.com'
            return url
          },
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': {
              body,
              url: 'http://old.example.com/feed?doing_wp_cron=1',
              redirects: [{ url: 'http://example.com/feed', status: 302 }],
            },
            'https://new.example.com/feed?doing_wp_cron=1': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
          rewrites: [hostRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should fetch a cleaned URL once when cleaning only changes the query', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const expected = ['https://example.com/feed?doing_wp_cron=123', 'https://example.com/feed']
        const fetchCalls: Array<string> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': { body: '<feed></feed>' },
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
          onFetch: ({ url }) => {
            fetchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      it('should keep the response URL when its cleaned form answers with an error', async () => {
        const value = 'https://example.com/feed.php?doing_wp_cron=123'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed.php?doing_wp_cron=123': { body: '<feed></feed>' },
            'https://example.com/feed.php': { status: 403 },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
          tiers: [],
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep the cleaned URL when it redirects permanently back to the uncleaned one', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': { body },
            'https://example.com/feed': {
              body,
              url: 'https://example.com/feed?doing_wp_cron=456',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should stop cleaning when two cleaned URLs redirect to each other', async () => {
        const value = 'https://example.com/a'
        const expected = 'https://example.com/b'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/a': {
              body,
              url: 'https://example.com/b?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/a', status: 301 }],
            },
            'https://example.com/b': {
              body,
              url: 'https://example.com/a?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/b', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should stop cleaning when three cleaned URLs redirect in a circle', async () => {
        const value = 'https://example.com/a'
        const expected = 'https://example.com/c'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/a': {
              body,
              url: 'https://example.com/b?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/a', status: 301 }],
            },
            'https://example.com/b': {
              body,
              url: 'https://example.com/c?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/b', status: 301 }],
            },
            'https://example.com/c': {
              body,
              url: 'https://example.com/a?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/c', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should try the next self URL when one repeats a cleaned form that failed', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const expected = 'https://feeds.example.org/blog'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': {
              body,
              headers: new Headers({ link: '<https://example.com/feed>; rel="self"' }),
            },
            'https://feeds.example.org/blog': { body },
          }),
          parser: createMockParser(expected),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not upgrade an http URL to another https URL that was cleaned', async () => {
        const value = 'http://example.com/feed?doing_wp_cron=123'
        const expected = 'http://feeds.example.org/blog'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed?doing_wp_cron=123': { body },
            'https://example.com/feed?doing_wp_cron=123': { body },
            'http://feeds.example.org/blog': { body },
          }),
          parser: createMockParser(expected),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should follow a cleaned URL to a redirect target that a rewrite changes', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = 'https://new.example.com/feed'
        const body = '<feed></feed>'
        const hostRewrite: Rewrite = {
          match: (url) => url.hostname === 'old.example.com',
          rewrite: (url) => {
            url.hostname = 'new.example.com'

            return url
          },
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://old.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://new.example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          rewrites: [hostRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep an https URL when only its cleaned http form serves the feed', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': { body },
            'http://example.com/feed': { body },
          }),
          parser: createMockParser(value),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should upgrade an http redirect target uncleaned when its cleaned form fails over https', async () => {
        const value = 'http://example.com/old'
        const expected = 'https://example.com/feed?utm=1'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/old': {
              body,
              url: 'http://example.com/feed?utm=1',
              redirects: [{ url: 'http://example.com/old', status: 301 }],
            },
            'http://example.com/feed?utm=1': { body },
            'http://example.com/feed': { body },
            'https://example.com/feed?utm=1': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => url.replace('?utm=1', ''),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should upgrade an http URL uncleaned when its cleaned form fails over https', async () => {
        const value = 'http://example.com/feed?doing_wp_cron=123'
        const expected = 'https://example.com/feed?doing_wp_cron=123'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed?doing_wp_cron=123': { body },
            'https://example.com/feed?doing_wp_cron=123': { body },
            'http://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep the cleaned URL when its redirect target undoes a rewrite', async () => {
        const value = 'https://old.example.com/feed?doing_wp_cron=123'
        const expected = 'https://new.example.com/feed'
        const body = '<feed></feed>'
        const hostRewrite: Rewrite = {
          match: (url) => url.hostname === 'old.example.com',
          rewrite: (url) => {
            url.hostname = 'new.example.com'

            return url
          },
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://new.example.com/feed?doing_wp_cron=123': { body },
            'https://new.example.com/feed': {
              body,
              url: 'https://old.example.com/feed',
              redirects: [{ url: 'https://new.example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
          rewrites: [hostRewrite],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a known cleaned URL whose redirect target cleans back to it', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://feeds.example.org/blog'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://feeds.example.org/blog?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
            'https://feeds.example.org/blog': {
              body,
              url: 'https://feeds.example.org/blog?doing_wp_cron=456',
              redirects: [{ url: 'https://feeds.example.org/blog', status: 301 }],
            },
          }),
          existsFn: (url) => (url === expected ? { id: 42 } : undefined),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should stop cleaning when each cleaned URL redirects to a new one', async () => {
        const value = 'https://example.com/feed?page=1'
        const expected = 'https://example.com/feed?page=3'
        const options = toOptions({
          fetchFn: (url) => {
            const page = Number(new URL(url).searchParams.get('page'))
            const redirects = page % 2 === 0 ? [{ url, status: 301 }] : []

            return {
              status: 200,
              url: page % 2 === 0 ? `https://example.com/feed?page=${page + 1}` : url,
              body: '<feed></feed>',
              headers: new Headers(),
              redirects,
            }
          },
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            const cleanedUrl = new URL(url)
            const page = Number(cleanedUrl.searchParams.get('page'))
            cleanedUrl.searchParams.set('page', String(page % 2 === 0 ? page : page + 1))

            return cleanedUrl.href
          },
          tiers: [],
          maxHops: 0,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should fetch the cleaned permanent redirect target of a self URL once', async () => {
        const value = 'https://example.com/feed'
        const expected = [
          'https://example.com/feed',
          'https://example.com/rss',
          'https://example.com/atom',
        ]
        const fetchCalls: Array<string> = []
        const body = '<feed></feed>'
        const mockFetch = createMockFetch({
          'https://example.com/feed': { body },
          'https://example.com/rss': {
            body,
            url: 'https://example.com/atom?doing_wp_cron=1',
            redirects: [{ url: 'https://example.com/rss', status: 301 }],
          },
        })
        const options = toOptions({
          fetchFn: (url) => {
            fetchCalls.push(url)
            return mockFetch(url)
          },
          parser: createMockParser('https://example.com/rss'),
          cleanUrlFn: stripWpCron,
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      it('should keep the response URL when its cleaned form served a different feed', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://example.com/feed?doing_wp_cron=123'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body: '<feed>blog</feed>' },
            'https://example.com/feed': { body: '<feed>shop</feed>' },
            'https://www.example.com/feed': {
              body: '<feed>blog</feed>',
              url: 'https://example.com/feed?doing_wp_cron=123',
              redirects: [{ url: 'https://www.example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep the response URL when its cleaned form serves a different feed', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': { body: '<feed></feed>' },
            'https://example.com/feed': { body: '<feed>other</feed>' },
          }),
          parser: createMockParser('http://example.com/feed?doing_wp_cron=123'),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep the response URL when its cleaned form fails to fetch', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': { body: '<feed></feed>' },
            'https://example.com/feed': { status: 500 },
          }),
          parser: createMockParser('http://example.com/feed?doing_wp_cron=123'),
          cleanUrlFn: stripWpCron,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep the response URL when a probe finds its cleaned form serving a different feed', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const cleanedUrlProbe: Probe = {
          match: () => true,
          getCandidates: () => ['https://example.com/feed'],
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': { body: '<feed></feed>' },
            'https://example.com/feed': { body: '<feed>other</feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: stripWpCron,
          probes: [cleanedUrlProbe],
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep the response URL when a self URL adopted its cleaned form and a probe fails it', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com/new?doing_wp_cron=123'
        const body = '<feed></feed>'
        const cleanedUrlProbe: Probe = {
          match: () => true,
          getCandidates: () => ['https://example.com/new'],
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://example.com/new?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://example.com/new': { body: '<feed>other</feed>' },
          }),
          parser: createMockParser('https://example.com/feed'),
          cleanUrlFn: stripWpCron,
          probes: [cleanedUrlProbe],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep a self URL as the source when a probe fails the cleaned response URL', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const expected = 'https://example.com/self'
        const body = '<feed></feed>'
        const cleanedUrlProbe: Probe = {
          match: () => true,
          getCandidates: () => ['https://example.com/feed'],
        }
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': { body },
            'https://example.com/self': { body },
            'https://example.com/feed': { body: '<feed>other</feed>' },
          }),
          parser: createMockParser('https://example.com/self'),
          cleanUrlFn: stripWpCron,
          probes: [cleanedUrlProbe],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should call onExists for a known response URL when its cleaned form fails', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=123'
        const expected = [{ url: 'https://example.com/feed?doing_wp_cron=123', data: { id: 1 } }]
        const existsCalls: Array<{ url: string; data: unknown }> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=123': { body: '<feed></feed>' },
            'https://example.com/feed': { status: 500 },
          }),
          parser: createMockParser('http://example.com/feed?doing_wp_cron=123'),
          cleanUrlFn: stripWpCron,
          existsFn: (url) => {
            if (url !== 'https://example.com/feed?doing_wp_cron=123') {
              return
            }

            return { id: 1 }
          },
          onExists: ({ url, data }) => {
            existsCalls.push({ url, data })
          },
        })

        await findCanonical(value, options)

        expect(existsCalls).toEqual(expected)
      })

      it('should use an unwrapped URL when it serves the same feed', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should report a verified unwrapped URL through onMatch', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = [
          'https://track.example.org/click?url=https://example.com/feed',
          'https://example.com/feed',
        ]
        const matchCalls: Array<string> = []
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual(expected)
      })

      it('should use the permanent redirect target of an unwrapped URL', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://www.example.com/feed/',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should clean the query of the permanent redirect target of an unwrapped URL', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = 'https://www.example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://www.example.com/feed/?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://www.example.com/feed/': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return stripWpCron(unwrapTracker(url))
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep the query of a permanent redirect target when its cleaned form failed', async () => {
        const value = 'https://www.example.com/rss/'
        const expected = 'https://example.com/rss?doing_wp_cron=123'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/rss/': { body },
            'https://www.example.com/rss': {
              body,
              url: 'https://track.example.org/click?url=https://example.com/feed',
              redirects: [{ url: 'https://www.example.com/rss', status: 301 }],
            },
            'https://example.com/feed': {
              body,
              url: 'https://example.com/rss?doing_wp_cron=123',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return stripWpCron(unwrapTracker(url))
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should unwrap the permanent redirect target of an unwrapped URL', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = 'https://other.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://www.example.com/feed/?url=https://other.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://other.example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should pass the response of an unwrapped URL with its redirect target to onCanonical', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = {
          url: 'https://www.example.com/feed/',
          responseUrl: 'https://www.example.com/feed/',
        }
        const body = '<feed></feed>'
        let canonicalData: { url: string; responseUrl?: string } | undefined
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://www.example.com/feed/',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          onCanonical: ({ url, response }) => {
            canonicalData = { url, responseUrl: response?.url }
          },
        })

        await findCanonical(value, options)

        expect(canonicalData).toEqual(expected)
      })

      it('should report an unwrapped URL that redirects permanently once through onMatch', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = [
          'https://track.example.org/click?url=https://example.com/feed',
          'https://example.com/feed',
        ]
        const matchCalls: Array<string> = []
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://www.example.com/feed/',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          onMatch: ({ url }) => {
            matchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(matchCalls).toEqual(expected)
      })

      it('should keep an unwrapped URL that redirects temporarily', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://www.example.com/feed/',
              redirects: [{ url: 'https://example.com/feed', status: 302 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep the response URL when the unwrapped URL serves a different feed', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': {
              body: '<feed>newsletter</feed>',
            },
            'https://example.com/feed': { body: '<feed>blog</feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should keep the response URL when existsFn returns null for the unwrapped URL', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': {
              body: '<feed>newsletter</feed>',
            },
            'https://example.com/feed': { body: '<feed>blog</feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          existsFn: () => null,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should not return an unwrapped URL that existsFn knows when it serves a different feed', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': {
              body: '<feed>newsletter</feed>',
            },
            'https://example.com/feed': { body: '<feed>blog</feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          existsFn: (url) => {
            if (url !== 'https://example.com/feed') {
              return
            }

            return { id: 1 }
          },
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should not return an unwrapped URL that existsFn knows when it fails to fetch', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': {
              body: '<feed></feed>',
            },
            'https://example.com/feed': { status: 404 },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          existsFn: (url) => {
            if (url !== 'https://example.com/feed') {
              return
            }

            return { id: 1 }
          },
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should fetch an unwrapped URL that existsFn knows once', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = [
          'https://track.example.org/click?url=https://example.com/feed',
          'https://example.com/feed',
        ]
        const fetchCalls: Array<string> = []
        const mockFetch = createMockFetch({
          'https://track.example.org/click?url=https://example.com/feed': {
            body: '<feed></feed>',
          },
          'https://example.com/feed': { body: '<feed></feed>' },
        })
        const options = toOptions({
          fetchFn: (url) => {
            fetchCalls.push(url)
            return mockFetch(url)
          },
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          existsFn: (url) => {
            if (url !== 'https://example.com/feed') {
              return
            }

            return { id: 1 }
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      it('should return an unwrapped URL that existsFn knows over a valid self URL', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/rss': { body },
          }),
          parser: createMockParser('https://example.com/rss'),
          cleanUrlFn: unwrapTracker,
          existsFn: (url) => {
            if (url !== 'https://example.com/feed') {
              return
            }

            return { id: 1 }
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should call onExists once for an unwrapped URL that existsFn knows', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = [{ url: 'https://example.com/feed', data: { id: 1 } }]
        const existsCalls: Array<{ url: string; data: unknown }> = []
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/rss': { body },
          }),
          parser: createMockParser('https://example.com/rss'),
          cleanUrlFn: unwrapTracker,
          existsFn: (url) => {
            if (url !== 'https://example.com/feed') {
              return
            }

            return { id: 1 }
          },
          onExists: ({ url, data }) => {
            existsCalls.push({ url, data })
          },
        })

        await findCanonical(value, options)

        expect(existsCalls).toEqual(expected)
      })

      it('should return the stored https form of an unwrapped http URL', async () => {
        const value = 'https://track.example.org/click?url=http://example.com/feed'
        const expected = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body: '<feed></feed>' },
            'https://track.example.org/click?url=http://example.com/feed': {
              body: '<feed></feed>',
            },
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          existsFn: (url) => {
            if (url !== 'https://example.com/feed') {
              return
            }

            return { id: 1 }
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return a response URL that existsFn knows when the unwrapped URL serves a different feed', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/feed': {
              body: '<feed>newsletter</feed>',
            },
            'https://example.com/feed': { body: '<feed>blog</feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          existsFn: (url) => {
            if (url !== 'https://track.example.org/click?url=https://example.com/feed') {
              return
            }

            return { id: 1 }
          },
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should not fetch a self URL after an unwrapped URL that existsFn knows', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/feed'
        const expected = [
          'https://track.example.org/click?url=https://example.com/feed',
          'https://example.com/feed',
        ]
        const fetchCalls: Array<string> = []
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://track.example.org/click?url=https://example.com/feed': { body },
            'https://example.com/rss': { body },
          }),
          parser: createMockParser('https://example.com/rss'),
          cleanUrlFn: unwrapTracker,
          existsFn: (url) => {
            if (url !== 'https://example.com/feed') {
              return
            }

            return { id: 1 }
          },
          onFetch: ({ url }) => {
            fetchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      it('should return an unwrapped self URL target that existsFn knows', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://www.example.com/blog/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/blog/feed': { body },
            'https://example.com/feed': { body },
            'https://example.com/rss': {
              body,
              url: 'https://track.example.org/click?url=https://www.example.com/blog/feed',
            },
            'https://example.com/blog/feed': { body },
          }),
          parser: createMockParser('https://example.com/rss'),
          cleanUrlFn: unwrapTracker,
          existsFn: (url) => {
            if (url !== 'https://www.example.com/blog/feed') {
              return
            }

            return { id: 1 }
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should call onExists once for an unwrapped self URL target that existsFn knows', async () => {
        const value = 'https://example.com/feed'
        const expected = [{ url: 'https://www.example.com/blog/feed', data: { id: 1 } }]
        const existsCalls: Array<{ url: string; data: unknown }> = []
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/blog/feed': { body },
            'https://example.com/feed': { body },
            'https://example.com/rss': {
              body,
              url: 'https://track.example.org/click?url=https://www.example.com/blog/feed',
            },
          }),
          parser: createMockParser('https://example.com/rss'),
          cleanUrlFn: unwrapTracker,
          existsFn: (url) => {
            if (url !== 'https://www.example.com/blog/feed') {
              return
            }

            return { id: 1 }
          },
          onExists: ({ url, data }) => {
            existsCalls.push({ url, data })
          },
        })

        await findCanonical(value, options)

        expect(existsCalls).toEqual(expected)
      })

      it('should return an unwrapped probe target that existsFn knows', async () => {
        const value = 'https://example.com/?feed=rss2'
        const expected = 'https://www.example.com/blog/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/blog/feed': { body },
            'https://example.com/?feed=rss2': { body },
            'https://example.com/feed': {
              body,
              url: 'https://track.example.org/click?url=https://www.example.com/blog/feed',
            },
            'https://example.com/blog/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          probes: [
            {
              match: (url) => url.searchParams.has('feed'),
              getCandidates: () => ['https://example.com/feed'],
            },
          ],
          existsFn: (url) => {
            if (url !== 'https://www.example.com/blog/feed') {
              return
            }

            return { id: 1 }
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should call onExists once for an unwrapped candidate target that existsFn knows', async () => {
        const value = 'https://www.example.com/feed'
        const expected = [{ url: 'https://example.com/blog/feed', data: { id: 1 } }]
        const existsCalls: Array<{ url: string; data: unknown }> = []
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/blog/feed': { body },
            'https://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://track.example.org/click?url=https://example.com/blog/feed',
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          existsFn: (url) => {
            if (url !== 'https://example.com/blog/feed') {
              return
            }

            return { id: 1 }
          },
          onExists: ({ url, data }) => {
            existsCalls.push({ url, data })
          },
        })

        await findCanonical(value, options)

        expect(existsCalls).toEqual(expected)
      })

      it('should call onExists once for an unwrapped HTTPS upgrade target that existsFn knows', async () => {
        const value = 'http://example.com/feed'
        const expected = [{ url: 'https://example.com/blog/feed', data: { id: 1 } }]
        const existsCalls: Array<{ url: string; data: unknown }> = []
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/blog/feed': { body },
            'http://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://track.example.org/click?url=https://example.com/blog/feed',
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          existsFn: (url) => {
            if (url !== 'https://example.com/blog/feed') {
              return
            }

            return { id: 1 }
          },
          onExists: ({ url, data }) => {
            existsCalls.push({ url, data })
          },
        })

        await findCanonical(value, options)

        expect(existsCalls).toEqual(expected)
      })

      it('should not fetch an unwrapped URL that was the requested URL', async () => {
        const value = 'https://example.com/feed'
        const expected = ['https://example.com/feed']
        const fetchCalls: Array<string> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body: '<feed></feed>',
              url: 'https://track.example.org/click?url=https://example.com/feed',
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
          onFetch: ({ url }) => {
            fetchCalls.push(url)
          },
        })

        await findCanonical(value, options)

        expect(fetchCalls).toEqual(expected)
      })

      it('should return the requested URL when its permanent redirect target unwraps to it', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body: '<feed></feed>',
              url: 'https://track.example.org/click?url=https://example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should skip a candidate that redirects back to a response URL kept unwrapped', async () => {
        const value = 'https://www.track.example.org/click?url=https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.track.example.org/click?url=https://example.com/feed': {
              body: '<feed>newsletter</feed>',
            },
            'https://example.com/feed': { body: '<feed>blog</feed>' },
            'https://track.example.org/click?url=https://example.com/feed': {
              body: '<feed>newsletter</feed>',
              url: 'https://www.track.example.org/click?url=https://example.com/feed',
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: unwrapTracker,
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should report each call cleanUrlFn throws on', async () => {
        const value = 'https://example.com/feed'
        const error = new Error('Cleaner failed')
        const reports: Array<[unknown, ErrorContext]> = []
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: () => {
            throw error
          },
          onError: (error, context) => {
            reports.push([error, context])
          },
        })
        // The response URL is cleaned to see if it is rejected, again when adopted, and again as
        // the final URL of the result.
        const expected: Array<[unknown, ErrorContext]> = [
          [error, { phase: 'cleanUrlFn', url: 'https://example.com/feed' }],
          [error, { phase: 'cleanUrlFn', url: 'https://example.com/feed' }],
          [error, { phase: 'cleanUrlFn', url: 'https://example.com/feed' }],
        ]

        await findCanonical(value, options)

        expect(reports).toEqual(expected)
      })

      it('should keep the URL as it arrived when cleanUrlFn throws', async () => {
        const value = 'https://example.com/feed?doing_wp_cron=1'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed?doing_wp_cron=1': { body: '<feed></feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: () => {
            throw new Error('Cleaner failed')
          },
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should run the response URL and each self URL through cleanUrlFn', async () => {
        const value = 'https://example.com/feed'
        const expected = [
          'https://example.com/feed',
          'https://example.com/feed?cleaned',
          'https://example.com/rss?cleaned',
          'http://example.com/rss?cleaned',
        ]
        const fetchedUrls: Array<string> = []
        const mockFetch = createMockFetch({
          'https://example.com/feed': { body: '<feed></feed>' },
          'https://example.com/feed?cleaned': { body: '<feed></feed>' },
        })
        const options = toOptions({
          fetchFn: (url) => {
            fetchedUrls.push(url)

            return mockFetch(url)
          },
          parser: createMockParser('/rss'),
          cleanUrlFn: (url) => markUrl(url, '?cleaned'),
          tiers: [],
        })
        const canonicalUrl = await findCanonical(value, options)

        expect(canonicalUrl).toBe('https://example.com/feed?cleaned')
        expect(fetchedUrls).toEqual(expected)
      })

      it('should not return a URL cleanUrlFn answers with a control character for', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: () => '\u0000',
        })

        expect(await findCanonical(value, options)).toBeUndefined()
      })

      it('should use the self URL when cleanUrlFn rejects the response URL', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://www.example.com/feed': { body },
          }),
          parser: createMockParser('https://www.example.com/feed'),
          cleanUrlFn: (url) => {
            return url === 'https://example.com/feed' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return undefined when cleanUrlFn rejects every URL serving the feed', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: () => '',
        })

        expect(await findCanonical(value, options)).toBeUndefined()
      })

      it('should not use a permanent redirect target cleanUrlFn rejects', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/old'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/old': { body },
            'https://example.com/old': {
              body,
              url: 'https://example.com/feed',
              redirects: [{ url: 'https://example.com/old', status: 301 }],
            },
            'https://example.com/feed': { body },
            'https://www.example.com/feed': { body },
          }),
          parser: createMockParser('https://www.example.com/feed'),
          cleanUrlFn: (url) => {
            return url === 'https://example.com/feed' ? '' : unwrapTracker(url)
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not return a URL existsFn knows when cleanUrlFn rejects it', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed></feed>' },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: () => '',
          existsFn: (url) => {
            if (url !== 'https://example.com/feed') {
              return
            }

            return { id: 1 }
          },
        })

        expect(await findCanonical(value, options)).toBeUndefined()
      })

      it('should keep the self URL when it redirects to a URL cleanUrlFn rejects', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com/rss'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.com/rss': {
              body,
              url: 'https://example.com/moved',
              redirects: [{ url: 'https://example.com/rss', status: 301 }],
            },
          }),
          parser: createMockParser('https://example.com/rss'),
          cleanUrlFn: (url) => {
            return url === 'https://example.com/moved' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep a candidate that redirects to a URL cleanUrlFn rejects', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://example.com/moved',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url === 'https://example.com/moved' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not return a candidate cleanUrlFn rejects', async () => {
        const value = 'http://www.example.com/feed'
        const expected = 'http://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed': { body },
            'http://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'http://example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return new URL(url).hostname === 'example.com' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep an http URL when cleanUrlFn rejects the https URL its https form redirects to', async () => {
        const value = 'http://example.com/feed/'
        const expected = 'http://example.com/feed/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed/': { body },
            'http://example.com/feed': {
              body,
              url: 'http://example.com/feed/',
              redirects: [{ url: 'http://example.com/feed', status: 301 }],
            },
            'https://example.com/feed': {
              body,
              url: 'https://example.com/feed/',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://example.com/feed/': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url.startsWith('https://') ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the final URL of a temporary redirect when cleanUrlFn rejects the requested URL', async () => {
        const value = 'https://go.example.org/x'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://go.example.org/x': {
              body,
              url: 'https://example.com/feed',
              redirects: [{ url: 'https://go.example.org/x', status: 302 }],
            },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return new URL(url).hostname === 'go.example.org' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should search from the final URL of a temporary redirect when cleanUrlFn rejects the requested URL', async () => {
        const value = 'https://go.example.org/x'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://go.example.org/x': {
              body,
              url: 'https://www.example.com/feed',
              redirects: [{ url: 'https://go.example.org/x', status: 302 }],
            },
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return new URL(url).hostname === 'go.example.org' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the fetched URL when cleanUrlFn rejects its rewritten form', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://old.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://old.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://old.example.com/feed': { body },
            'https://main.example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return new URL(url).hostname === 'main.example.com' ? '' : url
          },
          rewrites: [
            {
              match: (url) => {
                return url.hostname === 'old.example.com'
              },
              rewrite: (url) => {
                return new URL(url.pathname, 'https://main.example.com')
              },
            },
          ],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the http redirect target when cleanUrlFn rejects its https form', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'http://example.com/new'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'http://example.com/new',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'http://example.com/new': { body },
            'https://example.com/new': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return ['https://www.example.com/feed', 'https://example.com/new'].includes(url)
              ? ''
              : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep the cleaned URL when it redirects to a URL cleanUrlFn rejects', async () => {
        const value = 'https://track.example.org/click?url=https://example.com/old'
        const expected = 'https://example.com/old'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://track.example.org/click?url=https://example.com/old': { body },
            'https://example.com/old': {
              body,
              url: 'https://example.com/feed',
              redirects: [{ url: 'https://example.com/old', status: 301 }],
            },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url === 'https://example.com/feed' ? '' : unwrapTracker(url)
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not return the https form existsFn knows when cleanUrlFn rejects it', async () => {
        const value = 'http://example.com/feed'
        const expected = 'http://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url.startsWith('https://') ? '' : url
          },
          existsFn: (url) => {
            if (url !== 'https://example.com/feed') {
              return
            }

            return { id: 1 }
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep the requested URL when it redirects to a URL cleanUrlFn rejects', async () => {
        const value = 'https://go.example.org/x'
        const expected = 'https://go.example.org/x'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://go.example.org/x': {
              body,
              url: 'https://example.com/feed',
              redirects: [{ url: 'https://go.example.org/x', status: 301 }],
            },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return new URL(url).hostname === 'example.com' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use the feed self URL when the header self URL cleans to a URL cleanUrlFn rejects', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://feeds.example.net/f'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              headers: new Headers({
                link: '<https://track.example.org/click?url=https://example.com/feed>; rel="self"',
              }),
            },
            'https://feeds.example.net/f': { body },
          }),
          parser: createMockParser('https://feeds.example.net/f'),
          cleanUrlFn: (url) => {
            return url === 'https://example.com/feed' ? '' : unwrapTracker(url)
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep the https self URL when it redirects to a URL cleanUrlFn rejects', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.org/rss'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.org/rss': {
              body,
              url: 'https://example.org/moved',
              redirects: [{ url: 'https://example.org/rss', status: 301 }],
            },
            'https://example.org/moved': { body },
            'http://example.org/rss': { body },
          }),
          parser: createMockParser('https://example.org/rss'),
          cleanUrlFn: (url) => {
            return url.endsWith('/moved') ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should probe from the final URL when cleanUrlFn rejects the requested URL', async () => {
        const values = ['https://go.example.org/x', 'https://example.com/?feed=rss2']
        const expected = ['https://example.com/feed', 'https://example.com/feed']
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://go.example.org/x': {
              body,
              url: 'https://example.com/?feed=rss2',
              redirects: [{ url: 'https://go.example.org/x', status: 302 }],
            },
            'https://example.com/?feed=rss2': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return new URL(url).hostname === 'go.example.org' ? '' : url
          },
          probes: [
            {
              match: (url) => {
                return url.searchParams.has('feed')
              },
              getCandidates: (url) => {
                return [`${url.origin}/feed`]
              },
            },
          ],
        })
        const results = await Promise.all(values.map((value) => findCanonical(value, options)))

        expect(results).toEqual(expected)
      })

      it('should end on one URL from every entry when cleanUrlFn rejects the rewritten URL', async () => {
        const values = ['https://example.com/feed', 'https://www.example.com/feed']
        const expected = ['https://old.example.com/feed', 'https://old.example.com/feed']
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://old.example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://www.example.com/feed': { body },
            'https://old.example.com/feed': { body },
            'https://main.example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return new URL(url).hostname === 'main.example.com' ? '' : url
          },
          rewrites: [
            {
              match: (url) => {
                return url.hostname === 'old.example.com'
              },
              rewrite: (url) => {
                return new URL(url.pathname, 'https://main.example.com')
              },
            },
          ],
        })
        const results = await Promise.all(values.map((value) => findCanonical(value, options)))

        expect(results).toEqual(expected)
      })

      it('should follow a rejected candidate to the accepted URL it redirects to', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'https://feeds.example.net/f'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://feeds.example.net/f',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://feeds.example.net/f': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return new URL(url).hostname === 'example.com' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep an uncleaned redirect target when cleanUrlFn rejects its cleaned form', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'https://www.example.com/feed?utm=1'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'https://www.example.com/feed?utm=1',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
            'https://www.example.com/feed?utm=1': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url === 'https://www.example.com/feed' ? '' : url.replace('?utm=1', '')
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use an uncleaned self URL when cleanUrlFn rejects its cleaned form', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.org/rss?utm=1'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.org/rss?utm=1': { body },
            'https://example.org/rss': { body },
          }),
          parser: createMockParser('https://example.org/rss?utm=1'),
          cleanUrlFn: (url) => {
            if (['https://example.com/feed', 'https://example.org/rss'].includes(url)) {
              return ''
            }

            return url.replace('?utm=1', '')
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use a URL in the middle of a redirect chain when cleanUrlFn rejects both ends', async () => {
        const value = 'https://go.example.org/x'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://go.example.org/x': {
              body,
              url: 'https://feeds.example.net/f',
              redirects: [
                { url: 'https://go.example.org/x', status: 301 },
                { url: 'https://example.com/feed', status: 301 },
              ],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return new URL(url).hostname !== 'example.com' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return an https URL that ends on http when cleanUrlFn rejects every http URL', async () => {
        const value = 'http://example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': {
              body,
              url: 'http://example.com/feed',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url.startsWith('http://') ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should try the https form without www when cleanUrlFn rejects every other form', async () => {
        const value = 'http://www.example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed': { body },
            'http://example.com/feed': { body },
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url !== 'https://example.com/feed' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not use a URL cleanUrlFn answers with whitespace only', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://www.example.com/feed': { body },
          }),
          parser: createMockParser('https://www.example.com/feed'),
          cleanUrlFn: (url) => {
            return url === 'https://example.com/feed' ? ' ' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not ask cleanUrlFn about its own blank answer', async () => {
        const value = 'https://example.com/feed'
        const cleanCalls: Array<string> = []
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://www.example.com/feed': { body },
          }),
          parser: createMockParser('https://www.example.com/feed'),
          cleanUrlFn: (url) => {
            cleanCalls.push(url)

            return url === 'https://www.example.com/feed' ? '' : url
          },
        })

        await findCanonical(value, options)

        expect(cleanCalls).not.toContain('')
      })

      it('should use the last accepted URL of a redirect chain when cleanUrlFn rejects both ends', async () => {
        const value = 'https://go.example.org/x'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://go.example.org/x': {
              body,
              url: 'https://feeds.example.net/f',
              redirects: [
                { url: 'https://go.example.org/x', status: 301 },
                { url: 'https://example.com/old', status: 301 },
                { url: 'https://example.com/feed', status: 301 },
              ],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return new URL(url).hostname !== 'example.com' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use the redirect target of a rewritten URL cleanUrlFn rejects', async () => {
        const value = 'http://old.example.com/feed'
        const expected = 'https://old.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://old.example.com/feed': {
              body,
              url: 'https://old.example.com/feed',
              redirects: [{ url: 'http://old.example.com/feed', status: 301 }],
            },
            'https://old.example.com/feed': {
              body,
              url: 'https://old.example.com/posts.xml',
              redirects: [{ url: 'https://old.example.com/feed', status: 301 }],
            },
            'https://main.example.com/feed': {
              body,
              url: 'https://old.example.com/feed',
              redirects: [{ url: 'https://main.example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url !== 'http://old.example.com/feed' && url !== 'https://old.example.com/feed'
              ? ''
              : url
          },
          rewrites: [
            {
              match: (url) => {
                return url.hostname === 'old.example.com'
              },
              rewrite: (url) => {
                return new URL(url.pathname, 'https://main.example.com')
              },
            },
          ],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should try the later tiers when cleanUrlFn rejects the URL of the first one', async () => {
        const value = 'https://www.example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url === 'https://www.example.com/feed' ? '' : url
          },
          tiers: [{ stripWww: false }, { stripWww: true }],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should search on from a self URL cleanUrlFn rejects', async () => {
        const value = 'https://feeds.example.net/f'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://feeds.example.net/f': { body },
            'https://www.example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('https://www.example.com/feed'),
          cleanUrlFn: (url) => {
            return url !== 'https://example.com/feed' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should use the feed self URL when the header self URL is a response URL cleanUrlFn rejects', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.org/rss'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              headers: new Headers({ link: '<https://example.com/feed>; rel="self"' }),
            },
            'https://example.org/rss': { body },
          }),
          parser: createMockParser('https://example.org/rss'),
          cleanUrlFn: (url) => {
            return new URL(url).hostname === 'example.com' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return the requested URL over a redirect hop when cleanUrlFn rejects the final URL', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': {
              body,
              url: 'https://feeds.example.net/f',
              redirects: [
                { url: 'https://example.com/feed', status: 301 },
                { url: 'https://hop.example.net/r', status: 301 },
              ],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url === 'https://feeds.example.net/f' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should keep the requested URL when only the http form of a rejected self URL is accepted', async () => {
        const value = 'https://a.example.com/feed'
        const expected = 'https://a.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://a.example.com/feed': { body },
            'https://b.example.com/rss': { body },
            'http://b.example.com/rss': { body },
          }),
          parser: createMockParser('https://b.example.com/rss'),
          cleanUrlFn: (url) => {
            return url === 'https://b.example.com/rss' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return an accepted https URL without hops left when cleanUrlFn rejects every http URL', async () => {
        const value = 'http://example.com/feed?utm=1'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed?utm=1': { body },
            'https://example.com/feed': {
              body,
              url: 'http://example.com/feed?utm=1',
              redirects: [{ url: 'https://example.com/feed', status: 301 }],
            },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url.startsWith('http://') ? '' : url.replace('?utm=1', '')
          },
          maxHops: 0,
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not return a self URL landing on a non-http URL when cleanUrlFn rejects the requested URL', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.org/rss': { body, url: 'ftp://example.org/rss' },
          }),
          parser: createMockParser('https://example.org/rss'),
          cleanUrlFn: (url) => {
            return url === 'https://example.com/feed' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBeUndefined()
      })

      it('should try the https form of an http URL cleanUrlFn rejects', async () => {
        const value = 'http://www.example.com/feed/'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://www.example.com/feed/': { body },
            'http://example.com/feed': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url === 'http://example.com/feed' ? '' : url
          },
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should not look up an empty cleaned URL in existsFn', async () => {
        const value = 'http://example.com/feed'
        const existsCalls: Array<string> = []
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': { status: 500 },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url === 'https://example.com/feed' ? '' : url
          },
          existsFn: (url) => {
            existsCalls.push(url)
          },
        })
        const expected = [
          'http://example.com/feed',
          'https://example.com/feed',
          'https://example.com/feed/',
          'http://example.com/feed/',
          'https://www.example.com/feed',
          'http://www.example.com/feed',
          'https://www.example.com/feed/',
          'http://www.example.com/feed/',
        ]

        await findCanonical(value, options)

        expect(existsCalls).toEqual(expected)
      })

      it('should not look up a whitespace-only cleaned URL in existsFn', async () => {
        const value = 'http://example.com/feed'
        const existsCalls: Array<string> = []
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'http://example.com/feed': { body },
            'https://example.com/feed': { status: 500 },
          }),
          parser: createMockParser(undefined),
          cleanUrlFn: (url) => {
            return url === 'https://example.com/feed' ? ' ' : url
          },
          existsFn: (url) => {
            existsCalls.push(url)
          },
        })
        const expected = [
          'http://example.com/feed',
          'https://example.com/feed',
          'https://example.com/feed/',
          'http://example.com/feed/',
          'https://www.example.com/feed',
          'http://www.example.com/feed',
          'https://www.example.com/feed/',
          'http://www.example.com/feed/',
        ]

        await findCanonical(value, options)

        expect(existsCalls).toEqual(expected)
      })
    })

    describe('defaults', () => {
      const fetchSpy = spyOn(globalThis, 'fetch')

      afterAll(() => fetchSpy.mockRestore())

      it('should use defaultParser and defaultFetch when options are omitted', async () => {
        const value = 'https://example.com/feed'
        const body = `
          <?xml version="1.0"?>
          <rss version="2.0">
            <channel>
              <title>Example</title>
              <link>https://example.com</link>
            </channel>
          </rss>
        `
        // @ts-expect-error: This is for testing purposes.
        fetchSpy.mockImplementation((url: string) => {
          const response = new Response(body)
          Object.defineProperty(response, 'url', { value: url })
          return response
        })

        expect(await findCanonical(value)).toBe(value)
      })
    })
  })

  describe('error handling', () => {
    it('should return undefined when fetch throws', async () => {
      const value = 'https://example.com/feed.xml'
      const options = toOptions({
        parser: createMockParser(undefined),
        fetchFn: () => {
          throw new Error('Network error')
        },
      })

      expect(await findCanonical(value, options)).toBeUndefined()
    })

    it('should return undefined when fetch returns non-2xx', async () => {
      const value = 'https://example.com/feed.xml'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed.xml': { status: 404 },
        }),
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBeUndefined()
    })

    it('should return the input URL when fetch returns headers as a plain object', async () => {
      const value = 'https://example.com/feed'
      const options = toOptions({
        // @ts-expect-error: This is for testing purposes.
        fetchFn: (url) => {
          return { status: 200, url, body: '<feed></feed>', headers: {} }
        },
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(value)
    })

    it('should return the input URL when fetch returns no headers', async () => {
      const value = 'https://example.com/feed'
      const options = toOptions({
        // @ts-expect-error: This is for testing purposes.
        fetchFn: (url) => {
          return { status: 200, url, body: '<feed></feed>' }
        },
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(value)
    })

    it('should return the input URL when fetch returns a header as a list of values', async () => {
      const value = 'https://example.com/feed'
      const options = toOptions({
        // @ts-expect-error: This is for testing purposes.
        fetchFn: (url) => {
          const headers = new Map([['link', ['<https://example.com/feed>; rel="self"']]])

          return { status: 200, url, body: '<feed></feed>', headers }
        },
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(value)
    })

    it('should skip a candidate when fetch resolves to nothing for it', async () => {
      const value = 'https://www.example.com/feed'
      const mockFetch = createMockFetch({
        'https://www.example.com/feed': { body: '<feed></feed>' },
      })
      const options = toOptions({
        // @ts-expect-error: This is for testing purposes.
        fetchFn: (url) => {
          if (url === 'https://example.com/feed') {
            return
          }

          return mockFetch(url)
        },
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(value)
    })

    it('should return undefined when fetch fails due to redirect loop', async () => {
      const value = 'https://example.com/feed'
      const options = toOptions({
        parser: createMockParser(undefined),
        fetchFn: () => {
          throw new Error('Redirect loop detected')
        },
      })

      expect(await findCanonical(value, options)).toBeUndefined()
    })

    it('should return undefined when parser returns undefined', async () => {
      const value = 'https://example.com/feed'
      const body = '<invalid>not a feed</invalid>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': { body },
        }),
        parser: {
          parse: () => undefined,
          getSelfUrl: () => undefined,
          getSignature: () => 'Test',
        },
      })

      expect(await findCanonical(value, options)).toBeUndefined()
    })

    it('should return undefined when parser throws', async () => {
      const value = 'https://example.com/feed'
      const body = '<invalid>not a feed</invalid>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': { body },
        }),
        parser: {
          parse: () => {
            throw new Error('Malformed feed')
          },
          getSelfUrl: () => undefined,
          getSignature: () => 'Test',
        },
      })

      expect(await findCanonical(value, options)).toBeUndefined()
    })

    it('should return undefined when getSelfUrl throws', async () => {
      const value = 'https://example.com/feed'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': { body },
        }),
        parser: {
          parse: (body) => body,
          getSelfUrl: () => {
            throw new Error('Self URL failed')
          },
          getSignature: () => 'Test',
        },
      })

      expect(await findCanonical(value, options)).toBeUndefined()
    })

    it('should keep the response URL when getSignature throws for every candidate', async () => {
      const value = 'https://www.example.com/feed/'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://www.example.com/feed/': { body: '<feed>original</feed>' },
          'https://example.com/feed': { body: '<feed>reordered</feed>' },
        }),
        parser: {
          parse: (body) => body,
          getSelfUrl: () => undefined,
          getSignature: () => {
            throw new Error('Signature failed')
          },
        },
      })

      expect(await findCanonical(value, options)).toBe(value)
    })

    it('should return undefined when existsFn rejects', async () => {
      const value = 'https://www.example.com/feed/'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://www.example.com/feed/': { body },
        }),
        existsFn: () => Promise.reject(new Error('DB connection failed')),
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBeUndefined()
    })

    it('should reject candidate when parser throws on its body', async () => {
      const value = 'https://www.example.com/feed/'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://www.example.com/feed/': { body: '<feed>original</feed>' },
          'https://example.com/feed': { body: '<feed>malformed</feed>' },
        }),
        parser: {
          parse: (body) => {
            if (body === '<feed>malformed</feed>') {
              throw new Error('Malformed feed')
            }

            return body
          },
          getSelfUrl: () => undefined,
          getSignature: () => 'Test',
        },
      })

      expect(await findCanonical(value, options)).toBe(value)
    })

    it('should handle empty tiers array', async () => {
      const value = 'http://www.example.com/feed/'
      const expected = 'https://www.example.com/feed/'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'http://www.example.com/feed/': { body },
          'https://www.example.com/feed/': { body },
        }),
        tiers: [],
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should resolve feed:// input URL', async () => {
      const value = 'feed://example.com/feed'
      const expected = 'https://example.com/feed'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': { body },
        }),
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should fall back to http when https throws for feed:// input URL', async () => {
      const value = 'feed://example.com/feed'
      const expected = 'http://example.com/feed'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: (url: string) => {
          if (url.startsWith('https://')) {
            throw new Error('Connection refused')
          }

          return { status: 200, url, body, headers: new Headers() }
        },
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should fall back to http when https throws for an input URL without a scheme', async () => {
      const value = 'example.com/feed'
      const expected = 'http://example.com/feed'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: (url: string) => {
          if (url.startsWith('https://')) {
            throw new Error('Connection refused')
          }

          return { status: 200, url, body, headers: new Headers() }
        },
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should not fetch https again after falling back to http', async () => {
      const value = 'feed://example.com/feed'
      const body = '<feed></feed>'
      const fetchCalls: Array<string> = []
      const options = toOptions({
        fetchFn: (url: string) => {
          fetchCalls.push(url)

          if (url.startsWith('https://')) {
            throw new Error('Connection refused')
          }

          return { status: 200, url, body, headers: new Headers() }
        },
        parser: createMockParser(undefined),
      })

      await findCanonical(value, options)

      expect(fetchCalls).toEqual(['https://example.com/feed', 'http://example.com/feed'])
    })

    it('should return the https URL that served the http fallback through a 302', async () => {
      const value = 'feed://example.com/feed'
      const expected = 'https://example.com/feed'
      const body = '<feed></feed>'
      const fetchCalls: Array<string> = []
      const options = toOptions({
        fetchFn: (url: string) => {
          fetchCalls.push(url)

          if (url === 'https://example.com/feed' && fetchCalls.length === 1) {
            throw new Error('Connection refused')
          }

          return {
            status: 200,
            url: 'https://example.com/feed',
            body,
            headers: new Headers(),
            redirects: [{ url: 'http://example.com/feed', status: 302 }],
          }
        },
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should not fetch https again when it served the http fallback through a 302', async () => {
      const value = 'feed://example.com/feed'
      const body = '<feed></feed>'
      const fetchCalls: Array<string> = []
      const options = toOptions({
        fetchFn: (url: string) => {
          fetchCalls.push(url)

          if (url === 'https://example.com/feed' && fetchCalls.length === 1) {
            throw new Error('Connection refused')
          }

          return {
            status: 200,
            url: 'https://example.com/feed',
            body,
            headers: new Headers(),
            redirects: [{ url: 'http://example.com/feed', status: 302 }],
          }
        },
        parser: createMockParser(undefined),
      })

      await findCanonical(value, options)

      expect(fetchCalls).toEqual(['https://example.com/feed', 'http://example.com/feed'])
    })

    it('should fall back to http when https returns non-2xx for feed:// input URL', async () => {
      const value = 'feed://example.com/feed'
      const expected = 'http://example.com/feed'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': { status: 404 },
          'http://example.com/feed': { body },
        }),
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should not fetch http when https succeeds for feed:// input URL', async () => {
      const value = 'feed://example.com/feed'
      const body = '<feed></feed>'
      const fetchCalls: Array<string> = []
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': { body },
        }),
        parser: createMockParser(undefined),
        onFetch: ({ url }) => {
          fetchCalls.push(url)
        },
      })

      await findCanonical(value, options)

      expect(fetchCalls).toEqual(['https://example.com/feed'])
    })

    it('should fetch once when a rewrite maps both forms of feed:// input URL to one URL', async () => {
      const value = 'feed://example.com/feed'
      const fetchCalls: Array<string> = []
      const httpsRewrite: Rewrite = {
        match: () => true,
        rewrite: (url) => {
          const rewritten = new URL(url)
          rewritten.protocol = 'https:'

          return rewritten
        },
      }
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': { status: 503 },
        }),
        parser: createMockParser(undefined),
        rewrites: [httpsRewrite],
        onFetch: ({ url }) => {
          fetchCalls.push(url)
        },
      })

      expect(await findCanonical(value, options)).toBeUndefined()
      expect(fetchCalls).toEqual(['https://example.com/feed'])
    })

    it('should not fall back to http when https input URL fails', async () => {
      const value = 'https://example.com/feed'
      const fetchCalls: Array<string> = []
      const options = toOptions({
        fetchFn: (url: string) => {
          fetchCalls.push(url)
          throw new Error('Connection refused')
        },
        parser: createMockParser(undefined),
      })

      await findCanonical(value, options)

      expect(fetchCalls).toEqual(['https://example.com/feed'])
    })

    it('should not fall back to http for feed:https:// input URL', async () => {
      const value = 'feed:https://example.com/feed'
      const fetchCalls: Array<string> = []
      const options = toOptions({
        fetchFn: (url: string) => {
          fetchCalls.push(url)
          throw new Error('Connection refused')
        },
        parser: createMockParser(undefined),
      })

      await findCanonical(value, options)

      expect(fetchCalls).toEqual(['https://example.com/feed'])
    })
  })

  describe('edge cases', () => {
    describe('URL parsing', () => {
      it('should handle IDN/Punycode mismatch between input and self URL', async () => {
        const value = 'https://xn--mnchen-3ya.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://xn--mnchen-3ya.example.com/feed': { body },
          }),
          parser: createMockParser('https://xn--mnchen-3ya.example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should handle self URL on different port', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com:8443/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.com:8443/feed': { body },
          }),
          parser: createMockParser('https://example.com:8443/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should handle IPv6 address URLs', async () => {
        const value = 'https://[2001:db8::1]/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://[2001:db8::1]/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should handle URLs with unusual but valid characters', async () => {
        const value = 'https://example.com/feed%20file.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed%20file.xml': { body },
          }),
          parser: createMockParser('https://example.com/feed%20file.xml'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should reject self URL with javascript: scheme', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('javascript:alert(1)'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should reject self URL with data: scheme', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('data:text/xml,<feed/>'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should handle malformed self URL gracefully', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('not a valid url at all :::'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should use self URL with credentials when it validates', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://user:pass@example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://user:pass@example.com/feed': { body },
          }),
          parser: createMockParser('https://user:pass@example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should resolve relative self URL with path traversal', async () => {
        const value = 'https://example.com/blog/posts/feed.xml'
        const expected = 'https://example.com/feed.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/blog/posts/feed.xml': { body },
            'https://example.com/feed.xml': { body },
          }),
          parser: createMockParser('../../feed.xml'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should lowercase uppercase hostname in input URL', async () => {
        const value = 'https://EXAMPLE.COM/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should lowercase uppercase hostname in self URL', async () => {
        const value = 'https://example.com/feed'
        const expected = 'https://example.com/canonical/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
            'https://example.com/canonical/feed': { body },
          }),
          parser: createMockParser('https://EXAMPLE.COM/canonical/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should normalize mixed case hostname', async () => {
        const value = 'https://Example.COM/feed'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('https://EXAMPLE.COM/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })
    })

    describe('input URL', () => {
      it('should handle bare domain input URL', async () => {
        const value = 'example.com/feed.xml'
        const expected = 'https://example.com/feed.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed.xml': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should handle a bare domain with an empty port before the path', async () => {
        const value = 'www.example.com:/feed'
        const expected = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should handle a bare domain with an empty port and no path', async () => {
        const value = 'www.example.com:'
        const expected = 'https://www.example.com/'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should handle protocol-relative input URL', async () => {
        const value = '//example.com/feed.xml'
        const expected = 'https://example.com/feed.xml'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed.xml': { body },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })

      it('should return undefined for invalid input URL', async () => {
        const value = 'not a url at all :::'
        const fetchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: (url: string) => {
            fetchCalls.push(url)
            return { status: 200, url, body: '<feed/>', headers: new Headers() }
          },
        })

        expect(await findCanonical(value, options)).toBeUndefined()
        expect(fetchCalls).toHaveLength(0)
      })

      it('should return undefined for file:// scheme', async () => {
        const value = 'file:///etc/passwd'
        const fetchCalls: Array<string> = []
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: (url: string) => {
            fetchCalls.push(url)
            return { status: 200, url, body: '<feed/>', headers: new Headers() }
          },
        })

        expect(await findCanonical(value, options)).toBeUndefined()
        expect(fetchCalls).toHaveLength(0)
      })
    })

    describe('response body', () => {
      it('should return undefined for empty body response', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '' },
          }),
          parser: createMockParser(undefined),
        })

        expect(await findCanonical(value, options)).toBeUndefined()
      })

      it('should return undefined for undefined body response', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: async (url: string): Promise<FetchFnResponse> => ({
            status: 200,
            url,
            // @ts-expect-error: This is for testing purposes.
            body: undefined,
            headers: new Headers(),
          }),
        })

        expect(await findCanonical(value, options)).toBeUndefined()
      })

      it('should use response URL when self URL matches exactly', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const fetchCalls: Array<string> = []
        const options = toOptions({
          fetchFn: (url: string) => {
            fetchCalls.push(url)
            return { status: 200, url, body, headers: new Headers() }
          },
          parser: createMockParser('https://example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(value)
        expect(fetchCalls).toEqual(['https://example.com/feed'])
      })

      it('should recognize self URL as canonical form of response URL', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body },
            'https://example.com/feed': { body },
          }),
          parser: createMockParser('https://example.com/feed'),
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })
    })

    describe('self URL validation', () => {
      it('should reject self URL when it returns empty body', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed>content</feed>' },
            'https://example.com/rss.xml': { body: '' },
          }),
          parser: createMockParser('https://example.com/rss.xml'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should reject self URL when both protocols fail to match', async () => {
        const value = 'https://example.com/feed'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://example.com/feed': { body: '<feed>original</feed>' },
            'https://other.example.com/rss': { status: 404 },
            'http://other.example.com/rss': { body: '<feed>different</feed>' },
          }),
          parser: createMockParser('https://other.example.com/rss'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should reject self URL when redirect destination is invalid', async () => {
        const value = 'https://example.com/feed'
        const body = '<feed></feed>'
        const options = toOptions({
          fetchFn: (url: string) => {
            if (url === 'https://example.com/feed') {
              return { status: 200, url, body, headers: new Headers() }
            }
            if (url === 'https://self.example.com/rss') {
              return { status: 200, url: 'file:///invalid', body, headers: new Headers() }
            }
            throw new Error(`Unexpected fetch: ${url}`)
          },
          parser: createMockParser('https://self.example.com/rss'),
        })

        expect(await findCanonical(value, options)).toBe(value)
      })
    })

    describe('candidate comparison', () => {
      it('should return early when existsFn matches non-first candidate', async () => {
        const value = 'https://www.example.com/feed'
        const body = '<feed></feed>'
        const differentBody = '<feed><item>different</item></feed>'
        const options = toOptions({
          parser: createMockParser(undefined),
          fetchFn: (url: string) => {
            if (url === 'https://example.com/feed') {
              return { status: 200, url, body: differentBody, headers: new Headers() }
            }
            return { status: 200, url, body, headers: new Headers() }
          },
          existsFn: (url) => (url === 'https://www.example.com/feed' ? { id: 7 } : undefined),
          tiers: [
            { stripWww: true, stripTrailingSlash: true },
            { stripWww: false, stripTrailingSlash: true },
          ],
        })

        expect(await findCanonical(value, options)).toBe(value)
      })

      it('should skip candidate when parser.parse returns undefined on compared body', async () => {
        const value = 'https://www.example.com/feed/'
        const expected = 'https://www.example.com/feed'
        const validBody = '<feed><valid>true</valid></feed>'
        const unparseable = '<nope>not a feed</nope>'
        const options = toOptions({
          fetchFn: createMockFetch({
            'https://www.example.com/feed/': { body: validBody },
            'https://example.com/feed': { body: unparseable },
            'https://www.example.com/feed': { body: validBody },
          }),
          parser: {
            parse: (body) => {
              if (body.includes('nope')) {
                return
              }
              return body
            },
            getSelfUrl: () => undefined,
            getSignature: (feed) => feed,
          },
          tiers: [
            { stripWww: true, stripTrailingSlash: true },
            { stripWww: false, stripTrailingSlash: true },
          ],
        })

        expect(await findCanonical(value, options)).toBe(expected)
      })
    })

    it('should return the same URL when re-run on its own result', async () => {
      const value = 'http://www.example.com/feed/?utm_source=rss'
      const expected = 'https://example.com/feed'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'http://www.example.com/feed/?utm_source=rss': { body },
          'http://example.com/feed': { body },
          'https://example.com/feed': { body },
        }),
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(expected)
      expect(await findCanonical(expected, options)).toBe(expected)
    })
  })

  describe('URL probes', () => {
    const createProbe = (matchParam: string, candidatePath: string): Probe => ({
      match: (url) => url.searchParams.has(matchParam),
      getCandidates: (url) => {
        const candidate = new URL(url)
        candidate.pathname = candidatePath
        candidate.searchParams.delete(matchParam)
        return [candidate.href]
      },
    })

    it('should use a probe candidate that has whitespace around it', async () => {
      const value = 'https://example.com/?feed=rss2'
      const expected = 'https://example.com/feed'
      const body = '<feed></feed>'
      const paddedProbe: Probe = {
        match: (url) => url.searchParams.has('feed'),
        getCandidates: () => [' https://example.com/feed'],
      }
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/?feed=rss2': { body },
          'https://example.com/feed': { body },
        }),
        parser: createMockParser(undefined),
        probes: [paddedProbe],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should not fetch a probe candidate that is not an HTTP URL', async () => {
      const value = 'https://example.com/?feed=rss2'
      const expected = ['https://example.com/?feed=rss2', 'https://example.com/']
      const fetchCalls: Array<string> = []
      const mockFetch = createMockFetch({
        'https://example.com/?feed=rss2': { body: '<feed></feed>' },
        'ftp://example.com/feed': { body: '<feed></feed>' },
        'https://example.com/': { status: 404 },
      })
      const ftpProbe: Probe = {
        match: (url) => url.searchParams.has('feed'),
        getCandidates: () => ['ftp://example.com/feed'],
      }
      const options = toOptions({
        fetchFn: (url) => {
          fetchCalls.push(url)
          return mockFetch(url)
        },
        parser: createMockParser(undefined),
        probes: [ftpProbe],
      })

      await findCanonical(value, options)

      expect(fetchCalls).toEqual(expected)
    })

    it('should use probe candidate when it returns equivalent content', async () => {
      const value = 'https://example.com/?feed=rss2'
      const expected = 'https://example.com/feed'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/?feed=rss2': { body },
          'https://example.com/feed': { body },
        }),
        parser: createMockParser(undefined),
        probes: [createProbe('feed', '/feed')],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should use probe candidate when its response URL is not http', async () => {
      const value = 'https://example.com/?feed=rss2'
      const expected = 'https://example.com/feed'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/?feed=rss2': { body },
          'https://example.com/feed': { body, url: 'ftp://example.com/feed' },
        }),
        parser: createMockParser(undefined),
        probes: [createProbe('feed', '/feed')],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should keep original URL when probe candidates fail', async () => {
      const value = 'https://example.com/?feed=rss2'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/?feed=rss2': { body },
          'https://example.com/feed': { status: 404 },
        }),
        parser: createMockParser(undefined),
        probes: [createProbe('feed', '/feed')],
      })

      expect(await findCanonical(value, options)).toBe(value)
    })

    it('should reject probe candidate with different content', async () => {
      const value = 'https://example.com/?feed=rss2'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/?feed=rss2': { body: '<feed>original</feed>' },
          'https://example.com/feed': { body: '<feed>different</feed>' },
        }),
        parser: createMockParser(undefined),
        probes: [createProbe('feed', '/feed')],
      })

      expect(await findCanonical(value, options)).toBe(value)
    })

    it('should adopt the target of a probe candidate that redirects permanently', async () => {
      const value = 'https://example.com/?feed=rss2'
      const expected = 'https://example.com/blog/feed'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/?feed=rss2': { body },
          'https://example.com/feed': {
            body,
            url: 'https://example.com/blog/feed',
            redirects: [{ url: 'https://example.com/feed', status: 301 }],
          },
        }),
        parser: createMockParser(undefined),
        probes: [createProbe('feed', '/feed')],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should probe a winner found after cleanUrlFn rejected the start', async () => {
      const value = 'https://www.example.com/blog'
      const expected = 'https://example.com/feed'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://www.example.com/blog': { body: '<feed></feed>' },
          'https://www.example.com/?feed=rss2': { body: '<feed></feed>' },
          'https://example.com/blog': { status: 404 },
          'https://example.com/?feed=rss2': { body: '<feed></feed>' },
          'https://example.com/feed': { body: '<feed></feed>' },
        }),
        cleanUrlFn: (url) => (url.includes('://www.') ? '' : url),
        probes: [wordpressProbe],
        parser: createMockParser('https://www.example.com/?feed=rss2'),
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should keep the winner when cleanUrlFn rejects its probe candidate', async () => {
      const value = 'https://www.example.com/?feed=rss2'
      const expected = 'https://example.com/?feed=rss2'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://www.example.com/?feed=rss2': { body: '<feed></feed>' },
          'https://www.example.com/feed': { status: 404 },
          'https://www.example.com/feed/': { status: 404 },
          'https://example.com/?feed=rss2': { body: '<feed></feed>' },
          'https://example.com/feed': { body: '<feed></feed>' },
        }),
        cleanUrlFn: (url) => (url.endsWith('/feed') ? '' : url),
        probes: [wordpressProbe],
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should probe a URL a probe made that another probe matches', async () => {
      const value = 'https://example.com/?format=rss'
      const expected = 'https://example.com/feed.xml'
      const extensionProbe: Probe = {
        match: (url) => url.pathname.endsWith('.rss'),
        getCandidates: (url) => [url.href.replace('.rss', '.xml')],
      }
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/?format=rss': { body: '<feed></feed>' },
          'https://example.com/feed.rss': { body: '<feed></feed>' },
          'https://example.com/feed.xml': { body: '<feed></feed>' },
        }),
        probes: [createProbe('format', '/feed.rss'), extensionProbe],
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should return a probe candidate of the winning URL that existsFn knows', async () => {
      const value = 'https://www.example.com/?feed=rss2'
      const expected = 'https://example.com/feed'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://www.example.com/?feed=rss2': { body: '<feed></feed>' },
          'https://www.example.com/feed': { status: 404 },
          'https://www.example.com/feed/': { status: 404 },
          'https://example.com/?feed=rss2': { body: '<feed></feed>' },
          'https://example.com/feed': { body: '<feed></feed>' },
        }),
        existsFn: (url) => (url === 'https://example.com/feed' ? { id: 1 } : undefined),
        probes: [wordpressProbe],
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should clean the probe candidate that replaces the winning URL', async () => {
      const value = 'https://www.example.com/?format=rss'
      const expected = 'https://example.com/feed'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://www.example.com/?format=rss': { body: '<feed></feed>' },
          'https://www.example.com/feed/': { status: 404 },
          'https://example.com/?format=rss': { body: '<feed></feed>' },
          'https://example.com/feed/': { body: '<feed></feed>' },
          'https://example.com/feed': { body: '<feed></feed>' },
        }),
        probes: [createProbe('format', '/feed/')],
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should keep a winning URL that existsFn knows over its probe candidate', async () => {
      const value = 'https://www.example.com/Blog?format=rss'
      const expected = 'https://example.com/blog?format=rss'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://www.example.com/Blog?format=rss': { body: '<feed></feed>' },
          'https://www.example.com/feed': { status: 404 },
          'https://example.com/blog?format=rss': { body: '<feed></feed>' },
          'https://example.com/feed': { body: '<feed></feed>' },
        }),
        existsFn: (url) => (url === 'https://example.com/blog?format=rss' ? { id: 1 } : undefined),
        probes: [createProbe('format', '/feed')],
        parser: createMockParser(undefined),
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should try probe candidates in order', async () => {
      const value = 'https://example.com/?feed=atom'
      const expected = 'https://example.com/feed'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/?feed=atom': { body },
          'https://example.com/feed/atom': { status: 404 },
          'https://example.com/feed': { body },
        }),
        parser: createMockParser(undefined),
        probes: [
          {
            match: (url) => url.searchParams.has('feed'),
            getCandidates: (url) => {
              const first = new URL(url)
              first.pathname = '/feed/atom'
              first.searchParams.delete('feed')

              const second = new URL(url)
              second.pathname = '/feed'
              second.searchParams.delete('feed')

              return [first.href, second.href]
            },
          },
        ],
      })

      expect(await findCanonical(value, options)).toBe(expected)
    })

    it('should skip probes that do not match', async () => {
      const value = 'https://example.com/feed'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/feed': { body },
        }),
        parser: createMockParser(undefined),
        probes: [createProbe('feed', '/feed')],
      })

      expect(await findCanonical(value, options)).toBe(value)
    })

    it('should return undefined when onMatch throws for probe candidate', async () => {
      const value = 'https://example.com/?feed=rss2'
      const body = '<feed></feed>'
      const options = toOptions({
        fetchFn: createMockFetch({
          'https://example.com/?feed=rss2': { body },
          'https://example.com/feed': { body },
        }),
        onMatch: ({ url }) => {
          if (url === 'https://example.com/feed') {
            throw new Error('Callback failed')
          }
        },
        parser: createMockParser(undefined),
        probes: [createProbe('feed', '/feed')],
      })
      expect(await findCanonical(value, options)).toBeUndefined()
    })
  })
})
