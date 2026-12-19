import { NestFactory } from '@nestjs/core';
import { neon } from '@neondatabase/serverless';
import { cors } from 'hono/cors';
import type { Context, Next } from 'hono';
import { AppModule } from './app.module.js';
import { withExecutionContext, type WaitUntil } from './background-jobs.js';
import { initializeDatabase as initializeSchema } from './database/database.module.js';
import { HonoAdapter } from './hono-adapter.js';

const allowedOrigins = new Set([
  'https://nextedtechfrontend.johanagikonyo552.workers.dev',
  'http://localhost:3000',
]);

const app = await NestFactory.create(AppModule, new HonoAdapter());
const honoApp = app.getHttpAdapter().getInstance();
let databaseReady: Promise<void> | undefined;
// Lets jobs started by a request (transcripts, Stream copies) keep running after it responds.
honoApp.use('*', (context: Context, next: Next) => {
  let executionContext: WaitUntil | undefined;
  try {
    executionContext = context.executionCtx;
  } catch {
    // Not running on Workers.
  }
  return withExecutionContext(executionContext, next);
});
honoApp.use(
  '*',
  cors({
    origin: (origin) => (allowedOrigins.has(origin) ? origin : ''),
    allowHeaders: ['Content-Type', 'Authorization'],
    allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  }),
);
const ensureDatabase = async (_context: Context, next: Next) => {
  databaseReady ??= (async () => {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not configured');
  const sql = neon(databaseUrl);
  await initializeSchema(sql);
  })().catch((error: unknown) => {
    // Try again on the next request rather than failing every request from now on.
    databaseReady = undefined;
    throw error;
  });
  try {
    
  await databaseReady;
  return next();
  } catch (error) {
  console.error('Database initialization failed:', error);
  return _context.json({ error: 'Database initialization failed' }, 503);
  }
};
honoApp.use('/courses', ensureDatabase);
honoApp.use('/courses/*', ensureDatabase);
honoApp.use('/medias', ensureDatabase);
honoApp.use('/medias/*', ensureDatabase);
await app.init();

export default honoApp;
