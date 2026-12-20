import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractTgzBuffer } from './tar.js';

export interface ResolvedPackage {
  root: string;
  source: string;
  cleanup(): void;
}

const noop = (): void => {
  // Nothing to clean up for local directories.
};

export function resolvePackageSpec(spec: string, cwd: string): ResolvedPackage {
  const trimmed = spec.trim();

  // Local path check first (existing directory or .tgz/.tar.gz file).
  const candidatePath = path.resolve(cwd, trimmed);
  if (existsSync(candidatePath)) {
    const st = statSync(candidatePath);
    if (st.isDirectory()) {
      const root = realpathSync(candidatePath);
      return { root, source: root, cleanup: noop };
    }
    if (st.isFile() && /\.(tgz|tar\.gz)$/i.test(candidatePath)) {
      return extractLocalTarball(realpathSync(candidatePath));
    }
  }

  if (trimmed.startsWith('git:')) {
    const ref = trimmed.slice(4).trim();
    if (!ref) throw new Error(`Empty git ref in "--baseline ${spec}".`);
    return extractGitRef(ref, cwd);
  }

  if (trimmed.startsWith('npm:')) {
    const npmSpec = trimmed.slice(4).trim();
    if (!npmSpec) throw new Error(`Empty npm spec in "--baseline ${spec}".`);
    return fetchNpmPackage(npmSpec);
  }

  if (/\.(tgz|tar\.gz)$/i.test(trimmed)) {
    throw new Error(`Tarball not found: ${candidatePath}`);
  }

  // Bare npm spec like `zod@3.24.2` or `@scope/pkg@1.0.0`.
  if (looksLikeNpmSpec(trimmed)) {
    return fetchNpmPackage(trimmed);
  }

  throw new Error(
    `Could not resolve package spec "${spec}". Expected a directory, .tgz tarball, npm:<pkg>@<version>, or git:<ref>.`,
  );
}

function looksLikeNpmSpec(spec: string): boolean {
  if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) return false;
  return /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[^\s]+)?$/i.test(spec);
}

function extractLocalTarball(tarballPath: string): ResolvedPackage {
  const tmpDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'typebreak-tgz-')));
  try {
    const buf = readFileSync(tarballPath);
    extractTgzBuffer(buf, tmpDir, { stripComponents: 1 });
    return {
      root: tmpDir,
      source: tarballPath,
      cleanup: () => rmSync(tmpDir, { recursive: true, force: true }),
    };
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

function fetchNpmPackage(npmSpec: string): ResolvedPackage {
  const tmpDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'typebreak-npm-')));
  const extractDir = path.join(tmpDir, 'pkg');
  try {
    const res = spawnSync(
      'npm',
      ['pack', npmSpec, '--ignore-scripts', '--json', '--pack-destination', tmpDir],
      {
        encoding: 'utf8',
        timeout: 120_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    if (res.error) throw res.error;
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout).trim();
      throw new Error(`Failed to fetch npm package "${npmSpec}": ${detail || `exit ${res.status}`}`);
    }
    const parsed = JSON.parse(res.stdout) as Array<{ filename: string }>;
    const filename = parsed[0]?.filename;
    if (!filename) {
      throw new Error(`npm pack returned no tarball metadata for "${npmSpec}".`);
    }
    const tarballPath = path.join(tmpDir, filename);
    const buf = readFileSync(tarballPath);
    extractTgzBuffer(buf, extractDir, { stripComponents: 1 });
    return {
      root: extractDir,
      source: `npm:${npmSpec}`,
      cleanup: () => rmSync(tmpDir, { recursive: true, force: true }),
    };
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

function extractGitRef(ref: string, cwd: string): ResolvedPackage {
  const tmpDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'typebreak-git-')));
  try {
    const res = spawnSync('git', ['archive', '--format=tar', ref], {
      cwd,
      maxBuffer: 256 * 1024 * 1024,
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`git archive failed for ref "${ref}": ${res.stderr.toString('utf8').trim()}`);
    }
    // Dynamically reuse tar extractor without gzip.
    importTarBuffer(res.stdout, tmpDir);
    return {
      root: tmpDir,
      source: `git:${ref}`,
      cleanup: () => rmSync(tmpDir, { recursive: true, force: true }),
    };
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

import { extractTarBuffer } from './tar.js';

function importTarBuffer(tar: Buffer, dest: string): void {
  extractTarBuffer(tar, dest, { stripComponents: 0 });
}
