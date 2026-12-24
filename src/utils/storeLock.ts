/**
 * Runs `fn` while holding an exclusive lock on a store file. The lock spans every window
 * of the app, since they all share the same stores. Not reentrant: `fn` must not call
 * anything that takes the same lock.
 */
export function withStoreLock<T>(storeFile: string, fn: () => Promise<T>): Promise<T> {
  return navigator.locks.request(`store:${storeFile}`, fn) as Promise<T>;
}
