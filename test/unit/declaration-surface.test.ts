import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkPackages } from '../../src/core/check.js';
import { resolveDeclarationSurface } from '../../src/core/manifest.js';
import { formatMarkdown, formatTerminal } from '../../src/report/format.js';

const temps: string[] = [];

function makePkg(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'typebreak-surface-'));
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

describe('declaration surface resolution', () => {
  it('names the exact declaration path that a missing build output left behind', () => {
    const manifest = {
      name: 'sample-lib',
      version: '1.0.0',
      types: './dist/index.d.ts',
      exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
    };
    const dir = makePkg({ 'package.json': JSON.stringify(manifest) });

    const { surface } = resolveDeclarationSurface(dir, manifest);

    expect(surface.status).toBe('missing');
    expect(surface.missing.map(m => m.path)).toEqual(['dist/index.d.ts']);
    expect(surface.missing[0]!.declaredIn).toContain('package.json "types"');
    expect(surface.missing[0]!.declaredIn).toContain('exports["."].types');
  });

  it('keeps a package that genuinely exposes no API distinguishable from an unbuildable one', () => {
    const manifest = { name: 'sample-cli', version: '1.0.0', bin: { 'sample-cli': './cli.js' } };
    const dir = makePkg({
      'package.json': JSON.stringify(manifest),
      'cli.js': 'console.log("hi");\n',
    });

    const { entrypoints, surface } = resolveDeclarationSurface(dir, manifest);

    expect(entrypoints).toEqual([]);
    expect(surface.status).toBe('empty');
    expect(surface.missing).toEqual([]);
    expect(surface.unlinked).toEqual([]);
  });

  it('flags declaration files that ship but that package.json never references', () => {
    const manifest = { name: 'sample-lib', version: '1.0.0', exports: { '.': './index.js' } };
    const dir = makePkg({
      'package.json': JSON.stringify(manifest),
      'index.js': 'export const x = 1;\n',
      'types/index.d.ts': 'export declare const x: number;\n',
    });

    const { surface } = resolveDeclarationSurface(dir, manifest);

    expect(surface.status).toBe('missing');
    expect(surface.unlinked).toEqual(['types/index.d.ts']);
  });
});

describe('check diagnostics for uninspectable packages', () => {
  const manifest = {
    name: 'sample-lib',
    version: '1.0.0',
    types: './dist/index.d.ts',
    exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
  };

  it('fails with an actionable error instead of comparing zero entrypoints', () => {
    const baseDir = makePkg({
      'package.json': JSON.stringify(manifest),
      'dist/index.d.ts': 'export declare const kept: number;\n',
    });
    const candDir = makePkg({ 'package.json': JSON.stringify(manifest) });

    const result = checkPackages(baseDir, candDir, 'base', 'candidate');

    expect(result.errors?.length).toBeGreaterThan(0);
    expect(result.errors![0]).toContain('dist/index.d.ts');
    expect(result.errors![0]).toContain(path.join(candDir, 'dist/index.d.ts'));
    expect(result.errors![0]).toMatch(/build/i);
    expect(result.ok).toBe(false);
    expect(result.stats.entrypointsCompared).toBe(0);
  });

  it('compares normally once the candidate is built', () => {
    const files = {
      'package.json': JSON.stringify(manifest),
      'dist/index.d.ts': 'export declare const kept: number;\n',
    };
    const baseDir = makePkg(files);
    const candDir = makePkg(files);

    const result = checkPackages(baseDir, candDir, 'base', 'candidate');

    expect(result.errors).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.stats.entrypointsCompared).toBe(1);
    expect(result.stats.exportsCompared).toBe(1);
  });

  it('warns instead of failing when the candidate genuinely has no public API', () => {
    const baseDir = makePkg({
      'package.json': JSON.stringify(manifest),
      'dist/index.d.ts': 'export declare const kept: number;\n',
    });
    const candDir = makePkg({
      'package.json': JSON.stringify({ name: 'sample-lib', version: '1.0.0', bin: { 'sample-cli': './cli.js' } }),
      'cli.js': 'console.log("hi");\n',
    });

    const result = checkPackages(baseDir, candDir, 'base', 'candidate');

    expect(result.errors).toBeUndefined();
    expect(result.warnings.join(' ')).toContain('no public API to compare');
  });

  it('renders the errors in the terminal and markdown reports', () => {
    const baseDir = makePkg({
      'package.json': JSON.stringify(manifest),
      'dist/index.d.ts': 'export declare const kept: number;\n',
    });
    const candDir = makePkg({ 'package.json': JSON.stringify(manifest) });

    const result = checkPackages(baseDir, candDir, 'base', 'candidate');

    const terminal = formatTerminal(result);
    expect(terminal).toContain('Errors (1):');
    expect(terminal).toContain('dist/index.d.ts');
    expect(terminal).toContain('Status: FAIL');

    const markdown = formatMarkdown(result);
    expect(markdown).toContain('### Errors');
    expect(markdown).toContain('dist/index.d.ts');
    expect(markdown).toContain('typebreak: FAIL');
  });
});
