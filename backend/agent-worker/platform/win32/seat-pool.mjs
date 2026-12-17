// One trusted broker per RDS host. Endpoints are provisioned by the host, never
// supplied by tasks. A restarted broker must attest clean seats before lending.
export class SeatPool {
  #organization;
  #seats = new Map();

  constructor(organization, seats) {
    if (!organization) throw new Error('Missing organization');
    this.#organization = organization;
    const users = new Set();
    const sessions = new Set();
    for (const { id, sid, session, endpoint } of seats) {
      if (!id || !sid || !Number.isSafeInteger(session) || session <= 0 ||
          this.#seats.has(id) || users.has(sid) || sessions.has(session)) {
        throw new Error('Invalid or duplicate seat identity');
      }
      users.add(sid);
      sessions.add(session);
      this.#seats.set(id, { sid, session, endpoint, state: 'unchecked' });
    }
  }

  state(id) { return this.#seats.get(id)?.state; }

  async #verify(seat, requireClean) {
    const actual = await seat.endpoint.inspect();
    if (actual.sid !== seat.sid || actual.session !== seat.session || actual.active !== true ||
        actual.driverReady !== true || (requireClean && actual.clean !== true)) {
      throw new Error('Unverified interactive desktop');
    }
  }

  async acquire(organization, id) {
    const seat = this.#seats.get(id);
    if (organization !== this.#organization || !seat || !['unchecked', 'idle'].includes(seat.state)) {
      throw new Error('Seat unavailable');
    }
    // Reserve before the first await. Never fall back to the active console.
    seat.state = 'checking';
    try {
      await this.#verify(seat, true);
    } catch (error) {
      seat.state = 'isolated';
      throw error;
    }
    seat.state = 'held';
    let closed = false;
    const check = () => {
      if (closed || seat.state !== 'held') throw new Error('Lease not usable');
    };
    return Object.freeze({
      call: async (tool, input) => {
        check();
        seat.state = 'executing';
        try {
          await this.#verify(seat, false);
          const result = await seat.endpoint.call(tool, input);
          seat.state = 'held';
          return result;
        } catch (error) {
          seat.state = 'isolated';
          throw error;
        }
      },
      release: async () => {
        check();
        closed = true;
        seat.state = 'cleaning';
        try {
          await seat.endpoint.reset();
          await this.#verify(seat, true);
          seat.state = 'idle';
        } catch (error) {
          seat.state = 'isolated';
          throw error;
        }
      },
    });
  }
}
