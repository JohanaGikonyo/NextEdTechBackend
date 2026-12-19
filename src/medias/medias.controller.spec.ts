import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { CloudflareStorageService } from './cloudflare-storage.service.js';
import { MediasController, useStreamVideo } from './medias.controller.js';
import { MediasService } from './medias.service.js';
import { PackageContentService } from './package-content.service.js';
import { PackageStreamService } from './package-stream.service.js';
import { TranscriptsService } from './transcripts.service.js';

const media = {
  id: 'media-id',
  type: 'H5P',
  provider: 'CLOUDFLARE_R2',
  provider_id: 'package.h5p',
};

function createController(file: Uint8Array) {
  return new MediasController(
    { findById: vi.fn().mockResolvedValue(media) } as unknown as MediasService,
    {} as unknown as CloudflareStorageService,
    {
      openPackageFile: vi.fn().mockResolvedValue({
        size: file.byteLength,
        read: async (start: number, end: number) => file.subarray(start, end + 1),
      }),
    } as unknown as PackageContentService,
    {} as unknown as TranscriptsService,
    {} as unknown as PackageStreamService,
  );
}

function createResponse() {
  const state = {
    statusCode: 200,
    headers: new Map<string, string>(),
    body: undefined as unknown,
  };
  const response = {
    status(statusCode: number) {
      state.statusCode = statusCode;
      return this;
    },
    setHeader(name: string, value: string) {
      state.headers.set(name.toLowerCase(), value);
      return this;
    },
    send(body: unknown) {
      state.body = body;
      return this;
    },
  } as unknown as Response;

  return { response, state };
}

describe('MediasController packageFile', () => {
  const file = Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

  it('serves a requested byte range as a partial response', async () => {
    const controller = createController(file);
    const { response, state } = createResponse();
    const request = {
      raw: new globalThis.Request('http://localhost', { headers: { Range: 'bytes=2-5' } }),
    } as unknown as Request;

    await controller.packageFile('media-id', 'content/video.mp4', request, response);

    expect(state.statusCode).toBe(206);
    expect(state.headers.get('accept-ranges')).toBe('bytes');
    expect(state.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(state.headers.get('content-length')).toBe('4');
    expect(state.body).toEqual(file.subarray(2, 6));
  });

  it('rejects an unsatisfiable byte range with the file size', async () => {
    const controller = createController(file);
    const { response, state } = createResponse();
    const request = { headers: { range: 'bytes=10-' } } as unknown as Request;

    await controller.packageFile('media-id', 'content/video.mp4', request, response);

    expect(state.statusCode).toBe(416);
    expect(state.headers.get('content-range')).toBe('bytes */10');
    expect(state.body).toBe('');
  });
});

describe('useStreamVideo', () => {
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes));

  it('points the interactive video at the Stream playlist, keeping other files', () => {
    const content = encode({
      interactiveVideo: {
        video: {
          files: [{ path: 'videos/clip.mp4', mime: 'video/mp4' }],
          textTracks: { videoTrack: [{ track: { path: 'files/captions.vtt' } }] },
        },
      },
    });

    const result = decode(useStreamVideo(content, 'content/videos/clip.mp4', 'https://stream.example/abc/manifest/video.m3u8'));

    expect(result.interactiveVideo.video.files).toEqual([
      { path: 'https://stream.example/abc/manifest/video.m3u8', mime: 'video/mp4' },
    ]);
    expect(result.interactiveVideo.video.textTracks.videoTrack[0].track.path).toBe('files/captions.vtt');
  });

  it('leaves content.json untouched when the video is not referenced', () => {
    const content = encode({ other: { path: 'videos/other.mp4' } });
    expect(useStreamVideo(content, 'content/videos/clip.mp4', 'https://x/video.m3u8')).toBe(content);
  });
});
