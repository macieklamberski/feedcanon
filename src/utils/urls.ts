import type { MaybePromise } from 'trousse'
import { parseUrl } from 'trousse'
import type { Probe, Rewrite } from '../types.js'

export const applyRewrites = (
  url: string,
  rewrites: Array<Rewrite>,
  onError?: (error: unknown) => void,
): string => {
  // biome-ignore lint/plugin/noUrlHookBypass: The url passed the hooks, or is a response, redirect or tier url read as the server sent it, never repaired.
  let parsed = parseUrl(url)

  if (!parsed) {
    return url
  }

  // A throwing rewrite leaves the URL in the parsed form a working one returns it in.
  const href = parsed.href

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

    return href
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
  // biome-ignore lint/plugin/noUrlHookBypass: The url is a response url or a candidate the package built.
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
