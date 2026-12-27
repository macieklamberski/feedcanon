import LinkHeader from 'http-link-header'
import { isRelation, trimString } from 'trousse'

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
