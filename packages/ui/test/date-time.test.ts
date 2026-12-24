import { expect, it } from 'vitest';
import { formatTimeAgo } from '../src/lib/date-time';

it('says roughly how long ago a moment was', () => {
  const now = 100 * 24 * 3_600_000;
  const ago = (milliseconds: number) => formatTimeAgo(now - milliseconds, now);
  expect(ago(30_000)).toBe('just now');
  expect(ago(5 * 60_000)).toBe('5 min ago');
  expect(ago(19 * 3_600_000 + 40 * 60_000)).toBe('19 h ago');
  expect(ago(24 * 3_600_000)).toBe('1 day ago');
  expect(ago(3 * 24 * 3_600_000)).toBe('3 days ago');
});
