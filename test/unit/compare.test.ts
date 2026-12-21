import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { checkPackages } from '../../src/core/check.js';

const temps: string[] = [];

function makePkgPair(
  baseFiles: Record<string, string>,
  candFiles: Record<string, string>,
  baseVer = '1.0.0',
  candVer = '1.0.0',
) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'typebreak-cmp-'));
  temps.push(root);
  const baseDir = path.join(root, 'base');
  const candDir = path.join(root, 'cand');
  writeTree(baseDir, {
    'package.json': JSON.stringify({ name: 'sample-lib', version: baseVer, types: './dist/index.d.ts' }),
    ...baseFiles,
  });
  writeTree(candDir, {
    'package.json': JSON.stringify({ name: 'sample-lib', version: candVer, types: './dist/index.d.ts' }),
    ...candFiles,
  });
  return { baseDir, candDir };
}

function writeTree(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function runDiff(baseDts: string, candDts: string) {
  const { baseDir, candDir } = makePkgPair(
    { 'dist/index.d.ts': baseDts },
    { 'dist/index.d.ts': candDts },
  );
  return checkPackages(baseDir, candDir, baseDir, candDir);
}

function compileProof(proof: string, baseline: string, candidate: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'typebreak-proof-'));
  temps.push(dir);
  writeTree(dir, {
    'node_modules/typebreak-baseline/index.d.ts': baseline,
    'node_modules/sample-lib/index.d.ts': candidate,
    'consumer.ts': proof,
  });
  const program = ts.createProgram([path.join(dir, 'consumer.ts')], {
    module: ts.ModuleKind.NodeNext, noEmit: true, strict: true, skipLibCheck: true, types: [],
  });
  return ts.getPreEmitDiagnostics(program).map(d => d.code);
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('compiler-backed comparison matrix', () => {
  it('keeps removed exports and manifest findings when the compiler exhausts its heap', () => {
    const pair = makePkgPair(
      { 'dist/index.d.ts': 'export declare const oldName: number; export type Id = string;',
        'package.json': JSON.stringify({ name: 'sample-lib', types: './dist/index.d.ts', bin: { cli: './cli.js' } }) },
      { 'dist/index.d.ts': 'export declare const newName: number; export type Id = number;' },
    );
    const result = checkPackages(pair.baseDir, pair.candDir, 'old', 'new', { expect: 'major' }, 'memory-fallback');
    expect(result.incomplete).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.changes.map(c => c.code).sort()).toEqual(['export/added', 'export/removed', 'manifest/bin-removed']);
    expect(result.warnings[0]).toMatch(/memory/i);
  });

  it('does not pass an unchanged package when only the export list was checked', () => {
    const pkg = { 'dist/index.d.ts': 'export type A = string;' };
    const pair = makePkgPair(pkg, pkg);
    const result = checkPackages(pair.baseDir, pair.candDir, 'old', 'new', {}, 'memory-fallback');
    expect(result.ok).toBe(false);
    expect(result.incomplete).toBe(true);
    expect(result.stats.exportsCompared).toBe(1);
  });

  it('reports incompatible generic types inside a namespace', () => {
    const src = (type: string) =>
      `export declare namespace Models { export type Box<T> = { value: T; tag: ${type} }; }`;
    const result = runDiff(src('number'), src('string'));
    expect(result.changes).toContainEqual(expect.objectContaining({ symbol: 'Models.Box', severity: 'major' }));
    const proof = result.changes.find(change => change.symbol === 'Models.Box')!.proof!;
    expect(compileProof(proof, src('number'), src('number'))).toEqual([]);
    expect(compileProof(proof, src('number'), src('string'))).toEqual([2322]);
  });

  it.each([
    ['parse', 'export declare function parse(x: number): string;', 'export declare function parse(x: string): string;'],
    ['plugins.Item', 'export declare namespace plugins { type Item = string; }',
      'export declare namespace plugins { type Item = "known"; }'],
    ['Code', 'export type Code = "one";', 'export type Code = "one" | "two";'],
    ['export=', 'declare const api: { run(): number }; export = api;',
      'declare const api: { run(): string }; export = api;'],
    ['default', 'export default class C { constructor(x: string); }',
      'export default class C { constructor(x: number); }'],
  ])('compiles the baseline and demonstrates the assignment failure for %s', (symbol, base, candidate) => {
    const change = runDiff(base, candidate).changes.find(c => c.symbol === symbol && c.severity === 'major');
    expect(change?.proof).toBeDefined();
    expect(compileProof(change!.proof!, base, base)).toEqual([]);
    expect(compileProof(change!.proof!, base, candidate)).toEqual([2322]);
  });

  it.each([
    ['Settings', 'export interface Settings<T> { value: T; }', 'export {};'],
    ['plugins.Chart.stop',
      'export declare namespace plugins { namespace Chart { function stop(): void; const id: string; } }',
      'export declare namespace plugins { namespace Chart { const id: string; } }'],
    ['Models.Box',
      'export declare namespace Models { type Box<T> = { value: T }; type Id = string; }',
      'export declare namespace Models { type Id = string; }'],
  ])('produces a usable removal example for %s', (symbol, base, candidate) => {
    const result = runDiff(base, candidate);
    const proof = result.changes.find(change => change.symbol === symbol)!.proof!;
    expect(compileProof(proof, base, base)).toEqual([]);
    expect(compileProof(proof, base, candidate)).toHaveLength(1);
  });

  it('checks getters and setters nested in a method return type', () => {
    const source = (type: string) =>
      `export declare class Client { open(id: string): { get value(): ${type}; set value(next: ${type}); }; }`;
    const result = runDiff(source('string'), source('number'));
    expect(result.changes).toContainEqual(expect.objectContaining({ severity: 'major', symbol: 'Client' }));
  });

  it('ignores argument renames inside accessors returned by a function', () => {
    const source = (name: string) =>
      `export declare function store(): { get read(): (${name}: string) => number; set write(fn: (${name}: string) => void); };`;
    expect(runDiff(source('a'), source('b')).changes).toEqual([]);
  });

  describe('breaking changes (MAJOR)', () => {
    it('finds removals behind a versioned types condition even when the fallback sorts first', () => {
      const common = {
        'package.json': JSON.stringify({
          name: 'sample-lib',
          exports: { './utils': { 'types@>=5.5': './utils.d.ts', types: './legacy.d.ts' } },
        }),
        'legacy.d.ts': 'declare const unsupported: never;',
      };
      const { baseDir, candDir } = makePkgPair(
        { ...common, 'utils.d.ts': 'export declare const removed: number;' },
        { ...common, 'utils.d.ts': 'export {};' },
      );
      const result = checkPackages(baseDir, candDir, baseDir, candDir);
      expect(result.changes).toContainEqual(expect.objectContaining({
        code: 'export/removed', symbol: 'removed', subpath: './utils',
      }));
      expect(result.warnings).toEqual([]);
    });

    it('catches removed export with consumer import proof', () => {
      const res = runDiff(
        'export declare function greet(name: string): string;\nexport declare const keep: number;\n',
        'export declare const keep: number;\n',
      );
      expect(res.recommendedBump).toBe('major');
      expect(res.changes.find((c) => c.code === 'export/removed')?.symbol).toBe('greet');
      expect(res.changes[0]?.proof).toContain('import { greet }');
    });

    it('catches narrowed parameter and added required parameter', () => {
      const narrowed = runDiff(
        'export declare function parse(input: string | number): string;\n',
        'export declare function parse(input: string): string;\n',
      );
      expect(narrowed.recommendedBump).toBe('major');
      expect(narrowed.changes[0]?.code).toBe('value/incompatible-change');

      const addedReq = runDiff(
        'export declare function connect(url: string): void;\n',
        'export declare function connect(url: string, timeout: number): void;\n',
      );
      expect(addedReq.recommendedBump).toBe('major');
    });

    it('catches widened return and removed return property', () => {
      const widened = runDiff(
        'export declare function getId(): string;\n',
        'export declare function getId(): string | null;\n',
      );
      expect(widened.recommendedBump).toBe('major');

      const removedProp = runDiff(
        'export declare function getUser(): { id: string; email: string };\n',
        'export declare function getUser(): { id: string };\n',
      );
      expect(removedProp.recommendedBump).toBe('major');
    });

    it('catches added required property on exported interface and narrowed union', () => {
      const addedReq = runDiff(
        'export interface Config { host: string; }\n',
        'export interface Config { host: string; port: number; }\n',
      );
      expect(addedReq.recommendedBump).toBe('major');
      expect(addedReq.changes[0]?.code).toBe('type/input-incompatible');

      const narrowedUnion = runDiff(
        'export type Mode = "fast" | "safe";\n',
        'export type Mode = "fast";\n',
      );
      expect(narrowedUnion.recommendedBump).toBe('major');
      expect(narrowedUnion.changes[0]?.code).toBe('type/input-incompatible');
    });

    it('catches class visibility narrowing, protected member removal, and abstract change', () => {
      const toProtected = runDiff(
        'export declare class Client { public send(): void; }\n',
        'export declare class Client { protected send(): void; }\n',
      );
      expect(toProtected.recommendedBump).toBe('major');

      const removedProtected = runDiff(
        'export declare class Base { protected hook(): void; }\n',
        'export declare class Base { }\n',
      );
      expect(removedProtected.recommendedBump).toBe('major');

      const becameAbstract = runDiff(
        'export declare class Service { run(): void; }\n',
        'export declare abstract class Service { run(): void; }\n',
      );
      expect(becameAbstract.recommendedBump).toBe('major');
      expect(becameAbstract.changes.some((c) => c.code === 'class/became-abstract')).toBe(true);
    });

    it('catches enum member removal, value change, and const enum flip', () => {
      const removed = runDiff(
        'export declare enum Status { Open = 1, Closed = 2 }\n',
        'export declare enum Status { Open = 1 }\n',
      );
      expect(removed.recommendedBump).toBe('major');
      expect(removed.changes.some((c) => c.code === 'enum/member-removed')).toBe(true);

      const changedVal = runDiff(
        'export declare enum Status { Open = "open", Closed = "closed" }\n',
        'export declare enum Status { Open = "opened", Closed = "closed" }\n',
      );
      expect(changedVal.recommendedBump).toBe('major');
      expect(changedVal.changes.some((c) => c.code === 'enum/value-changed')).toBe(true);

      const constFlip = runDiff(
        'export declare enum Flags { A = 1 }\n',
        'export declare const enum Flags { A = 1 }\n',
      );
      expect(constFlip.recommendedBump).toBe('major');
      expect(constFlip.changes.some((c) => c.code === 'enum/const-changed')).toBe(true);
    });

    it('catches generic required type param addition and constraint tightening', () => {
      const reqParam = runDiff(
        'export interface Box<T> { value: T; }\n',
        'export interface Box<T, U> { value: T; meta: U; }\n',
      );
      expect(reqParam.recommendedBump).toBe('major');
      expect(reqParam.changes[0]?.code).toBe('type/required-type-param-added');

      const tighter = runDiff(
        'export interface Box<T extends string | number> { value: T; }\n',
        'export interface Box<T extends string> { value: T; }\n',
      );
      expect(tighter.recommendedBump).toBe('major');
      expect(tighter.changes[0]?.code).toBe('type/type-param-constraint-tightened');
    });

    it('catches overload removal and value-to-type downgrade', () => {
      const overloadRemoved = runDiff(
        'export declare function fmt(x: string): string;\nexport declare function fmt(x: number): string;\n',
        'export declare function fmt(x: string): string;\n',
      );
      expect(overloadRemoved.recommendedBump).toBe('major');

      const downgrade = runDiff(
        'export declare const Foo: { a: number };\nexport interface Foo { a: number; }\n',
        'export interface Foo { a: number; }\n',
      );
      expect(downgrade.recommendedBump).toBe('major');
      expect(downgrade.changes[0]?.code).toBe('export/value-removed');
    });
  });

  describe('compatible additions (MINOR)', () => {
    it('detects added exports, widened params, optional params, narrowed returns, and optional props', () => {
      const res = runDiff(
        [
          'export declare function f(a: string): string | number;',
          'export interface Opts { a: string; }',
          'export interface Box<T> { value: T; }',
          'export declare enum Role { Admin = "admin" }',
          'export declare class Store { get(id: string): string; }',
        ].join('\n'),
        [
          'export declare function f(a: string | number, b?: boolean): string;',
          'export declare function added(): void;',
          'export interface Opts { a: string; timeout?: number; }',
          'export interface Box<T, U = string> { value: T; extra?: U; }',
          'export declare enum Role { Admin = "admin", Member = "member" }',
          'export declare class Store { get(id: string): string; clear(): void; }',
        ].join('\n'),
      );
      expect(res.recommendedBump).toBe('minor');
      expect(res.stats.majorCount).toBe(0);
      expect(res.changes.some((c) => c.code === 'export/added' && c.symbol === 'added')).toBe(true);
      expect(res.changes.some((c) => c.code === 'type/optional-property-added' && c.symbol === 'Opts.timeout')).toBe(true);
      expect(res.changes.some((c) => c.code === 'type/optional-type-param-added')).toBe(true);
      expect(res.changes.some((c) => c.code === 'enum/member-added' && c.symbol === 'Role.Member')).toBe(true);
    });
  });

  describe('zero false positives on equivalent refactors', () => {
    it('reports NONE for type vs interface refactor, private/#private/protected classes, enums, and unique symbols', () => {
      const res = runDiff(
        [
          '/** Old doc */',
          'export type User = { readonly id: string; name: string };',
          'export declare class Widget {',
          '  private secret: string;',
          '  #internal: number;',
          '  protected render(): void;',
          '  public size: number;',
          '}',
          'export declare enum Color { Red = "red", Blue = "blue" }',
          'export declare function paint(c: Color): Color;',
          'export declare const TOKEN: unique symbol;',
          'export interface Tagged { [TOKEN]: true; label: string; }',
        ].join('\n'),
        [
          '/** New doc */',
          'export interface User { readonly id: string; name: string; }',
          'export declare class Widget {',
          '  private secret: string;',
          '  #internal: number;',
          '  protected render(): void;',
          '  public size: number;',
          '}',
          'export declare enum Color { Red = "red", Blue = "blue" }',
          'export declare function paint(c: Color): Color;',
          'export declare const TOKEN: unique symbol;',
          'export interface Tagged { [TOKEN]: true; label: string; }',
        ].join('\n'),
      );
      expect(res.changes).toEqual([]);
      expect(res.recommendedBump).toBe('none');
      expect(res.ok).toBe(true);
    });

    it('reports NONE when re-export moves to an internal helper declaration file', () => {
      const { baseDir, candDir } = makePkgPair(
        { 'dist/index.d.ts': 'export declare function add(a: number, b: number): number;\n' },
        {
          'dist/index.d.ts': 'export { add } from "./internal.js";\n',
          'dist/internal.d.ts': 'export declare function add(a: number, b: number): number;\n',
        },
      );
      const res = checkPackages(baseDir, candDir, baseDir, candDir);
      expect(res.changes).toEqual([]);
      expect(res.recommendedBump).toBe('none');
    });

    it('reports NONE for parameter-only rename and comments', () => {
      const res = runDiff(
        '/** old doc */\nexport declare function custom<T>(check?: (data: any) => any, params?: string): T;\n',
        '/** new doc */\nexport declare function custom<T>(check?: (value: any) => any, _params?: string): T;\n',
      );
      expect(res.changes).toEqual([]);
      expect(res.recommendedBump).toBe('none');
    });
  });

  describe('namespace re-exports and cyclic generic class SCCs', () => {
    it('decomposes namespace re-exports and catches removed member without monolithic check', () => {
      const { baseDir, candDir } = makePkgPair(
        {
          'dist/index.d.ts': 'import * as ns from "./ns.js";\nexport { ns };\nexport default ns;\n',
          'dist/ns.d.ts': 'export declare function a(): string;\nexport declare function b(): number;\n',
        },
        {
          'dist/index.d.ts': 'import * as ns from "./ns.js";\nexport { ns };\nexport default ns;\n',
          'dist/ns.d.ts': 'export declare function a(): string;\n',
        },
      );
      const res = checkPackages(baseDir, candDir, baseDir, candDir);
      expect(res.recommendedBump).toBe('major');
      expect(res.changes.some((c) => c.code === 'export/removed' && c.symbol.endsWith('.b'))).toBe(true);
    });

    it('handles a 4-class mutually-recursive generic class SCC fast (none, major, minor)', () => {
      const clique = (extraMethod = '', paramName = 'val', dropParse = false) => `
export declare class Base<T> {
  ${dropParse ? '' : `parse(${paramName}: unknown): T;`}
  optional(): Opt<T>;
  array(): Arr<T>;
  pipe<U>(next: Pipe<T, U>): Pipe<T, U>;
  ${extraMethod}
}
export declare class Opt<T> extends Base<T | undefined> {
  unwrap(): Base<T>;
}
export declare class Arr<T> extends Base<T[]> {
  element(): Base<T>;
}
export declare class Pipe<A, B> extends Base<B> {
  inSchema(): Base<A>;
  outSchema(): Base<B>;
}
`;
      const same = runDiff(clique('', 'val'), clique('', '_input'));
      expect(same.changes).toEqual([]);
      expect(same.recommendedBump).toBe('none');

      const removed = runDiff(clique(), clique('', 'val', true));
      expect(removed.recommendedBump).toBe('major');
      expect(removed.changes.some((c) => c.code === 'class/member-removed' && c.symbol === 'Base.parse')).toBe(true);

      const added = runDiff(clique(), clique('describe(text: string): this;'));
      expect(added.recommendedBump).toBe('minor');
      expect(added.changes.some((c) => c.code === 'class/member-added' && c.symbol === 'Base.describe')).toBe(true);
    });
  });

  describe('field-check regressions', () => {
    it('distinguishes unresolved imports from a changed member in a recursive class', () => {
      const source = (module: string, tag: string) => `
        export declare class A<T> { next(): B<T>; load(): import("${module}").Response; tag(): ${tag}; }
        export declare class B<T> { next(): C<T>; }
        export declare class C<T> { next(): A<T>; }
      `;
      const result = runDiff(source('external-one', 'number'), source('external-two', 'string'));
      expect(result.changes.filter(c => c.severity === 'major').map(c => c.symbol)).toEqual(['A.tag']);
      expect(result.warnings.join(' ')).toContain('external-two');
    });

    it('checks ambient class members without trying to import the script as a module', () => {
      const source = (params: string) => `
        declare module "sample-lib" {
          export class A<T> { next(): B<T>; send(${params}): void; }
          export class B<T> { next(): C<T>; }
          export class C<T> { next(): A<T>; }
        }
      `;
      const result = runDiff(source(''), source('extra?: string'));
      expect(result.changes.filter(c => c.severity === 'major')).toEqual([]);
    });

    it('preserves qualified-name generic constraints through diagnoseBatch', () => {
      const dispatcherBase = `export declare class Dispatcher {\n  dispatch(): boolean;\n}\n`;
      const dispatcherMinor = `export declare class Dispatcher {\n  dispatch(): boolean;\n  ping?(): void;\n}\n`;
      const mockAgent = (getRet: string) => `
import { Dispatcher } from './dispatcher.js';
export declare namespace MockAgent {
  export interface Options { connections?: number; }
}
export declare class MockAgent<T extends MockAgent.Options = MockAgent.Options> extends Dispatcher {
  constructor(opts?: T);
  get(origin: string): ${getRet};
}
`;
      const entry = `export { Dispatcher } from './dispatcher.js';\nexport { MockAgent } from './mock-agent.js';\n`;

      const minorPair = makePkgPair(
        { 'dist/index.d.ts': entry, 'dist/dispatcher.d.ts': dispatcherBase, 'dist/mock-agent.d.ts': mockAgent('void') },
        { 'dist/index.d.ts': entry, 'dist/dispatcher.d.ts': dispatcherMinor, 'dist/mock-agent.d.ts': mockAgent('void') },
      );
      const minorRes = checkPackages(minorPair.baseDir, minorPair.candDir, minorPair.baseDir, minorPair.candDir);
      expect(minorRes.recommendedBump).toBe('minor');
      expect(minorRes.changes.filter((c) => c.severity === 'major')).toEqual([]);
      expect(minorRes.changes.some((c) => c.symbol === 'MockAgent')).toBe(false);

      const majorPair = makePkgPair(
        { 'dist/index.d.ts': entry, 'dist/dispatcher.d.ts': dispatcherBase, 'dist/mock-agent.d.ts': mockAgent('void') },
        { 'dist/index.d.ts': entry, 'dist/dispatcher.d.ts': dispatcherMinor, 'dist/mock-agent.d.ts': mockAgent('number') },
      );
      const majorRes = checkPackages(majorPair.baseDir, majorPair.candDir, majorPair.baseDir, majorPair.candDir);
      expect(majorRes.recommendedBump).toBe('major');
      expect(majorRes.changes.some((c) => c.severity === 'major' && c.symbol === 'MockAgent')).toBe(true);
    });

    it('rewrites exported sibling constraints with dependent type parameters', () => {
      const makeSrc = (pluginField: string, sibling: string) => `
export interface OrgOptions { slug?: string; }
export type OrgPlugin<O extends OrgOptions = OrgOptions, K extends keyof O = keyof O> = {
  opts: O;
  key: K;
  ${pluginField}
};
export declare function sibling(): ${sibling};
`;
      const unchanged = runDiff(makeSrc('ok: boolean;', 'string'), makeSrc('ok: boolean;', 'string | number'));
      expect(unchanged.changes.some((c) => c.symbol === 'OrgPlugin')).toBe(false);

      const breaking = runDiff(makeSrc('ok: boolean;', 'string'), makeSrc('ok: string;', 'string | number'));
      expect(breaking.recommendedBump).toBe('major');
      expect(breaking.changes.some((c) => c.severity === 'major' && c.symbol === 'OrgPlugin')).toBe(true);
    });

    it('substitutes unexported internal constraints instead of failing TS2344', () => {
      const makeSrc = (wrappedBody: string, sibling: string) => `
interface InternalOpts { flag: boolean; }
export type Wrapped<T extends InternalOpts> = { val: T; ${wrappedBody} };
export declare function sibling(): ${sibling};
`;
      const unchanged = runDiff(makeSrc('ok: boolean;', 'string'), makeSrc('ok: boolean;', 'string | number'));
      expect(unchanged.changes.some((c) => c.symbol === 'Wrapped')).toBe(false);

      const breaking = runDiff(makeSrc('ok: boolean;', 'string'), makeSrc('', 'string | number'));
      expect(breaking.recommendedBump).toBe('major');
      expect(breaking.changes.some((c) => c.severity === 'major' && c.symbol === 'Wrapped')).toBe(true);
    });

    it('compares ambient declare module entrypoints (script .d.ts)', () => {
      const unchanged = runDiff(
        `declare module 'sample-lib' {\n  export function ping(): string;\n}\n`,
        `declare module 'sample-lib' {\n  export function ping(): string;\n}\n`,
      );
      expect(unchanged.stats.entrypointsCompared).toBe(1);
      expect(unchanged.stats.exportsCompared).toBe(1);
      expect(unchanged.changes).toEqual([]);
      expect(unchanged.recommendedBump).toBe('none');

      const breaking = runDiff(
        `declare module 'sample-lib' {\n  export function ping(): string;\n}\n`,
        `declare module 'sample-lib' {\n  export function ping(x: number): string;\n}\n`,
      );
      expect(breaking.stats.entrypointsCompared).toBe(1);
      expect(breaking.recommendedBump).toBe('major');
    });

    it('shares untouched relative subtrees while catching changes in modified files', () => {
      const { baseDir, candDir } = makePkgPair(
        {
          'dist/index.d.ts': 'export { stable } from "./shared.js";\nexport { changed } from "./mod.js";\n',
          'dist/shared.d.ts': 'export interface BigShared { a: string; b: number; }\nexport declare function stable(x: BigShared): BigShared;\n',
          'dist/mod.d.ts': 'export declare function changed(a: string): string;\n',
        },
        {
          'dist/index.d.ts': 'export { stable } from "./shared.js";\nexport { changed } from "./mod.js";\n',
          'dist/shared.d.ts': 'export interface BigShared { a: string; b: number; }\nexport declare function stable(x: BigShared): BigShared;\n',
          'dist/mod.d.ts': 'export declare function changed(a: number): string;\n',
        },
      );
      const res = checkPackages(baseDir, candDir, baseDir, candDir);
      expect(res.recommendedBump).toBe('major');
      expect(res.changes.length).toBe(1);
      expect(res.changes[0]?.symbol).toBe('changed');
    });
  });
});

describe('declaration dependency and export regressions', () => {
  it.each([
    ['self import', 'export declare function read(): import("sample-lib/dist/model").Model;'],
    ['import type expression', 'export declare function read(): import("./model.js").Model;'],
    ['import equals', 'import M = require("./model.js"); export declare function read(): M.Model;'],
    ['explicit declaration', 'export type { Model } from "./model.d.ts";'],
  ])('detects a changed dependency reached through %s', (_kind, source) => {
    const files = (type: string) => ({
      'dist/index.d.ts': source,
      'dist/model.d.ts': 'export interface Model { id: ' + type + ' }',
    });
    const { baseDir, candDir } = makePkgPair(files('string'), files('number'));
    const res = checkPackages(baseDir, candDir, 'base', 'candidate');
    expect(res.stats.majorCount).toBeGreaterThan(0);
  });

  it('tracks the .mjs target when a sibling .d.ts also exists', () => {
    const files = (type: string) => ({
      'dist/index.d.ts': 'export { read } from "./impl.mjs";',
      'dist/impl.d.ts': 'export declare function read(): string;',
      'dist/impl.d.mts': 'export declare function read(): ' + type + ';',
    });
    const { baseDir, candDir } = makePkgPair(files('string'), files('number'));
    expect(checkPackages(baseDir, candDir, 'base', 'candidate').recommendedBump).toBe('major');
  });

  it.each(['export type { Client }', 'export { type Client }'])('detects a lost runtime export via %s', (clause) => {
    const files = (prefix: string) => ({
      'dist/index.d.ts': prefix + ' from "./client.js";',
      'dist/client.d.ts': 'export declare class Client { send(): void; }',
    });
    const { baseDir, candDir } = makePkgPair(files('export { Client }'), files(clause));
    const res = checkPackages(baseDir, candDir, 'base', 'candidate');
    expect(res.changes).toContainEqual(expect.objectContaining({ symbol: 'Client', code: 'export/value-removed' }));
  });

  it('preserves late enum and class changes in a large declaration bundle', () => {
    const bundle = Array.from({ length: 600 }, (_, i) => 'export declare const item' + i + ': number;').join('\n');
    const res = runDiff(
      bundle + '\nexport declare enum E { A, B }\nexport declare class C {}',
      bundle + '\nexport declare enum E { A }\nexport declare abstract class C {}',
    );
    expect(res.stats.exportsCompared).toBe(602);
    expect(res.changes.map(c => c.code)).toEqual(expect.arrayContaining(['enum/member-removed', 'class/became-abstract']));
  });
});

describe('wave 2 hardening regressions', () => {
  it('ignores redundant trailing export {} when other module syntax is present', () => {
    const { baseDir, candDir } = makePkgPair(
      { 'dist/index.d.ts': 'export declare function ping(x: string): string;\n' },
      { 'dist/index.d.ts': 'export declare function ping(x: string): string;\nexport {};\n' },
    );
    const res = checkPackages(baseDir, candDir, baseDir, candDir);
    expect(res.recommendedBump).toBe('none');
    expect(res.changes).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it('compares CommonJS export = packages', () => {
    const same = runDiff(
      'declare const colors: { red: (s: string) => string };\nexport = colors;\n',
      'declare const colors: { red: (s: string) => string };\nexport = colors;\n',
    );
    expect(same.stats.exportsCompared).toBe(1);
    expect(same.recommendedBump).toBe('none');
    expect(same.changes).toEqual([]);

    const breaking = runDiff(
      'declare const colors: { red: (s: string) => string; blue: (s: string) => string };\nexport = colors;\n',
      'declare const colors: { red: (s: string) => string };\nexport = colors;\n',
    );
    expect(breaking.stats.exportsCompared).toBe(1);
    expect(breaking.recommendedBump).toBe('major');
    expect(breaking.changes.some((c) => c.severity === 'major' && c.symbol === 'export=')).toBe(true);
    expect(breaking.changes[0]?.proof).toContain('require(');
  });

  it('skips unchanged sibling exports, still catches transitive helper breaks, and groups missing-external warnings', () => {
    const helperPair = makePkgPair(
      {
        'dist/index.d.ts': [
          'import type { Helper } from "./helper.js";',
          'export declare function stable(a: string): string;',
          'export declare function usesHelper(h: Helper): void;',
        ].join('\n'),
        'dist/helper.d.ts': 'export interface Helper { id: string; }\n',
      },
      {
        'dist/index.d.ts': [
          'import type { Helper } from "./helper.js";',
          'export declare function stable(a: string): string;',
          'export declare function usesHelper(h: Helper): void;',
        ].join('\n'),
        'dist/helper.d.ts': 'export interface Helper { id: number; }\n',
      },
    );
    const unchangedAndChanged = checkPackages(helperPair.baseDir, helperPair.candDir, 'b', 'c');
    expect(unchangedAndChanged.recommendedBump).toBe('major');
    expect(unchangedAndChanged.changes.map((c) => c.symbol)).toEqual(['usesHelper']);

    const unchangedMissingExt = runDiff(
      [
        'import { FC } from "missing-react-pkg";',
        'export declare const IconA: FC;',
        'export declare const changed: string;',
      ].join('\n'),
      [
        'import { FC } from "missing-react-pkg";',
        'export declare const IconA: FC;',
        'export declare const changed: number;',
      ].join('\n'),
    );
    expect(unchangedMissingExt.recommendedBump).toBe('major');
    expect(unchangedMissingExt.changes.map((c) => c.symbol)).toEqual(['changed']);
    expect(unchangedMissingExt.warnings).toEqual([]);

    const manyMissing = Array.from({ length: 8 }, (_, i) => `export declare const icon${i}: FC;`).join('\n');
    const manyChanged = Array.from({ length: 8 }, (_, i) => `export declare const icon${i}: FC; // v2\nexport declare const tag${i}: string;`).join('\n');
    const groupedWarn = runDiff(
      `import { FC } from "missing-react-pkg";\n${manyMissing.replace(/icon(\d+): FC;/g, 'icon$1: FC & { v: 1 };')}`,
      `import { FC } from "missing-react-pkg";\n${manyChanged.replace(/icon(\d+): FC;/g, 'icon$1: FC & { v: 2 };')}`,
    );
    expect(groupedWarn.warnings.some((w) => w.includes('Skipped 8 value comparison(s)'))).toBe(true);
    expect(groupedWarn.warnings.some((w) => w.includes('missing-react-pkg'))).toBe(true);
  });

  it('avoids false positives on unchanged ambient generic conditional types when another export changes', () => {
    const mk = (extra: string) => `
declare module 'sample-lib' {
  export type IsUnknown<T> = unknown extends T ? (keyof T extends never ? true : false) : false;
  export type AddThis<T, U> = { [K in keyof T]: T[K] extends (...a: infer A) => infer R ? IsUnknown<T[K]> extends true ? (this: U, ...a: A) => R : T[K] : T[K] };
  export declare const version: ${extra};
}
`;
    const res = runDiff(mk('1'), mk('2'));
    expect(res.recommendedBump).toBe('major');
    expect(res.changes.filter((c) => c.severity === 'major').map((c) => c.symbol)).toEqual(['version']);
  });

  it('handles cross-file 3-interface cyclic generic SCC including heritage clauses', () => {
    const makeFiles = (opts: { dropBase?: boolean; dropMethod?: boolean; addMethod?: boolean; breakSig?: boolean }) => ({
      'dist/index.d.ts': 'export * from "./a.js";\nexport * from "./b.js";\nexport * from "./c.js";\nexport * from "./base.js";\n',
      'dist/base.d.ts': 'export interface BaseRoot<T> { root(): T; }\n',
      'dist/a.d.ts': `import type { BaseRoot } from "./base.js";\nimport type { NodeB } from "./b.js";\nexport interface NodeA<T> ${opts.dropBase ? '' : 'extends BaseRoot<T>'} {\n  ${opts.dropMethod ? '' : `next(${opts.breakSig ? 'x: number' : 'x: string'}): NodeB<T>;`}\n  ${opts.addMethod ? 'extra(): void;' : ''}\n}\n`,
      'dist/b.d.ts': 'import type { NodeC } from "./c.js";\nexport interface NodeB<T> { next(): NodeC<T>; }\n',
      'dist/c.d.ts': 'import type { NodeA } from "./a.js";\nexport interface NodeC<T> { back(): NodeA<T>; }\n',
    });

    const unchanged = makePkgPair(makeFiles({}), makeFiles({}));
    expect(checkPackages(unchanged.baseDir, unchanged.candDir, 'b', 'c').recommendedBump).toBe('none');

    const dropBase = makePkgPair(makeFiles({}), makeFiles({ dropBase: true }));
    expect(checkPackages(dropBase.baseDir, dropBase.candDir, 'b', 'c').recommendedBump).toBe('major');

    const dropMethod = makePkgPair(makeFiles({}), makeFiles({ dropMethod: true }));
    const dropRes = checkPackages(dropMethod.baseDir, dropMethod.candDir, 'b', 'c');
    expect(dropRes.recommendedBump).toBe('major');
    expect(dropRes.changes.some((c) => c.symbol === 'NodeA.next')).toBe(true);

    const breakSig = makePkgPair(makeFiles({}), makeFiles({ breakSig: true }));
    const sigRes = checkPackages(breakSig.baseDir, breakSig.candDir, 'b', 'c');
    expect(sigRes.recommendedBump).toBe('major');
    expect(sigRes.changes.some((c) => c.symbol === 'NodeA.next')).toBe(true);
  });

  it('handles polymorphic recursive mapped type alias without OOM', () => {
    const mk = (optSig: string) => `
export type Chainable<P, Omitted extends string = never> = P & Omit<{
  optional(${optSig}): Chainable<P, Omitted | 'optional'>;
  select(): Chainable<P, Omitted | 'select'>;
  and(): Chainable<P, Omitted | 'and'>;
}, Omitted>;
export declare function start<P>(x: P): Chainable<P>;
`;
    const same = runDiff(mk(''), mk(''));
    expect(same.recommendedBump).toBe('none');
    expect(same.changes).toEqual([]);

    const breaking = runDiff(mk(''), mk('requiredFlag: boolean'));
    expect(breaking.recommendedBump).toBe('major');
    expect(breaking.changes.some((c) => c.severity === 'major' && c.symbol === 'Chainable')).toBe(true);
  });

  it('chunks diagnoseBatch past 40 queries and still catches late generic breaking changes', () => {
    const makeBundle = (lateType: string) => {
      const items = Array.from(
        { length: 50 },
        (_, i) => `export type Gen${i}<T> = { value: T; tag: ${i === 49 ? lateType : '"ok"'}; };`,
      );
      items.push('export declare const extra: 1;');
      return items.join('\n');
    };
    const res = runDiff(makeBundle('"old"'), makeBundle('"new"'));
    expect(res.recommendedBump).toBe('major');
    expect(res.changes.some((c) => c.severity === 'major' && c.symbol === 'Gen49')).toBe(true);
  });

  it('compares original un-normalized classes, unique symbols, and enums accurately when sibling exports change', () => {
    const mk = (opts: { vis?: string; constEnum?: boolean; sibling: string; symType?: string }) => `
export declare const BRAND: unique symbol;
export type Branded = { readonly [BRAND]: ${opts.symType ?? 'true'} };
export declare class Vault {
  ${opts.vis ?? 'private'} secret: string;
  public open(): string;
}
export declare ${opts.constEnum ? 'const enum' : 'enum'} Mode { A = 1, B = 2 }
export declare const sibling: ${opts.sibling};
`;
    const onlySibling = runDiff(mk({ sibling: '1' }), mk({ sibling: '2' }));
    expect(onlySibling.changes.map((c) => c.symbol)).toEqual(['sibling']);

    const visChanged = runDiff(mk({ vis: 'public', sibling: '1' }), mk({ vis: 'private', sibling: '2' }));
    expect(visChanged.changes.some((c) => c.severity === 'major' && c.symbol === 'Vault')).toBe(true);

    const enumFlip = runDiff(mk({ constEnum: false, sibling: '1' }), mk({ constEnum: true, sibling: '2' }));
    expect(enumFlip.changes.some((c) => c.code === 'enum/const-changed' && c.symbol === 'Mode')).toBe(true);
  });

  it('stubs 1-class cyclic builder SCCs (>=5 members) and polymorphic self-recursive builders (>=10 members)', () => {
    const cyclicBuilder = (dropMethod: boolean) => `
export type JoinHelperA<DB, T> = QueryBuilder<DB, T>;
export type JoinHelperB<DB, T> = JoinHelperA<DB, T | "x">;
export declare class QueryBuilder<DB, T> {
  m1(x: JoinHelperA<DB, T>): QueryBuilder<DB, T>;
  m2(x: JoinHelperB<DB, T>): QueryBuilder<DB, T>;
  m3(): T;
  m4(): DB;
  ${dropMethod ? '' : 'm5(): string;'}
}
`;
    expect(runDiff(cyclicBuilder(false), cyclicBuilder(false)).recommendedBump).toBe('none');
    const cbBreak = runDiff(cyclicBuilder(false), cyclicBuilder(true));
    expect(cbBreak.recommendedBump).toBe('major');
    expect(cbBreak.changes.some((c) => c.symbol === 'QueryBuilder.m5')).toBe(true);

    const selfRecBuilder = (dropMethod: boolean) => `
export declare class SelfBuilder<A, B> {
  s1(x: A): SelfBuilder<A, B | 1>;
  s2(x: B): SelfBuilder<A | string, B>;
  s3(): SelfBuilder<A, B>;
  s4(): SelfBuilder<A, B>;
  s5(): SelfBuilder<A, B>;
  s6(): SelfBuilder<A, B>;
  s7(): SelfBuilder<A, B>;
  s8(): SelfBuilder<A, B>;
  s9(): SelfBuilder<A, B>;
  ${dropMethod ? '' : 's10(): boolean;'}
}
`;
    expect(runDiff(selfRecBuilder(false), selfRecBuilder(false)).recommendedBump).toBe('none');
    const srBreak = runDiff(selfRecBuilder(false), selfRecBuilder(true));
    expect(srBreak.recommendedBump).toBe('major');
    expect(srBreak.changes.some((c) => c.symbol === 'SelfBuilder.s10')).toBe(true);
  });

  it('skips unchanged exports referencing typeof obj.prop (PropertySignature) and catches prop type changes', () => {
    const mk = (propType: string, sibling: string) => ({
      'dist/index.d.ts': [
        'import type { KwType } from "./kw.js";',
        'export declare function useKw(x: KwType): void;',
        `export declare const sibling: ${sibling};`,
      ].join('\n'),
      'dist/kw.d.ts': [
        `export interface Holder { kw: ${propType}; }`,
        'declare const holder: Holder;',
        'export type KwType = typeof holder.kw;',
      ].join('\n'),
    });
    const onlySibling = makePkgPair(mk('{ a: string }', '1'), mk('{ a: string }', '2'));
    const onlyRes = checkPackages(onlySibling.baseDir, onlySibling.candDir, 'b', 'c');
    expect(onlyRes.changes.map((c) => c.symbol)).toEqual(['sibling']);

    const propChanged = makePkgPair(mk('{ a: string }', '1'), mk('{ a: number }', '1'));
    const propRes = checkPackages(propChanged.baseDir, propChanged.candDir, 'b', 'c');
    expect(propRes.recommendedBump).toBe('major');
    expect(propRes.changes.some((c) => c.severity === 'major' && c.symbol === 'useKw')).toBe(true);
  });

  it('compares merged ValueModule namespaces without poisoning unchanged exports and catches namespace breaks', () => {
    const mk = (tagType: string, sibling: string) => ({
      'dist/index.d.ts': [
        'import { State } from "./state.js";',
        'export type { State };',
        'export declare function readState(s: State): State.Group;',
        `export declare const sibling: ${sibling};`,
      ].join('\n'),
      'dist/state.d.ts': [
        'export interface State extends State.Group { id: string; }',
        'export declare namespace State {',
        `  export const tag: ${tagType};`,
        '  export interface Group { x: number; }',
        '}',
      ].join('\n'),
    });

    const onlySibling = makePkgPair(mk('string', '1'), mk('string', '2'));
    const onlyRes = checkPackages(onlySibling.baseDir, onlySibling.candDir, 'b', 'c');
    expect(onlyRes.changes.map((c) => c.symbol)).toEqual(['sibling']);

    const tagChanged = makePkgPair(mk('string', '1'), mk('number', '1'));
    const tagRes = checkPackages(tagChanged.baseDir, tagChanged.candDir, 'b', 'c');
    expect(tagRes.recommendedBump).toBe('major');
    expect(tagRes.changes.some((c) => c.severity === 'major' && c.symbol === 'State.tag')).toBe(true);
  });

  it('tracks export import entity aliases inside namespaces and catches referenced symbol breaks', () => {
    const mk = (barType: string) => ({
      'dist/index.d.ts': [
        'import * as Other from "./other.js";',
        'export declare namespace Foo {',
        '  export import Bar = Other.Bar;',
        '}',
      ].join('\n'),
      'dist/other.d.ts': `export declare const Bar: ${barType};\n`,
    });

    const same = makePkgPair(mk('string'), mk('string'));
    expect(checkPackages(same.baseDir, same.candDir, 'b', 'c').recommendedBump).toBe('none');

    const changed = makePkgPair(mk('string'), mk('number'));
    const res = checkPackages(changed.baseDir, changed.candDir, 'b', 'c');
    expect(res.recommendedBump).toBe('major');
    expect(res.changes.some((c) => c.severity === 'major' && c.symbol === 'Foo.Bar')).toBe(true);
  });

  it('fans out deduplicated batch diagnostics to duplicate subpaths targeting the same file', () => {
    const pkgJson = JSON.stringify({
      name: 'sample-lib',
      version: '1.0.0',
      exports: {
        '.': { types: './dist/index.d.ts' },
        './alias': { types: './dist/index.d.ts' },
      },
    });
    const { baseDir, candDir } = makePkgPair(
      {
        'package.json': pkgJson,
        'dist/index.d.ts': 'export declare function greet(name: string): string;\n',
      },
      {
        'package.json': pkgJson,
        'dist/index.d.ts': 'export declare function greet(name: number): string;\n',
      },
    );
    const res = checkPackages(baseDir, candDir, baseDir, candDir);
    expect(res.recommendedBump).toBe('major');
    const greetSubpaths = res.changes
      .filter((c) => c.severity === 'major' && c.symbol === 'greet')
      .map((c) => c.subpath)
      .sort();
    expect(greetSubpaths).toEqual(['.', './alias']);
  });
});
