import { idAlphabet, idLength, withPrefix, type PrefixedKind } from './ids.js';

// A fork, a note or a chat named in text: by its id, by the address of its page with or without
// the domain, or by a link to it. The page shows each as a chip with the title and a link with no
// domain, so it works from whichever address the app is opened on. The text itself is never
// changed: what was typed is what is stored, and what the agent receives.

export type ReferenceKind = PrefixedKind;

export interface Reference {
  kind: ReferenceKind;
  // With its prefix, whether it was written with one or not.
  id: string;
  // The chat the address names; for a bare id, null: it is taken to be in the open chat.
  chatId: string | null;
  // The part after `#` that names a message or a comment inside a fork, as written; else ''.
  hash: string;
}

export interface ReferenceMatch extends Reference {
  start: number;
  end: number;
}

export interface ReferenceTarget {
  title: string;
  // A path with no protocol and no domain.
  href: string;
  // The target is archived: the chip still links, and shows quieter.
  muted?: boolean;
}

// Null when the page does not know the target, so the text stays as written.
export type ReferenceLookup = (reference: Reference) => ReferenceTarget | null;

const idBody = `[${idAlphabet}]{${idLength}}`;
const prefixed = (kind: ReferenceKind) => `${kind}_${idBody}`;
// Older addresses name a fork or a note without the prefix.
const maybePrefixed = (kind: ReferenceKind) => `(?:${kind}_)?${idBody}`;

// The address of a page, with an optional protocol and domain that are ignored. The domain is
// never read: the same text works from the Tailscale name and from the local address.
const address = [
  `(?:https?://[^\\s/?#<>()\\[\\]]+)?`,
  `/e/(?<chat>${prefixed('chat')}|${idBody})`,
  `(?:/f/(?<fork>${maybePrefixed('fork')})(?<forkHash>#[mc]-${idBody})?`,
  `|/notes#n-(?<note>${maybePrefixed('note')}))?`,
].join('');
const bareId = `(?<bare>(?:chat|fork|note)_${idBody})`;

const finder = new RegExp(`(?<![\\w/.:#-])(?:${address}|${bareId})(?![\\w/-])`, 'g');

const prefixedOrNot = (kind: ReferenceKind, id: string) => withPrefix(kind, id);

// Where text names something. Several matches come in the order they stand.
export function findReferences(text: string): ReferenceMatch[] {
  const found: ReferenceMatch[] = [];
  for (const match of text.matchAll(finder)) {
    const { chat, fork, forkHash, note, bare } = match.groups!;
    const start = match.index;
    const end = start + match[0].length;
    if (bare) {
      const kind = bare.slice(0, bare.indexOf('_')) as ReferenceKind;
      found.push({ kind, id: bare, chatId: null, hash: '', start, end });
    } else if (fork) {
      found.push({
        kind: 'fork',
        id: prefixedOrNot('fork', fork),
        chatId: prefixedOrNot('chat', chat!),
        hash: forkHash ?? '',
        start,
        end,
      });
    } else if (note) {
      found.push({
        kind: 'note',
        id: prefixedOrNot('note', note),
        chatId: prefixedOrNot('chat', chat!),
        hash: '',
        start,
        end,
      });
    } else {
      found.push({
        kind: 'chat',
        id: prefixedOrNot('chat', chat!),
        chatId: prefixedOrNot('chat', chat!),
        hash: '',
        start,
        end,
      });
    }
  }
  return found;
}

// The reference an address names, when the whole text is one address (a link's target).
export function referenceOfAddress(target: string): Reference | null {
  const [match] = findReferences(target);
  return match && match.start === 0 && match.end === target.length ? match : null;
}

// The path of a page, from the ids alone: what a chip links to.
export function referenceHref(
  kind: ReferenceKind,
  chatId: string,
  id: string,
  options: { main?: boolean; hash?: string } = {},
) {
  const hash = options.hash ?? '';
  if (kind === 'chat' || (kind === 'fork' && options.main)) return `/e/${chatId}${hash}`;
  if (kind === 'fork') return `/e/${chatId}/f/${id}${hash}`;
  return `/e/${chatId}/notes#n-${id}`;
}

// What the chip shows, as one line: the id, then the title.
export const referenceLabel = (id: string, title: string) => (title ? `${id} ${title}` : id);
