import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { t } from './i18n.js';

/**
 * Minimal streaming ZIP writer/reader (no external dependency).
 * Supports deflate (method 8) with data descriptors. No ZIP64: entries > 4 GiB
 * or > 65535 files are rejected with a clear error.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc: number, chunk: Uint8Array): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < chunk.length; i++) {
    c = CRC_TABLE[(c ^ chunk[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const INCOMPRESSIBLE = /\.(png|jpe?g|gif|webp|mp3|mp4|m4a|ogg|zip|apk|aab|gz|jar)$/i;
const FLAG_DESCRIPTOR_UTF8 = 0x0808;
const MAX_U32 = 0xffffffff;

export interface ZipInputEntry {
  /** Name inside the archive (POSIX separators, relative). */
  name: string;
  absPath: string;
}

export interface ZipEntryInfo {
  name: string;
  size: number;
  compressedSize: number;
  crc32: number;
  method: number;
  localOffset: number;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

export async function createZip(
  zipPath: string,
  entries: ZipInputEntry[]
): Promise<{ count: number; bytes: number }> {
  if (entries.length > 0xffff) {
    throw new Error(t(`ZIP suporta até 65535 arquivos (recebido: {entries}).`, { entries: entries.length }));
  }
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  const fd = await fs.promises.open(zipPath, 'w');
  let offset = 0;
  const central: Buffer[] = [];

  const write = async (buf: Buffer): Promise<void> => {
    await fd.write(buf, 0, buf.length);
    offset += buf.length;
  };

  try {
    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.name, 'utf8');
      const stat = fs.statSync(entry.absPath);
      const { time, date } = dosDateTime(stat.mtime);
      const method = 8;
      const localOffset = offset;

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(FLAG_DESCRIPTOR_UTF8, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt16LE(nameBuf.length, 26);
      await write(Buffer.concat([local, nameBuf]));

      let crc = 0;
      let usize = 0;
      let csize = 0;
      const source = fs.createReadStream(entry.absPath);
      const deflate = zlib.createDeflateRaw({
        level: INCOMPRESSIBLE.test(entry.name) ? 0 : 6,
      });
      source.on('data', (chunk) => {
        const buf = chunk as Buffer;
        crc = crc32Update(crc, buf);
        usize += buf.length;
      });
      source.on('error', (err) => deflate.destroy(err));
      source.pipe(deflate);
      for await (const chunk of deflate) {
        const buf = chunk as Buffer;
        await write(buf);
        csize += buf.length;
      }
      if (usize > MAX_U32 || csize > MAX_U32) {
        throw new Error(t(`Arquivo grande demais para ZIP sem ZIP64 (> 4 GiB): {entry}`, { entry: entry.name }));
      }

      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(csize, 8);
      descriptor.writeUInt32LE(usize, 12);
      await write(descriptor);

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(FLAG_DESCRIPTOR_UTF8, 8);
      cd.writeUInt16LE(method, 10);
      cd.writeUInt16LE(time, 12);
      cd.writeUInt16LE(date, 14);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(csize, 20);
      cd.writeUInt32LE(usize, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt32LE(localOffset, 42);
      central.push(Buffer.concat([cd, nameBuf]));
    }

    const cdStart = offset;
    for (const buf of central) await write(buf);
    const cdSize = offset - cdStart;
    if (offset > MAX_U32) {
      throw new Error(t('Backup excede 4 GiB (limite do ZIP sem ZIP64).'));
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdStart, 16);
    await write(eocd);
  } finally {
    await fd.close();
  }
  return { count: entries.length, bytes: offset };
}

export async function listZip(zipPath: string): Promise<ZipEntryInfo[]> {
  const fd = await fs.promises.open(zipPath, 'r');
  try {
    const { size } = await fd.stat();
    if (size < 22) throw new Error(t(`ZIP inválido (muito pequeno): {zipPath}`, { zipPath: zipPath }));
    const tail = Buffer.alloc(22);
    await fd.read(tail, 0, 22, size - 22);
    if (tail.readUInt32LE(0) !== 0x06054b50) {
      throw new Error(t(`ZIP inválido (EOCD ausente): {zipPath}`, { zipPath: zipPath }));
    }
    const count = tail.readUInt16LE(10);
    const cdSize = tail.readUInt32LE(12);
    const cdOffset = tail.readUInt32LE(16);
    const cd = Buffer.alloc(cdSize);
    await fd.read(cd, 0, cdSize, cdOffset);

    const result: ZipEntryInfo[] = [];
    let pos = 0;
    for (let i = 0; i < count; i++) {
      if (cd.readUInt32LE(pos) !== 0x02014b50) {
        throw new Error(t('ZIP inválido (diretório central corrompido).'));
      }
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      result.push({
        method: cd.readUInt16LE(pos + 10),
        crc32: cd.readUInt32LE(pos + 16),
        compressedSize: cd.readUInt32LE(pos + 20),
        size: cd.readUInt32LE(pos + 24),
        localOffset: cd.readUInt32LE(pos + 42),
        name: cd.subarray(pos + 46, pos + 46 + nameLen).toString('utf8'),
      });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return result;
  } finally {
    await fd.close();
  }
}

async function* readEntry(zipPath: string, info: ZipEntryInfo): AsyncGenerator<Buffer> {
  const fd = await fs.promises.open(zipPath, 'r');
  try {
    const header = Buffer.alloc(30);
    await fd.read(header, 0, 30, info.localOffset);
    if (header.readUInt32LE(0) !== 0x04034b50) {
      throw new Error(t(`ZIP corrompido (header local inválido): {info}`, { info: info.name }));
    }
    const dataStart = info.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    const raw = fs.createReadStream(zipPath, {
      start: dataStart,
      end: dataStart + info.compressedSize - 1,
    });
    const source = info.method === 8 ? raw.pipe(zlib.createInflateRaw()) : raw;
    for await (const chunk of source) yield chunk as Buffer;
  } finally {
    await fd.close();
  }
}

/** Reads every entry fully and checks size + CRC32. Throws on the first mismatch. */
export async function verifyZip(zipPath: string): Promise<ZipEntryInfo[]> {
  const entries = await listZip(zipPath);
  for (const info of entries) {
    let crc = 0;
    let size = 0;
    if (info.compressedSize > 0 || info.size > 0) {
      for await (const chunk of readEntry(zipPath, info)) {
        crc = crc32Update(crc, chunk);
        size += chunk.length;
      }
    }
    if (size !== info.size || crc !== info.crc32) {
      throw new Error(`ZIP corrompido (CRC/tamanho divergente): ${info.name}`);
    }
  }
  return entries;
}

/** Extracts all entries into destDir. Never writes outside destDir. Returns extracted names. */
export async function extractZip(zipPath: string, destDir: string): Promise<string[]> {
  const root = path.resolve(destDir);
  const entries = await listZip(zipPath);
  const names: string[] = [];
  for (const info of entries) {
    const target = path.resolve(root, info.name);
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`Entrada de ZIP fora do destino (bloqueada): ${info.name}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const out = fs.createWriteStream(target);
    for await (const chunk of readEntry(zipPath, info)) {
      if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r()));
    }
    await new Promise<void>((resolve, reject) => {
      out.on('error', reject);
      out.end(resolve);
    });
    names.push(info.name);
  }
  return names;
}
