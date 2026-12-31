import type { DebouncedFunction as Debounce } from "debounce";
import debounce from "debounce";

type DebounceFunction<TPayload> = Debounce<(payload: TPayload) => void> & {
  unregister: () => void;
};
type CollectingFunction<TPayload> = (key: string, buffer: TPayload[]) => void;

export class DebounceContext<TPayload> {
  private readonly buffers = new Map<string, TPayload[]>();
  private readonly debouncers = new Map<string, DebounceFunction<TPayload>>();

  constructor(private readonly fn: CollectingFunction<TPayload>) {}

  public get(key: string, wait: number) {
    if (!this.debouncers.has(key)) {
      this.debouncers.set(key, this.createDebouncer(key, wait));
    }
    return this.debouncers.get(key)!;
  }

  private getBuffer(key: string) {
    if (!this.buffers.has(key)) {
      this.buffers.set(key, []);
    }
    return this.buffers.get(key)!;
  }

  private createDebounceCallback(key: string, wait: number) {
    return debounce(() => {
      const buffer = this.getBuffer(key);
      if (buffer.length) {
        this.buffers.delete(key);
        this.fn(key, buffer);
      }
    }, wait);
  }

  private createDebouncer(
    key: string,
    wait: number,
  ): DebounceFunction<TPayload> {
    const bufferedFn = this.createDebounceCallback(key, wait);
    const debouncer = (payload: TPayload) => {
      this.getBuffer(key).push(payload);
      bufferedFn();
    };
    const fn = Object.assign(debouncer, {
      clear: () => bufferedFn.clear(),
      flush: () => bufferedFn.flush(),
      trigger: () => bufferedFn.trigger(),
      unregister: () => {
        this.unregister(key);
      },
    });
    // Object.assign copies a getter's value once, isPending would stay false
    Object.defineProperty(fn, "isPending", {
      get: () => bufferedFn.isPending,
    });
    return fn as DebounceFunction<TPayload>;
  }

  isPending(key: string): boolean {
    return (this.buffers.get(key)?.length ?? 0) > 0;
  }

  discard(key: string, match: (payload: TPayload) => boolean) {
    const buffer = this.buffers.get(key);
    if (buffer) {
      this.buffers.set(
        key,
        buffer.filter((payload) => !match(payload)),
      );
    }
  }

  unregisterAll() {
    for (const key of [...this.debouncers.keys()]) {
      this.unregister(key);
    }
  }

  private unregister(key: string) {
    const debouncer = this.debouncers.get(key);
    if (!debouncer) {
      return;
    }
    debouncer.clear();
    this.buffers.delete(key);
    this.debouncers.delete(key);
  }
}
