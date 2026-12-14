import MarkdownIt from 'markdown-it';
import type { MarkdownIt as MarkdownRenderer, StateCore, Token } from 'markdown-it';
import {
  findReferences,
  referenceLabel,
  referenceOfAddress,
  type Reference,
  type ReferenceLookup,
  type ReferenceTarget,
} from './references.js';
import { insertedAttribute } from './speech-blocks.js';

declare module 'markdown-it' {
  interface Env {
    referenceLookup?: ReferenceLookup;
  }
}

const { escapeHtml } = new MarkdownIt().utils;

// The id and the title a chip shows, as an inserted element: anchors, copies and reading aloud
// leave it out.
function labelHtml(reference: Reference, target: ReferenceTarget) {
  return (
    `<span class="ref-label" ${insertedAttribute} aria-hidden="true">` +
    `<span class="ref-id">${escapeHtml(reference.id)}</span>` +
    (target.title ? `<span class="ref-title">${escapeHtml(target.title)}</span>` : '') +
    `</span>`
  );
}

// The one place that writes a chip. `source` is the text as it was written: the chip keeps it,
// hidden. With `link` off the chip is a span, for a place that is already a button or a link.
export function chipHtml(
  reference: Reference,
  target: ReferenceTarget,
  source: string,
  link = true,
) {
  const label = referenceLabel(reference.id, target.title);
  const tag = link ? 'a' : 'span';
  return (
    `<${tag} class="ref-chip${target.muted ? ' ref-muted' : ''}"` +
    (link ? ` href="${escapeHtml(target.href)}"` : '') +
    ` data-ref-kind="${reference.kind}" data-ref-id="${escapeHtml(reference.id)}"` +
    ` data-title="${escapeHtml(target.title)}" title="${escapeHtml(label)}"` +
    ` aria-label="${escapeHtml(label)}">` +
    `<span class="ref-source">${escapeHtml(source)}</span>` +
    labelHtml(reference, target) +
    `</${tag}>`
  );
}

// Plain text, escaped, with its references as chips: for a text that is not markdown.
export function linkedTextHtml(text: string, lookup: ReferenceLookup, link = true) {
  let html = '';
  let position = 0;
  for (const match of findReferences(text)) {
    const target = lookup(match);
    if (!target) continue;
    html += escapeHtml(text.slice(position, match.start));
    html += chipHtml(match, target, text.slice(match.start, match.end), link);
    position = match.end;
  }
  return html + escapeHtml(text.slice(position));
}

// A reference in text becomes a chip: a link with the id and the title. The chip keeps the text
// as it was written, hidden, as the link's own text, so what a comment quotes, and what is
// copied, is the written text. The label that shows is an inserted element, which anchors and
// reading aloud leave out: a title that changes cannot move where a comment sits.
export function referenceChips(markdown: MarkdownRenderer) {
  function chip(
    state: StateCore,
    source: string,
    reference: Reference,
    target: ReferenceTarget,
  ): Token {
    const token = new state.Token('reference_chip', '', 0);
    token.content = source;
    token.meta = { reference, target };
    return token;
  }

  function convertLink(
    state: StateCore,
    children: Token[],
    start: number,
    lookup: ReferenceLookup,
  ) {
    const open = children[start]!;
    const end = children.findIndex((child, index) => index > start && child.type === 'link_close');
    const reference = referenceOfAddress(String(open.attrGet('href') ?? ''));
    const target = reference && lookup(reference);
    if (end === -1 || !reference || !target) return null;
    const inner = children.slice(start + 1, end);
    const source = inner.map((child) => child.content).join('');
    const [written] = findReferences(source);
    if (written && written.start === 0 && written.end === source.length) {
      return { end, tokens: [chip(state, source, reference, target)] };
    }
    // Words the author put on the link stay, and count as the message's text. The chip's border
    // encloses them, with the id and the title after.
    open.attrSet('href', target.href);
    open.attrSet('class', `ref-chip ref-worded${target.muted ? ' ref-muted' : ''}`);
    open.attrSet('data-ref-kind', reference.kind);
    open.attrSet('data-ref-id', reference.id);
    // The label can be cut short to fit the line, so the whole of it is in the tooltip.
    if (!open.attrGet('title')) open.attrSet('title', referenceLabel(reference.id, target.title));
    const label = new state.Token('html_inline', '', 0);
    label.content = labelHtml(reference, target);
    return { end, tokens: [open, ...inner, label, children[end]!] };
  }

  function convertText(state: StateCore, token: Token, lookup: ReferenceLookup) {
    const pieces: Token[] = [];
    let position = 0;
    const text = (content: string) => {
      if (!content) return;
      const piece = new state.Token('text', '', 0);
      piece.content = content;
      pieces.push(piece);
    };
    for (const match of findReferences(token.content)) {
      const target = lookup(match);
      if (!target) continue;
      text(token.content.slice(position, match.start));
      pieces.push(chip(state, token.content.slice(match.start, match.end), match, target));
      position = match.end;
    }
    if (!pieces.length) return [token];
    text(token.content.slice(position));
    return pieces;
  }

  markdown.core.ruler.after('linkify', 'references', (state) => {
    const lookup = state.env?.referenceLookup;
    if (!lookup) return;
    for (const block of state.tokens) {
      if (block.type !== 'inline' || !block.children) continue;
      const converted: Token[] = [];
      const children = block.children;
      for (let index = 0; index < children.length; index++) {
        const child = children[index]!;
        if (child.type === 'link_open') {
          const link = convertLink(state, children, index, lookup);
          if (link) {
            converted.push(...link.tokens);
            index = link.end;
            continue;
          }
          // A link that is not a chip is kept whole, with its text as it is.
          const close = children.findIndex(
            (other, at) => at > index && other.type === 'link_close',
          );
          const stop = close === -1 ? index : close;
          converted.push(...children.slice(index, stop + 1));
          index = stop;
        } else if (child.type === 'text') {
          converted.push(...convertText(state, child, lookup));
        } else {
          converted.push(child);
        }
      }
      block.children = converted;
    }
  });

  markdown.renderer.rules.reference_chip = (tokens, index) => {
    const token = tokens[index]!;
    const { reference, target } = token.meta as { reference: Reference; target: ReferenceTarget };
    return chipHtml(reference, target, token.content);
  };
}
