import { expect, it } from 'vitest';
import { formatDateTime } from '../src/lib/date-time';
import { splitConfirmLabel } from '../src/lib/split-confirm';

it.each([
  ['a fork without a workspace', false, null, 'Confirm'],
  [
    'a coding fork not measured yet',
    true,
    null,
    'Confirm: its workspace is copied, size not measured yet',
  ],
  [
    'a coding fork of a few megabytes',
    true,
    { bytes: 5 * 1024 ** 2, measuredAt: 0 },
    `Confirm: its workspace is copied, about 5 MB, as of ${formatDateTime(0)}`,
  ],
  [
    'a coding fork of gigabytes',
    true,
    { bytes: 2.5 * 1024 ** 3, measuredAt: 0 },
    `Confirm: its workspace is copied, about 2.5 GB, as of ${formatDateTime(0)}`,
  ],
])('asks to confirm the split of %s', (_case, coding, workspaceSize, label) => {
  expect(splitConfirmLabel({ coding }, { workspaceSize })).toBe(label);
});
