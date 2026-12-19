import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NeonQueryFunction } from '@neondatabase/serverless';

import { keepRunning } from '../background-jobs.js';
import { NEON_CONNECTION } from '../database/database.module.js';
import { CloudflareStorageService } from './cloudflare-storage.service.js';
import { PackageContentService, type PackageFile } from './package-content.service.js';

interface PackageMedia {
  id: string;
  type: string;
  provider: string;
  provider_id: string;
}

/**
 * UPLOADING: the video is being sent to Stream.
 * PROCESSING: Stream is preparing its qualities.
 * READY: learners get the Stream version.
 * ERROR: learners keep getting the video from the package itself.
 */
export type StreamVideoStatus = 'UPLOADING' | 'PROCESSING' | 'READY' | 'ERROR';

export interface StreamVideo {
  media_id: string;
  uid: string | null;
  /** The video's path inside the package, e.g. content/videos/clip.mp4. */
  video_path: string;
  status: StreamVideoStatus;
  error: string | null;
  updated_at: string;
}

/** tus chunks sent to Stream: a multiple of 256 KiB, at least 5 MiB. */
const TUS_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_ATTEMPTS = 5;
/** How often to ask Stream whether a video being processed is ready. */
const READY_CHECK_INTERVAL_MS = 20_000;

/**
 * Plays H5P Interactive Videos through Cloudflare Stream, like YouTube:
 * Stream turns the package's video into several qualities and serves them
 * from near the learner, and the player switches quality to suit the
 * connection. The package in R2 is unchanged, and stays the fallback until
 * (or if never) the Stream version is ready.
 */
@Injectable()
export class PackageStreamService {
  private readonly logger = new Logger(PackageStreamService.name);
  private tableReady: Promise<void> | null = null;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly lastCheck = new Map<string, number>();

  constructor(
    @Inject(NEON_CONNECTION) private readonly sql: NeonQueryFunction<false, false>,
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(PackageContentService) private readonly packages: PackageContentService,
    @Inject(CloudflareStorageService) private readonly storage: CloudflareStorageService,
  ) {}

  static supports(media: PackageMedia): boolean {
    return media.type === 'H5P' && media.provider === 'CLOUDFLARE_R2';
  }

  /** Starts sending the lesson's video to Stream in the background. */
  start(media: PackageMedia, force = false): void {
    if (!PackageStreamService.supports(media) || (this.inFlight.has(media.id) && !force)) return;
    const job = this.send(media, force)
      .catch((error: unknown) => {
        this.logger.error(`Sending the video of ${media.id} to Stream failed`, error as Error);
        return this.save(media.id, { status: 'ERROR', error: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => this.inFlight.delete(media.id));
    this.inFlight.set(media.id, job.then(() => undefined));
    keepRunning(job);
  }

  async get(mediaId: string): Promise<StreamVideo | null> {
    await this.ensureTable();
    const [row] = await this.sql`SELECT * FROM media_stream_videos WHERE media_id = ${mediaId}`;
    return (row as StreamVideo | undefined) ?? null;
  }

  /**
   * The Stream playlist to play instead of the package's video, once Stream
   * has it ready. While Stream is still processing, asks it now and then.
   */
  async readyVideo(media: PackageMedia): Promise<{ videoPath: string; hlsUrl: string } | null> {
    if (!PackageStreamService.supports(media)) return null;
    let row = await this.get(media.id);
    if (!row?.uid) return null;

    if (row.status === 'PROCESSING' && Date.now() - (this.lastCheck.get(media.id) ?? 0) > READY_CHECK_INTERVAL_MS) {
      this.lastCheck.set(media.id, Date.now());
      const state = await this.storage.getStreamVideoState(row.uid).catch(() => null);
      if (state?.ready) row = await this.save(media.id, { status: 'READY', error: null });
      else if (state?.failed) row = await this.save(media.id, { status: 'ERROR', error: state.failed });
    }
    return row?.status === 'READY' && row.uid
      ? { videoPath: row.video_path, hlsUrl: this.storage.streamHlsUrl(row.uid) }
      : null;
  }

  /** Forgets a lesson's Stream video and returns its id, for deleting it from Stream. */
  async forget(mediaId: string): Promise<string | null> {
    const row = await this.get(mediaId).catch(() => null);
    return row?.uid ?? null;
  }

  private async send(media: PackageMedia, force: boolean): Promise<void> {
    const existing = await this.get(media.id);
    if (existing && !force && existing.status !== 'ERROR') return;

    const videoPath = (await this.packages.describe(media)).video;
    if (!videoPath) return; // not an interactive video: nothing to stream
    const file = await this.packages.openPackageFile(media, videoPath);
    const name = videoPath.split('/').pop() ?? 'video.mp4';

    if (existing?.uid) {
      await this.storage.deleteStreamVideo(existing.uid).catch(() => undefined);
    }

    const publicApiUrl = this.publicApiUrl();
    if (publicApiUrl) {
      // Stream downloads the video from the API itself (fast: Cloudflare to Cloudflare).
      const path = videoPath.split('/').map(encodeURIComponent).join('/');
      const uid = await this.storage.copyStreamFromUrl(`${publicApiUrl}/medias/${media.id}/content/${path}`, name);
      await this.save(media.id, { uid, video_path: videoPath, status: 'PROCESSING', error: null });
      return;
    }

    // No public API address (local development): upload it to Stream from here, in chunks.
    const target = await this.storage.createStreamTusUpload(name, file.size);
    await this.save(media.id, { uid: target.providerId, video_path: videoPath, status: 'UPLOADING', error: null });
    await uploadTus(target.uploadUrl!, file);
    await this.save(media.id, { status: 'PROCESSING', error: null });
  }

  /** The API's public https address, if Cloudflare can reach it (not localhost). */
  private publicApiUrl(): string | null {
    const value = this.config.get<string>('PUBLIC_API_URL')?.trim().replace(/\/+$/, '');
    if (!value) return null;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !/^(localhost|127\.|0\.0\.0\.0)/.test(url.hostname) ? value : null;
    } catch {
      return null;
    }
  }

  private async save(mediaId: string, changes: Partial<Omit<StreamVideo, 'media_id' | 'updated_at'>>): Promise<StreamVideo> {
    await this.ensureTable();
    const [row] = await this.sql`
      INSERT INTO media_stream_videos (media_id, uid, video_path, status, error, updated_at)
      VALUES (${mediaId}, ${changes.uid ?? null}, ${changes.video_path ?? ''}, ${changes.status ?? 'UPLOADING'}, ${changes.error ?? null}, NOW())
      ON CONFLICT (media_id) DO UPDATE SET
        uid = COALESCE(${changes.uid ?? null}, media_stream_videos.uid),
        video_path = COALESCE(NULLIF(${changes.video_path ?? ''}, ''), media_stream_videos.video_path),
        status = COALESCE(${changes.status ?? null}, media_stream_videos.status),
        error = ${changes.error ?? null},
        updated_at = NOW()
      RETURNING *
    `;
    return row as StreamVideo;
  }

  private ensureTable(): Promise<void> {
    this.tableReady ??= (async () => {
      await this.sql`
        CREATE TABLE IF NOT EXISTS media_stream_videos (
          media_id UUID PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
          uid TEXT,
          video_path TEXT NOT NULL,
          status TEXT NOT NULL,
          error TEXT,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
    })().catch((error) => {
      this.tableReady = null;
      throw error;
    });
    return this.tableReady;
  }
}

/** Sends a package file to a Stream tus upload URL in chunks, resuming after failures. */
async function uploadTus(uploadUrl: string, file: PackageFile): Promise<void> {
  const tus = { 'Tus-Resumable': '1.0.0' };
  let offset = 0;
  let failures = 0;
  while (offset < file.size) {
    const end = Math.min(offset + TUS_CHUNK_BYTES, file.size) - 1;
    try {
      const chunk = await file.read(offset, end);
      const response = await fetch(uploadUrl, {
        method: 'PATCH',
        headers: { ...tus, 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' },
        body: chunk as Uint8Array<ArrayBuffer>,
        signal: AbortSignal.timeout(10 * 60_000),
      });
      if (!response.ok) throw new Error(`Stream upload chunk failed (${response.status})`);
      const reported = Number(response.headers.get('Upload-Offset'));
      offset = Number.isFinite(reported) && reported > offset ? reported : end + 1;
      failures = 0;
    } catch (error) {
      if (++failures >= MAX_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2_000 * 2 ** failures));
      // Resume from wherever Stream got to.
      const head = await fetch(uploadUrl, { method: 'HEAD', headers: tus }).catch(() => null);
      const reported = Number(head?.headers.get('Upload-Offset'));
      if (Number.isFinite(reported)) offset = reported;
    }
  }
}
