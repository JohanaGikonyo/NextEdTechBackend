import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Inject, Logger, NotFoundException, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request as ExpressRequest, Response } from 'express';
import { CloudflareStorageService, partSizeFor } from './cloudflare-storage.service.js';
import { MediasService } from './medias.service.js';
import type { CreateMediaInput, MediaType } from './medias.service.js';
import { parseByteRange } from './package-byte-range.js';
import { PackageContentService } from './package-content.service.js';
import { PackageStreamService } from './package-stream.service.js';
import { cleanEditedSegments, type TranscriptSegment } from './transcript-format.js';
import { TranscriptsService } from './transcripts.service.js';

type PackageContentRequest = ExpressRequest & { raw?: globalThis.Request };

const COVER_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MAX_COVER_BYTES = 5 * 1024 * 1024;
const MAX_NOTES_LENGTH = 20_000;
const MAX_TITLE_LENGTH = 200;
/** Largest byte range sent in one response when serving package files. */
const MAX_RANGE_BYTES = 8 * 1024 * 1024;
const PACKAGE_MEDIA_TTL_MS = 5 * 60 * 1000;

/**
 * Sends a stream as the response body. On Workers the Hono adapter hands it
 * to the platform; on Node (Express) it is piped, and the R2 download stops
 * if the browser cancels (as it does when the learner jumps elsewhere).
 */
async function sendStream(res: Response, stream: ReadableStream<Uint8Array>) {
  if ('_toResponse' in res) {
    res.send(stream);
    return;
  }
  const { Readable } = await import('node:stream');
  const body = Readable.fromWeb(stream as import('node:stream/web').ReadableStream<Uint8Array>);
  res.on('close', () => body.destroy());
  body.on('error', () => res.destroy());
  body.pipe(res);
}

/**
 * Points an H5P content.json at the Stream version of its video: every file
 * entry whose path is the package's video gets the Stream playlist instead.
 * The type stays video/mp4 so H5P's player accepts it; the site's player
 * script plays the playlist with adaptive quality.
 */
export function useStreamVideo(content: Uint8Array, videoPath: string, hlsUrl: string): Uint8Array {
  const relative = videoPath.replace(/^content\//, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(content));
  } catch {
    return content;
  }
  let replaced = false;
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (record.path === relative) {
        record.path = hlsUrl;
        record.mime = 'video/mp4';
        replaced = true;
      }
      Object.values(record).forEach(walk);
    }
  };
  walk(parsed);
  return replaced ? new TextEncoder().encode(JSON.stringify(parsed)) : content;
}

/** Accepts an H5P.com activity URL and returns its /embed URL. */
function normalizeH5pComEmbedUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new BadRequestException('Enter a valid H5P.com link');
  }
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.h5p.com')) {
    throw new BadRequestException('Use an https://….h5p.com activity link');
  }
  const path = url.pathname.replace(/\/$/, '');
  return path.endsWith('/embed') ? `${url.origin}${path}` : `${url.origin}${path}/embed`;
}

function packageContentType(path: string): string {
  const extension = path.toLowerCase().split('.').pop();
  const types: Record<string, string> = {
    css: 'text/css; charset=utf-8',
    csv: 'text/csv; charset=utf-8',
    htm: 'text/html; charset=utf-8',
    html: 'text/html; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    json: 'application/json; charset=utf-8',
    mp4: 'video/mp4',
    m4v: 'video/x-m4v',
    mov: 'video/quicktime',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    vtt: 'text/vtt; charset=utf-8',
    webm: 'video/webm',
    woff: 'font/woff',
    woff2: 'font/woff2',
    xml: 'application/xml; charset=utf-8',
  };
  return types[extension ?? ''] ?? 'application/octet-stream';
}

interface UploadRequest {
  title: string;
  type: MediaType;
  filename: string;
  contentType: string;
  sizeBytes: number;
}

@Controller('medias')
export class MediasController {
  private readonly logger = new Logger(MediasController.name);
  private readonly packageMediaCache = new Map<
    string,
    { media: { id: string; type: string; provider: string; provider_id: string }; expires: number }
  >();

  constructor(
    @Inject(MediasService) private readonly mediasService: MediasService,
    @Inject(CloudflareStorageService) private readonly storageService: CloudflareStorageService,
    @Inject(PackageContentService) private readonly packageContent: PackageContentService,
    @Inject(TranscriptsService) private readonly transcripts: TranscriptsService,
    @Inject(PackageStreamService) private readonly packageStream: PackageStreamService,
  ) {}

  @Post('upload-url')
  async createUploadUrl(@Body() input: UploadRequest) {
    try {
      const target = await this.storageService.createUploadTarget(
        input.type,
        input.filename,
        input.contentType,
        Number(input.sizeBytes) || 0,
      );
      const media = await this.mediasService.create({
        title: input.title,
        type: input.type,
        provider: target.provider,
        providerId: target.providerId,
        originalFilename: input.filename,
        mimeType: input.contentType,
        sizeBytes: input.sizeBytes,
        status: 'PROCESSING',
      });

      return { media, ...target };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? error.stack : undefined;
      this.logger.error(
        `Upload URL failed: type=${input.type}, filename=${input.filename}, message=${message}`,
        stack,
      );
      throw error;
    }
  }

  /** Presigned URLs for the next parts of a large package upload. */
  @Post(':id/upload-parts')
  async uploadParts(@Param('id') id: string, @Body() input: { uploadId?: string; partNumbers?: unknown }) {
    const current = await this.findMediaOrThrow(id);
    if (current.provider !== 'CLOUDFLARE_R2' || !input?.uploadId) {
      throw new BadRequestException('This lesson has no multipart upload in progress');
    }
    const partNumbers = Array.isArray(input.partNumbers) ? input.partNumbers : [];
    if (
      partNumbers.length === 0 ||
      partNumbers.length > 100 ||
      partNumbers.some((n) => !Number.isInteger(n) || n < 1 || n > 10_000)
    ) {
      throw new BadRequestException('partNumbers must be 1–100 whole numbers between 1 and 10000');
    }
    const urls = await this.storageService.presignUploadParts(current.provider_id, input.uploadId, partNumbers as number[]);
    return { urls };
  }

  /** Stops an upload that failed or was cancelled, and removes its lesson. */
  @Post(':id/upload-abort')
  async abortUpload(@Param('id') id: string, @Body() input: { uploadId?: string }) {
    const current = await this.findMediaOrThrow(id);
    if ((current as { status?: string }).status !== 'PROCESSING') {
      throw new ConflictException('Only an upload that is still in progress can be cancelled');
    }
    if (current.provider === 'CLOUDFLARE_R2' && input?.uploadId) {
      await this.cleanUp(`multipart upload of ${id}`, () =>
        this.storageService.abortMultipartUpload(current.provider_id, input.uploadId!));
    }
    return this.remove(id);
  }

  @Post(':id/complete')
  async completeUpload(@Param('id') id: string, @Body() input?: { uploadId?: string }) {
    const current = await this.findMediaOrThrow(id);
    if (current.provider === 'CLOUDFLARE_R2' && input?.uploadId) {
      const sizeBytes = Number((current as { size_bytes?: string | number | null }).size_bytes);
      if (!sizeBytes) throw new BadRequestException('This lesson has no recorded file size');
      await this.storageService.completeMultipartUpload(
        current.provider_id,
        input.uploadId,
        Math.ceil(sizeBytes / partSizeFor(sizeBytes)),
      );
    }
    if (current.provider === 'CLOUDFLARE_R2' && !(await this.storageService.objectExists(current.provider_id))) {
      throw new ConflictException('Upload was not found in R2. Check the bucket CORS settings and retry the upload.');
    }
    const media = await this.mediasService.updateStatus(id, 'READY');
    if (media) {
      const uploaded = media as { id: string; type: string; provider: string; provider_id: string };
      this.transcripts.start(uploaded);
      this.packageStream.start(uploaded);
    }
    return media;
  }

  @Get(':id/transcript')
  async transcript(@Param('id') id: string) {
    return this.transcripts.get(await this.findMediaOrThrow(id));
  }

  @Put(':id/transcript')
  async editTranscript(@Param('id') id: string, @Body() input: { segments?: unknown }) {
    await this.findMediaOrThrow(id);
    let segments: TranscriptSegment[];
    try {
      segments = cleanEditedSegments(input?.segments);
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
    const saved = await this.transcripts.saveEdits(id, segments);
    if (!saved) throw new BadRequestException("The transcript isn't ready to edit yet");
    return saved;
  }

  @Post(':id/transcript/regenerate')
  async regenerateTranscript(@Param('id') id: string) {
    const media = await this.findMediaOrThrow(id);
    this.transcripts.start(media, true);
    return { status: 'PROCESSING' };
  }

  @Get('health')
  checkConnection() {
    return this.mediasService.checkConnection();
  }

  @Get()
  findAll() {
    return this.mediasService.findAll();
  }

  @Get('feed')
  findFeed(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('type') type?: string,
    @Query('search') search?: string,
    @Query('playableOnly') playableOnly?: string,
  ) {
    const pageSize = limit === undefined ? 12 : Number(limit);
    const pageOffset = offset === undefined ? 0 : Number(offset);
    const normalizedType = type?.toUpperCase() ?? 'ALL';
    const normalizedSearch = search?.trim() ?? '';

    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) {
      throw new BadRequestException('limit must be an integer between 1 and 50');
    }
    if (!Number.isInteger(pageOffset) || pageOffset < 0) {
      throw new BadRequestException('offset must be a non-negative integer');
    }
    if (!['ALL', 'VIDEO', 'H5P', 'SCORM'].includes(normalizedType)) {
      throw new BadRequestException('type must be ALL, VIDEO, H5P or SCORM');
    }
    if (normalizedSearch.length > 200) {
      throw new BadRequestException('search must be 200 characters or fewer');
    }
    if (playableOnly !== undefined && playableOnly !== 'true' && playableOnly !== 'false') {
      throw new BadRequestException('playableOnly must be true or false');
    }

    return this.mediasService.findPage({
      limit: pageSize,
      offset: pageOffset,
      type: normalizedType === 'ALL' ? undefined : normalizedType as MediaType,
      search: normalizedSearch,
      playableOnly: playableOnly === 'true',
    });
  }

  @Get(':id/access')
  async access(@Param('id') id: string) {
    const media = await this.mediasService.findById(id);
    if (!media) {
      return { message: 'Media not found' };
    }

    return {
      url: await this.storageService.createAccessUrl(media.provider, media.provider_id),
    };
  }

  @Post(':id/cover-upload-url')
  async createCoverUploadUrl(
    @Param('id') id: string,
    @Body() input: { filename: string; contentType: string; sizeBytes: number },
  ) {
    await this.findMediaOrThrow(id);
    if (!COVER_TYPES.has(input.contentType)) {
      throw new BadRequestException('Cover must be a JPG, PNG, WebP or GIF image');
    }
    if (input.sizeBytes > MAX_COVER_BYTES) {
      throw new BadRequestException('Cover image must be 5 MB or smaller');
    }
    return this.storageService.createCoverUpload(input.filename, input.contentType);
  }

  @Post(':id/cover')
  async setCover(@Param('id') id: string, @Body() input: { key: string }) {
    const previous = await this.mediasService.findById(id);
    if (!previous) throw new NotFoundException('Media not found');
    if (!input.key?.startsWith('covers/')) {
      throw new BadRequestException('Invalid cover key');
    }
    const media = await this.mediasService.setCover(id, input.key);
    if (previous.cover_key && previous.cover_key !== input.key) {
      void this.cleanUp(`old cover of ${id}`, () => this.storageService.deleteObject(previous.cover_key));
    }
    return media;
  }

  @Patch(':id')
  async update(
    @Param('id') id: string,
    @Body() input: { title?: string; embedUrl?: string; removeCover?: boolean },
  ) {
    const current = await this.findMediaOrThrow(id);
    const changes: { title?: string; providerId?: string; removeCover?: boolean } = {};

    if (input.title !== undefined) {
      const title = String(input.title).trim();
      if (!title) throw new BadRequestException('Title cannot be empty');
      if (title.length > MAX_TITLE_LENGTH) {
        throw new BadRequestException(`Title must be ${MAX_TITLE_LENGTH} characters or fewer`);
      }
      changes.title = title;
    }

    if (input.embedUrl !== undefined) {
      if (current.provider !== 'H5P_COM') {
        throw new BadRequestException('Only H5P.com lessons have an embed link');
      }
      changes.providerId = normalizeH5pComEmbedUrl(String(input.embedUrl));
    }

    const coverKey = (current as { cover_key?: string | null }).cover_key;
    if (input.removeCover === true && coverKey) changes.removeCover = true;

    const media = await this.mediasService.update(id, changes);

    if (changes.removeCover && coverKey) {
      void this.cleanUp(`cover of ${id}`, () => this.storageService.deleteObject(coverKey));
    }
    if (changes.providerId && changes.providerId !== current.provider_id) {
      // New H5P.com activity: refresh its thumbnail lookup and transcript.
      await this.packageContent.evict(id);
      this.transcripts.start(media as unknown as typeof current, true);
    }
    return media;
  }

  @Delete(':id')
  async remove(@Param('id') id: string) {
    // Read before the lesson (and with it this record) is deleted.
    const streamVideoUid = await this.packageStream.forget(id);
    const media = await this.mediasService.remove(id);
    this.packageMediaCache.delete(id);
    if (!media) throw new NotFoundException('Media not found');
    if (streamVideoUid) {
      void this.cleanUp(`Stream copy of ${id}'s video`, () => this.storageService.deleteStreamVideo(streamVideoUid));
    }

    // The lesson is gone from the library now; clean up its stored files in the background.
    void this.cleanUp(`cache of ${id}`, () => this.packageContent.evict(id));
    if (media.cover_key) {
      void this.cleanUp(`cover of ${id}`, () => this.storageService.deleteObject(media.cover_key!));
    }
    if (media.provider === 'CLOUDFLARE_R2') {
      void this.cleanUp(`package of ${id}`, () => this.storageService.deleteObject(media.provider_id));
    } else if (media.provider === 'CLOUDFLARE_STREAM') {
      void this.cleanUp(`Stream video of ${id}`, () => this.storageService.deleteStreamVideo(media.provider_id));
    }
    return { deleted: true, id };
  }

  private async cleanUp(what: string, task: () => Promise<unknown>) {
    try {
      await task();
    } catch (error) {
      this.logger.warn(`Could not delete ${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  @Put(':id/notes')
  async setNotes(@Param('id') id: string, @Body() input: { notes?: string | null }) {
    await this.findMediaOrThrow(id);
    const notes = typeof input.notes === 'string' ? input.notes.trim() : '';
    if (notes.length > MAX_NOTES_LENGTH) {
      throw new BadRequestException(`Notes must be ${MAX_NOTES_LENGTH} characters or fewer`);
    }
    return this.mediasService.setNotes(id, notes || null);
  }

  @Get(':id/cover')
  async cover(@Param('id') id: string, @Res() res: Response) {
    const media = await this.mediasService.findById(id);
    if (!media?.cover_key) {
      throw new NotFoundException('This lesson has no cover image');
    }
    const url = await this.storageService.createAccessUrl('CLOUDFLARE_R2', media.cover_key);
    res.redirect(302, url);
  }

  @Get(':id/package')
  async describePackage(@Param('id') id: string) {
    const media = await this.findMediaOrThrow(id);
    if (media.provider === 'H5P_COM') {
      return this.packageContent.describeEmbed(media);
    }
    return this.packageContent.describe(media);
  }

  @Get(':id/content/*path')
  async packageFile(
    @Param('id') id: string,
    @Param('path') path: string | string[],
    @Req() request: PackageContentRequest,
    @Res() res: Response,
  ) {
    const relativePath = Array.isArray(path) ? path.join('/') : path;
    const media = await this.findPackageMedia(id);
    const file = await this.packageContent.openPackageFile(media, relativePath);

    if (relativePath === 'content/content.json' && PackageStreamService.supports(media)) {
      // Once Stream has the lesson's video ready, play it from there (adaptive
      // quality, served near the learner) instead of from inside the package.
      const streamVideo = await this.packageStream.readyVideo(media).catch(() => null);
      const content = await file.read(0, file.size - 1);
      const body = streamVideo ? useStreamVideo(content, streamVideo.videoPath, streamVideo.hlsUrl) : content;
      res.setHeader('Content-Type', packageContentType(relativePath));
      // Changes when the Stream version becomes ready, so always revalidate.
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Content-Length', String(body.byteLength));
      res.send(body);
      return;
    }

    const rangeHeader = request.raw?.headers.get('range') ?? request.headers.range;
    const requested = rangeHeader ? parseByteRange(rangeHeader, file.size) : null;
    // Send long ranges (e.g. a video's "bytes=0-") in chunks; the player asks for the rest.
    const byteRange = requested
      ? { start: requested.start, end: Math.min(requested.end, requested.start + MAX_RANGE_BYTES - 1) }
      : null;

    res.setHeader('Content-Type', packageContentType(relativePath));
    res.setHeader('Accept-Ranges', 'bytes');
    // A lesson's package never changes after upload (a new upload is a new
    // lesson id), so browsers may keep its files: repeat visits skip the downloads.
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

    if (rangeHeader?.trim().toLowerCase().startsWith('bytes=') && !byteRange) {
      res.status(416);
      res.setHeader('Content-Range', `bytes */${file.size}`);
      res.setHeader('Content-Length', '0');
      res.send('');
      return;
    }

    if (byteRange) {
      const length = byteRange.end - byteRange.start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${byteRange.start}-${byteRange.end}/${file.size}`);
      res.setHeader('Content-Length', String(length));
      if (file.stream) {
        // Large files (videos): pass bytes on as they arrive from R2, so the
        // player gets the start of the range at once instead of after all of it.
        await sendStream(res, await file.stream(byteRange.start, byteRange.end));
        return;
      }
      res.send(await file.read(byteRange.start, byteRange.end));
      return;
    }

    res.setHeader('Content-Length', String(file.size));
    if (file.stream && file.size > 0) {
      // A whole large file (e.g. Stream fetching the video): stream it rather than hold it in memory.
      await sendStream(res, await file.stream(0, file.size - 1));
      return;
    }
    res.send(file.size > 0 ? await file.read(0, file.size - 1) : new Uint8Array(0));
  }

  /** Where the lesson's video is in moving to Cloudflare Stream (H5P lessons). */
  @Get(':id/stream-video')
  async streamVideo(@Param('id') id: string) {
    const media = await this.findMediaOrThrow(id);
    await this.packageStream.readyVideo(media).catch(() => null); // refreshes PROCESSING → READY
    return (await this.packageStream.get(id)) ?? { media_id: id, status: null };
  }

  /** Sends (or re-sends) an H5P lesson's video to Cloudflare Stream, e.g. for lessons uploaded earlier. */
  @Post(':id/stream-video')
  async sendToStream(@Param('id') id: string) {
    const media = await this.findMediaOrThrow(id);
    if (!PackageStreamService.supports(media)) {
      throw new BadRequestException('Only uploaded H5P packages have a video to send to Stream');
    }
    this.packageStream.start(media, true);
    return { media_id: id, status: 'UPLOADING' };
  }

  /**
   * The lesson behind package file requests. A player loads dozens of files,
   * so the lookup is cached briefly instead of querying the database for each.
   */
  private async findPackageMedia(id: string) {
    const cached = this.packageMediaCache.get(id);
    if (cached && cached.expires > Date.now()) return cached.media;
    const media = await this.findMediaOrThrow(id);
    this.packageMediaCache.set(id, { media, expires: Date.now() + PACKAGE_MEDIA_TTL_MS });
    return media;
  }

  private async findMediaOrThrow(id: string) {
    const media = await this.mediasService.findById(id);
    if (!media) {
      throw new NotFoundException('Media not found');
    }

    return media as unknown as { id: string; type: string; provider: string; provider_id: string };
  }

  @Get(':id')
  async findById(@Param('id') id: string) {
    const media = await this.mediasService.findById(id);
    if (!media) throw new NotFoundException('Media not found');
    return media;
  }

  @Post()
  async create(@Body() input: CreateMediaInput) {
    const media = await this.mediasService.create(input);
    if (media?.status === 'READY') {
      this.transcripts.start(media as { id: string; type: string; provider: string; provider_id: string });
    }
    return media;
  }
}
