---
title: Quick Start
---

# Quick Start

Basic installation and common usage patterns.

## Installation

Feedcanon is an ES module. It works in Node.js 22 or later and in modern browsers.

Install it together with [Feedsmith](https://github.com/macieklamberski/feedsmith) 3.1 or later, the peer dependency that parses the feeds:

::: code-group

```bash [npm]
npm install feedcanon feedsmith
```

```bash [yarn]
yarn add feedcanon feedsmith
```

```bash [pnpm]
pnpm add feedcanon feedsmith
```

```bash [bun]
bun add feedcanon feedsmith
```

:::

## Basic Usage

When you just need to clean up a feed URL and get its canonical form.

```typescript
import { findCanonical } from 'feedcanon'

const url = await findCanonical('http://www.example.com/feed/?utm_source=twitter')

// 'https://example.com/feed'
```

Returns `undefined` if the feed is invalid or unreachable, or if `existsFn` or a callback throws. A parser that throws on the initial response does the same. An error thrown by `repairUrlFn`, `resolveUrlFn` or `cleanUrlFn` goes to `onError`, and the URL goes on as it arrived.

## Using Callbacks

When you want to log the canonicalization process for debugging. Or store all URL aliases that resolve to the same feed.

```typescript
import { findCanonical } from 'feedcanon'

const aliases = []

// Every protocol, www and trailing slash variant serves the same feed.
const url = await findCanonical('http://www.example.com/feed/', {
  onMatch: ({ url }) => {
    aliases.push(url)
  },
})

// url: 'https://example.com/feed'
// aliases: [
//   'http://www.example.com/feed/',
//   'http://example.com/feed',
//   'https://example.com/feed',
// ]
```

See [Using Callbacks](/guides/callbacks) for the full guide.
