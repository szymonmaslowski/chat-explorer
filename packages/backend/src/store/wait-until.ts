import type { EventBus } from './event-bus.js';

// Resolves with the first truthy result of `check`, tried now and after every event, or with null
// once `waitMs` has passed or the request was aborted.
export function waitUntil<Result>(
  bus: EventBus,
  check: () => Result | null,
  waitMs: number,
  signal?: AbortSignal,
): Promise<Result | null> {
  const immediate = check();
  if (immediate !== null) return Promise.resolve(immediate);
  return new Promise((resolve, reject) => {
    const cleanUp = () => {
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (result: Result | null) => {
      cleanUp();
      resolve(result);
    };
    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(null), waitMs);
    // Deferred, so the check sees the change after every subscriber has handled the event. A check
    // that throws, as for a lease that ended meanwhile, fails the wait instead of the process.
    const unsubscribe = bus.subscribe(() =>
      queueMicrotask(() => {
        let result: Result | null;
        try {
          result = check();
        } catch (error) {
          cleanUp();
          reject(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        if (result !== null) finish(result);
      }),
    );
    signal?.addEventListener('abort', onAbort);
  });
}
