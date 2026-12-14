import { describe, expect, it } from 'vitest';
import { HonoAdapter } from './hono-adapter.js';

describe('HonoAdapter', () => {
	it('maps named wildcard route parameters for Hono', async () => {
		const adapter = new HonoAdapter();
		adapter.get(
			'/medias/:id/content/*path',
			(req: { params: Record<string, string> }, res: { json: (data: unknown) => unknown }) => {
				res.json({ id: req.params.id, path: req.params.path });
			},
		);

		const response = await adapter.getInstance().request(
			'/medias/123/content/content/images/crossword%20clue.json',
		);

		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({
			id: '123',
			path: 'content/images/crossword clue.json',
		});
	});
});
