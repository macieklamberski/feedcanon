import { describe, expect, it } from 'bun:test'
import { createSignature, neutralizeUrls } from './signatures.js'

describe('createSignature', () => {
  it('should create JSON signature from object', () => {
    const value = {
      title: 'Test',
      link: 'https://example.com',
    }
    const expected = JSON.stringify({ title: 'Test', link: 'https://example.com' })

    expect(createSignature(value, [])).toBe(expected)
  })

  it('should neutralize single field', () => {
    const value = {
      title: 'Test',
      link: 'https://example.com',
      generator: 'WordPress',
    }
    const expected = JSON.stringify({ title: 'Test', link: 'https://example.com' })

    expect(createSignature(value, [[value, 'generator']])).toBe(expected)
  })

  it('should neutralize multiple fields', () => {
    const value = {
      title: 'Test',
      link: 'https://example.com',
      generator: 'WordPress',
      pubDate: '2024-01-01',
    }
    const exclusions: Array<[object, string]> = [
      [value, 'generator'],
      [value, 'pubDate'],
    ]
    const expected = JSON.stringify({ title: 'Test', link: 'https://example.com' })

    expect(createSignature(value, exclusions)).toBe(expected)
  })

  it('should restore original values after creating signature', () => {
    const value = {
      title: 'Test',
      link: 'https://example.com',
      generator: 'WordPress',
    }
    const expected = {
      title: 'Test',
      link: 'https://example.com',
      generator: 'WordPress',
    }

    createSignature(value, [[value, 'generator']])

    expect(value).toEqual(expected)
  })

  it('should handle nested objects', () => {
    const value = {
      title: 'Test',
      meta: { author: 'John', date: '2024-01-01' },
    }
    const expected = JSON.stringify({ title: 'Test' })

    expect(createSignature(value, [[value, 'meta']])).toBe(expected)
  })

  it('should handle arrays', () => {
    const value = {
      title: 'Test',
      items: [1, 2, 3],
    }
    const expected = JSON.stringify({ title: 'Test' })

    expect(createSignature(value, [[value, 'items']])).toBe(expected)
  })

  it('should handle undefined fields', () => {
    const value: Record<string, unknown> = { title: 'Test', link: undefined }
    const expected = JSON.stringify({ title: 'Test' })

    expect(createSignature(value, [[value, 'link']])).toBe(expected)
  })

  it('should handle field missing from object', () => {
    const value: Record<string, unknown> = { title: 'Test' }
    const expected = JSON.stringify({ title: 'Test' })

    expect(createSignature(value, [[value, 'link']])).toBe(expected)
  })

  it('should omit null fields from signature', () => {
    const value: Record<string, unknown> = { title: 'Test', link: null }
    const expected = JSON.stringify({ title: 'Test' })

    expect(createSignature(value, [[value, 'link']])).toBe(expected)
  })

  it('should handle empty object', () => {
    const value = {}
    const expected = JSON.stringify({})

    expect(createSignature(value, [])).toBe(expected)
  })

  it('should omit only top-level fields, not same-named nested keys', () => {
    const value = {
      link: 'https://example.com/feed',
      items: [{ link: 'https://example.com/post' }],
    }
    const expected = JSON.stringify({ items: [{ link: 'https://example.com/post' }] })

    expect(createSignature(value, [[value, 'link']])).toBe(expected)
  })

  it('should omit a key on a nested object', () => {
    const value = {
      title: 'Test',
      dc: { creator: 'John', dates: ['2024-01-01'] },
    }
    const expected = JSON.stringify({ title: 'Test', dc: { creator: 'John' } })

    expect(createSignature(value, [[value.dc, 'dates']])).toBe(expected)
  })

  it('should omit a key only on the given array element', () => {
    const value = {
      links: [
        { rel: 'self', href: 'https://example.com/feed' },
        { rel: 'alternate', href: 'https://example.com/' },
      ],
    }
    const expected = JSON.stringify({
      links: [{ rel: 'self' }, { rel: 'alternate', href: 'https://example.com/' }],
    })

    expect(createSignature(value, [[value.links[0], 'href']])).toBe(expected)
  })

  it('should ignore an exclusion whose object is undefined', () => {
    const value = { title: 'Test' }
    const expected = JSON.stringify({ title: 'Test' })

    expect(createSignature(value, [[undefined, 'title']])).toBe(expected)
  })

  it('should leave the object intact when serialization throws', () => {
    // BigInt is not serializable, so JSON.stringify throws.
    const value: Record<string, unknown> = { title: 'Test', big: 1n }
    const throwing = () => createSignature(value, [[value, 'title']])

    expect(throwing).toThrow()
    expect(value.title).toBe('Test')
    expect(value.big).toBe(1n)
  })
})

describe('neutralizeUrls', () => {
  describe('kept host', () => {
    it('should keep the host and drop the scheme', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'http://example.com/post/1' })
      const expected = JSON.stringify({ link: '//example.com/post/1' })

      expect(neutralizeUrls(value, urls, true)).toBe(expected)
    })

    it('should keep the host without www', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://www.example.com/post/1' })
      const expected = JSON.stringify({ link: '//example.com/post/1' })

      expect(neutralizeUrls(value, urls, true)).toBe(expected)
    })

    it('should keep the host and drop the trailing slash', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://example.com/post/1/' })
      const expected = JSON.stringify({ link: '//example.com/post/1' })

      expect(neutralizeUrls(value, urls, true)).toBe(expected)
    })

    it('should keep the host in lowercase', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://EXAMPLE.COM/post/1' })
      const expected = JSON.stringify({ link: '//example.com/post/1' })

      expect(neutralizeUrls(value, urls, true)).toBe(expected)
    })

    it('should keep different hosts apart', () => {
      const urls = ['https://example.com/feed', 'https://example.org/feed']
      const value = JSON.stringify({
        links: ['https://example.com/post', 'https://example.org/post'],
      })
      const expected = JSON.stringify({ links: ['//example.com/post', '//example.org/post'] })

      expect(neutralizeUrls(value, urls, true)).toBe(expected)
    })
  })

  describe('same-domain normalization', () => {
    it('should normalize https same-domain URL to root-relative path', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://example.com/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize http same-domain URL to root-relative path', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'http://example.com/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize www same-domain URL to root-relative path', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://www.example.com/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize same-domain URL when feed URL has www', () => {
      const urls = ['https://www.example.com/feed']
      const value = JSON.stringify({ link: 'https://example.com/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should handle multiple same-domain URLs in signature', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({
        a: 'https://example.com/post/1',
        b: 'https://example.com/post/2',
      })
      const expected = JSON.stringify({ a: '/post/1', b: '/post/2' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize bare https same-domain to root', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ href: 'https://example.com' })
      const expected = JSON.stringify({ href: '/' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize bare http same-domain to root', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ href: 'http://example.com' })
      const expected = JSON.stringify({ href: '/' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize bare www same-domain to root', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ href: 'https://www.example.com' })
      const expected = JSON.stringify({ href: '/' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize same-domain URLs in query parameters', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({
        link: 'https://tracker.com/click?url=https://example.com/post',
      })
      const expected = JSON.stringify({ link: '//tracker.com/click?url=/post' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should handle mixed same-domain and external URLs', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({
        internal: 'https://example.com/post',
        external: 'https://other.com/path',
      })
      const expected = JSON.stringify({ internal: '/post', external: '//other.com/path' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should handle feed from subdomain normalizing its own URLs', () => {
      const urls = ['https://blog.example.com/feed']
      const value = JSON.stringify({ link: 'https://blog.example.com/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not normalize parent domain URLs when feed is on subdomain', () => {
      const urls = ['https://blog.example.com/feed']
      const value = JSON.stringify({ link: 'https://example.com/main' })
      const expected = JSON.stringify({ link: '//example.com/main' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize URLs when feed URL has port', () => {
      const urls = ['https://example.com:8080/feed']
      const value = JSON.stringify({ link: 'https://example.com:8080/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not normalize different port URLs when feed URL has port', () => {
      const urls = ['https://example.com:8080/feed']
      const value = JSON.stringify({ link: 'https://example.com:3000/post/1' })
      const expected = JSON.stringify({ link: '//example.com:3000/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not normalize portless URLs when feed URL has port', () => {
      const urls = ['https://example.com:8080/feed']
      const value = JSON.stringify({ link: 'https://example.com/post/1' })
      const expected = JSON.stringify({ link: '//example.com/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should handle same-domain URLs in JSON arrays', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify(['https://example.com/a', 'https://example.com/b'])
      const expected = JSON.stringify(['/a', '/b'])

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should preserve path case when normalizing domain', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://example.com/Path/To/Page' })
      const expected = JSON.stringify({ link: '/Path/To/Page' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should keep a same-domain URL nested in the query of a neutralized URL', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://example.com/a?u=https://example.com/b' })
      const expected = JSON.stringify({ link: '/a?u=//example.com/b' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })
  })

  describe('trailing slash normalization', () => {
    it('should strip trailing slash from https URL before quote', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://external.com/path/' })
      const expected = JSON.stringify({ link: '//external.com/path' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should strip trailing slash from root-relative path before quote', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: '/path/' })
      const expected = JSON.stringify({ link: '/path' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should preserve root "/" path', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: '/' })

      expect(neutralizeUrls(value, urls)).toBe(value)
    })

    it('should strip trailing slash from deep path', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: '/a/b/c/d/' })
      const expected = JSON.stringify({ link: '/a/b/c/d' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should strip trailing slash before query from https URL', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://external.com/path/?page=2' })
      const expected = JSON.stringify({ link: '//external.com/path?page=2' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should strip trailing slash before query from root-relative path', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: '/path/?page=2' })
      const expected = JSON.stringify({ link: '/path?page=2' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should handle query string with multiple parameters', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: '/feed/json/?paged=2&format=json' })
      const expected = JSON.stringify({ link: '/feed/json?paged=2&format=json' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize same-domain URL and strip trailing slash', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://example.com/post/1/' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize same-domain URL with query and strip trailing slash', () => {
      const urls = ['https://example.com/rss']
      const value = JSON.stringify({ link: 'https://example.com/feed/?page=2' })
      const expected = JSON.stringify({ link: '/feed?page=2' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not strip trailing slash before fragment', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://external.com/path/#section' })
      const expected = JSON.stringify({ link: '//external.com/path/#section' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should strip trailing slash before query even with fragment', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://external.com/path/?page=1#section' })
      const expected = JSON.stringify({ link: '//external.com/path?page=1#section' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should only strip last trailing slash (multiple slashes)', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://external.com/path//' })
      const expected = JSON.stringify({ link: '//external.com/path/' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should strip trailing slash from http URL', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'http://external.com/path/' })
      const expected = JSON.stringify({ link: '//external.com/path' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })
  })

  describe('security edge cases', () => {
    it('should not match domain suffix attack (example.com.evil.com)', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://example.com.evil.com/post/1' })
      const expected = JSON.stringify({ link: '//example.com.evil.com/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not normalize URLs with ports', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://example.com:8080/post/1' })
      const expected = JSON.stringify({ link: '//example.com:8080/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not match subdomains of feed domain', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://api.example.com/post/1' })
      const expected = JSON.stringify({ link: '//api.example.com/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not match similar domain with different prefix (notexample.com)', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://notexample.com/post/1' })
      const expected = JSON.stringify({ link: '//notexample.com/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should handle domain with hyphen correctly', () => {
      const urls = ['https://my-example.com/feed']
      const value = JSON.stringify({ link: 'https://my-example.com/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not match partial domain (example vs example.com)', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://example/post/1' })
      const expected = JSON.stringify({ link: '//example/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not match www variant of suffix attack (www.example.com.evil.com)', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://www.example.com.evil.com/post/1' })
      const expected = JSON.stringify({ link: '//www.example.com.evil.com/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })
  })

  describe('other hosts', () => {
    it('should drop the scheme of an http URL on another host', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'http://external.com/post/1' })
      const expected = JSON.stringify({ link: '//external.com/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should drop the scheme of a URL on another host when hosts are kept', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'http://external.com/post/1' })
      const expected = JSON.stringify({ link: '//external.com/post/1' })

      expect(neutralizeUrls(value, urls, true)).toBe(expected)
    })

    it('should drop an uppercase scheme on another host', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'HTTP://external.com/post/1' })
      const expected = JSON.stringify({ link: '//external.com/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should keep www on another host', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'http://www.external.com/post/1' })
      const expected = JSON.stringify({ link: '//www.external.com/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })
  })

  describe('preservation cases', () => {
    it('should preserve the host and path of external domain URLs', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://external.com/post/1' })
      const expected = JSON.stringify({ link: '//external.com/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should preserve the host of bare external domain URLs', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ href: 'https://external.com' })
      const expected = JSON.stringify({ href: '//external.com' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize own-host URLs embedded in text', () => {
      // Preserving these would make a feed templating its own www vs non-www host
      // into prose produce different signatures, so they are neutralized too.
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ description: 'Visit https://example.com for more' })
      const expected = JSON.stringify({ description: 'Visit / for more' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize a bare own-host domain followed by a space', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ text: 'Check https://example.com now' })
      const expected = JSON.stringify({ text: 'Check / now' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize own-host URLs carrying authentication', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://user:pass@example.com/path' })
      const expected = JSON.stringify({ link: '/path' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should end the URL token at unicode whitespace', () => {
      // fromCharCode because a literal invisible character gets mangled by tooling.
      const noBreakSpace = String.fromCharCode(0x00a0)
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ text: `see https://example.com/post/1${noBreakSpace}next` })
      const expected = JSON.stringify({ text: 'see /post/1\u00a0next' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should keep non-whitespace invisible characters inside the URL token', () => {
      // fromCharCode because a literal invisible character gets mangled by tooling.
      // A zero-width space is not regex whitespace, so it stays inside the URL.
      const zeroWidthSpace = String.fromCharCode(0x200b)
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ text: `see https://example.com/post/1${zeroWidthSpace}next` })
      const expected = JSON.stringify({ text: 'see /post/1%E2%80%8Bnext' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })
  })

  describe('error handling', () => {
    it('should return original signature for invalid URL', () => {
      const urls = ['not-a-valid-url']
      const value = JSON.stringify({ title: 'Test' })

      expect(neutralizeUrls(value, urls)).toBe(value)
    })

    it('should handle empty signature', () => {
      const urls = ['https://example.com/feed']
      const value = ''

      expect(neutralizeUrls(value, urls)).toBe(value)
    })

    it('should handle signature with no URLs', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ title: 'Hello', count: 42 })

      expect(neutralizeUrls(value, urls)).toBe(value)
    })

    it('should drop a scheme without a host', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ title: 'see https:// here' })
      const expected = JSON.stringify({ title: 'see // here' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })
  })

  describe('multiple URLs', () => {
    it('should normalize URLs from multiple hosts', () => {
      const urls = ['https://example.com/feed', 'https://cdn.example.org/assets']
      const value = JSON.stringify({
        a: 'https://example.com/post',
        b: 'https://cdn.example.org/img',
      })
      const expected = JSON.stringify({ a: '/post', b: '/img' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize URLs when one host is content host and one is feed host', () => {
      const urls = ['https://feeds.feedburner.com/Example', 'https://example.com']
      const value = JSON.stringify({ link: 'https://example.com/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should handle empty urls array', () => {
      const value = JSON.stringify({ link: 'https://example.com/post' })

      expect(neutralizeUrls(value, [])).toBe(value)
    })

    it('should ignore invalid URLs and normalize using valid ones', () => {
      const urls = ['not-a-valid-url', 'https://example.com/feed']
      const value = JSON.stringify({ link: 'https://example.com/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })
  })

  describe('protocol-relative URLs', () => {
    it('should normalize protocol-relative URLs', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: '//example.com/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize protocol-relative URLs in HTML attributes', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ content: '<img src=//example.com/image.png>' })
      const expected = JSON.stringify({ content: '<img src=/image.png>' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize URLs on the host of a protocol-relative site URL', () => {
      const urls = ['https://feeds.example.org/feed', '//example.com/']
      const value = JSON.stringify({ link: 'https://example.com/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize URLs on the host of a scheme-less site URL', () => {
      const urls = ['https://feeds.example.org/feed', 'example.com']
      const value = JSON.stringify({ link: 'https://example.com/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not treat doubled slash in path as protocol-relative URL', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://example.org/archive//example.com/post' })
      const expected = JSON.stringify({ link: '//example.org/archive//example.com/post' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not treat other schemes as protocol-relative URL', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'ftp://example.com/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(value)
    })
  })

  describe('letter case', () => {
    it('should normalize uppercase protocol URLs', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'HTTPS://EXAMPLE.COM/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize uppercase domain URLs', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'https://EXAMPLE.COM/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })
  })

  describe('JSON-escaped quotes in HTML content', () => {
    it('should normalize URLs followed by escaped quotes in JSON', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ description: '<a href="https://example.com">link</a>' })
      const expected = JSON.stringify({ description: '<a href="/">link</a>' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize URLs with path followed by escaped quotes', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ description: '<a href="https://example.com/post/1">link</a>' })
      const expected = JSON.stringify({ description: '<a href="/post/1">link</a>' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize http URLs followed by escaped quotes', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ description: '<a href="http://example.com/post">link</a>' })
      const expected = JSON.stringify({ description: '<a href="/post">link</a>' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize www URLs followed by escaped quotes', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({
        description: '<a href="https://www.example.com/post">link</a>',
      })
      const expected = JSON.stringify({ description: '<a href="/post">link</a>' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize multiple URLs with escaped quotes in same content', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({
        description: `
          <a href="https://example.com/a">A</a>
          and
          <a href="https://example.com/b">B</a>
        `,
      })
      const expected = JSON.stringify({
        description: `
          <a href="/a">A</a>
          and
          <a href="/b">B</a>
        `,
      })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should handle mixed regular and escaped quotes', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({
        link: 'https://example.com/post',
        description: '<a href="https://example.com/other">',
      })
      const expected = JSON.stringify({
        link: '/post',
        description: '<a href="/other">',
      })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should strip trailing slash from same-domain URL before escaped quote', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ description: '<a href="https://example.com/post/">' })
      const expected = JSON.stringify({ description: '<a href="/post">' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize same-domain URL when host is uppercased in the body', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({ link: 'http://EXAMPLE.COM/post/1' })
      const expected = JSON.stringify({ link: '/post/1' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })
  })

  describe('regex injection', () => {
    it('should not backtrack catastrophically on a host with regex metacharacters', () => {
      // The host comes from feed content. Interpolated into a pattern, `(a+)+` would be a ReDoS.
      const urls = ['http://(a+)+x.com/feed']
      const value = `"https://${'a'.repeat(40)}!"`
      const expected = '"//aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!"'

      const result = neutralizeUrls(value, urls)

      // The literal `(a+)+x.com` host is not present in the body, so only the scheme goes.
      expect(result).toBe(expected)
    })

    it('should neutralize a host containing regex metacharacters literally', () => {
      const urls = ['http://a+b.example.com/feed']
      const value = JSON.stringify({ link: 'https://a+b.example.com/post' })
      const expected = JSON.stringify({ link: '/post' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })
  })

  describe('percent-encoded URLs', () => {
    it('should normalize an encoded same-domain URL inside a share link', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({
        description: 'https://share.example.org/share?url=http%3A%2F%2Fexample.com%2Fpost',
      })
      const expected = JSON.stringify({ description: '//share.example.org/share?url=/post' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should normalize an encoded URL with lowercase escapes', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({
        description: 'https://share.example.org/share?url=https%3a%2f%2fexample.com%2fpost',
      })
      const expected = JSON.stringify({ description: '//share.example.org/share?url=/post' })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should end an encoded URL at the next ampersand', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({
        description: 'https://share.example.org/share?url=http%3A%2F%2Fexample.com%2Fpost&text=Hi',
      })
      const expected = JSON.stringify({
        description: '//share.example.org/share?url=/post&text=Hi',
      })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should keep the host of an encoded external domain URL', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({
        description: 'https://share.example.org/share?url=http%3A%2F%2Fexample.net%2Fpost',
      })
      const expected = JSON.stringify({
        description: '//share.example.org/share?url=//example.net/post',
      })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize an encoded same-domain URL around a malformed escape', () => {
      const urls = ['https://example.com/feed']
      const value = JSON.stringify({
        description: 'https://share.example.org/share?url=http%3A%2F%2Fexample.com%2Fpost%ZZ',
      })
      const expected = JSON.stringify({
        description: '//share.example.org/share?url=/post%ZZ',
      })

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize an encoded same-domain URL holding a non-UTF-8 escape', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=http%3A%2F%2Fwww.example.com%2Fcaf%E9'
      const expected = 'u=/caf%E9'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize an encoded URL with an uppercase scheme', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=HTTPS%3A%2F%2Fexample.com%2Fpost'
      const expected = 'u=/post'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize an encoded URL with a www host', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=http%3A%2F%2Fwww.example.com%2Fpost'
      const expected = 'u=/post'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize an encoded URL with an encoded query', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=http%3A%2F%2Fexample.com%2Fpost%3Fp%3D1'
      const expected = 'u=/post?p=1'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize an encoded URL with an encoded fragment', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=http%3A%2F%2Fexample.com%2Fpost%23top'
      const expected = 'u=/post#top'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize an encoded URL with the root path', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=http%3A%2F%2Fexample.com%2F'
      const expected = 'u=/'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize an encoded URL with only a host', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=http%3A%2F%2Fexample.com'
      const expected = 'u=/'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize an encoded URL with a trailing slash', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=http%3A%2F%2Fexample.com%2Fpost%2F'
      const expected = 'u=/post'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize two encoded URLs in one text', () => {
      const urls = ['https://example.com/feed']
      const value = 'a=http%3A%2F%2Fexample.com%2Fa b=https%3A%2F%2Fexample.com%2Fb'
      const expected = 'a=/a b=/b'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should end an encoded URL at a JSON-escaped quote', () => {
      const urls = ['https://example.com/feed']
      const value = '"href":"https://s.example.org/share?u=http%3A%2F%2Fexample.com%2Fpost\\"'
      const expected = '"href":"//s.example.org/share?u=/post\\"'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize an encoded URL at the end of the text', () => {
      const urls = ['https://example.com/feed']
      const value = 'http%3A%2F%2Fexample.com%2Fpost'
      const expected = '/post'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize an encoded URL with an IDN host', () => {
      const urls = ['https://bücher.example/feed']
      const value = 'u=http%3A%2F%2Fb%C3%BCcher.example%2Fpost'
      const expected = 'u=/post'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should neutralize an own URL inside an encoded foreign URL', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=http%3A%2F%2Fexample.org%2F%3Fu%3Dhttp%3A%2F%2Fexample.com%2Fpost'
      const expected = 'u=//example.org/?u=/post'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should end an encoded URL at a decoded space', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=http%3A%2F%2Fexample.com%2Fa%20b'
      const expected = 'u=/a b'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not neutralize an encoded URL with a lookalike host', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=http%3A%2F%2Fexample.com.example.org%2Fpost'
      const expected = 'u=//example.com.example.org/post'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should not neutralize an encoded URL with a different port', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=http%3A%2F%2Fexample.com%3A8080%2Fpost'
      const expected = 'u=//example.com:8080/post'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })

    it('should preserve an encoded URL with a non-http scheme', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=ftp%3A%2F%2Fexample.com%2Fpost'

      expect(neutralizeUrls(value, urls)).toBe(value)
    })

    it('should preserve an encoded protocol-relative URL', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=%2F%2Fexample.com%2Fpost'

      expect(neutralizeUrls(value, urls)).toBe(value)
    })

    it('should preserve a double-encoded URL', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=http%253A%252F%252Fexample.com%252Fpost'

      expect(neutralizeUrls(value, urls)).toBe(value)
    })

    it('should drop an encoded scheme with no host', () => {
      const urls = ['https://example.com/feed']
      const value = 'u=https%3A%2F%2F'
      const expected = 'u=//'

      expect(neutralizeUrls(value, urls)).toBe(expected)
    })
  })

  describe('pathological input', () => {
    it('should finish quickly on a long run of slashes', () => {
      const urls = ['https://example.com/feed']
      const value = '/'.repeat(200_000)

      expect(neutralizeUrls(value, urls)).toBe(value)
    })

    it('should finish quickly on many protocol-relative prefixes in one token', () => {
      const urls = ['https://example.com/feed']
      const value = '//-'.repeat(70_000)

      expect(neutralizeUrls(value, urls)).toBe(value)
    })

    it('should finish quickly on many percent-encoded schemes in one token', () => {
      const urls = ['https://example.com/feed']
      const value = 'http%3A%2F%2F'.repeat(15_400)

      expect(neutralizeUrls(value, urls)).toBe('//'.repeat(15_400))
    })

    it('should finish quickly on many schemes of other hosts', () => {
      const urls = ['https://example.com/feed']
      const value = 'http://a '.repeat(200_000)

      expect(neutralizeUrls(value, urls)).toBe('//a '.repeat(200_000))
    })

    it('should finish quickly on many schemes with no slashes', () => {
      const urls = ['https://example.com/feed']
      const value = 'http:'.repeat(200_000)

      expect(neutralizeUrls(value, urls)).toBe(value)
    })
  })
})
