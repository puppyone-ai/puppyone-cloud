import crypto from 'node:crypto';
import { expect } from '@playwright/test';

// Exercise the public protocol through API -> separate gateway -> database.
// No SDK account, host filesystem, real device or provider token is involved.
export async function checkPersonalComputer(request, api, session, outsider) {
  const base = api + '/api/v1/hosts';
  const headers = { Authorization: 'Bearer ' + session.access_token };
  const discovery = await request.get(api + '/.well-known/puppyone');
  expect(discovery.ok()).toBe(true);
  expect((await discovery.json()).capabilities).toMatchObject({
    cloudComputers: false, personalComputers: true, billing: false, inference: 'native',
  });
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const key = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
  const registered = await request.post(base + '/devices', {
    headers, data: { public_key: key, name: 'Install test', platform: 'linux' },
  });
  expect(registered.status()).toBe(201);
  const { device_id: device } = await registered.json();
  const owner = JSON.parse(Buffer.from(session.access_token.split('.')[1], 'base64url')).sub;
  const timestamp = Math.floor(Date.now() / 1000);
  const sign = (...args) => crypto.sign(null, Buffer.from(args.join('\n')), privateKey).toString('base64');
  const path = base + '/devices/' + device;
  const challenge = await request.post(path + '/device-challenge', {
    data: { owner, timestamp, signature: sign('puppyone-device-challenge-v1', owner, device, timestamp) },
  });
  expect(challenge.status()).toBe(200);
  const { challenge_id, epoch, nonce } = await challenge.json();
  const socket = new WebSocket(path.replace(/^http/, 'ws') + '/connect');
  try {
    const frame = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Device handshake timed out')), 15000);
      socket.onopen = () => socket.send(JSON.stringify({
        owner, challenge_id, epoch, nonce, protocol: 1, app_version: '1.0.0',
        boot_id: crypto.randomUUID(), signature: sign('puppyone-device-v1', owner, device, challenge_id, epoch, nonce),
      }));
      socket.onmessage = e => { clearTimeout(deadline); resolve(JSON.parse(e.data)); };
      socket.onclose = e => { clearTimeout(deadline); reject(new Error('Device closed ' + e.code)); };
    });
    expect(frame).toMatchObject({ type: 'ready', epoch });
    const devices = async user => {
      const response = await request.get(base, { headers: { Authorization: 'Bearer ' + user.access_token } });
      expect(response.ok()).toBe(true);
      return (await response.json()).devices;
    };
    expect(await devices(session)).toContainEqual(expect.objectContaining({ id: device, online: true }));
    expect((await devices(outsider)).some(d => d.id === device)).toBe(false);
  } finally {
    socket.close();
  }
}
