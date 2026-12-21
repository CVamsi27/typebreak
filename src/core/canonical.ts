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

  let wrapped: string;
  if (isMember) {
    wrapped = `declare class __TB_Wrap__ {\n${raw}\n}`;
  } else if (ts.isEnumMember(node)) {
    wrapped = `declare enum __TB_Wrap__ {\n${raw}\n}`;
  } else if (ts.isVariableDeclaration(node)) {
    const flags = ts.isVariableDeclarationList(node.parent) ? node.parent.flags : 0;
    const kind = flags & ts.NodeFlags.Const ? 'const' : flags & ts.NodeFlags.Let ? 'let' : 'var';
    wrapped = `declare ${kind} ${raw};`;
  } else {
    wrapped = raw;
  }
  const canon = canonicalizeDeclarationText(sf.fileName, wrapped);
  return canon.replace(/\s+/g, ' ').trim();
}

function isEmptyExportDeclaration(stmt: ts.Statement): boolean {
  return (
    ts.isExportDeclaration(stmt) &&
    !stmt.moduleSpecifier &&
    Boolean(stmt.exportClause && ts.isNamedExports(stmt.exportClause) && stmt.exportClause.elements.length === 0)
  );
}

function hasNonEmptyModuleSyntax(sf: ts.SourceFile): boolean {
  for (const stmt of sf.statements) {
    if (isEmptyExportDeclaration(stmt)) continue;
    if (ts.isImportDeclaration(stmt) || ts.isImportEqualsDeclaration(stmt) || ts.isExportAssignment(stmt)) {
      return true;
    }
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.moduleSpecifier) return true;
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause) && stmt.exportClause.elements.length > 0) {
        return true;
      }
      if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause)) return true;
    }
    if (
      ts.canHaveModifiers(stmt) &&
      ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      return true;
    }
  }
  return false;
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
    // A return type is visited while its enclosing function's lexical
    // environment is suspended. Bodyless accessors need only their types
    // visited, without starting another function scope via visitEachChild.
    if (ts.isGetAccessorDeclaration(node) && !node.body) {
      return factory.updateGetAccessorDeclaration(
        node, node.modifiers, node.name, node.parameters, ts.visitNode(node.type, visitor, ts.isTypeNode), undefined,
      );
    }
    if (ts.isSetAccessorDeclaration(node) && !node.body) {
      return factory.updateSetAccessorDeclaration(
        node, node.modifiers, node.name, ts.visitNodes(node.parameters, visitor, ts.isParameter), undefined,
      );
    }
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

  return (sf) => {
    const visited = ts.visitNode(sf, visitor) as ts.SourceFile;
    if (!hasNonEmptyModuleSyntax(visited)) return visited;
    const filtered = visited.statements.filter((s) => !isEmptyExportDeclaration(s));
    if (filtered.length === visited.statements.length) return visited;
    return factory.updateSourceFile(visited, filtered);
  };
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

export interface ProgramSccResult {
  classOrIfaceByFile: Map<string, Set<string>>;
  typeAliasByFile: Map<string, Set<string>>;
}

const MAPPED_TYPE_BUILTINS = new Set(['Omit', 'Pick', 'Partial', 'Required', 'Readonly', 'Record']);

/**
 * Detects cross-file cyclic generic class/interface SCCs (>= 3 members) and
 * polymorphic mapped recursive type aliases across a package side.
 */
export function findProgramRecursiveGenericSccs(
  files: Array<{ fileName: string; text: string }>,
): ProgramSccResult {
  interface GenericDeclNode {
    id: number;
    fileName: string;
    name: string;
    kind: 'class' | 'interface' | 'type';
    node: ts.ClassDeclaration | ts.InterfaceDeclaration | ts.TypeAliasDeclaration;
    typeParamNames: string[];
    hasMapped: boolean;
  }

  const nodes: GenericDeclNode[] = [];
  const byName = new Map<string, number[]>();
  const byFileAndName = new Map<string, number[]>();

  const register = (
    fileName: string,
    kind: GenericDeclNode['kind'],
    node: GenericDeclNode['node'],
  ): void => {
    const name = node.name?.text;
    if (!name || !node.typeParameters || node.typeParameters.length === 0) return;
    const id = nodes.length;
    const hasMapped = kind === 'type' ? containsMappedType((node as ts.TypeAliasDeclaration).type) : false;
    nodes.push({
      id,
      fileName,
      name,
      kind,
      node,
      typeParamNames: node.typeParameters.map((p) => p.name.text),
      hasMapped,
    });
    const list = byName.get(name) ?? [];
    list.push(id);
    byName.set(name, list);
    const fk = `${fileName}\0${name}`;
    const flist = byFileAndName.get(fk) ?? [];
    flist.push(id);
    byFileAndName.set(fk, flist);
  };

  for (const { fileName, text } of files) {
    if (!text.includes('<')) continue;
    if (!text.includes('class ') && !text.includes('interface ') && !text.includes('type ')) continue;
    const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.ESNext, true);
    const collect = (n: ts.Node): void => {
      if (ts.isClassDeclaration(n)) register(fileName, 'class', n);
      else if (ts.isInterfaceDeclaration(n)) register(fileName, 'interface', n);
      else if (ts.isTypeAliasDeclaration(n)) register(fileName, 'type', n);
      ts.forEachChild(n, collect);
    };
    collect(sf);
  }

  const edges: Array<Set<number>> = Array.from({ length: nodes.length }, () => new Set<number>());
  const refSites: Array<Array<{ targetId: number; modified: boolean }>> = Array.from(
    { length: nodes.length },
    () => [],
  );

  for (const decl of nodes) {
    const resolveTargets = (targetName: string): number[] => {
      const sameFile = byFileAndName.get(`${decl.fileName}\0${targetName}`);
      if (sameFile && sameFile.length > 0) return sameFile;
      return byName.get(targetName) ?? [];
    };

    const walk = (n: ts.Node): void => {
      if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName)) {
        const targets = resolveTargets(n.typeName.text);
        if (targets.length > 0) {
          const modified = !areTypeArgsIdenticalToParams(n.typeArguments, decl.typeParamNames);
          for (const tid of targets) {
            if (tid !== decl.id) edges[decl.id]!.add(tid);
            refSites[decl.id]!.push({ targetId: tid, modified });
          }
        }
      } else if (ts.isExpressionWithTypeArguments(n) && ts.isIdentifier(n.expression)) {
        const targets = resolveTargets(n.expression.text);
        if (targets.length > 0) {
          const modified = !areTypeArgsIdenticalToParams(n.typeArguments, decl.typeParamNames);
          for (const tid of targets) {
            if (tid !== decl.id) edges[decl.id]!.add(tid);
            refSites[decl.id]!.push({ targetId: tid, modified });
          }
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(decl.node);
  }

  // Tarjan's SCC algorithm.
  let index = 0;
  const indices = new Int32Array(nodes.length).fill(-1);
  const lowlink = new Int32Array(nodes.length).fill(-1);
  const onStack = new Uint8Array(nodes.length);
  const stack: number[] = [];
  const classOrIfaceByFile = new Map<string, Set<string>>();
  const typeAliasByFile = new Map<string, Set<string>>();

  const addToMap = (map: Map<string, Set<string>>, fileName: string, name: string): void => {
    let set = map.get(fileName);
    if (!set) {
      set = new Set<string>();
      map.set(fileName, set);
    }
    set.add(name);
  };

  const strongConnect = (v: number): void => {
    indices[v] = index;
    lowlink[v] = index;
    index += 1;
    stack.push(v);
    onStack[v] = 1;

    for (const w of edges[v]!) {
      if (indices[w] === -1) {
        strongConnect(w);
        if (lowlink[w]! < lowlink[v]!) lowlink[v] = lowlink[w]!;
      } else if (onStack[w] === 1) {
        if (indices[w]! < lowlink[v]!) lowlink[v] = indices[w]!;
      }
    }

    if (lowlink[v] === indices[v]) {
      const comp: number[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack[w] = 0;
        comp.push(w);
        if (w === v) break;
      }

      if (comp.length >= 3) {
        const ciIds = comp.filter((id) => nodes[id]!.kind !== 'type');
        const hasBigBuilder = ciIds.some((id) => {
          const n = nodes[id]!.node;
          return (ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n)) && n.members.length >= 5;
        });
        if (ciIds.length >= 3 || (ciIds.length >= 1 && hasBigBuilder)) {
          for (const id of ciIds) {
            const n = nodes[id]!;
            addToMap(classOrIfaceByFile, n.fileName, n.name);
          }
        }
      }

      const compSet = new Set(comp);
      if (comp.length < 3) {
        for (const id of comp) {
          const n = nodes[id]!;
          if (n.kind === 'type') continue;
          const decl = n.node;
          if (!(ts.isClassDeclaration(decl) || ts.isInterfaceDeclaration(decl)) || decl.members.length < 10) {
            continue;
          }
          let modifiedRefs = 0;
          for (const site of refSites[id]!) {
            if (compSet.has(site.targetId) && site.modified) modifiedRefs += 1;
          }
          if (modifiedRefs >= 2) {
            addToMap(classOrIfaceByFile, n.fileName, n.name);
          }
        }
      }

      let triggerMappedAlias = false;
      for (const id of comp) {
        const n = nodes[id]!;
        if (n.kind !== 'type' || !n.hasMapped) continue;
        let typeRefCount = 0;
        let hasModifiedRef = false;
        for (const site of refSites[id]!) {
          if (!compSet.has(site.targetId)) continue;
          if (nodes[site.targetId]!.kind !== 'type') continue;
          typeRefCount += 1;
          if (site.modified) hasModifiedRef = true;
        }
        if (typeRefCount >= 2 && hasModifiedRef) {
          triggerMappedAlias = true;
          break;
        }
      }
      if (triggerMappedAlias) {
        for (const id of comp) {
          const n = nodes[id]!;
          if (n.kind === 'type' && n.hasMapped) {
            addToMap(typeAliasByFile, n.fileName, n.name);
          }
        }
      }
    }
  };

  for (let id = 0; id < nodes.length; id++) {
    if (indices[id] === -1) strongConnect(id);
  }

  return { classOrIfaceByFile, typeAliasByFile };
}

function containsMappedType(typeNode: ts.TypeNode): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (ts.isMappedTypeNode(n)) {
      found = true;
      return;
    }
    if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && MAPPED_TYPE_BUILTINS.has(n.typeName.text)) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(typeNode);
  return found;
}

function areTypeArgsIdenticalToParams(
  typeArgs: ts.NodeArray<ts.TypeNode> | undefined,
  paramNames: readonly string[],
): boolean {
  if (!typeArgs || typeArgs.length !== paramNames.length) return false;
  return typeArgs.every(
    (arg, i) =>
      ts.isTypeReferenceNode(arg) &&
      ts.isIdentifier(arg.typeName) &&
      !arg.typeArguments &&
      arg.typeName.text === paramNames[i],
  );
}

/**
 * Rewrites bodies (and heritage clauses) of cyclic generic SCC classes/interfaces
 * and polymorphic mapped recursive type aliases into shared nominal placeholder
 * brands so type-checking individual changed member signatures terminates quickly
 * without unbounded structural expansion.
 */
export function stubSccDeclarations(
  fileName: string,
  sourceText: string,
  classOrIfaceNames: ReadonlySet<string>,
  typeAliasNames: ReadonlySet<string>,
): string {
  if (classOrIfaceNames.size === 0 && typeAliasNames.size === 0) return sourceText;
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.ESNext, true);
  const edits: Array<{ start: number; end: number; replacement: string }> = [];

  const visit = (node: ts.Node): void => {
    if (
      (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) &&
      node.name &&
      classOrIfaceNames.has(node.name.text)
    ) {
      const start =
        node.heritageClauses && node.heritageClauses.length > 0
          ? node.heritageClauses[0]!.getStart(sf)
          : sourceText.lastIndexOf('{', node.members.pos);
      if (start >= 0) {
        const tpNames = node.typeParameters?.map((p) => p.name.text) ?? [];
        const argsLine = tpNames.length
          ? `\n  readonly ["__tb_scc_args__"]?: [${tpNames.join(', ')}];`
          : '';
        edits.push({
          start,
          end: node.end,
          replacement: `{\n  readonly ["__tb_scc__"]: ${JSON.stringify(node.name.text)};${argsLine}\n}`,
        });
      }
      return;
    }
    if (ts.isTypeAliasDeclaration(node) && typeAliasNames.has(node.name.text)) {
      const tpNames = node.typeParameters?.map((p) => p.name.text) ?? [];
      const argsPart = tpNames.length
        ? ` readonly ["__tb_scc_args__"]?: [${tpNames.join(', ')}];`
        : '';
      edits.push({
        start: node.type.getStart(sf),
        end: node.type.getEnd(),
        replacement: `{ readonly ["__tb_scc__"]: ${JSON.stringify(node.name.text)};${argsPart} }`,
      });
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (edits.length === 0) return sourceText;
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let out = sourceText;
  let lastStart = out.length + 1;
  for (const e of edits) {
    if (e.end > lastStart) continue;
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
    lastStart = e.start;
  }
  return out;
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
  return stubSccDeclarations(fileName, sourceText, sccNames, new Set());
}
