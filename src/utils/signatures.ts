import { addMissingScheme, decodePercent, parseUrl, stripWww } from 'trousse'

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

// Static, so no ReDoS risk. A URL token runs to the next quote, whitespace, angle bracket,
// backslash or `}`. A `//` after a word character is a doubled slash in a path, and after a colon
// another scheme, so neither starts a protocol-relative URL.
const urlSchemeRegex = /(?:https?:|(?<![\w:]))\/\//gi
const urlDelimiterRegex = /[\s"'<>\\}]/g
// The authority runs to the first `/`, `?` or `#`, and the match keeps that character so the parser
// cannot trim a trailing control character the full token would reject. After an explicit scheme
// the parser skips any further slashes before the host.
const relativeAuthorityRegex = /[^/?#\s"'<>\\}]*[/?#]?/y
const schemeAuthorityRegex = /\/*[^/?#\s"'<>\\}]*[/?#]?/y
// Once the feed's own URLs are rewritten, any scheme left is on a URL of another host, or on a URL
// nested in another one.
const foreignSchemeRegex = /https?:(?=\/\/)/gi
// Strips a trailing slash from any URL or root-relative path before a quote or query. Static and
// linear (the prior ReDoS lived only in the per-host pattern, now removed).
const trailingSlashRegex = /("\/[^"]+)\/([?"])/g
// A percent-encoded URL sits in a query, so it also ends at the next `&`.
const encodedUrlRegex = /https?%3A%2F%2F[^\s"'<>\\&]*/gi

// Decoding every encoded URL, own or foreign, is safe: the output only feeds signature comparison,
// and both copies of a feed get the same treatment.
const decodeEncodedUrls = (text: string): string => {
  return text.replace(encodedUrlRegex, (url) => decodePercent(url))
}

const neutralizeHost = (url: string): string | undefined => {
  // biome-ignore lint/plugin/noUrlHookBypass: Reads the host of a response url, the site link or an item url only to compare signatures.
  const host = parseUrl(addMissingScheme(url))?.host

  if (!host) {
    return
  }

  return stripWww(host).toLowerCase()
}

// Rewrites each URL on the hosts of the given URLs to one form, so content differing only in
// scheme, www, trailing slash or host casing produces identical output. The host is dropped,
// leaving a root-relative URL, unless isHostKept is set. A URL on another host loses its scheme,
// since a feed can write such a link with the scheme of the request.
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

    urlDelimiterRegex.lastIndex = start

    const delimiterMatch = urlDelimiterRegex.exec(decodedText)
    const end = delimiterMatch ? delimiterMatch.index : decodedText.length

    // biome-ignore lint/plugin/noUrlHookBypass: Reads a feed body url only to compare signatures.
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

  return result.replace(foreignSchemeRegex, '').replace(trailingSlashRegex, '$1$2')
}
