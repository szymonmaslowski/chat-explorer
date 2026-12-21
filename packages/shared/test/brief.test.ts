import { describe, expect, it } from 'vitest';
import { briefForm, briefMaxLength, takeBrief } from '@chat-explorer/shared/brief.js';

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

  it('keeps a block in the text when it is empty or too long', () => {
    const tooLong = `The answer.\n<brief>\n${'x'.repeat(briefMaxLength + 1)}\n</brief>`;
    for (const reply of ['The answer.\n<brief>\n  \n</brief>', tooLong]) {
      expect(takeBrief(reply)).toEqual({ content: reply, update: null });
    }
    const atLimit = `The answer.\n<brief>${'x'.repeat(briefMaxLength)}</brief>`;
    expect(takeBrief(atLimit).update).toEqual({ kind: 'new', text: 'x'.repeat(briefMaxLength) });
  });

  it('takes a Brief of up to 3,000 characters, which fits the three-part form', () => {
    const fits = (length: number) =>
      takeBrief(`The answer.\n<brief>\n${'x'.repeat(length)}\n</brief>`).update !== null;
    expect(fits(2_500)).toBe(true);
    expect(fits(3_000)).toBe(true);
    expect(fits(3_001)).toBe(false);
  });

  it('describes the three-part form with its limit, for every writer of a Brief', () => {
    expect(briefForm).toMatch(
      /^a markdown Brief in three parts: the fork's goal, in one sentence; a description .* then what happened recently\./,
    );
    expect(briefForm).toMatch(/3,000 characters at most$/);
  });

  it('takes a reply that is only a block, leaving no text, as the answer to the ask is', () => {
    expect(takeBrief('<brief>\nOnly this\n</brief>')).toEqual({
      content: '',
      update: { kind: 'new', text: 'Only this' },
    });
    expect(takeBrief('<brief-unchanged/>')).toEqual({ content: '', update: { kind: 'unchanged' } });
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

  it('leaves the marker in the text when it is not at the end or not on its own line', () => {
    for (const reply of [
      'The answer.\n<brief-unchanged/>\nMore text after it.',
      'Say <brief-unchanged/> when nothing changed.',
      'The answer. <brief-unchanged/>',
    ]) {
      expect(takeBrief(reply)).toEqual({ content: reply, update: null });
    }
  });
});
