import { describe, expect, it } from 'bun:test'
import { sleep } from 'trousse'
import type { Probe, Rewrite } from '../types.js'
import { applyProbes, applyRewrites } from './urls.js'

describe('applyRewrites', () => {
  const createRewrite = (matchHostname: string, newHostname: string): Rewrite => {
    return {
      match: (url) => {
        return url.hostname === matchHostname
      },
      rewrite: (url) => {
        const rewritten = new URL(url.href)
        rewritten.hostname = newHostname
        return rewritten
      },
    }
  }

  it('should apply matching rewrite', () => {
    const value = 'https://old.example.com/feed'
    const rewrites = [createRewrite('old.example.com', 'new.example.com')]
    const expected = 'https://new.example.com/feed'

    expect(applyRewrites(value, rewrites)).toBe(expected)
  })

  it('should apply first matching rewrite when multiple match', () => {
    const value = 'https://multi.example.com/feed'
    const rewrites = [
      createRewrite('multi.example.com', 'first.example.com'),
      createRewrite('multi.example.com', 'second.example.com'),
    ]
    const expected = 'https://first.example.com/feed'

    expect(applyRewrites(value, rewrites)).toBe(expected)
  })

  it('should return original URL when no rewrite matches', () => {
    const value = 'https://example.com/feed'
    const rewrites = [createRewrite('other.example.com', 'new.example.com')]

    expect(applyRewrites(value, rewrites)).toBe(value)
  })

  it('should return original URL when rewrites array is empty', () => {
    const value = 'https://example.com/feed'
    const rewrites: Array<Rewrite> = []

    expect(applyRewrites(value, rewrites)).toBe(value)
  })

  it('should return original string for invalid URL', () => {
    const value = 'not a valid url'
    const rewrites = [createRewrite('example.com', 'new.example.com')]

    expect(applyRewrites(value, rewrites)).toBe(value)
  })

  it('should return original URL when match() throws', () => {
    const value = 'https://example.com/feed'
    const rewrites: Array<Rewrite> = [
      {
        match: () => {
          throw new Error('Match failed')
        },
        rewrite: (url) => url,
      },
    ]

    expect(applyRewrites(value, rewrites)).toBe(value)
  })

  it('should return the parsed URL when rewrite() throws', () => {
    const value = 'HTTPS://Example.COM/feed'
    const rewrites: Array<Rewrite> = [
      {
        match: () => true,
        rewrite: () => {
          throw new Error('Rewrite failed')
        },
      },
    ]
    const expected = 'https://example.com/feed'

    expect(applyRewrites(value, rewrites)).toBe(expected)
  })

  it('should return original URL when rewrite() throws', () => {
    const value = 'https://example.com/feed'
    const rewrites: Array<Rewrite> = [
      {
        match: () => true,
        rewrite: () => {
          throw new Error('Rewrite failed')
        },
      },
    ]

    expect(applyRewrites(value, rewrites)).toBe(value)
  })
})

describe('applyProbes', () => {
  const createProbe = (matchQuery: string, candidatePath: string): Probe => {
    return {
      match: (url) => {
        return url.searchParams.has(matchQuery)
      },
      getCandidates: (url) => {
        const candidate = new URL(url.href)
        candidate.pathname = candidatePath
        candidate.searchParams.delete(matchQuery)
        return [candidate.href]
      },
    }
  }

  it('should return first working candidate', async () => {
    const value = 'https://example.com/?feed=rss2'
    const probes = [createProbe('feed', '/feed')]
    const testCandidate = (url: string) => {
      if (url === 'https://example.com/feed') {
        return url
      }
    }
    const expected = 'https://example.com/feed'

    expect(await applyProbes(value, probes, testCandidate)).toBe(expected)
  })

  it('should return undefined when no candidate works', async () => {
    const value = 'https://example.com/?feed=rss2'
    const probes = [createProbe('feed', '/feed')]
    const testCandidate = () => undefined

    expect(await applyProbes(value, probes, testCandidate)).toBeUndefined()
  })

  it('should return undefined when no probe matches', async () => {
    const value = 'https://example.com/feed'
    const probes = [createProbe('feed', '/feed')]
    const testCandidate = () => {
      throw new Error('Should not be called')
    }

    expect(await applyProbes(value, probes, testCandidate)).toBeUndefined()
  })

  it('should return undefined when probes array is empty', async () => {
    const value = 'https://example.com/?feed=rss2'
    const probes: Array<Probe> = []
    const testCandidate = () => {
      throw new Error('Should not be called')
    }

    expect(await applyProbes(value, probes, testCandidate)).toBeUndefined()
  })

  it('should return undefined for invalid URL', async () => {
    const value = 'not a valid url'
    const probes = [createProbe('feed', '/feed')]
    const testCandidate = () => {
      throw new Error('Should not be called')
    }

    expect(await applyProbes(value, probes, testCandidate)).toBeUndefined()
  })

  it('should try candidates in order and use first working one', async () => {
    const value = 'https://example.com/?feed=atom'
    const probes: Array<Probe> = [
      {
        match: (url) => url.searchParams.has('feed'),
        getCandidates: (url) => {
          const first = new URL(url.href)
          first.pathname = '/feed/atom'
          first.searchParams.delete('feed')

          const second = new URL(url.href)
          second.pathname = '/feed'
          second.searchParams.delete('feed')

          return [first.href, second.href]
        },
      },
    ]
    const testCandidate = (url: string) => {
      if (url === 'https://example.com/feed') {
        return url
      }
    }
    const expected = 'https://example.com/feed'

    expect(await applyProbes(value, probes, testCandidate)).toBe(expected)
  })

  it('should only try first matching probe', async () => {
    const value = 'https://example.com/?feed=rss2'
    let secondProbeCalled = false
    const probes: Array<Probe> = [
      {
        match: (url) => url.searchParams.has('feed'),
        getCandidates: () => [],
      },
      {
        match: (url) => url.searchParams.has('feed'),
        getCandidates: () => {
          secondProbeCalled = true
          return []
        },
      },
    ]
    const testCandidate = () => undefined

    expect(await applyProbes(value, probes, testCandidate)).toBeUndefined()
    expect(secondProbeCalled).toBe(false)
  })

  it('should propagate testCandidate errors', () => {
    const value = 'https://example.com/?feed=rss2'
    const probes = [createProbe('feed', '/feed')]
    const testCandidate = () => {
      throw new Error('Callback failed')
    }
    const throwing = () => applyProbes(value, probes, testCandidate)

    expect(throwing()).rejects.toThrow('Callback failed')
  })

  it('should try second probe when first does not match', async () => {
    const value = 'https://example.com/?feed=rss2'
    const probes: Array<Probe> = [
      {
        match: (url) => url.searchParams.has('format'),
        getCandidates: () => {
          throw new Error('Should not be called')
        },
      },
      createProbe('feed', '/feed'),
    ]
    const testCandidate = (url: string) => {
      if (url === 'https://example.com/feed') {
        return url
      }
    }
    const expected = 'https://example.com/feed'

    expect(await applyProbes(value, probes, testCandidate)).toBe(expected)
  })

  it('should await async testCandidate results', async () => {
    const value = 'https://example.com/?feed=rss2'
    const probes = [createProbe('feed', '/feed')]
    const testCandidate = async (url: string) => {
      await sleep(1)

      if (url === 'https://example.com/feed') {
        return url
      }
    }
    const expected = 'https://example.com/feed'

    expect(await applyProbes(value, probes, testCandidate)).toBe(expected)
  })

  it('should return undefined when getCandidates throws', async () => {
    const value = 'https://example.com/?feed=rss2'
    const probes: Array<Probe> = [
      {
        match: (url) => url.searchParams.has('feed'),
        getCandidates: () => {
          throw new Error('Candidates failed')
        },
      },
    ]
    const testCandidate = () => {
      throw new Error('Should not be called')
    }

    expect(await applyProbes(value, probes, testCandidate)).toBeUndefined()
  })
})
