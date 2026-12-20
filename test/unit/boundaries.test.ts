import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const srcRoot = path.join(repoRoot, 'src');

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

function extractImports(content: string): string[] {
  const specs: string[] = [];
  const re = /(?:from|import)\s+['"]([^'"]+)['"]/g;
  for (const match of content.matchAll(re)) {
    if (match[1]) specs.push(match[1]);
  }
  return specs;
}

describe('architecture layer boundaries', () => {
  const rules: Array<{ layer: string; forbidden: string[] }> = [
    { layer: 'core', forbidden: ['loader', 'report', 'cli'] },
    { layer: 'loader', forbidden: ['report', 'cli'] },
    { layer: 'report', forbidden: ['loader', 'cli'] },
  ];

  for (const { layer, forbidden } of rules) {
    it(`src/${layer}/** does not import ${forbidden.join(', ')}`, () => {
      const layerDir = path.join(srcRoot, layer);
      const files = collectTsFiles(layerDir);
      expect(files.length).toBeGreaterThan(0);

      for (const file of files) {
        const imports = extractImports(readFileSync(file, 'utf8'));
        for (const spec of imports) {
          if (!spec.startsWith('.')) continue;
          const resolved = path.resolve(path.dirname(file), spec);
          const rel = path.relative(srcRoot, resolved).split(path.sep);
          const targetLayer = rel[0];
          expect(
            forbidden.includes(targetLayer ?? ''),
            `${path.relative(repoRoot, file)} imports forbidden layer "${targetLayer}" via "${spec}"`,
          ).toBe(false);
        }
      }
    });
  }
});
