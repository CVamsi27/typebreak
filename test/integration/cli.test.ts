import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const cliBin = path.join(repoRoot, 'dist/cli/main.js');
const tscBin = path.join(repoRoot, 'node_modules/typescript/bin/tsc');
const temps: string[] = [];

function compileFixture(dir: string, version: string, src: string): void {
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'fixture-lib',
      version,
      type: 'module',
      exports: {
        '.': {
          types: './dist/index.d.ts',
          import: './dist/index.js',
        },
      },
    }),
  );
  writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        declaration: true,
        outDir: 'dist',
        strict: true,
      },
      include: ['src'],
    }),
  );
  writeFileSync(path.join(dir, 'src/index.ts'), src);
  const res = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.json'], { cwd: dir, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`tsc failed: ${res.stdout}\n${res.stderr}`);
  }
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('typebreak CLI integration', () => {
  it('compares compiled tsc -d baseline vs breaking, minor, refactor, and tarball packages', () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'typebreak-int-')));
    temps.push(root);

    const baseDir = path.join(root, 'base');
    const breakDir = path.join(root, 'breaking');
    const minorDir = path.join(root, 'minor');
    const refactorDir = path.join(root, 'refactor');

    compileFixture(
      baseDir,
      '1.0.0',
      `export interface User { id: string; name: string; }
export function greet(user: User): string { return user.name; }
export class Box { private value = 1; get(): number { return this.value; } }`,
    );

    compileFixture(
      breakDir,
      '1.1.0',
      `export interface User { id: string; name: string; role: string; }
export function greet(user: User): string { return user.name; }
export class Box { private value = 1; get(): number { return this.value; } }`,
    );

    compileFixture(
      minorDir,
      '1.1.0',
      `export interface User { id: string; name: string; nickname?: string; }
export function greet(user: User): string { return user.name; }
export function farewell(user: User): string { return user.name; }
export class Box { private value = 1; get(): number { return this.value; } }`,
    );

    compileFixture(
      refactorDir,
      '1.0.1',
      `export type User = { id: string; name: string; };
export function greet(user: User): string { return "hi " + user.name; }
export class Box { private value = 1; get(): number { return this.value; } }`,
    );

    // Breaking change bumped only to minor -> exit 1
    const breakRun = spawnSync(
      process.execPath,
      [cliBin, 'check', breakDir, '--baseline', baseDir, '--format', 'json'],
      { encoding: 'utf8' },
    );
    expect(breakRun.status).toBe(1);
    const breakJson = JSON.parse(breakRun.stdout) as { result: { recommendedBump: string; ok: boolean } };
    expect(breakJson.result.recommendedBump).toBe('major');
    expect(breakJson.result.ok).toBe(false);

    // Minor addition bumped to minor -> exit 0
    const minorRun = spawnSync(
      process.execPath,
      [cliBin, 'check', minorDir, '--baseline', baseDir, '--format', 'markdown'],
      { encoding: 'utf8' },
    );
    expect(minorRun.status).toBe(0);
    expect(minorRun.stdout).toContain('`MINOR`');

    // Equivalent refactor bumped to patch -> exit 0 with zero changes
    const refRun = spawnSync(
      process.execPath,
      [cliBin, 'check', refactorDir, '--baseline', baseDir, '--format', 'json'],
      { encoding: 'utf8' },
    );
    expect(refRun.status).toBe(0);
    const refJson = JSON.parse(refRun.stdout) as { result: { changes: unknown[]; recommendedBump: string } };
    expect(refJson.result.changes).toEqual([]);
    expect(refJson.result.recommendedBump).toBe('none');

    // Pack baseline to .tgz and compare breaking candidate against tarball
    const packRes = spawnSync('npm', ['pack', '--json', '--pack-destination', root], {
      cwd: baseDir,
      encoding: 'utf8',
    });
    expect(packRes.status).toBe(0);
    const tgzName = (JSON.parse(packRes.stdout) as Array<{ filename: string }>)[0]!.filename;
    const tgzRun = spawnSync(
      process.execPath,
      [cliBin, 'check', breakDir, '--baseline', path.join(root, tgzName)],
      { encoding: 'utf8' },
    );
    expect(tgzRun.status).toBe(1);
    expect(tgzRun.stdout).toContain('Status: FAIL');
  });
});

it('can require at least one compared declaration entrypoint in CI', () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'typebreak-empty-')));
  temps.push(root);
  const dirs = ['base', 'next'].map(name => path.join(root, name));
  for (const dir of dirs) {
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));
  }
  const run = (...flags: string[]) => spawnSync(process.execPath,
    [cliBin, 'check', dirs[1]!, '--baseline', dirs[0]!, '--format=json', ...flags], { encoding: 'utf8' });
  expect(run().status).toBe(0);
  const empty = run('--require-comparison');
  expect(empty.status).toBe(2);
  expect(empty.stdout).toBe('');
  expect(empty.stderr).toContain('No declaration entrypoints were compared');
  for (const dir of dirs) writeFileSync(path.join(dir, 'index.d.ts'), 'export declare const n: number;');
  expect(run('--require-comparison').status).toBe(0);
});
