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

export interface PackageSnapshot {
  root: string;
  name: string;
  version: string;
  manifest: PackageManifest;
  entrypoints: EntrypointSpec[];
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
