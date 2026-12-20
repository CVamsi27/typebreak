import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('compiler-backed comparison matrix', () => {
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
