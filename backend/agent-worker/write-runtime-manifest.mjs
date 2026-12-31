/** Build identity covers the shipped executable files, independently of provider. */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('.', import.meta.url));
const hash = createHash('sha256');
const profile = process.env.PUPPYONE_SANDBOX_PROFILE || 'base';
async function visit(directory) {
  for (const entry of (await readdir(directory, {withFileTypes: true})).sort((a,b) => a.name.localeCompare(b.name, 'en'))) {
    if (entry.name === 'node_modules' || entry.name === 'runtime-manifest.json' || entry.name === 'target') continue;
    const file = join(directory, entry.name);
    const rel = relative(root, file).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      if (rel === 'screen/tests' || rel === 'screen/stream' || rel === 'layers/tests') continue;
      await visit(file);
    } else if (
      (/\.(mjs|py|json|cs|cmd)$/.test(entry.name) && !entry.name.endsWith('.test.mjs')) ||
      rel === 'image-recipe.sha256' ||
      rel.startsWith('screen/') ||
      (rel.startsWith('layers/') && !entry.name.endsWith('.test.mjs'))
    ) {
      hash.update(rel); hash.update('\0'); hash.update(await readFile(file)); hash.update('\0');
    }
  }
}
await visit(root);
// Include compiled native binaries (if installed in the image) in build_id so
// streamer or Cua Driver updates publish a fresh content-addressed image tag.
// Record actual shipped bytes. A profile cannot manufacture installation evidence.
const systemPackages = {};
const nativeBins = process.platform === 'win32'
  ? {
      'puppyone-stream': 'C:\\ProgramData\\PuppyOne\\bin\\puppyone-stream.exe',
      'cua-driver': 'C:\\ProgramData\\PuppyOne\\bin\\cua-driver.exe',
    }
  : {
      'puppyone-stream': '/usr/local/bin/puppyone-stream',
      'cua-driver': '/usr/local/libexec/cua-driver',
      'puppyone-server': join(root, 'host/bin/puppyone-host'),
      'puppyone-cli': join(root, 'host/bin/puppyone'),
    };
for (const [id, binPath] of Object.entries(nativeBins)) {
  try {
    const bin = await readFile(binPath);
    if (!bin.length) throw new Error(`Empty system package ${id}`);
    systemPackages[id] = createHash('sha256').update(bin).digest('hex');
    hash.update(`${id}\0`).update(bin).update('\0');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
const carriesCli = Boolean(systemPackages['puppyone-cli']);
// Validate the installed copies during image construction. Source-only probes
// (including legacy Host-only images) do not inspect the developer's home.
if (process.argv[2] === '--installed-root' && carriesCli) {
  const image = process.argv[3];
  const installed = await readFile(join(image, 'usr/local/bin/puppyone'));
  if (createHash('sha256').update(installed).digest('hex') !== systemPackages['puppyone-cli']) {
    throw new Error('Installed PuppyOne CLI differs from the pinned artifact');
  }
  const readSkill = agent => readFile(join(image, 'home/node', agent, 'skills/puppyone/SKILL.md'));
  const [general, claude] = await Promise.all([readSkill('.agents'), readSkill('.claude')]);
  if (!general.length || !general.equals(claude)) {
    throw new Error('Installed PuppyOne Skill entries must agree');
  }
  systemPackages['puppyone-skill'] = createHash('sha256').update(general).digest('hex');
  hash.update('puppyone-skill\0').update(general).update('\0');
}
// Profile Features come from sandbox-profiles.json, kept equal to the backend
// catalog (platform/sandbox/catalog.py) by a backend test. Because the unified
// image serves both headless Project Host VMs (`base`) and screen-enabled
// Personal Agent VMs (`personal_agent`), the `base` image manifest declares the
// shipped desktop capabilities while `catalog.py` enforces policy per profile.
const profiles = JSON.parse(await readFile(new URL('./sandbox-profiles.json', import.meta.url), 'utf8'));
if (!Object.hasOwn(profiles, profile)) throw new Error(`Unknown sandbox profile: ${profile}`);
// The PuppyOne Host is declared only by an image that carries it (the release
// gate then refuses an image without the Host for a profile that needs one).
const carriesHost = Boolean(systemPackages['puppyone-server']);
const shippedCapabilities = [...new Set([
  ...profiles[profile].capabilities,
  ...(carriesCli ? ['puppyone_cli'] : []),
  ...(profile === 'base' ? (profiles.personal_agent?.capabilities || []) : []),
])].filter(capability => (capability !== 'puppyone_host' || carriesHost)
  && (capability !== 'puppyone_cli' || carriesCli));
hash.update(profile);
await writeFile(new URL('./runtime-manifest.json', import.meta.url), JSON.stringify({
  runtime_protocol: 1, file_protocol: 1,
  capabilities: ['workspace_lifecycle', 'native_files', 'file_watch', 'workspace_shell', ...shippedCapabilities],
  system_packages: systemPackages,
  profile, build_id: hash.digest('hex')
}) + '\n');
