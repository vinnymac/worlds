export class RunChange {
  private waiters = new Set<() => void>();

  notify() {
    for (const wake of this.waiters) wake();
  }

  async wait<T>(read: () => Promise<T>, ready: (value: T) => boolean, timeoutMs: number) {
    let wake = () => {};
    const changed = new Promise<void>((resolve) => {
      wake = resolve;
    });
    this.waiters.add(wake);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const current = await read();
      if (ready(current) || !(timeoutMs > 0)) return current;
      timer = setTimeout(wake, Math.min(5000, timeoutMs));
      await changed;
      return await read();
    } finally {
      this.waiters.delete(wake);
      clearTimeout(timer);
    }
  }
}
