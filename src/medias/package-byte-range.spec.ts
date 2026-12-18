import { describe, expect, it } from 'vitest';
import { parseByteRange } from './package-byte-range.js';

describe('parseByteRange', () => {
  it('parses closed, open-ended, and suffix byte ranges', () => {
    expect(parseByteRange('bytes=2-5', 10)).toEqual({ start: 2, end: 5 });
    expect(parseByteRange('bytes=7-', 10)).toEqual({ start: 7, end: 9 });
    expect(parseByteRange('bytes=-4', 10)).toEqual({ start: 6, end: 9 });
  });

  it('clamps a requested end to the end of the file', () => {
    expect(parseByteRange('bytes=8-99', 10)).toEqual({ start: 8, end: 9 });
  });

  it('rejects malformed, multiple, and unsatisfiable byte ranges', () => {
    expect(parseByteRange('bytes=0-1,4-5', 10)).toBeNull();
    expect(parseByteRange('bytes=10-', 10)).toBeNull();
    expect(parseByteRange('bytes=-0', 10)).toBeNull();
    expect(parseByteRange('items=0-1', 10)).toBeNull();
    expect(parseByteRange('bytes=0-1', 0)).toBeNull();
  });
});
