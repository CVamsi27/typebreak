import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

const BLOCK_SIZE = 512;

export interface ExtractTarOptions {
  /** Number of leading path segments to strip (e.g. `1` for npm's `package/` prefix). */
  stripComponents?: number;
}

/**
 * Pure-JS `.tgz` extractor supporting POSIX ustar, GNU LongName (`L`), and
 * PAX extended headers (`x`). Strictly rejects path traversal, absolute paths,
 * and symlink/hardlink entries.
 */
export function extractTgzBuffer(gzBuffer: Buffer, destDir: string, options: ExtractTarOptions = {}): void {
  const tar = gunzipSync(gzBuffer);
  extractTarBuffer(tar, destDir, options);
}

export function extractTarBuffer(tar: Buffer, destDir: string, options: ExtractTarOptions = {}): void {
  mkdirSync(destDir, { recursive: true });
  const rootReal = realpathSync(destDir);
  const strip = options.stripComponents ?? 0;

  let offset = 0;
  let pendingLongName: string | undefined;
  let pendingPaxPath: string | undefined;

  while (offset + BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK_SIZE);
    offset += BLOCK_SIZE;

    if (isZeroBlock(header)) {
      break;
    }

    const rawName = readString(header, 0, 100);
    const size = parseOctal(header, 124, 12);
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]!);
    const magic = readString(header, 257, 6);
    const prefix = magic.startsWith('ustar') ? readString(header, 345, 155) : '';

    const dataStart = offset;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) {
      throw new Error(`Truncated tar entry "${rawName}" (expected ${size} bytes).`);
    }
    const content = tar.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    offset += paddedSize;

    // GNU LongName
    if (typeFlag === 'L') {
      pendingLongName = content.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    // PAX extended header for next file
    if (typeFlag === 'x') {
      const pax = parsePaxHeaders(content.toString('utf8'));
      if (pax.path) pendingPaxPath = pax.path;
      continue;
    }
    // PAX global header or GNU LongLink metadata: skip safely.
    if (typeFlag === 'g' || typeFlag === 'K') {
      continue;
    }

    const entryPath = pendingPaxPath ?? pendingLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    pendingPaxPath = undefined;
    pendingLongName = undefined;

    // Reject symlinks and hardlinks to prevent escape attacks.
    if (typeFlag === '1' || typeFlag === '2') {
      throw new Error(`Refusing to extract link entry "${entryPath}" from tarball.`);
    }

    // Only extract regular files and directories.
    if (typeFlag !== '0' && typeFlag !== '5' && typeFlag !== '7') {
      continue;
    }

    const safeRel = sanitizeTarPath(entryPath, strip);
    if (!safeRel) continue;

    const targetPath = path.resolve(rootReal, safeRel);
    const relCheck = path.relative(rootReal, targetPath);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error(`Tar path traversal detected: "${entryPath}".`);
    }

    if (typeFlag === '5') {
      mkdirSync(targetPath, { recursive: true });
    } else {
      mkdirSync(path.dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, content);
    }
  }
}

export function sanitizeTarPath(rawPath: string, stripComponents: number): string | null {
  const normalized = rawPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Absolute tar entry path rejected: "${rawPath}".`);
  }
  const rawParts = normalized.split('/');
  for (const part of rawParts) {
    if (part === '..') {
      throw new Error(`Tar path traversal rejected: "${rawPath}".`);
    }
  }
  const parts = rawParts.filter((p) => p !== '' && p !== '.');
  if (parts.length <= stripComponents) return null;
  const sliced = parts.slice(stripComponents);
  if (sliced.length === 0) return null;
  return sliced.join(path.sep);
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readString(buf: Buffer, start: number, length: number): string {
  const end = Math.min(buf.length, start + length);
  let nul = end;
  for (let i = start; i < end; i++) {
    if (buf[i] === 0) {
      nul = i;
      break;
    }
  }
  return buf.subarray(start, nul).toString('utf8');
}

function parseOctal(buf: Buffer, start: number, length: number): number {
  const raw = readString(buf, start, length).trim();
  if (!raw) return 0;
  const value = Number.parseInt(raw, 8);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid octal size in tar header: "${raw}".`);
  }
  return value;
}

function parsePaxHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  let pos = 0;
  while (pos < text.length) {
    const spaceIdx = text.indexOf(' ', pos);
    if (spaceIdx === -1) break;
    const lengthStr = text.slice(pos, spaceIdx);
    const recLen = Number.parseInt(lengthStr, 10);
    if (!Number.isFinite(recLen) || recLen <= 0) break;
    const recEnd = pos + recLen;
    const record = text.slice(spaceIdx + 1, recEnd).replace(/\n$/, '');
    const eqIdx = record.indexOf('=');
    if (eqIdx !== -1) {
      headers[record.slice(0, eqIdx)] = record.slice(eqIdx + 1);
    }
    pos = recEnd;
  }
  return headers;
}
