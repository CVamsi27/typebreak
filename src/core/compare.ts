import ts from 'typescript';
import { canonicalizeNodeText } from './canonical.js';
import {
  extractClassMetadata,
  extractEnumMetadata,
  type ClassMetadata,
  type EnumMetadata,
} from './normalize.js';
import { BASE_ALIAS_PLACEHOLDER, type DiagnosticQuery, type DualProgram } from './program.js';
import { isPackageVersionConstant, type RuntimeValueMap } from './version-metadata.js';
import type {
  ApiChange,
  ChangeCategory,
  EntrypointSpec,
  SourceLocation,
  VersionMetadata,
} from './types.js';

interface PendingDiagnostic {
  query: DiagnosticQuery;
  targetChange: ApiChange;
}

interface ProofTarget {
  subpath: string;
  importSpec: string;
  exportName: string;
  paramsHeader?: string[];
  argNames?: string[];
}

interface PendingGenericCheck extends ProofTarget {
  category: ChangeCategory;
  c2bId: string;
  b2cId: string;
  baseLoc?: SourceLocation;
  candLoc?: SourceLocation;
}

export interface CompareEntrypointsResult {
  changes: ApiChange[];
  warnings: string[];
  entrypointsCompared: number;
  exportsCompared: number;
  versionMetadata: VersionMetadata[];
}

/**
 * Everything needed to recognise a package's own version constant: the version
 * each package declares, and the runtime values their built JavaScript
 * exports.
 */
export interface VersionConstantContext {
  baseVersion: string;
  candVersion: string;
  baseRuntime: RuntimeValueMap;
  candRuntime: RuntimeValueMap;
}

export function compareEntrypoints(
  dual: DualProgram,
  baseEntrypoints: EntrypointSpec[],
  candEntrypoints: EntrypointSpec[],
  exportsOnly = false,
  versionConstants?: VersionConstantContext,
): CompareEntrypointsResult {
  const changes: ApiChange[] = [];
  const warnings: string[] = [];
  const versionMetadata: VersionMetadata[] = [];
  const baseBySubpath = new Map<string, EntrypointSpec>();
  const candBySubpath = new Map<string, EntrypointSpec>();

  for (const ep of baseEntrypoints) {
    if (!baseBySubpath.has(ep.subpath)) baseBySubpath.set(ep.subpath, ep);
  }
  for (const ep of candEntrypoints) {
    if (!candBySubpath.has(ep.subpath)) candBySubpath.set(ep.subpath, ep);
  }

  let entrypointsCompared = 0;
  let exportsCompared = 0;
  const pendingDiagnostics: PendingDiagnostic[] = [];
  const pendingGenerics: PendingGenericCheck[] = [];
  const batchQueries: DiagnosticQuery[] = [];
  let activeStubbedDual: DualProgram | null = null;
  const stubbedPendingDiagnostics: PendingDiagnostic[] = [];
  const stubbedPendingGenerics: PendingGenericCheck[] = [];
  const stubbedBatchQueries: DiagnosticQuery[] = [];
  const unresolvedSkips = new Map<string, string[]>();
  const recordUnresolvedSkip = (kind: 'value' | 'type', sp: string, symbol: string): void => {
    const key = `${kind}\0${sp}`;
    let list = unresolvedSkips.get(key);
    if (!list) {
      list = [];
      unresolvedSkips.set(key, list);
    }
    list.push(symbol);
  };

  for (const [subpath, baseEp] of baseBySubpath) {
    const candEp = candBySubpath.get(subpath);
    if (!candEp) {
      // Manifest diff already covers removed subpath if declared in exports;
      // if missing only types file, warn clearly.
      warnings.push(`No candidate declaration file resolved for subpath "${subpath}".`);
      continue;
    }

    const baseFile = dual.toVirtualBaseline(baseEp.typesPath);
    const candFile = dual.toVirtualCandidate(candEp.typesPath);
    const baseSf = dual.program.getSourceFile(baseFile);
    const candSf = dual.program.getSourceFile(candFile);
    if (!baseSf || !candSf) {
      warnings.push(`Could not load SourceFile for subpath "${subpath}".`);
      continue;
    }

    const importSpec = formatImportSpec(dual.pkgName, subpath);
    const baseAmbientSpec = dual.getAmbientModuleSpec(baseFile, importSpec) ?? dual.getAmbientModuleSpec(baseFile, dual.pkgName);
    const candAmbientSpec = dual.getAmbientModuleSpec(candFile, importSpec) ?? dual.getAmbientModuleSpec(candFile, dual.pkgName);
    const baseModSym = resolveModuleSymbol(dual.checker, baseSf, dual.pkgName, importSpec, baseAmbientSpec);
    const candModSym = resolveModuleSymbol(dual.checker, candSf, dual.pkgName, importSpec, candAmbientSpec);
    if (!baseModSym || !candModSym) {
      warnings.push(`No module exports found for subpath "${subpath}" (may be a script declaration file).`);
      continue;
    }

    entrypointsCompared += 1;
    const rawBaseExports = collectExportMap(dual.checker, baseModSym);
    const rawCandExports = collectExportMap(dual.checker, candModSym);

    // Fast exact short-circuit: identical canonical entrypoint + transitive local deps.
    if (!exportsOnly && dual.hasIdenticalCanonicalTree(baseFile, candFile)) {
      exportsCompared += rawBaseExports.size;
      continue;
    }

    // Filter out removed exports and canonically identical symbol trees BEFORE
    // constructing or invoking the stubbed program or TS TypeChecker.
    const changedExportNames: string[] = [];
    for (const [exportName, rawBaseSym] of rawBaseExports) {
      exportsCompared += 1;
      const rawCandSym = rawCandExports.get(exportName);
      const baseLoc = getSymbolLocation(rawBaseSym, dual);

      if (!rawCandSym) {
        changes.push({
          id: `export/removed:${subpath}:${exportName}`,
          severity: 'major',
          category: 'export',
          subpath,
          symbol: exportName,
          code: 'export/removed',
          message: `Removed export "${exportName}" from "${importSpec}".`,
          proof: buildImportProof(importSpec, exportName, dual.checker, rawBaseSym),
          baselineLocation: baseLoc,
        });
        continue;
      }

      const rawBaseResolved = resolveAlias(dual.checker, rawBaseSym);
      const rawCandResolved = resolveAlias(dual.checker, rawCandSym);
      const rawBaseHasValue = hasValueFlag(rawBaseResolved) && !isTypeOnlyAlias(dual.checker, rawBaseSym);
      const rawCandHasValue = hasValueFlag(rawCandResolved) && !isTypeOnlyAlias(dual.checker, rawCandSym);
      if (rawBaseHasValue && !rawCandHasValue) {
        changes.push({
          id: `export/value-removed:${subpath}:${exportName}`,
          severity: 'major',
          category: 'export',
          subpath,
          symbol: exportName,
          code: 'export/value-removed',
          message: `Export "${exportName}" changed from a runtime value to type-only.`,
          proof: buildValueUseProof(importSpec, exportName),
          baselineLocation: baseLoc,
          candidateLocation: getSymbolLocation(rawCandSym, dual),
        });
        continue;
      }

      if (
        exportsOnly ||
        rawBaseResolved === rawCandResolved ||
        dual.isSymbolTreeCanonicallyEqual(rawBaseResolved, rawCandResolved)
      ) {
        continue;
      }

      // A package's own version constant is release metadata, not API surface.
      // When both sides carry their own version, the export is reported as
      // version metadata instead of a breaking change.
      const versionConstant = versionConstants
        ? detectVersionConstant(subpath, exportName, rawBaseResolved, rawCandResolved, dual.checker, versionConstants)
        : undefined;
      if (versionConstant) {
        versionMetadata.push({
          subpath,
          symbol: exportName,
          baselineValue: versionConstant.baselineValue,
          candidateValue: versionConstant.candidateValue,
        });
        continue;
      }

      changedExportNames.push(exportName);
    }

    for (const [exportName, candSym] of rawCandExports) {
      if (rawBaseExports.has(exportName)) continue;
      changes.push({
        id: `export/added:${subpath}:${exportName}`,
        severity: 'minor',
        category: 'export',
        subpath,
        symbol: exportName,
        code: 'export/added',
        message: `Added export "${exportName}" to "${importSpec}".`,
        candidateLocation: getSymbolLocation(candSym, dual),
      });
    }

    if (changedExportNames.length === 0) {
      continue;
    }

    // Lazily build the coinductive stubbed program only if at least one export
    // differs canonically and the package contains cyclic generic SCCs.
    const stubbedDual = dual.getStubbedProgram();
    if (stubbedDual) activeStubbedDual = stubbedDual;
    const activeDual = stubbedDual ?? dual;
    const activeBaseSf = activeDual.program.getSourceFile(baseFile) ?? baseSf;
    const activeCandSf = activeDual.program.getSourceFile(candFile) ?? candSf;
    const activeBaseMod =
      resolveModuleSymbol(activeDual.checker, activeBaseSf, dual.pkgName, importSpec, baseAmbientSpec) ?? baseModSym;
    const activeCandMod =
      resolveModuleSymbol(activeDual.checker, activeCandSf, dual.pkgName, importSpec, candAmbientSpec) ?? candModSym;
    const activeBaseExports = stubbedDual ? collectExportMap(activeDual.checker, activeBaseMod) : rawBaseExports;
    const activeCandExports = stubbedDual ? collectExportMap(activeDual.checker, activeCandMod) : rawCandExports;

    const visitedModules = new Set<string>();
    const entrypointDecls = collectEntrypointDeclTargets(activeDual.checker, activeBaseExports);
    const baseExportNames = new Set(activeBaseExports.keys());

    for (const exportName of changedExportNames) {
      const rawBaseSym = rawBaseExports.get(exportName)!;
      const rawCandSym = rawCandExports.get(exportName)!;
      const baseSym = activeBaseExports.get(exportName) ?? rawBaseSym;
      const candSym = activeCandExports.get(exportName) ?? rawCandSym;
      const baseLoc = getSymbolLocation(baseSym, activeDual);
      const candLoc = getSymbolLocation(candSym, activeDual);
      const pairChanges = compareExportPair({
        dual: activeDual,
        rawDual: dual,
        subpath,
        importSpec,
        exportName,
        baseFile,
        candFile,
        baseAmbientSpec,
        candAmbientSpec,
        baseSym,
        candSym,
        rawBaseSym,
        rawCandSym,
        baseLoc,
        candLoc,
        warnings,
        recordUnresolvedSkip,
        pendingDiagnostics: stubbedDual ? stubbedPendingDiagnostics : pendingDiagnostics,
        pendingGenerics: stubbedDual ? stubbedPendingGenerics : pendingGenerics,
        batchQueries: stubbedDual ? stubbedBatchQueries : batchQueries,
        visitedModules,
        entrypointDecls,
        baseExportNames,
        depth: 0,
      });
      changes.push(...pairChanges);
    }
  }

  // Run ALL deferred reason diagnostics & generic body checks in chunked ts.Program passes.
  if (activeStubbedDual && stubbedBatchQueries.length > 0) {
    flushBatchDiagnostics(
      activeStubbedDual,
      stubbedBatchQueries,
      stubbedPendingDiagnostics,
      stubbedPendingGenerics,
      changes,
      warnings,
    );
  }
  if (batchQueries.length > 0) {
    flushBatchDiagnostics(dual, batchQueries, pendingDiagnostics, pendingGenerics, changes, warnings);
  }

  // Emit grouped unresolved any/error warnings and missing external dependency summary.
  for (const [key, names] of unresolvedSkips) {
    const sep = key.indexOf('\0');
    const kind = key.slice(0, sep);
    const sp = key.slice(sep + 1);
    if (names.length <= 5) {
      for (const name of names) {
        warnings.push(
          `Skipped ${kind} comparison for "${name}" in "${sp}" because its type resolved to any/error.`,
        );
      }
    } else {
      warnings.push(
        `Skipped ${names.length} ${kind} comparison(s) in "${sp}" because their types resolved to any/error (e.g. ${names.slice(0, 5).join(', ')}).`,
      );
    }
  }
  if (unresolvedSkips.size > 0) {
    const missing = dual.getUnresolvedExternalModules();
    if (missing.length > 0) {
      const preview = missing.slice(0, 10).join(', ');
      const extra = missing.length > 10 ? ` (+${missing.length - 10} more)` : '';
      warnings.push(`Unresolved external module(s): ${preview}${extra}.`);
    }
  }

  if (activeStubbedDual) warnings.push(...activeStubbedDual.resolutionWarnings);
  return { changes, warnings, entrypointsCompared, exportsCompared, versionMetadata };
}

/**
 * Recognise a package's own version constant by value, never by name: the
 * export's runtime value must be a valid semver string that equals the
 * version its own package declares. Both packages must qualify; a constant
 * that only looks version-like on one side stays an ordinary export.
 */
function detectVersionConstant(
  subpath: string,
  exportName: string,
  baseSym: ts.Symbol,
  candSym: ts.Symbol,
  checker: ts.TypeChecker,
  ctx: VersionConstantContext,
): { baselineValue: string; candidateValue: string } | undefined {
  const baseValue =
    ctx.baseRuntime.get(subpath)?.get(exportName) ?? literalStringValue(checker, baseSym);
  const candValue =
    ctx.candRuntime.get(subpath)?.get(exportName) ?? literalStringValue(checker, candSym);
  if (!isPackageVersionConstant(baseValue, ctx.baseVersion)) return undefined;
  if (!isPackageVersionConstant(candValue, ctx.candVersion)) return undefined;
  return { baselineValue: baseValue!.trim(), candidateValue: candValue!.trim() };
}

/** The literal value of a `const` whose type is a string literal type. */
function literalStringValue(checker: ts.TypeChecker, sym: ts.Symbol): string | undefined {
  const decl = sym.valueDeclaration ?? sym.declarations?.[0];
  if (!decl) return undefined;
  const type = checker.getTypeOfSymbolAtLocation(sym, decl);
  return type.isStringLiteral() ? type.value : undefined;
}

function buildComparisonProof(
  target: ProofTarget,
  direction: DiagnosticQuery['direction'],
  kind: 'type' | 'value' = 'type',
): string {
  const { subpath, importSpec, exportName, paramsHeader = [], argNames = [] } = target;
  const baseline = formatImportSpec('typebreak-baseline', subpath);
  const parameters = paramsHeader.map(p => p.replaceAll(BASE_ALIAS_PLACEHOLDER, 'Baseline'));
  const header = parameters.length ? `<${parameters.join(', ')}>` : '';
  const cjs = exportName === 'export=' || exportName.startsWith('export=.');
  const suffix = cjs ? exportName.slice('export='.length) : `.${exportName}`;
  const args = argNames.length ? `<${argNames.join(', ')}>` : '';
  const reference = (alias: string) => `${kind === 'value' ? 'typeof ' : ''}${alias}${suffix}${args}`;
  const from = direction === 'candToBase' ? 'Candidate' : 'Baseline';
  const to = direction === 'candToBase' ? 'Baseline' : 'Candidate';
  const importLine = (alias: string, spec: string) => cjs
    ? `import type ${alias} = require(${JSON.stringify(spec)});`
    : `import type * as ${alias} from ${JSON.stringify(spec)};`;
  return [
    '// Install the previous version under the npm alias typebreak-baseline.',
    importLine('Baseline', baseline),
    importLine('Candidate', importSpec),
    `export function check${header}(value: ${reference(from)}): ${reference(to)} { return value; }`,
  ].join('\n');
}

function flushBatchDiagnostics(
  dual: DualProgram,
  batchQueries: DiagnosticQuery[],
  pendingDiagnostics: PendingDiagnostic[],
  pendingGenerics: PendingGenericCheck[],
  changes: ApiChange[],
  warnings: string[],
): void {
  const { diagnostics: diagMap, skippedIds, depthLimitedIds } = dual.diagnoseBatch(batchQueries);
  for (const pending of pendingDiagnostics) {
    const msgs = diagMap.get(pending.query.id);
    if (msgs && msgs[0]) {
      pending.targetChange.reason = msgs[0];
    }
  }
  for (const g of pendingGenerics) {
    if (
      skippedIds.has(g.c2bId) ||
      skippedIds.has(g.b2cId) ||
      depthLimitedIds.has(g.c2bId) ||
      depthLimitedIds.has(g.b2cId)
    ) {
      warnings.push(
        `Skipped generic body check for "${g.exportName}" in "${g.subpath}" due to TypeScript recursion/stack limit.`,
      );
      continue;
    }
    const c2bErrors = diagMap.get(g.c2bId) ?? [];
    const b2cErrors = diagMap.get(g.b2cId) ?? [];
    const candToBaseOk = c2bErrors.length === 0;
    const baseToCandOk = b2cErrors.length === 0;
    if (!candToBaseOk && !baseToCandOk) {
      changes.push({
        id: `type/incompatible-change:${g.subpath}:${g.exportName}`,
        severity: 'major',
        category: g.category,
        subpath: g.subpath,
        symbol: g.exportName,
        code: 'type/incompatible-change',
        message: `Incompatible generic type change in "${g.exportName}".`,
        reason: c2bErrors[0],
        proof: buildComparisonProof(g, 'candToBase'),
        baselineLocation: g.baseLoc,
        candidateLocation: g.candLoc,
      });
    } else if (!candToBaseOk) {
      changes.push({
        id: `type/output-incompatible:${g.subpath}:${g.exportName}`,
        severity: 'major',
        category: g.category,
        subpath: g.subpath,
        symbol: g.exportName,
        code: 'type/output-incompatible',
        message: `Output-incompatible generic type change in "${g.exportName}".`,
        reason: c2bErrors[0],
        proof: buildComparisonProof(g, 'candToBase'),
        baselineLocation: g.baseLoc,
        candidateLocation: g.candLoc,
      });
    } else if (!baseToCandOk) {
      changes.push({
        id: `type/input-incompatible:${g.subpath}:${g.exportName}`,
        severity: 'major',
        category: g.category,
        subpath: g.subpath,
        symbol: g.exportName,
        code: 'type/input-incompatible',
        message: `Input-incompatible generic type change in "${g.exportName}".`,
        reason: b2cErrors[0],
        proof: buildComparisonProof(g, 'baseToCand'),
        baselineLocation: g.baseLoc,
        candidateLocation: g.candLoc,
      });
    }
  }
}

interface CompareExportPairInput {
  dual: DualProgram;
  rawDual: DualProgram;
  subpath: string;
  importSpec: string;
  exportName: string;
  baseFile: string;
  candFile: string;
  baseAmbientSpec?: string;
  candAmbientSpec?: string;
  baseSym: ts.Symbol;
  candSym: ts.Symbol;
  rawBaseSym?: ts.Symbol;
  rawCandSym?: ts.Symbol;
  baseLoc?: SourceLocation;
  candLoc?: SourceLocation;
  warnings: string[];
  recordUnresolvedSkip: (kind: 'value' | 'type', subpath: string, symbol: string) => void;
  pendingDiagnostics: PendingDiagnostic[];
  pendingGenerics: PendingGenericCheck[];
  batchQueries: DiagnosticQuery[];
  visitedModules: Set<string>;
  entrypointDecls: Map<string, string>;
  baseExportNames: Set<string>;
  depth: number;
}

function compareExportPair(input: CompareExportPairInput): ApiChange[] {
  const {
    dual,
    rawDual,
    subpath,
    importSpec,
    exportName,
    baseFile,
    candFile,
    baseAmbientSpec,
    candAmbientSpec,
    baseLoc,
    candLoc,
    warnings,
    recordUnresolvedSkip,
    pendingDiagnostics,
    pendingGenerics,
    batchQueries,
    visitedModules,
    entrypointDecls,
    baseExportNames,
    depth,
  } = input;
  const checker = dual.checker;
  const baseSym = resolveAlias(checker, input.baseSym);
  const candSym = resolveAlias(checker, input.candSym);
  const changes: ApiChange[] = [];

  // The two aliases can point to the same class even after callers lose the
  // ability to import it as a value. Check the public path before sharing it.
  const baseHasValue = hasValueFlag(baseSym) && !isTypeOnlyAlias(checker, input.baseSym);
  const candHasValue = hasValueFlag(candSym) && !isTypeOnlyAlias(checker, input.candSym);
  if (baseHasValue && !candHasValue) {
    changes.push({
      id: `export/value-removed:${subpath}:${exportName}`,
      severity: 'major',
      category: 'export',
      subpath,
      symbol: exportName,
      code: 'export/value-removed',
      message: `Export "${exportName}" changed from a runtime value to type-only.`,
      proof: buildValueUseProof(importSpec, exportName),
      baselineLocation: baseLoc,
      candidateLocation: candLoc,
    });
    return changes;
  }

  // O(1) short-circuit when identical-subtree aliasing resolved both symbols to the exact same symbol,
  // or when the raw symbol trees are canonically identical.
  if (baseSym === candSym) {
    return changes;
  }
  if (depth > 0 && input.rawBaseSym && input.rawCandSym) {
    const rawBaseResolved = resolveAlias(rawDual.checker, input.rawBaseSym);
    const rawCandResolved = resolveAlias(rawDual.checker, input.rawCandSym);
    if (
      rawBaseResolved === rawCandResolved ||
      rawDual.isSymbolTreeCanonicallyEqual(rawBaseResolved, rawCandResolved)
    ) {
      return changes;
    }
  }
  const bDeclFile = (baseSym.valueDeclaration ?? baseSym.declarations?.[0])?.getSourceFile().fileName;
  const cDeclFile = (candSym.valueDeclaration ?? candSym.declarations?.[0])?.getSourceFile().fileName;
  if (
    !rawDual.hasAmbientModules() &&
    bDeclFile &&
    cDeclFile &&
    bDeclFile.startsWith('/__typebreak_baseline__/') &&
    cDeclFile.startsWith('/__typebreak_candidate__/')
  ) {
    const bRel = bDeclFile.slice('/__typebreak_baseline__/'.length);
    const cRel = cDeclFile.slice('/__typebreak_candidate__/'.length);
    if (bRel === cRel && rawDual.hasIdenticalCanonicalTree(bDeclFile, cDeclFile)) {
      return changes;
    }
  }

  const baseIsModule = Boolean(baseSym.flags & ts.SymbolFlags.Module);
  const candIsModule = Boolean(candSym.flags & ts.SymbolFlags.Module);

  // Decompose type-only and runtime namespaces (e.g., `import * as z; export { z }; export default z;`)
  // instead of checking the monolithic namespace object.
  if (baseIsModule && candIsModule) {
    changes.push(...compareValueModulePair(input, baseSym, candSym, depth));
    // A merged namespace can also expose a class, interface or callable of
    // its own. Its instance or call signature is absent from the member map.
    const merged = ts.SymbolFlags.Type | ts.SymbolFlags.Function;
    if (!((baseSym.flags | candSym.flags) & merged)) return changes;
  }

  // Coinductive member-by-member diff for cyclic generic SCC classes/interfaces
  // and polymorphic mapped recursive type aliases (avoids TS recursion OOM).
  const stubbedNames = dual.getStubbedNames();
  if (
    stubbedNames.classOrIface.has(baseSym.getName()) &&
    ((baseSym.flags & ts.SymbolFlags.Class) || (baseSym.flags & ts.SymbolFlags.Interface)) &&
    ((candSym.flags & ts.SymbolFlags.Class) || (candSym.flags & ts.SymbolFlags.Interface))
  ) {
    return compareSccDeclPair(rawDual, dual, subpath, importSpec, exportName, baseSym, candSym, baseLoc, candLoc);
  }
  if (
    stubbedNames.typeAlias.has(baseSym.getName()) &&
    (baseSym.flags & ts.SymbolFlags.TypeAlias) &&
    (candSym.flags & ts.SymbolFlags.TypeAlias)
  ) {
    return compareSccTypeAliasPair(rawDual, dual, subpath, importSpec, exportName, baseSym, candSym, baseLoc, candLoc);
  }

  const baseHasType = hasTypeFlag(baseSym);
  const candHasType = hasTypeFlag(candSym);

  // Detect kind downgrades first.
  if (baseHasType && !candHasType) {
    changes.push({
      id: `export/type-removed:${subpath}:${exportName}`,
      severity: 'major',
      category: 'export',
      subpath,
      symbol: exportName,
      code: 'export/type-removed',
      message: `Export "${exportName}" no longer exposes a type declaration.`,
      proof: `import type { ${exportName} } from ${JSON.stringify(importSpec)};\ntype Use = ${exportName};`,
      baselineLocation: baseLoc,
      candidateLocation: candLoc,
    });
    return changes;
  }

  // Check enum metadata directly on un-normalized original source text.
  const baseEnum = lookupEnumMetadata(baseSym, dual);
  const candEnum = lookupEnumMetadata(candSym, dual);
  if (baseEnum && candEnum) {
    changes.push(...compareEnums(subpath, importSpec, exportName, baseEnum, candEnum, baseLoc, candLoc));
    return changes;
  }

  // Check class metadata directly on un-normalized original source text.
  const baseClass = lookupClassMetadata(baseSym, dual);
  const candClass = lookupClassMetadata(candSym, dual);
  if (baseClass && candClass) {
    if (!baseClass.isAbstract && candClass.isAbstract) {
      changes.push({
        id: `class/became-abstract:${subpath}:${exportName}`,
        severity: 'major',
        category: 'class',
        subpath,
        symbol: exportName,
        code: 'class/became-abstract',
        message: `Class "${exportName}" became abstract and can no longer be instantiated directly.`,
        proof: `import { ${exportName} } from ${JSON.stringify(importSpec)};\nnew ${exportName}(/* ... */);`,
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      });
    }
    if (
      visibilityRank(candClass.constructorVisibility) < visibilityRank(baseClass.constructorVisibility)
    ) {
      changes.push({
        id: `class/constructor-narrowed:${subpath}:${exportName}`,
        severity: 'major',
        category: 'class',
        subpath,
        symbol: exportName,
        code: 'class/constructor-narrowed',
        message: `Class "${exportName}" constructor visibility narrowed from ${baseClass.constructorVisibility} to ${candClass.constructorVisibility}.`,
        proof: `import { ${exportName} } from ${JSON.stringify(importSpec)};\nnew ${exportName}(/* ... */);`,
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      });
    }
  }

  // Compare value export types using Liskov substitution: newValue must be assignable to oldValue.
  if (baseHasValue && candHasValue) {
    const baseDecl = baseSym.valueDeclaration ?? baseSym.declarations?.[0];
    const candDecl = candSym.valueDeclaration ?? candSym.declarations?.[0];
    if (baseDecl && candDecl) {
      const oldType = checker.getTypeOfSymbolAtLocation(baseSym, baseDecl);
      const newType = checker.getTypeOfSymbolAtLocation(candSym, candDecl);

      if (isUnresolvedAny(oldType) || isUnresolvedAny(newType)) {
        recordUnresolvedSkip('value', subpath, exportName);
      } else {
        const candToBase = safeIsAssignable(checker, newType, oldType, `${exportName} in "${subpath}"`, warnings);
        const baseToCand =
          candToBase === null
            ? null
            : safeIsAssignable(checker, oldType, newType, `${exportName} in "${subpath}"`, warnings);
        if (candToBase === null || baseToCand === null) {
          // Recursion limit warning already recorded.
        } else {
          const category: ChangeCategory = baseClass ? 'class' : 'value-type';

          if (!candToBase) {
            const proof = buildComparisonProof(input, 'candToBase', 'value');
            const change: ApiChange = {
              id: `value/incompatible-change:${subpath}:${exportName}`,
              severity: 'major',
              category,
              subpath,
              symbol: exportName,
              code: 'value/incompatible-change',
              message: `Incompatible value change in "${exportName}" (${formatShortType(checker, oldType)} → ${formatShortType(checker, newType)}).`,
              reason: buildFallbackTypeReason(checker, oldType, newType),
              proof,
              baselineLocation: baseLoc,
              candidateLocation: candLoc,
            };
            const qid = `diag:v:${batchQueries.length}`;
            batchQueries.push({
              id: qid,
              baseFile,
              candFile,
              baseAmbientSpec,
              candAmbientSpec,
              exportName,
              kind: 'value',
              direction: 'candToBase',
            });
            pendingDiagnostics.push({ query: batchQueries[batchQueries.length - 1]!, targetChange: change });
            changes.push(change);
          } else if (!baseToCand) {
            changes.push({
              id: `value/compatible-expansion:${subpath}:${exportName}`,
              severity: 'minor',
              category,
              subpath,
              symbol: exportName,
              code: 'value/compatible-expansion',
              message: `Backwards-compatible expansion in "${exportName}".`,
              baselineLocation: baseLoc,
              candidateLocation: candLoc,
            });
          }
        }
      }
    }
  }

  // Compare declared type exports (interfaces, type aliases, class instance types).
  // Skip pure value exports (functions, consts) that do not declare a type.
  if (baseHasType && candHasType) {
    const isClass = Boolean(baseClass || candClass);
    const category: ChangeCategory = isClass
      ? 'class'
      : baseSym.flags & ts.SymbolFlags.Interface
        ? 'interface'
        : 'type-alias';

    // Check generic type parameter arity & constraints before body assignability.
    const baseTypeParams = getTypeParameters(baseSym);
    const candTypeParams = getTypeParameters(candSym);
    const genericChanges = compareTypeParameters({
      dual,
      subpath,
      importSpec,
      exportName,
      category,
      baseTypeParams,
      candTypeParams,
      baseLoc,
      candLoc,
    });
    if (genericChanges.some((c) => c.severity === 'major')) {
      changes.push(...genericChanges);
      return changes;
    }
    changes.push(...genericChanges);

    if (baseTypeParams.length > 0 && candTypeParams.length >= baseTypeParams.length) {
      // Defer instantiated generic body comparison to the single batched ts.Program pass.
      const { paramsHeader, argNames } = buildBatchGenericParams(baseTypeParams, baseExportNames);
      const c2bId = `gen:c2b:${batchQueries.length}`;
      batchQueries.push({
        id: c2bId,
        baseFile,
        candFile,
        baseAmbientSpec,
        candAmbientSpec,
        exportName,
        kind: 'generic',
        direction: 'candToBase',
        paramsHeader,
        argNames,
      });
      const b2cId = `gen:b2c:${batchQueries.length}`;
      batchQueries.push({
        id: b2cId,
        baseFile,
        candFile,
        baseAmbientSpec,
        candAmbientSpec,
        exportName,
        kind: 'generic',
        direction: 'baseToCand',
        paramsHeader,
        argNames,
      });
      pendingGenerics.push({
        subpath, importSpec, exportName, paramsHeader, argNames, category, c2bId, b2cId, baseLoc, candLoc,
      });
      return changes;
    }

    const oldType = checker.getDeclaredTypeOfSymbol(baseSym);
    const newType = checker.getDeclaredTypeOfSymbol(candSym);

    if (isUnresolvedAny(oldType) || isUnresolvedAny(newType)) {
      recordUnresolvedSkip('type', subpath, exportName);
      return changes;
    }

    const candToBase = safeIsAssignable(checker, newType, oldType, `${exportName} in "${subpath}"`, warnings);
    const baseToCand =
      candToBase === null
        ? null
        : safeIsAssignable(checker, oldType, newType, `${exportName} in "${subpath}"`, warnings);
    if (candToBase === null || baseToCand === null) {
      return changes;
    }

    if (!candToBase && !baseToCand) {
      const change: ApiChange = {
        id: `type/incompatible-change:${subpath}:${exportName}`,
        severity: 'major',
        category,
        subpath,
        symbol: exportName,
        code: 'type/incompatible-change',
        message: `Incompatible type change in "${exportName}" (neither assignable to the other).`,
        reason: buildFallbackTypeReason(checker, oldType, newType),
        proof: buildComparisonProof(input, 'candToBase'),
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      };
      const qid = `diag:t:${batchQueries.length}`;
      const query: DiagnosticQuery = {
        id: qid,
        baseFile,
        candFile,
        baseAmbientSpec,
        candAmbientSpec,
        exportName,
        kind: 'type',
        direction: 'candToBase',
      };
      batchQueries.push(query);
      pendingDiagnostics.push({ query, targetChange: change });
      changes.push(change);
    } else if (!candToBase) {
      const change: ApiChange = {
        id: `type/output-incompatible:${subpath}:${exportName}`,
        severity: 'major',
        category,
        subpath,
        symbol: exportName,
        code: 'type/output-incompatible',
        message: `Output-incompatible type change in "${exportName}" (new values are no longer assignable to the baseline type).`,
        reason: buildFallbackTypeReason(checker, oldType, newType),
        proof: buildComparisonProof(input, 'candToBase'),
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      };
      const qid = `diag:t:${batchQueries.length}`;
      const query: DiagnosticQuery = {
        id: qid,
        baseFile,
        candFile,
        baseAmbientSpec,
        candAmbientSpec,
        exportName,
        kind: 'type',
        direction: 'candToBase',
      };
      batchQueries.push(query);
      pendingDiagnostics.push({ query, targetChange: change });
      changes.push(change);
    } else if (!baseToCand) {
      if (isClass) {
        const addedAbstract = (candClass?.abstractMembers ?? []).filter(
          (m) => !(baseClass?.abstractMembers ?? []).includes(m),
        );
        if (addedAbstract.length > 0) {
          changes.push({
            id: `class/abstract-member-added:${subpath}:${exportName}:${addedAbstract.join(',')}`,
            severity: 'major',
            category: 'class',
            subpath,
            symbol: exportName,
            code: 'class/abstract-member-added',
            message: `Added abstract member(s) (${addedAbstract.join(', ')}) to class "${exportName}".`,
            proof: buildComparisonProof(input, 'baseToCand'),
            baselineLocation: baseLoc,
            candidateLocation: candLoc,
          });
        } else {
          // For classes, `candToBase === true` means every instance of the new class is
          // substitutable for the baseline class. New concrete methods/properties are minor.
          const oldNames = new Set(oldType.getProperties().map((p) => p.getName()));
          const addedMembers = newType
            .getProperties()
            .map((p) => p.getName())
            .filter((name) => !name.startsWith('__tb_') && !oldNames.has(name));
          if (addedMembers.length > 0) {
            changes.push({
              id: `class/member-added:${subpath}:${exportName}`,
              severity: 'minor',
              category: 'class',
              subpath,
              symbol: exportName,
              code: 'class/member-added',
              message: `Added public member(s) (${addedMembers.join(', ')}) to class "${exportName}".`,
              candidateLocation: candLoc,
            });
          }
        }
      } else {
        const change: ApiChange = {
          id: `type/input-incompatible:${subpath}:${exportName}`,
          severity: 'major',
          category,
          subpath,
          symbol: exportName,
          code: 'type/input-incompatible',
          message: `Input-incompatible type change in "${exportName}" (baseline values are no longer assignable to the new type).`,
          reason: buildFallbackTypeReason(checker, newType, oldType),
          proof: buildComparisonProof(input, 'baseToCand'),
          baselineLocation: baseLoc,
          candidateLocation: candLoc,
        };
        const qid = `diag:t:${batchQueries.length}`;
        const query: DiagnosticQuery = {
          id: qid,
          baseFile,
          candFile,
          baseAmbientSpec,
          candAmbientSpec,
          exportName,
          kind: 'type',
          direction: 'baseToCand',
        };
        batchQueries.push(query);
        pendingDiagnostics.push({ query, targetChange: change });
        changes.push(change);
      }
    } else {
      // Mutually assignable: check top-level properties for newly added optional members (minor).
      const addedOpt = findAddedOptionalProperties(oldType, newType);
      for (const propName of addedOpt) {
        changes.push({
          id: `type/optional-property-added:${subpath}:${exportName}.${propName}`,
          severity: 'minor',
          category,
          subpath,
          symbol: `${exportName}.${propName}`,
          code: 'type/optional-property-added',
          message: `Added optional property "${propName}" to "${exportName}".`,
          candidateLocation: candLoc,
        });
      }
    }
  }

  return changes;
}

function compareEnums(
  subpath: string,
  importSpec: string,
  exportName: string,
  baseEnum: EnumMetadata,
  candEnum: EnumMetadata,
  baseLoc?: SourceLocation,
  candLoc?: SourceLocation,
): ApiChange[] {
  const changes: ApiChange[] = [];
  if (baseEnum.isConst !== candEnum.isConst) {
    changes.push({
      id: `enum/const-changed:${subpath}:${exportName}`,
      severity: 'major',
      category: 'enum',
      subpath,
      symbol: exportName,
      code: 'enum/const-changed',
      message: `Enum "${exportName}" changed from ${baseEnum.isConst ? 'const enum' : 'enum'} to ${candEnum.isConst ? 'const enum' : 'enum'}.`,
      proof: `import { ${exportName} } from ${JSON.stringify(importSpec)};\nconst values = Object.values(${exportName});`,
      baselineLocation: baseLoc,
      candidateLocation: candLoc,
    });
  }
  for (const [member, oldVal] of baseEnum.members) {
    if (!candEnum.members.has(member)) {
      changes.push({
        id: `enum/member-removed:${subpath}:${exportName}.${member}`,
        severity: 'major',
        category: 'enum',
        subpath,
        symbol: `${exportName}.${member}`,
        code: 'enum/member-removed',
        message: `Removed enum member "${exportName}.${member}".`,
        proof: `import { ${exportName} } from ${JSON.stringify(importSpec)};\nconst v = ${exportName}.${member};`,
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      });
      continue;
    }
    const newVal = candEnum.members.get(member);
    if (oldVal !== undefined && newVal !== undefined && oldVal !== newVal) {
      changes.push({
        id: `enum/value-changed:${subpath}:${exportName}.${member}`,
        severity: 'major',
        category: 'enum',
        subpath,
        symbol: `${exportName}.${member}`,
        code: 'enum/value-changed',
        message: `Enum member "${exportName}.${member}" changed value from ${JSON.stringify(oldVal)} to ${JSON.stringify(newVal)}.`,
        proof: `import { ${exportName} } from ${JSON.stringify(importSpec)};\nconst check: ${JSON.stringify(oldVal)} = ${exportName}.${member};`,
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      });
    }
  }
  for (const member of candEnum.members.keys()) {
    if (!baseEnum.members.has(member)) {
      changes.push({
        id: `enum/member-added:${subpath}:${exportName}.${member}`,
        severity: 'minor',
        category: 'enum',
        subpath,
        symbol: `${exportName}.${member}`,
        code: 'enum/member-added',
        message: `Added enum member "${exportName}.${member}".`,
        candidateLocation: candLoc,
      });
    }
  }
  return changes;
}

interface CompareTypeParamsInput {
  dual: DualProgram;
  subpath: string;
  importSpec: string;
  exportName: string;
  category: ChangeCategory;
  baseTypeParams: readonly ts.TypeParameterDeclaration[];
  candTypeParams: readonly ts.TypeParameterDeclaration[];
  baseLoc?: SourceLocation;
  candLoc?: SourceLocation;
}

function compareTypeParameters(input: CompareTypeParamsInput): ApiChange[] {
  const { dual, subpath, importSpec, exportName, category, baseTypeParams, candTypeParams, baseLoc, candLoc } = input;
  const changes: ApiChange[] = [];

  if (candTypeParams.length < baseTypeParams.length) {
    changes.push({
      id: `type/type-param-removed:${subpath}:${exportName}`,
      severity: 'major',
      category,
      subpath,
      symbol: exportName,
      code: 'type/type-param-removed',
      message: `Removed type parameter(s) from "${exportName}" (${baseTypeParams.length} → ${candTypeParams.length}).`,
      proof: `import type { ${exportName} } from ${JSON.stringify(importSpec)};\ntype Use = ${exportName}<${baseTypeParams.map(() => 'any').join(', ')}>;`,
      baselineLocation: baseLoc,
      candidateLocation: candLoc,
    });
    return changes;
  }

  for (let i = baseTypeParams.length; i < candTypeParams.length; i++) {
    const extra = candTypeParams[i]!;
    if (!extra.default) {
      changes.push({
        id: `type/required-type-param-added:${subpath}:${exportName}:${i}`,
        severity: 'major',
        category,
        subpath,
        symbol: exportName,
        code: 'type/required-type-param-added',
        message: `Added required type parameter "${extra.name.text}" to "${exportName}".`,
        proof: `import type { ${exportName} } from ${JSON.stringify(importSpec)};\ntype Use = ${exportName}<${baseTypeParams.map(() => 'any').join(', ')}>;`,
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      });
    } else {
      changes.push({
        id: `type/optional-type-param-added:${subpath}:${exportName}:${i}`,
        severity: 'minor',
        category,
        subpath,
        symbol: exportName,
        code: 'type/optional-type-param-added',
        message: `Added defaulted type parameter "${extra.name.text}" to "${exportName}".`,
        candidateLocation: candLoc,
      });
    }
  }

  // Check tightened constraints on existing type parameters.
  const checker = dual.checker;
  for (let i = 0; i < baseTypeParams.length; i++) {
    const oldParam = baseTypeParams[i]!;
    const newParam = candTypeParams[i]!;
    if (!newParam.constraint) continue;
    const newConstraint = checker.getTypeFromTypeNode(newParam.constraint);
    const oldConstraint = oldParam.constraint
      ? checker.getTypeFromTypeNode(oldParam.constraint)
      : checker.getAnyType();
    if (!oldParam.constraint && newParam.constraint) {
      // Unconstrained -> constrained is always tightening unless constraint is unknown/any.
      const flags = newConstraint.flags;
      if (!(flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) {
        changes.push({
          id: `type/type-param-constraint-tightened:${subpath}:${exportName}:${i}`,
          severity: 'major',
          category,
          subpath,
          symbol: exportName,
          code: 'type/type-param-constraint-tightened',
          message: `Tightened type parameter "${oldParam.name.text}" constraint on "${exportName}" (added constraint "${checker.typeToString(newConstraint)}").`,
          proof: `import type { ${exportName} } from ${JSON.stringify(importSpec)};\ntype Use = ${exportName}<${baseTypeParams.map((_, idx) => (idx === i ? 'unknown' : 'any')).join(', ')}>;`,
          baselineLocation: baseLoc,
          candidateLocation: candLoc,
        });
      }
      continue;
    }
    if (!isUnresolvedAny(oldConstraint) && !isUnresolvedAny(newConstraint)) {
      if (areDependentConstraintsIdentical(oldParam.constraint, newParam.constraint, baseTypeParams, candTypeParams, i)) {
        continue;
      }
      const ok = safeIsAssignable(checker, oldConstraint, newConstraint, `${exportName} constraint in "${subpath}"`, []);
      if (ok === false) {
        changes.push({
          id: `type/type-param-constraint-tightened:${subpath}:${exportName}:${i}`,
          severity: 'major',
          category,
          subpath,
          symbol: exportName,
          code: 'type/type-param-constraint-tightened',
          message: `Tightened type parameter "${oldParam.name.text}" constraint on "${exportName}" (${checker.typeToString(oldConstraint)} → ${checker.typeToString(newConstraint)}).`,
          proof: `import type { ${exportName} } from ${JSON.stringify(importSpec)};\ntype Use = ${exportName}<${baseTypeParams.map((_, idx) => (idx === i ? checker.typeToString(oldConstraint) : 'any')).join(', ')}>;`,
          baselineLocation: baseLoc,
          candidateLocation: candLoc,
        });
      }
    }
  }

  return changes;
}

function areDependentConstraintsIdentical(
  oldConstraint: ts.TypeNode | undefined,
  newConstraint: ts.TypeNode | undefined,
  baseTypeParams: readonly ts.TypeParameterDeclaration[],
  candTypeParams: readonly ts.TypeParameterDeclaration[],
  paramIndex: number,
): boolean {
  if (!oldConstraint || !newConstraint || paramIndex === 0) return false;
  const normalize = (node: ts.TypeNode, params: readonly ts.TypeParameterDeclaration[]): { text: string; usesParam: boolean } => {
    const map = new Map<string, string>();
    for (let j = 0; j < paramIndex; j++) {
      const name = params[j]?.name.text;
      if (name) map.set(name, `__TB_P${j}`);
    }
    const sf = node.getSourceFile();
    const baseStart = node.getStart(sf);
    const edits: Array<{ start: number; end: number; replacement: string }> = [];
    let usesParam = false;
    const visit = (n: ts.Node): void => {
      if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && map.has(n.typeName.text)) {
        usesParam = true;
        edits.push({ start: n.typeName.getStart(sf), end: n.typeName.getEnd(), replacement: map.get(n.typeName.text)! });
        if (n.typeArguments) for (const a of n.typeArguments) visit(a);
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    let text = node.getText(sf);
    edits.sort((a, b) => b.start - a.start || b.end - a.end);
    for (const e of edits) {
      text = text.slice(0, e.start - baseStart) + e.replacement + text.slice(e.end - baseStart);
    }
    return { text: text.replace(/\s+/g, ' ').trim(), usesParam };
  };
  const a = normalize(oldConstraint, baseTypeParams);
  const b = normalize(newConstraint, candTypeParams);
  return a.usesParam && b.usesParam && a.text === b.text;
}

function collectEntrypointDeclTargets(
  checker: ts.TypeChecker,
  exports: Map<string, ts.Symbol>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const [name, sym] of exports) {
    const resolved = resolveAlias(checker, sym);
    const decl = resolved.valueDeclaration ?? resolved.declarations?.[0];
    if (decl) map.set(name, decl.getSourceFile().fileName);
  }
  return map;
}

function compareValueModulePair(
  input: CompareExportPairInput,
  baseSym: ts.Symbol,
  candSym: ts.Symbol,
  depth: number,
): ApiChange[] {
  if (depth >= 3) return [];
  const { dual, rawDual, subpath, importSpec, exportName, visitedModules, entrypointDecls } = input;
  const checker = dual.checker;
  const baseDeclFile = baseSym.declarations?.[0]?.getSourceFile().fileName ?? '';
  const candDeclFile = candSym.declarations?.[0]?.getSourceFile().fileName ?? '';
  const modKey = `${baseDeclFile}\0${candDeclFile}\0${baseSym.getName()}`;
  if (visitedModules.has(modKey)) return [];
  visitedModules.add(modKey);

  const baseMembers = collectExportMap(checker, baseSym);
  const candMembers = collectExportMap(checker, candSym);
  const rawBaseMod = input.rawBaseSym ? resolveAlias(rawDual.checker, input.rawBaseSym) : undefined;
  const rawCandMod = input.rawCandSym ? resolveAlias(rawDual.checker, input.rawCandSym) : undefined;
  const rawBaseMembers =
    rawBaseMod && (rawBaseMod.flags & ts.SymbolFlags.Module)
      ? collectExportMap(rawDual.checker, rawBaseMod)
      : undefined;
  const rawCandMembers =
    rawCandMod && (rawCandMod.flags & ts.SymbolFlags.Module)
      ? collectExportMap(rawDual.checker, rawCandMod)
      : undefined;

  // If this namespace re-exports the exact same module members already compared at top-level
  // (e.g. `import * as z from './external'; export * from './external'; export { z }; export default z;`),
  // avoid redundantly re-checking all members.
  if (depth === 0 && baseMembers.size > 0) {
    let allAlreadyChecked = true;
    for (const [mName, mSym] of baseMembers) {
      const mRes = resolveAlias(checker, mSym);
      const mFile = (mRes.valueDeclaration ?? mRes.declarations?.[0])?.getSourceFile().fileName;
      if (!mFile || entrypointDecls.get(mName) !== mFile) {
        allAlreadyChecked = false;
        break;
      }
    }
    if (allAlreadyChecked) return [];
  }

  const changes: ApiChange[] = [];
  for (const [mName, mBaseSym] of baseMembers) {
    const mCandSym = candMembers.get(mName);
    const fullSymbol = `${exportName}.${mName}`;
    const baseLoc = getSymbolLocation(mBaseSym, dual);
    if (!mCandSym) {
      changes.push({
        id: `export/removed:${subpath}:${fullSymbol}`,
        severity: 'major',
        category: 'namespace',
        subpath,
        symbol: fullSymbol,
        code: 'export/removed',
        message: `Removed member "${mName}" from namespace "${exportName}" in "${importSpec}".`,
        proof: buildImportProof(importSpec, fullSymbol, checker, mBaseSym),
        baselineLocation: baseLoc,
      });
      continue;
    }
    changes.push(
      ...compareExportPair({
        ...input,
        exportName: fullSymbol,
        baseSym: mBaseSym,
        candSym: mCandSym,
        rawBaseSym: rawBaseMembers?.get(mName),
        rawCandSym: rawCandMembers?.get(mName),
        baseLoc,
        candLoc: getSymbolLocation(mCandSym, dual),
        depth: depth + 1,
      }),
    );
  }
  for (const [mName, mCandSym] of candMembers) {
    if (baseMembers.has(mName)) continue;
    changes.push({
      id: `export/added:${subpath}:${exportName}.${mName}`,
      severity: 'minor',
      category: 'namespace',
      subpath,
      symbol: `${exportName}.${mName}`,
      code: 'export/added',
      message: `Added member "${mName}" to namespace "${exportName}" in "${importSpec}".`,
      candidateLocation: getSymbolLocation(mCandSym, dual),
    });
  }
  return changes;
}

interface ParsedClassMember {
  key: string;
  name: string;
  isAbstract: boolean;
  visibility: 'public' | 'protected' | 'private';
  canonText: string;
  rawText: string;
}

function compareSccDeclPair(
  rawDual: DualProgram,
  stubbedDual: DualProgram,
  subpath: string,
  importSpec: string,
  exportName: string,
  baseSym: ts.Symbol,
  candSym: ts.Symbol,
  baseLoc?: SourceLocation,
  candLoc?: SourceLocation,
): ApiChange[] {
  const changes: ApiChange[] = [];
  const baseDecl =
    baseSym.declarations?.find((d) => ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d)) ??
    baseSym.declarations?.[0];
  const candDecl =
    candSym.declarations?.find((d) => ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d)) ??
    candSym.declarations?.[0];
  if (!baseDecl || !candDecl) return changes;

  const baseFile = baseDecl.getSourceFile().fileName;
  const candFile = candDecl.getSourceFile().fileName;
  const baseOrig = rawDual.readOriginalText(baseFile);
  const candOrig = rawDual.readOriginalText(candFile);
  if (!baseOrig || !candOrig) return changes;

  const baseNodeRes = findClassOrInterfaceNodeByName(baseFile, baseOrig, baseSym.getName());
  const candNodeRes = findClassOrInterfaceNodeByName(candFile, candOrig, candSym.getName());
  if (!baseNodeRes || !candNodeRes) return changes;

  const isClass = ts.isClassDeclaration(baseNodeRes.node) && ts.isClassDeclaration(candNodeRes.node);
  const category: ChangeCategory = isClass ? 'class' : 'interface';

  if (isClass) {
    const bMeta = extractClassMetadata(baseFile, baseOrig).get(baseSym.getName());
    const cMeta = extractClassMetadata(candFile, candOrig).get(candSym.getName());
    if (bMeta && cMeta) {
      if (!bMeta.isAbstract && cMeta.isAbstract) {
        changes.push({
          id: `class/became-abstract:${subpath}:${exportName}`,
          severity: 'major',
          category: 'class',
          subpath,
          symbol: exportName,
          code: 'class/became-abstract',
          message: `Class "${exportName}" became abstract and can no longer be instantiated directly.`,
          proof: `import { ${exportName} } from ${JSON.stringify(importSpec)};\nnew ${exportName}(/* ... */);`,
          baselineLocation: baseLoc,
          candidateLocation: candLoc,
        });
      }
      if (visibilityRank(cMeta.constructorVisibility) < visibilityRank(bMeta.constructorVisibility)) {
        changes.push({
          id: `class/constructor-narrowed:${subpath}:${exportName}`,
          severity: 'major',
          category: 'class',
          subpath,
          symbol: exportName,
          code: 'class/constructor-narrowed',
          message: `Class "${exportName}" constructor visibility narrowed from ${bMeta.constructorVisibility} to ${cMeta.constructorVisibility}.`,
          proof: `import { ${exportName} } from ${JSON.stringify(importSpec)};\nnew ${exportName}(/* ... */);`,
          baselineLocation: baseLoc,
          candidateLocation: candLoc,
        });
      }
    }
  }

  // Compare heritage clauses (extends / implements).
  const bHeritage = getNormalizedExtendsClause(baseNodeRes.node, baseNodeRes.sf);
  const cHeritage = getNormalizedExtendsClause(candNodeRes.node, candNodeRes.sf);
  if (bHeritage !== cHeritage) {
    const heritageProof = () => buildComparisonProof({
      subpath, importSpec, exportName, ...buildBatchGenericParams(baseNodeRes.node.typeParameters ?? [], new Set()),
    }, 'candToBase');
    const code = isClass ? 'class/heritage-changed' : 'type/incompatible-change';
    if (bHeritage && !cHeritage) {
      changes.push({
        id: `${code}:${subpath}:${exportName}:heritage`,
        severity: 'major',
        category,
        subpath,
        symbol: exportName,
        code,
        message: `Removed heritage clause "${bHeritage}" from "${exportName}".`,
        proof: heritageProof(),
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      });
    } else if (bHeritage && cHeritage) {
      const heritageErrors = verifySccHeritageWithStubs(
        stubbedDual,
        baseNodeRes.node,
        candNodeRes.node,
        bHeritage,
        cHeritage,
        !isClass,
      );
      if (heritageErrors.length > 0) {
        changes.push({
          id: `${code}:${subpath}:${exportName}:heritage`,
          severity: 'major',
          category,
          subpath,
          symbol: exportName,
          code,
          message: `Incompatible heritage clause change in "${exportName}" (${bHeritage} → ${cHeritage}).`,
          reason: heritageErrors[0],
          proof: heritageProof(),
          baselineLocation: baseLoc,
          candidateLocation: candLoc,
        });
      }
    }
  }

  const baseMembers = extractPublicProtectedMembers(baseNodeRes.node, baseNodeRes.sf);
  const candMembers = extractPublicProtectedMembers(candNodeRes.node, candNodeRes.sf);

  for (const [key, bGroup] of baseMembers) {
    const cGroup = candMembers.get(key);
    const memberName = bGroup[0]!.name;
    if (!cGroup || cGroup.length === 0) {
      changes.push({
        id: `${isClass ? 'class' : 'type'}/member-removed:${subpath}:${exportName}.${memberName}`,
        severity: 'major',
        category,
        subpath,
        symbol: `${exportName}.${memberName}`,
        code: isClass ? 'class/member-removed' : 'type/output-incompatible',
        message: `Removed member "${memberName}" from ${category} "${exportName}".`,
        proof: `import type { ${exportName} } from ${JSON.stringify(importSpec)};\ndeclare const inst: ${exportName};\nvoid inst.${memberName};`,
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      });
      continue;
    }

    const bCanons = bGroup.map((m) => m.canonText).sort();
    const cCanons = cGroup.map((m) => m.canonText).sort();
    if (bCanons.length === cCanons.length && bCanons.every((t, i) => t === cCanons[i])) {
      continue;
    }

    const bVis = Math.max(...bGroup.map((m) => visibilityRank(m.visibility)));
    const cVis = Math.max(...cGroup.map((m) => visibilityRank(m.visibility)));
    if (cVis < bVis) {
      changes.push({
        id: `class/member-visibility-narrowed:${subpath}:${exportName}.${memberName}`,
        severity: 'major',
        category,
        subpath,
        symbol: `${exportName}.${memberName}`,
        code: 'class/member-visibility-narrowed',
        message: `Narrowed visibility of "${exportName}.${memberName}".`,
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      });
      continue;
    }

    const cSet = new Set(cCanons);
    if (bCanons.every((t) => cSet.has(t))) {
      changes.push({
        id: `${isClass ? 'class' : 'type'}/member-overload-added:${subpath}:${exportName}.${memberName}`,
        severity: 'minor',
        category,
        subpath,
        symbol: `${exportName}.${memberName}`,
        code: 'class/member-overload-added',
        message: `Added overload to "${exportName}.${memberName}".`,
        candidateLocation: candLoc,
      });
      continue;
    }

    const checkErrors = verifySccMemberWithStubs(
      stubbedDual,
      baseNodeRes.node,
      candNodeRes.node,
      bGroup,
      cGroup,
      !isClass,
    );
    if (checkErrors.length > 0) {
      changes.push({
        id: `${isClass ? 'class' : 'type'}/member-incompatible:${subpath}:${exportName}.${memberName}`,
        severity: 'major',
        category,
        subpath,
        symbol: `${exportName}.${memberName}`,
        code: isClass ? 'class/member-incompatible' : 'type/incompatible-change',
        message: `Incompatible change in "${exportName}.${memberName}".`,
        reason: checkErrors[0],
        proof: `import type { ${exportName} } from ${JSON.stringify(importSpec)};\ndeclare const inst: ${exportName};\nvoid inst.${memberName};`,
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      });
    }
  }

  for (const [key, cGroup] of candMembers) {
    if (baseMembers.has(key)) continue;
    const memberName = cGroup[0]!.name;
    const isAbs = cGroup.some((m) => m.isAbstract);
    changes.push({
      id: `${isAbs ? 'class/abstract-member-added' : `${isClass ? 'class' : 'type'}/member-added`}:${subpath}:${exportName}.${memberName}`,
      severity: isAbs || !isClass ? 'major' : 'minor',
      category,
      subpath,
      symbol: `${exportName}.${memberName}`,
      code: isAbs ? 'class/abstract-member-added' : isClass ? 'class/member-added' : 'type/input-incompatible',
      message: isAbs
        ? `Added abstract member "${memberName}" to class "${exportName}".`
        : isClass
          ? `Added public member "${memberName}" to class "${exportName}".`
          : `Added member "${memberName}" to interface "${exportName}".`,
      baselineLocation: baseLoc,
      candidateLocation: candLoc,
    });
  }

  return changes;
}

function compareSccTypeAliasPair(
  rawDual: DualProgram,
  stubbedDual: DualProgram,
  subpath: string,
  importSpec: string,
  exportName: string,
  baseSym: ts.Symbol,
  candSym: ts.Symbol,
  baseLoc?: SourceLocation,
  candLoc?: SourceLocation,
): ApiChange[] {
  const baseDecl =
    baseSym.declarations?.find((d) => ts.isTypeAliasDeclaration(d)) ?? baseSym.declarations?.[0];
  const candDecl =
    candSym.declarations?.find((d) => ts.isTypeAliasDeclaration(d)) ?? candSym.declarations?.[0];
  if (!baseDecl || !candDecl) return [];

  const baseFile = baseDecl.getSourceFile().fileName;
  const candFile = candDecl.getSourceFile().fileName;
  const baseOrig = rawDual.readOriginalText(baseFile);
  const candOrig = rawDual.readOriginalText(candFile);
  if (!baseOrig || !candOrig) return [];

  const bRes = findTypeAliasNodeByName(baseFile, baseOrig, baseSym.getName());
  const cRes = findTypeAliasNodeByName(candFile, candOrig, candSym.getName());
  if (!bRes || !cRes) return [];

  if (canonicalizeNodeText(bRes.node, bRes.sf) === canonicalizeNodeText(cRes.node, cRes.sf)) {
    return [];
  }

  const baseSpec = baseFile.replace(/\.d\.mts$/, '.mjs').replace(/\.d\.cts$/, '.cjs').replace(/\.d\.ts$/, '');
  const candSpec = candFile.replace(/\.d\.mts$/, '.mjs').replace(/\.d\.cts$/, '.cjs').replace(/\.d\.ts$/, '');
  const bParamNames = new Set((bRes.node.typeParameters ?? []).map((p) => p.name.text));
  const cParamNames = new Set((cRes.node.typeParameters ?? []).map((p) => p.name.text));
  const qualifySelf = (node: ts.TypeNode, sf: ts.SourceFile, alias: string, paramNames: Set<string>): string => {
    const start0 = node.getStart(sf);
    const edits: Array<{ start: number; end: number; replacement: string }> = [];
    const visit = (n: ts.Node): void => {
      if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName)) {
        const name = n.typeName.text;
        if (!paramNames.has(name) && !BATCH_BUILTIN_TYPES.has(name)) {
          edits.push({ start: n.typeName.getStart(sf), end: n.typeName.getEnd(), replacement: `${alias}.${name}` });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    let out = node.getText(sf);
    edits.sort((a, b) => b.start - a.start || b.end - a.end);
    for (const e of edits) {
      out = out.slice(0, e.start - start0) + e.replacement + out.slice(e.end - start0);
    }
    return out;
  };
  const bRhs = qualifySelf(bRes.node.type, bRes.sf, '__B', bParamNames);
  const cRhs = qualifySelf(cRes.node.type, cRes.sf, '__C', cParamNames);
  const bTp = bRes.node.typeParameters?.map((p) => p.name.text) ?? [];
  const cTp = cRes.node.typeParameters?.map((p) => p.name.text) ?? [];
  const bHeader = bTp.length ? `<${bTp.map((t) => `${t} = any`).join(', ')}>` : '';
  const cHeader = cTp.length ? `<${cTp.map((t) => `${t} = any`).join(', ')}>` : '';
  const args = bTp.map((_, idx) => `__TB_T${idx}`);
  const tParams = args.length ? `<${args.join(', ')}>` : '';
  const argList = args.join(', ');
  const snippet = [
    `import type * as __B from ${JSON.stringify(baseSpec)};`,
    `import type * as __C from ${JSON.stringify(candSpec)};`,
    `type __TB_TA_B${bHeader} = ${bRhs};`,
    `type __TB_TA_C${cHeader} = ${cRhs};`,
    `const __tb_c2b = ${tParams}(x: __TB_TA_C<${argList}>): __TB_TA_B<${argList}> => x;`,
    `const __tb_b2c = ${tParams}(x: __TB_TA_B<${argList}>): __TB_TA_C<${argList}> => x;`,
  ].join('\n');
  const errs = stubbedDual
    .diagnoseAssignability(snippet)
    .filter((e) => !e.includes('Cannot find name') && !e.includes('has no exported member'));
  if (errs.length === 0) return [];
  return [
    {
      id: `type/incompatible-change:${subpath}:${exportName}`,
      severity: 'major',
      category: 'type-alias',
      subpath,
      symbol: exportName,
      code: 'type/incompatible-change',
      message: `Incompatible recursive type alias change in "${exportName}".`,
      reason: errs[0],
      proof: buildComparisonProof({
        subpath, importSpec, exportName, ...buildBatchGenericParams(bRes.node.typeParameters ?? [], new Set()),
      }, 'candToBase'),
      baselineLocation: baseLoc,
      candidateLocation: candLoc,
    },
  ];
}

function getNormalizedExtendsClause(
  node: ts.ClassDeclaration | ts.InterfaceDeclaration,
  sf: ts.SourceFile,
): string {
  const clause = node.heritageClauses?.find((c) => c.token === ts.SyntaxKind.ExtendsKeyword);
  if (!clause) return '';
  return clause.getText(sf).replace(/\s+/g, ' ').trim();
}

function verifySccHeritageWithStubs(
  stubbedDual: DualProgram,
  baseNode: ts.ClassDeclaration | ts.InterfaceDeclaration,
  candNode: ts.ClassDeclaration | ts.InterfaceDeclaration,
  bExtends: string,
  cExtends: string,
  isInterface: boolean,
): string[] {
  const bTp = baseNode.typeParameters?.map((p) => `${p.name.text} = any`).join(', ') ?? '';
  const cTp = candNode.typeParameters?.map((p) => `${p.name.text} = any`).join(', ') ?? '';
  const bHeader = bTp ? `<${bTp}>` : '';
  const cHeader = cTp ? `<${cTp}>` : '';
  const kw = isInterface ? 'interface' : 'declare class';
  const snippet = [
    'export {};',
    `${kw} __TB_HB${bHeader} ${bExtends} {}`,
    `${kw} __TB_HC${cHeader} ${cExtends} {}`,
    `const __tb_c2b: __TB_HB = null as unknown as __TB_HC;`,
    ...(isInterface ? [`const __tb_b2c: __TB_HC = null as unknown as __TB_HB;`] : []),
  ].join('\n');
  return stubbedDual.diagnoseAssignability(snippet).filter((e) => !e.includes('Cannot find name'));
}

function findClassOrInterfaceNodeByName(
  fileName: string,
  sourceText: string,
  name: string,
): { sf: ts.SourceFile; node: ts.ClassDeclaration | ts.InterfaceDeclaration } | null {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true);
  let found: ts.ClassDeclaration | ts.InterfaceDeclaration | undefined;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if ((ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n)) && n.name?.text === name) {
      found = n;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found ? { sf, node: found } : null;
}

function findTypeAliasNodeByName(
  fileName: string,
  sourceText: string,
  name: string,
): { sf: ts.SourceFile; node: ts.TypeAliasDeclaration } | null {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true);
  let found: ts.TypeAliasDeclaration | undefined;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isTypeAliasDeclaration(n) && n.name.text === name) {
      found = n;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found ? { sf, node: found } : null;
}

function extractPublicProtectedMembers(
  node: ts.ClassDeclaration | ts.InterfaceDeclaration,
  sf: ts.SourceFile,
): Map<string, ParsedClassMember[]> {
  const map = new Map<string, ParsedClassMember[]>();
  for (const member of node.members) {
    if (member.name && ts.isPrivateIdentifier(member.name)) continue;
    const mods = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined;
    if (mods?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword)) continue;
    const isStatic = Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword));
    const isAbstract = Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword));
    const visibility: 'public' | 'protected' = mods?.some((m) => m.kind === ts.SyntaxKind.ProtectedKeyword)
      ? 'protected'
      : 'public';
    let name: string;
    if (ts.isConstructorDeclaration(member)) name = 'constructor';
    else if (ts.isCallSignatureDeclaration(member)) name = '__call__';
    else if (ts.isConstructSignatureDeclaration(member)) name = '__construct__';
    else if (ts.isIndexSignatureDeclaration(member)) name = '__index__';
    else if (member.name) name = member.name.getText(sf);
    else continue;

    const key = `${isStatic ? 'static:' : ''}${name}`;
    const canonText = canonicalizeNodeText(member, sf);
    const rawText = member.getText(sf);
    const group = map.get(key) ?? [];
    group.push({ key, name, isAbstract, visibility, canonText, rawText });
    map.set(key, group);
  }
  return map;
}

function verifySccMemberWithStubs(
  stubbedDual: DualProgram,
  baseNode: ts.ClassDeclaration | ts.InterfaceDeclaration,
  candNode: ts.ClassDeclaration | ts.InterfaceDeclaration,
  bGroup: ParsedClassMember[],
  cGroup: ParsedClassMember[],
  isInterface: boolean,
): string[] {
  const bTp = baseNode.typeParameters?.map((p) => p.name.text).join(', ') ?? '';
  const cTp = candNode.typeParameters?.map((p) => p.name.text).join(', ') ?? '';
  const stripMods = (text: string): string =>
    text.replace(/\b(public|protected|private|abstract|override)\s+/g, '');
  const bHeader = bTp ? `<${bTp.split(',').map((t) => `${t.trim()} = any`).join(', ')}>` : '';
  const cHeader = cTp ? `<${cTp.split(',').map((t) => `${t.trim()} = any`).join(', ')}>` : '';
  const kw = isInterface ? 'interface' : 'declare class';
  const snippet = [
    'export {};',
    `${kw} __TB_B${bHeader} { ${bGroup.map((m) => stripMods(m.rawText)).join('\n')} }`,
    `${kw} __TB_C${cHeader} { ${cGroup.map((m) => stripMods(m.rawText)).join('\n')} }`,
    `const __tb_check: __TB_B = null as unknown as __TB_C;`,
    ...(isInterface ? [`const __tb_check_rev: __TB_C = null as unknown as __TB_B;`] : []),
  ].join('\n');
  const errs = stubbedDual.diagnoseAssignability(snippet);
  return errs.filter((e) => !e.includes('Cannot find name'));
}

function safeIsAssignable(
  checker: ts.TypeChecker,
  source: ts.Type,
  target: ts.Type,
  label: string,
  warnings: string[],
): boolean | null {
  try {
    return checker.isTypeAssignableTo(source, target);
  } catch (err) {
    if (err instanceof RangeError) {
      warnings.push(
        `Skipped deep assignability check for "${label}" due to TypeScript recursion stack limit.`,
      );
      return null;
    }
    throw err;
  }
}

function resolveModuleSymbol(
  checker: ts.TypeChecker,
  sf: ts.SourceFile,
  pkgName: string,
  importSpec: string,
  ambientSpec?: string,
): ts.Symbol | undefined {
  const direct = checker.getSymbolAtLocation(sf);
  if (direct) return direct;
  const targets = new Set([importSpec, pkgName]);
  if (ambientSpec) targets.add(ambientSpec);
  for (const stmt of sf.statements) {
    if (ts.isModuleDeclaration(stmt) && ts.isStringLiteral(stmt.name) && targets.has(stmt.name.text)) {
      return checker.getSymbolAtLocation(stmt.name);
    }
  }
  return undefined;
}

const BATCH_BUILTIN_TYPES = new Set([
  'string',
  'number',
  'boolean',
  'symbol',
  'bigint',
  'object',
  'unknown',
  'any',
  'never',
  'void',
  'undefined',
  'null',
  'Record',
  'Array',
  'ReadonlyArray',
  'Promise',
  'PromiseLike',
  'ArrayLike',
  'Partial',
  'Required',
  'Readonly',
  'Pick',
  'Omit',
  'Exclude',
  'Extract',
  'NonNullable',
  'ReturnType',
  'Parameters',
  'ConstructorParameters',
  'InstanceType',
  'Awaited',
  'Capitalize',
  'Uncapitalize',
  'Uppercase',
  'Lowercase',
  'PropertyKey',
  'Object',
  'Function',
  'Date',
  'RegExp',
  'Error',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Iterable',
  'AsyncIterable',
  'Iterator',
  'AsyncIterator',
  'Uint8Array',
  'Buffer',
]);

function buildBatchGenericParams(
  baseTypeParams: readonly ts.TypeParameterDeclaration[],
  baseExportNames: Set<string>,
): { paramsHeader: string[]; argNames: string[] } {
  const paramsHeader: string[] = [];
  const argNames: string[] = [];
  const paramReplacement = new Map<string, string>();

  for (let idx = 0; idx < baseTypeParams.length; idx++) {
    const p = baseTypeParams[idx]!;
    const placeholder = `__TB_T${idx}`;
    if (!p.constraint) {
      paramsHeader.push(placeholder);
      argNames.push(placeholder);
      paramReplacement.set(p.name.text, placeholder);
      continue;
    }
    const rewritten = rewriteConstraintForBatch(p.constraint, paramReplacement, baseExportNames);
    if (rewritten !== null) {
      paramsHeader.push(`${placeholder} extends ${rewritten}`);
      argNames.push(placeholder);
      paramReplacement.set(p.name.text, placeholder);
    } else {
      argNames.push('any');
      paramReplacement.set(p.name.text, 'any');
    }
  }

  return { paramsHeader, argNames };
}

function getLeftmostIdentifier(name: ts.EntityName): ts.Identifier {
  let cur: ts.EntityName = name;
  while (ts.isQualifiedName(cur)) {
    cur = cur.left;
  }
  return cur;
}

function rewriteConstraintForBatch(
  constraint: ts.TypeNode,
  paramReplacement: Map<string, string>,
  baseExportNames: Set<string>,
): string | null {
  const sf = constraint.getSourceFile();
  const baseStart = constraint.getStart(sf);
  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  let unexpressible = false;

  const visit = (n: ts.Node): void => {
    if (unexpressible) return;
    if (ts.isTypeReferenceNode(n)) {
      if (ts.isIdentifier(n.typeName)) {
        const text = n.typeName.text;
        const rep = paramReplacement.get(text);
        if (rep !== undefined) {
          edits.push({ start: n.typeName.getStart(sf), end: n.typeName.getEnd(), replacement: rep });
        } else if (BATCH_BUILTIN_TYPES.has(text)) {
          // Keep built-in type reference as-is.
        } else if (baseExportNames.has(text)) {
          edits.push({
            start: n.typeName.getStart(sf),
            end: n.typeName.getEnd(),
            replacement: `${BASE_ALIAS_PLACEHOLDER}.${text}`,
          });
        } else {
          unexpressible = true;
          return;
        }
      } else if (ts.isQualifiedName(n.typeName)) {
        const left = getLeftmostIdentifier(n.typeName);
        const text = left.text;
        const rep = paramReplacement.get(text);
        if (rep !== undefined) {
          edits.push({ start: left.getStart(sf), end: left.getEnd(), replacement: rep });
        } else if (BATCH_BUILTIN_TYPES.has(text)) {
          // Keep built-in qualified root as-is.
        } else if (baseExportNames.has(text)) {
          edits.push({
            start: left.getStart(sf),
            end: left.getEnd(),
            replacement: `${BASE_ALIAS_PLACEHOLDER}.${text}`,
          });
        } else {
          unexpressible = true;
          return;
        }
      }
      if (n.typeArguments) {
        for (const arg of n.typeArguments) visit(arg);
      }
      return;
    }

    if (ts.isTypeQueryNode(n)) {
      const left = getLeftmostIdentifier(n.exprName);
      if (baseExportNames.has(left.text)) {
        edits.push({
          start: left.getStart(sf),
          end: left.getEnd(),
          replacement: `${BASE_ALIAS_PLACEHOLDER}.${left.text}`,
        });
      } else {
        unexpressible = true;
        return;
      }
      if (n.typeArguments) {
        for (const arg of n.typeArguments) visit(arg);
      }
      return;
    }

    ts.forEachChild(n, visit);
  };

  visit(constraint);
  if (unexpressible) return null;

  let text = constraint.getText(sf);
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let lastStart = text.length + 1;
  for (const edit of edits) {
    const start = edit.start - baseStart;
    const end = edit.end - baseStart;
    if (end > lastStart) continue;
    text = text.slice(0, start) + edit.replacement + text.slice(end);
    lastStart = start;
  }
  return text;
}

function collectExportMap(checker: ts.TypeChecker, moduleSymbol: ts.Symbol): Map<string, ts.Symbol> {
  const map = new Map<string, ts.Symbol>();
  for (const sym of checker.getExportsOfModule(moduleSymbol)) {
    const name = sym.getName();
    if (name.startsWith('__tb_')) continue;
    map.set(name, sym);
  }
  if (map.size === 0) {
    const eq = moduleSymbol.exports?.get(ts.InternalSymbolName.ExportEquals);
    if (eq) {
      map.set('export=', eq);
    }
  }
  return map;
}

function resolveAlias(checker: ts.TypeChecker, sym: ts.Symbol): ts.Symbol {
  if (sym.flags & ts.SymbolFlags.Alias) {
    const aliased = checker.getAliasedSymbol(sym);
    if (aliased && aliased.getName() !== 'unknown') return aliased;
  }
  return sym;
}

function isTypeOnlyAlias(checker: ts.TypeChecker, symbol: ts.Symbol): boolean {
  if (!(symbol.flags & ts.SymbolFlags.Alias)) return false;
  const seen = new Set<ts.Symbol>();
  let current: ts.Symbol | undefined = symbol;
  while (current && (current.flags & ts.SymbolFlags.Alias) && !seen.has(current)) {
    if (current.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration)) return true;
    seen.add(current);
    current = checker.getImmediateAliasedSymbol(current);
  }
  return false;
}

function hasValueFlag(sym: ts.Symbol): boolean {
  return Boolean(
    sym.flags &
      (ts.SymbolFlags.Value |
        ts.SymbolFlags.Function |
        ts.SymbolFlags.Class |
        ts.SymbolFlags.Variable |
        ts.SymbolFlags.Enum |
        ts.SymbolFlags.RegularEnum |
        ts.SymbolFlags.ConstEnum |
        ts.SymbolFlags.ValueModule),
  );
}

function hasTypeFlag(sym: ts.Symbol): boolean {
  return Boolean(
    sym.flags &
      (ts.SymbolFlags.Type |
        ts.SymbolFlags.Interface |
        ts.SymbolFlags.TypeAlias |
        ts.SymbolFlags.Class |
        ts.SymbolFlags.Enum),
  );
}

function getTypeParameters(sym: ts.Symbol): readonly ts.TypeParameterDeclaration[] {
  const decls = sym.declarations ?? [];
  for (const decl of decls) {
    if (
      (ts.isInterfaceDeclaration(decl) ||
        ts.isTypeAliasDeclaration(decl) ||
        ts.isClassDeclaration(decl)) &&
      decl.typeParameters &&
      decl.typeParameters.length > 0
    ) {
      return decl.typeParameters;
    }
  }
  return [];
}

function findAddedOptionalProperties(oldType: ts.Type, newType: ts.Type): string[] {
  if (!(oldType.flags & ts.TypeFlags.Object) || !(newType.flags & ts.TypeFlags.Object)) return [];
  if (oldType.getCallSignatures().length > 0 || newType.getCallSignatures().length > 0) return [];
  if (oldType.getConstructSignatures().length > 0 || newType.getConstructSignatures().length > 0) return [];
  const oldNames = new Set(oldType.getProperties().map((p) => p.getName()));
  const added: string[] = [];
  for (const prop of newType.getProperties()) {
    const name = prop.getName();
    if (name.startsWith('__tb_')) continue;
    if (oldNames.has(name)) continue;
    if (prop.flags & ts.SymbolFlags.Optional) {
      added.push(name);
    }
  }
  return added;
}

// Metadata comes from the original text, before nominal types are normalized.
// Key by SourceFile identity so separate comparisons and package sides never share it.
const enumMetadata = new WeakMap<ts.SourceFile, Map<string, EnumMetadata>>();
const classMetadata = new WeakMap<ts.SourceFile, Map<string, ClassMetadata>>();

function lookupEnumMetadata(sym: ts.Symbol, dual: DualProgram): EnumMetadata | undefined {
  const decl = sym.declarations?.find((d) => ts.isEnumDeclaration(d)) ?? sym.declarations?.[0];
  if (!decl) return undefined;
  const sf = decl.getSourceFile();
  let enums = enumMetadata.get(sf);
  if (!enums) {
    const original = dual.readOriginalText(sf.fileName);
    if (!original) return undefined;
    enums = extractEnumMetadata(sf.fileName, original);
    enumMetadata.set(sf, enums);
  }
  return enums.get(sym.getName());
}

function lookupClassMetadata(sym: ts.Symbol, dual: DualProgram): ClassMetadata | undefined {
  if (!(sym.flags & ts.SymbolFlags.Class)) return undefined;
  const decl = sym.declarations?.find((d) => ts.isClassDeclaration(d)) ?? sym.declarations?.[0];
  if (!decl) return undefined;
  const sf = decl.getSourceFile();
  let classes = classMetadata.get(sf);
  if (!classes) {
    const original = dual.readOriginalText(sf.fileName);
    if (!original) return undefined;
    classes = extractClassMetadata(sf.fileName, original);
    classMetadata.set(sf, classes);
  }
  return classes.get(sym.getName());
}

function visibilityRank(v: 'public' | 'protected' | 'private'): number {
  return v === 'public' ? 2 : v === 'protected' ? 1 : 0;
}

function isUnresolvedAny(type: ts.Type): boolean {
  return Boolean(type.flags & ts.TypeFlags.Any) && (type as { intrinsicName?: string }).intrinsicName === 'error';
}

function getSymbolLocation(sym: ts.Symbol, dual: DualProgram): SourceLocation | undefined {
  const decl = sym.declarations?.[0];
  if (!decl) return undefined;
  const sf = decl.getSourceFile();
  const { line, character } = sf.getLineAndCharacterOfPosition(decl.getStart(sf));
  const cleanFile = sf.fileName
    .replace(/^\/__typebreak_baseline__\//, '')
    .replace(/^\/__typebreak_candidate__\//, '');
  const real = dual.toRealPath(sf.fileName);
  return {
    file: real ? cleanFile : sf.fileName,
    line: line + 1,
    column: character + 1,
  };
}

function formatImportSpec(pkgName: string, subpath: string): string {
  if (subpath === '.') return pkgName;
  return `${pkgName}/${subpath.replace(/^\.\//, '')}`;
}

function formatShortType(checker: ts.TypeChecker, type: ts.Type): string {
  const text = checker.typeToString(type);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function buildFallbackTypeReason(checker: ts.TypeChecker, oldType: ts.Type, newType: ts.Type): string {
  return `Type '${formatShortType(checker, newType)}' is not assignable to type '${formatShortType(checker, oldType)}'.`;
}

function buildImportProof(importSpec: string, exportName: string, checker: ts.TypeChecker, symbol: ts.Symbol): string {
  const typeOnly = isTypeOnlyAlias(checker, symbol) || !hasValueFlag(resolveAlias(checker, symbol));
  if (exportName.includes('.')) {
    const cjs = exportName.startsWith('export=.');
    const line = cjs
      ? `import api = require(${JSON.stringify(importSpec)});`
      : `import * as api from ${JSON.stringify(importSpec)};`;
    const ref = 'api.' + (cjs ? exportName.slice('export=.'.length) : exportName);
    return typeOnly ? `${line}\nimport Member = ${ref};\nexport type { Member };` : `${line}\nvoid ${ref};`;
  }
  if (exportName === 'export=') {
    return `import pkg = require(${JSON.stringify(importSpec)});\nvoid pkg;`;
  }
  if (typeOnly) return `export type { ${exportName} } from ${JSON.stringify(importSpec)};`;
  if (exportName === 'default') {
    return `import pkgDefault from ${JSON.stringify(importSpec)};\nvoid pkgDefault;`;
  }
  return `import { ${exportName} } from ${JSON.stringify(importSpec)};\nvoid ${exportName};`;
}

function buildValueUseProof(importSpec: string, exportName: string): string {
  if (exportName === 'export=') {
    return `import pkg = require(${JSON.stringify(importSpec)});\nconsole.log(pkg);`;
  }
  if (exportName === 'default') {
    return `import pkgDefault from ${JSON.stringify(importSpec)};\nconsole.log(pkgDefault);`;
  }
  return `import { ${exportName} } from ${JSON.stringify(importSpec)};\nconsole.log(${exportName});`;
}
