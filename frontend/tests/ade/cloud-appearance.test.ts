import { describe, expect, it } from 'vitest';
import { blake3Short } from '@/features/ade/computer/blake3';
import {
  cloudDeterministicIdentity,
  identityFromAppearance,
  identityToAppearance,
  parseShapeId,
} from '@/features/ade/computer/cloudAppearance';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const utf8 = (text: string) => new TextEncoder().encode(text);

describe('cloud machine appearance (desktop parity)', () => {
  it('hashes like the desktop blake3 crate', () => {
    expect(hex(blake3Short(new Uint8Array()))).toBe('af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262');
    expect(hex(blake3Short(utf8('abc')))).toBe('6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85');
    // Values printed by blake3 1.8.7 (Rust), the crate the desktop links.
    expect(hex(blake3Short(utf8('01a25197-7860-7818-b275-5e4aead59cf1')))).toBe(
      '03c7044d171a7426974bd82f2459028a6ec8b17d212db08449fcd204237c17c7',
    );
    const long = new Uint8Array(200).map((_, i) => i % 251);
    expect(hex(blake3Short(long))).toBe('f9c991a91ce818ab00f3bf22cef993a2f8d9ab0206f2b9efcef063bb19046966');
  });

  it('gives a legacy machine the same look on every device, whatever the list order', () => {
    const id = '01a25197-7860-7818-b275-5e4aead59cf1';
    const look = cloudDeterministicIdentity(id);
    expect(look).toEqual(cloudDeterministicIdentity(id));
    expect(look.color).not.toBe(0x5f6670);
    const library = new AdeLibraryStore('appearance-test');
    expect(library.resolveIdentity(id)).toEqual(look);
  });

  it('round-trips the desktop wire format and keeps unknown keys', () => {
    const wire = identityToAppearance(
      { shape: 'macpro13', color: 0x9c7c57, banner: { kind: 'livery', family: 'tartan', seed: 777 } },
      { version: 1, future_field: 'keep' },
    );
    expect(wire).toEqual({
      version: 1,
      future_field: 'keep',
      shape: 'macpro13',
      color: '#9C7C57',
      banner: { kind: 'livery', family: 'tartan', seed: 777 },
    });
    const back = identityFromAppearance('p', wire, { name: 'My Trash Can', shape: 'imacg3', color: 0, banner: { kind: 'neutral' } });
    expect(back).toEqual({ name: 'My Trash Can', shape: 'macpro13', color: 0x9c7c57, banner: { kind: 'livery', family: 'tartan', seed: 777 } });
  });

  it('reads legacy shape aliases and ignores unknown fields', () => {
    expect(parseShapeId('Tower')).toBe('macpro13');
    expect(parseShapeId('hologram')).toBeNull();
    const base = cloudDeterministicIdentity('p2');
    const next = identityFromAppearance('p2', { shape: 'hologram', color: 'red', banner: { kind: 'color', color: '#00FF00' } });
    expect(next).toEqual({ ...base, banner: { kind: 'color', color: 0x00ff00 } });
  });

  it('tells listeners about edits but not about looks stored from the cloud', () => {
    const library = new AdeLibraryStore('appearance-edit');
    const edits: string[] = [];
    library.onIdentityEdited(projectId => edits.push(projectId));
    const look = cloudDeterministicIdentity('a');
    library.storeIdentity('a', look);
    library.setIdentity('b', look);
    expect(edits).toEqual(['b']);
    expect(library.resolveIdentity('a')).toEqual(look);
  });
});
