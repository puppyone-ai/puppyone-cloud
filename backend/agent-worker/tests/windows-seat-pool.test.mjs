import test from 'node:test';
import assert from 'node:assert/strict';
import { SeatPool } from '../platform/win32/seat-pool.mjs';

function fixture() {
  const actual = { sid: 'user1', session: 1, active: true, driverReady: true, clean: true };
  const calls = [];
  const endpoint = { inspect: async () => actual, call: async tool => calls.push(tool), reset: async () => {} };
  const seat = { id: 'a', sid: 'user1', session: 1, endpoint };
  return { pool: new SeatPool('org', [seat]), actual, calls, seat };
}

test('exact tenant and named seat only, exclusive across awaits, stale handles fenced', async () => {
  const {pool, calls} = fixture();
  await assert.rejects(pool.acquire('other','a'));
  await assert.rejects(pool.acquire('org','missing'));
  const first = pool.acquire('org','a');
  await assert.rejects(pool.acquire('org','a'));
  const lease = await first;
  const action = lease.call('observe');
  await assert.rejects(lease.release());
  await action;
  await lease.release();
  const second = await pool.acquire('org','a');
  await assert.rejects(lease.call('observe'));
  await assert.rejects(lease.release());
  await second.release();
  assert.deepEqual(calls, ['observe']);
});
for (const change of [{sid:'other'}, {session:2}, {active:false}, {driverReady:false}]) {
  test(`identity or health change isolates before dispatch: ${JSON.stringify(change)}`, async () => {
    const {pool, actual, calls} = fixture();
    const lease = await pool.acquire('org','a');
    Object.assign(actual, change);
    await assert.rejects(lease.call('observe'));
    assert.equal(pool.state('a'), 'isolated');
    assert.deepEqual(calls, []);
  });
}
test('dirty desktop is not lent again', async () => {
  const {pool, actual} = fixture();
  const lease = await pool.acquire('org','a');
  actual.clean = false;
  await assert.rejects(lease.release());
  await assert.rejects(pool.acquire('org','a'));
});
test('rejects Session 0 and duplicate identity', () => {
  const {seat} = fixture();
  assert.throws(() => new SeatPool('org',[{...seat,session:0}]));
  assert.throws(() => new SeatPool('org',[seat,{...seat,id:'b'}]));
});
