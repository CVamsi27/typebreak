import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const cliBin = path.join(repoRoot, 'dist/cli/main.js');
const temps: string[] = [];

const manifest = {
  name: 'fixture-lib',
  version: '1.0.0',
  type: 'module',
  types: './dist/index.d.ts',
  exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
};

function makePkg(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'typebreak-uninspectable-')));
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

describe('typebreak CLI diagnostics for candidates that cannot be inspected', () => {
  it('fails with an actionable error when the candidate build output is missing', () => {
    const baseDir = makePkg({
      'package.json': JSON.stringify(manifest),
      'dist/index.d.ts': 'export declare const kept: number;\n',
    });
    const candDir = makePkg({ 'package.json': JSON.stringify(manifest) });

    const run = spawnSync(
      process.execPath,
      [cliBin, 'check', candDir, '--baseline', baseDir, '--format', 'terminal'],
      { encoding: 'utf8' },
    );

    expect(run.status).toBe(2);
    expect(run.stdout).toContain('Status: FAIL');
    expect(run.stdout).toContain('Errors (1):');
    expect(run.stdout).toContain('dist/index.d.ts');
    expect(run.stdout).toContain(path.join(candDir, 'dist/index.d.ts'));
    expect(run.stdout).not.toContain('No declaration (.d.ts/.d.mts/.d.cts) entrypoints found in candidate package.');
  });

  it('passes with real coverage once the candidate is built', () => {
    const files = {
      'package.json': JSON.stringify(manifest),
      'dist/index.d.ts': 'export declare const kept: number;\n',
    };
    const baseDir = makePkg(files);
    const candDir = makePkg(files);

    const run = spawnSync(
      process.execPath,
      [cliBin, 'check', candDir, '--baseline', baseDir, '--format', 'terminal'],
      { encoding: 'utf8' },
    );

    expect(run.status).toBe(0);
    expect(run.stdout).toContain('Status: PASS');
    expect(run.stdout).toContain('Compared 1 entrypoint(s), 1 export(s)');
    expect(run.stdout).not.toContain('Errors (');
  });
});
