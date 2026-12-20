import { describe, expect, it } from 'vitest';
import { briefMaxLength, takeBrief } from '@chat-explorer/shared/brief.js';

describe('taking the Brief out of a reply', () => {
  it('takes a block that ends the reply, and leaves the rest', () => {
    expect(takeBrief('The answer.\n\n<brief>\nWhat the fork does.\n</brief>\n')).toEqual({
      content: 'The answer.',
      update: { kind: 'new', text: 'What the fork does.' },
    });
    expect(takeBrief('The answer.\n<brief>On one line.</brief>')).toEqual({
      content: 'The answer.',
      update: { kind: 'new', text: 'On one line.' },
    });
  });

  it('leaves a reply that only mentions the tag', () => {
    for (const reply of [
      'Write a `<brief>…</brief>` block at the end.',
      'The answer.\n\n<brief>\nNot closed',
      '<brief>\nIn the middle\n</brief>\n\nMore text after it.',
      'Text <brief>not on its own line</brief>',
    ]) {
      expect(takeBrief(reply)).toEqual({ content: reply, update: null });
    }
  });

  it('keeps a block in the text when it is empty, too long or the whole reply', () => {
    const tooLong = `The answer.\n<brief>\n${'x'.repeat(briefMaxLength + 1)}\n</brief>`;
    for (const reply of [
      'The answer.\n<brief>\n  \n</brief>',
      tooLong,
      '<brief>\nOnly this\n</brief>',
    ]) {
      expect(takeBrief(reply)).toEqual({ content: reply, update: null });
    }
    const atLimit = `The answer.\n<brief>${'x'.repeat(briefMaxLength)}</brief>`;
    expect(takeBrief(atLimit).update).toEqual({ kind: 'new', text: 'x'.repeat(briefMaxLength) });
  });

  it('takes only the last of two blocks', () => {
    expect(takeBrief('A\n<brief>\nOne\n</brief>\nB\n<brief>\nTwo\n</brief>')).toEqual({
      content: 'A\n<brief>\nOne\n</brief>\nB',
      update: { kind: 'new', text: 'Two' },
    });
  });
});

describe('taking the unchanged marker out of a reply', () => {
  it('takes the marker that ends the reply on its own line', () => {
    expect(takeBrief('The answer.\n\n<brief-unchanged/>\n')).toEqual({
      content: 'The answer.',
      update: { kind: 'unchanged' },
    });
  });

  it('leaves the marker in the text when it is not at the end, not on its own line, or alone', () => {
    for (const reply of [
      'The answer.\n<brief-unchanged/>\nMore text after it.',
      'Say <brief-unchanged/> when nothing changed.',
      'The answer. <brief-unchanged/>',
      '<brief-unchanged/>',
    ]) {
      expect(takeBrief(reply)).toEqual({ content: reply, update: null });
    }
  });
});
