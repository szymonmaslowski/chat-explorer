import { describe, expect, it } from 'vitest';
import { buildVersionLabel } from '../build-version';

describe('the build version label', () => {
  it('is the commit alone for a clean tree, with no build time', () => {
    expect(buildVersionLabel('74a6c09', false)).toBe('74a6c09');
  });

  it('marks a tree with uncommitted changes', () => {
    expect(buildVersionLabel('74a6c09', true)).toBe('74a6c09-dirty');
  });

  it('says unknown without git history', () => {
    expect(buildVersionLabel(null, true)).toBe('unknown');
  });
});
