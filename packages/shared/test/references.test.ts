import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { linkedTextHtml } from '@chat-explorer/shared/reference-chips.js';
import { speechBlocks } from '@chat-explorer/shared/speech-blocks.js';
import { renderComment, renderMarkdown } from '@chat-explorer/shared/markdown.js';
import {
  findReferences,
  referenceHref,
  referenceOfAddress,
  type ReferenceLookup,
} from '@chat-explorer/shared/references.js';

const chat = 'chat_htj2j6mjtg';
const fork = 'fork_em2ejp6bd4';
const note = 'note_mbp74qtdje';

const lookup: ReferenceLookup = (reference) => {
  if (reference.chatId && reference.chatId !== chat) return null;
  if (reference.kind === 'fork' && reference.id === fork)
    return {
      title: 'Plan: chips <b>',
      href: referenceHref('fork', chat, fork, { hash: reference.hash }),
    };
  if (reference.kind === 'note' && reference.id === note)
    return { title: 'Memory', href: referenceHref('note', chat, note) };
  if (reference.kind === 'chat' && reference.id === chat)
    return { title: 'The chat', href: referenceHref('chat', chat, chat) };
  return null;
};

describe('finding references', () => {
  it('finds a bare id by its kind', () => {
    expect(findReferences(`see ${fork}, ${note}.`).map((r) => [r.kind, r.id])).toEqual([
      ['fork', fork],
      ['note', note],
    ]);
  });

  it('finds an address with or without the domain, and ignores the domain', () => {
    const paths = [
      `/e/${chat}/f/${fork}`,
      `https://a.example.ts.net/e/${chat}/f/${fork}`,
      `http://192.168.1.5:3000/e/${chat}/f/${fork}`,
    ];
    for (const path of paths) {
      const [match] = findReferences(`open ${path} now`);
      expect(match).toMatchObject({ kind: 'fork', id: fork, chatId: chat });
      expect(`open ${path} now`.slice(match!.start, match!.end)).toBe(path);
    }
  });

  // A bare id names no chat it sits in; an address names its chat.
  it.each([
    [chat, null],
    [`https://some-machine.example.net/e/${chat}`, chat],
    ['/e/htj2j6mjtg', chat],
  ])('finds the chat %s', (written, chatId) => {
    const text = `(see ${written}).`;

    expect(findReferences(text)).toEqual([
      { kind: 'chat', id: chat, chatId, hash: '', start: 5, end: 5 + written.length },
    ]);
  });

  it('does not take a page below a chat for the chat', () => {
    expect(findReferences(`/e/${chat}/map /e/${chat}/notes /e/${chat}/settings`)).toEqual([]);
  });

  it('finds a note address, a chat address and a message inside a fork', () => {
    expect(findReferences(`/e/${chat}/notes#n-${note}`)[0]).toMatchObject({
      kind: 'note',
      id: note,
    });
    expect(findReferences(`/e/${chat}`)[0]).toMatchObject({ kind: 'chat', id: chat });
    expect(findReferences(`/e/${chat}/f/${fork}#m-abcdefghjk`)[0]).toMatchObject({
      kind: 'fork',
      hash: '#m-abcdefghjk',
    });
  });

  it('takes an address with no prefixes as the same one', () => {
    expect(findReferences('/e/htj2j6mjtg/f/em2ejp6bd4')[0]).toMatchObject({
      id: fork,
      chatId: chat,
    });
  });

  it.each([
    `https://some-machine.example.net/e/${chat}/notes#n-${note}`,
    `/e/htj2j6mjtg/notes#n-mbp74qtdje`,
  ])('finds the note of the address %s, with its chat, and nothing else', (address) => {
    const text = `(see ${address}).`;

    const found = findReferences(text);

    expect(found).toEqual([
      {
        kind: 'note',
        id: note,
        chatId: chat,
        hash: '',
        start: 5,
        end: 5 + address.length,
      },
    ]);
  });

  it('does not find an id inside a longer word, or a page that is not a chip', () => {
    expect(findReferences(`x${fork} ${fork}x my_${note}`)).toEqual([]);
    expect(findReferences(`/e/${chat}/map /e/${chat}/f/${fork}/settings`)).toEqual([]);
  });

  it('knows a link target only when all of it is an address', () => {
    expect(referenceOfAddress(`/e/${chat}/f/${fork}`)).not.toBeNull();
    expect(referenceOfAddress(`https://x.example/y?u=/e/${chat}/f/${fork}`)).toBeNull();
  });
});

describe('chips in markdown', () => {
  const chipOf = (html: string) => /<a [^>]*class="ref-chip[^"]*"[^>]*>/.exec(html)?.[0];

  it('turns a bare id into a chip with a path-only link and the id and title', () => {
    const html = renderMarkdown(`See ${fork} now`, undefined, undefined, lookup);
    expect(html).toContain(`href="/e/${chat}/f/${fork}"`);
    expect(html).toContain('<span class="ref-id">fork_em2ejp6bd4</span>');
    expect(html).toContain('<span class="ref-title">Plan: chips &lt;b&gt;</span>');
    expect(html).toContain(`<span class="ref-source">${fork}</span>`);
    expect(html).toContain('data-inserted');
  });

  it('turns a full address into a chip that has no domain', () => {
    const html = renderMarkdown(
      `Open https://my.tailnet.ts.net/e/${chat}/f/${fork} please`,
      undefined,
      undefined,
      lookup,
    );
    expect(chipOf(html)).toContain(`href="/e/${chat}/f/${fork}"`);
    expect(chipOf(html)).not.toContain('tailnet');
    expect(html).toContain('<span class="ref-source">https://my.tailnet.ts.net/e/');
  });

  it('turns a path with no domain, and a link that is itself the id, into chips', () => {
    expect(renderMarkdown(`/e/${chat}/notes#n-${note}`, undefined, undefined, lookup)).toContain(
      `href="/e/${chat}/notes#n-${note}"`,
    );
    const html = renderMarkdown(
      `[${note}](/e/${chat}/notes#n-${note})`,
      undefined,
      undefined,
      lookup,
    );
    expect(html).toContain('<span class="ref-title">Memory</span>');
    expect(html).toContain(`<span class="ref-source">${note}</span>`);
  });

  it("shows a link with the author's own words as one chip: the words, then the id and title", () => {
    const address = `https://my.tailnet.ts.net/e/${chat}/f/${fork}#m-abcdefghjk`;
    const html = renderMarkdown(
      `[the **plan**](${address}) has questions`,
      undefined,
      undefined,
      lookup,
    );
    const chip = chipOf(html)!;
    expect(chip).toContain('class="ref-chip ref-worded"');
    // The whole chip links to the address, message part included, with no domain.
    expect(chip).toContain(`href="/e/${chat}/f/${fork}#m-abcdefghjk"`);
    expect(chip).not.toContain('tailnet');
    // The label can be cut short on a narrow line, so the tooltip has all of it.
    expect(chip).toContain('title="fork_em2ejp6bd4 Plan: chips &lt;b&gt;"');
    // The words are text of the message; the id and title are inserted after them.
    expect(html).toContain('>the <strong>plan</strong><span class="ref-label" data-inserted');
    expect(html).toContain('<span class="ref-id">fork_em2ejp6bd4</span>');
    expect(html).not.toContain('ref-source');
  });

  it('shows a link to a chat with the author’s own words as one chip linking to the chat', () => {
    const html = renderMarkdown(
      `[that chat](https://my.tailnet.ts.net/e/${chat}) again`,
      undefined,
      undefined,
      lookup,
    );
    const chip = chipOf(html)!;
    expect(chip).toContain('class="ref-chip ref-worded"');
    expect(chip).toContain(`href="/e/${chat}"`);
    expect(html).toContain('>that chat<span class="ref-label" data-inserted');
    expect(html).toContain('<span class="ref-title">The chat</span>');
  });

  it('shows a link that is itself the id or address as a plain chip, with hidden source text', () => {
    const address = `/e/${chat}/f/${fork}#m-abcdefghjk`;
    const html = renderMarkdown(`[${address}](${address})`, undefined, undefined, lookup);
    expect(html).toContain('<span class="ref-source">');
    expect(html).not.toContain('ref-worded');
  });

  it('leaves a link to what the page does not know as an ordinary link', () => {
    const html = renderMarkdown(
      `[the plan](/e/${chat}/f/fork_zzzzzzzzzz)`,
      undefined,
      undefined,
      lookup,
    );
    expect(html).toBe(`<p><a href="/e/${chat}/f/fork_zzzzzzzzzz">the plan</a></p>\n`);
  });

  it('leaves an id with a message part it cannot read as written', () => {
    expect(findReferences(`${fork}#m-abcdefghjk`)).toEqual([]);
  });

  it('keeps the message part of a link to a fork', () => {
    const html = renderMarkdown(`/e/${chat}/f/${fork}#m-abcdefghjk`, undefined, undefined, lookup);
    expect(html).toContain(`href="/e/${chat}/f/${fork}#m-abcdefghjk"`);
  });

  it('leaves what the page does not know, other chats, and code, as written', () => {
    const unknown = 'fork_zzzzzzzzzz';
    const other = '/e/chat_aaaaaaaaaa/f/fork_bbbbbbbbbb';
    const html = renderMarkdown(
      `${unknown} ${other} \`${fork}\`\n\n    ${fork}`,
      undefined,
      undefined,
      lookup,
    );
    expect(html).not.toContain('ref-chip');
    expect(html).toContain(unknown);
  });

  it('shows the chip of an archived target quieter, and still as a link', () => {
    const archived: ReferenceLookup = (reference) => ({
      title: 'Old fork',
      href: referenceHref('fork', chat, reference.id),
      muted: true,
    });
    const html = renderMarkdown(fork, undefined, undefined, archived);
    expect(chipOf(html)).toContain('class="ref-chip ref-muted"');
    expect(chipOf(html)).toContain(`href="/e/${chat}/f/${fork}"`);
  });

  it('does nothing without a lookup', () => {
    expect(renderMarkdown(fork)).not.toContain('ref-chip');
  });

  it('shows a line holding only a tag as text in a comment, not as an answer card', () => {
    const html = renderComment('[c:abcdefghjk]\nWhy?', lookup);
    expect(html).not.toContain('answer-card');
    expect(html).toContain('[c:abcdefghjk]');
  });

  it('makes chips in a comment, which keeps its line breaks', () => {
    const html = renderComment(`one\n${fork}`, lookup);
    expect(html).toContain('<br>');
    expect(html).toContain('ref-chip');
  });
});

describe('chips and reading aloud', () => {
  it("reads a link with the author's own words as those words", () => {
    const html = renderMarkdown(
      `See [the plan](/e/${chat}/f/${fork}).`,
      undefined,
      undefined,
      lookup,
    );
    const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    const [block] = speechBlocks(document.body).map((spoken) => spoken.block);
    expect(block).toEqual({ kind: 'text', text: 'See the plan.' });
  });

  it('reads a chip as its title, not as the id or address it was written as', () => {
    const html = renderMarkdown(
      `See ${fork} and /e/${chat}/notes#n-${note}.`,
      undefined,
      undefined,
      lookup,
    );
    const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    const [block] = speechBlocks(document.body).map((spoken) => spoken.block);
    expect(block).toEqual({ kind: 'text', text: 'See Plan: chips <b> and Memory.' });
  });
});

describe('one writer for every chip', () => {
  const chipsOf = (html: string) => html.match(/<a class="ref-chip.*?<\/a>/g) ?? [];

  it('writes the same chip in markdown and in plain text', () => {
    const markdown = renderMarkdown(`See ${fork} now`, undefined, undefined, lookup);
    const plain = linkedTextHtml(`See ${fork} now`, lookup);
    expect(chipsOf(plain)).toEqual(chipsOf(markdown));
    expect(chipsOf(plain)).toHaveLength(1);
  });

  it('writes a span with no link where the chip is inside a button or a link', () => {
    const html = linkedTextHtml(fork, lookup, false);
    expect(html).toMatch(/^<span class="ref-chip"/);
    expect(html).not.toContain('href');
    expect(html).toContain('<span class="ref-source">fork_em2ejp6bd4</span>');
  });

  it('escapes the text around a chip and the title in it', () => {
    const html = linkedTextHtml(`<img src=x onerror=alert(1)> ${fork} & more`, lookup);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; <a class="ref-chip"');
    expect(html).toContain('Plan: chips &lt;b&gt;');
    expect(html).toContain('</a> &amp; more');
  });

  it('leaves text that names nothing the page knows as escaped text', () => {
    expect(linkedTextHtml('fork_zzzzzzzzzz <b>', lookup)).toBe('fork_zzzzzzzzzz &lt;b&gt;');
  });
});

describe('the card of a comment an answer replies to', () => {
  const answered = () => ({
    quote: '',
    text: '**Why?** See `code`:\n- one\n- two',
    href: null,
  });

  it('shows the comment as markdown, in an inserted element', () => {
    const html = renderMarkdown('[c:abcdefghjk]\nBecause.', answered, undefined, undefined, true);
    expect(html).toContain(
      '<div class="answer-card-text" data-inserted><p><strong>Why?</strong> See <code>code</code>:</p>',
    );
    expect(html).toContain('<li>one</li>');
    // The plain text stays an attribute, for reading aloud and copying.
    expect(html).toContain('data-text="**Why?** See `code`:\n- one\n- two"');
  });

  it('shows the card text only where the page asks for it', () => {
    const html = renderMarkdown('[c:abcdefghjk]\nBecause.', answered);
    expect(html).not.toContain('answer-card-text');
    expect(html).toContain('data-text="**Why?**');
  });

  it('is a block element, since it holds paragraphs and lists, and so is the card of an unknown tag', () => {
    const known = renderMarkdown('[c:abcdefghjk]\nBecause.', answered, undefined, undefined, true);
    expect(known).toContain('<div class="answer-card"');
    expect(known).not.toContain('<span class="answer-card"');
    const unknown = renderMarkdown('[c:abcdefghjk]\nBecause.');
    expect(unknown).toContain('<div class="answer-card unknown"');
  });

  it('shows a reference in the comment as a chip', () => {
    const withFork = () => ({ quote: '', text: `See ${fork}`, href: null });
    const html = renderMarkdown('[c:abcdefghjk]\nBecause.', withFork, undefined, lookup, true);
    expect(html).toContain('class="ref-chip"');
  });
});
