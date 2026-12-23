export type BumpLevel = 'none' | 'patch' | 'minor' | 'major';

export type ChangeSeverity = 'major' | 'minor';

export type ChangeCategory =
  | 'manifest'
  | 'export'
  | 'value-type'
  | 'type-alias'
  | 'interface'
  | 'class'
  | 'enum'
  | 'namespace';

export type OutputFormat = 'terminal' | 'json' | 'markdown';

export type FailOnPolicy = 'major' | 'minor' | 'mismatch';

export interface SourceLocation {
  file: string;
  line: number;
  column: number;
}

export interface ApiChange {
  id: string;
  severity: ChangeSeverity;
  category: ChangeCategory;
  subpath: string;
  symbol: string;
  code: string;
  message: string;
  reason?: string;
  proof?: string;
  baselineLocation?: SourceLocation;
  candidateLocation?: SourceLocation;
}

export interface EntrypointSpec {
  subpath: string;
  conditions: string[];
  typesPath: string;
}

export interface PackageManifest {
  name?: string;
  version?: string;
  type?: string;
  main?: string;
  module?: string;
  types?: string;
  typings?: string;
  exports?: unknown;
  bin?: string | Record<string, string>;
  engines?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  [key: string]: unknown;
}

/** A declaration path the manifest points at that is not present in the package. */
export interface MissingDeclaration {
  /** Package-relative path the manifest points at. */
  path: string;
  /** Where the manifest declares it, e.g. 'package.json "types"'. */
  declaredIn: string;
}

/**
 * How much of a package's public declaration surface typebreak could inspect.
 *
 * - `resolved`: at least one declaration entrypoint was found on disk.
 * - `empty`: the package genuinely exposes no TypeScript declaration entrypoint.
 * - `missing`: the package declares entrypoints whose declaration files are absent,
 *   so the public API could not be read.
 */
export interface DeclarationSurface {
  status: 'resolved' | 'empty' | 'missing';
  /** Declared declaration paths that are absent from the package. */
  missing: MissingDeclaration[];
  /** Declaration files the package ships that the manifest never references. */
  unlinked: string[];
  /** Exports subpaths whose declaration entrypoint could not be resolved. */
  unresolved: string[];
}

export interface PackageSnapshot {
  root: string;
  name: string;
  version: string;
  manifest: PackageManifest;
  entrypoints: EntrypointSpec[];
  declaration: DeclarationSurface;
}

/**
 * A package's own version constant: an export whose runtime value equals the
 * version that package declares in its `package.json`. This is release
 * metadata, not public API surface, so it never counts as a breaking change.
 */
export interface VersionMetadata {
  /** Exports subpath the constant is exported from. */
  subpath: string;
  /** Export name. */
  symbol: string;
  /** The baseline package's own version. */
  baselineValue: string;
  /** The candidate package's own version. */
  candidateValue: string;
}

export interface CheckStats {
  entrypointsCompared: number;
  exportsCompared: number;
  majorCount: number;
  minorCount: number;
  durationMs: number;
}

export interface CheckOptions {
  expect?: BumpLevel;
  failOn?: FailOnPolicy;
  strictPeer?: boolean;
}

export interface CheckResult {
  /** Only manifest and top-level exports were checked after a heap limit. */
  incomplete?: boolean;
  /**
   * Fatal problems that prevented the comparison from being made, e.g. a candidate
   * whose declared declaration files are absent from disk. A non-empty list means
   * the result is not a verdict about the public API.
   */
  errors?: string[];
  /**
   * Package version constants that changed between the two packages. These are
   * informational only: they never affect the required bump or the verdict.
   */
  versionMetadata?: VersionMetadata[];
  packageName: string;
  baselineVersion: string;
  candidateVersion: string;
  baselineSource: string;
  candidateSource: string;
  recommendedBump: BumpLevel;
  expectedBump?: BumpLevel;
  failOn: FailOnPolicy;
  ok: boolean;
  changes: ApiChange[];
  stats: CheckStats;
  warnings: string[];
}
