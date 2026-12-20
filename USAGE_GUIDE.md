# Tigh Usage Guide

This guide covers Tigh 2. See the [README](README.md) for installation and runtime adapters.

## Create an engine

```typescript
import { TighEngine, jsonBody, problemResponse } from 'tigh';

const engine = new TighEngine({
  cache: { maxSize: 5000, defaultTTL: 60000, checkInterval: 30000 },
  rateLimit: { maxRequests: 120, windowMs: 60000, strategy: 'gcra' },
});
```

Every option has a default, so `new TighEngine()` also works. Call `engine.destroy()` when you shut down.

## Routes

```typescript
engine.get('/users', (req) => jsonBody({ page: Number(req.query.page ?? 1) }));
engine.get('/users/[id]', (req) => jsonBody({ id: req.params.id }));
engine.post('/users', (req) => jsonBody(req.body, 201));

engine.group('/v1', (v1) => {
  v1.get('/status', () => jsonBody({ ok: true }));
});
```

Handlers return a response built with `jsonBody`, `textBody`, `emptyBody` or `problemResponse`. Paths and query values are decoded and normalized to Unicode NFC. Every `GET` route also answers `HEAD`.

## Caching

Caching is off for a route until you give it a `cache` option.

```typescript
engine.get('/products', async () => jsonBody(await loadProducts()), {
  cache: {
    ttl: 60000,
    swr: 300000,
    tags: ['products'],
    key: (req) => `products:${req.query.category ?? 'all'}`,
  },
});

engine.invalidateTag('products');
engine.invalidateCache('products:*');
```

`ttl` is how long an entry is fresh, in milliseconds. During the `swr` window after that, the old response is served while one background request refreshes it. Only 2xx responses are stored. A request with `Cache-Control: no-cache` or `?random=true` skips the cache.

A cached response keeps its status and headers. `Set-Cookie` and rate limit headers are never stored.

## Rate limiting

```typescript
const engine = new TighEngine({
  rateLimit: {
    maxRequests: 100,
    windowMs: 60000,
    strategy: 'gcra',
    keyGenerator: (req) => req.headers['x-api-key'] ?? req.ip,
  },
});

engine.post('/login', login, { rateLimit: { maxRequests: 5, windowMs: 60000 } });
engine.get('/health', health, { rateLimit: false });
```

Rejected requests get a 429 response with `Retry-After`. Limits are kept in the memory of one process, so each instance counts separately.

## Middleware

```typescript
engine.use(async (req, next) => {
  if (req.path.startsWith('/admin') && req.headers.authorization !== `Bearer ${token}`) {
    return problemResponse(401, 'Unauthorized', 'A valid token is required');
  }
  return next();
});
```

## Circuit breaker

All routes share one circuit by default. Use a named circuit for each service you depend on, so one failing service does not block the others.

```typescript
const payments = engine.useCircuit('payments', {
  failureThreshold: 3,
  recoveryTimeout: 10000,
});

engine.post('/pay', async (req) => {
  const receipt = await payments.execute(() => charge(req.body));
  return jsonBody(receipt);
});
```

While a circuit is open, the engine answers 503 with `Retry-After`.

## Metrics

```typescript
engine.get('/metrics', () => {
  engine.flushMetrics();
  return textBody(engine.metrics.toPrometheus());
});

engine.metrics.incrementCounter('orders_total');
const { latency, cache } = engine.flushMetrics();
```

## Health and maintenance

```typescript
engine.registerProbe('database', async () => {
  await db.query('select 1');
  return true;
});

engine.get('/health', async () => {
  const report = await engine.runHealthProbes();
  return jsonBody(report, report.ok ? 200 : 503);
});

engine.setKillSwitch('MAINTENANCE');
```

In `MAINTENANCE`, health and metrics routes keep answering. In `SUSPENDED`, nothing does.

## Code written for 0.x

The old `Tigh` class is still exported and takes plain objects as bodies:

```typescript
import { Tigh } from 'tigh';

const legacy = new Tigh();
legacy.get('/hello', async () => ({
  status: 200,
  headers: { 'Content-Type': 'application/json' },
  body: { message: 'Hello' },
}));
```

Use `TighEngine` for new code.
