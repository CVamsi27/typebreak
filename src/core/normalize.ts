import ts from 'typescript';

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

export interface EnumMetadata {
  name: string;
  isConst: boolean;
  members: Map<string, string | number | undefined>;
}

export interface ClassMetadata {
  name: string;
  isAbstract: boolean;
  constructorVisibility: 'public' | 'protected' | 'private';
  hasPrivateOrProtected: boolean;
  abstractMembers: string[];
}

/**
 * Extracts un-normalized enum metadata directly from a declaration source file
 * so `const enum` <-> `enum`, member removals, and literal value changes are
 * checked accurately alongside compiler-backed structural comparison.
 */
export function extractEnumMetadata(fileName: string, sourceText: string): Map<string, EnumMetadata> {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true);
  const result = new Map<string, EnumMetadata>();

  const visit = (node: ts.Node): void => {
    if (ts.isEnumDeclaration(node)) {
      const name = node.name.text;
      const isConst = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ConstKeyword));
      const members = new Map<string, string | number | undefined>();
      let nextAutoValue = 0;
      for (const member of node.members) {
        const memberName = getPropertyNameText(member.name, sf);
        let value: string | number | undefined;
        if (member.initializer) {
          value = evalSimpleEnumInitializer(member.initializer, members);
          if (typeof value === 'number') {
            nextAutoValue = value + 1;
          }
        } else {
          value = nextAutoValue;
          nextAutoValue += 1;
        }
        members.set(memberName, value);
      }
      result.set(name, { name, isConst, members });
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return result;
}

/**
 * Extracts un-normalized class metadata (abstractness, constructor visibility)
 * directly from a declaration source file.
 */
export function extractClassMetadata(fileName: string, sourceText: string): Map<string, ClassMetadata> {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true);
  const result = new Map<string, ClassMetadata>();

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name) {
      const name = node.name.text;
      const isAbstract = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword));
      let constructorVisibility: 'public' | 'protected' | 'private' = 'public';
      let hasPrivateOrProtected = false;
      const abstractMembers: string[] = [];
      for (const member of node.members) {
        if (ts.isConstructorDeclaration(member)) {
          if (hasModifier(member, ts.SyntaxKind.PrivateKeyword)) {
            constructorVisibility = 'private';
          } else if (hasModifier(member, ts.SyntaxKind.ProtectedKeyword)) {
            constructorVisibility = 'protected';
          }
        }
        if (hasModifier(member, ts.SyntaxKind.AbstractKeyword) && member.name) {
          abstractMembers.push(getPropertyNameText(member.name, sf));
        }
        if (
          hasModifier(member, ts.SyntaxKind.PrivateKeyword) ||
          hasModifier(member, ts.SyntaxKind.ProtectedKeyword) ||
          (member.name && ts.isPrivateIdentifier(member.name))
        ) {
          hasPrivateOrProtected = true;
        }
      }
      result.set(name, { name, isAbstract, constructorVisibility, hasPrivateOrProtected, abstractMembers });
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return result;
}

/**
 * Normalizes declaration files inside the dual-root virtual TypeScript program
 * so nominally identical classes, protected members, `unique symbol` constants,
 * and enums remain assignable across `/__typebreak_baseline__/` and
 * `/__typebreak_candidate__/` without false positives.
 */
export function normalizeDeclarationSource(fileName: string, sourceText: string): string {
  // Fast exit when no nominal construct appears in the file.
  if (
    !sourceText.includes('private') &&
    !sourceText.includes('protected') &&
    !sourceText.includes('#') &&
    !sourceText.includes('unique symbol') &&
    !sourceText.includes('enum ')
  ) {
    return sourceText;
  }

  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true);
  const edits: TextEdit[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node)) {
      collectClassEdits(node, sf, edits);
      // Still traverse nested constructs inside namespaces/etc. (classes cannot nest in .d.ts).
      return;
    }

    if (ts.isEnumDeclaration(node)) {
      const edit = buildEnumEdit(node, sf);
      if (edit) edits.push(edit);
      return;
    }

    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (
          decl.type &&
          ts.isTypeOperatorNode(decl.type) &&
          decl.type.operator === ts.SyntaxKind.UniqueKeyword &&
          ts.isIdentifier(decl.name)
        ) {
          const symName = decl.name.text;
          edits.push({
            start: decl.type.getStart(sf),
            end: decl.type.getEnd(),
            replacement: `"__tb_unique_symbol__${symName}"`,
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  if (edits.length === 0) return sourceText;
  // Sort descending by start so offsets stay valid. Non-overlapping by construction.
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let output = sourceText;
  let lastStart = output.length + 1;
  for (const edit of edits) {
    if (edit.end > lastStart) continue;
    output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
    lastStart = edit.start;
  }
  return output;
}

function collectClassEdits(node: ts.ClassDeclaration, sf: ts.SourceFile, edits: TextEdit[]): void {
  const className = node.name?.text ?? '__AnonymousClass__';
  let needsBrand = false;

  for (const member of node.members) {
    const isPrivateMod = hasModifier(member, ts.SyntaxKind.PrivateKeyword);
    const isProtectedMod = hasModifier(member, ts.SyntaxKind.ProtectedKeyword);
    const isHashPrivate = Boolean(member.name && ts.isPrivateIdentifier(member.name));

    if (isHashPrivate || (isPrivateMod && !ts.isConstructorDeclaration(member))) {
      needsBrand = true;
      edits.push({
        start: member.getStart(sf),
        end: member.getEnd(),
        replacement: '',
      });
      continue;
    }

    if (isPrivateMod && ts.isConstructorDeclaration(member)) {
      needsBrand = true;
      // Preserve constructor parameter visibility semantics by keeping signature as-is,
      // wait: private constructor fails assignability across separate files only if
      // another private member exists! Removing private modifier here prevents nominal
      // mismatch while `extractClassMetadata` explicitly catches public <-> private ctor changes.
      const mod = findModifier(member, ts.SyntaxKind.PrivateKeyword);
      if (mod) {
        edits.push({ start: mod.getStart(sf), end: mod.getEnd(), replacement: '' });
      }
      continue;
    }

    if (isProtectedMod && ts.isConstructorDeclaration(member)) {
      needsBrand = true;
      const mod = findModifier(member, ts.SyntaxKind.ProtectedKeyword);
      if (mod) {
        edits.push({ start: mod.getStart(sf), end: mod.getEnd(), replacement: '' });
      }
      continue;
    }

    if (isProtectedMod && member.name) {
      needsBrand = true;
      const mod = findModifier(member, ts.SyntaxKind.ProtectedKeyword);
      if (mod) {
        edits.push({ start: mod.getStart(sf), end: mod.getEnd(), replacement: '' });
      }
      if (ts.isIdentifier(member.name)) {
        edits.push({
          start: member.name.getStart(sf),
          end: member.name.getEnd(),
          replacement: `__tb_protected_${member.name.text}`,
        });
      }
    }
  }

  if (needsBrand) {
    // Insert deterministic optional brand right after opening brace `{`.
    const openBracePos = node.members.pos;
    edits.push({
      start: openBracePos,
      end: openBracePos,
      replacement: `\n  readonly ["__tb_class_brand__"]?: ${JSON.stringify(className)};`,
    });
  }
}

function buildEnumEdit(node: ts.EnumDeclaration, sf: ts.SourceFile): TextEdit | null {
  const name = node.name.text;
  const isExported = hasModifier(node, ts.SyntaxKind.ExportKeyword);
  const isDefault = hasModifier(node, ts.SyntaxKind.DefaultKeyword);
  const prefix = isExported ? (isDefault ? 'export default ' : 'export ') : '';

  // Wait: `export default enum` is invalid TS; handle only normal export / local enum.
  if (isDefault) return null;

  const isAmbientContext =
    hasModifier(node, ts.SyntaxKind.DeclareKeyword) || sf.isDeclarationFile;
  const declarePrefix = isExported ? 'export declare ' : isAmbientContext ? 'declare ' : '';

  const members = new Map<string, string | number | undefined>();
  const unionParts: string[] = [];
  const objFields: string[] = [];
  let nextAutoValue = 0;

  for (const member of node.members) {
    const memberName = getPropertyNameText(member.name, sf);
    let value: string | number | undefined;
    let isComplex = false;
    if (member.initializer) {
      value = evalSimpleEnumInitializer(member.initializer, members);
      if (value === undefined) {
        isComplex = true;
      } else if (typeof value === 'number') {
        nextAutoValue = value + 1;
      }
    } else {
      value = nextAutoValue;
      nextAutoValue += 1;
    }
    members.set(memberName, value);
    const keyLiteral = JSON.stringify(memberName);
    const valType = isComplex
      ? 'string | number'
      : typeof value === 'string'
        ? JSON.stringify(value)
        : String(value);
    const memberType = `{ readonly __tb_enum__: ${JSON.stringify(name)}; readonly __tb_member__: ${keyLiteral}; readonly __tb_val__: ${valType} }`;
    unionParts.push(memberType);
    const propKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(memberName) ? memberName : keyLiteral;
    objFields.push(`readonly ${propKey}: ${memberType}`);
  }

  const unionText = unionParts.length > 0 ? unionParts.join(' | ') : 'never';
  // Inside a `declare namespace`, nested declarations must NOT repeat `declare`.
  const insideNamespace = isInsideModuleDeclaration(node);
  const effectiveTypePrefix = isExported ? 'export ' : '';
  const effectiveVarPrefix = insideNamespace ? (isExported ? 'export ' : '') : declarePrefix;
  const replacement =
    unionParts.length === 0
      ? `${prefix}type ${name} = never;\n${effectiveVarPrefix}const ${name}: {};`
      : `${effectiveTypePrefix}type ${name} = ${unionText};\n${effectiveVarPrefix}const ${name}: { ${objFields.join('; ')} };`;

  return {
    start: node.getStart(sf),
    end: node.getEnd(),
    replacement,
  };
}

function isInsideModuleDeclaration(node: ts.Node): boolean {
  let cur = node.parent;
  while (cur) {
    if (ts.isModuleDeclaration(cur)) return true;
    cur = cur.parent;
  }
  return false;
}

function evalSimpleEnumInitializer(
  expr: ts.Expression,
  prior: Map<string, string | number | undefined>,
): string | number | undefined {
  if (ts.isNumericLiteral(expr)) return Number(expr.text);
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.MinusToken) {
    const inner = evalSimpleEnumInitializer(expr.operand, prior);
    if (typeof inner === 'number') return -inner;
  }
  if (ts.isParenthesizedExpression(expr)) {
    return evalSimpleEnumInitializer(expr.expression, prior);
  }
  if (ts.isIdentifier(expr) && prior.has(expr.text)) {
    return prior.get(expr.text);
  }
  if (ts.isBinaryExpression(expr)) {
    const left = evalSimpleEnumInitializer(expr.left, prior);
    const right = evalSimpleEnumInitializer(expr.right, prior);
    if (typeof left === 'number' && typeof right === 'number') {
      switch (expr.operatorToken.kind) {
        case ts.SyntaxKind.BarToken:
          return left | right;
        case ts.SyntaxKind.AmpersandToken:
          return left & right;
        case ts.SyntaxKind.LessThanLessThanToken:
          return left << right;
        case ts.SyntaxKind.GreaterThanGreaterThanToken:
          return left >> right;
        case ts.SyntaxKind.PlusToken:
          return left + right;
        case ts.SyntaxKind.MinusToken:
          return left - right;
        case ts.SyntaxKind.AsteriskToken:
          return left * right;
        default:
          return undefined;
      }
    }
  }
  return undefined;
}

function getPropertyNameText(name: ts.PropertyName, sf: ts.SourceFile): string {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return name.getText(sf);
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return Boolean(findModifier(node, kind));
}

function findModifier(node: ts.Node, kind: ts.SyntaxKind): ts.ModifierLike | undefined {
  if (!ts.canHaveModifiers(node)) return undefined;
  const mods = ts.getModifiers(node);
  return mods?.find((m) => m.kind === kind);
}
