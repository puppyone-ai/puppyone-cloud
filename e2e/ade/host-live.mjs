// Explicit opt-in only. An authenticated read can wake a computer. Run against a
// disposable QA project with a seeded, completed turn; never send or approve one.
//   ADE_HOST_CHECK=qa node ade/host-live.mjs  (set the six ADE_QA_* variables below)
import { test } from 'node:test';

function required(key) {
  const value = process.env[`ADE_QA_${key}`];
  if (!value) throw new Error(`Missing ADE_QA_${key}`);
  return value;
}
function check(value, label) {
  // Don't put host data, paths, prompts or credentials into the test reporter.
  if (!value) throw new Error(`Host acceptance failed: ${label}`);
}

test('QA Host: two clients recover the same completed session, receipt and SSE cursor', { timeout: 90000 }, async () => {
  check(process.env.ADE_HOST_CHECK === 'qa', 'requires explicit opt-in to a QA computer');
  const url = new URL(required('ORIGIN'));
  check(url.protocol === 'https:' && url.href === `${url.origin}/`, 'expected HTTPS origin');
  const token = required('TOKEN');
  const project = required('PROJECT');
  const sid = required('SESSION');
  const rid = required('RUN');
  const request = required('REQUEST');
  for (const id of [project, sid, rid, request]) check(/^[\w-]+$/.test(id), 'invalid fixture identifier');
  const read = async path => {
    const res = await fetch(`${url.origin}/api/v1/projects/${project}/host/${path}`, {
      headers: { Authorization: `Bearer ${token}` }, method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
    });
    check(res.ok, `HTTP ${res.status}`);
    check(res.headers.get('cache-control')?.includes('no-store'), 'private response cache policy');
    return res;
  };
  const snapshot = `runs/${rid}?session_id=${sid}`;
  const results = await Promise.all([snapshot, `requests/${request}`, snapshot].map(async path => (await read(path)).json()));
  const first = results[0];
  for (const run of results) {
    check(run.project_id === project && run.session_id === sid && run.id === rid && run.request_id === request, 'receipt ownership');
    check(run.state === 'succeeded' && run.sequence === first.sequence && run.sequence > 0, 'completed fixture expected');
    check(run.snapshot.text === first.snapshot.text && first.snapshot.text.length > 0, 'snapshot divergence');
  }
  const res = await read(`runs/${rid}/events?session_id=${sid}&after=${first.sequence - 1}`);
  check(res.headers.get('content-type')?.startsWith('text/event-stream'), 'SSE type');
  const frames = (await res.text()).split(/\r?\n\r?\n/).filter(frame => /^id:/m.test(frame));
  check(frames.length === 1 && Number(/^id: *(\d+)/m.exec(frames[0])?.[1]) === first.sequence, 'last-frame resume');
  const last = JSON.parse(/^data: *(.*)$/m.exec(frames[0])?.[1] ?? 'null');
  check(last?.state === first.state && last.id === rid && last.session_id === sid, 'terminal identity');
});
