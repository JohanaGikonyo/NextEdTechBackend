import { inflateSync } from 'fflate';

/**
 * Reads single files out of a ZIP (.h5p / SCORM .zip) that lives in remote
 * storage, using byte-range reads: only the central directory and the
 * requested file are downloaded, never the whole archive.
 */

/** Reads bytes `start`..`end` (inclusive) of the archive. */
export type RangeReader = (start: number, end: number) => Promise<Uint8Array>;

export interface ZipEntry {
  name: string;
  /** 0 = stored, 8 = deflated. */
  method: number;
  compressedSize: number;
  /** CRC-32 of the file's contents, as recorded in the archive. */
  crc32: number;
  size: number;
  localHeaderOffset: number;
  encrypted: boolean;
}

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const MAX_EOCD_SEARCH = 22 + 0xffff;

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const u64 = (data: DataView, offset: number) => Number(data.getBigUint64(offset, true));

function decodeName(bytes: Uint8Array, utf8: boolean): string {
  if (utf8) return new TextDecoder().decode(bytes);
  let name = '';
  for (const byte of bytes) name += String.fromCharCode(byte);
  return name;
}

/** Lists the archive's files, keyed by path. */
export async function readZipIndex(read: RangeReader, archiveSize: number): Promise<Map<string, ZipEntry>> {
  if (archiveSize < 22) throw new Error('Not a ZIP file (too small)');

  const tailStart = Math.max(0, archiveSize - MAX_EOCD_SEARCH);
  const tail = await read(tailStart, archiveSize - 1);
  const tailView = view(tail);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tailView.getUint32(i, true) === EOCD_SIGNATURE) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a ZIP file (end of central directory not found)');

  let count = tailView.getUint16(eocd + 10, true);
  let directorySize = tailView.getUint32(eocd + 12, true);
  let directoryOffset = tailView.getUint32(eocd + 16, true);

  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    const locator = eocd - 20;
    if (locator < 0 || tailView.getUint32(locator, true) !== ZIP64_LOCATOR_SIGNATURE) {
      throw new Error('ZIP64 archive without a ZIP64 locator');
    }
    const zip64Offset = u64(tailView, locator + 8);
    const record = view(await read(zip64Offset, zip64Offset + 55));
    if (record.getUint32(0, true) !== ZIP64_EOCD_SIGNATURE) throw new Error('Bad ZIP64 end record');
    count = u64(record, 32);
    directorySize = u64(record, 40);
    directoryOffset = u64(record, 48);
  }

  const directory = directoryOffset >= tailStart && directoryOffset + directorySize <= archiveSize
    ? tail.subarray(directoryOffset - tailStart, directoryOffset - tailStart + directorySize)
    : await read(directoryOffset, directoryOffset + directorySize - 1);
  const dir = view(directory);

  const entries = new Map<string, ZipEntry>();
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (dir.getUint32(p, true) !== CENTRAL_SIGNATURE) throw new Error('Corrupt ZIP central directory');
    const flags = dir.getUint16(p + 8, true);
    const method = dir.getUint16(p + 10, true);
    const crc32 = dir.getUint32(p + 16, true);
    let compressedSize = dir.getUint32(p + 20, true);
    let size = dir.getUint32(p + 24, true);
    const nameLength = dir.getUint16(p + 28, true);
    const extraLength = dir.getUint16(p + 30, true);
    const commentLength = dir.getUint16(p + 32, true);
    let localHeaderOffset = dir.getUint32(p + 42, true);
    const name = decodeName(directory.subarray(p + 46, p + 46 + nameLength), (flags & 0x800) !== 0);

    // ZIP64 extra field: holds the real values of fields set to 0xFFFFFFFF.
    let e = p + 46 + nameLength;
    const extraEnd = e + extraLength;
    while (e + 4 <= extraEnd) {
      const id = dir.getUint16(e, true);
      const length = dir.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff) { size = u64(dir, q); q += 8; }
        if (compressedSize === 0xffffffff) { compressedSize = u64(dir, q); q += 8; }
        if (localHeaderOffset === 0xffffffff) { localHeaderOffset = u64(dir, q); }
      }
      e += 4 + length;
    }

    if (!name.endsWith('/')) {
      entries.set(name, { name, method, crc32, compressedSize, size, localHeaderOffset, encrypted: (flags & 1) !== 0 });
    }
    p = extraEnd + commentLength;
  }
  return entries;
}

/** Where an entry's (possibly compressed) bytes start in the archive. */
export async function entryDataOffset(read: RangeReader, entry: ZipEntry): Promise<number> {
  const header = view(await read(entry.localHeaderOffset, entry.localHeaderOffset + 29));
  if (header.getUint32(0, true) !== LOCAL_SIGNATURE) throw new Error(`Corrupt ZIP entry ${entry.name}`);
  return entry.localHeaderOffset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
}

/** Reads and decompresses one whole entry. */
export async function readZipEntry(read: RangeReader, entry: ZipEntry, dataOffset?: number): Promise<Uint8Array> {
  if (entry.encrypted) throw new Error(`${entry.name} is encrypted`);
  if (entry.method !== 0 && entry.method !== 8) {
    throw new Error(`${entry.name} uses unsupported ZIP compression (method ${entry.method})`);
  }
  if (entry.compressedSize === 0) return new Uint8Array(0);
  const start = dataOffset ?? (await entryDataOffset(read, entry));
  const raw = await read(start, start + entry.compressedSize - 1);
  return entry.method === 0 ? raw : inflateSync(raw, { out: new Uint8Array(entry.size) });
}
