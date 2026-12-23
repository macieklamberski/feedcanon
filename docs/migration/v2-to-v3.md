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
- Import `addMissingScheme`, `fixMalformedScheme`, `resolveFeedScheme`, `resolveUrl`, `upgradeScheme` and the `NormalizeOptions` type from trousse
- Pass `defaultNormalizeOptions` to `normalizeUrl` where you called it without options
- Remove `stripRootSlash` and `normalizeUnicode` from custom tiers
- Read errors thrown by `cleanUrlFn` or `repairUrlFn` in `onError` (3.0.1). On 3.0.0 they reject, so catch them around `findCanonical`
- Return the self URL as written from a custom parser's `getSelfUrl` (3.1.0). On 3.0.1 and 3.0.2, repair it there with the `repairUrlFn` argument

## Breaking Changes

### URL Utilities Removed

The deprecated re-exports of trousse functions have been removed from `feedcanon`: `addMissingProtocol`, `fixMalformedProtocol`, `normalizeUrl`, `resolveFeedProtocol`, `resolveUrl`, `upgradeProtocol` and the `NormalizeOptions` type. Feedcanon 2.x took them from trousse already. Four of them carry the scheme in their trousse name, and trousse 5 no longer has the protocol names.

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
2. Where you passed options, import `normalizeUrl` from trousse. Rename `stripHash` to `stripFragment` and `stripProtocol` to `stripScheme`, since trousse 5 ignores the old names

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

### Errors From `cleanUrlFn` Reach `onError`

In 2.x, an error thrown by `cleanUrlFn` made `findCanonical` resolve to `undefined`, as for an unreachable feed. Since 3.0.1, it goes to the new `onError` option, with `cleanUrlFn` as the `phase`, and the URL goes on uncleaned, so a broken cleaner neither looks like a broken feed nor ends the lookup. The new `repairUrlFn` option behaves the same way. An error thrown by `existsFn` or a callback still resolves to `undefined`, and now also reaches `onError`.

In 3.0.0, an error thrown by either option rejected the promise instead, so code written for 3.0.0 caught it around `findCanonical`.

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

#### After (3.0.1)
```typescript
import { findCanonical } from 'feedcanon'

const url = await findCanonical('https://example.com/feed', {
  cleanUrlFn: (url) => {
    throw new Error('Cleaner failed')
  },
  onError: (error, context) => {
    // Error: Cleaner failed, { phase: 'cleanUrlFn', url: 'https://example.com/feed' }
  },
})
// https://example.com/feed
```

#### Migration Steps
1. If your `cleanUrlFn` or `repairUrlFn` can throw, read the error in `onError`. A `try`/`catch` around `findCanonical` for it is needed only on 3.0.0

### A Custom Parser's `getSelfUrl` Repaired Its URL in 3.0.1 and 3.0.2

Since 3.1.0, `findCanonical` repairs and resolves the self URL `getSelfUrl` returns, so a custom parser can return the link as written. It worked that way in 3.0.0 too. In 3.0.1 and 3.0.2, `findCanonical` only resolved that URL, so a custom parser had to repair it with the `repairUrlFn` option, passed as the third argument. A parser that still does needs no change, since `repairUrlFn` must give its own answer back unchanged. Neither does the default parser.

#### Before (3.0.1 and 3.0.2)
```typescript
getSelfUrl: (feed, responseUrl, repairUrlFn) => {
  if (!feed.feedUrl || !repairUrlFn) {
    return feed.feedUrl
  }

  return repairUrlFn(feed.feedUrl, responseUrl)
},
```

#### After (3.1.0)
```typescript
getSelfUrl: (feed) => feed.feedUrl,
```

#### Migration Steps
1. In a custom parser, return the self URL as written
2. If the parser joins the self URL to a base of its own, such as `xml:base`, join it with the `resolveUrlFn` argument, as described in [Feed Parsing](/guides/customization/feed-parsing#getselfurl)
