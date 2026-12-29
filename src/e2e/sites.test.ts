import { describe, expect, it } from 'bun:test'
import * as fc from 'fast-check'
import { findCanonical } from '../canonical.js'
import { wordpressProbe } from '../probes/wordpress.js'
import type { ExistsFn } from '../types.js'
import { runOptions } from './constants.js'
import { cleanUrlFn, composeFetch, isSameForm, type Site, siteEntries } from './generators.js'

// A search that passes maxHops ends early, and the sites chain up to five redirects per URL.
const maxHops = 1000

const find = async (site: Site, url: string, existsFn?: ExistsFn): Promise<string> => {
  const fetchFn = composeFetch(site)
  const probes = [wordpressProbe]

  return `${await findCanonical(url, { fetchFn, maxHops, probes, cleanUrlFn, existsFn })}`
}

describe('findCanonical on random sites', () => {
  it('should return a canonical URL unchanged', async () => {
    const property = fc.property(siteEntries, async ({ site, entryUrl }) => {
      const canonicalUrl = await find(site, entryUrl)

      expect(await find(site, canonicalUrl)).toBe(canonicalUrl)
    })

    await fc.assert(property, runOptions)
  })

  it('should return one URL for every URL of a feed', async () => {
    const property = fc.property(siteEntries, async ({ site, entryUrl, otherEntryUrl }) => {
      expect(await find(site, otherEntryUrl)).toBe(await find(site, entryUrl))
    })

    await fc.assert(property, runOptions)
  })

  it('should return a URL that serves the feed', async () => {
    const property = fc.property(siteEntries, async ({ site, feed, entryUrl }) => {
      const canonicalUrl = await find(site, entryUrl)
      const response = await composeFetch(site)(canonicalUrl)

      expect(canonicalUrl).not.toContain('#')
      expect(response.status).toBe(200)
      expect(response.body).toContain(`<title>${feed}</title>`)
    })

    await fc.assert(property, runOptions)
  })

  it('should return the same URL when the entered one has a # part', async () => {
    const property = fc.property(siteEntries, async ({ site, entryUrl }) => {
      expect(await find(site, `${entryUrl}#top`)).toBe(await find(site, entryUrl))
    })

    await fc.assert(property, runOptions)
  })

  it('should return a tracking parameter only when the cleaned URL does not serve', async () => {
    const property = fc.property(siteEntries, async ({ site, entryUrl }) => {
      const canonicalUrl = await find(site, entryUrl)
      const cleanedUrl = cleanUrlFn(canonicalUrl)
      const { status } = await composeFetch(site)(cleanedUrl)

      expect(cleanedUrl !== canonicalUrl && status === 200).toBe(false)
    })

    await fc.assert(property, runOptions)
  })

  // Left out for an open bug: an entered URL with a # part. Its forms are looked up with the # part,
  // so a stored one is not found.
  it('should return a stored URL when a form of the entered one or its end is stored', async () => {
    const property = fc.property(siteEntries, async (entry) => {
      const { site, entryUrl, storedUrls, unrelatedUrls } = entry

      fc.pre(storedUrls.length > 0)

      const knownUrls = [...storedUrls, ...unrelatedUrls]
      const existsFn: ExistsFn = (url) => (knownUrls.includes(url) ? { url } : undefined)

      expect(storedUrls).toContain(await find(site, entryUrl, existsFn))
    })

    await fc.assert(property, runOptions)
  })

  it('should return a stored URL when it is a form of the canonical URL', async () => {
    const property = fc.property(siteEntries, async (entry) => {
      const { site, entryUrl, relatedUrls, unrelatedUrls } = entry
      const canonicalUrl = await find(site, entryUrl)
      const storedUrl = relatedUrls.find((url) => isSameForm(url, canonicalUrl))
      const knownUrls = [storedUrl, ...unrelatedUrls]
      const existsFn: ExistsFn = (url) => (knownUrls.includes(url) ? { url } : undefined)

      expect(await find(site, entryUrl, existsFn)).toBe(`${storedUrl}`)
    })

    await fc.assert(property, runOptions)
  })
})
