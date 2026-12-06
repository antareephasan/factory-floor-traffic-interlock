/**
 * Keyed async serializer: every task for the same key runs strictly after the
 * previous one settles, while different keys run independently.
 *
 * Used by the junction manager so telemetry, commands, controller ACKs and
 * timer ticks for one junction can never interleave, without introducing a
 * global lock across junctions.
 */

export class KeyedSerializer {
  private readonly tails = new Map<string, Promise<void>>();

  /** Number of keys with queued or running work (for diagnostics/tests). */
  get activeKeys(): number {
    return this.tails.size;
  }

  /**
   * Runs `task` after all previously enqueued tasks for `key` have settled.
   * A rejected task never blocks the queue: the next task still runs.
   */
  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    // `previous.then(onFulfilled, onRejected)` absorbs the previous failure.
    const tail = previous.then(
      () => gate,
      () => gate,
    );
    this.tails.set(key, tail);

    return previous
      .catch(() => undefined)
      .then(task)
      .finally(() => {
        release();
        if (this.tails.get(key) === tail) this.tails.delete(key);
      });
  }
}
