import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { extractTarBuffer, extractTgzBuffer, sanitizeTarPath } from '../../src/loader/tar.js';

const temps: string[] = [];

function buildTarEntry(name: string, content: Buffer, typeFlag = '0'): Buffer {
  const header = Buffer.alloc(512, 0);
  if (name.length <= 100) {
    header.write(name, 0, 'utf8');
  }
  header.write('0000644\0', 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  header.write('00000000000\0', 136, 'ascii');
  header.write(typeFlag, 156, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');

  const padLen = (512 - (content.length % 512)) % 512;
  return Buffer.concat([header, content, Buffer.alloc(padLen, 0)]);
}

function makeTar(entries: Buffer[]): Buffer {
  return Buffer.concat([...entries, Buffer.alloc(1024, 0)]);
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('tarball extractor', () => {
  it('extracts tgz entries and strips npm package/ prefix', () => {
    const dest = mkdtempSync(path.join(os.tmpdir(), 'typebreak-tar-'));
    temps.push(dest);
    const tar = makeTar([
      buildTarEntry('package/package.json', Buffer.from('{"name":"demo"}')),
      buildTarEntry('package/dist/index.d.ts', Buffer.from('export declare const x: number;\n')),
    ]);
    extractTgzBuffer(gzipSync(tar), dest, { stripComponents: 1 });
    expect(readFileSync(path.join(dest, 'package.json'), 'utf8')).toBe('{"name":"demo"}');
    expect(existsSync(path.join(dest, 'dist/index.d.ts'))).toBe(true);
  });

  it('supports GNU LongName and PAX extended path headers', () => {
    const dest = mkdtempSync(path.join(os.tmpdir(), 'typebreak-tar-long-'));
    temps.push(dest);
    const longPath = 'package/dist/' + 'nested/'.repeat(18) + 'index.d.ts';
    const paxLine = `path=${longPath}\n`;
    const rec = `${String(paxLine.length + 3)} ${paxLine}`;
    const fixedRec = `${String(Buffer.byteLength(rec))} ${paxLine}`.replace(/^\d+ \d+ /, `${Buffer.byteLength(`${paxLine.length + 3} ${paxLine}`)} `);
    const gnuName = Buffer.from(longPath.replace('nested/', 'gnu/') + '\0');

    const tar = makeTar([
      buildTarEntry('././@PaxHeader', Buffer.from(fixedRec), 'x'),
      buildTarEntry('placeholder.d.ts', Buffer.from('export declare const a: 1;\n')),
      buildTarEntry('././@LongLink', gnuName, 'L'),
      buildTarEntry('placeholder2.d.ts', Buffer.from('export declare const b: 2;\n')),
    ]);
    extractTarBuffer(tar, dest, { stripComponents: 1 });
    expect(existsSync(path.join(dest, longPath.replace(/^package\//, '')))).toBe(true);
    expect(existsSync(path.join(dest, longPath.replace(/^package\//, '').replace('nested/', 'gnu/')))).toBe(true);
  });

  it('rejects path traversal, absolute paths, and symlinks', () => {
    expect(() => sanitizeTarPath('package/../../evil.txt', 1)).toThrow(/traversal/i);
    expect(() => sanitizeTarPath('/etc/passwd', 0)).toThrow(/absolute/i);

    const dest = mkdtempSync(path.join(os.tmpdir(), 'typebreak-tar-sec-'));
    temps.push(dest);
    const symlinkTar = makeTar([buildTarEntry('package/link', Buffer.alloc(0), '2')]);
    expect(() => extractTarBuffer(symlinkTar, dest, { stripComponents: 1 })).toThrow(/link entry/i);
  });
});
