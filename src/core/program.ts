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
  isDeclarationCanonicallyEqual(baseSym: ts.Symbol, candSym: ts.Symbol): boolean;
  getSccClassNames(virtualFile: string): Set<string>;
  getStubbedProgram(): DualProgram | null;
  diagnoseAssignability(snippet: string): string[];
  diagnoseBatch(queries: DiagnosticQuery[]): Map<string, string[]>;
}

export interface DiagnosticQuery {
  id: string;
  baseFile: string;
  candFile: string;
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

        // Relative imports stay strictly inside the containing virtual root.
        if ((spec.startsWith('./') || spec.startsWith('../')) && containingVirtualRoot && containingSideHost) {
          const direct = ts.resolveModuleName(spec, posixContaining, compilerOptions, containingSideHost);
          if (direct.resolvedModule) return direct;
          // Fallback: resolve explicit extensionless/ESM paths with `.d.ts`/`.d.mts`/`.d.cts`
          return resolveRelativeDtsFallback(spec, posixContaining, fileExists);
        }

        // Self-package imports stay inside the same virtual root.
        if (
          containingVirtualRoot &&
          containingSideHost &&
          (spec === opts.pkgName || spec.startsWith(`${opts.pkgName}/`))
        ) {
          const subpath = spec === opts.pkgName ? './index' : `.${spec.slice(opts.pkgName.length)}`;
          const direct = ts.resolveModuleName(subpath, `${containingVirtualRoot}/package.json`, compilerOptions, containingSideHost);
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
    const visited = new Set<string>();
    const queue: Array<[string, string]> = [[normalizePosix(baseVirtualFile), normalizePosix(candVirtualFile)]];

    while (queue.length > 0) {
      const [bf, cf] = queue.shift()!;
      const pairKey = `${bf}\0${cf}`;
      if (visited.has(pairKey)) continue;
      visited.add(pairKey);

      if (!hasIdenticalCanonicalFile(bf, cf)) return false;

      const bSf = currentProgram.getSourceFile(bf);
      const cSf = currentProgram.getSourceFile(cf);
      if (!bSf || !cSf) return false;

      const bDeps = collectLocalRelativeDeps(bf, bSf, fileExists);
      const cDeps = collectLocalRelativeDeps(cf, cSf, fileExists);
      if (bDeps.length !== cDeps.length) return false;
      for (let i = 0; i < bDeps.length; i++) {
        const bDep = bDeps[i]!;
        const cDep = cDeps[i]!;
        const bRel = path.posix.relative(path.posix.dirname(bf), bDep);
        const cRel = path.posix.relative(path.posix.dirname(cf), cDep);
        if (bRel !== cRel) return false;
        queue.push([bDep, cDep]);
      }
    }
    return true;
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
    } finally {
      virtualFileMap.delete(CHECK_FILE);
    }
  };

  /**
   * Executes all assignability & generic body checks inside ONE single virtual
   * source file and ONE incremental `ts.Program`, avoiding repeated program
   * construction and OOM on large generic-heavy libraries like Zod.
   */
  const diagnoseBatch = (queries: DiagnosticQuery[]): Map<string, string[]> => {
    const result = new Map<string, string[]>();
    if (queries.length === 0) return result;

    // Collect unique virtual file imports and assign stable aliases.
    const fileAlias = new Map<string, string>();
    const importLines: string[] = [];
    const getFileAlias = (virtualFile: string): string => {
      const existing = fileAlias.get(virtualFile);
      if (existing) return existing;
      const alias = `__TB_Mod_${fileAlias.size}`;
      fileAlias.set(virtualFile, alias);
      const spec = virtualFile.replace(/\.d\.mts$/, '.mjs').replace(/\.d\.cts$/, '.cjs').replace(/\.d\.ts$/, '');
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
      const bAlias = getFileAlias(q.baseFile);
      const cAlias = getFileAlias(q.candFile);
      const prop = `.${q.exportName}`;
      bodyLineToQueryId.set(bodyLines.length, q.id);
      result.set(q.id, []);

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
        const header = (q.paramsHeader ?? []).join(', ');
        const args = (q.argNames ?? []).join(', ');
        bodyLines.push(
          q.direction === 'candToBase'
            ? `type __tb_g_${i}<${header}> = __TB_Assert<${cRef}<${args}>, ${bRef}<${args}>>;`
            : `type __tb_g_${i}<${header}> = __TB_Assert<${bRef}<${args}>, ${cRef}<${args}>>;`,
        );
      }
    }

    if (bodyLines.length === 0) return result;
    const headerLines = [...importLines, 'type __TB_Assert<T extends U, U> = true;'];
    const headerLineCount = headerLines.length;
    const snippet = [...headerLines, ...bodyLines].join('\n');
    virtualFileMap.set(CHECK_FILE, snippet);
    try {
      const checkProgram = ts.createProgram([...rootNames, CHECK_FILE], compilerOptions, host, currentProgram);
      const sf = checkProgram.getSourceFile(CHECK_FILE);
      if (!sf) return result;
      const diags = checkProgram.getSemanticDiagnostics(sf);
      for (const d of diags) {
        if (d.start === undefined) continue;
        const { line } = sf.getLineAndCharacterOfPosition(d.start);
        const qid = bodyLineToQueryId.get(line - headerLineCount);
        if (!qid) continue;
        const bucket = result.get(qid);
        if (bucket) {
          bucket.push(sanitizeDiagnostic(ts.flattenDiagnosticMessageText(d.messageText, '\n')));
        }
      }
      return result;
    } finally {
      virtualFileMap.delete(CHECK_FILE);
    }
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
    isDeclarationCanonicallyEqual,
    getSccClassNames,
    getStubbedProgram,
    diagnoseAssignability,
    diagnoseBatch,
  };
}

function collectLocalRelativeDeps(
  virtualFile: string,
  sf: ts.SourceFile,
  fileExists: (f: string) => boolean,
): string[] {
  const specs: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const s = node.moduleSpecifier.text;
      if (s.startsWith('./') || s.startsWith('../')) specs.push(s);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const resolved = new Set<string>();
  for (const spec of specs) {
    const r = resolveRelativeDtsFallback(spec, virtualFile, fileExists).resolvedModule;
    if (r) resolved.add(r.resolvedFileName);
  }
  return [...resolved].sort();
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

function sanitizeDiagnostic(message: string): string {
  return message
    .replaceAll(`${BASELINE_ROOT}/`, 'baseline/')
    .replaceAll(`${CANDIDATE_ROOT}/`, 'candidate/')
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
