import type { BumpLevel } from './types.js';

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  raw: string;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const BUMP_RANK: Record<BumpLevel, number> = {
  none: 0,
  patch: 1,
  minor: 2,
  major: 3,
};

export function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(version.trim());
  if (!match) return null;
  const majorStr = match[1];
  const minorStr = match[2];
  const patchStr = match[3];
  if (majorStr === undefined || minorStr === undefined || patchStr === undefined) {
    return null;
  }
  const prerelease = match[4] ? match[4].split('.') : [];
  return {
    major: Number.parseInt(majorStr, 10),
    minor: Number.parseInt(minorStr, 10),
    patch: Number.parseInt(patchStr, 10),
    prerelease,
    raw: version.trim(),
  };
}

export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      const diff = Number.parseInt(idA, 10) - Number.parseInt(idB, 10);
      return diff < 0 ? -1 : 1;
    }
    if (numA !== numB) return numA ? -1 : 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
}

export function bumpBetween(oldVer: string, newVer: string): BumpLevel | null {
  const cmp = compareSemver(oldVer, newVer);
  if (cmp === null) return null;
  if (cmp >= 0) return 'none';
  const pa = parseSemver(oldVer);
  const pb = parseSemver(newVer);
  if (!pa || !pb) return null;
  if (pb.major > pa.major) return 'major';
  if (pb.minor > pa.minor) return 'minor';
  if (pb.patch > pa.patch) return 'patch';
  return 'patch';
}

export function bumpRank(level: BumpLevel): number {
  return BUMP_RANK[level];
}

export function bumpSatisfies(actual: BumpLevel, required: BumpLevel): boolean {
  return BUMP_RANK[actual] >= BUMP_RANK[required];
}

export function maxBump(levels: readonly BumpLevel[]): BumpLevel {
  let best: BumpLevel = 'none';
  for (const level of levels) {
    if (BUMP_RANK[level] > BUMP_RANK[best]) best = level;
  }
  return best;
}

export interface MinVersion {
  major: number;
  minor: number;
  patch: number;
}

/**
 * Extracts the lowest major.minor.patch accepted by an engines/peer range.
 * Handles common npm range forms: `>=18`, `>=18.12.0`, `^18.0.0`, `~18.1.0`,
 * `18 || 20`, `18.x`, `*`, and compound ranges like `>=18 <24`.
 */
export function parseMinVersion(range: string): MinVersion | null {
  const trimmed = range.trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'x') {
    return { major: 0, minor: 0, patch: 0 };
  }
  const branches = trimmed.split('||').map((s) => s.trim()).filter(Boolean);
  let lowest: MinVersion | null = null;
  for (const branch of branches) {
    const candidate = parseBranchMin(branch);
    if (!candidate) return null;
    if (!lowest || compareMin(candidate, lowest) < 0) {
      lowest = candidate;
    }
  }
  return lowest;
}

export function parseMinNodeMajor(enginesNode: string): number | null {
  const min = parseMinVersion(enginesNode);
  return min ? min.major : null;
}

export function compareMin(a: MinVersion, b: MinVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function parseBranchMin(branch: string): MinVersion | null {
  // Handle explicit lower bounds (`>=` or `>`) or caret/tilde/exact/x-range tokens
  const tokens = branch.split(/\s+/).filter(Boolean);
  let branchMin: MinVersion | null = null;
  for (const token of tokens) {
    if (token === '*') return { major: 0, minor: 0, patch: 0 };
    // Ignore upper bounds when computing floor
    if (token.startsWith('<')) continue;
    const cleaned = token.replace(/^(>=|>|\^|~|=)/, '');
    const isStrictGt = token.startsWith('>') && !token.startsWith('>=');
    const match = /^v?(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?/.exec(cleaned);
    if (!match) return null;
    const major = Number.parseInt(match[1] ?? '0', 10);
    const minor = match[2] && /^\d+$/.test(match[2]) ? Number.parseInt(match[2], 10) : 0;
    const patch = match[3] && /^\d+$/.test(match[3]) ? Number.parseInt(match[3], 10) : 0;
    const ver: MinVersion = isStrictGt ? { major, minor, patch: patch + 1 } : { major, minor, patch };
    if (!branchMin || compareMin(ver, branchMin) > 0) {
      branchMin = ver;
    }
  }
  return branchMin;
}

/**
 * Computes the set of accepted major versions from common peerDependencies ranges
 * (up to a bounded ceiling for open-ended ranges). Returns null if unparseable.
 */
export function isRangeTightened(oldRange: string, newRange: string): boolean {
  const oldNorm = oldRange.trim().replace(/\s+/g, ' ');
  const newNorm = newRange.trim().replace(/\s+/g, ' ');
  if (oldNorm === newNorm) return false;
  if (newNorm === '*' || newNorm === '') return false;
  if (oldNorm === '*') return true;

  const oldMajors = acceptedMajors(oldNorm);
  const newMajors = acceptedMajors(newNorm);
  if (!oldMajors || !newMajors) {
    // Conservative: if we can parse minimum versions and new floor increased, flag it.
    const oldMin = parseMinVersion(oldNorm);
    const newMin = parseMinVersion(newNorm);
    if (oldMin && newMin) return compareMin(newMin, oldMin) > 0;
    return false;
  }
  for (const major of oldMajors) {
    if (!newMajors.has(major)) return true;
  }
  // Same majors allowed, check if lower bound patch/minor increased inside the lowest major
  const oldMin = parseMinVersion(oldNorm);
  const newMin = parseMinVersion(newNorm);
  if (oldMin && newMin && compareMin(newMin, oldMin) > 0) {
    return true;
  }
  return false;
}

const MAX_TRACKED_MAJOR = 100;

function acceptedMajors(range: string): Set<number> | null {
  const result = new Set<number>();
  const branches = range.split('||').map((s) => s.trim()).filter(Boolean);
  for (const branch of branches) {
    const majors = branchAcceptedMajors(branch);
    if (!majors) return null;
    for (const m of majors) result.add(m);
  }
  return result;
}

function branchAcceptedMajors(branch: string): Set<number> | null {
  const set = new Set<number>();
  // Exact wildcard
  if (branch === '*' || branch.toLowerCase() === 'x') {
    for (let m = 0; m <= MAX_TRACKED_MAJOR; m++) set.add(m);
    return set;
  }
  const tokens = branch.split(/\s+/).filter(Boolean);
  if (tokens.length === 1) {
    const token = tokens[0]!;
    if (token.startsWith('^')) {
      const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(token.slice(1).replace(/^v/, ''));
      if (!m) return null;
      const major = Number.parseInt(m[1] ?? '0', 10);
      set.add(major);
      return set;
    }
    if (token.startsWith('~')) {
      const m = /^(\d+)/.exec(token.slice(1).replace(/^v/, ''));
      if (!m) return null;
      set.add(Number.parseInt(m[1] ?? '0', 10));
      return set;
    }
    if (/^v?\d+(?:\.(?:\d+|x|X|\*)){0,2}$/.test(token)) {
      const m = /^v?(\d+)/.exec(token);
      if (!m) return null;
      set.add(Number.parseInt(m[1] ?? '0', 10));
      return set;
    }
  }
  let lo = 0;
  let hi = MAX_TRACKED_MAJOR;
  let sawBound = false;
  for (const token of tokens) {
    if (token.startsWith('>=')) {
      const m = /^v?(\d+)/.exec(token.slice(2));
      if (!m) return null;
      lo = Math.max(lo, Number.parseInt(m[1] ?? '0', 10));
      sawBound = true;
    } else if (token.startsWith('>')) {
      const m = /^v?(\d+)(?:\.(\d+))?/.exec(token.slice(1));
      if (!m) return null;
      const major = Number.parseInt(m[1] ?? '0', 10);
      lo = Math.max(lo, major);
      sawBound = true;
    } else if (token.startsWith('<=')) {
      const m = /^v?(\d+)/.exec(token.slice(2));
      if (!m) return null;
      hi = Math.min(hi, Number.parseInt(m[1] ?? '0', 10));
      sawBound = true;
    } else if (token.startsWith('<')) {
      const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(token.slice(1));
      if (!m) return null;
      const major = Number.parseInt(m[1] ?? '0', 10);
      const minor = m[2] ? Number.parseInt(m[2], 10) : 0;
      const patch = m[3] ? Number.parseInt(m[3], 10) : 0;
      const bound = minor === 0 && patch === 0 ? major - 1 : major;
      hi = Math.min(hi, bound);
      sawBound = true;
    } else {
      return null;
    }
  }
  if (!sawBound) return null;
  for (let m = lo; m <= hi; m++) set.add(m);
  return set;
}
