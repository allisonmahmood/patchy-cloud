/**
 * The limits capability: a fixed-window rate limiter behind one `Limits`
 * service. The interface mirrors Effect's `RateLimiter.consume` (a key, a
 * limit and a window per call, an answer with what is left) so a shared
 * store for a multi-replica deployment is a layer swap, not a consumer
 * change. Quotas are not here: they are database counts owned by the
 * capability that enforces them.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { registry } from "./registry.js";

export interface ConsumeOptions {
  /**
   * What the window is counted for: a source address, a token id. Consumers
   * prefix it with the limit's name, since every limit shares one store.
   */
  readonly key: string;
  /** Attempts admitted per window. */
  readonly limit: number;
  readonly window: Duration.Input;
}

export type ConsumeResult =
  | {
      readonly allowed: true;
      readonly remaining: number;
      readonly retryAfterSeconds: 0;
    }
  | {
      readonly allowed: false;
      /** The key's window is spent, or the host cannot track another key. */
      readonly reason: "rate" | "capacity";
      readonly remaining: 0;
      /** Whole seconds until another attempt may be admitted, at least one. */
      readonly retryAfterSeconds: number;
    };

/**
 * A fixed window's answer: an admitted attempt also says when the window it was spent from ends,
 * in epoch milliseconds, which is how `refund` names that window.
 */
export type WindowResult =
  | (Extract<ConsumeResult, { readonly allowed: true }> & { readonly resetAt: number })
  | Exclude<ConsumeResult, { readonly allowed: true }>;

/**
 * The most keys the in-memory store tracks at once. Past it the limiter fails
 * closed: a key it has never seen is refused until an expired window frees a
 * slot, so a flood of fresh addresses can exhaust memory no faster than it
 * can wait out a window.
 */
export const MAX_TRACKED_KEYS = registry["rate.trackedKeys"].default;

export class Limits extends Context.Service<
  Limits,
  {
    /** Spends one attempt from the key's current window, or reports why not. */
    readonly consume: (options: ConsumeOptions) => Effect.Effect<WindowResult>;
    /**
     * Gives one spent attempt back to the window it was spent from, named by the `resetAt` its
     * `consume` answered: for a limit that counts only failures, such as wrong passwords, whose
     * attempt is spent before it is checked, so overlapping attempts can't all pass, and given
     * back when it succeeds. A window that has ended, a later window of the same key, or one with
     * nothing spent takes nothing back, and a window given everything back is forgotten.
     */
    readonly refund: (spent: {
      readonly key: string;
      readonly resetAt: number;
    }) => Effect.Effect<void>;
  }
>()("@patchy/limits/Limits") {}

interface Window {
  count: number;
  resetAt: number;
}

const retryAfterSeconds = (now: number, resetAt: number) =>
  Math.max(1, Math.ceil((resetAt - now) / 1_000));

/**
 * The in-memory store: one map of windows. A key's own window is replaced
 * when it has expired; the store is only scanned end to end when it is full,
 * which at 10k entries is cheap and rare.
 */
export const make = Effect.sync(() => {
  const windows = new Map<string, Window>();
  // The wall clock may step backwards; a window never does.
  let lastNow = 0;

  const now = Effect.map(Clock.currentTimeMillis, (current) => {
    lastNow = Math.max(lastNow, current);
    return lastNow;
  });

  /** Drops every expired window and answers with the earliest reset among the rest. */
  const pruneExpired = (at: number) => {
    let earliestReset = at + 1_000;
    for (const [key, window] of windows) {
      if (at >= window.resetAt) windows.delete(key);
      else earliestReset = Math.min(earliestReset, window.resetAt);
    }
    return earliestReset;
  };

  const consume = Effect.fn("Limits.consume")(function* (
    options: ConsumeOptions
  ): Effect.fn.Return<WindowResult> {
    const at = yield* now;
    const window = windows.get(options.key);

    if (window !== undefined && at < window.resetAt) {
      if (window.count >= options.limit) {
        return {
          allowed: false,
          reason: "rate",
          remaining: 0,
          retryAfterSeconds: retryAfterSeconds(at, window.resetAt)
        };
      }
      window.count += 1;
      return {
        allowed: true,
        remaining: options.limit - window.count,
        retryAfterSeconds: 0,
        resetAt: window.resetAt
      };
    }

    if (window === undefined && windows.size >= MAX_TRACKED_KEYS) {
      const earliestReset = pruneExpired(at);
      if (windows.size >= MAX_TRACKED_KEYS) {
        return {
          allowed: false,
          reason: "capacity",
          remaining: 0,
          retryAfterSeconds: retryAfterSeconds(at, earliestReset)
        };
      }
    }

    const resetAt = at + Duration.toMillis(options.window);
    windows.set(options.key, { count: 1, resetAt });
    return { allowed: true, remaining: options.limit - 1, retryAfterSeconds: 0, resetAt };
  });

  // Only the window the attempt was spent from takes it back, so a late refund never frees a slot
  // in the key's next window. An emptied window is dropped, so keys that only ever spend and get
  // their attempt back never fill the store.
  const refund = Effect.fn("Limits.refund")(function* (spent: {
    readonly key: string;
    readonly resetAt: number;
  }) {
    const at = yield* now;
    const window = windows.get(spent.key);
    if (window === undefined || window.resetAt !== spent.resetAt || at >= window.resetAt) return;
    window.count -= 1;
    if (window.count <= 0) windows.delete(spent.key);
  });

  return Limits.of({ consume, refund });
});

export const layer = Layer.effect(Limits, make);
