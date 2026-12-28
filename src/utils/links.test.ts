import { describe, expect, it } from 'bun:test'
import { getLinkHeaderSelfUrl } from './links.js'

describe('getLinkHeaderSelfUrl', () => {
  it('should return target of self link', () => {
    const value = '<https://example.com/feed.xml>; rel="self"'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should return self link among several links', () => {
    const value =
      '<https://hub.example.com/>; rel="hub", <https://example.com/feed.xml>; rel="self"'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should read unquoted rel', () => {
    const value = '<https://example.com/feed.xml>; rel=self'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should read self among several space-separated rel types', () => {
    const value = '<https://example.com/feed.xml>; rel="alternate self"'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should match rel case-insensitively', () => {
    const value = '<https://example.com/feed.xml>; REL="Self"'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should match rel in IANA IRI form', () => {
    const value =
      '<https://example.com/feed.xml>; rel="http://www.iana.org/assignments/relation/self"'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should keep comma inside target', () => {
    const value = '<https://example.com/feed?tags=a,b>; rel="self"'
    const expected = 'https://example.com/feed?tags=a,b'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should skip comma inside quoted parameter', () => {
    const value = '<https://example.com/feed.xml>; title="News, daily"; rel="self"'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should ignore rel inside quoted parameter', () => {
    const value =
      '<https://example.com/atom.xml>; title="News; rel=self daily"; rel="alternate", <https://example.com/feed.xml>; rel="self"'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should ignore rel inside quoted parameter with escaped quotes', () => {
    const value =
      '<https://example.com/atom.xml>; title="News \\"; rel=self \\""; rel="alternate", <https://example.com/feed.xml>; rel="self"'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should skip link without rel before self link', () => {
    const value =
      '<https://example.com/style.css>; type="text/css", <https://example.com/feed.xml>; rel="self"'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should return self link after a link whose parameter has no value', () => {
    const value =
      '<https://example.com/a.js>; rel=preload; crossorigin, <https://example.com/feed.xml>; rel=self'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should return self link when its rel has only a closing quote', () => {
    const value = '<https://example.com/feed.xml>; rel=self"'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should return the link beside the rel when the comma between two links is missing', () => {
    const value = '<https://hub.example.com/> <https://example.com/feed.xml>; rel="self"'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should skip self link with empty target', () => {
    const value = '<>; rel="self", <https://example.com/feed.xml>; rel="self"'
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should return relative target as is', () => {
    const value = '</feed.xml>; rel="self"'
    const expected = '/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should handle a long run of parameters in linear time', () => {
    const value = `<https://example.com/feed.xml>${'; title="News'.repeat(20000)}`

    expect(getLinkHeaderSelfUrl(value)).toBeUndefined()
  })

  it('should handle a long run of whitespace in linear time', () => {
    const value = `<https://example.com/feed.xml>; rel="self"${' '.repeat(200_000)}x`
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should return self link followed by a run of whitespace', () => {
    const value = `<https://example.com/feed.xml>; rel="self"${' '.repeat(100)}; title="News"`
    const expected = 'https://example.com/feed.xml'

    expect(getLinkHeaderSelfUrl(value)).toBe(expected)
  })

  it('should return undefined when no link has rel self', () => {
    const value = '<https://hub.example.com/>; rel="hub"'

    expect(getLinkHeaderSelfUrl(value)).toBeUndefined()
  })

  it('should not match rel type that only contains self', () => {
    const value = '<https://example.com/feed.xml>; rel="selfish"'

    expect(getLinkHeaderSelfUrl(value)).toBeUndefined()
  })

  it('should return undefined for missing header', () => {
    expect(getLinkHeaderSelfUrl(null)).toBeUndefined()
  })
})
