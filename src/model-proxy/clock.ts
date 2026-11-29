// The clock the model controller measures and waits with. Its time is in milliseconds
// from an arbitrary start, so only differences mean anything.
//
// A scale above 1 runs it faster than real time: with scale 1000 a 30-second backoff
// waits 30 ms and a call that takes 40 ms is measured as 40 seconds. Tests use it so
// the 60-minute outage limit passes in under 4 seconds; production keeps scale 1.

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** A signal that aborts after `ms` of this clock's time. */
  timeout(ms: number): AbortSignal;
}

export function scaledClock(scale = 1): Clock {
  if (!(scale > 0)) throw new Error(`The model time scale must be a positive number, not ${scale}.`);
  const real = (ms: number): number => Math.max(0, ms / scale);
  return {
    now: () => performance.now() * scale,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, real(ms))),
    timeout: (ms) => AbortSignal.timeout(Math.max(1, Math.round(real(ms)))),
  };
}
