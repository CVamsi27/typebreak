import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import {
  canonicalizeDeclarationText,
  canonicalizeNodeText,
  findRecursiveGenericClassSccNames,
  hashCanonical,
  stubSccClassBodies,
} from './canonical.js';
import { normalizeDeclarationSource } from './normalize.js';

export const BASELINE_ROOT = '/__typebreak_baseline__';
export const CANDIDATE_ROOT = '/__typebreak_candidate__';
export const CHECK_FILE = '/__typebreak_check__.ts';
export const BASE_ALIAS_PLACEHOLDER = '__TB_BASE_ALIAS__';
const AMBIENT_BASE_PREFIX = '__tb_ambient_base__';
const AMBIENT_CAND_PREFIX = '__tb_ambient_cand__';

const require = createRequire(import.meta.url);
const TS_LIB_DIR = path.dirname(require.resolve('typescript'));

export interface DualProgram {
  program: ts.Program;
  checker: ts.TypeChecker;
  baseRoot: string;
  candRoot: string;
  pkgName: string;
  toVirtualBaseline(relPath: string): string;
  toVirtualCandidate(relPath: string): string;
  toRealPath(virtualPath: string): string | null;
  readOriginalText(virtualPath: string): string | undefined;
  hasIdenticalCanonicalFile(baseVirtualFile: string, candVirtualFile: string): boolean;
  hasIdenticalCanonicalTree(baseVirtualFile: string, candVirtualFile: string): boolean;
  hasAmbientModules(): boolean;
  getAmbientModuleSpec(virtualFile: string, moduleSpec: string): string | undefined;
  isDeclarationCanonicallyEqual(baseSym: ts.Symbol, candSym: ts.Symbol): boolean;
  getSccClassNames(virtualFile: string): Set<string>;
  getStubbedProgram(): DualProgram | null;
  diagnoseAssignability(snippet: string): string[];
  diagnoseBatch(queries: DiagnosticQuery[]): DiagnoseBatchResult;
}

export interface DiagnoseBatchResult {
  diagnostics: Map<string, string[]>;
  skippedIds: Set<string>;
  depthLimitedIds: Set<string>;
}

export interface DiagnosticQuery {
  id: string;
  baseFile: string;
  candFile: string;
  baseAmbientSpec?: string;
  candAmbientSpec?: string;
  exportName: string;
  kind: 'value' | 'type' | 'generic';
  direction: 'candToBase' | 'baseToCand';
  paramsHeader?: string[];
  argNames?: string[];
}

export interface CreateDualProgramOptions {
  baseRoot: string;
  candRoot: string;
  pkgName: string;
  baseFiles: string[];
  candFiles: string[];
  /** Optional map of virtualFile -> cyclic SCC class names to replace with nominal stubs. */
  sccStubs?: Map<string, Set<string>>;
}

export function createDualProgram(opts: CreateDualProgramOptions): DualProgram {
  const baseRoot = safeRealpath(opts.baseRoot);
  const candRoot = safeRealpath(opts.candRoot);
  const normalizedCache = new Map<string, string>();
  const originalCache = new Map<string, string>();
  const canonicalHashCache = new Map<string, string>();
  const treeIdenticalCache = new Map<string, boolean>();
  const sccCache = new Map<string, Set<string>>();
  const virtualFileMap = new Map<string, string>();
  const sccStubs = opts.sccStubs;

  const toVirtualBaseline = (relPath: string): string =>
    `${BASELINE_ROOT}/${relPath.split(path.sep).join('/').replace(/^\.\//, '')}`;
  const toVirtualCandidate = (relPath: string): string =>
    `${CANDIDATE_ROOT}/${relPath.split(path.sep).join('/').replace(/^\.\//, '')}`;

  const toRealPath = (fileName: string): string | null => {
    const posix = normalizePosix(fileName);
    if (posix === BASELINE_ROOT || posix.startsWith(`${BASELINE_ROOT}/`)) {
      const rel = posix.slice(BASELINE_ROOT.length + 1);
      return rel ? path.join(baseRoot, rel) : baseRoot;
    }
    if (posix === CANDIDATE_ROOT || posix.startsWith(`${CANDIDATE_ROOT}/`)) {
      const rel = posix.slice(CANDIDATE_ROOT.length + 1);
      return rel ? path.join(candRoot, rel) : candRoot;
    }
    return null;
  };

  const readDiskText = (realPath: string): string | undefined => {
    try {
      return readFileSync(realPath, 'utf8');
    } catch {
      return undefined;
    }
  };

  const readOriginalText = (fileName: string): string | undefined => {
    const posix = normalizePosix(fileName);
    const cached = originalCache.get(posix);
    if (cached !== undefined) return cached;
    const real = toRealPath(posix) ?? fileName;
    const text = readDiskText(real);
    if (text !== undefined) originalCache.set(posix, text);
    return text;
  };

  const ambientNamesBase = detectAmbientModuleNames(
    opts.baseFiles.map(toVirtualBaseline),
    opts.pkgName,
    readOriginalText,
  );
  const ambientNamesCand = detectAmbientModuleNames(
    opts.candFiles.map(toVirtualCandidate),
    opts.pkgName,
    readOriginalText,
  );
  const hasAnyAmbient = ambientNamesBase.size > 0 || ambientNamesCand.size > 0;

  const readVirtualText = (fileName: string): string | undefined => {
    const posix = normalizePosix(fileName);
    const injected = virtualFileMap.get(posix);
    if (injected !== undefined) return injected;

    const cached = normalizedCache.get(posix);
    if (cached !== undefined) return cached;

    const real = toRealPath(posix);
    if (real !== null) {
      const raw = readOriginalText(posix);
      if (raw === undefined) return undefined;
      const shouldNormalize = isDeclarationFile(posix);
      let processed = shouldNormalize ? normalizeDeclarationSource(posix, raw) : raw;
      if (shouldNormalize) {
        if (posix.startsWith(`${BASELINE_ROOT}/`) && ambientNamesBase.size > 0) {
          processed = rewriteAmbientModuleNames(posix, processed, ambientNamesBase, AMBIENT_BASE_PREFIX);
        } else if (posix.startsWith(`${CANDIDATE_ROOT}/`) && ambientNamesCand.size > 0) {
          processed = rewriteAmbientModuleNames(posix, processed, ambientNamesCand, AMBIENT_CAND_PREFIX);
        }
      }
      const stubSet = sccStubs?.get(posix);
      if (stubSet && stubSet.size > 0) {
        processed = stubSccClassBodies(posix, processed, stubSet);
      }
      normalizedCache.set(posix, processed);
      return processed;
    }

    return readDiskText(fileName);
  };

  const fileExists = (fileName: string): boolean => {
    const posix = normalizePosix(fileName);
    if (virtualFileMap.has(posix)) return true;
    const real = toRealPath(posix) ?? fileName;
    try {
      return statSync(real).isFile();
    } catch {
      return false;
    }
  };

  const directoryExists = (dirName: string): boolean => {
    const posix = normalizePosix(dirName);
    if (posix === BASELINE_ROOT || posix === CANDIDATE_ROOT) return true;
    const real = toRealPath(posix) ?? dirName;
    try {
      return statSync(real).isDirectory();
    } catch {
      return false;
    }
  };

  const getDirectories = (dirName: string): string[] => {
    const real = toRealPath(dirName) ?? dirName;
    try {
      return readdirSync(real, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return [];
    }
  };

  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    allowJs: false,
    maxNodeModuleJsDepth: 0,
    types: detectDefaultTypes(candRoot, baseRoot),
    typeRoots: detectTypeRoots(candRoot, baseRoot),
  };

  const sideHost = (sideRoot: string): ts.ModuleResolutionHost => ({
    fileExists: (f) => {
      const posix = normalizePosix(f);
      if (posix.startsWith(`${sideRoot}/`)) {
        return fileExists(posix);
      }
      return false;
    },
    readFile: (f) => {
      const posix = normalizePosix(f);
      if (posix.startsWith(`${sideRoot}/`)) {
        return readVirtualText(posix);
      }
      return undefined;
    },
    directoryExists: (d) => {
      const posix = normalizePosix(d);
      if (posix === sideRoot || posix.startsWith(`${sideRoot}/`)) {
        return directoryExists(posix);
      }
      return false;
    },
    getDirectories: (d) => {
      const posix = normalizePosix(d);
      if (posix === sideRoot || posix.startsWith(`${sideRoot}/`)) {
        return getDirectories(posix);
      }
      return [];
    },
    realpath: (p) => normalizePosix(p),
  });

  const baseSideHost = sideHost(BASELINE_ROOT);
  const candSideHost = sideHost(CANDIDATE_ROOT);
  // Use the same resolution for the compiler and the equal-tree shortcut. In
  // particular, "./x.mjs" can resolve to x.d.mts even when x.d.ts also exists.
  const resolveLocal = (spec: string, containing: string) => {
    const isBase = containing.startsWith(BASELINE_ROOT + '/');
    const side = isBase ? baseSideHost : candSideHost;
    if (isSelfImport(spec, opts.pkgName)) {
      const subpath = spec === opts.pkgName ? './index' : '.' + spec.slice(opts.pkgName.length);
      const anchor = (isBase ? BASELINE_ROOT : CANDIDATE_ROOT) + '/package.json';
      return ts.resolveModuleName(subpath, anchor, compilerOptions, side);
    }
    const direct = ts.resolveModuleName(spec, containing, compilerOptions, side);
    return direct.resolvedModule ? direct : resolveRelativeDtsFallback(spec, containing, side.fileExists);
  };

  // A declaration can be reachable from many entrypoints. Cache its outgoing
  // edges, never a partially explored tree (a cycle can still reach a change).
  const dependencyCache = new Map<string, DeclarationDeps>();
  const getDependencies = (file: string): DeclarationDeps | undefined => {
    const cached = dependencyCache.get(file);
    if (cached) return cached;
    const raw = readOriginalText(file);
    if (raw === undefined) return undefined;
    const sf = ts.createSourceFile(file, raw, ts.ScriptTarget.ESNext, false);
    const deps = collectDependencies(sf, opts.pkgName, resolveLocal);
    dependencyCache.set(file, deps);
    return deps;
  };

  const diskHost: ts.ModuleResolutionHost = {
    fileExists: (f) => existsSync(f) && isFile(f),
    readFile: (f) => readDiskText(f),
    directoryExists: (d) => existsSync(d) && isDir(d),
    getDirectories: (d) => getDirectories(d),
    realpath: (p) => safeRealpath(p),
  };

  const resolveBareExternal = (
    specifier: string,
    containingRealFile: string,
  ): ts.ResolvedModuleWithFailedLookupLocations => {
    // Try candidate root first, then baseline root so both sides share identical external types.
    const tryContaining = [
      containingRealFile,
      path.join(candRoot, '__typebreak_resolver__.ts'),
      path.join(baseRoot, '__typebreak_resolver__.ts'),
    ];
    for (const anchor of tryContaining) {
      const resolved = ts.resolveModuleName(specifier, anchor, compilerOptions, diskHost);
      if (resolved.resolvedModule) {
        return resolved;
      }
    }
    return { resolvedModule: undefined };
  };

  const host: ts.CompilerHost = {
    getSourceFile(fileName, languageVersion) {
      const text = readVirtualText(fileName);
      if (text === undefined) return undefined;
      return ts.createSourceFile(fileName, text, languageVersion, true);
    },
    writeFile() {
      // Read-only compiler host.
    },
    getCurrentDirectory: () => candRoot,
    getDirectories,
    fileExists,
    readFile: readVirtualText,
    directoryExists,
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    getDefaultLibFileName: (options) => path.join(TS_LIB_DIR, ts.getDefaultLibFileName(options)),
    getDefaultLibLocation: () => TS_LIB_DIR,
    realpath: (p) => {
      const posix = normalizePosix(p);
      if (posix.startsWith(`${BASELINE_ROOT}/`) || posix.startsWith(`${CANDIDATE_ROOT}/`)) {
        return posix;
      }
      return safeRealpath(p);
    },
    resolveModuleNameLiterals(moduleLiterals, containingFile) {
      const posixContaining = normalizePosix(containingFile);
      const isBase = posixContaining.startsWith(`${BASELINE_ROOT}/`);
      const isCand = posixContaining.startsWith(`${CANDIDATE_ROOT}/`);
      const containingVirtualRoot = isBase ? BASELINE_ROOT : isCand ? CANDIDATE_ROOT : null;
      const containingSideHost = isBase ? baseSideHost : isCand ? candSideHost : null;
      const containingReal = toRealPath(posixContaining) ?? containingFile;

      return moduleLiterals.map((lit) => {
        const spec = lit.text;

        // Side-scoped ambient module declarations resolve globally inside the TS program.
        if (spec.startsWith(AMBIENT_BASE_PREFIX) || spec.startsWith(AMBIENT_CAND_PREFIX)) {
          return { resolvedModule: undefined };
        }

        // Direct virtual imports from our synthetic diagnostic check file.
        if (spec.startsWith(`${BASELINE_ROOT}/`)) {
          const direct = ts.resolveModuleName(spec, CHECK_FILE, compilerOptions, baseSideHost);
          if (direct.resolvedModule) return direct;
          return resolveRelativeDtsFallback(spec, CHECK_FILE, fileExists);
        }
        if (spec.startsWith(`${CANDIDATE_ROOT}/`)) {
          const direct = ts.resolveModuleName(spec, CHECK_FILE, compilerOptions, candSideHost);
          if (direct.resolvedModule) return direct;
          return resolveRelativeDtsFallback(spec, CHECK_FILE, fileExists);
        }

        // Relative imports stay strictly inside the containing virtual root, except when a
        // candidate relative subtree is canonically identical to baseline (and self-contained):
        // aliasing it to baseline gives O(1) symbol identity and cuts memory/CPU dramatically.
        if ((spec.startsWith('./') || spec.startsWith('../')) && containingVirtualRoot && containingSideHost) {
          const resolved = resolveLocal(spec, posixContaining);
          if (isCand && !sccStubs && !hasAnyAmbient && resolved.resolvedModule) {
            const candTarget = normalizePosix(resolved.resolvedModule.resolvedFileName);
            if (candTarget.startsWith(`${CANDIDATE_ROOT}/`)) {
              const rel = candTarget.slice(CANDIDATE_ROOT.length + 1);
              const baseTarget = `${BASELINE_ROOT}/${rel}`;
              if (fileExists(baseTarget) && isIdenticalCanonicalTreeFromDisk(baseTarget, candTarget, readOriginalText, getDependencies, canonicalHashCache, treeIdenticalCache)) {
                return {
                  resolvedModule: {
                    ...resolved.resolvedModule,
                    resolvedFileName: baseTarget,
                  },
                };
              }
            }
          }
          return resolved;
        }

        // Self-package imports stay inside the same virtual root.
        if (containingVirtualRoot && isSelfImport(spec, opts.pkgName)) {
          const direct = resolveLocal(spec, posixContaining);
          if (direct.resolvedModule) return direct;
        }

        // External packages resolve on real disk so both sides share identical external types.
        return resolveBareExternal(spec, containingReal);
      });
    },
  };

  const rootNames = [
    ...opts.baseFiles.map(toVirtualBaseline),
    ...opts.candFiles.map(toVirtualCandidate),
  ];

  let currentProgram = ts.createProgram(rootNames, compilerOptions, host);

  const getCanonicalHash = (virtualFile: string): string | undefined => {
    const posix = normalizePosix(virtualFile);
    const cached = canonicalHashCache.get(posix);
    if (cached !== undefined) return cached;
    const raw = readOriginalText(posix);
    if (raw === undefined) return undefined;
    const hash = hashCanonical(canonicalizeDeclarationText(posix, raw));
    canonicalHashCache.set(posix, hash);
    return hash;
  };

  const hasIdenticalCanonicalFile = (baseVirtualFile: string, candVirtualFile: string): boolean => {
    const hBase = getCanonicalHash(baseVirtualFile);
    const hCand = getCanonicalHash(candVirtualFile);
    return hBase !== undefined && hBase === hCand;
  };

  const hasIdenticalCanonicalTree = (baseVirtualFile: string, candVirtualFile: string): boolean => {
    return isIdenticalCanonicalTreeFromDisk(
      normalizePosix(baseVirtualFile),
      normalizePosix(candVirtualFile),
      readOriginalText,
      getDependencies,
      canonicalHashCache,
      treeIdenticalCache,
      true,
    );
  };

  const getAmbientModuleSpec = (virtualFile: string, moduleSpec: string): string | undefined => {
    const posix = normalizePosix(virtualFile);
    if (posix.startsWith(`${BASELINE_ROOT}/`) && ambientNamesBase.has(moduleSpec)) {
      return `${AMBIENT_BASE_PREFIX}${moduleSpec}`;
    }
    if (posix.startsWith(`${CANDIDATE_ROOT}/`) && ambientNamesCand.has(moduleSpec)) {
      return `${AMBIENT_CAND_PREFIX}${moduleSpec}`;
    }
    return undefined;
  };

  const hasAmbientModules = (): boolean => hasAnyAmbient;

  const isDeclarationCanonicallyEqual = (baseSym: ts.Symbol, candSym: ts.Symbol): boolean => {
    const bDecl = baseSym.valueDeclaration ?? baseSym.declarations?.[0];
    const cDecl = candSym.valueDeclaration ?? candSym.declarations?.[0];
    if (!bDecl || !cDecl) return false;
    const bSf = bDecl.getSourceFile();
    const cSf = cDecl.getSourceFile();
    if (bSf.fileName.startsWith(BASELINE_ROOT) && cSf.fileName.startsWith(CANDIDATE_ROOT)) {
      if (hasIdenticalCanonicalFile(bSf.fileName, cSf.fileName)) return true;
      // Compare original un-normalized node canonical text to avoid drift from normalization.
      const bOrig = readOriginalText(bSf.fileName);
      const cOrig = readOriginalText(cSf.fileName);
      if (!bOrig || !cOrig) return false;
      const bCanon = canonicalizeNodeText(bDecl, bSf);
      const cCanon = canonicalizeNodeText(cDecl, cSf);
      return bCanon === cCanon;
    }
    return false;
  };

  const getSccClassNames = (virtualFile: string): Set<string> => {
    const posix = normalizePosix(virtualFile);
    const cached = sccCache.get(posix);
    if (cached) return cached;
    const raw = readOriginalText(posix);
    if (!raw) {
      const empty = new Set<string>();
      sccCache.set(posix, empty);
      return empty;
    }
    const found = findRecursiveGenericClassSccNames(posix, raw);
    sccCache.set(posix, found);
    return found;
  };

  let cachedStubbed: DualProgram | null | undefined;
  const getStubbedProgram = (): DualProgram | null => {
    if (sccStubs) return null;
    if (cachedStubbed !== undefined) return cachedStubbed;
    const stubs = new Map<string, Set<string>>();
    // Collect paired baseline/candidate SCC names across all loaded virtual files.
    const byRel = new Map<string, { base?: string; cand?: string }>();
    for (const sf of currentProgram.getSourceFiles()) {
      const posix = normalizePosix(sf.fileName);
      if (!isDeclarationFile(posix)) continue;
      if (posix.startsWith(`${BASELINE_ROOT}/`)) {
        const rel = posix.slice(BASELINE_ROOT.length + 1);
        const entry = byRel.get(rel) ?? {};
        entry.base = posix;
        byRel.set(rel, entry);
      } else if (posix.startsWith(`${CANDIDATE_ROOT}/`)) {
        const rel = posix.slice(CANDIDATE_ROOT.length + 1);
        const entry = byRel.get(rel) ?? {};
        entry.cand = posix;
        byRel.set(rel, entry);
      }
    }
    for (const entry of byRel.values()) {
      if (!entry.base && !entry.cand) continue;
      const union = new Set<string>();
      if (entry.base) for (const n of getSccClassNames(entry.base)) union.add(n);
      if (entry.cand) for (const n of getSccClassNames(entry.cand)) union.add(n);
      if (union.size >= 3) {
        if (entry.base) stubs.set(entry.base, union);
        if (entry.cand) stubs.set(entry.cand, union);
      }
    }
    if (stubs.size === 0) {
      cachedStubbed = null;
      return null;
    }
    cachedStubbed = createDualProgram({
      baseRoot: opts.baseRoot,
      candRoot: opts.candRoot,
      pkgName: opts.pkgName,
      baseFiles: opts.baseFiles,
      candFiles: opts.candFiles,
      sccStubs: stubs,
    });
    return cachedStubbed;
  };

  const diagnoseAssignability = (snippet: string): string[] => {
    virtualFileMap.set(CHECK_FILE, snippet);
    try {
      const checkProgram = ts.createProgram([...rootNames, CHECK_FILE], compilerOptions, host, currentProgram);
      const sf = checkProgram.getSourceFile(CHECK_FILE);
      if (!sf) return [];
      const diags = checkProgram.getSemanticDiagnostics(sf);
      return diags.map((d) => sanitizeDiagnostic(ts.flattenDiagnosticMessageText(d.messageText, '\n')));
    } catch (err) {
      if (err instanceof RangeError) return [];
      throw err;
    } finally {
      virtualFileMap.delete(CHECK_FILE);
    }
  };

  /**
   * Executes all assignability & generic body checks inside ONE single virtual
   * source file and ONE incremental `ts.Program`, avoiding repeated program
   * construction and OOM on large generic-heavy libraries like Zod.
   */
  const diagnoseBatch = (queries: DiagnosticQuery[]): DiagnoseBatchResult => {
    const diagnostics = new Map<string, string[]>();
    const skippedIds = new Set<string>();
    const depthLimitedIds = new Set<string>();
    if (queries.length === 0) return { diagnostics, skippedIds, depthLimitedIds };

    // Collect unique virtual file imports and assign stable aliases.
    const fileAlias = new Map<string, string>();
    const importLines: string[] = [];
    const getFileAlias = (virtualFile: string, ambientModuleSpec?: string): string => {
      const key = ambientModuleSpec ? `ambient:${ambientModuleSpec}` : virtualFile;
      const existing = fileAlias.get(key);
      if (existing) return existing;
      const alias = `__TB_Mod_${fileAlias.size}`;
      fileAlias.set(key, alias);
      const spec =
        ambientModuleSpec ??
        virtualFile.replace(/\.d\.mts$/, '.mjs').replace(/\.d\.cts$/, '.cjs').replace(/\.d\.ts$/, '');
      importLines.push(`import type * as ${alias}_T from ${JSON.stringify(spec)};`);
      importLines.push(`import * as ${alias}_V from ${JSON.stringify(spec)};`);
      return alias;
    };

    const bodyLines: string[] = [];
    // Track exact 0-based line index inside bodyLines.
    const bodyLineToQueryId = new Map<number, string>();

    for (let i = 0; i < queries.length; i++) {
      const q = queries[i]!;
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(q.exportName)) continue;
      const bAlias = getFileAlias(q.baseFile, q.baseAmbientSpec);
      const cAlias = getFileAlias(q.candFile, q.candAmbientSpec);
      const prop = `.${q.exportName}`;
      bodyLineToQueryId.set(bodyLines.length, q.id);
      diagnostics.set(q.id, []);

      if (q.kind === 'value') {
        const bRef = `${bAlias}_V${prop}`;
        const cRef = `${cAlias}_V${prop}`;
        bodyLines.push(
          q.direction === 'candToBase'
            ? `declare const __tb_c_${i}: typeof ${cRef}; const __tb_r_${i}: typeof ${bRef} = __tb_c_${i};`
            : `declare const __tb_b_${i}: typeof ${bRef}; const __tb_r_${i}: typeof ${cRef} = __tb_b_${i};`,
        );
      } else if (q.kind === 'type') {
        const bRef = `${bAlias}_T${prop}`;
        const cRef = `${cAlias}_T${prop}`;
        bodyLines.push(
          q.direction === 'candToBase'
            ? `const __tb_r_${i}: ${bRef} = null as unknown as ${cRef};`
            : `const __tb_r_${i}: ${cRef} = null as unknown as ${bRef};`,
        );
      } else {
        const bRef = `${bAlias}_T${prop}`;
        const cRef = `${cAlias}_T${prop}`;
        const header = (q.paramsHeader ?? [])
          .map((p) => p.replaceAll(BASE_ALIAS_PLACEHOLDER, `${bAlias}_T`))
          .join(', ');
        const args = (q.argNames ?? []).join(', ');
        const tParams = header ? `<${header}>` : '';
        bodyLines.push(
          q.direction === 'candToBase'
            ? `const __tb_g_${i} = ${tParams}(x: ${cRef}<${args}>): ${bRef}<${args}> => x;`
            : `const __tb_g_${i} = ${tParams}(x: ${bRef}<${args}>): ${cRef}<${args}> => x;`,
        );
      }
    }

    if (bodyLines.length === 0) return { diagnostics, skippedIds, depthLimitedIds };
    const headerLines = [...importLines];
    const headerLineCount = headerLines.length;
    const snippet = [...headerLines, ...bodyLines].join('\n');
    let hitRangeError = false;
    virtualFileMap.set(CHECK_FILE, snippet);
    try {
      const checkProgram = ts.createProgram([...rootNames, CHECK_FILE], compilerOptions, host, currentProgram);
      const sf = checkProgram.getSourceFile(CHECK_FILE);
      if (!sf) return { diagnostics, skippedIds, depthLimitedIds };
      const diags = checkProgram.getSemanticDiagnostics(sf);
      for (const d of diags) {
        if (d.start === undefined) continue;
        const { line } = sf.getLineAndCharacterOfPosition(d.start);
        const qid = bodyLineToQueryId.get(line - headerLineCount);
        if (!qid) continue;
        if (d.code === 2321) {
          depthLimitedIds.add(qid);
          continue;
        }
        const bucket = diagnostics.get(qid);
        if (bucket) {
          bucket.push(sanitizeDiagnostic(ts.flattenDiagnosticMessageText(d.messageText, '\n')));
        }
      }
    } catch (err) {
      if (err instanceof RangeError) {
        hitRangeError = true;
      } else {
        throw err;
      }
    } finally {
      virtualFileMap.delete(CHECK_FILE);
    }

    if (hitRangeError) {
      if (queries.length <= 1) {
        skippedIds.add(queries[0]!.id);
        return { diagnostics, skippedIds, depthLimitedIds };
      }
      const mid = Math.floor(queries.length / 2);
      const left = diagnoseBatch(queries.slice(0, mid));
      const right = diagnoseBatch(queries.slice(mid));
      for (const part of [left, right]) {
        for (const [k, v] of part.diagnostics) diagnostics.set(k, v);
        for (const id of part.skippedIds) skippedIds.add(id);
        for (const id of part.depthLimitedIds) depthLimitedIds.add(id);
      }
    }

    return { diagnostics, skippedIds, depthLimitedIds };
  };

  return {
    program: currentProgram,
    checker: currentProgram.getTypeChecker(),
    baseRoot,
    candRoot,
    pkgName: opts.pkgName,
    toVirtualBaseline,
    toVirtualCandidate,
    toRealPath,
    readOriginalText,
    hasIdenticalCanonicalFile,
    hasIdenticalCanonicalTree,
    hasAmbientModules,
    getAmbientModuleSpec,
    isDeclarationCanonicallyEqual,
    getSccClassNames,
    getStubbedProgram,
    diagnoseAssignability,
    diagnoseBatch,
  };
}

function isIdenticalCanonicalTreeFromDisk(
  baseVirtualFile: string,
  candVirtualFile: string,
  readOriginalText: (f: string) => string | undefined,
  getDependencies: (file: string) => DeclarationDeps | undefined,
  hashCache: Map<string, string>,
  treeCache: Map<string, boolean>,
  allowSelfImport = false,
): boolean {
  const rootKey = `${allowSelfImport ? '1' : '0'}\0${baseVirtualFile}\0${candVirtualFile}`;
  const cached = treeCache.get(rootKey);
  if (cached !== undefined) return cached;

  const visited = new Set<string>();
  const queue: Array<[string, string]> = [[baseVirtualFile, candVirtualFile]];
  const getHash = (vf: string): string | undefined => {
    const existing = hashCache.get(vf);
    if (existing !== undefined) return existing;
    const raw = readOriginalText(vf);
    if (raw === undefined) return undefined;
    const h = hashCanonical(canonicalizeDeclarationText(vf, raw));
    hashCache.set(vf, h);
    return h;
  };

  let identical = true;
  for (let next = 0; next < queue.length; next++) {
    const [bf, cf] = queue[next]!;
    const pairKey = `${bf}\0${cf}`;
    if (visited.has(pairKey)) continue;
    visited.add(pairKey);

    const bHash = getHash(bf);
    const cHash = getHash(cf);
    if (bHash === undefined || bHash !== cHash) {
      identical = false;
      break;
    }

    const base = getDependencies(bf);
    const candidate = getDependencies(cf);
    if (!base || !candidate || (!allowSelfImport && (base.selfImport || candidate.selfImport))) {
      identical = false;
      break;
    }
    const bDeps = base.files;
    const cDeps = candidate.files;
    if (bDeps.length !== cDeps.length) {
      identical = false;
      break;
    }
    for (let i = 0; i < bDeps.length; i++) {
      const bDep = bDeps[i]!;
      const cDep = cDeps[i]!;
      const bRel = path.posix.relative(path.posix.dirname(bf), bDep);
      const cRel = path.posix.relative(path.posix.dirname(cf), cDep);
      if (bRel !== cRel) {
        identical = false;
        break;
      }
      queue.push([bDep, cDep]);
    }
    if (!identical) break;
  }

  treeCache.set(rootKey, identical);
  return identical;
}

type LocalResolver = (spec: string, containing: string) => ts.ResolvedModuleWithFailedLookupLocations;

function moduleSpecifier(node: ts.Node): string | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    const spec = node.moduleSpecifier;
    if (spec && ts.isStringLiteral(spec)) return spec.text;
  } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    const expr = node.moduleReference.expression;
    if (ts.isStringLiteral(expr)) return expr.text;
  } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    const literal = node.argument.literal;
    if (ts.isStringLiteral(literal)) return literal.text;
  }
  return undefined;
}

function isSelfImport(spec: string, pkgName: string): boolean {
  return Boolean(pkgName) && (spec === pkgName || spec.startsWith(pkgName + '/'));
}

interface DeclarationDeps {
  files: string[];
  selfImport: boolean;
}

function collectDependencies(sf: ts.SourceFile, pkgName: string, resolveLocal: LocalResolver): DeclarationDeps {
  let selfImport = false;
  const specs = new Set<string>();
  for (const ref of sf.referencedFiles) {
    const r = ref.fileName;
    if (!path.posix.isAbsolute(r)) specs.add(r.startsWith('.') ? r : './' + r);
  }
  const visit = (node: ts.Node): void => {
    const spec = moduleSpecifier(node);
    if (spec && isSelfImport(spec, pkgName)) {
      selfImport = true;
      specs.add(spec);
    } else if (spec?.startsWith('./') || spec?.startsWith('../')) {
      specs.add(spec);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const resolved = new Set<string>();
  for (const spec of specs) {
    const r = resolveLocal(spec, sf.fileName).resolvedModule;
    if (r) resolved.add(r.resolvedFileName);
  }
  return { files: [...resolved].sort(), selfImport };
}

function resolveRelativeDtsFallback(
  spec: string,
  containingVirtualFile: string,
  fileExists: (f: string) => boolean,
): ts.ResolvedModuleWithFailedLookupLocations {
  const dir = path.posix.dirname(containingVirtualFile);
  const rawTarget = spec.startsWith('/') ? spec : path.posix.resolve(dir, spec);
  const stripped = rawTarget.replace(/\.(mjs|cjs|js|mts|cts|ts)$/, '');
  const candidates = [
    `${rawTarget}.d.ts`,
    `${rawTarget}.d.mts`,
    `${rawTarget}.d.cts`,
    `${stripped}.d.ts`,
    `${stripped}.d.mts`,
    `${stripped}.d.cts`,
    `${rawTarget}/index.d.ts`,
    `${rawTarget}/index.d.mts`,
    `${rawTarget}/index.d.cts`,
  ];
  for (const cand of candidates) {
    if (fileExists(cand)) {
      const ext = cand.endsWith('.d.mts')
        ? ts.Extension.Dmts
        : cand.endsWith('.d.cts')
          ? ts.Extension.Dcts
          : ts.Extension.Dts;
      return {
        resolvedModule: {
          resolvedFileName: cand,
          extension: ext,
          isExternalLibraryImport: false,
        },
      };
    }
  }
  return { resolvedModule: undefined };
}

function detectTypeRoots(candRoot: string, baseRoot: string): string[] {
  const roots: string[] = [];
  for (const r of [candRoot, baseRoot]) {
    const tr = path.join(r, 'node_modules', '@types');
    if (isDir(tr)) roots.push(tr);
  }
  return roots;
}

function detectDefaultTypes(candRoot: string, baseRoot: string): string[] {
  for (const r of [candRoot, baseRoot]) {
    if (isDir(path.join(r, 'node_modules', '@types', 'node'))) {
      return ['node'];
    }
  }
  return [];
}

function detectAmbientModuleNames(
  virtualFiles: string[],
  pkgName: string,
  readOriginalText: (f: string) => string | undefined,
): Set<string> {
  const names = new Set<string>();
  if (!pkgName) return names;
  for (const vf of virtualFiles) {
    if (!isDeclarationFile(vf)) continue;
    const raw = readOriginalText(vf);
    if (!raw || !raw.includes('declare module')) continue;
    const sf = ts.createSourceFile(vf, raw, ts.ScriptTarget.ESNext, true);
    if (ts.isExternalModule(sf)) continue;
    for (const stmt of sf.statements) {
      if (ts.isModuleDeclaration(stmt) && ts.isStringLiteral(stmt.name)) {
        const modName = stmt.name.text;
        if (modName === pkgName || modName.startsWith(`${pkgName}/`)) {
          names.add(modName);
        }
      }
    }
  }
  return names;
}

function rewriteAmbientModuleNames(
  fileName: string,
  sourceText: string,
  targetNames: Set<string>,
  prefix: string,
): string {
  let hasAny = false;
  for (const name of targetNames) {
    if (sourceText.includes(name)) {
      hasAny = true;
      break;
    }
  }
  if (!hasAny) return sourceText;

  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true);
  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  const rewriteLiteral = (lit: ts.StringLiteral): void => {
    if (targetNames.has(lit.text)) {
      edits.push({
        start: lit.getStart(sf),
        end: lit.getEnd(),
        replacement: JSON.stringify(`${prefix}${lit.text}`),
      });
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
      rewriteLiteral(node.name);
    } else if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      rewriteLiteral(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      rewriteLiteral(node.moduleReference.expression);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      rewriteLiteral(node.argument.literal);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (edits.length === 0) return sourceText;
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let output = sourceText;
  let lastStart = output.length + 1;
  for (const edit of edits) {
    if (edit.end > lastStart) continue;
    output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
    lastStart = edit.start;
  }
  return output;
}

function sanitizeDiagnostic(message: string): string {
  return message
    .replaceAll(`${BASELINE_ROOT}/`, 'baseline/')
    .replaceAll(`${CANDIDATE_ROOT}/`, 'candidate/')
    .replaceAll(AMBIENT_BASE_PREFIX, '')
    .replaceAll(AMBIENT_CAND_PREFIX, '')
    .replaceAll('__tb_protected_', 'protected ')
    .replaceAll('__tb_class_brand__', '<private>')
    .replaceAll('__tb_unique_symbol__', 'unique symbol ');
}

function isDeclarationFile(fileName: string): boolean {
  return fileName.endsWith('.d.ts') || fileName.endsWith('.d.mts') || fileName.endsWith('.d.cts');
}

function normalizePosix(p: string): string {
  return p.split(path.sep).join('/');
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
