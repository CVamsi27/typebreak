import { describe, expect, it } from 'vitest';
import {
  bumpBetween,
  bumpSatisfies,
  compareSemver,
  isRangeTightened,
  maxBump,
  parseMinNodeMajor,
  parseSemver,
} from '../../src/core/semver.js';

describe('semver utilities', () => {
  it('parses valid semver strings and rejects invalid ones', () => {
    expect(parseSemver('1.2.3')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: [],
      raw: '1.2.3',
    });
    expect(parseSemver('v2.0.1-beta.1+build.4')).toEqual({
      major: 2,
      minor: 0,
      patch: 1,
      prerelease: ['beta', '1'],
      raw: 'v2.0.1-beta.1+build.4',
    });
    expect(parseSemver('not-a-version')).toBeNull();
  });

  it('compares versions and prereleases correctly', () => {
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0);
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.2')).toBe(-1);
    expect(compareSemver('1.0.0-rc.1', '1.0.0')).toBe(-1);
    expect(compareSemver('1.2.0', '1.1.9')).toBe(1);
    expect(compareSemver('2.0.0', '1.9.9')).toBe(1);
  });

  it('computes bump level between versions', () => {
    expect(bumpBetween('1.2.3', '1.2.3')).toBe('none');
    expect(bumpBetween('1.2.3', '1.2.4')).toBe('patch');
    expect(bumpBetween('1.2.3', '1.3.0')).toBe('minor');
    expect(bumpBetween('1.2.3', '2.0.0')).toBe('major');
    expect(bumpSatisfies('major', 'minor')).toBe(true);
    expect(bumpSatisfies('minor', 'major')).toBe(false);
    expect(maxBump(['none', 'minor', 'patch'])).toBe('minor');
  });

  it('extracts minimum Node major version from engines.node ranges', () => {
    expect(parseMinNodeMajor('>=18')).toBe(18);
    expect(parseMinNodeMajor('>=20.12.0')).toBe(20);
    expect(parseMinNodeMajor('18 || 20 || 22')).toBe(18);
    expect(parseMinNodeMajor('^22.0.0')).toBe(22);
    expect(parseMinNodeMajor('>=18 <24')).toBe(18);
    expect(parseMinNodeMajor('*')).toBe(0);
  });

  it('detects tightened peer dependency ranges without flagging widened ones', () => {
    expect(isRangeTightened('^18.0.0 || ^19.0.0', '^19.0.0')).toBe(true);
    expect(isRangeTightened('^18.0.0', '^19.0.0')).toBe(true);
    expect(isRangeTightened('^18.0.0', '^18.2.0')).toBe(true);
    expect(isRangeTightened('*', '>=1.0.0')).toBe(true);
    expect(isRangeTightened('^18.0.0', '^18.0.0 || ^19.0.0')).toBe(false);
    expect(isRangeTightened('>=18', '*')).toBe(false);
    expect(isRangeTightened('^18.0.0', '^18.0.0')).toBe(false);
  });
});
