import ts from 'typescript';
import { canonicalizeNodeText } from './canonical.js';
import {
  extractClassMetadata,
  extractEnumMetadata,
  type ClassMetadata,
  type EnumMetadata,
} from './normalize.js';
import type { DiagnosticQuery, DualProgram } from './program.js';
import type { ApiChange, ChangeCategory, EntrypointSpec, SourceLocation } from './types.js';

interface PendingDiagnostic {
  query: DiagnosticQuery;
  targetChange: ApiChange;
}

interface PendingGenericCheck {
  subpath: string;
  importSpec: string;
  exportName: string;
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
}

export function compareEntrypoints(
  dual: DualProgram,
  baseEntrypoints: EntrypointSpec[],
  candEntrypoints: EntrypointSpec[],
): CompareEntrypointsResult {
  const changes: ApiChange[] = [];
  const warnings: string[] = [];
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

    const baseModSym = dual.checker.getSymbolAtLocation(baseSf);
    const candModSym = dual.checker.getSymbolAtLocation(candSf);
    if (!baseModSym || !candModSym) {
      warnings.push(`No module exports found for subpath "${subpath}" (may be a script declaration file).`);
      continue;
    }

    entrypointsCompared += 1;
    const baseExports = collectExportMap(dual.checker, baseModSym);
    const candExports = collectExportMap(dual.checker, candModSym);

    // Fast exact short-circuit: identical canonical entrypoint + transitive local deps.
    if (dual.hasIdenticalCanonicalTree(baseFile, candFile)) {
      exportsCompared += baseExports.size;
      continue;
    }

    // If any loaded declaration file contains a >= 3-class cyclic generic SCC,
    // use the coinductive stubbed program to prevent exponential TS recursion / OOM.
    const stubbedDual = dual.getStubbedProgram();
    const activeDual = stubbedDual ?? dual;
    const activeBaseSf = activeDual.program.getSourceFile(baseFile) ?? baseSf;
    const activeCandSf = activeDual.program.getSourceFile(candFile) ?? candSf;
    const activeBaseMod = activeDual.checker.getSymbolAtLocation(activeBaseSf) ?? baseModSym;
    const activeCandMod = activeDual.checker.getSymbolAtLocation(activeCandSf) ?? candModSym;
    const activeBaseExports = stubbedDual ? collectExportMap(activeDual.checker, activeBaseMod) : baseExports;
    const activeCandExports = stubbedDual ? collectExportMap(activeDual.checker, activeCandMod) : candExports;

    const sccNames = collectAllSccNames(dual, baseFile, candFile);
    const importSpec = formatImportSpec(dual.pkgName, subpath);
    const visitedModules = new Set<string>();
    const entrypointDecls = collectEntrypointDeclTargets(activeDual.checker, activeBaseExports);
    const activeBatchQueries: DiagnosticQuery[] = [];
    const activePendingDiagnostics: PendingDiagnostic[] = [];
    const activePendingGenerics: PendingGenericCheck[] = [];

    for (const [exportName, baseSym] of activeBaseExports) {
      exportsCompared += 1;
      const candSym = activeCandExports.get(exportName);
      const baseLoc = getSymbolLocation(baseSym, activeDual);

      if (!candSym) {
        changes.push({
          id: `export/removed:${subpath}:${exportName}`,
          severity: 'major',
          category: 'export',
          subpath,
          symbol: exportName,
          code: 'export/removed',
          message: `Removed export "${exportName}" from "${importSpec}".`,
          proof: buildImportProof(importSpec, exportName),
          baselineLocation: baseLoc,
        });
        continue;
      }

      const candLoc = getSymbolLocation(candSym, activeDual);
      const pairChanges = compareExportPair({
        dual: activeDual,
        rawDual: dual,
        subpath,
        importSpec,
        exportName,
        baseFile,
        candFile,
        baseSym,
        candSym,
        baseLoc,
        candLoc,
        warnings,
        pendingDiagnostics: stubbedDual ? activePendingDiagnostics : pendingDiagnostics,
        pendingGenerics: stubbedDual ? activePendingGenerics : pendingGenerics,
        batchQueries: stubbedDual ? activeBatchQueries : batchQueries,
        sccNames,
        visitedModules,
        entrypointDecls,
        depth: 0,
      });
      changes.push(...pairChanges);
    }

    for (const [exportName, candSym] of activeCandExports) {
      if (activeBaseExports.has(exportName)) continue;
      changes.push({
        id: `export/added:${subpath}:${exportName}`,
        severity: 'minor',
        category: 'export',
        subpath,
        symbol: exportName,
        code: 'export/added',
        message: `Added export "${exportName}" to "${importSpec}".`,
        candidateLocation: getSymbolLocation(candSym, activeDual),
      });
    }

    if (stubbedDual && activeBatchQueries.length > 0) {
      flushBatchDiagnostics(stubbedDual, activeBatchQueries, activePendingDiagnostics, activePendingGenerics, changes);
    }
  }

  // Run ALL deferred reason diagnostics & generic body checks in ONE batched ts.Program pass.
  if (batchQueries.length > 0) {
    flushBatchDiagnostics(dual, batchQueries, pendingDiagnostics, pendingGenerics, changes);
  }

  return { changes, warnings, entrypointsCompared, exportsCompared };
}

function flushBatchDiagnostics(
  dual: DualProgram,
  batchQueries: DiagnosticQuery[],
  pendingDiagnostics: PendingDiagnostic[],
  pendingGenerics: PendingGenericCheck[],
  changes: ApiChange[],
): void {
  const diagMap = dual.diagnoseBatch(batchQueries);
  for (const pending of pendingDiagnostics) {
    const msgs = diagMap.get(pending.query.id);
    if (msgs && msgs[0]) {
      pending.targetChange.reason = msgs[0];
    }
  }
  for (const g of pendingGenerics) {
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
        proof: buildTypeProof(g.importSpec, g.exportName, 'both'),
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
        proof: buildTypeProof(g.importSpec, g.exportName, 'output'),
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
        proof: buildTypeProof(g.importSpec, g.exportName, 'input'),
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
  baseSym: ts.Symbol;
  candSym: ts.Symbol;
  baseLoc?: SourceLocation;
  candLoc?: SourceLocation;
  warnings: string[];
  pendingDiagnostics: PendingDiagnostic[];
  pendingGenerics: PendingGenericCheck[];
  batchQueries: DiagnosticQuery[];
  sccNames: Set<string>;
  visitedModules: Set<string>;
  entrypointDecls: Map<string, string>;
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
    baseLoc,
    candLoc,
    warnings,
    pendingDiagnostics,
    pendingGenerics,
    batchQueries,
    sccNames,
    visitedModules,
    entrypointDecls,
    depth,
  } = input;
  const checker = dual.checker;
  const baseSym = resolveAlias(checker, input.baseSym);
  const candSym = resolveAlias(checker, input.candSym);
  const changes: ApiChange[] = [];

  const baseIsModule = Boolean(baseSym.flags & ts.SymbolFlags.ValueModule);
  const candIsModule = Boolean(candSym.flags & ts.SymbolFlags.ValueModule);

  // Decompose ValueModule namespaces (e.g., `import * as z; export { z }; export default z;`)
  // instead of checking the monolithic namespace object.
  if (baseIsModule && candIsModule) {
    return compareValueModulePair(input, baseSym, candSym, depth);
  }

  // Coinductive member-by-member diff for cyclic generic SCC classes (avoids TS recursion OOM).
  if (sccNames.size >= 3 && sccNames.has(baseSym.getName()) && (baseSym.flags & ts.SymbolFlags.Class) && (candSym.flags & ts.SymbolFlags.Class)) {
    return compareSccClassPair(rawDual, dual, subpath, importSpec, exportName, baseSym, candSym, baseLoc, candLoc);
  }

  const baseHasValue = hasValueFlag(baseSym);
  const candHasValue = hasValueFlag(candSym);
  const baseHasType = hasTypeFlag(baseSym);
  const candHasType = hasTypeFlag(candSym);

  // Detect kind downgrades first.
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
        warnings.push(
          `Skipped value comparison for "${exportName}" in "${subpath}" because its type resolved to any/error.`,
        );
      } else {
        const candToBase = checker.isTypeAssignableTo(newType, oldType);
        const baseToCand = checker.isTypeAssignableTo(oldType, newType);
        const category: ChangeCategory = baseClass ? 'class' : 'value-type';

        if (!candToBase) {
          const proof = buildValueProof(checker, importSpec, exportName, oldType, newType, Boolean(baseClass));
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
          batchQueries.push({ id: qid, baseFile, candFile, exportName, kind: 'value', direction: 'candToBase' });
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
      const paramsHeader = baseTypeParams.map((p, idx) => {
        const constraintText = p.constraint ? ` extends ${p.constraint.getText()}` : '';
        const safeConstraint = constraintText && !hasLocalReference(p.constraint!) ? constraintText : '';
        return `__TB_T${idx}${safeConstraint}`;
      });
      const argNames = baseTypeParams.map((_, idx) => `__TB_T${idx}`);
      const c2bId = `gen:c2b:${batchQueries.length}`;
      batchQueries.push({
        id: c2bId,
        baseFile,
        candFile,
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
        exportName,
        kind: 'generic',
        direction: 'baseToCand',
        paramsHeader,
        argNames,
      });
      pendingGenerics.push({ subpath, importSpec, exportName, category, c2bId, b2cId, baseLoc, candLoc });
      return changes;
    }

    const oldType = checker.getDeclaredTypeOfSymbol(baseSym);
    const newType = checker.getDeclaredTypeOfSymbol(candSym);

    if (isUnresolvedAny(oldType) || isUnresolvedAny(newType)) {
      warnings.push(
        `Skipped type comparison for "${exportName}" in "${subpath}" because its type resolved to any/error.`,
      );
      return changes;
    }

    const candToBase = checker.isTypeAssignableTo(newType, oldType);
    const baseToCand = checker.isTypeAssignableTo(oldType, newType);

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
        proof: buildTypeProof(importSpec, exportName, 'both'),
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      };
      const qid = `diag:t:${batchQueries.length}`;
      const query: DiagnosticQuery = { id: qid, baseFile, candFile, exportName, kind: 'type', direction: 'candToBase' };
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
        proof: buildTypeProof(importSpec, exportName, 'output'),
        baselineLocation: baseLoc,
        candidateLocation: candLoc,
      };
      const qid = `diag:t:${batchQueries.length}`;
      const query: DiagnosticQuery = { id: qid, baseFile, candFile, exportName, kind: 'type', direction: 'candToBase' };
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
            proof: buildTypeProof(importSpec, exportName, 'input'),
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
          proof: buildTypeProof(importSpec, exportName, 'input'),
          baselineLocation: baseLoc,
          candidateLocation: candLoc,
        };
        const qid = `diag:t:${batchQueries.length}`;
        const query: DiagnosticQuery = { id: qid, baseFile, candFile, exportName, kind: 'type', direction: 'baseToCand' };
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
      if (!checker.isTypeAssignableTo(oldConstraint, newConstraint)) {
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

function collectAllSccNames(dual: DualProgram, _baseFile: string, _candFile: string): Set<string> {
  const union = new Set<string>();
  for (const sf of dual.program.getSourceFiles()) {
    if (!sf.fileName.startsWith('/__typebreak_')) continue;
    for (const name of dual.getSccClassNames(sf.fileName)) {
      union.add(name);
    }
  }
  return union;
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
  const { dual, subpath, importSpec, exportName, visitedModules, entrypointDecls } = input;
  const checker = dual.checker;
  const baseDeclFile = baseSym.declarations?.[0]?.getSourceFile().fileName ?? '';
  const candDeclFile = candSym.declarations?.[0]?.getSourceFile().fileName ?? '';
  const modKey = `${baseDeclFile}\0${candDeclFile}\0${baseSym.getName()}`;
  if (visitedModules.has(modKey)) return [];
  visitedModules.add(modKey);

  const baseMembers = collectExportMap(checker, baseSym);
  const candMembers = collectExportMap(checker, candSym);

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
        proof: `import { ${exportName} } from ${JSON.stringify(importSpec)};\nvoid ${exportName}.${mName};`,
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

function compareSccClassPair(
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
  const baseDecl = baseSym.declarations?.find((d) => ts.isClassDeclaration(d)) ?? baseSym.declarations?.[0];
  const candDecl = candSym.declarations?.find((d) => ts.isClassDeclaration(d)) ?? candSym.declarations?.[0];
  if (!baseDecl || !candDecl) return changes;

  const baseFile = baseDecl.getSourceFile().fileName;
  const candFile = candDecl.getSourceFile().fileName;
  const baseOrig = rawDual.readOriginalText(baseFile);
  const candOrig = rawDual.readOriginalText(candFile);
  if (!baseOrig || !candOrig) return changes;

  const baseCls = findClassNodeByName(baseFile, baseOrig, baseSym.getName());
  const candCls = findClassNodeByName(candFile, candOrig, candSym.getName());
  if (!baseCls || !candCls) return changes;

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

  const baseMembers = extractPublicProtectedMembers(baseCls.cls, baseCls.sf);
  const candMembers = extractPublicProtectedMembers(candCls.cls, candCls.sf);

  for (const [key, bGroup] of baseMembers) {
    const cGroup = candMembers.get(key);
    const memberName = bGroup[0]!.name;
    if (!cGroup || cGroup.length === 0) {
      changes.push({
        id: `class/member-removed:${subpath}:${exportName}.${memberName}`,
        severity: 'major',
        category: 'class',
        subpath,
        symbol: `${exportName}.${memberName}`,
        code: 'class/member-removed',
        message: `Removed member "${memberName}" from class "${exportName}".`,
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
        category: 'class',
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
        id: `class/member-overload-added:${subpath}:${exportName}.${memberName}`,
        severity: 'minor',
        category: 'class',
        subpath,
        symbol: `${exportName}.${memberName}`,
        code: 'class/member-overload-added',
        message: `Added overload to "${exportName}.${memberName}".`,
        candidateLocation: candLoc,
      });
      continue;
    }

    const checkErrors = verifySccMemberWithStubs(stubbedDual, baseFile, candFile, baseCls.cls, candCls.cls, bGroup, cGroup);
    if (checkErrors.length > 0) {
      changes.push({
        id: `class/member-incompatible:${subpath}:${exportName}.${memberName}`,
        severity: 'major',
        category: 'class',
        subpath,
        symbol: `${exportName}.${memberName}`,
        code: 'class/member-incompatible',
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
      id: `${isAbs ? 'class/abstract-member-added' : 'class/member-added'}:${subpath}:${exportName}.${memberName}`,
      severity: isAbs ? 'major' : 'minor',
      category: 'class',
      subpath,
      symbol: `${exportName}.${memberName}`,
      code: isAbs ? 'class/abstract-member-added' : 'class/member-added',
      message: isAbs
        ? `Added abstract member "${memberName}" to class "${exportName}".`
        : `Added public member "${memberName}" to class "${exportName}".`,
      baselineLocation: baseLoc,
      candidateLocation: candLoc,
    });
  }

  return changes;
}

function findClassNodeByName(
  fileName: string,
  sourceText: string,
  className: string,
): { sf: ts.SourceFile; cls: ts.ClassDeclaration } | null {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true);
  let found: ts.ClassDeclaration | undefined;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isClassDeclaration(n) && n.name?.text === className) {
      found = n;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found ? { sf, cls: found } : null;
}

function extractPublicProtectedMembers(
  cls: ts.ClassDeclaration,
  sf: ts.SourceFile,
): Map<string, ParsedClassMember[]> {
  const map = new Map<string, ParsedClassMember[]>();
  for (const member of cls.members) {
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
  baseFile: string,
  candFile: string,
  baseCls: ts.ClassDeclaration,
  candCls: ts.ClassDeclaration,
  bGroup: ParsedClassMember[],
  cGroup: ParsedClassMember[],
): string[] {
  const baseSpec = baseFile.replace(/\.d\.mts$/, '.mjs').replace(/\.d\.cts$/, '.cjs').replace(/\.d\.ts$/, '');
  const candSpec = candFile.replace(/\.d\.mts$/, '.mjs').replace(/\.d\.cts$/, '.cjs').replace(/\.d\.ts$/, '');
  const bTp = baseCls.typeParameters?.map((p) => p.name.text).join(', ') ?? '';
  const cTp = candCls.typeParameters?.map((p) => p.name.text).join(', ') ?? '';
  const stripMods = (text: string): string =>
    text.replace(/\b(public|protected|private|abstract|override)\s+/g, '');
  const bHeader = bTp ? `<${bTp.split(',').map((t) => `${t.trim()} = any`).join(', ')}>` : '';
  const cHeader = cTp ? `<${cTp.split(',').map((t) => `${t.trim()} = any`).join(', ')}>` : '';
  const snippet = [
    `import type * as __B from ${JSON.stringify(baseSpec)};`,
    `import type * as __C from ${JSON.stringify(candSpec)};`,
    `declare class __TB_B${bHeader} { ${bGroup.map((m) => stripMods(m.rawText)).join('\n')} }`,
    `declare class __TB_C${cHeader} { ${cGroup.map((m) => stripMods(m.rawText)).join('\n')} }`,
    `const __tb_check: __TB_B = null as unknown as __TB_C;`,
  ].join('\n');
  const errs = stubbedDual.diagnoseAssignability(snippet);
  return errs.filter((e) => !e.includes('Cannot find name'));
}

function hasLocalReference(node: ts.Node): boolean {
  let found = false;
  const builtIns = new Set(['string', 'number', 'boolean', 'symbol', 'bigint', 'object', 'unknown', 'any', 'never', 'void', 'undefined', 'null', 'Record', 'Array', 'ReadonlyArray', 'Promise', 'Partial', 'Required', 'Pick', 'Omit']);
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && !builtIns.has(n.typeName.text)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function collectExportMap(checker: ts.TypeChecker, moduleSymbol: ts.Symbol): Map<string, ts.Symbol> {
  const map = new Map<string, ts.Symbol>();
  for (const sym of checker.getExportsOfModule(moduleSymbol)) {
    const name = sym.getName();
    if (name.startsWith('__tb_')) continue;
    map.set(name, sym);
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

function lookupEnumMetadata(sym: ts.Symbol, dual: DualProgram): EnumMetadata | undefined {
  const decl = sym.declarations?.find((d) => ts.isEnumDeclaration(d)) ?? sym.declarations?.[0];
  if (!decl) return undefined;
  const sf = decl.getSourceFile();
  const original = dual.readOriginalText(sf.fileName);
  if (!original) return undefined;
  const enums = extractEnumMetadata(sf.fileName, original);
  return enums.get(sym.getName());
}

function lookupClassMetadata(sym: ts.Symbol, dual: DualProgram): ClassMetadata | undefined {
  if (!(sym.flags & ts.SymbolFlags.Class)) return undefined;
  const decl = sym.declarations?.find((d) => ts.isClassDeclaration(d)) ?? sym.declarations?.[0];
  if (!decl) return undefined;
  const sf = decl.getSourceFile();
  const original = dual.readOriginalText(sf.fileName);
  if (!original) return undefined;
  const classes = extractClassMetadata(sf.fileName, original);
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

function buildImportProof(importSpec: string, exportName: string): string {
  if (exportName === 'default') {
    return `import pkgDefault from ${JSON.stringify(importSpec)};\nvoid pkgDefault;`;
  }
  return `import { ${exportName} } from ${JSON.stringify(importSpec)};\nvoid ${exportName};`;
}

function buildValueUseProof(importSpec: string, exportName: string): string {
  if (exportName === 'default') {
    return `import pkgDefault from ${JSON.stringify(importSpec)};\nconsole.log(pkgDefault);`;
  }
  return `import { ${exportName} } from ${JSON.stringify(importSpec)};\nconsole.log(${exportName});`;
}

function buildValueProof(
  checker: ts.TypeChecker,
  importSpec: string,
  exportName: string,
  oldType: ts.Type,
  newType: ts.Type,
  isClass: boolean,
): string {
  const impLine =
    exportName === 'default'
      ? `import pkgDefault from ${JSON.stringify(importSpec)};`
      : `import { ${exportName} } from ${JSON.stringify(importSpec)};`;
  const ref = exportName === 'default' ? 'pkgDefault' : exportName;

  if (isClass) {
    return `${impLine}\ntype BaselineCtor = ${formatShortType(checker, oldType)};\nconst _check: BaselineCtor = ${ref}; // fails on candidate`;
  }
  const sig = oldType.getCallSignatures()[0];
  if (sig) {
    const sigText = checker.signatureToString(sig);
    return `${impLine}\nconst call: ${sigText} = ${ref}; // fails on candidate\nvoid call;`;
  }
  return `${impLine}\ntype Baseline = ${formatShortType(checker, oldType)};\nconst _check: Baseline = ${ref}; // fails on candidate (now ${formatShortType(checker, newType)})`;
}

function buildTypeProof(
  importSpec: string,
  exportName: string,
  direction: 'input' | 'output' | 'both' = 'output',
): string {
  const impLine =
    exportName === 'default'
      ? `import type Target from ${JSON.stringify(importSpec)};`
      : `import type { ${exportName} as Target } from ${JSON.stringify(importSpec)};`;
  if (direction === 'input') {
    return `${impLine}\ndeclare const baselineValue: Baseline${exportName};\nconst _check: Target = baselineValue; // fails on candidate`;
  }
  if (direction === 'output') {
    return `${impLine}\ndeclare const candidateValue: Target;\nconst _check: Baseline${exportName} = candidateValue; // fails on candidate`;
  }
  return `${impLine}\ndeclare const baselineValue: Baseline${exportName};\nconst _check: Target = baselineValue; // fails on candidate`;
}
