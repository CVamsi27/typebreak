import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { diffManifests, extractEntrypoints } from '../../src/core/manifest.js';

const temps: string[] = [];

function makePkg(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'typebreak-manifest-'));
  temps.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('manifest entrypoint extraction & diffing', () => {
  it('does not expose an unexported index when no compiler condition matches', () => {
    const dir = makePkg({ 'index.d.ts': '', 'future.d.ts': '' });
    expect(extractEntrypoints(dir, { exports: { 'types@>=99': './future.d.ts' } })).toEqual([]);
  });

  it('respects type condition order, compiler ranges and nested import conditions', () => {
    const dir = makePkg({ 'future.d.ts': '', 'legacy.d.ts': '', 'utils.d.ts': '' });
    const eps = extractEntrypoints(dir, {
      exports: {
        './future': { 'types@>=99': './future.d.ts', types: './legacy.d.ts' },
        './nested': { import: { 'types@>=5.5 <99': './utils.d.ts', types: './legacy.d.ts' } },
        './ordered': { types: './utils.d.ts', 'types@>=5.5': './legacy.d.ts' },
        './require': { require: { 'types@>=5.5': './utils.d.ts', types: './legacy.d.ts' } },
      },
    });
    expect(eps.map((e) => [e.subpath, e.typesPath])).toEqual([
      ['./future', 'legacy.d.ts'],
      ['./nested', 'utils.d.ts'],
      ['./ordered', 'utils.d.ts'],
      ['./require', 'utils.d.ts'],
    ]);
  });

  it('extracts entrypoints from conditional exports and sibling declarations', () => {
    const dir = makePkg({
      'dist/index.d.ts': 'export declare const a: number;\n',
      'dist/sub.d.mts': 'export declare const b: string;\n',
      'dist/sub.mjs': 'export const b = "hi";\n',
    });
    const eps = extractEntrypoints(dir, {
      name: 'demo',
      version: '1.0.0',
      exports: {
        '.': {
          import: {
            types: './dist/index.d.ts',
            default: './dist/index.js',
          },
        },
        './sub': './dist/sub.mjs',
      },
    });
    expect(eps.map((e) => [e.subpath, e.typesPath])).toEqual([
      ['.', 'dist/index.d.ts'],
      ['./sub', 'dist/sub.d.mts'],
    ]);
  });

  it('flags removed subpaths, dropped require condition, removed bin, raised engines.node, and tightened peers', () => {
    const changes = diffManifests(
      {
        name: 'demo',
        version: '1.0.0',
        type: 'commonjs',
        exports: {
          '.': {
            types: './dist/index.d.ts',
            import: './dist/index.mjs',
            require: './dist/index.cjs',
          },
          './utils': './dist/utils.js',
        },
        bin: { demo: './dist/cli.js' },
        engines: { node: '>=18' },
        peerDependencies: { react: '^18.0.0 || ^19.0.0' },
      },
      {
        name: 'demo',
        version: '1.1.0',
        type: 'module',
        exports: {
          '.': {
            types: './dist/index.d.ts',
            import: './dist/index.mjs',
          },
          './extra': './dist/extra.js',
        },
        bin: { 'demo-new': './dist/cli.js' },
        engines: { node: '>=22' },
        peerDependencies: { react: '^19.0.0', zod: '^3.0.0' },
      },
    );

    const codes = new Set(changes.map((c) => `${c.severity}:${c.code}`));
    expect(codes.has('major:manifest/subpath-removed')).toBe(true);
    expect(codes.has('minor:manifest/subpath-added')).toBe(true);
    expect(codes.has('major:manifest/condition-removed')).toBe(true);
    expect(codes.has('major:manifest/module-type-changed')).toBe(true);
    expect(codes.has('major:manifest/bin-removed')).toBe(true);
    expect(codes.has('minor:manifest/bin-added')).toBe(true);
    expect(codes.has('major:manifest/node-engine-raised')).toBe(true);
    expect(codes.has('major:manifest/peer-dep-tightened')).toBe(true);
  });

  it('ignores optional peer dependency additions unless strictPeer is enabled', () => {
    const base = { name: 'demo', version: '1.0.0' };
    const cand = {
      name: 'demo',
      version: '1.1.0',
      peerDependencies: { zod: '^3.0.0' },
      peerDependenciesMeta: { zod: { optional: true } },
    };
    expect(diffManifests(base, cand)).toEqual([]);
    expect(diffManifests(base, cand, { strictPeer: true }).map((c) => c.code)).toEqual([
      'manifest/peer-dep-tightened',
    ]);
  });
});
