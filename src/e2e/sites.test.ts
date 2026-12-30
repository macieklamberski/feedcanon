import { describe, expect, it } from 'bun:test'
import * as fc from 'fast-check'
import { findCanonical } from '../canonical.js'
import { wordpressProbe } from '../probes/wordpress.js'
import type { FindCanonicalOptions } from '../types.js'
import { runOptions } from './constants.js'
import {
  cleanUrlFn,
  composeFetch,
  composeRewrite,
  isSameForm,
  isServedDirectly,
  type Site,
  siteEntries,
} from './generators.js'

// Turns a hook off, as leaving out repairUrlFn runs the default one.
const keepUrl = (url: string): string => url

// Runs a search on a site where existsFn knows the given URLs.
const find = async (site: Site, url: string, knownUrls: Array<string> = []): Promise<string> => {
  const { isRepaired, isRewritten, isProbed, isCleaned, minItems } = site.hooks
  const options: FindCanonicalOptions = {
    fetchFn: composeFetch(site),
    repairUrlFn: isRepaired ? undefined : keepUrl,
    cleanUrlFn: isCleaned ? cleanUrlFn : undefined,
    existsFn: (url) => (knownUrls.includes(url) ? { url } : undefined),
    rewrites: isRewritten ? [composeRewrite(site)] : [],
    probes: isProbed ? [wordpressProbe] : [],
    minItems,
    maxHops: 1000, // A search that passes maxHops ends early
  }

  return `${await findCanonical(url, options)}`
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
    const property = fc.property(siteEntries, async ({ site, entryUrl, relatedUrls }) => {
      const canonicalUrl = await find(site, entryUrl)
      const cleanedUrl = site.hooks.isCleaned ? cleanUrlFn(canonicalUrl) : canonicalUrl

      expect(cleanedUrl !== canonicalUrl && relatedUrls.includes(cleanedUrl)).toBe(false)
    })

    await fc.assert(property, runOptions)
  })

  it('should return a stored URL when a form of the entered one or its end is stored', async () => {
    const property = fc.property(siteEntries, async (entry) => {
      const { site, entryUrl, promisedUrls, unrelatedUrls } = entry

      fc.pre(promisedUrls.length > 0)

      const knownUrls = [...promisedUrls, ...unrelatedUrls]
      const foundUrl = await find(site, entryUrl, knownUrls)

      expect(promisedUrls).toContain(foundUrl)
      expect(await find(site, `${entryUrl}#top`, knownUrls)).toBe(foundUrl)
    })

    await fc.assert(property, runOptions)
  })

  it('should return a stored URL when it is a form of the canonical URL', async () => {
    const property = fc.property(siteEntries, async (entry) => {
      const { site, entryUrl, relatedUrls, unrelatedUrls } = entry
      const canonicalUrl = await find(site, entryUrl)
      const storedUrl = `${relatedUrls.find((url) => isSameForm(url, canonicalUrl))}`

      expect(await find(site, entryUrl, [storedUrl, ...unrelatedUrls])).toBe(storedUrl)
    })

    await fc.assert(property, runOptions)
  })

  it('should return the stored URL or the canonical one when any URL is stored', async () => {
    const property = fc.property(siteEntries, async (entry) => {
      const { site, entryUrl, relatedUrls, unrelatedUrls } = entry
      const [storedUrl] = relatedUrls
      const foundUrl = await find(site, entryUrl, [storedUrl, ...unrelatedUrls])

      expect([storedUrl, await find(site, entryUrl)]).toContain(foundUrl)
    })

    await fc.assert(property, runOptions)
  })

  // Left out: a stored URL that redirects permanently. It is returned as a form of the canonical
  // URL, but skipped when it is the entered one. Left out too: one that a rewrite turns into a
  // URL that serves no feed, since the rewritten URL is the one fetched.
  it('should return a found URL unchanged once it is stored', async () => {
    const property = fc.property(siteEntries, async (entry) => {
      const { site, entryUrl, relatedUrls, unrelatedUrls } = entry
      const knownUrls = [relatedUrls[0], ...unrelatedUrls]
      const foundUrl = await find(site, entryUrl, knownUrls)

      fc.pre(isServedDirectly(site, foundUrl) && (await find(site, foundUrl)) !== 'undefined')

      expect(await find(site, foundUrl, [...knownUrls, foundUrl])).toBe(foundUrl)
    })

    await fc.assert(property, runOptions)
  })
})
