#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'typebreak-smoke-')));

try {
  const packOut = run('npm', ['pack', '--json', '--pack-destination', base], projectRoot, 120_000);
  const pack = JSON.parse(packOut.stdout)[0];
  const tarball = path.join(base, pack.filename);
  const files = pack.files.map((f) => f.path);
  for (const required of ['dist/cli/main.js', 'README.md', 'LICENSE', 'docs/spec.md', 'package.json']) {
    assert(files.includes(required), `tarball is missing ${required}`);
  }
  for (const file of files) {
    assert(!file.startsWith('src/') && !file.startsWith('test/') && !file.startsWith('scripts/'), `tarball unexpectedly contains ${file}`);
  }
  assert(existsSync(tarball), 'tarball missing');
  console.log(`Tarball ${pack.filename}: ${files.length} files, ${Math.round(pack.size / 1024)} kB`);

  const consumer = path.join(base, 'consumer');
  mkdirSync(consumer, { recursive: true });
  writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({ name: 'smoke-consumer', private: true }));
  run('npm', ['install', '--no-audit', '--no-fund', '--silent', tarball], consumer, 120_000);

  const verRes = run('npx', ['typebreak', '--version'], consumer, 60_000);
  console.log(`$ npx typebreak --version → ${verRes.stdout.trim()}`);

  const basePkg = path.join(base, 'fixture-base');
  const breakPkg = path.join(base, 'fixture-break');
  const cleanPkg = path.join(base, 'fixture-clean');
  writePkg(basePkg, '1.0.0', 'export declare function sum(a: number, b: number): number;\n');
  writePkg(breakPkg, '1.1.0', 'export declare function sum(a: number, b: number, c: number): number;\n');
  writePkg(cleanPkg, '1.0.1', 'export declare function sum(a: number, b: number): number;\n');

  const breakRes = spawnSync('npx', ['typebreak', 'check', breakPkg, '--baseline', basePkg], {
    cwd: consumer,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert(breakRes.status === 1, `expected exit 1 on breaking fixture, got ${String(breakRes.status)}\n${breakRes.stdout}\n${breakRes.stderr}`);
  assert(breakRes.stdout.includes('Proof:'), 'missing TS consumer proof on breaking fixture');
  console.log('$ npx typebreak check (breaking) → exit 1 with proof');

  const cleanRes = spawnSync('npx', ['typebreak', 'check', cleanPkg, '--baseline', basePkg], {
    cwd: consumer,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert(cleanRes.status === 0, `expected exit 0 on clean fixture, got ${String(cleanRes.status)}\n${cleanRes.stdout}\n${cleanRes.stderr}`);
  console.log('$ npx typebreak check (clean) → exit 0');

  console.log('typebreak smoke test passed.');
} finally {
  rmSync(base, { recursive: true, force: true });
}

function writePkg(dir, version, dts) {
  mkdirSync(path.join(dir, 'dist'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'smoke-lib', version, types: './dist/index.d.ts' }));
  writeFileSync(path.join(dir, 'dist/index.d.ts'), dts);
}

function run(cmd, args, cwd, timeout) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (${String(res.status)}):\n${res.stdout}\n${res.stderr}`);
  }
  return res;
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
