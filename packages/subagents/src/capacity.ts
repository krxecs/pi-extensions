/**
 * A shared pool of child-run slots. Direct calls acquire or are rejected immediately;
 * workflow steps may wait for a slot to open. Waiters never acquire inside the pool:
 * a wake only signals that capacity may have opened, and the caller rechecks with
 * tryAcquire. This keeps slot accounting honest when several waiters race a release.
 */
export class ChildCapacity {
  private count = 0;
  private notifiers = new Set<() => void>();
  constructor(readonly limit: number) {}

  /** Synchronous acquire. Returns false when the pool is full; callers reject or wait. */
  tryAcquire(): boolean {
    if (this.count >= this.limit) return false;
    this.count++;
    return true;
  }

  /** Returns one slot. Wakes every registered waiter so each can recheck. */
  release(): void {
    this.count = Math.max(0, this.count - 1);
    for (const notify of [...this.notifiers]) notify();
  }

  /**
   * Resolves when a slot may have opened. The promise resolves at most once; stop()
   * removes the waiter so a caller that stops waiting cannot leak a registration.
   */
  onChange(): { promise: Promise<void>; stop: () => void } {
    let stop = () => {};
    const promise = new Promise<void>((resolve) => {
      const notify = () => resolve();
      stop = () => {
        this.notifiers.delete(notify);
      };
      this.notifiers.add(notify);
    });
    return { promise, stop };
  }

  get used(): number {
    return this.count;
  }
}
