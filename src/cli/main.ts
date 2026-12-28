#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPackages } from '../core/check.js';
import { readPackageManifest } from '../core/manifest.js';
import { resolvePackageSpec } from '../loader/resolve.js';
import { formatJson, formatMarkdown, formatTerminal } from '../report/format.js';
import { formatHelp, parseArgs } from './args.js';

function getVersion(): string {
  const pkgPath = path.resolve(fileURLToPath(new URL('../../package.json', import.meta.url)));
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
  return pkg.version ?? '0.0.0';
}

function main(): number {
  const cwd = realpathSync(process.cwd());
  let cmd;
  try {
    cmd = parseArgs(process.argv.slice(2), cwd);
  } catch (err) {
    process.stderr.write(`Error: ${(err as Error).message}\n\n${formatHelp()}\n`);
    return 2;
  }

  if (cmd.kind === 'help') {
    process.stdout.write(`${formatHelp()}\n`);
    return 0;
  }
  if (cmd.kind === 'version') {
    process.stdout.write(`${getVersion()}\n`);
    return 0;
  }

  const candidatePath = path.resolve(cwd, cmd.candidateDir);
  let candidate;
  let baseline;
  try {
    candidate = resolvePackageSpec(candidatePath, cwd);
    const candManifest = readPackageManifest(candidate.root);
    const baselineSpec = cmd.baseline ?? (candManifest.name ? `npm:${candManifest.name}@latest` : undefined);
    if (!baselineSpec) {
      throw new Error('Could not infer baseline package name. Pass --baseline <spec>.');
    }
    baseline = resolvePackageSpec(baselineSpec, cwd);

    const result = checkPackages(baseline.root, candidate.root, baseline.source, candidate.source, {
      expect: cmd.expect,
      failOn: cmd.failOn,
      strictPeer: cmd.strictPeer,
    });

    if (cmd.requireComparison && result.stats.entrypointsCompared === 0) {
      throw new Error(
        'No declaration entrypoints were compared. Check the builds and declaration entrypoints in both packages.',
      );
    }

    const output =
      cmd.format === 'json'
        ? formatJson(result)
        : cmd.format === 'markdown'
          ? formatMarkdown(result)
          : formatTerminal(result);
    process.stdout.write(`${output}\n`);
    return result.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`Error: ${(err as Error).message}\n`);
    return 2;
  } finally {
    baseline?.cleanup();
    candidate?.cleanup();
  }
}

process.exitCode = main();
