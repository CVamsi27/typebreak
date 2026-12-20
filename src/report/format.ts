import type { ApiChange, CheckResult } from '../core/types.js';

export function formatTerminal(result: CheckResult): string {
  const lines: string[] = [];
  const verdict = result.ok ? 'PASS' : 'FAIL';
  const bumpLabel = result.recommendedBump.toUpperCase();

  lines.push(`typebreak — ${result.packageName} (${result.baselineVersion} → ${result.candidateVersion})`);
  lines.push(`Required SemVer bump: ${bumpLabel}${result.expectedBump ? ` | Expected: ${result.expectedBump.toUpperCase()}` : ''} | Status: ${verdict}`);
  lines.push(
    `Compared ${result.stats.entrypointsCompared} entrypoint(s), ${result.stats.exportsCompared} export(s) in ${result.stats.durationMs}ms`,
  );

  const majors = result.changes.filter((c) => c.severity === 'major');
  const minors = result.changes.filter((c) => c.severity === 'minor');

  if (majors.length > 0) {
    lines.push('');
    lines.push(`Breaking changes (${majors.length}):`);
    for (const c of majors) {
      lines.push(`  [MAJOR] ${c.code} (${c.subpath} :: ${c.symbol})`);
      lines.push(`    ${c.message}`);
      if (c.reason) {
        lines.push(`    Reason: ${singleLine(c.reason)}`);
      }
      if (c.proof) {
        lines.push('    Proof:');
        for (const pLine of c.proof.split('\n')) {
          lines.push(`      ${pLine}`);
        }
      }
    }
  }

  if (minors.length > 0) {
    lines.push('');
    lines.push(`Compatible additions (${minors.length}):`);
    for (const c of minors) {
      lines.push(`  [MINOR] ${c.code} (${c.subpath} :: ${c.symbol}) — ${c.message}`);
    }
  }

  if (majors.length === 0 && minors.length === 0) {
    lines.push('');
    lines.push('No public API or manifest changes detected.');
  }

  if (result.warnings.length > 0) {
    lines.push('');
    lines.push(`Warnings (${result.warnings.length}):`);
    for (const w of result.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  return lines.join('\n');
}

export function formatJson(result: CheckResult): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      result,
    },
    null,
    2,
  );
}

export function formatMarkdown(result: CheckResult): string {
  const lines: string[] = [];
  const status = result.ok ? 'PASS' : 'FAIL';
  const majors = result.changes.filter((c) => c.severity === 'major');
  const minors = result.changes.filter((c) => c.severity === 'minor');

  lines.push(`## typebreak: ${status} — \`${result.packageName}\` (\`${result.baselineVersion}\` → \`${result.candidateVersion}\`)`);
  lines.push('');
  lines.push(`| Metric | Value |`);
  lines.push(`| --- | --- |`);
  lines.push(`| Required bump | \`${result.recommendedBump.toUpperCase()}\` |`);
  if (result.expectedBump) {
    lines.push(`| Expected bump | \`${result.expectedBump.toUpperCase()}\` |`);
  }
  lines.push(`| Breaking changes | ${majors.length} |`);
  lines.push(`| Compatible additions | ${minors.length} |`);
  lines.push(`| Entrypoints / Exports | ${result.stats.entrypointsCompared} / ${result.stats.exportsCompared} |`);

  if (majors.length > 0) {
    lines.push('');
    lines.push('### Breaking changes');
    lines.push('');
    for (const c of majors) {
      lines.push(renderMarkdownChange(c));
    }
  }

  if (minors.length > 0) {
    lines.push('');
    lines.push('<details>');
    lines.push(`<summary>Compatible additions (${minors.length})</summary>`);
    lines.push('');
    for (const c of minors) {
      lines.push(`- \`${c.code}\` (\`${c.subpath}\` :: \`${c.symbol}\`) — ${c.message}`);
    }
    lines.push('');
    lines.push('</details>');
  }

  if (result.warnings.length > 0) {
    lines.push('');
    lines.push('### Warnings');
    lines.push('');
    for (const w of result.warnings) {
      lines.push(`- ${w}`);
    }
  }

  return lines.join('\n');
}

function renderMarkdownChange(c: ApiChange): string {
  const parts: string[] = [];
  parts.push(`- **\`${c.code}\`** (\`${c.subpath}\` :: \`${c.symbol}\`): ${c.message}`);
  if (c.reason) {
    parts.push(`  - Compiler: ${singleLine(c.reason)}`);
  }
  if (c.proof) {
    parts.push('  ```ts');
    for (const line of c.proof.split('\n')) {
      parts.push(`  ${line}`);
    }
    parts.push('  ```');
  }
  return parts.join('\n');
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
