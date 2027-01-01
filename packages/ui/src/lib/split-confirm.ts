import type { Fork, ForkRun } from '@shared/types';
import { formatDateTime } from './date-time';

// A workspace's size, rounded as a person reads it.
export function formatSize(bytes: number) {
  const gigabytes = bytes / 1024 ** 3;
  if (gigabytes >= 1) return `${gigabytes.toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

// What confirming a split says: for a coding fork, that its workspace is copied, and about how
// much, as the runner last measured it.
export function splitConfirmLabel(
  fork: Pick<Fork, 'coding'>,
  run: Pick<ForkRun, 'workspaceSize'> | null,
) {
  if (!fork.coding) return 'Confirm';
  const size = run?.workspaceSize;
  const measured = size
    ? `about ${formatSize(size.bytes)}, as of ${formatDateTime(size.measuredAt)}`
    : 'size not measured yet';
  return `Confirm: its workspace is copied, ${measured}`;
}
