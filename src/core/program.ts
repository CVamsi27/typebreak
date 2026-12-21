import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import {
  canonicalizeDeclarationText,
  canonicalizeNodeText,
  findProgramRecursiveGenericSccs,
  findRecursiveGenericClassSccNames,
  hashCanonical,
  stubSccDeclarations,
} from './canonical.js';
import { extractEnumMetadata, normalizeDeclarationSource, type EnumMetadata } from './normalize.js';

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
  getUnresolvedExternalModules(): string[];
  resolutionWarnings: ReadonlySet<string>;
  isDeclarationCanonicallyEqual(baseSym: ts.Symbol, candSym: ts.Symbol): boolean;
  isSymbolTreeCanonicallyEqual(baseSym: ts.Symbol, candSym: ts.Symbol): boolean;
  getSccClassNames(virtualFile: string): Set<string>;
  getStubbedNames(): { classOrIface: Set<string>; typeAlias: Set<string> };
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

export interface StubEntry {
  classOrIface: Set<string>;
  typeAlias: Set<string>;
}

export interface CreateDualProgramOptions {
  baseRoot: string;
  candRoot: string;
  pkgName: string;
  baseFiles: string[];
  candFiles: string[];
  exportsOnly?: boolean;
  /** Optional map of virtualFile -> cyclic SCC declarations to replace with nominal stubs. */
  sccStubs?: Map<string, StubEntry>;
}

const MAX_BATCH_CHUNK_WEIGHT = 160;
const MAX_SYM_EQUAL_PAIRS = 10000;

export function createDualProgram(opts: CreateDualProgramOptions): DualProgram {
  const baseRoot = safeRealpath(opts.baseRoot);
  const candRoot = safeRealpath(opts.candRoot);
  const normalizedCache = new Map<string, string>();
  const originalCache = new Map<string, string>();
  const canonicalHashCache = new Map<string, string>();
  const treeIdenticalCache = new Map<string, boolean>();
  const sccCache = new Map<string, Set<string>>();
  const virtualFileMap = new Map<string, string>();
  const unresolvedExternals = new Set<string>();
  const sccStubs = opts.sccStubs;
  const stubbedClassOrIfaceNames = new Set<string>();
  const stubbedTypeAliasNames = new Set<string>();
  if (sccStubs) {
    for (const entry of sccStubs.values()) {
      for (const n of entry.classOrIface) stubbedClassOrIfaceNames.add(n);
      for (const n of entry.typeAlias) stubbedTypeAliasNames.add(n);
    }
  }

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
      const shouldNormalize = !opts.exportsOnly && isDeclarationFile(posix);
      let processed = shouldNormalize ? normalizeDeclarationSource(posix, raw) : raw;
      if (shouldNormalize) {
        if (posix.startsWith(`${BASELINE_ROOT}/`) && ambientNamesBase.size > 0) {
          processed = rewriteAmbientModuleNames(posix, processed, ambientNamesBase, AMBIENT_BASE_PREFIX);
        } else if (posix.startsWith(`${CANDIDATE_ROOT}/`) && ambientNamesCand.size > 0) {
          processed = rewriteAmbientModuleNames(posix, processed, ambientNamesCand, AMBIENT_CAND_PREFIX);
        }
      }
      const stubEntry = sccStubs?.get(posix);
      if (stubEntry && (stubEntry.classOrIface.size > 0 || stubEntry.typeAlias.size > 0)) {
        processed = stubSccDeclarations(posix, processed, stubEntry.classOrIface, stubEntry.typeAlias);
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
    allowSyntheticDefaultImports: true,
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
    unresolvedExternals.add(extractPackageRoot(specifier));
    return { resolvedModule: undefined };
  };

  // Each compiler host owns immutable inputs. The diagnostic snippet changes
  // between batches and must always be parsed again.
  const sourceFiles = new Map<string, ts.SourceFile>();
  const host: ts.CompilerHost = {
    jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
    getSourceFile(fileName, languageVersion, _onError, fresh) {
      const cached = sourceFiles.get(fileName);
      if (!fresh && cached) return cached;
      const text = readVirtualText(fileName);
      if (text === undefined) return undefined;
      const source = ts.createSourceFile(fileName, text, languageVersion, true);
      if (fileName !== CHECK_FILE) sourceFiles.set(fileName, source);
      return source;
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
          if (isCand && !opts.exportsOnly && !hasAnyAmbient && resolved.resolvedModule) {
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

  const getUnresolvedExternalModules = (): string[] => [...unresolvedExternals].sort();

  const getStubbedNames = (): { classOrIface: Set<string>; typeAlias: Set<string> } => ({
    classOrIface: stubbedClassOrIfaceNames,
    typeAlias: stubbedTypeAliasNames,
  });

  const checker = currentProgram.getTypeChecker();
  const symEqualCache = new Map<ts.Symbol, Map<ts.Symbol, boolean>>();
  const symIds = new WeakMap<ts.Symbol, number>();
  let nextSymId = 1;
  const getSymId = (sym: ts.Symbol): number => {
    let id = symIds.get(sym);
    if (id === undefined) {
      id = nextSymId++;
      symIds.set(sym, id);
    }
    return id;
  };
  const importMapCache = new WeakMap<ts.SourceFile, Map<string, string>>();
  const originalEnumMetaCache = new Map<string, Map<string, EnumMetadata>>();
  const getOriginalEnumMeta = (virtualFile: string): Map<string, EnumMetadata> => {
    const posix = normalizePosix(virtualFile);
    const cached = originalEnumMetaCache.get(posix);
    if (cached) return cached;
    const raw = readOriginalText(posix);
    const meta = raw && raw.includes('enum ') ? extractEnumMetadata(posix, raw) : new Map<string, EnumMetadata>();
    originalEnumMetaCache.set(posix, meta);
    return meta;
  };
  const originalDeclTextCache = new Map<string, Map<string, string[]>>();
  const getOriginalDeclTexts = (virtualFile: string): Map<string, string[]> => {
    const posix = normalizePosix(virtualFile);
    const cached = originalDeclTextCache.get(posix);
    if (cached) return cached;
    const map = new Map<string, string[]>();
    const raw = readOriginalText(posix);
    if (raw) {
      const parsed = ts.createSourceFile(posix, raw, ts.ScriptTarget.ESNext, true);
      const addText = (name: string, node: ts.Node): void => {
        const text = stripAmbientPrefixes(canonicalizeNodeText(node, parsed));
        const list = map.get(name) ?? [];
        list.push(text);
        map.set(name, list);
      };
      const visit = (n: ts.Node): void => {
        if (ts.isClassDeclaration(n) && n.name) {
          addText(n.name.text, n);
        } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
          addText(n.name.text, n);
        } else if (ts.isModuleDeclaration(n) && ts.isIdentifier(n.name)) {
          addText(n.name.text, n);
        } else if (ts.isInterfaceDeclaration(n)) {
          addText(n.name.text, n);
        } else if (ts.isTypeAliasDeclaration(n)) {
          addText(n.name.text, n);
        }
        ts.forEachChild(n, visit);
      };
      visit(parsed);
      for (const list of map.values()) list.sort();
    }
    originalDeclTextCache.set(posix, map);
    return map;
  };
  let globalAugmentationsDiffer: boolean | undefined;
  const hasGlobalAugmentationDiff = (): boolean => {
    if (globalAugmentationsDiffer !== undefined) return globalAugmentationsDiffer;
    const baseGlobals: string[] = [];
    const candGlobals: string[] = [];
    for (const sf of currentProgram.getSourceFiles()) {
      const posix = normalizePosix(sf.fileName);
      if (!isDeclarationFile(posix)) continue;
      const isBase = posix.startsWith(`${BASELINE_ROOT}/`);
      const isCand = posix.startsWith(`${CANDIDATE_ROOT}/`);
      if (!isBase && !isCand) continue;
      const raw = readOriginalText(posix);
      if (!raw || !raw.includes('declare global')) continue;
      const parsed = ts.createSourceFile(posix, raw, ts.ScriptTarget.ESNext, true);
      for (const stmt of parsed.statements) {
        if (
          ts.isModuleDeclaration(stmt) &&
          (stmt.flags & ts.NodeFlags.GlobalAugmentation || stmt.name.text === 'global')
        ) {
          const text = stripAmbientPrefixes(canonicalizeNodeText(stmt, parsed));
          if (isBase) baseGlobals.push(text);
          else candGlobals.push(text);
        }
      }
    }
    baseGlobals.sort();
    candGlobals.sort();
    globalAugmentationsDiffer =
      baseGlobals.length !== candGlobals.length ||
      baseGlobals.some((t, i) => t !== candGlobals[i]);
    return globalAugmentationsDiffer;
  };

  const getCachedSymEq = (b: ts.Symbol, c: ts.Symbol): boolean | undefined =>
    symEqualCache.get(b)?.get(c);
  const setCachedSymEq = (b: ts.Symbol, c: ts.Symbol, val: boolean): void => {
    let inner = symEqualCache.get(b);
    if (!inner) {
      inner = new Map<ts.Symbol, boolean>();
      symEqualCache.set(b, inner);
    }
    inner.set(c, val);
  };

  const isSymbolTreeCanonicallyEqual = (baseSym: ts.Symbol, candSym: ts.Symbol): boolean => {
    if (hasGlobalAugmentationDiff()) return false;
    const visited = new Set<string>();
    const visitedPairs: Array<[ts.Symbol, ts.Symbol]> = [];
    const active = new Set<string>();
    const activeStack: Array<[ts.Symbol, ts.Symbol]> = [];
    let hitCap = false;

    const markFailureChain = (b: ts.Symbol, c: ts.Symbol): void => {
      setCachedSymEq(b, c, false);
      for (const [ab, ac] of activeStack) {
        setCachedSymEq(ab, ac, false);
      }
    };

    const dfs = (bRaw: ts.Symbol, cRaw: ts.Symbol): boolean => {
      const b = resolveAliasForEq(checker, bRaw);
      const c = resolveAliasForEq(checker, cRaw);
      if (b === c) return true;
      const cached = getCachedSymEq(b, c);
      if (cached !== undefined) return cached;

      const key = `${getSymId(b)}:${getSymId(c)}`;
      if (active.has(key) || visited.has(key)) return true;
      if (visited.size >= MAX_SYM_EQUAL_PAIRS) {
        hitCap = true;
        return false;
      }

      if (b.flags !== c.flags) {
        markFailureChain(b, c);
        return false;
      }

      const bDecls = b.declarations;
      const cDecls = c.declarations;
      if (!bDecls || !cDecls || bDecls.length === 0 || bDecls.length !== cDecls.length) {
        markFailureChain(b, c);
        return false;
      }

      // Fast path when all declarations live in a single identical relative file tree without ambient rewriting.
      if (!hasAnyAmbient && bDecls.length === 1 && cDecls.length === 1) {
        const bf = normalizePosix(bDecls[0]!.getSourceFile().fileName);
        const cf = normalizePosix(cDecls[0]!.getSourceFile().fileName);
        if (bf.startsWith(`${BASELINE_ROOT}/`) && cf.startsWith(`${CANDIDATE_ROOT}/`)) {
          const bRel = bf.slice(BASELINE_ROOT.length + 1);
          const cRel = cf.slice(CANDIDATE_ROOT.length + 1);
          if (bRel === cRel && hasIdenticalCanonicalTree(bf, cf)) {
            setCachedSymEq(b, c, true);
            return true;
          }
        }
      }

      const bCanonEntries: Array<{ decl: ts.Declaration; sf: ts.SourceFile; canon: string }> = [];
      const cCanonEntries: Array<{ decl: ts.Declaration; sf: ts.SourceFile; canon: string }> = [];
      for (let i = 0; i < bDecls.length; i++) {
        const bd = bDecls[i]!;
        const cd = cDecls[i]!;
        const bSf = bd.getSourceFile();
        const cSf = cd.getSourceFile();
        const bFile = normalizePosix(bSf.fileName);
        const cFile = normalizePosix(cSf.fileName);
        if (!bFile.startsWith(`${BASELINE_ROOT}/`) || !cFile.startsWith(`${CANDIDATE_ROOT}/`)) {
          markFailureChain(b, c);
          return false;
        }
        if (!isSafeCanonicalDeclKind(bd) || !isSafeCanonicalDeclKind(cd)) {
          markFailureChain(b, c);
          return false;
        }
        // Verify un-normalized source metadata when normalization rewrote enums,
        // private/protected/#private class members, namespaces, or unique symbols.
        const bWasNormalized = readVirtualText(bFile) !== readOriginalText(bFile);
        const cWasNormalized = readVirtualText(cFile) !== readOriginalText(cFile);
        const sameOriginalFile =
          bFile.slice(BASELINE_ROOT.length) === cFile.slice(CANDIDATE_ROOT.length) &&
          b.getName() === c.getName() &&
          hasIdenticalCanonicalFile(bFile, cFile);
        if ((bWasNormalized || cWasNormalized) && !sameOriginalFile) {
          const bEnum = getOriginalEnumMeta(bFile).get(b.getName());
          const cEnum = getOriginalEnumMeta(cFile).get(c.getName());
          if (bEnum || cEnum) {
            if (!bEnum || !cEnum || !areEnumMetadataEqual(bEnum, cEnum)) {
              markFailureChain(b, c);
              return false;
            }
          }
        }
        const bCanon = stripAmbientPrefixes(canonicalizeNodeText(bd, bSf));
        const cCanon = stripAmbientPrefixes(canonicalizeNodeText(cd, cSf));
        if (
          (bWasNormalized || cWasNormalized) &&
          !sameOriginalFile &&
          (ts.isClassDeclaration(bd) ||
            ts.isClassDeclaration(cd) ||
            ts.isModuleDeclaration(bd) ||
            ts.isModuleDeclaration(cd) ||
            bCanon.includes('__tb_unique_symbol__') ||
            cCanon.includes('__tb_unique_symbol__'))
        ) {
          const bOrig = getOriginalDeclTexts(bFile).get(b.getName());
          const cOrig = getOriginalDeclTexts(cFile).get(c.getName());
          if (!bOrig || !cOrig || bOrig.length !== cOrig.length || bOrig.some((t, idx) => t !== cOrig[idx])) {
            markFailureChain(b, c);
            return false;
          }
        }
        bCanonEntries.push({ decl: bd, sf: bSf, canon: bCanon });
        cCanonEntries.push({ decl: cd, sf: cSf, canon: cCanon });
      }

      bCanonEntries.sort((x, y) => x.decl.kind - y.decl.kind || (x.canon < y.canon ? -1 : x.canon > y.canon ? 1 : 0));
      cCanonEntries.sort((x, y) => x.decl.kind - y.decl.kind || (x.canon < y.canon ? -1 : x.canon > y.canon ? 1 : 0));
      for (let i = 0; i < bCanonEntries.length; i++) {
        if (
          bCanonEntries[i]!.decl.kind !== cCanonEntries[i]!.decl.kind ||
          bCanonEntries[i]!.canon !== cCanonEntries[i]!.canon
        ) {
          markFailureChain(b, c);
          return false;
        }
      }

      visited.add(key);
      visitedPairs.push([b, c]);
      active.add(key);
      activeStack.push([b, c]);

      let ok = true;
      for (let i = 0; i < bCanonEntries.length && ok; i++) {
        const bEntry = bCanonEntries[i]!;
        const cEntry = cCanonEntries[i]!;
        const bRefs = extractExternalRefs(bEntry.decl, bEntry.sf, checker, importMapCache);
        const cRefs = extractExternalRefs(cEntry.decl, cEntry.sf, checker, importMapCache);
        if (bRefs.untrackable || cRefs.untrackable || bRefs.refs.length !== cRefs.refs.length) {
          markFailureChain(b, c);
          ok = false;
          break;
        }
        for (let r = 0; r < bRefs.refs.length; r++) {
          const br = bRefs.refs[r]!;
          const cr = cRefs.refs[r]!;
          if (br.sym && cr.sym) {
            if (br.sym === cr.sym) continue;
            const brResolved = resolveAliasForEq(checker, br.sym);
            const crResolved = resolveAliasForEq(checker, cr.sym);
            if (brResolved === crResolved) continue;
            const brFile = (brResolved.valueDeclaration ?? brResolved.declarations?.[0])?.getSourceFile().fileName;
            const crFile = (crResolved.valueDeclaration ?? crResolved.declarations?.[0])?.getSourceFile().fileName;
            if (
              brFile &&
              crFile &&
              normalizePosix(brFile).startsWith(`${BASELINE_ROOT}/`) &&
              normalizePosix(crFile).startsWith(`${CANDIDATE_ROOT}/`)
            ) {
              if (!dfs(brResolved, crResolved)) {
                ok = false;
                break;
              }
              continue;
            }
            markFailureChain(b, c);
            ok = false;
            break;
          }
          if (!br.sym && !cr.sym) {
            if (br.unresolvedKey !== null && br.unresolvedKey === cr.unresolvedKey) {
              continue;
            }
            markFailureChain(b, c);
            ok = false;
            break;
          }
          markFailureChain(b, c);
          ok = false;
          break;
        }
      }

      activeStack.pop();
      active.delete(key);
      return ok;
    };

    const result = dfs(baseSym, candSym);
    if (result && !hitCap) {
      for (const [bp, cp] of visitedPairs) {
        setCachedSymEq(bp, cp, true);
      }
    }
    return result;
  };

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
    const baseEntries: Array<{ fileName: string; text: string }> = [];
    const candEntries: Array<{ fileName: string; text: string }> = [];
    const byRel = new Map<string, { base?: string; cand?: string }>();
    for (const sf of currentProgram.getSourceFiles()) {
      const posix = normalizePosix(sf.fileName);
      if (!isDeclarationFile(posix)) continue;
      if (posix.startsWith(`${BASELINE_ROOT}/`)) {
        const rel = posix.slice(BASELINE_ROOT.length + 1);
        const entry = byRel.get(rel) ?? {};
        entry.base = posix;
        byRel.set(rel, entry);
        const text = readVirtualText(posix);
        if (text !== undefined) baseEntries.push({ fileName: posix, text });
      } else if (posix.startsWith(`${CANDIDATE_ROOT}/`)) {
        const rel = posix.slice(CANDIDATE_ROOT.length + 1);
        const entry = byRel.get(rel) ?? {};
        entry.cand = posix;
        byRel.set(rel, entry);
        const text = readVirtualText(posix);
        if (text !== undefined) candEntries.push({ fileName: posix, text });
      }
    }

    const baseSccs = findProgramRecursiveGenericSccs(baseEntries);
    const candSccs = findProgramRecursiveGenericSccs(candEntries);
    const stubs = new Map<string, StubEntry>();

    const mergeIntoRel = (
      rel: string,
      ciSet: Set<string> | undefined,
      taSet: Set<string> | undefined,
      unionCi: Set<string>,
      unionTa: Set<string>,
    ): void => {
      if (ciSet) for (const n of ciSet) unionCi.add(n);
      if (taSet) for (const n of taSet) unionTa.add(n);
      void rel;
    };

    for (const [rel, entry] of byRel) {
      const unionCi = new Set<string>();
      const unionTa = new Set<string>();
      if (entry.base) {
        mergeIntoRel(rel, baseSccs.classOrIfaceByFile.get(entry.base), baseSccs.typeAliasByFile.get(entry.base), unionCi, unionTa);
      }
      if (entry.cand) {
        mergeIntoRel(rel, candSccs.classOrIfaceByFile.get(entry.cand), candSccs.typeAliasByFile.get(entry.cand), unionCi, unionTa);
      }
      if (unionCi.size > 0 || unionTa.size > 0) {
        const val: StubEntry = { classOrIface: unionCi, typeAlias: unionTa };
        if (entry.base) stubs.set(entry.base, val);
        if (entry.cand) stubs.set(entry.cand, val);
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

  const resolutionWarnings = new Set<string>();
  const diagnoseAssignability = (snippet: string): string[] => {
    virtualFileMap.set(CHECK_FILE, snippet);
    try {
      const checkProgram = ts.createProgram([...rootNames, CHECK_FILE], compilerOptions, host, currentProgram);
      const sf = checkProgram.getSourceFile(CHECK_FILE);
      if (!sf) return [];
      const diags = checkProgram.getSemanticDiagnostics(sf);
      const errors: string[] = [];
      for (const d of diags) {
        const message = sanitizeDiagnostic(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        // A missing dependency in a generated snippet is a coverage gap.
        // Preserve independent assignment errors from the same check.
        if ([2306, 2307, 2792, 7016].includes(d.code)) {
          resolutionWarnings.add(`Incomplete recursive type check. ${message}`);
        } else {
          errors.push(message);
        }
      }
      return errors;
    } catch (err) {
      if (err instanceof RangeError) return [];
      throw err;
    } finally {
      virtualFileMap.delete(CHECK_FILE);
    }
  };

  /**
   * Executes assignability & generic body checks in bounded chunks of virtual
   * source files (one incremental `ts.Program` per chunk) so temporary
   * `TypeChecker` state can be GC'd between chunks on huge libraries.
   */
  const runBatchChunk = (queries: DiagnosticQuery[]): DiagnoseBatchResult => {
    const diagnostics = new Map<string, string[]>();
    const skippedIds = new Set<string>();
    const depthLimitedIds = new Set<string>();
    if (queries.length === 0) return { diagnostics, skippedIds, depthLimitedIds };

    // Collect unique virtual file imports and assign stable aliases.
    const fileAlias = new Map<string, string>();
    const defaultAlias = new Map<string, string>();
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
    const getDefaultAlias = (virtualFile: string, ambientModuleSpec?: string): string => {
      const key = ambientModuleSpec ? `ambient:${ambientModuleSpec}` : virtualFile;
      const existing = defaultAlias.get(key);
      if (existing) return existing;
      const alias = `__TB_Def_${defaultAlias.size}`;
      defaultAlias.set(key, alias);
      const spec =
        ambientModuleSpec ??
        virtualFile.replace(/\.d\.mts$/, '.mjs').replace(/\.d\.cts$/, '.cjs').replace(/\.d\.ts$/, '');
      importLines.push(`import type ${alias}_DT from ${JSON.stringify(spec)};`);
      importLines.push(`import ${alias}_D from ${JSON.stringify(spec)};`);
      return alias;
    };

    const bodyLines: string[] = [];
    // Track exact 0-based line index inside bodyLines.
    const bodyLineToQueryId = new Map<number, string>();

    for (let i = 0; i < queries.length; i++) {
      const q = queries[i]!;
      const isExportEquals = q.exportName === 'export=';
      if (!isExportEquals && !q.exportName.split('.').every(part => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(part))) continue;
      const bAlias = isExportEquals
        ? getDefaultAlias(q.baseFile, q.baseAmbientSpec)
        : getFileAlias(q.baseFile, q.baseAmbientSpec);
      const cAlias = isExportEquals
        ? getDefaultAlias(q.candFile, q.candAmbientSpec)
        : getFileAlias(q.candFile, q.candAmbientSpec);
      const prop = isExportEquals ? '' : `.${q.exportName}`;
      bodyLineToQueryId.set(bodyLines.length, q.id);
      diagnostics.set(q.id, []);

      if (q.kind === 'value') {
        const bRef = isExportEquals ? `${bAlias}_D` : `${bAlias}_V${prop}`;
        const cRef = isExportEquals ? `${cAlias}_D` : `${cAlias}_V${prop}`;
        bodyLines.push(
          q.direction === 'candToBase'
            ? `declare const __tb_c_${i}: typeof ${cRef}; const __tb_r_${i}: typeof ${bRef} = __tb_c_${i};`
            : `declare const __tb_b_${i}: typeof ${bRef}; const __tb_r_${i}: typeof ${cRef} = __tb_b_${i};`,
        );
      } else if (q.kind === 'type') {
        const bRef = isExportEquals ? `${bAlias}_DT` : `${bAlias}_T${prop}`;
        const cRef = isExportEquals ? `${cAlias}_DT` : `${cAlias}_T${prop}`;
        bodyLines.push(
          q.direction === 'candToBase'
            ? `const __tb_r_${i}: ${bRef} = null as unknown as ${cRef};`
            : `const __tb_r_${i}: ${cRef} = null as unknown as ${bRef};`,
        );
      } else {
        const bRef = isExportEquals ? `${bAlias}_DT` : `${bAlias}_T${prop}`;
        const cRef = isExportEquals ? `${cAlias}_DT` : `${cAlias}_T${prop}`;
        const baseTypeAlias = isExportEquals ? `${bAlias}_DT` : `${bAlias}_T`;
        const header = (q.paramsHeader ?? [])
          .map((p) => p.replaceAll(BASE_ALIAS_PLACEHOLDER, baseTypeAlias))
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
        if (d.code === 2321 || d.code === 2589) {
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
      const left = runBatchChunk(queries.slice(0, mid));
      const right = runBatchChunk(queries.slice(mid));
      for (const part of [left, right]) {
        for (const [k, v] of part.diagnostics) diagnostics.set(k, v);
        for (const id of part.skippedIds) skippedIds.add(id);
        for (const id of part.depthLimitedIds) depthLimitedIds.add(id);
      }
    }

    return { diagnostics, skippedIds, depthLimitedIds };
  };

  const diagnoseBatch = (queries: DiagnosticQuery[]): DiagnoseBatchResult => {
    const groups = new Map<string, string[]>();
    const uniqueQueries: DiagnosticQuery[] = [];
    for (const q of queries) {
      const key = [
        q.baseFile,
        q.candFile,
        q.baseAmbientSpec ?? '',
        q.candAmbientSpec ?? '',
        q.exportName,
        q.kind,
        q.direction,
        (q.paramsHeader ?? []).join('\0'),
        (q.argNames ?? []).join('\0'),
      ].join('\u0001');
      let ids = groups.get(key);
      if (!ids) {
        ids = [];
        groups.set(key, ids);
        uniqueQueries.push(q);
      }
      ids.push(q.id);
    }

    const chunks: DiagnosticQuery[][] = [];
    let currentChunk: DiagnosticQuery[] = [];
    let currentWeight = 0;
    for (const q of uniqueQueries) {
      const w = q.kind === 'generic' ? 4 : 1;
      if (currentChunk.length > 0 && currentWeight + w > MAX_BATCH_CHUNK_WEIGHT) {
        chunks.push(currentChunk);
        currentChunk = [];
        currentWeight = 0;
      }
      currentChunk.push(q);
      currentWeight += w;
    }
    if (currentChunk.length > 0) chunks.push(currentChunk);

    const uniqueDiagnostics = new Map<string, string[]>();
    const uniqueSkippedIds = new Set<string>();
    const uniqueDepthLimitedIds = new Set<string>();
    for (const chunk of chunks) {
      const part = runBatchChunk(chunk);
      for (const [k, v] of part.diagnostics) uniqueDiagnostics.set(k, v);
      for (const id of part.skippedIds) uniqueSkippedIds.add(id);
      for (const id of part.depthLimitedIds) uniqueDepthLimitedIds.add(id);
    }

    const diagnostics = new Map<string, string[]>();
    const skippedIds = new Set<string>();
    const depthLimitedIds = new Set<string>();
    for (const rep of uniqueQueries) {
      const ids = groups.get(
        [
          rep.baseFile,
          rep.candFile,
          rep.baseAmbientSpec ?? '',
          rep.candAmbientSpec ?? '',
          rep.exportName,
          rep.kind,
          rep.direction,
          (rep.paramsHeader ?? []).join('\0'),
          (rep.argNames ?? []).join('\0'),
        ].join('\u0001'),
      )!;
      const repDiags = uniqueDiagnostics.get(rep.id);
      const repSkipped = uniqueSkippedIds.has(rep.id);
      const repDepthLimited = uniqueDepthLimitedIds.has(rep.id);
      for (const id of ids) {
        if (repDiags !== undefined) diagnostics.set(id, [...repDiags]);
        if (repSkipped) skippedIds.add(id);
        if (repDepthLimited) depthLimitedIds.add(id);
      }
    }
    return { diagnostics, skippedIds, depthLimitedIds };
  };

  return {
    program: currentProgram,
    checker,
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
    getUnresolvedExternalModules,
    isDeclarationCanonicallyEqual,
    isSymbolTreeCanonicallyEqual,
    getSccClassNames,
    getStubbedNames,
    getStubbedProgram,
    resolutionWarnings,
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

function extractPackageRoot(spec: string): string {
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    return parts.slice(0, 2).join('/');
  }
  return spec.split('/')[0] ?? spec;
}

function areEnumMetadataEqual(a: EnumMetadata, b: EnumMetadata): boolean {
  if (a.isConst !== b.isConst || a.members.size !== b.members.size) return false;
  for (const [k, v] of a.members) {
    if (!b.members.has(k) || b.members.get(k) !== v) return false;
  }
  return true;
}

function stripAmbientPrefixes(text: string): string {
  return text.replaceAll(AMBIENT_BASE_PREFIX, '').replaceAll(AMBIENT_CAND_PREFIX, '');
}

function isSafeCanonicalDeclKind(decl: ts.Declaration): boolean {
  return (
    ts.isFunctionDeclaration(decl) ||
    ts.isClassDeclaration(decl) ||
    ts.isInterfaceDeclaration(decl) ||
    ts.isTypeAliasDeclaration(decl) ||
    ts.isEnumDeclaration(decl) ||
    ts.isVariableDeclaration(decl) ||
    ts.isModuleDeclaration(decl) ||
    ts.isPropertySignature(decl) ||
    ts.isPropertyDeclaration(decl) ||
    ts.isMethodSignature(decl) ||
    ts.isMethodDeclaration(decl) ||
    ts.isGetAccessorDeclaration(decl) ||
    ts.isSetAccessorDeclaration(decl) ||
    ts.isEnumMember(decl)
  );
}

function resolveAliasForEq(checker: ts.TypeChecker, sym: ts.Symbol): ts.Symbol {
  if (sym.flags & ts.SymbolFlags.Alias) {
    const aliased = checker.getAliasedSymbol(sym);
    if (aliased && aliased.getName() !== 'unknown') return aliased;
  }
  return sym;
}

function getFileImportKeyMap(
  sf: ts.SourceFile,
  cache: WeakMap<ts.SourceFile, Map<string, string>>,
): Map<string, string> {
  const cached = cache.get(sf);
  if (cached) return cached;
  const map = new Map<string, string>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier) && stmt.importClause) {
      const modSpec = stmt.moduleSpecifier.text;
      // Never assume unresolved relative/absolute imports are identical.
      if (modSpec.startsWith('.') || modSpec.startsWith('/')) continue;
      if (stmt.importClause.name) {
        map.set(stmt.importClause.name.text, `${modSpec}\0default`);
      }
      const bindings = stmt.importClause.namedBindings;
      if (bindings) {
        if (ts.isNamespaceImport(bindings)) {
          map.set(bindings.name.text, `${modSpec}\0*`);
        } else if (ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const origName = el.propertyName?.text ?? el.name.text;
            map.set(el.name.text, `${modSpec}\0${origName}`);
          }
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(stmt) &&
      ts.isExternalModuleReference(stmt.moduleReference) &&
      ts.isStringLiteral(stmt.moduleReference.expression)
    ) {
      const modSpec = stmt.moduleReference.expression.text;
      if (modSpec.startsWith('.') || modSpec.startsWith('/')) continue;
      map.set(stmt.name.text, `${modSpec}\0=`);
    }
  }
  cache.set(sf, map);
  return map;
}

interface ExtractedRef {
  sym?: ts.Symbol;
  unresolvedKey: string | null;
}

function isUnresolvedAliasSymbol(checker: ts.TypeChecker, sym: ts.Symbol): boolean {
  if (!(sym.flags & ts.SymbolFlags.Alias)) return false;
  const aliased = checker.getAliasedSymbol(sym);
  if (!aliased || aliased.getName() === 'unknown') return true;
  return false;
}

function isLexicallyInside(sym: ts.Symbol, decl: ts.Declaration, sf: ts.SourceFile): boolean {
  const decls = sym.declarations;
  if (!decls || decls.length === 0) return false;
  return decls.every((d) => d.getSourceFile() === sf && d.pos >= decl.pos && d.end <= decl.end);
}

function extractExternalRefs(
  decl: ts.Declaration,
  sf: ts.SourceFile,
  checker: ts.TypeChecker,
  importMapCache: WeakMap<ts.SourceFile, Map<string, string>>,
): { refs: ExtractedRef[]; untrackable: boolean } {
  const refs: ExtractedRef[] = [];
  let untrackable = false;

  const resolveEntityRef = (node: ts.EntityName | ts.Expression): void => {
    const sym = checker.getSymbolAtLocation(node);
    if (sym && !isUnresolvedAliasSymbol(checker, sym)) {
      if ((sym.flags & ts.SymbolFlags.TypeParameter) !== 0 || isLexicallyInside(sym, decl, sf)) return;
      refs.push({ sym, unresolvedKey: null });
      return;
    }
    const importMap = getFileImportKeyMap(sf, importMapCache);
    if (ts.isIdentifier(node)) {
      const key = importMap.get(node.text) ?? null;
      refs.push({ unresolvedKey: key });
      return;
    }
    if (ts.isQualifiedName(node)) {
      const left = getLeftmostEntityName(node);
      const rootKey = importMap.get(left.text);
      if (rootKey) {
        const suffix = node.getText(sf).slice(left.getText(sf).length);
        refs.push({ unresolvedKey: `${rootKey}\0${suffix}` });
      } else {
        refs.push({ unresolvedKey: null });
      }
      return;
    }
    if (ts.isPropertyAccessExpression(node)) {
      let root: ts.Expression = node;
      while (ts.isPropertyAccessExpression(root)) root = root.expression;
      if (ts.isIdentifier(root) && importMap.has(root.text)) {
        const rootKey = importMap.get(root.text)!;
        const suffix = node.getText(sf).slice(root.getText(sf).length);
        refs.push({ unresolvedKey: `${rootKey}\0${suffix}` });
      } else {
        refs.push({ unresolvedKey: null });
      }
      return;
    }
    untrackable = true;
  };

  const visit = (n: ts.Node): void => {
    if (untrackable) return;
    if (ts.isImportEqualsDeclaration(n)) {
      if (ts.isEntityName(n.moduleReference)) {
        resolveEntityRef(n.moduleReference);
      } else {
        untrackable = true;
      }
      return;
    }
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
      untrackable = true;
      return;
    }
    if (ts.isImportTypeNode(n)) {
      if (ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal)) {
        const modSpec = n.argument.literal.text;
        const sym = n.qualifier ? checker.getSymbolAtLocation(n.qualifier) : checker.getSymbolAtLocation(n);
        if (sym && !isUnresolvedAliasSymbol(checker, sym)) {
          if (!isLexicallyInside(sym, decl, sf)) {
            refs.push({ sym, unresolvedKey: null });
          }
        } else if (!modSpec.startsWith('.') && !modSpec.startsWith('/')) {
          const qual = n.qualifier ? n.qualifier.getText(sf) : '*';
          refs.push({ unresolvedKey: `${modSpec}\0import:${qual}` });
        } else {
          untrackable = true;
          return;
        }
      } else {
        untrackable = true;
        return;
      }
      if (n.typeArguments) for (const a of n.typeArguments) visit(a);
      return;
    }
    if (ts.isTypeReferenceNode(n)) {
      resolveEntityRef(n.typeName);
      if (n.typeArguments) for (const a of n.typeArguments) visit(a);
      return;
    }
    if (ts.isExpressionWithTypeArguments(n)) {
      resolveEntityRef(n.expression);
      if (n.typeArguments) for (const a of n.typeArguments) visit(a);
      return;
    }
    if (ts.isTypeQueryNode(n)) {
      resolveEntityRef(n.exprName);
      if (n.typeArguments) for (const a of n.typeArguments) visit(a);
      return;
    }
    if (ts.isComputedPropertyName(n)) {
      if (ts.isIdentifier(n.expression) || ts.isPropertyAccessExpression(n.expression)) {
        resolveEntityRef(n.expression);
      } else {
        ts.forEachChild(n, visit);
      }
      return;
    }
    ts.forEachChild(n, visit);
  };

  visit(decl);
  return { refs, untrackable };
}

function getLeftmostEntityName(name: ts.QualifiedName): ts.Identifier {
  let cur: ts.EntityName = name;
  while (ts.isQualifiedName(cur)) cur = cur.left;
  return cur;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}
