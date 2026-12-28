import { isRelation, parseLinkHeader } from 'trousse'

const whitespaceRegex = /\s+/

// The target of the first link in a Link header whose rel includes "self".
// See: https://www.rfc-editor.org/rfc/rfc8288#section-3.
export const getLinkHeaderSelfUrl = (header: string | null): string | undefined => {
  for (const { target, rel } of parseLinkHeader(header)) {
    // An empty reference names the response URL itself, which is already matched.
    if (!target || !rel) {
      continue
    }

    if (rel.split(whitespaceRegex).some((word) => isRelation(word, 'self'))) {
      return target
    }
  }
}
