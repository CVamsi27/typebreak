import { createHash } from 'node:crypto';
import ts from 'typescript';

/**
 * Produces a canonical string for a declaration source file with comments and
 * formatting removed and positional parameter names normalized (preserving `this`
 * and any parameter referenced by a type predicate like `x is Foo`).
 */
export function canonicalizeDeclarationText(fileName: string, sourceText: string): string {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true);
  const transformed = ts.transform(sf, [normalizeParamNamesTransformer]);
  const printer = ts.createPrinter({ removeComments: true, omitTrailingSemicolon: false });
  const out = printer.printFile(transformed.transformed[0] ?? sf);
  transformed.dispose();
  return out;
}

export function hashCanonical(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Returns the canonical text of a single AST node (e.g., class member or export declaration).
 */
export function canonicalizeNodeText(node: ts.Node, sf: ts.SourceFile): string {
  const raw = node.getText(sf);
  // Wrap member in a dummy class if needed so standalone parsing succeeds.
  const isMember =
    ts.isMethodDeclaration(node) ||
    ts.isMethodSignature(node) ||
    ts.isPropertyDeclaration(node) ||
    ts.isPropertySignature(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isIndexSignatureDeclaration(node) ||
    ts.isCallSignatureDeclaration(node) ||
    ts.isConstructSignatureDeclaration(node);

  const wrapped = isMember ? `declare class __TB_Wrap__ {\n${raw}\n}` : raw;
  const canon = canonicalizeDeclarationText(sf.fileName, wrapped);
  return canon.replace(/\s+/g, ' ').trim();
}

function normalizeParamNamesTransformer(context: ts.TransformationContext): ts.Transformer<ts.SourceFile> {
  const { factory } = context;

  const normalizeSignatureParams = (
    params: ts.NodeArray<ts.ParameterDeclaration>,
    typeNode?: ts.TypeNode,
  ): ts.NodeArray<ts.ParameterDeclaration> => {
    const predicateNames = collectPredicateParamNames(typeNode);
    const out: ts.ParameterDeclaration[] = [];
    for (let i = 0; i < params.length; i++) {
      const p = params[i]!;
      if (
        ts.isIdentifier(p.name) &&
        p.name.text !== 'this' &&
        !predicateNames.has(p.name.text)
      ) {
        out.push(
          factory.updateParameterDeclaration(
            p,
            p.modifiers,
            p.dotDotDotToken,
            factory.createIdentifier(`__p${i}`),
            p.questionToken,
            p.type,
            p.initializer,
          ),
        );
      } else {
        out.push(p);
      }
    }
    return factory.createNodeArray(out);
  };

  const visitor: ts.Visitor = (node) => {
    if (ts.isFunctionDeclaration(node) && node.parameters.length > 0) {
      const nextParams = normalizeSignatureParams(node.parameters, node.type);
      return ts.visitEachChild(
        factory.updateFunctionDeclaration(
          node,
          node.modifiers,
          node.asteriskToken,
          node.name,
          node.typeParameters,
          nextParams,
          node.type,
          node.body,
        ),
        visitor,
        context,
      );
    }
    if (ts.isMethodDeclaration(node) && node.parameters.length > 0) {
      const nextParams = normalizeSignatureParams(node.parameters, node.type);
      return ts.visitEachChild(
        factory.updateMethodDeclaration(
          node,
          node.modifiers,
          node.asteriskToken,
          node.name,
          node.questionToken,
          node.typeParameters,
          nextParams,
          node.type,
          node.body,
        ),
        visitor,
        context,
      );
    }
    if (ts.isMethodSignature(node) && node.parameters.length > 0) {
      const nextParams = normalizeSignatureParams(node.parameters, node.type);
      return ts.visitEachChild(
        factory.updateMethodSignature(
          node,
          node.modifiers,
          node.name,
          node.questionToken,
          node.typeParameters,
          nextParams,
          node.type,
        ),
        visitor,
        context,
      );
    }
    if (ts.isConstructorDeclaration(node) && node.parameters.length > 0) {
      const nextParams = normalizeSignatureParams(node.parameters, undefined);
      return ts.visitEachChild(
        factory.updateConstructorDeclaration(node, node.modifiers, nextParams, node.body),
        visitor,
        context,
      );
    }
    if (ts.isFunctionTypeNode(node) && node.parameters.length > 0) {
      const nextParams = normalizeSignatureParams(node.parameters, node.type);
      return ts.visitEachChild(
        factory.updateFunctionTypeNode(node, node.typeParameters, nextParams, node.type),
        visitor,
        context,
      );
    }
    if (ts.isConstructorTypeNode(node) && node.parameters.length > 0) {
      const nextParams = normalizeSignatureParams(node.parameters, node.type);
      return ts.visitEachChild(
        factory.updateConstructorTypeNode(node, node.modifiers, node.typeParameters, nextParams, node.type),
        visitor,
        context,
      );
    }
    if (ts.isCallSignatureDeclaration(node) && node.parameters.length > 0) {
      const nextParams = normalizeSignatureParams(node.parameters, node.type);
      return ts.visitEachChild(
        factory.updateCallSignature(node, node.typeParameters, nextParams, node.type),
        visitor,
        context,
      );
    }
    if (ts.isConstructSignatureDeclaration(node) && node.parameters.length > 0) {
      const nextParams = normalizeSignatureParams(node.parameters, node.type);
      return ts.visitEachChild(
        factory.updateConstructSignature(node, node.typeParameters, nextParams, node.type),
        visitor,
        context,
      );
    }
    return ts.visitEachChild(node, visitor, context);
  };

  return (sf) => ts.visitNode(sf, visitor) as ts.SourceFile;
}

function collectPredicateParamNames(typeNode?: ts.TypeNode): Set<string> {
  const names = new Set<string>();
  if (!typeNode) return names;
  const visit = (n: ts.Node): void => {
    if (ts.isTypePredicateNode(n) && ts.isIdentifier(n.parameterName)) {
      names.add(n.parameterName.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(typeNode);
  return names;
}

/**
 * Detects strongly connected components of >= 3 mutually-recursive generic
 * ClassDeclarations in a declaration source file. Returns the union of class
 * names belonging to any such cyclic SCC.
 */
export function findRecursiveGenericClassSccNames(fileName: string, sourceText: string): Set<string> {
  if (!sourceText.includes('class ')) return new Set();
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true);
  const genericClasses = new Map<string, ts.ClassDeclaration>();

  const collect = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name && node.typeParameters && node.typeParameters.length > 0) {
      genericClasses.set(node.name.text, node);
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);

  if (genericClasses.size < 3) return new Set();

  const edges = new Map<string, Set<string>>();
  for (const [name, cls] of genericClasses) {
    const refs = new Set<string>();
    const walk = (n: ts.Node): void => {
      if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName)) {
        const target = n.typeName.text;
        if (target !== name && genericClasses.has(target)) {
          refs.add(target);
        }
      } else if (ts.isExpressionWithTypeArguments(n) && ts.isIdentifier(n.expression)) {
        const target = n.expression.text;
        if (target !== name && genericClasses.has(target)) {
          refs.add(target);
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(cls);
    edges.set(name, refs);
  }

  // Tarjan's SCC algorithm.
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const result = new Set<string>();

  const strongConnect = (v: string): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of edges.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length >= 3) {
        for (const name of scc) result.add(name);
      }
    }
  };

  for (const name of genericClasses.keys()) {
    if (!indices.has(name)) strongConnect(name);
  }

  return result;
}

/**
 * Rewrites bodies of cyclic generic SCC classes into shared nominal placeholder
 * brands so type-checking individual changed member signatures terminates in
 * milliseconds without unbounded structural expansion.
 */
export function stubSccClassBodies(
  fileName: string,
  sourceText: string,
  sccNames: ReadonlySet<string>,
): string {
  if (sccNames.size === 0) return sourceText;
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true);
  const edits: Array<{ start: number; end: number; replacement: string }> = [];

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name && sccNames.has(node.name.text)) {
      const openBracePos = node.members.pos;
      const closeBracePos = node.members.end;
      edits.push({
        start: openBracePos,
        end: closeBracePos,
        replacement: `\n  readonly ["__tb_scc__"]: ${JSON.stringify(node.name.text)};\n`,
      });
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (edits.length === 0) return sourceText;
  edits.sort((a, b) => b.start - a.start);
  let out = sourceText;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  }
  return out;
}
