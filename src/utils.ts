import LinkHeader from 'http-link-header'
import type { MaybePromise } from 'trousse'
import { addMissingScheme, decodePercent, isAnyOf, parseUrl, stripWww, trimString } from 'trousse'
import type { ErrorContext, OnErrorFn, Probe, Rewrite } from './types.js'

export const applyRewrites = (
  url: string,
  rewrites: Array<Rewrite>,
  onError?: (error: unknown) => void,
): string => {
  let parsed = parseUrl(url)

  if (!parsed) {
    return url
  }

  try {
    for (const rewrite of rewrites) {
      if (rewrite.match(parsed)) {
        parsed = rewrite.rewrite(parsed)
        break
      }
    }

    return parsed.href
  } catch (error) {
    onError?.(error)

    return url
  }
}

// Apply URL probes, testing each candidate via callback.
// Returns what the callback returned for the first working candidate, or undefined if none work.
export const applyProbes = async <T>(
  url: string,
  probes: Array<Probe>,
  testCandidate: (url: string) => MaybePromise<T | undefined>,
  onError?: (error: unknown) => void,
): Promise<T | undefined> => {
  const parsed = parseUrl(url)
  let candidates: Array<string>

  if (!parsed) {
    return
  }

  // Only probe errors are swallowed. Errors from testCandidate carry the caller's callbacks.
  try {
    // First matching probe wins.
    const probe = probes.find((probe) => probe.match(parsed))
    candidates = probe ? probe.getCandidates(parsed) : []
  } catch (error) {
    onError?.(error)

    return
  }

  for (const candidate of candidates) {
    const result = await testCandidate(candidate)

    if (result) {
      return result
    }
  }
}

// A registered relation name equals its IANA IRI form (RFC 4287 §4.2.7.2) and compares
// case-insensitively (RFC 8288 §2.1.1).
export const isRelation = (rel: string, name: string): boolean => {
  return isAnyOf(rel, name) || rel === `http://www.iana.org/assignments/relation/${name}`
}

const whitespaceRunRegex = /\s{2,}/g

// The target of the first link in a Link header whose rel includes "self".
// See: https://www.rfc-editor.org/rfc/rfc8288#section-3.
export const getLinkHeaderSelfUrl = (header: string | null): string | undefined => {
  if (!header) {
    return
  }

  try {
    // The package trims in quadratic time, so a long run of whitespace is collapsed first.
    const collapsedHeader = header.replace(whitespaceRunRegex, ' ')

    for (const ref of LinkHeader.parse(collapsedHeader).refs) {
      const target = trimString(ref.uri)

      // An empty reference names the response URL itself, which is already matched.
      if (!target) {
        continue
      }

      // A link without a rel parameter has none, whatever the package's types say.
      if (!ref.rel) {
        continue
      }

      if (isRelation(ref.rel, 'self')) {
        return target
      }
    }
  } catch {}
}

export const createSignature = (
  object: object,
  exclusions: Array<[holder: object | undefined, key: string]>,
): string => {
  // `this` is the holder of each property, so a pair omits the key only on its own object, never a
  // same-named key elsewhere. Nothing is mutated, so the input stays intact even if serialization
  // throws.
  return JSON.stringify(object, function (this: unknown, key, value) {
    const isExcluded = exclusions.some(([holder, excludedKey]) => {
      return holder === this && excludedKey === key
    })

    return isExcluded ? undefined : value
  })
}

// Static, so no ReDoS risk. A URL token runs to the next quote, whitespace, angle bracket, backslash
// or `}`. A `//` after a word character is a doubled slash in a path, and after a colon another
// scheme, so neither starts a protocol-relative URL.
const urlSchemeRegex = /(?:https?:|(?<![\w:]))\/\//gi
const urlDelimiterRegex = /[\s"'<>\\}]/g
// The authority runs to the first `/`, `?` or `#`, and the match keeps that character so the parser
// cannot trim a trailing control character the full token would reject. After an explicit scheme
// the parser skips any further slashes before the host.
const relativeAuthorityRegex = /[^/?#\s"'<>\\}]*[/?#]?/y
const schemeAuthorityRegex = /\/*[^/?#\s"'<>\\}]*[/?#]?/y
// Strips a trailing slash from any URL or root-relative path before a quote or query. Static and
// linear (the prior ReDoS lived only in the per-host pattern, now removed).
const trailingSlashRegex = /("(?:https?:\/\/|\/)[^"]+)\/([?"])/g
// A percent-encoded URL sits in a query, so it also ends at the next `&`.
const encodedUrlRegex = /https?%3A%2F%2F[^\s"'<>\\&]*/gi

// Decoding every encoded URL, own or foreign, is safe: the output only feeds signature comparison,
// and both copies of a feed get the same treatment.
const decodeEncodedUrls = (text: string): string => {
  return text.replace(encodedUrlRegex, (url) => decodePercent(url))
}

const neutralizeHost = (url: string): string | undefined => {
  const host = parseUrl(addMissingScheme(url))?.host

  if (!host) {
    return
  }

  return stripWww(host).toLowerCase()
}

// Rewrites each URL on the hosts of the given URLs to one form, so content differing only in
// scheme, www, trailing slash or host casing produces identical output. The host is dropped,
// leaving a root-relative URL, unless isHostKept is set.
export const neutralizeUrls = (text: string, urls: Array<string>, isHostKept = false): string => {
  // Each URL is located by scanning for the scheme and parsed with the URL API for host
  // comparison, so a feed-supplied host is never interpolated into a pattern.
  const hosts = new Set(urls.map(neutralizeHost).filter(Boolean))
  if (hosts.size === 0) {
    return text
  }

  const decodedText = decodeEncodedUrls(text)

  let result = ''
  let lastIndex = 0

  for (
    let match = urlSchemeRegex.exec(decodedText);
    match;
    match = urlSchemeRegex.exec(decodedText)
  ) {
    const start = match.index

    // Skip schemes inside a URL that was already rewritten (e.g. a nested URL in a query).
    if (start < lastIndex) {
      continue
    }

    // A host check on the full token would re-parse most of a long token once per `//` inside it.
    const authorityRegex = match[0].length > 2 ? schemeAuthorityRegex : relativeAuthorityRegex
    authorityRegex.lastIndex = start + match[0].length
    authorityRegex.exec(decodedText)

    if (!hosts.has(neutralizeHost(decodedText.slice(start, authorityRegex.lastIndex)))) {
      continue
    }

    // Find the next delimiter with one regex search instead of a per-character test.
    urlDelimiterRegex.lastIndex = start

    const delimiterMatch = urlDelimiterRegex.exec(decodedText)
    const end = delimiterMatch ? delimiterMatch.index : decodedText.length

    const parsed = parseUrl(addMissingScheme(decodedText.slice(start, end)))

    if (!parsed) {
      continue
    }

    // Root-relative form with the trailing slash collapsed (the root path stays `/`).
    let path = parsed.pathname
    if (path.length > 1 && path.endsWith('/')) {
      path = path.slice(0, -1)
    }

    const host = isHostKept ? `//${stripWww(parsed.host)}` : ''

    result += decodedText.slice(lastIndex, start) + host + path + parsed.search + parsed.hash
    lastIndex = end
  }

  result += decodedText.slice(lastIndex)

  return result.replace(trailingSlashRegex, '$1$2')
}

// onError is where errors get reported, so one it throws has nowhere to go and is swallowed, as
// is the rejection of an onError that is async.
export const reportError = (
  onError: OnErrorFn | undefined,
  error: unknown,
  context: ErrorContext,
): void => {
  const swallowRejection = async (promise: Promise<unknown>): Promise<void> => {
    try {
      await promise
    } catch {}
  }

  try {
    const result: unknown = onError?.(error, context)

    if (result instanceof Promise) {
      void swallowRejection(result)
    }
  } catch {}
}
