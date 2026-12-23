import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { parseSemver } from './semver.js';

/**
 * Runtime string values of a package's exports, keyed by exports subpath and
 * then by export name.
 */
export type RuntimeValueMap = Map<string, Map<string, string>>;

const MODULE_SUFFIXES = ['', '.js', '.mjs', '.cjs'];

/**
 * Read the runtime string values a built package exports.
 *
 * A declaration file alone cannot tell us the runtime value of a widened
 * constant (`export const VERSION: string = "1.2.3"` erases the literal), so
 * the emitted JavaScript is the authoritative source. Re-exports are followed
 * so a constant defined in an internal module is still found.
 */
export function collectRuntimeValues(root: string, jsEntrypoints: Map<string, string>): RuntimeValueMap {
  const out: RuntimeValueMap = new Map();
  // A module can export several names from the same source module, so the
  // parsed result is cached. Without the cache the `seen` cycle guard would
  // make every lookup after the first return an empty map.
  const cache = new Map<string, Map<string, string>>();
  for (const [subpath, relFile] of jsEntrypoints) {
    const values = collectModuleExports(root, relFile, new Set(), cache);
    if (values.size > 0) out.set(subpath, values);
  }
  return out;
}

function collectModuleExports(
  root: string,
  relFile: string,
  seen: Set<string>,
  cache: Map<string, Map<string, string>>,
): Map<string, string> {
  const out = new Map<string, string>();
  const full = path.resolve(root, relFile);
  const cached = cache.get(full);
  if (cached) return cached;
  if (seen.has(full) || !existsSync(full)) return out;
  seen.add(full);

  let text: string;
  try {
    text = readFileSync(full, 'utf8');
  } catch {
    return out;
  }

  const source = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

  // Local bindings a named export may point at.
  const localInits = new Map<string, ts.Expression>();
  for (const stmt of source.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer) localInits.set(decl.name.text, decl.initializer);
    }
  }

  for (const stmt of source.statements) {
    if (ts.isVariableStatement(stmt)) {
      if (!hasExportModifier(stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const value = stringLiteralValue(decl.initializer);
        if (value !== undefined) out.set(decl.name.text, value);
      }
      continue;
    }

    if (!ts.isExportDeclaration(stmt)) continue;
    const specifier = stmt.moduleSpecifier;
    const spec = specifier && ts.isStringLiteral(specifier) ? specifier.text : undefined;
    const clause = stmt.exportClause;

    if (!clause) {
      // `export * from './mod.js'`
      if (!spec) continue;
      const target = resolveRelativeModule(root, relFile, spec);
      if (!target) continue;
      for (const [name, value] of collectModuleExports(root, target, seen, cache)) {
        if (!out.has(name)) out.set(name, value);
      }
      continue;
    }

    if (!ts.isNamedExports(clause)) continue;
    for (const element of clause.elements) {
      const exportedName = element.name.text;
      const localName = element.propertyName?.text ?? exportedName;
      if (spec) {
        const target = resolveRelativeModule(root, relFile, spec);
        if (!target) continue;
        const value = collectModuleExports(root, target, seen, cache).get(localName);
        if (value !== undefined) out.set(exportedName, value);
        continue;
      }
      const init = localInits.get(localName);
      const value = init ? stringLiteralValue(init) : undefined;
      if (value !== undefined) out.set(exportedName, value);
    }
  }

  cache.set(full, out);
  return out;
}

function hasExportModifier(stmt: ts.VariableStatement): boolean {
  return Boolean(stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword));
}

function stringLiteralValue(expr: ts.Expression): string | undefined {
  if (ts.isStringLiteral(expr)) return expr.text;
  if (ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isParenthesizedExpression(expr)) return stringLiteralValue(expr.expression);
  if (ts.isAsExpression(expr)) return stringLiteralValue(expr.expression);
  return undefined;
}

function resolveRelativeModule(root: string, fromRelFile: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  const base = path.normalize(path.join(path.dirname(fromRelFile), spec));
  const candidates = [...MODULE_SUFFIXES.map(suffix => `${base}${suffix}`), path.join(base, 'index.js')];
  for (const candidate of candidates) {
    const rel = candidate.split(path.sep).join('/');
    const full = path.resolve(root, rel);
    if (!existsSync(full)) continue;
    try {
      if (statSync(full).isFile()) return rel;
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * A value qualifies as a package's own version constant when it is a valid
 * semver string and equals the version that package declares in its
 * `package.json`.
 */
export function isPackageVersionConstant(value: string | undefined, packageVersion: string): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (trimmed !== packageVersion.trim()) return false;
  return parseSemver(trimmed) !== null;
}
