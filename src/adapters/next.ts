import type { Engine } from '../engine-interface';

/**
 * Creates route handlers for Next.js App Router route files (route.ts).
 *
 * Usage:
 * ```ts
 * import { TighEngine } from 'tigh';
 * import { createNextHandler } from 'tigh/adapters/next';
 *
 * const engine = new TighEngine();
 * export const GET = createNextHandler(engine);
 * export const POST = createNextHandler(engine);
 * export const OPTIONS = createNextHandler(engine);
 * ```
 */
export function createNextHandler(engine: Engine) {
  return async (
    req: globalThis.Request,
    // Unused, but Next.js passes it and checks its type against its own route context.
    _ctx?: any
  ): Promise<globalThis.Response> => {
    return engine.fetch(req);
  };
}
