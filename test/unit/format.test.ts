import { describe, expect, it } from 'vitest';
import { formatJson, formatMarkdown, formatTerminal } from '../../src/report/format.js';
import type { CheckResult } from '../../src/core/types.js';

it('labels incomplete reports without a clean verdict or a required bump', () => {
  const partial = { ...sampleResult, changes: [], incomplete: true };
  for (const format of [formatMarkdown, formatTerminal]) {
    const report = format(partial);
    expect(report).toContain('INCOMPLETE');
    expect(report).not.toMatch(/required (semver )?bump|no public api/i);
  }
});

const sampleResult: CheckResult = {
  packageName: 'demo-lib',
  baselineVersion: '1.0.0',
  candidateVersion: '1.1.0',
  baselineSource: 'npm:demo-lib@1.0.0',
  candidateSource: '/repo/demo-lib',
  recommendedBump: 'major',
  expectedBump: 'minor',
  failOn: 'mismatch',
  ok: false,
  changes: [
    {
      id: 'export/removed:.:oldFn',
      severity: 'major',
      category: 'export',
      subpath: '.',
      symbol: 'oldFn',
      code: 'export/removed',
      message: 'Removed export "oldFn" from "demo-lib".',
      proof: 'import { oldFn } from "demo-lib";\nvoid oldFn;',
    },
    {
      id: 'export/added:.:newFn',
      severity: 'minor',
      category: 'export',
      subpath: '.',
      symbol: 'newFn',
      code: 'export/added',
      message: 'Added export "newFn" to "demo-lib".',
    },
  ],
  stats: {
    entrypointsCompared: 1,
    exportsCompared: 2,
    majorCount: 1,
    minorCount: 1,
    durationMs: 42,
  },
  warnings: [],
};

describe('report formatters', () => {
  it('formats terminal output with bump, proof, and verdict', () => {
    const out = formatTerminal(sampleResult);
    expect(out).toContain('demo-lib (1.0.0 → 1.1.0)');
    expect(out).toContain('Required SemVer bump: MAJOR');
    expect(out).toContain('Status: FAIL');
    expect(out).toContain('import { oldFn } from "demo-lib";');
  });

  it('formats JSON with schemaVersion 1', () => {
    const parsed = JSON.parse(formatJson(sampleResult)) as { schemaVersion: number; result: CheckResult };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.result.recommendedBump).toBe('major');
    expect(parsed.result.ok).toBe(false);
  });

  it('formats Markdown PR comment with fenced TS proof', () => {
    const md = formatMarkdown(sampleResult);
    expect(md).toContain('## typebreak: FAIL');
    expect(md).toContain('```ts');
    expect(md).toContain('<details>');
  });
});

describe('comparison coverage', () => {
  it.each([['terminal', formatTerminal], ['markdown', formatMarkdown]] as const)('makes missing coverage explicit in %s', (_name, format) => {
    const report = format({
      ...sampleResult, changes: [], warnings: ['Unable to resolve declarations.'], ok: true,
      recommendedBump: 'none',
      stats: { ...sampleResult.stats, entrypointsCompared: 0, exportsCompared: 0, majorCount: 0, minorCount: 0 },
    });
    expect(report).toContain('No exports were compared');
    expect(report).not.toContain('No public API or manifest changes detected');
  });

  it('limits warning previews while retaining every warning in JSON', () => {
    const warnings = Array.from({ length: 250 }, (_, i) => 'Skipped export #' + i);
    const result = { ...sampleResult, warnings };
    for (const format of [formatTerminal, formatMarkdown]) {
      const output = format(result);
      expect(output).toContain('Skipped export #0');
      expect(output).not.toContain('Skipped export #249');
      expect(output).toContain('--format json');
    }
    expect(JSON.parse(formatJson(result)).result.warnings).toEqual(warnings);
  });
});
