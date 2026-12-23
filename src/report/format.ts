import type { ApiChange, CheckResult } from '../core/types.js';

const NO_EXPORTS = 'No exports were compared. Check declaration entrypoints before relying on the result.';

function warningPreview(warnings: string[]): string[] {
  const preview = warnings.slice(0, 20);
  const remaining = warnings.length - preview.length;
  if (remaining > 0) preview.push(`${remaining} more warnings. Use --format json for the complete list.`);
  return preview;
}

export function formatTerminal(result: CheckResult): string {
  const lines: string[] = [];
  const verdict = result.ok ? 'PASS' : 'FAIL';
  const bumpLabel = result.recommendedBump.toUpperCase();

  lines.push(`typebreak — ${result.packageName} (${result.baselineVersion} → ${result.candidateVersion})`);
  lines.push(result.incomplete ? 'INCOMPLETE — manifest and top-level exports only' :
    `Required SemVer bump: ${bumpLabel}${result.expectedBump ? ` | Expected: ${result.expectedBump.toUpperCase()}` : ''} | Status: ${verdict}`);
  lines.push(
    `Compared ${result.stats.entrypointsCompared} entrypoint(s), ${result.stats.exportsCompared} export(s) in ${result.stats.durationMs}ms`,
  );

  const errors = result.errors ?? [];
  if (errors.length > 0) {
    lines.push('');
    lines.push(`Errors (${errors.length}):`);
    for (const e of errors) {
      lines.push(`  - ${e}`);
    }
  }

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

  if (result.stats.exportsCompared === 0) {
    lines.push('', NO_EXPORTS);
  } else if (!result.incomplete && majors.length === 0 && minors.length === 0) {
    lines.push('');
    lines.push('No public API or manifest changes detected.');
  }

  if (result.warnings.length > 0) {
    lines.push('');
    lines.push(`Warnings (${result.warnings.length}):`);
    for (const w of warningPreview(result.warnings)) {
      lines.push(`  - ${w}`);
    }
  }

  const metadata = result.versionMetadata ?? [];
  if (metadata.length > 0) {
    lines.push('');
    lines.push(`Version metadata (${metadata.length}):`);
    for (const m of metadata) {
      lines.push(`  - ${m.symbol} ${m.baselineValue} → ${m.candidateValue} (version constant)`);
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
  const status = result.incomplete ? 'INCOMPLETE' : result.ok ? 'PASS' : 'FAIL';
  const majors = result.changes.filter((c) => c.severity === 'major');
  const minors = result.changes.filter((c) => c.severity === 'minor');

  lines.push(`## typebreak: ${status} — \`${result.packageName}\` (\`${result.baselineVersion}\` → \`${result.candidateVersion}\`)`);
  lines.push('');
  lines.push(`| Metric | Value |`);
  lines.push(`| --- | --- |`);
  if (!result.incomplete) lines.push(`| Required bump | \`${result.recommendedBump.toUpperCase()}\` |`);
  if (result.expectedBump) {
    lines.push(`| Expected bump | \`${result.expectedBump.toUpperCase()}\` |`);
  }
  lines.push(`| Breaking changes | ${majors.length} |`);
  lines.push(`| Compatible additions | ${minors.length} |`);
  lines.push(`| Entrypoints / Exports | ${result.stats.entrypointsCompared} / ${result.stats.exportsCompared} |`);

  const errors = result.errors ?? [];
  if (errors.length > 0) {
    lines.push('');
    lines.push('### Errors');
    lines.push('');
    for (const e of errors) {
      lines.push(`- ${e}`);
    }
  }

  if (result.stats.exportsCompared === 0) lines.push('', NO_EXPORTS);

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
    for (const w of warningPreview(result.warnings)) {
      lines.push(`- ${w}`);
    }
  }

  const metadata = result.versionMetadata ?? [];
  if (metadata.length > 0) {
    lines.push('');
    lines.push('### Version metadata');
    lines.push('');
    for (const m of metadata) {
      lines.push(`- \`${m.symbol}\` ${m.baselineValue} → ${m.candidateValue} (version constant)`);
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
