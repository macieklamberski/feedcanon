---
title: Migrate from 2.x to 3.x
---

# Migrate from 2.x to 3.x

This guide covers all breaking changes when upgrading from Feedcanon 2.x to 3.x. Each breaking change is detailed with specific upgrade steps and examples.

> [!IMPORTANT]
> Version 3.x requires Node.js 22 or later, and no longer exports URL utilities. Import them from [trousse](https://github.com/macieklamberski/trousse), which has held them since 2.x.

## Installation

Update your package to the latest 3.x version:

```bash
npm install feedcanon@latest
```

If you used the URL utilities, also install trousse:

```bash
npm install trousse
```

## Migration Checklist

Use this checklist to ensure a complete migration:

- Upgrade to Node.js 22 or later
- Import `addMissingProtocol`, `fixMalformedProtocol`, `resolveFeedProtocol`, `upgradeProtocol` and the `NormalizeOptions` type from trousse
- Pass `defaultNormalizeOptions` to `normalizeUrl` where you called it without options
- Run `repairUrl` before `resolveUrl` where you relied on `resolveUrl` to repair URLs
- Remove `stripRootSlash` and `normalizeUnicode` from custom tiers
- Catch errors around `findCanonical` if your `cleanUrlFn` can throw

## Breaking Changes

### URL Utilities Removed

The deprecated re-exports of trousse functions have been removed from `feedcanon`: `addMissingProtocol`, `fixMalformedProtocol`, `normalizeUrl`, `resolveFeedProtocol`, `resolveUrl`, `upgradeProtocol` and the `NormalizeOptions` type. Feedcanon 2.x took them from trousse already. Four of them carry the scheme in their trousse name, and the protocol names remain there as deprecated aliases.

#### Before (2.x)
```typescript
import { addMissingProtocol, upgradeProtocol, type NormalizeOptions } from 'feedcanon'
```

#### After (3.x)
```typescript
import { addMissingScheme, upgradeScheme, type NormalizeOptions } from 'trousse'
```

#### Migration Steps
1. Import every removed name from trousse
2. Rename `addMissingProtocol`, `fixMalformedProtocol`, `resolveFeedProtocol` and `upgradeProtocol` to `addMissingScheme`, `fixMalformedScheme`, `resolveFeedScheme` and `upgradeScheme`
3. Read the next two sections if you used `normalizeUrl` or `resolveUrl`

### `normalizeUrl` Has No Default Options

Feedcanon's `normalizeUrl` applied `defaultNormalizeOptions` when called without options. Trousse's `normalizeUrl` takes no default and requires its options. `defaultNormalizeOptions` stays exported from `feedcanon/defaults`.

#### Before (2.x)
```typescript
import { normalizeUrl } from 'feedcanon'

normalizeUrl('https://www.example.com/feed/?b=2&a=1#top')
// 'example.com/feed?a=1&b=2'
```

#### After (3.x)
```typescript
import { defaultNormalizeOptions } from 'feedcanon/defaults'
import { normalizeUrl } from 'trousse'

normalizeUrl('https://www.example.com/feed/?b=2&a=1#top', defaultNormalizeOptions)
// 'example.com/feed?a=1&b=2'
```

#### Migration Steps
1. Where you called `normalizeUrl` without options, pass `defaultNormalizeOptions` from `feedcanon/defaults`
2. Where you passed options, import `normalizeUrl` from trousse and keep the call as it is

### `resolveUrl` No Longer Repairs URLs

Feedcanon 3.x is built on trousse 4, which splits the old `resolveUrl` in two. `repairUrl` fixes a URL a person or markup wrote: blank edges, HTML character references, feed schemes such as `feed://`, typos in the scheme and a missing scheme. `resolveUrl` only joins a relative URL to its base and returns `undefined` for anything that is not an http or https URL. An absolute URL comes back as written, not parsed.

#### Before (2.x)
```typescript
import { resolveUrl } from 'feedcanon'

resolveUrl('feed://example.com/rss.xml')
// 'https://example.com/rss.xml'
```

#### After (3.x)
```typescript
import { repairUrl, resolveUrl } from 'trousse'

resolveUrl(repairUrl('feed://example.com/rss.xml'))
// 'https://example.com/rss.xml'

resolveUrl('feed://example.com/rss.xml')
// undefined
```

#### Migration Steps
1. Replace `resolveUrl(url, base)` with `resolveUrl(repairUrl(url, base), base)` where the URL comes from a person or markup
2. Run `repairUrl` once per URL: it decodes character references, so a second pass can change the URL

`findCanonical` repairs the input URL and the feed's self URL the same way, through the new `repairUrlFn` option, so its results do not change.

### `stripRootSlash` and `normalizeUnicode` Removed from Tiers

The `Tier` type no longer accepts `stripRootSlash` or `normalizeUnicode`. Both were deprecated in 2.x because neither changes a candidate: candidates are parsed as URLs, which restores the root `/`, and come from a parsed URL that is already percent-encoded. A custom tier that sets either one now fails to compile.

#### Before (2.x)
```typescript
import type { Tier } from 'feedcanon'

const tier: Tier = {
  stripWww: true,
  stripRootSlash: true,
  normalizeUnicode: true,
}
```

#### After (3.x)
```typescript
import type { Tier } from 'feedcanon'

const tier: Tier = {
  stripWww: true,
}
```

#### Migration Steps
1. Remove `stripRootSlash` and `normalizeUnicode` from every custom tier. The results stay the same

### Errors From `cleanUrlFn` Reach the Caller

In 2.x, an error thrown by `cleanUrlFn` made `findCanonical` resolve to `undefined`, as for an unreachable feed. In 3.x, the promise rejects with that error, so a broken cleaner is not mistaken for a broken feed. The new `repairUrlFn` option behaves the same way. An error thrown by `existsFn` or a callback still resolves to `undefined`.

#### Before (2.x)
```typescript
import { findCanonical } from 'feedcanon'

const url = await findCanonical('https://example.com/feed', {
  cleanUrlFn: (url) => {
    throw new Error('Cleaner failed')
  },
})
// undefined
```

#### After (3.x)
```typescript
import { findCanonical } from 'feedcanon'

try {
  const url = await findCanonical('https://example.com/feed', {
    cleanUrlFn: (url) => {
      throw new Error('Cleaner failed')
    },
  })
} catch (error) {
  // Error: Cleaner failed
}
```

#### Migration Steps
1. If your `cleanUrlFn` can throw, catch the error around `findCanonical`, or catch it inside `cleanUrlFn` and return the URL as it came in
