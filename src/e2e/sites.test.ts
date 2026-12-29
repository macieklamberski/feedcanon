import { describe, expect, it } from 'bun:test'
import * as fc from 'fast-check'
import { findCanonical } from '../canonical.js'
import { wordpressProbe } from '../probes/wordpress.js'
import { runOptions } from './constants.js'
import { composeFetch, type Site, siteEntries } from './generators.js'

// A search that passes maxHops ends early, and the sites chain up to four redirects per URL.
const maxHops = 1000

const find = async (site: Site, url: string): Promise<string> => {
  const fetchFn = composeFetch(site)

  return `${await findCanonical(url, { fetchFn, maxHops, probes: [wordpressProbe] })}`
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
      const response = await composeFetch(site)(await find(site, entryUrl))

      expect(response.status).toBe(200)
      expect(response.body).toContain(`<title>${feed}</title>`)
    })

    await fc.assert(property, runOptions)
  })
})
