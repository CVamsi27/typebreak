import path from 'node:path';
import { compareEntrypoints } from './compare.js';
import { buildPackageSnapshot, diffManifests, resolveJsEntrypoints } from './manifest.js';
import { createDualProgram } from './program.js';
import { bumpBetween, bumpRank } from './semver.js';
import { collectRuntimeValues } from './version-metadata.js';
import type {
  ApiChange,
  BumpLevel,
  CheckOptions,
  CheckResult,
  DeclarationSurface,
  FailOnPolicy,
  MissingDeclaration,
  PackageManifest,
  VersionMetadata,
} from './types.js';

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
  const errors: string[] = [];
  if (incomplete) {
    warnings.push('Compiler memory limit reached. Only the manifest and top-level exports were checked. Retry with more heap for a SemVer verdict.');
  }

  const manifestChanges = diffManifests(baseSnap.manifest, candSnap.manifest, {
    strictPeer: options.strictPeer,
  });

  const baseFiles = [...new Set(baseSnap.entrypoints.map((e) => e.typesPath))];
  const candFiles = [...new Set(candSnap.entrypoints.map((e) => e.typesPath))];

  collectSurfaceDiagnostics('Baseline', baseSnap.root, baseSnap.manifest, baseSnap.declaration, errors, warnings);
  collectSurfaceDiagnostics('Candidate', candSnap.root, candSnap.manifest, candSnap.declaration, errors, warnings);

  let entrypointsCompared = 0;
  let exportsCompared = 0;
  let apiChanges: ApiChange[] = [];
  let versionMetadata: VersionMetadata[] = [];

  if (baseFiles.length > 0 && candFiles.length > 0) {
    const dual = createDualProgram({
      baseRoot: baseSnap.root,
      candRoot: candSnap.root,
      pkgName: candSnap.name || baseSnap.name,
      baseFiles,
      candFiles,
      exportsOnly: incomplete,
    });
    const compared = compareEntrypoints(dual, baseSnap.entrypoints, candSnap.entrypoints, incomplete, {
      baseVersion: baseSnap.version,
      candVersion: candSnap.version,
      baseRuntime: collectRuntimeValues(baseSnap.root, resolveJsEntrypoints(baseSnap.manifest)),
      candRuntime: collectRuntimeValues(candSnap.root, resolveJsEntrypoints(candSnap.manifest)),
    });
    apiChanges = compared.changes;
    warnings.push(...compared.warnings);
    entrypointsCompared = compared.entrypointsCompared;
    exportsCompared = compared.exportsCompared;
    versionMetadata = compared.versionMetadata;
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
    ok: ok && !incomplete && errors.length === 0,
    ...(incomplete ? { incomplete: true } : {}),
    ...(errors.length > 0 ? { errors } : {}),
    versionMetadata,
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

/**
 * Turn a package's declaration surface into diagnostics.
 *
 * A package that declares declaration files it does not ship could not be
 * inspected, so the comparison says so and fails. A package that genuinely
 * exposes no declaration entrypoint only gets a warning: there is simply no
 * public API to compare.
 */
function collectSurfaceDiagnostics(
  side: 'Baseline' | 'Candidate',
  root: string,
  manifest: PackageManifest,
  surface: DeclarationSurface,
  errors: string[],
  warnings: string[],
): void {
  if (surface.status === 'missing') {
    errors.push(...describeUninspectable(side, root, surface));
    return;
  }
  if (surface.status === 'empty') {
    warnings.push(`No declaration (.d.ts/.d.mts/.d.cts) entrypoints found in ${side.toLowerCase()} package. ${describeEmptySurface(manifest)}`);
    return;
  }
  // Resolved, but some declared declaration files are still absent.
  for (const missing of surface.missing) {
    warnings.push(describeMissingDeclaration(side, root, missing));
  }
}

function describeUninspectable(side: 'Baseline' | 'Candidate', root: string, surface: DeclarationSurface): string[] {
  const out: string[] = [];
  for (const missing of surface.missing) {
    out.push(describeMissingDeclaration(side, root, missing));
  }
  for (const subpath of surface.unresolved) {
    out.push(
      `${side} package could not be inspected: no declaration entrypoint could be resolved for exports subpath "${subpath}" with the installed TypeScript compiler.`,
    );
  }
  if (surface.unlinked.length > 0) {
    const shown = surface.unlinked.slice(0, 5).map(p => `"${p}"`).join(', ');
    const more = surface.unlinked.length > 5 ? `, and ${surface.unlinked.length - 5} more` : '';
    out.push(
      `${side} package could not be inspected: it ships declaration file(s) ${shown}${more}, but package.json does not reference them from "types", "typings", or "exports", so no declaration entrypoint could be resolved.`,
    );
  }
  return out;
}

function describeMissingDeclaration(side: 'Baseline' | 'Candidate', root: string, missing: MissingDeclaration): string {
  return (
    `${side} package could not be inspected: the declaration entrypoint "${missing.path}" is declared by ${missing.declaredIn}, ` +
    `but that file does not exist (expected at ${path.join(root, missing.path)}). ` +
    `Build the package before running typebreak (for example: npm run build).`
  );
}

function describeEmptySurface(manifest: PackageManifest): string {
  const declaresEntrypoints =
    (manifest.exports !== undefined && manifest.exports !== null) ||
    typeof manifest.types === 'string' ||
    typeof manifest.typings === 'string' ||
    typeof manifest.main === 'string' ||
    typeof manifest.module === 'string';
  if (!declaresEntrypoints) {
    return 'Package.json declares no exports, types, typings, main, or module field, so it exposes no public API to compare.';
  }
  return 'The package declares entry points but ships no .d.ts/.d.mts/.d.cts declaration file, so it exposes no public API to compare.';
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
