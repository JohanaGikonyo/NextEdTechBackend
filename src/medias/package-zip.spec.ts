import { strToU8, zipSync } from 'fflate';
import { crc32 } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { entryDataOffset, readZipEntry, readZipIndex } from './package-zip.js';

function rangeReaderFor(archive: Uint8Array) {
  return vi.fn(async (start: number, end: number) => archive.slice(start, end + 1));
}

describe('package-zip', () => {
  const json = strToU8(JSON.stringify({ title: 'Lesson', mainLibrary: 'H5P.InteractiveVideo' }));
  const video = Uint8Array.from({ length: 5000 }, (_, i) => (i * 31) % 256);
  const archive = zipSync({
    'h5p.json': [json, { level: 9 }],
    'content/videos/clip.mp4': [video, { level: 0 }],
    'content/empty.txt': new Uint8Array(0),
  });

  it('lists files and reads deflated and stored entries by range', async () => {
    const read = rangeReaderFor(archive);
    const entries = await readZipIndex(read, archive.byteLength);

    expect([...entries.keys()].sort()).toEqual(['content/empty.txt', 'content/videos/clip.mp4', 'h5p.json']);
    expect(entries.get('h5p.json')?.method).toBe(8);
    expect(entries.get('content/videos/clip.mp4')?.method).toBe(0);
    // The content fingerprint used to share cached files between packages.
    expect(entries.get('h5p.json')?.crc32).toBe(crc32(json));
    expect(entries.get('content/videos/clip.mp4')?.crc32).toBe(crc32(video));

    expect(await readZipEntry(read, entries.get('h5p.json')!)).toEqual(json);
    expect(await readZipEntry(read, entries.get('content/videos/clip.mp4')!)).toEqual(video);
    expect(await readZipEntry(read, entries.get('content/empty.txt')!)).toEqual(new Uint8Array(0));
  });

  it('maps a byte range of a stored file straight onto the archive', async () => {
    const read = rangeReaderFor(archive);
    const entry = (await readZipIndex(read, archive.byteLength)).get('content/videos/clip.mp4')!;
    const offset = await entryDataOffset(read, entry);
    expect(await read(offset + 100, offset + 199)).toEqual(video.subarray(100, 200));
  });

  it('rejects data that is not a ZIP', async () => {
    const junk = new Uint8Array(100);
    await expect(readZipIndex(rangeReaderFor(junk), junk.byteLength)).rejects.toThrow(/Not a ZIP/);
  });
});
