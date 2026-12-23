#!/usr/bin/env node
/**
 * Vendors the PuppyOne Desktop (Electron) shared UI into the web frontend.
 *
 * The Desktop repository's `src/shared-ui` is the source of truth for product
 * UI that is safe to run in any browser (React + DOM only). The web frontend
 * consumes it unchanged: files keep their Desktop-relative paths inside this
 * package, so a re-sync is a plain copy and `--check` can prove that nobody
 * edited the vendored code in place.
 *
 *   node packages/desktop-ui/scripts/sync-from-desktop.mjs --repo ~/project/puppyone
 *   # Defaults to the recorded commit. Pass --ref only for an intentional update.
 *   node packages/desktop-ui/scripts/sync-from-desktop.mjs --check
 *
 * Web-specific behaviour belongs in web adapters, never in the vendored tree.
 * The only exception is `patches/*.patch`: minimal, documented runtime fixes
 * (for example React 19 attribute semantics) applied in order after every
 * copy. Their names are recorded in PROVENANCE.json, and the recorded hashes
 * are taken after patching, so `--check` still rejects any other edit.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontendRoot = path.resolve(packageRoot, '..', '..');
const provenancePath = path.join(packageRoot, 'PROVENANCE.json');
const patchesDir = path.join(packageRoot, 'patches');

/** Locale namespaces the shared UI reads (`t("editor.*")`, `t("shared-ui.*")`, ...). */
const LOCALE_NAMESPACES = ['common', 'editor', 'shared-ui', 'workspace'];

/** Desktop paths copied verbatim into this package (directories end with `/`). */
const PACKAGE_PATHS = [
  'src/shared-ui/',
  'src/lib/localization/',
  'src/styles/tokens.css',
  'src/styles/fallback-theme.generated.css',
  'src/styles/typography/foundations.css',
  'src/styles/typography/locales.css',
  'src/styles/typography/roles.css',
  'shared/fileFormats.json',
  'shared/presetViewerManifest.js',
  'shared/presetViewerManifest.json',
  'shared/presetViewerManifest.d.ts',
  'shared/appPreviewManifest.js',
  'shared/appPreviewManifest.d.ts',
  'locales/manifest.json',
];

/** Desktop `public/` files the shared UI references at runtime, copied into web `public/`. */
// Agent artwork is generated from the provider catalog, including legacy URLs.
const PUBLIC_PATHS = ['public/fonts/', 'public/assets/icons/integrations/', 'public/assets/icons/ui/', 'public/assets/brand/puppy/'];

function parseArgs(argv) {
  const args = { check: false, repo: null, ref: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') args.check = true;
    else if (arg === '--repo') args.repo = argv[++i];
    else if (arg === '--ref') args.ref = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function walk(root) {
  if (!existsSync(root)) return [];
  if (statSync(root).isFile()) return [root];
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(root, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

function localeFiles(repo, ref) {
  const listing = execFileSync('git', ['-C', repo, 'ls-tree', '--name-only', `${ref}:locales/renderer`], {
    encoding: 'utf8',
  });
  return listing
    .split('\n')
    .filter(Boolean)
    .flatMap(locale => LOCALE_NAMESPACES.map(ns => `locales/renderer/${locale}/${ns}.json`));
}

/** Files on disk for one declared path, relative to its destination root. */
function managedFiles(destRoot, declared) {
  return declared.flatMap(entry => walk(path.join(destRoot, entry)).map(f => path.relative(destRoot, f)));
}

function patchNames() {
  return existsSync(patchesDir)
    ? readdirSync(patchesDir).filter(name => name.endsWith('.patch')).sort()
    : [];
}

function sync({ repo, ref }) {
  if (!repo) throw new Error('--repo <Desktop checkout> is required');
  const revision = ref ?? JSON.parse(readFileSync(provenancePath, 'utf8')).commit;
  const commit = execFileSync('git', ['-C', repo, 'rev-parse', revision], { encoding: 'utf8' }).trim();
  const packagePaths = [...PACKAGE_PATHS, ...localeFiles(repo, commit)];
  const staging = mkdtempSync(path.join(tmpdir(), 'desktop-ui-'));
  try {
    const archive = path.join(staging, 'desktop.tar');
    execFileSync('git', ['-C', repo, 'archive', '-o', archive, commit, ...packagePaths, ...PUBLIC_PATHS]);
    execFileSync('tar', ['-x', '-f', archive, '-C', staging]);

    for (const entry of packagePaths) rmSync(path.join(packageRoot, entry), { recursive: true, force: true });
    for (const entry of packagePaths) {
      const destination = path.join(packageRoot, entry);
      mkdirSync(path.dirname(destination), { recursive: true });
      cpSync(path.join(staging, entry), destination, { recursive: true });
    }
    for (const entry of PUBLIC_PATHS) {
      const destination = path.join(frontendRoot, entry);
      rmSync(destination, { recursive: true, force: true });
      mkdirSync(path.dirname(destination), { recursive: true });
      cpSync(path.join(staging, entry), destination, { recursive: true });
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  const patches = patchNames();
  for (const name of patches) {
    execFileSync('patch', ['-p1', '--forward', '--silent', '-d', packageRoot, '-i', path.join(patchesDir, name)]);
  }

  const files = {};
  for (const rel of managedFiles(packageRoot, packagePaths).sort()) files[rel] = sha256(path.join(packageRoot, rel));
  const publicFiles = {};
  for (const rel of managedFiles(frontendRoot, PUBLIC_PATHS).sort()) {
    publicFiles[rel] = sha256(path.join(frontendRoot, rel));
  }
  const provenance = {
    source: 'puppyone-ai/puppyone (PuppyOne Desktop, Electron renderer)',
    commit,
    patches,
    packagePaths,
    publicPaths: PUBLIC_PATHS,
    files,
    publicFiles,
  };
  writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);
  console.log(
    `desktop-ui: vendored ${Object.keys(files).length} files + ${Object.keys(publicFiles).length} public files from ${commit}` +
      (patches.length ? `, ${patches.length} web patch(es) applied` : ''),
  );
}

function check() {
  const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'));
  const errors = [];
  if (JSON.stringify(patchNames()) !== JSON.stringify(provenance.patches)) {
    errors.push('patches/ must contain exactly the patches listed in PROVENANCE.json');
  }
  const verify = (root, declared, recorded) => {
    const onDisk = new Set(managedFiles(root, declared));
    for (const [rel, hash] of Object.entries(recorded)) {
      if (!onDisk.has(rel)) errors.push(`missing vendored file: ${rel}`);
      else if (sha256(path.join(root, rel)) !== hash) errors.push(`vendored file edited in place: ${rel}`);
      onDisk.delete(rel);
    }
    for (const rel of onDisk) errors.push(`unvendored file inside a vendored path: ${rel}`);
  };
  verify(packageRoot, provenance.packagePaths, provenance.files);
  verify(frontendRoot, provenance.publicPaths, provenance.publicFiles);
  if (errors.length) {
    console.error(errors.join('\n'));
    console.error('Re-sync from the Desktop repository instead of editing vendored files.');
    process.exit(1);
  }
  console.log(`desktop-ui: ${Object.keys(provenance.files).length} vendored files match ${provenance.commit.slice(0, 9)}`);
}

const args = parseArgs(process.argv.slice(2));
if (args.check) check();
else sync(args);
