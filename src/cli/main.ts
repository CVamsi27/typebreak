#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { checkPackages } from '../core/check.js';
import type { CheckResult } from '../core/types.js';
import { readPackageManifest } from '../core/manifest.js';
import { resolvePackageSpec } from '../loader/resolve.js';
import { formatJson, formatMarkdown, formatTerminal } from '../report/format.js';
import { formatHelp, parseArgs } from './args.js';

function getVersion(): string {
  const pkgPath = path.resolve(fileURLToPath(new URL('../../package.json', import.meta.url)));
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
  return pkg.version ?? '0.0.0';
}

type CheckArgs = Parameters<typeof checkPackages>;

// Keep resolution and cleanup in the parent so a compiler heap failure cannot
// strand temporary packages. Retry only that error, once, with less work.
function runCompiler(args: CheckArgs): Promise<CheckResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./compiler-worker.js', import.meta.url), { workerData: args });
    let result: CheckResult | undefined;
    worker.once('message', (message: CheckResult) => { result = message; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code === 0 && result) resolve(result);
      else reject(new Error(`Compiler worker exited without a result (code ${code}).`));
    });
  });
}

async function compare(args: CheckArgs): Promise<CheckResult> {
  const start = Date.now();
  try {
    return await runCompiler(args);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_WORKER_OUT_OF_MEMORY') throw error;
    args[5] = 'memory-fallback';
    const result = await runCompiler(args);
    result.stats.durationMs = Date.now() - start;
    return result;
  }
}

async function main(): Promise<number> {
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

    const result = await compare([baseline.root, candidate.root, baseline.source, candidate.source, {
      expect: cmd.expect,
      failOn: cmd.failOn,
      strictPeer: cmd.strictPeer,
    }]);

    const output =
      cmd.format === 'json'
        ? formatJson(result)
        : cmd.format === 'markdown'
          ? formatMarkdown(result)
          : formatTerminal(result);
    process.stdout.write(`${output}\n`);
    // A package typebreak could not inspect is an error, not a policy violation:
    // exit 2 keeps "1" meaning "the comparison ran and found breaking changes".
    const unreadable = (result.errors?.length ?? 0) > 0;
    return result.incomplete || unreadable ? 2 : result.ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`Error: ${(err as Error).message}\n`);
    return 2;
  } finally {
    baseline?.cleanup();
    candidate?.cleanup();
  }
}

process.exitCode = await main();
