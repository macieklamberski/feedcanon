---
title: "Customization: Data Fetching"
---

# Customize Data Fetching

By default, Feedcanon uses native `fetch` to perform HTTP requests. You can use any HTTP client by providing a custom `fetchFn` that handles requests and returns responses.

The default fetch gives up after 30 seconds, and the timeout covers reading the body too. It fetches any http or https URL it's given, including the self URL a feed declares. That URL can point at a private address, like `localhost` or a cloud metadata endpoint. If you run Feedcanon on URLs from untrusted sources, pass a `fetchFn` that blocks private addresses and caps the body size.

Below are copy-paste examples for popular HTTP clients. See the [`FetchFnResponse`](https://github.com/macieklamberski/feedcanon/blob/main/src/types.ts) type for the full interface.

The second argument, `FetchFnOptions`, carries the method, the headers and a string body. Feedcanon itself never passes it, so every request it makes is a GET. The type also allows HEAD and POST, so one fetch function can serve Feedcanon and any other code that sends those requests.

::: details Default fetch headers
- **`Accept`.** The default fetch sends an `Accept` header that prefers feed media types ([RFC 9110 §12.5.1](https://www.rfc-editor.org/rfc/rfc9110#section-12.5.1)), unless the `headers` you pass set one.
- **Credentials.** When a redirect moves to another origin, the default fetch drops the `Authorization`, `Cookie` and `Proxy-Authorization` headers you passed, so credentials for one site never reach another.
:::

## Redirects

The default fetch follows up to 20 redirects itself and lists each one in the response's `redirects` field. Feedcanon reads that list to decide which URL to keep. A 301 or 308 is a permanent move, so the target replaces the URL that was requested. A 302, 303 or 307 is temporary, so Feedcanon keeps the URL from before that redirect.

A custom `fetchFn` can fill `redirects` the same way. Without it, Feedcanon uses the final `url` whatever the redirect status was.

Each entry holds the URL that was requested and the status it answered with, in the order they happened. The final URL goes in `url`, not in the list. A feed that moved for good and then redirects to a CDN for now looks like this:

```typescript
{
  url: 'https://cdn.example.com/feed.xml',
  redirects: [
    { url: 'https://example.com/feed', status: 301 },
    { url: 'https://example.com/feed.xml', status: 302 },
  ],
  // The status, headers and body of the final response.
}
```

Feedcanon keeps `https://example.com/feed.xml` here. This `fetchFn` follows redirects by hand to fill the list:

```typescript
import { findCanonical } from 'feedcanon'

const url = await findCanonical('https://example.com/feed', {
  fetchFn: async (url) => {
    const redirects = []
    let requestUrl = url

    while (redirects.length <= 20) {
      const response = await fetch(requestUrl, { redirect: 'manual' })
      const location = response.headers.get('location')

      if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
        return {
          url: requestUrl,
          status: response.status,
          headers: response.headers,
          body: await response.text(),
          redirects,
        }
      }

      redirects.push({ url: requestUrl, status: response.status })
      requestUrl = new URL(location, requestUrl).href

      if (!/^https?:/.test(requestUrl)) {
        throw new Error('Redirect to a non-HTTP URL')
      }
    }

    throw new Error('Too many redirects')
  },
})
```

Leave `redirects` out when your HTTP client does not report the statuses. An empty list says there was no redirect.

::: details Redirect chains
- **The `redirects` field** lists each redirect as the URL that was requested and the status it returned, typed as `FetchFnRedirect`.
- **A temporary redirect** keeps the URL from before it, even when the chain moves on from there. A chain of 301 and then 302 ends on the 301 target.
- **A redirect to anything other than an http or https URL** throws, as it does with `fetch`.
- **In a browser** `fetch` hides the status and target of a redirect it does not follow. The default fetch then lets `fetch` follow redirects, and Feedcanon uses the final URL whatever the redirect status was.
:::

## Axios

[Axios](https://axios-http.com) throws errors for non-2xx responses by default. Use `validateStatus: () => true` to prevent this, since Feedcanon handles HTTP errors internally. Axios also parses JSON responses into objects, so set `responseType: 'text'` to keep a JSON Feed body as a string.

```typescript
import { findCanonical } from 'feedcanon'
import axios from 'axios'

const url = await findCanonical('https://example.com/feed', {
  fetchFn: async (url) => {
    const response = await axios.get<string>(url, {
      responseType: 'text',
      validateStatus: () => true,
    })

    return {
      status: response.status,
      url: response.request?.res?.responseUrl ?? url,
      body: response.data,
      headers: new Headers(response.headers as Record<string, string>),
    }
  },
})
```

## Got

[Got](https://github.com/sindresorhus/got) throws errors for non-2xx responses by default. Use `throwHttpErrors: false` to prevent this.

```typescript
import { findCanonical } from 'feedcanon'
import got from 'got'

const url = await findCanonical('https://example.com/feed', {
  fetchFn: async (url) => {
    const response = await got(url, {
      throwHttpErrors: false,
    })

    return {
      status: response.statusCode,
      url: response.url,
      body: response.body,
      headers: new Headers(response.headers as Record<string, string>),
    }
  },
})
```

## Ky

[Ky](https://github.com/sindresorhus/ky) is a fetch wrapper that throws errors for non-2xx responses by default. Use `throwHttpErrors: false` to prevent this.

```typescript
import { findCanonical } from 'feedcanon'
import ky from 'ky'

const url = await findCanonical('https://example.com/feed', {
  fetchFn: async (url) => {
    const response = await ky.get(url, {
      throwHttpErrors: false,
    })

    return {
      status: response.status,
      url: response.url,
      body: await response.text(),
      headers: response.headers,
    }
  },
})
```
