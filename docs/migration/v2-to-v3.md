---
title: Migrate from 2.x to 3.x
---

# Migrate from 2.x to 3.x

This guide covers all breaking changes when upgrading from Feedcanon 2.x to 3.x. Each breaking change is detailed with specific upgrade steps and examples.

> [!IMPORTANT]
> Version 3.x requires Node.js 22 or later and feedsmith 3.1 or later, and no longer exports URL utilities. Import them from [trousse](https://github.com/macieklamberski/trousse), which has held them since 2.x.

## Installation

Update your package to the latest 3.x version:

```bash
npm install feedcanon@latest feedsmith@latest
```

If you used the URL utilities, also install trousse:

```bash
npm install trousse
```

## Migration Checklist

Use this checklist to ensure a complete migration:

- Upgrade to Node.js 22 or later
- Upgrade feedsmith to 3.1 or later
- Import `addMissingProtocol`, `fixMalformedProtocol`, `resolveFeedProtocol`, `resolveUrl`, `upgradeProtocol` and the `NormalizeOptions` type from trousse
- Pass `defaultNormalizeOptions` to `normalizeUrl` where you called it without options
- Remove `stripRootSlash` and `normalizeUnicode` from custom tiers
- Catch errors around `findCanonical` if your `cleanUrlFn` can throw, or read them in `onError` (3.0.1)
- Repair the self URL with the `repairUrlFn` argument in a custom parser's `getSelfUrl` (3.0.1)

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
2. Optionally rename `addMissingProtocol`, `fixMalformedProtocol`, `resolveFeedProtocol` and `upgradeProtocol` to `addMissingScheme`, `fixMalformedScheme`, `resolveFeedScheme` and `upgradeScheme`: the protocol names still work in trousse as deprecated aliases
3. Read the next section if you used `normalizeUrl`
4. If you used `resolveUrl`, read the [trousse 4.0.0 release notes](https://github.com/macieklamberski/trousse/releases/tag/v4.0.0): its `resolveUrl` no longer repairs URLs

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

In 2.x, an error thrown by `cleanUrlFn` made `findCanonical` resolve to `undefined`, as for an unreachable feed. In 3.x, the promise rejects with that error, so a broken cleaner is not mistaken for a broken feed. The new `repairUrlFn` option behaves the same way. An error thrown by `existsFn` or a callback still resolves to `undefined`, and now also reaches the new `onError` option.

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

Since 3.0.1, an error thrown by `repairUrlFn` or `cleanUrlFn` no longer rejects the promise. It goes to `onError`, with `repairUrlFn` or `cleanUrlFn` as the `phase`, and the URL goes on as it arrived, repaired or cleaned no further.

### A Custom Parser's `getSelfUrl` Returns a Repaired URL

Since 3.0.1, `getSelfUrl` gets the `repairUrlFn` option as its third argument and returns the self URL repaired with it. `findCanonical` then only resolves that URL, so it is repaired once. In 3.0.0, `findCanonical` repaired whatever `getSelfUrl` returned, and the default parser repaired a self link under `xml:base` a second time. The default parser needs no change.

#### Before (3.0.0)
```typescript
getSelfUrl: (feed) => feed.feedUrl,
```

#### After (3.0.1)
```typescript
getSelfUrl: (feed, responseUrl, repairUrlFn) => {
  if (!feed.feedUrl || !repairUrlFn) {
    return feed.feedUrl
  }

  return repairUrlFn(feed.feedUrl, responseUrl)
},
```

#### Migration Steps
1. In a custom parser, pass the self URL through the `repairUrlFn` argument before returning it
