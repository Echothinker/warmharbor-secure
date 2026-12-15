// Business time is injectable. Security, I/O and accounting keep real time.
// No global Date/timer mutation and no environment variable grants a clock.
import { performance } from 'node:perf_hooks';
const wallNow = Date.now.bind(Date);
const monotonic = performance.now.bind(performance);
const nativeTimeout = globalThis.setTimeout.bind(globalThis);
const nativeInterval = globalThis.setInterval.bind(globalThis);
const cancelTimeout = globalThis.clearTimeout.bind(globalThis);
const cancelInterval = globalThis.clearInterval.bind(globalThis);

export const realClock = Object.freeze({
  now: wallNow, monotonic,
  setTimeout: (fn, ms) => nativeTimeout(fn, ms),
  clearTimeout: cancelTimeout,
  setInterval: (fn, ms) => nativeInterval(fn, ms),
  clearInterval: cancelInterval,
});

export const businessClock = Object.freeze({
  now: () => Date.now(),
  setTimeout: (fn, ms, _metadata) => nativeTimeout(fn, ms),
  clearTimeout: cancelTimeout,
  setInterval: (fn, ms, _metadata) => nativeInterval(fn, ms),
  clearInterval: cancelInterval,
});

export function assertBusinessClock(clock) {
  for (const name of ['now', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']) {
    if (typeof clock?.[name] !== 'function') throw new TypeError(`Business clock missing ${name}`);
  }
  if (!Number.isFinite(clock.now())) throw new TypeError('Invalid business clock time');
  return clock;
}

// Interactive clock only; use VirtualScheduler for registered business jobs.
export function createAcceleratedClock({ startAt = realClock.now(), real = realClock } = {}) {
  let base = Number(startAt), anchor = real.monotonic(), multiplier = 1, paused = false;
  if (!Number.isFinite(base)) throw new TypeError('Invalid startAt');
  const now = () => base + (paused ? 0 : Math.max(0, real.monotonic() - anchor) * multiplier);
  const freeze = () => { base = now(); anchor = real.monotonic(); };
  return {
    now,
    setTo(value) {
      const next=Number(value); if (!Number.isFinite(next) || next < now()) throw new RangeError('Business time cannot move backwards');
      base=next; anchor=real.monotonic(); return now();
    },
    advance(ms) {
      if (!Number.isFinite(ms) || ms < 0) throw new RangeError('advance requires nonnegative finite milliseconds');
      if (!paused) { freeze(); base+=ms; } return now();
    },
    setMultiplier(rate) {
      if (!Number.isFinite(rate) || rate <= 0 || rate > 1e9) throw new RangeError('Invalid multiplier');
      freeze(); multiplier=rate; return rate;
    },
    pause() { freeze(); paused=true; },
    resume() { anchor=real.monotonic(); paused=false; },
    isPaused: () => paused,
    getMultiplier: () => multiplier,
  };
}
