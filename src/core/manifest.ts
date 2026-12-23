import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { compareMin, isRangeTightened, parseMinVersion } from './semver.js';
import type {
  ApiChange,
  DeclarationSurface,
  EntrypointSpec,
  MissingDeclaration,
  PackageManifest,
  PackageSnapshot,
} from './types.js';

const CONDITION_KEYS = new Set([
  'types',
  'import',
  'require',
  'default',
  'node',
  'browser',
  'bun',
  'deno',
  'edge',
  'edge-light',
  'workerd',
  'worker',
  'react-server',
  'react-native',
  'module',
  'module-sync',
  'development',
  'production',
  'style',
]);

const TRACKED_EXPORT_CONDITIONS = new Set(['import', 'require', 'types', 'default']);

export function readPackageManifest(root: string): PackageManifest {
  const pkgPath = path.join(root, 'package.json');
  if (!existsSync(pkgPath)) {
    throw new Error(`No package.json found at ${pkgPath}`);
  }
  const raw = readFileSync(pkgPath, 'utf8');
  return JSON.parse(raw) as PackageManifest;
}

export function buildPackageSnapshot(root: string): PackageSnapshot {
  const manifest = readPackageManifest(root);
  const name = typeof manifest.name === 'string' ? manifest.name : path.basename(root);
  const version = typeof manifest.version === 'string' ? manifest.version : '0.0.0';
  const { entrypoints, surface } = resolveDeclarationSurface(root, manifest);
  return { root, name, version, manifest, entrypoints, declaration: surface };
}

interface SubpathMapInfo {
  subpaths: Map<string, SubpathEntry>;
  wildcardPatterns: Set<string>;
}

interface SubpathEntry {
  subpath: string;
  versionedTypes?: boolean;
  versionedTypePaths: string[];
  conditions: Set<string>;
  explicitTypes: Array<{ path: string; condition: string }>;
  jsTargets: string[];
}

export function parseExportsMap(manifest: PackageManifest): SubpathMapInfo {
  const subpaths = new Map<string, SubpathEntry>();
  const wildcardPatterns = new Set<string>();
  const exportsField = manifest.exports;

  if (exportsField === undefined || exportsField === null) {
    return { subpaths, wildcardPatterns };
  }

  if (typeof exportsField === 'string') {
    const entry = getOrCreateSubpath(subpaths, '.');
    entry.conditions.add('default');
    entry.jsTargets.push(exportsField);
    return { subpaths, wildcardPatterns };
  }

  if (Array.isArray(exportsField)) {
    const entry = getOrCreateSubpath(subpaths, '.');
    for (const item of exportsField) {
      if (typeof item === 'string') {
        entry.conditions.add('default');
        entry.jsTargets.push(item);
      } else if (isRecord(item)) {
        collectConditionTree(item, entry, []);
      }
    }
    return { subpaths, wildcardPatterns };
  }

  if (isRecord(exportsField)) {
    const keys = Object.keys(exportsField);
    const hasSubpathKeys = keys.some((k) => k === '.' || k.startsWith('./'));
    if (!hasSubpathKeys) {
      const entry = getOrCreateSubpath(subpaths, '.');
      collectConditionTree(exportsField, entry, []);
      return { subpaths, wildcardPatterns };
    }
    for (const [key, value] of Object.entries(exportsField)) {
      if (value === null || value === undefined) continue;
      if (key.includes('*')) {
        wildcardPatterns.add(key);
        continue;
      }
      if (!key.startsWith('.')) continue;
      const entry = getOrCreateSubpath(subpaths, key);
      if (typeof value === 'string') {
        entry.conditions.add('default');
        entry.jsTargets.push(value);
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === 'string') {
            entry.conditions.add('default');
            entry.jsTargets.push(item);
          } else if (isRecord(item)) {
            collectConditionTree(item, entry, []);
          }
        }
      } else if (isRecord(value)) {
        collectConditionTree(value, entry, []);
      }
    }
  }

  return { subpaths, wildcardPatterns };
}

/**
 * The built JavaScript entrypoint of each exports subpath. Used to read the
 * runtime values a package exports, which a declaration file alone cannot
 * reveal for a widened constant.
 */
export function resolveJsEntrypoints(manifest: PackageManifest): Map<string, string> {
  const { subpaths } = parseExportsMap(manifest);
  const out = new Map<string, string>();
  for (const entry of subpaths.values()) {
    if (entry.subpath === './package.json') continue;
    const target = entry.jsTargets.find(t => !/\.(json|css|scss|less|svg|png|wasm)$/i.test(t));
    if (target) out.set(entry.subpath, toPosixRel(target));
  }
  if (!out.has('.')) {
    const fallback =
      typeof manifest.module === 'string'
        ? manifest.module
        : typeof manifest.main === 'string'
          ? manifest.main
          : undefined;
    if (fallback) out.set('.', toPosixRel(fallback));
  }
  return out;
}

function getOrCreateSubpath(map: Map<string, SubpathEntry>, subpath: string): SubpathEntry {
  let entry = map.get(subpath);
  if (!entry) {
    entry = { subpath, conditions: new Set(), explicitTypes: [], versionedTypePaths: [], jsTargets: [] };
    map.set(subpath, entry);
  }
  return entry;
}

function collectConditionTree(
  obj: Record<string, unknown>,
  entry: SubpathEntry,
  activeConditions: string[],
): void {
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    if (key.startsWith('types@')) {
      entry.versionedTypes = true;
      entry.versionedTypePaths.push(String(value));
      entry.conditions.add('types');
      continue;
    }
    const nextConditions = [...activeConditions, key];
    if (TRACKED_EXPORT_CONDITIONS.has(key)) {
      entry.conditions.add(key);
    }
    if (typeof value === 'string') {
      if (key === 'types' || isDeclarationPath(value)) {
        entry.conditions.add('types');
        entry.explicitTypes.push({ path: value, condition: key });
      } else {
        entry.jsTargets.push(value);
      }
      if (activeConditions.length === 0 && !CONDITION_KEYS.has(key)) {
        entry.conditions.add(key);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          if (key === 'types' || isDeclarationPath(item)) {
            entry.conditions.add('types');
            entry.explicitTypes.push({ path: item, condition: key });
          } else {
            entry.jsTargets.push(item);
          }
        } else if (isRecord(item)) {
          collectConditionTree(item, entry, nextConditions);
        }
      }
    } else if (isRecord(value)) {
      collectConditionTree(value, entry, nextConditions);
    }
  }
}

// Let the installed compiler interpret types@ ranges and condition order. Mount
// only this package so an unresolved import cannot fall through to a local install.
function resolveVersionedTypes(root: string, manifest: PackageManifest, subpath: string): string | undefined {
  const prefix = '/node_modules/pkg/';
  const host: ts.ModuleResolutionHost = {
    fileExists(file) {
      return file === prefix + 'package.json' ||
        (file.startsWith(prefix) && Boolean(resolveExistingFile(root, file.slice(prefix.length))));
    },
    readFile: file => file === prefix + 'package.json' ? JSON.stringify(manifest) : undefined,
  };
  for (const mode of [ts.ModuleKind.ESNext, ts.ModuleKind.CommonJS] as const) {
    const { resolvedModule } = ts.resolveModuleName(
      'pkg' + subpath.slice(1), '/consumer.ts', { moduleResolution: ts.ModuleResolutionKind.NodeNext },
      host, undefined, undefined, mode,
    );
    const file = resolvedModule?.resolvedFileName;
    if (file?.startsWith(prefix) && isDeclarationPath(file)) return file.slice(prefix.length);
  }
  return undefined;
}

export interface DeclarationResolution {
  entrypoints: EntrypointSpec[];
  surface: DeclarationSurface;
}

/**
 * Resolve a package's declaration entrypoints and, crucially, report *why* a
 * package exposes none. A package whose declared declaration files are absent
 * from disk is not the same as a package that genuinely has no public API:
 * the first cannot be inspected, the second has nothing to compare.
 */
export function resolveDeclarationSurface(root: string, manifest: PackageManifest): DeclarationResolution {
  const { subpaths } = parseExportsMap(manifest);
  const results: EntrypointSpec[] = [];
  const seen = new Set<string>();
  const unresolved: string[] = [];

  const pushUnique = (subpath: string, conditions: string[], relPath: string): void => {
    const normalized = toPosixRel(relPath);
    const key = `${subpath}\0${normalized}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ subpath, conditions: [...new Set(conditions)].sort(), typesPath: normalized });
  };

  for (const entry of subpaths.values()) {
    // Skip non-code entries like ./package.json or CSS files
    if (entry.subpath === './package.json') continue;
    if (entry.versionedTypes) {
      const selected = resolveVersionedTypes(root, manifest, entry.subpath);
      if (selected) {
        pushUnique(entry.subpath, [...entry.conditions], selected);
      } else {
        // The installed compiler could not select a declaration for this
        // subpath. An absent file is reported separately by
        // collectMissingDeclarations.
        unresolved.push(entry.subpath);
      }
      continue;
    }
    let foundAny = false;
    for (const explicit of entry.explicitTypes) {
      const resolved = resolveExistingFile(root, explicit.path);
      if (resolved) {
        pushUnique(entry.subpath, [...entry.conditions], resolved);
        foundAny = true;
      }
    }
    if (!foundAny) {
      for (const target of entry.jsTargets) {
        if (/\.(json|css|scss|less|svg|png|wasm)$/i.test(target)) continue;
        const sibling = findSiblingDeclaration(root, target);
        if (sibling) {
          pushUnique(entry.subpath, [...entry.conditions], sibling);
          foundAny = true;
        }
      }
    }
    if (!foundAny && entry.subpath === '.') {
      const topTypes = resolveTopLevelTypes(root, manifest);
      if (topTypes) {
        pushUnique('.', [...entry.conditions], topTypes);
      }
    }
  }

  if (results.length === 0 && ![...subpaths.values()].some(entry => entry.versionedTypes)) {
    const topTypes = resolveTopLevelTypes(root, manifest);
    if (topTypes) {
      results.push({ subpath: '.', conditions: ['default'], typesPath: toPosixRel(topTypes) });
    }
  }

  results.sort((a, b) => a.subpath.localeCompare(b.subpath) || a.typesPath.localeCompare(b.typesPath));

  const missing = collectMissingDeclarations(root, manifest, subpaths);
  const referenced = new Set<string>([
    ...results.map(e => e.typesPath),
    ...missing.map(m => m.path),
  ]);
  const unlinked = results.length === 0 ? collectUnlinkedDeclarations(root, referenced) : [];

  const status: DeclarationSurface['status'] =
    results.length > 0
      ? 'resolved'
      : missing.length > 0 || unresolved.length > 0 || unlinked.length > 0
        ? 'missing'
        : 'empty';

  return { entrypoints: results, surface: { status, missing, unlinked, unresolved } };
}

export function extractEntrypoints(root: string, manifest: PackageManifest): EntrypointSpec[] {
  return resolveDeclarationSurface(root, manifest).entrypoints;
}

/**
 * Collect every declaration path the manifest points at, whether or not it
 * exists on disk. The absent ones are the build output typebreak expected but
 * could not read.
 */
function collectMissingDeclarations(
  root: string,
  manifest: PackageManifest,
  subpaths: Map<string, SubpathEntry>,
): MissingDeclaration[] {
  const declaredIn = new Map<string, string[]>();
  const order: string[] = [];

  const record = (rel: string, label: string): void => {
    const clean = toPosixRel(rel);
    const labels = declaredIn.get(clean);
    if (!labels) {
      declaredIn.set(clean, [label]);
      order.push(clean);
      return;
    }
    if (!labels.includes(label)) labels.push(label);
  };

  if (typeof manifest.types === 'string') record(manifest.types, 'package.json "types"');
  if (typeof manifest.typings === 'string') record(manifest.typings, 'package.json "typings"');

  for (const entry of subpaths.values()) {
    if (entry.subpath === './package.json') continue;
    for (const explicit of entry.explicitTypes) {
      const label =
        explicit.condition === 'types'
          ? `exports["${entry.subpath}"].types`
          : `exports["${entry.subpath}"].${explicit.condition}`;
      record(explicit.path, label);
    }
    for (const versioned of entry.versionedTypePaths) {
      record(versioned, `exports["${entry.subpath}"].types@<range>`);
    }
  }

  const out: MissingDeclaration[] = [];
  for (const rel of order) {
    if (resolveExistingFile(root, rel)) continue;
    out.push({ path: rel, declaredIn: declaredIn.get(rel)!.join(', ') });
  }
  return out;
}

const MAX_SCAN_ENTRIES = 4000;
const MAX_UNLINKED_REPORTED = 20;

/**
 * Declaration files the package ships that no manifest field points at. Their
 * presence means the package has an API that the exports/types map fails to
 * expose, which is a wiring problem rather than an empty API.
 */
function collectUnlinkedDeclarations(root: string, referenced: Set<string>): string[] {
  const found: string[] = [];
  const stack: string[] = [root];
  let scanned = 0;

  while (stack.length > 0 && scanned < MAX_SCAN_ENTRIES && found.length < MAX_UNLINKED_REPORTED) {
    const dir = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (scanned >= MAX_SCAN_ENTRIES || found.length >= MAX_UNLINKED_REPORTED) break;
      scanned++;
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!isDeclarationPath(entry.name)) continue;
      const rel = toPosixRel(path.relative(root, full));
      if (!referenced.has(rel)) found.push(rel);
    }
  }

  return found.sort();
}

function resolveTopLevelTypes(root: string, manifest: PackageManifest): string | null {
  const candidates: string[] = [];
  if (typeof manifest.types === 'string') candidates.push(manifest.types);
  if (typeof manifest.typings === 'string') candidates.push(manifest.typings);
  for (const candidate of candidates) {
    const resolved = resolveExistingFile(root, candidate);
    if (resolved) return resolved;
  }
  if (typeof manifest.module === 'string') {
    const sib = findSiblingDeclaration(root, manifest.module);
    if (sib) return sib;
  }
  if (typeof manifest.main === 'string') {
    const sib = findSiblingDeclaration(root, manifest.main);
    if (sib) return sib;
  }
  for (const fallback of ['index.d.ts', 'dist/index.d.ts', 'lib/index.d.ts', 'build/index.d.ts']) {
    const resolved = resolveExistingFile(root, fallback);
    if (resolved) return resolved;
  }
  return null;
}

function findSiblingDeclaration(root: string, jsTarget: string): string | null {
  const clean = jsTarget.replace(/^\.\//, '');
  const candidates: string[] = [];
  if (isDeclarationPath(clean)) {
    candidates.push(clean);
  } else if (clean.endsWith('.mts') || clean.endsWith('.mjs')) {
    const base = clean.replace(/\.m[jt]s$/, '');
    candidates.push(`${base}.d.mts`, `${base}.d.ts`);
  } else if (clean.endsWith('.cts') || clean.endsWith('.cjs')) {
    const base = clean.replace(/\.c[jt]s$/, '');
    candidates.push(`${base}.d.cts`, `${base}.d.ts`);
  } else if (clean.endsWith('.ts') || clean.endsWith('.js')) {
    const base = clean.replace(/\.[jt]s$/, '');
    candidates.push(`${base}.d.ts`, `${base}.d.mts`, `${base}.d.cts`);
  } else {
    candidates.push(`${clean}.d.ts`, `${clean}.d.mts`, `${clean}.d.cts`, `${clean}/index.d.ts`);
  }
  for (const candidate of candidates) {
    const resolved = resolveExistingFile(root, candidate);
    if (resolved) return resolved;
  }
  return null;
}

function resolveExistingFile(root: string, rel: string): string | null {
  const full = path.resolve(root, rel);
  const relBack = path.relative(root, full);
  if (relBack.startsWith('..') || path.isAbsolute(relBack)) return null;
  if (!existsSync(full)) return null;
  try {
    if (!statSync(full).isFile()) return null;
  } catch {
    return null;
  }
  return toPosixRel(relBack);
}

function isDeclarationPath(filePath: string): boolean {
  return filePath.endsWith('.d.ts') || filePath.endsWith('.d.mts') || filePath.endsWith('.d.cts');
}

function toPosixRel(p: string): string {
  return p.split(path.sep).join('/').replace(/^\.\//, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface ManifestDiffOptions {
  strictPeer?: boolean;
}

export function diffManifests(
  baseline: PackageManifest,
  candidate: PackageManifest,
  options: ManifestDiffOptions = {},
): ApiChange[] {
  const changes: ApiChange[] = [];
  const baseExports = parseExportsMap(baseline);
  const candExports = parseExportsMap(candidate);

  // Check removed/added wildcard export patterns
  for (const pattern of baseExports.wildcardPatterns) {
    if (!candExports.wildcardPatterns.has(pattern)) {
      changes.push({
        id: `manifest/subpath-removed:${pattern}`,
        severity: 'major',
        category: 'manifest',
        subpath: pattern,
        symbol: pattern,
        code: 'manifest/subpath-removed',
        message: `Removed wildcard export pattern "${pattern}" from package.json exports.`,
        proof: `import * as mod from "${candidate.name ?? 'pkg'}/${pattern.replace(/^\.\//, '').replaceAll('*', 'example')}";`,
      });
    }
  }
  for (const pattern of candExports.wildcardPatterns) {
    if (!baseExports.wildcardPatterns.has(pattern)) {
      changes.push({
        id: `manifest/subpath-added:${pattern}`,
        severity: 'minor',
        category: 'manifest',
        subpath: pattern,
        symbol: pattern,
        code: 'manifest/subpath-added',
        message: `Added wildcard export pattern "${pattern}" to package.json exports.`,
      });
    }
  }

  // Check concrete subpaths only if at least one side declares exports
  const baseHasExports = baseline.exports !== undefined && baseline.exports !== null;
  const candHasExports = candidate.exports !== undefined && candidate.exports !== null;
  if (baseHasExports || candHasExports) {
    for (const [subpath, baseEntry] of baseExports.subpaths) {
      const candEntry = candExports.subpaths.get(subpath);
      if (!candEntry) {
        if (candHasExports) {
          changes.push({
            id: `manifest/subpath-removed:${subpath}`,
            severity: 'major',
            category: 'manifest',
            subpath,
            symbol: subpath,
            code: 'manifest/subpath-removed',
            message: `Removed export subpath "${subpath}" from package.json exports.`,
            proof: `import "${formatImportSpec(candidate.name ?? 'pkg', subpath)}";`,
          });
        }
        continue;
      }

      // Check dropped tracked conditions on an existing subpath.
      // Dropping `default` only breaks if neither `import` nor `require` covers consumers.
      for (const cond of baseEntry.conditions) {
        if (candEntry.conditions.has(cond)) continue;
        if (cond === 'default' && (candEntry.conditions.has('import') || candEntry.conditions.has('require'))) {
          continue;
        }
        // Adding explicit `import`/`require` when baseline only had `default` is compatible.
        if (cond === 'require' && candEntry.conditions.has('default')) continue;
        if (cond === 'import' && candEntry.conditions.has('default')) continue;
        if (cond === 'types' && (candEntry.explicitTypes.length > 0 || (subpath === '.' && Boolean(candidate.types || candidate.typings)))) {
          continue;
        }
        changes.push({
          id: `manifest/condition-removed:${subpath}:${cond}`,
          severity: 'major',
          category: 'manifest',
          subpath,
          symbol: `${subpath}#${cond}`,
          code: 'manifest/condition-removed',
          message: `Removed "${cond}" export condition on subpath "${subpath}".`,
        });
      }
    }

    for (const subpath of candExports.subpaths.keys()) {
      if (baseHasExports && !baseExports.subpaths.has(subpath)) {
        changes.push({
          id: `manifest/subpath-added:${subpath}`,
          severity: 'minor',
          category: 'manifest',
          subpath,
          symbol: subpath,
          code: 'manifest/subpath-added',
          message: `Added export subpath "${subpath}" to package.json exports.`,
        });
      }
    }
  }

  // Package "type" flip (commonjs <-> module) without dual exports conditions
  const baseType = baseline.type ?? 'commonjs';
  const candType = candidate.type ?? 'commonjs';
  if (baseType !== candType) {
    const rootCand = candExports.subpaths.get('.');
    const hasDualExports =
      rootCand !== undefined && rootCand.conditions.has('import') && rootCand.conditions.has('require');
    if (!hasDualExports) {
      changes.push({
        id: `manifest/module-type-changed:${baseType}->${candType}`,
        severity: 'major',
        category: 'manifest',
        subpath: '.',
        symbol: 'package.json#type',
        code: 'manifest/module-type-changed',
        message: `Changed package.json "type" from "${baseType}" to "${candType}" without dual import/require exports.`,
      });
    }
  }

  // bin commands
  const baseBins = normalizeBins(baseline);
  const candBins = normalizeBins(candidate);
  for (const binName of Object.keys(baseBins)) {
    if (!(binName in candBins)) {
      changes.push({
        id: `manifest/bin-removed:${binName}`,
        severity: 'major',
        category: 'manifest',
        subpath: '.',
        symbol: `bin:${binName}`,
        code: 'manifest/bin-removed',
        message: `Removed CLI binary "${binName}" from package.json bin.`,
      });
    }
  }
  for (const binName of Object.keys(candBins)) {
    if (!(binName in baseBins)) {
      changes.push({
        id: `manifest/bin-added:${binName}`,
        severity: 'minor',
        category: 'manifest',
        subpath: '.',
        symbol: `bin:${binName}`,
        code: 'manifest/bin-added',
        message: `Added CLI binary "${binName}" to package.json bin.`,
      });
    }
  }

  // engines.node floor
  const baseNode = baseline.engines?.node;
  const candNode = candidate.engines?.node;
  if (candNode) {
    const candMin = parseMinVersion(candNode);
    const baseMin = baseNode ? parseMinVersion(baseNode) : { major: 0, minor: 0, patch: 0 };
    if (candMin && baseMin && compareMin(candMin, baseMin) > 0) {
      changes.push({
        id: `manifest/node-engine-raised:${baseNode ?? 'unspecified'}->${candNode}`,
        severity: 'major',
        category: 'manifest',
        subpath: '.',
        symbol: 'engines.node',
        code: 'manifest/node-engine-raised',
        message: `Raised minimum Node.js engine requirement from "${baseNode ?? 'unspecified'}" to "${candNode}".`,
      });
    }
  }

  // peerDependencies
  const basePeers = baseline.peerDependencies ?? {};
  const candPeers = candidate.peerDependencies ?? {};
  const baseMeta = baseline.peerDependenciesMeta ?? {};
  const candMeta = candidate.peerDependenciesMeta ?? {};

  for (const [peer, candRange] of Object.entries(candPeers)) {
    const isCandOptional = Boolean(candMeta[peer]?.optional);
    const baseRange = basePeers[peer];
    if (baseRange === undefined) {
      if (!isCandOptional || options.strictPeer) {
        changes.push({
          id: `manifest/peer-dep-tightened:added:${peer}`,
          severity: 'major',
          category: 'manifest',
          subpath: '.',
          symbol: `peerDependencies.${peer}`,
          code: 'manifest/peer-dep-tightened',
          message: `Added required peerDependency "${peer}": "${candRange}".`,
        });
      }
      continue;
    }
    const isBaseOptional = Boolean(baseMeta[peer]?.optional);
    if (isBaseOptional && !isCandOptional) {
      changes.push({
        id: `manifest/peer-dep-tightened:required:${peer}`,
        severity: 'major',
        category: 'manifest',
        subpath: '.',
        symbol: `peerDependencies.${peer}`,
        code: 'manifest/peer-dep-tightened',
        message: `Changed peerDependency "${peer}" from optional to required.`,
      });
      continue;
    }
    if ((!isCandOptional || options.strictPeer) && isRangeTightened(baseRange, candRange)) {
      changes.push({
        id: `manifest/peer-dep-tightened:range:${peer}`,
        severity: 'major',
        category: 'manifest',
        subpath: '.',
        symbol: `peerDependencies.${peer}`,
        code: 'manifest/peer-dep-tightened',
        message: `Tightened peerDependency "${peer}" from "${baseRange}" to "${candRange}".`,
      });
    }
  }

  return changes;
}

function normalizeBins(manifest: PackageManifest): Record<string, string> {
  if (!manifest.bin) return {};
  if (typeof manifest.bin === 'string') {
    const name = manifest.name ? manifest.name.split('/').pop() ?? manifest.name : 'cli';
    return { [name]: manifest.bin };
  }
  return manifest.bin;
}

function formatImportSpec(pkgName: string, subpath: string): string {
  if (subpath === '.') return pkgName;
  return `${pkgName}/${subpath.replace(/^\.\//, '')}`;
}
