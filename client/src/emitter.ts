/** A minimal typed event emitter that works in browsers as well as Node. */
type Listener = (...args: unknown[]) => void;

export class Emitter<Events extends Record<string, unknown[]>> {
  private readonly listeners = new Map<keyof Events, Set<Listener>>();

  on<K extends keyof Events>(event: K, listener: (...args: Events[K]) => void): () => void {
    const set = this.listeners.get(event) ?? new Set<Listener>();
    const stored = listener as unknown as Listener;
    set.add(stored);
    this.listeners.set(event, set);
    return () => set.delete(stored);
  }

  /** Resolves with the arguments of the next `event` that satisfies `match`. */
  once<K extends keyof Events>(event: K, match: (...args: Events[K]) => boolean = () => true): Promise<Events[K]> {
    return new Promise((resolve) => {
      const off = this.on(event, (...args) => {
        if (!match(...args)) return;
        off();
        resolve(args);
      });
    });
  }

  protected emit<K extends keyof Events>(event: K, ...args: Events[K]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
  }
}
