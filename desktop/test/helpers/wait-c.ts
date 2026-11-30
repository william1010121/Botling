// Waits for card T3c (CS-08: wait for the event, never a fixed delay). Use `until` from ../helpers for polling a condition.
import { setImmediate as nextMacrotask } from "node:timers/promises";

/**
 * Lets every promise chain that is already queued run to its end (the microtask queue drains before the next macrotask).
 * For fakes that answer in memory: "the code has had its turn" without a clock. Not for code that waits on a timer or I/O:
 * wait for its event instead.
 */
export const drainMicrotasks = async (rounds = 2): Promise<void> => {
  for (let round = 0; round < rounds; round++) await nextMacrotask();
};
