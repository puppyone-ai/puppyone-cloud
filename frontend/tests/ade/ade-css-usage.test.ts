import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../..');
const SOURCE_DIRS = ['features', 'components', 'app', 'lib'];
/** Class names built at runtime, e.g. `ade-syn-${token.kind}`. */
const DYNAMIC_PREFIXES = ['ade-syn-'];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

describe('ADE stylesheet', () => {
  it('styles only classes the ADE still renders', () => {
    const css = readFileSync(path.join(ROOT, 'features/ade/ade.css'), 'utf8');
    const classes = new Set([...css.matchAll(/\.(ade-[A-Za-z0-9_-]+)/g)].map(match => match[1]));
    const code = SOURCE_DIRS.flatMap(dir => sources(path.join(ROOT, dir)))
      .map(file => readFileSync(file, 'utf8'))
      .join('\n');
    const unused = [...classes].filter(
      name => !code.includes(name) && !DYNAMIC_PREFIXES.some(prefix => name.startsWith(prefix)),
    );
    expect(unused).toEqual([]);
  });
});
