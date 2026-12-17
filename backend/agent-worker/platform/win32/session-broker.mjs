import { setTimeout as delay } from 'node:timers/promises';

// Measurements must come from the trusted seat endpoint, not from an Agent.
export function readiness(expected, actual, requireClean = true) {
  if (!actual || !expected.sid || !expected.generation ||
      actual.sid !== expected.sid || actual.generation !== expected.generation) return 'identityMismatch';
  if (!Number.isSafeInteger(actual.session) || actual.session <= 0 || actual.active !== true) {
    return 'sessionPreparing';
  }
  if (expected.session !== undefined && expected.session !== actual.session) return 'identityMismatch';
  if (actual.hostOnline !== true) return 'hostStarting';
  if (actual.driverReady !== true) return 'driverStarting';
  if (actual.frameReady !== true) return 'screenPreparing';
  if (requireClean && actual.clean !== true) return 'dirty';
  return 'ready';
}

// One broker per trusted binding. The provider owns creation of a fresh interactive
// desktop. Never select another user's active console or change a login policy.
export class SessionBroker {
  #pending;
  #endpoint;
  #expected;
  #state = 'cold';

  constructor({ sid, generation, endpoint }) {
    if (!sid || !generation || !endpoint) throw new Error('Missing desktop binding');
    this.#expected = Object.freeze({ sid, generation });
    this.#endpoint = endpoint;
  }

  get state() { return this.#state; }

  prepare({ timeoutMs = 90000, intervalMs = 1000 } = {}) {
    if (this.#pending) return this.#pending;
    if (this.#state === 'isolated') return Promise.reject(new Error('Seat isolated'));
    this.#pending = this.#prepare(timeoutMs, intervalMs).finally(() => { this.#pending = null; });
    return this.#pending;
  }

  async #prepare(timeoutMs, intervalMs) {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const expired = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Desktop preparation timed out')), { once: true });
    });
    try {
      this.#state = 'provisioning';
      await Promise.race([this.#endpoint.ensureDesktop(this.#expected, signal), expired]);
      for (;;) {
        const actual = await Promise.race([this.#endpoint.inspect(signal), expired]);
        this.#state = readiness(this.#expected, actual);
        if (this.#state === 'identityMismatch' || this.#state === 'dirty') {
          throw new Error('Desktop binding or cleanup failed');
        }
        if (this.#state === 'ready') return Object.freeze({ ...this.#expected, session: actual.session });
        await Promise.race([delay(intervalMs, undefined, {signal}), expired]);
      }
    } catch (error) {
      this.#state = 'isolated';
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
