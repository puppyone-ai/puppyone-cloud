/** Build identity covers the shipped executable files, independently of provider. */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
const root = new URL('.', import.meta.url).pathname;
const hash = createHash('sha256');
const profile = process.env.PUPPYONE_SANDBOX_PROFILE || 'base';
async function visit(directory) {
  for (const entry of (await readdir(directory, {withFileTypes: true})).sort((a,b) => a.name.localeCompare(b.name, 'en'))) {
    if (entry.name === 'node_modules' || entry.name === 'runtime-manifest.json' || entry.name === 'target') continue;
    const file = join(directory, entry.name);
    const rel = relative(root, file);
    if (entry.isDirectory()) {
      if (rel === 'screen/tests' || rel === 'screen/stream') continue;
      await visit(file);
    } else if (/\.(mjs|py|json)$/.test(entry.name) || rel.startsWith('screen/')) {
      hash.update(rel); hash.update('\0'); hash.update(await readFile(file)); hash.update('\0');
    }
  }
}
await visit(root);
// Include the compiled native WebRTC streamer binary (if installed in the image)
// in build_id so streamer updates publish a fresh content-addressed image tag.
try {
  const streamerBin = await readFile('/usr/local/bin/puppyone-stream');
  hash.update('/usr/local/bin/puppyone-stream\0');
  hash.update(streamerBin);
  hash.update('\0');
} catch {}
// Profile Features come from sandbox-profiles.json, kept equal to the backend
// catalog (platform/sandbox/catalog.py) by a backend test.
const profiles = JSON.parse(await readFile(new URL('./sandbox-profiles.json', import.meta.url), 'utf8'));
if (!Object.hasOwn(profiles, profile)) throw new Error(`Unknown sandbox profile: ${profile}`);
hash.update(profile);
await writeFile(new URL('./runtime-manifest.json', import.meta.url), JSON.stringify({
  runtime_protocol: 1, file_protocol: 1,
  capabilities: ['workspace_lifecycle', 'native_files', 'file_watch', 'workspace_shell', 'agent_host', ...profiles[profile].capabilities],
  profile, build_id: hash.digest('hex')
}) + '\n');
