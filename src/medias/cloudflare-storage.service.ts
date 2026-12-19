import { BadGatewayException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  type CompletedPart,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import type { MediaType } from './medias.service.js';

/**
 * How the browser sends the file:
 * - PUT: one request to a presigned R2 URL (small packages)
 * - MULTIPART: R2 multipart upload, part by part (large packages)
 * - POST: one form upload to Cloudflare Stream (small videos)
 * - TUS: resumable, chunked upload to Cloudflare Stream (large videos)
 */
export type UploadMethod = 'PUT' | 'MULTIPART' | 'POST' | 'TUS';

export interface UploadTarget {
  provider: 'CLOUDFLARE_STREAM' | 'CLOUDFLARE_R2';
  providerId: string;
  /** Not set for MULTIPART: part URLs come from `presignUploadParts`. */
  uploadUrl?: string;
  uploadMethod: UploadMethod;
  playbackUrl?: string;
  uploadId?: string;
  partSize?: number;
}

/** Packages above this size are uploaded in parts. */
export const MULTIPART_THRESHOLD = 50 * 1024 * 1024;
/** R2 needs parts of at least 5 MiB (except the last) and at most 10,000 parts. */
const MIN_PART_SIZE = 16 * 1024 * 1024;
const MAX_PARTS = 10_000;
/** Cloudflare Stream's one-request (form) uploads are limited to 200 MB; bigger videos use tus. */
export const STREAM_TUS_THRESHOLD = 100 * 1024 * 1024;

export function partSizeFor(sizeBytes: number): number {
  const needed = Math.ceil(sizeBytes / MAX_PARTS);
  const mib = 1024 * 1024;
  return Math.max(MIN_PART_SIZE, Math.ceil(needed / mib) * mib);
}

export interface StreamCaption {
  language: string;
  label?: string;
  generated?: boolean;
  status?: 'ready' | 'inprogress' | 'error' | string;
}

export class StreamApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

@Injectable()
export class CloudflareStorageService {
  constructor(@Inject(ConfigService) private readonly config: ConfigService) {}

  private r2Client: S3Client | null = null;

  /** One shared client, so repeated small reads reuse the same connection. */
  private createR2Client(): S3Client {
    this.r2Client ??= this.buildR2Client();
    return this.r2Client;
  }

  private buildR2Client(): S3Client {
    const accountId = this.config.getOrThrow<string>('CLOUDFLARE_ACCOUNT_ID');
    const endpoint =
      this.config.get<string>('CLOUDFLARE_S3_API_ENDPOINT') ??
      `https://${accountId}.r2.cloudflarestorage.com`;

    return new S3Client({
      region: 'auto',
      endpoint,
      credentials: {
        accessKeyId:
          this.config.get<string>('CLOUDFLARE_R2_ACCESS_KEY_ID') ??
          this.config.getOrThrow<string>('CLOUDFLARE_ACCESS_KEY_ID'),
        secretAccessKey:
          this.config.get<string>('CLOUDFLARE_R2_SECRET_ACCESS_KEY') ??
          this.config.getOrThrow<string>('CLOUDFLARE_SECRET_ACCESS_KEY'),
      },
    });
  }

  async createAccessUrl(provider: string, providerId: string): Promise<string> {
    if (provider === 'CLOUDFLARE_STREAM') {
      const customerCode = this.config.get<string>('CLOUDFLARE_STREAM_CUSTOMER_CODE');
      return customerCode
        ? `https://customer-${customerCode}.cloudflarestream.com/${providerId}/iframe`
        : `https://iframe.videodelivery.net/${providerId}`;
    }

    const bucket = this.config.getOrThrow<string>('CLOUDFLARE_R2_BUCKET');
    return getSignedUrl(
      this.createR2Client(),
      new GetObjectCommand({ Bucket: bucket, Key: providerId }),
      { expiresIn: 3600 },
    );
  }

  async downloadObject(providerId: string): Promise<Uint8Array> {
    const bucket = this.config.getOrThrow<string>('CLOUDFLARE_R2_BUCKET');
    const result = await this.createR2Client().send(
      new GetObjectCommand({ Bucket: bucket, Key: providerId }),
    );
    if (!result.Body) {
      throw new BadGatewayException(`R2 returned an empty body for ${providerId}`);
    }

    return result.Body.transformToByteArray();
  }

  /** Size of an R2 object in bytes. */
  async objectSize(key: string): Promise<number> {
    const bucket = this.config.getOrThrow<string>('CLOUDFLARE_R2_BUCKET');
    const result = await this.createR2Client().send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    if (result.ContentLength === undefined) {
      throw new BadGatewayException(`R2 did not report the size of ${key}`);
    }
    return result.ContentLength;
  }

  /** Streams bytes `start`..`end` (inclusive) of an R2 object as they arrive. */
  async streamRange(key: string, start: number, end: number): Promise<ReadableStream<Uint8Array>> {
    const bucket = this.config.getOrThrow<string>('CLOUDFLARE_R2_BUCKET');
    const result = await this.createR2Client().send(
      new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=${start}-${end}` }),
    );
    if (!result.Body) {
      throw new BadGatewayException(`R2 returned an empty body for ${key}`);
    }
    return result.Body.transformToWebStream() as ReadableStream<Uint8Array>;
  }

  /** Downloads bytes `start`..`end` (inclusive) of an R2 object. */
  async downloadRange(key: string, start: number, end: number): Promise<Uint8Array> {
    const bucket = this.config.getOrThrow<string>('CLOUDFLARE_R2_BUCKET');
    const result = await this.createR2Client().send(
      new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=${start}-${end}` }),
    );
    if (!result.Body) {
      throw new BadGatewayException(`R2 returned an empty body for ${key}`);
    }
    return result.Body.transformToByteArray();
  }

  async objectExists(key: string): Promise<boolean> {
    const bucket = this.config.getOrThrow<string>('CLOUDFLARE_R2_BUCKET');
    try {
      await this.createR2Client().send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return true;
    } catch (error) {
      if (error instanceof Error && (error.name === 'NotFound' || error.name === 'NoSuchKey')) {
        return false;
      }
      if (typeof error === 'object' && error !== null && '$metadata' in error) {
        const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status === 404) return false;
      }
      throw error;
    }
  }

  async createUploadTarget(
    type: MediaType,
    filename: string,
    contentType: string,
    sizeBytes = 0,
  ): Promise<UploadTarget> {
    if (type === 'VIDEO') {
      return sizeBytes > STREAM_TUS_THRESHOLD
        ? this.createStreamTusUpload(filename, sizeBytes)
        : this.createStreamUpload();
    }

    const bucket = this.config.getOrThrow<string>('CLOUDFLARE_R2_BUCKET');
    const r2 = this.createR2Client();
    const key = `media/${crypto.randomUUID()}-${filename.replace(/[^a-zA-Z0-9._-]/g, '-')}`;

    if (sizeBytes > MULTIPART_THRESHOLD) {
      const created = await r2.send(
        new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }),
      );
      if (!created.UploadId) throw new BadGatewayException('R2 did not start the multipart upload');
      return {
        provider: 'CLOUDFLARE_R2',
        providerId: key,
        uploadMethod: 'MULTIPART',
        uploadId: created.UploadId,
        partSize: partSizeFor(sizeBytes),
      };
    }

    const command = new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType });
    const uploadUrl = await getSignedUrl(r2, command, { expiresIn: 900 });

    return {
      provider: 'CLOUDFLARE_R2',
      providerId: key,
      uploadUrl,
      uploadMethod: 'PUT',
    };
  }

  /** Presigned URLs for uploading parts of a multipart upload (valid for 1 hour). */
  async presignUploadParts(key: string, uploadId: string, partNumbers: number[]): Promise<Record<number, string>> {
    const bucket = this.config.getOrThrow<string>('CLOUDFLARE_R2_BUCKET');
    const r2 = this.createR2Client();
    const urls: Record<number, string> = {};
    await Promise.all(partNumbers.map(async (partNumber) => {
      urls[partNumber] = await getSignedUrl(
        r2,
        new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }),
        { expiresIn: 3600 },
      );
    }));
    return urls;
  }

  /**
   * Joins the uploaded parts into the final object. The part list is read from
   * R2 itself, so the browser never needs to see the parts' ETag headers.
   */
  async completeMultipartUpload(key: string, uploadId: string, expectedParts: number): Promise<void> {
    const bucket = this.config.getOrThrow<string>('CLOUDFLARE_R2_BUCKET');
    const r2 = this.createR2Client();
    const parts: CompletedPart[] = [];
    let marker: string | undefined;
    do {
      const page = await r2.send(
        new ListPartsCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker }),
      );
      for (const part of page.Parts ?? []) parts.push({ PartNumber: part.PartNumber, ETag: part.ETag });
      marker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
    } while (marker);

    parts.sort((a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0));
    const missing = parts.length !== expectedParts || parts.some((part, i) => part.PartNumber !== i + 1);
    if (missing) {
      throw new BadGatewayException(
        `Only ${parts.length} of ${expectedParts} parts reached R2. Retry the upload.`,
      );
    }

    await r2.send(new CompleteMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: parts },
    }));
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    const bucket = this.config.getOrThrow<string>('CLOUDFLARE_R2_BUCKET');
    await this.createR2Client().send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }));
  }

  async createCoverUpload(filename: string, contentType: string) {
    const bucket = this.config.getOrThrow<string>('CLOUDFLARE_R2_BUCKET');
    const key = `covers/${crypto.randomUUID()}-${filename.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
    const uploadUrl = await getSignedUrl(
      this.createR2Client(),
      new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType }),
      { expiresIn: 900 },
    );

    return { key, uploadUrl, uploadMethod: 'PUT' as const };
  }

  /** Calls the Cloudflare Stream API for one video (path relative to the video). */
  private async streamApi<T>(uid: string, path = '', init: RequestInit = {}): Promise<T> {
    const accountId = this.config.get<string>('CLOUDFLARE_ACCOUNT_ID');
    const token = this.config.get<string>('CLOUDFLARE_STREAM_TOKEN');
    if (!accountId || !token) {
      throw new ServiceUnavailableException('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_STREAM_TOKEN are required');
    }

    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/stream/${uid}${path}`,
      { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers }, signal: AbortSignal.timeout(60_000) },
    );
    if (path.endsWith('/vtt')) {
      if (!response.ok) throw new BadGatewayException(`Stream captions download failed (${response.status})`);
      return (await response.text()) as T;
    }
    if (init.method === 'DELETE' && response.ok) {
      return undefined as T;
    }

    const payload = (await response.json().catch(() => null)) as {
      success?: boolean;
      errors?: Array<{ message?: string }>;
      result?: T;
    } | null;
    if (!response.ok || !payload?.success) {
      throw new StreamApiError(
        response.status,
        payload?.errors?.[0]?.message ?? `Cloudflare Stream request failed (${response.status})`,
      );
    }
    return payload.result as T;
  }

  async deleteObject(key: string): Promise<void> {
    const bucket = this.config.getOrThrow<string>('CLOUDFLARE_R2_BUCKET');
    await this.createR2Client().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  }

  /** Asks Cloudflare Stream to fetch a video from a public URL. Returns the new video's id. */
  async copyStreamFromUrl(url: string, name: string): Promise<string> {
    const result = await this.streamApi<{ uid: string }>('copy', '', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, meta: { name } }),
    });
    return result.uid;
  }

  /** Whether Stream has finished preparing a video, or failed to. */
  async getStreamVideoState(uid: string): Promise<{ ready: boolean; failed: string | null }> {
    const video = await this.streamApi<{
      readyToStream?: boolean;
      status?: { state?: string; errorReasonText?: string; errorReasonCode?: string };
    }>(uid);
    const failed = video.status?.state === 'error'
      ? video.status.errorReasonText || video.status.errorReasonCode || 'Cloudflare Stream could not process the video'
      : null;
    return { ready: Boolean(video.readyToStream), failed };
  }

  /** Adaptive (HLS) playlist of a Stream video: the player picks the quality for the connection. */
  streamHlsUrl(uid: string): string {
    const customerCode = this.config.get<string>('CLOUDFLARE_STREAM_CUSTOMER_CODE');
    return customerCode
      ? `https://customer-${customerCode}.cloudflarestream.com/${uid}/manifest/video.m3u8`
      : `https://videodelivery.net/${uid}/manifest/video.m3u8`;
  }

  async deleteStreamVideo(uid: string): Promise<void> {
    await this.streamApi<unknown>(uid, '', { method: 'DELETE' }).catch((error: unknown) => {
      if (error instanceof StreamApiError && error.status === 404) return; // already gone
      throw error;
    });
  }

  getStreamVideo(uid: string) {
    return this.streamApi<{ readyToStream: boolean; status?: { state?: string; errorReasonText?: string } }>(uid);
  }

  listStreamCaptions(uid: string) {
    return this.streamApi<StreamCaption[]>(uid, '/captions');
  }

  /** Asks Stream to create AI-generated captions (speech-to-text) for a language. */
  generateStreamCaptions(uid: string, language: string) {
    return this.streamApi<StreamCaption>(uid, `/captions/${encodeURIComponent(language)}/generate`, { method: 'POST' });
  }

  getStreamCaptionsVtt(uid: string, language: string) {
    return this.streamApi<string>(uid, `/captions/${encodeURIComponent(language)}/vtt`);
  }

  /**
   * Starts a resumable (tus) Stream upload and returns its one-time upload URL.
   * The browser then sends the video in chunks, retrying any chunk that fails.
   */
  async createStreamTusUpload(filename: string, sizeBytes: number): Promise<UploadTarget> {
    const accountId = this.config.get<string>('CLOUDFLARE_ACCOUNT_ID');
    const token = this.config.get<string>('CLOUDFLARE_STREAM_TOKEN');
    const customerCode = this.config.get<string>('CLOUDFLARE_STREAM_CUSTOMER_CODE');
    if (!accountId || !token) {
      throw new ServiceUnavailableException(
        'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_STREAM_TOKEN are required for MP4 uploads',
      );
    }

    const base64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/stream?direct_user=true`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(sizeBytes),
          'Upload-Metadata': `maxdurationseconds ${base64('7200')},name ${base64(filename)}`,
        },
      },
    );

    const uploadUrl = response.headers.get('Location');
    const uid = response.headers.get('stream-media-id');
    if (!response.ok || !uploadUrl || !uid) {
      const details = await response.text().catch(() => '');
      throw new BadGatewayException(
        `Cloudflare rejected the resumable Stream upload (${response.status})${details ? `: ${details.slice(0, 300)}` : ''}`,
      );
    }

    return {
      provider: 'CLOUDFLARE_STREAM',
      providerId: uid,
      uploadUrl,
      uploadMethod: 'TUS',
      playbackUrl: customerCode
        ? `https://customer-${customerCode}.cloudflarestream.com/${uid}/iframe`
        : `https://iframe.videodelivery.net/${uid}`,
    };
  }

  private async createStreamUpload(): Promise<UploadTarget> {
    const accountId = this.config.get<string>('CLOUDFLARE_ACCOUNT_ID');
    const token = this.config.get<string>('CLOUDFLARE_STREAM_TOKEN');
    const customerCode = this.config.get<string>('CLOUDFLARE_STREAM_CUSTOMER_CODE');

    if (!accountId || !token) {
      throw new ServiceUnavailableException(
        'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_STREAM_TOKEN are required for MP4 uploads',
      );
    }

    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/stream/direct_upload`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ maxDurationSeconds: 7200 }),
      },
    );

    const payload = (await response.json()) as {
      success: boolean;
      errors?: Array<{ message: string }>;
      result?: { uid: string; uploadURL: string };
    };

    if (!response.ok || !payload.success || !payload.result) {
      throw new BadGatewayException(
        payload.errors?.[0]?.message ?? 'Cloudflare rejected the Stream upload request',
      );
    }

    return {
      provider: 'CLOUDFLARE_STREAM',
      providerId: payload.result.uid,
      uploadUrl: payload.result.uploadURL,
      uploadMethod: 'POST',
      playbackUrl: customerCode
        ? `https://customer-${customerCode}.cloudflarestream.com/${payload.result.uid}/iframe`
        : `https://iframe.videodelivery.net/${payload.result.uid}`,
    };
  }
}