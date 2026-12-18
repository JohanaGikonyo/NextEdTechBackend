import { Inject, Injectable } from '@nestjs/common';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { ConfigService } from '@nestjs/config';
import { NEON_CONNECTION } from '../database/database.module.js';

export type MediaType = 'VIDEO' | 'H5P' | 'SCORM';
export type MediaFeedOptions = {
	limit: number;
	offset: number;
	type?: MediaType;
	search?: string;
	playableOnly?: boolean;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (id: string) => UUID.test(id);

export interface CreateMediaInput {
	title: string;
	type: MediaType;
	provider: string;
	providerId: string;
	originalFilename?: string;
	mimeType?: string;
	sizeBytes?: number;
	status?: string;
}

@Injectable()
export class MediasService {
	constructor(
		@Inject(NEON_CONNECTION)
		private readonly sql: NeonQueryFunction<false, false>,
		@Inject(ConfigService) private readonly config: ConfigService,
	) {}

	async initialize(): Promise<void> {
		await this.sql`
			CREATE TABLE IF NOT EXISTS media (
				id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
				title TEXT NOT NULL,
				type TEXT NOT NULL CHECK (type IN ('VIDEO', 'H5P', 'SCORM')),
				provider TEXT NOT NULL,
				provider_id TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'READY',
				original_filename TEXT,
				mime_type TEXT,
				size_bytes BIGINT,
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
				updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			)
		`;
		await this.sql`ALTER TABLE media ADD COLUMN IF NOT EXISTS cover_key TEXT`;
		await this.sql`ALTER TABLE media ADD COLUMN IF NOT EXISTS notes TEXT`;
	}

	async checkConnection() {
		const [result] = await this.sql`
			SELECT NOW() AS database_time, COUNT(*)::int AS media_count
			FROM media
		`;

		return result;
	}

	async findAll() {
		const media = await this.sql`
			SELECT id, title, type, provider, provider_id, status,
						 original_filename, mime_type, size_bytes, cover_key, notes, created_at, updated_at
			FROM media
			ORDER BY created_at DESC
		`;
		return media.map((item) => this.withStreamUrls(item));
	}

	async findPage(options: MediaFeedOptions) {
		const typeFilter = options.type ?? null;
		const searchFilter = options.search?.trim() ? `%${options.search.trim()}%` : null;
		const playableOnly = options.playableOnly ?? false;

		const [items, [summary]] = await Promise.all([
			this.sql`
				SELECT id, title, type, provider, provider_id, status,
				       original_filename, mime_type, size_bytes, cover_key, created_at, updated_at
				FROM media
				WHERE (${typeFilter}::text IS NULL OR type = ${typeFilter})
				  AND (${searchFilter}::text IS NULL OR title ILIKE ${searchFilter})
				  AND (${playableOnly} = false OR
				       (provider = 'CLOUDFLARE_R2' AND type IN ('H5P', 'SCORM') AND status = 'READY')
				       OR (provider = 'H5P_COM' AND type = 'H5P')
				       OR (provider = 'CLOUDFLARE_STREAM' AND type = 'VIDEO' AND status = 'READY'))
				ORDER BY created_at DESC, id DESC
				LIMIT ${options.limit} OFFSET ${options.offset}
			`,
			this.sql`
				SELECT
					COUNT(*) FILTER (WHERE ${typeFilter}::text IS NULL OR type = ${typeFilter}) AS total,
					COUNT(*) FILTER (WHERE type = 'VIDEO') AS "VIDEO",
					COUNT(*) FILTER (WHERE type = 'H5P') AS "H5P",
					COUNT(*) FILTER (WHERE type = 'SCORM') AS "SCORM"
				FROM media
				WHERE (${searchFilter}::text IS NULL OR title ILIKE ${searchFilter})
				  AND (${playableOnly} = false OR
				       (provider = 'CLOUDFLARE_R2' AND type IN ('H5P', 'SCORM') AND status = 'READY')
				       OR (provider = 'H5P_COM' AND type = 'H5P')
				       OR (provider = 'CLOUDFLARE_STREAM' AND type = 'VIDEO' AND status = 'READY'))
			`,
		]);

		return {
			items: items.map((item) => this.withStreamUrls(item)),
			total: Number(summary?.total ?? 0),
			counts: {
				VIDEO: Number(summary?.VIDEO ?? 0),
				H5P: Number(summary?.H5P ?? 0),
				SCORM: Number(summary?.SCORM ?? 0),
			},
			limit: options.limit,
			offset: options.offset,
		};
	}

	/** Adds the Cloudflare Stream player and thumbnail URLs for MP4 lessons. */
	private withStreamUrls<T extends Record<string, unknown>>(item: T) {
		if (item.provider !== 'CLOUDFLARE_STREAM') {
			return { ...item, playback_url: null, thumbnail_url: null };
		}
		const customerCode = this.config.get<string>('CLOUDFLARE_STREAM_CUSTOMER_CODE');
		const uid = String(item.provider_id);
		const base = customerCode
			? `https://customer-${customerCode}.cloudflarestream.com/${uid}`
			: `https://videodelivery.net/${uid}`;
		return {
			...item,
			playback_url: customerCode ? `${base}/iframe` : `https://iframe.videodelivery.net/${uid}`,
			thumbnail_url: `${base}/thumbnails/thumbnail.jpg?time=10%25&height=480`,
		};
	}

	async create(input: CreateMediaInput) {
		const [media] = await this.sql`
			INSERT INTO media (
				title, type, provider, provider_id,
				status, original_filename, mime_type, size_bytes
			)
			VALUES (
				${input.title}, ${input.type}, ${input.provider}, ${input.providerId},
				${input.status ?? 'READY'},
				${input.originalFilename ?? null}, ${input.mimeType ?? null},
				${input.sizeBytes ?? null}
			)
			RETURNING id, title, type, provider, provider_id, status,
								original_filename, mime_type, size_bytes, cover_key, notes, created_at, updated_at
		`;

		return media;
	}

	async updateStatus(id: string, status: string) {
		if (!isUuid(id)) return undefined;
		const [media] = await this.sql`
			UPDATE media
			SET status = ${status}, updated_at = NOW()
			WHERE id = ${id}
			RETURNING id, title, type, provider, provider_id, status,
			          original_filename, mime_type, size_bytes, cover_key, notes, created_at, updated_at
		`;

		return media;
	}

	async setCover(id: string, coverKey: string) {
		const [media] = await this.sql`
			UPDATE media
			SET cover_key = ${coverKey}, updated_at = NOW()
			WHERE id = ${id}
			RETURNING id, title, type, provider, provider_id, status,
			          original_filename, mime_type, size_bytes, cover_key, notes, created_at, updated_at
		`;

		return media;
	}

	/** Partial update: only the fields given change. `removeCover` clears the cover. */
	async update(id: string, changes: { title?: string; providerId?: string; removeCover?: boolean }) {
		const [media] = await this.sql`
			UPDATE media
			SET title = COALESCE(${changes.title ?? null}, title),
			    provider_id = COALESCE(${changes.providerId ?? null}, provider_id),
			    cover_key = CASE WHEN ${changes.removeCover === true} THEN NULL ELSE cover_key END,
			    updated_at = NOW()
			WHERE id = ${id}
			RETURNING id, title, type, provider, provider_id, status,
			          original_filename, mime_type, size_bytes, cover_key, notes, created_at, updated_at
		`;

		return media ? this.withStreamUrls(media) : media;
	}

	async remove(id: string) {
		if (!isUuid(id)) return undefined;
		const [media] = await this.sql`
			DELETE FROM media WHERE id = ${id}
			RETURNING id, type, provider, provider_id, cover_key
		`;

		return media as { id: string; type: string; provider: string; provider_id: string; cover_key: string | null } | undefined;
	}

	async setNotes(id: string, notes: string | null) {
		const [media] = await this.sql`
			UPDATE media
			SET notes = ${notes}, updated_at = NOW()
			WHERE id = ${id}
			RETURNING id, title, type, provider, provider_id, status,
			          original_filename, mime_type, size_bytes, cover_key, notes, created_at, updated_at
		`;

		return media;
	}

	async findById(id: string) {
		// Not a UUID can't match a row; answer "not found" instead of a database error.
		if (!isUuid(id)) return undefined;
		const [media] = await this.sql`
			SELECT id, title, type, provider, provider_id, status,
			       original_filename, mime_type, size_bytes, cover_key, notes, created_at, updated_at
			FROM media
			WHERE id = ${id}
		`;

		return media ? this.withStreamUrls(media) : media;
	}
}
