import { compareEntrypoints } from './compare.js';
import { buildPackageSnapshot, diffManifests } from './manifest.js';
import { createDualProgram } from './program.js';
import { bumpBetween, bumpRank } from './semver.js';
import type { ApiChange, BumpLevel, CheckOptions, CheckResult, FailOnPolicy } from './types.js';

export function checkPackages(
  baselineRoot: string,
  candidateRoot: string,
  baselineSource: string,
  candidateSource: string,
  options: CheckOptions = {},
  mode: 'full' | 'memory-fallback' = 'full',
): CheckResult {
  const started = Date.now();
  const incomplete = mode === 'memory-fallback';
  const baseSnap = buildPackageSnapshot(baselineRoot);
  const candSnap = buildPackageSnapshot(candidateRoot);
  const warnings: string[] = [];
  if (incomplete) {
    warnings.push('Compiler memory limit reached. Only the manifest and top-level exports were checked. Retry with more heap for a SemVer verdict.');
  }

  const manifestChanges = diffManifests(baseSnap.manifest, candSnap.manifest, {
    strictPeer: options.strictPeer,
  });

  const baseFiles = [...new Set(baseSnap.entrypoints.map((e) => e.typesPath))];
  const candFiles = [...new Set(candSnap.entrypoints.map((e) => e.typesPath))];

  if (baseFiles.length === 0) {
    warnings.push(`No declaration (.d.ts/.d.mts/.d.cts) entrypoints found in baseline package.`);
  }
  if (candFiles.length === 0) {
    warnings.push(`No declaration (.d.ts/.d.mts/.d.cts) entrypoints found in candidate package.`);
  }

  let entrypointsCompared = 0;
  let exportsCompared = 0;
  let apiChanges: ApiChange[] = [];

  if (baseFiles.length > 0 && candFiles.length > 0) {
    const dual = createDualProgram({
      baseRoot: baseSnap.root,
      candRoot: candSnap.root,
      pkgName: candSnap.name || baseSnap.name,
      baseFiles,
      candFiles,
      exportsOnly: incomplete,
    });
    const compared = compareEntrypoints(dual, baseSnap.entrypoints, candSnap.entrypoints, incomplete);
    apiChanges = compared.changes;
    warnings.push(...compared.warnings);
    entrypointsCompared = compared.entrypointsCompared;
    exportsCompared = compared.exportsCompared;
  }

  const allChanges = dedupeAndSortChanges([...manifestChanges, ...apiChanges]);
  const majorCount = allChanges.filter((c) => c.severity === 'major').length;
  const minorCount = allChanges.filter((c) => c.severity === 'minor').length;

  const recommendedBump: BumpLevel = majorCount > 0 ? 'major' : minorCount > 0 ? 'minor' : 'none';

  const inferredBump = bumpBetween(baseSnap.version, candSnap.version);
  const expectedBump: BumpLevel | undefined =
    options.expect ?? (inferredBump && inferredBump !== 'none' ? inferredBump : undefined);

  const failOn: FailOnPolicy =
    options.failOn ?? (expectedBump !== undefined ? 'mismatch' : 'major');

  let ok = true;
  if (failOn === 'major') {
    ok = majorCount === 0;
  } else if (failOn === 'minor') {
    ok = majorCount === 0 && minorCount === 0;
  } else if (failOn === 'mismatch') {
    const target = expectedBump ?? 'none';
    ok = bumpRank(recommendedBump) <= bumpRank(target);
  }

  return {
    packageName: candSnap.name || baseSnap.name,
    baselineVersion: baseSnap.version,
    candidateVersion: candSnap.version,
    baselineSource,
    candidateSource,
    recommendedBump,
    expectedBump,
    failOn,
    ok: ok && !incomplete,
    ...(incomplete ? { incomplete: true } : {}),
    changes: allChanges,
    stats: {
      entrypointsCompared,
      exportsCompared,
      majorCount,
      minorCount,
      durationMs: Date.now() - started,
    },
    warnings,
  };
}

function dedupeAndSortChanges(changes: ApiChange[]): ApiChange[] {
  const seen = new Set<string>();
  const out: ApiChange[] = [];
  for (const c of changes) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    out.push(c);
  }
  const sevRank = (s: ApiChange['severity']): number => (s === 'major' ? 0 : 1);
  return out.sort(
    (a, b) =>
      sevRank(a.severity) - sevRank(b.severity) ||
      a.subpath.localeCompare(b.subpath) ||
      a.symbol.localeCompare(b.symbol) ||
      a.code.localeCompare(b.code),
  );
}
