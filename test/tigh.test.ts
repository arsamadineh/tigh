import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TighEngine,
  Tigh,
  PrebuiltCache,
  GhostLedger,
  withSingleFlight,
  TighGcraRateLimiter,
  TighCircuitBreaker,
  CircuitOpenError,
  DDSketch,
  jsonBody,
  textBody,
  problemResponse,
  simpleHash,
  signHmacSha256,
  verifyHmacSignature,
  createNodeHandler,
  createNextHandler,
  createBunHandler,
  createCloudflareHandler,
  engine as defaultEngine,
  legacyEngine,
} from '../src/index';

test('Tigh 1. Compiled Radix Trie Routing with Persian / NFC paths', async () => {
  const engine = new TighEngine();
  engine.get('/پروژه‌ها/:id', async (req) => {
    return jsonBody({ ok: true, projectId: req.params.id, query: req.query });
  });

  const webReq = new Request('http://n/پروژه‌ها/p-1405-01?بخش=رنگ');
  const res = await engine.fetch(webReq);
  assert.equal(res.status, 200);

  const json = (await res.json()) as any;
  assert.equal(json.ok, true);
  assert.equal(json.projectId, 'p-1405-01');
  assert.equal(json.query['بخش'], 'رنگ');
  engine.destroy();
});

test('Tigh 2. S3-FIFO Zero-Decode Cache, Concurrent Single-Flight, SWR & Tag Invalidation', async (context) => {
  let clock = Date.now();
  context.mock.method(Date, 'now', () => clock);
  const engine = new TighEngine({ enableCache: true });
  context.after(() => engine.destroy());
  let executionCount = 0;

  engine.get(
    '/api/v1/cached-resource',
    async () => {
      executionCount++;
      return jsonBody({ count: executionCount, timestamp: Date.now() });
    },
    {
      cache: {
        ttl: 50,
        swr: 150,
        tags: ['test:group'],
        key: () => 'test:res',
      },
    }
  );

  // Fire 10 concurrent requests on a cold cache -> Single-Flight must coalesce all 10 into 1 execution!
  const concurrentResults = await Promise.all(
    Array.from({ length: 10 }, () =>
      engine.fetch(new Request('http://n/api/v1/cached-resource'))
    )
  );
  assert.equal(executionCount, 1, '10 concurrent requests on cold cache must coalesce into 1 execution');
  for (const r of concurrentResults) {
    assert.equal(r.status, 200);
    const body = (await r.json()) as any;
    assert.equal(body.count, 1);
  }

  // Subsequent request within TTL -> Zero-Decode HIT
  const resHit = await engine.fetch(new Request('http://n/api/v1/cached-resource'));
  assert.equal(resHit.status, 200);
  assert.equal(resHit.headers.get('x-cache'), 'HIT');
  assert.equal(executionCount, 1);

  // Wait for TTL (50ms) to expire into SWR window (150ms) -> STALE hit + background refresh
  clock += 60;
  const resStale = await engine.fetch(new Request('http://n/api/v1/cached-resource'));
  assert.equal(resStale.status, 200);
  assert.equal(resStale.headers.get('x-cache'), 'STALE');
  const staleData = (await resStale.json()) as any;
  assert.equal(staleData.count, 1, 'SWR immediately serves cached value while refreshing in background');

  // Wait for background SWR refresh to finish
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(executionCount, 2, 'Background SWR refresh incremented execution count');

  // O(1) Tag Invalidation
  const invalidated = engine.invalidateTag('test:group');
  assert.equal(invalidated, 1, 'Tag invalidation must evict tagged key in O(1)');

  const resAfterTagEvict = await engine.fetch(new Request('http://n/api/v1/cached-resource'));
  assert.equal(resAfterTagEvict.headers.get('x-cache'), 'MISS');
  assert.equal(executionCount, 3);

  engine.destroy();
});

test('Tigh 3. GCRA Virtual-Clock Rate Limiting & Cost Weights', async () => {
  const limiter = new TighGcraRateLimiter({
    windowMs: 1000,
    maxRequests: 3,
    strategy: 'gcra',
  });

  const dummyReq = (ip: string): any => ({
    ip,
    headers: {},
    path: '/test',
    method: 'GET',
    timestamp: Date.now(),
  });

  // Requests 1, 2, 3 must be allowed
  assert.equal(limiter.check(dummyReq('1.2.3.4')).allowed, true);
  assert.equal(limiter.check(dummyReq('1.2.3.4')).allowed, true);
  assert.equal(limiter.check(dummyReq('1.2.3.4')).allowed, true);

  // Request 4 within the same burst window must be rate-limited
  const fourth = limiter.check(dummyReq('1.2.3.4'));
  assert.equal(fourth.allowed, false);
  assert.ok(fourth.retryAfter !== undefined);

  // Distinct IP must still be allowed
  assert.equal(limiter.check(dummyReq('5.6.7.8')).allowed, true);

  limiter.destroy();
});

test('Tigh 4. Three-State Circuit Breaker (Closed -> Open -> Half-Open)', async () => {
  const cb = new TighCircuitBreaker({
    failureThreshold: 2,
    recoveryTimeout: 50,
    halfOpenMaxAttempts: 1,
    monitoringPeriod: 10000,
  });

  let shouldFail = true;
  const flakeyService = async () => {
    if (shouldFail) throw new Error('Service Unreachable');
    return 'SUCCESS';
  };

  await assert.rejects(async () => cb.execute(flakeyService));
  assert.equal(cb.getState(), 'closed');

  await assert.rejects(async () => cb.execute(flakeyService));
  assert.equal(cb.getState(), 'open');

  await assert.rejects(async () => cb.execute(flakeyService), CircuitOpenError);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(cb.getState(), 'half-open');

  shouldFail = false;
  const res = await cb.execute(flakeyService);
  assert.equal(res, 'SUCCESS');
  assert.equal(cb.getState(), 'closed');
});

test('Tigh 5. DDSketch Streaming Quantiles (P50, P90, P99)', async () => {
  const sketch = new DDSketch();
  for (let i = 1; i <= 1000; i++) {
    sketch.add(i);
  }

  const p50 = sketch.p50();
  const p90 = sketch.p90();
  const p99 = sketch.p99();

  assert.ok(Math.abs(p50 - 500) < 25, `p50=${p50}`);
  assert.ok(Math.abs(p90 - 900) < 30, `p90=${p90}`);
  assert.ok(Math.abs(p99 - 990) < 30, `p99=${p99}`);
});

test('Tigh 6. Raw-Byte Webhook HMAC Verification & GCRA Sub-millisecond Ingestion', async () => {
  const secret = 'webhook_secret_tigh_v2';
  const engine = new TighEngine({ enableRateLimit: false });
  const webhookLimiter = engine.useLimiter('webhook_ingest', {
    windowMs: 60000,
    maxRequests: 500,
    strategy: 'gcra',
  });
  const seenEvents = new Set<string>();

  engine.post('/api/v1/webhook', (req) => {
    const rate = webhookLimiter.check(req);
    if (!rate.allowed) {
      return jsonBody({ error: 'Rate Limit Exceeded' }, 429, webhookLimiter.headers(rate));
    }

    const rawBody =
      req.rawBody ?? (typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
    const sig = req.headers['x-hub-signature-256'];
    if (!sig || !verifyHmacSignature(secret, rawBody, sig, 'sha256=')) {
      return problemResponse(401, 'Unauthorized', 'Invalid HMAC signature');
    }

    const payload = (req.body as Record<string, unknown>) || {};
    const eventId = String(payload.id || simpleHash(String(rawBody)));
    if (seenEvents.has(eventId)) {
      return jsonBody({ status: 'DUPLICATE_IGNORED', eventId }, 200);
    }
    seenEvents.add(eventId);
    return jsonBody({ status: 'EVENT_RECEIVED', eventId }, 200, webhookLimiter.headers(rate));
  });

  const bodyObj = { id: 'evt_tigh_v2_01', field: 'messages' };
  const rawBody = JSON.stringify(bodyObj);
  const validSig = `sha256=${signHmacSha256(secret, rawBody)}`;

  const res1 = await engine.fetch(
    new Request('http://n/api/v1/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': validSig,
      },
      body: rawBody,
    })
  );
  assert.equal(res1.status, 200);
  const json1 = (await res1.json()) as any;
  assert.equal(json1.status, 'EVENT_RECEIVED');

  // Duplicate event
  const resDup = await engine.fetch(
    new Request('http://n/api/v1/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': validSig,
      },
      body: rawBody,
    })
  );
  assert.equal(resDup.status, 200);
  const jsonDup = (await resDup.json()) as any;
  assert.equal(jsonDup.status, 'DUPLICATE_IGNORED');

  // Invalid signature -> 401
  const resBad = await engine.fetch(
    new Request('http://n/api/v1/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': 'sha256=deadbeef',
      },
      body: rawBody,
    })
  );
  assert.equal(resBad.status, 401);

  engine.destroy();
});

test('Tigh 7. S3-FIFO PrebuiltCache, GhostLedger Scan Resistance & Single-Flight Coalescing', async () => {
  const cache = new PrebuiltCache({ maxSize: 20, defaultTTL: 10000, checkInterval: 60000 });
  const ghost = new GhostLedger(16);

  assert.equal(ghost.contains('key_alpha'), false);
  ghost.record('key_alpha');
  assert.equal(ghost.contains('key_alpha'), true);

  let computeCalls = 0;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      withSingleFlight(
        cache,
        'sf:prompt:key',
        async () => {
          computeCalls++;
          await new Promise((r) => setTimeout(r, 10));
          return encoder.encode(JSON.stringify({ reply: 'پاسخ کش شده', computeCalls }));
        },
        10000,
        { swr: 5000, tags: ['ai:prompts'] },
        true
      )
    )
  );

  assert.equal(computeCalls, 1);
  for (const bytes of results) {
    const parsed = JSON.parse(decoder.decode(bytes));
    assert.equal(parsed.computeCalls, 1);
  }

  const cachedBytes = cache.get('sf:prompt:key');
  assert.ok(cachedBytes);
  assert.equal(cache.getStats().hits, 1);

  cache.destroy();
});

test('Tigh 8. Route Groups, WarmCache, Prometheus Exposition & Runtime Adapters', async () => {
  const engine = new TighEngine({ enableCache: true, enableMetrics: true });

  engine.group('/api/v1', (v1) => {
    v1.get(
      '/state',
      () => jsonBody({ ok: true, source: 'db' }),
      {
        cache: {
          ttl: 30000,
          swr: 60000,
          tags: ['state'],
          key: () => 'state:primary',
        },
      }
    );
    v1.get('/metrics', () => {
      engine.flushMetrics();
      return textBody(engine.metrics.toPrometheus(), 200, {
        'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      });
    });
  });

  // Pre-warm cache before any request arrives
  engine.warmCache('state:primary', { ok: true, source: 'warmed' }, 30000, {
    swr: 60000,
    tags: ['state'],
  });

  const nextHandler = createNextHandler(engine);
  const bunHandler = createBunHandler(engine);
  const cfHandler = createCloudflareHandler(engine);
  const nodeHandler = createNodeHandler(engine);

  assert.equal(typeof nodeHandler, 'function');
  assert.ok(defaultEngine instanceof TighEngine);
  assert.ok(legacyEngine instanceof Tigh);

  const res1 = await nextHandler(new Request('http://n/api/v1/state'));
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('x-cache'), 'HIT');
  const body1 = (await res1.json()) as any;
  assert.equal(body1.source, 'warmed');

  const res2 = await bunHandler(new Request('http://n/api/v1/state'));
  assert.equal(res2.status, 200);

  const resMetrics = await cfHandler(new Request('http://n/api/v1/metrics'));
  assert.equal(resMetrics.status, 200);
  const promText = await resMetrics.text();
  assert.ok(promText.includes('tigh_requests_total'));

  engine.destroy();
});

test('Tigh 9. Direct Key Rate-Limiting (checkKey), Dynamic Mutation & Named Circuits/Limiters', async () => {
  const engine = new TighEngine();

  const limiter = engine.useLimiter('worker_outbound', {
    windowMs: 1000,
    maxRequests: 2,
    strategy: 'gcra',
  });
  const circuit = engine.useCircuit('meta_graph_api', {
    failureThreshold: 3,
    recoveryTimeout: 10000,
  });

  // Direct key checks without building a TighRequest
  const now = Date.now();
  assert.equal(limiter.checkKey('acct_1', 1, now).allowed, true);
  assert.equal(limiter.checkKey('acct_1', 1, now).allowed, true);
  assert.equal(limiter.checkKey('acct_1', 1, now).allowed, false);

  // Dynamically increase maxRequests in-place without losing TAT state
  limiter.updateConfig({ maxRequests: 5 });
  assert.equal(limiter.checkKey('acct_1', 1, now).allowed, true);

  // Remotely force circuit state open and back to closed
  assert.equal(circuit.getState(), 'closed');
  circuit.forceState('open');
  assert.equal(circuit.getState(), 'open');
  await assert.rejects(async () => circuit.execute(() => 'ok'), CircuitOpenError);

  circuit.forceState('closed');
  assert.equal(circuit.getState(), 'closed');
  assert.equal(await circuit.execute(() => 'ok'), 'ok');

  // Custom telemetry counters and gauges
  engine.metrics.incrementCounter('spam_blocked_total', 3);
  engine.metrics.incrementCounter('spam_blocked_total', 2);
  engine.metrics.setGauge('ai_spend_usd', 1.42);

  const snap = engine.flushMetrics();
  assert.equal(snap.namedCircuits.meta_graph_api?.state, 'closed');
  assert.equal(snap.namedLimiters.worker_outbound?.totalRequests, 4);
  assert.equal(snap.namedLimiters.worker_outbound?.rejected, 1);
  assert.equal(snap.customCounters.spam_blocked_total, 5);
  assert.equal(snap.customGauges.ai_spend_usd, 1.42);

  const prom = engine.metrics.toPrometheus();
  assert.ok(prom.includes('tigh_named_circuit_state{name="meta_graph_api"'));
  assert.ok(prom.includes('tigh_named_limiter_requests_total{name="worker_outbound"} 4'));
  assert.ok(prom.includes('spam_blocked_total 5'));
  assert.ok(prom.includes('ai_spend_usd 1.42'));

  engine.destroy();
});

test('Tigh 10. Pluggable Health Probe Registry (registerProbe & runHealthProbes)', async () => {
  const engine = new TighEngine();

  engine
    .registerProbe('postgres', async () => ({
      status: 'healthy',
      latencyMs: 0.4,
      details: { poolSize: 10 },
    }))
    .registerProbe('dragonfly', () => true);

  const report1 = await engine.runHealthProbes();
  assert.equal(report1.ok, true);
  assert.equal(report1.status, 'healthy');
  assert.equal(report1.probes.postgres?.status, 'healthy');
  assert.equal(report1.probes.dragonfly?.status, 'healthy');

  // Register a degraded probe
  engine.registerProbe('upstream_llm', () => ({
    status: 'degraded',
    latencyMs: 420,
    error: 'High tail latency',
  }));
  const report2 = await engine.runHealthProbes();
  assert.equal(report2.ok, false);
  assert.equal(report2.status, 'degraded');

  engine.destroy();
});

test('Tigh 11. Kill-Switch (MAINTENANCE / SUSPENDED) & Remote Control Bus (applyRemoteControl / onRemoteConfig)', async () => {
  const engine = new TighEngine();

  engine.get('/api/v1/orders', () => jsonBody({ ok: true }));
  engine.get('/api/v1/health', () => jsonBody({ status: 'healthy' }));
  engine.warmCache('orders:list', { items: [1, 2, 3] }, 60000, { tags: ['orders'] });

  // 1. MAINTENANCE mode blocks normal routes (503 + Retry-After: 60) but allows /health
  engine.setKillSwitch('MAINTENANCE');
  assert.equal(engine.getKillSwitch(), 'MAINTENANCE');

  const maintOrderRes = await engine.fetch(new Request('http://n/api/v1/orders'));
  assert.equal(maintOrderRes.status, 503);
  assert.equal(maintOrderRes.headers.get('retry-after'), '60');

  const maintHealthRes = await engine.fetch(new Request('http://n/api/v1/health'));
  assert.equal(maintHealthRes.status, 200);

  // 2. SUSPENDED mode blocks all requests immediately with 503 Problem Details
  engine.setKillSwitch('SUSPENDED');
  const suspRes = await engine.fetch(new Request('http://n/api/v1/health'));
  assert.equal(suspRes.status, 503);
  const suspBody = (await suspRes.json()) as any;
  assert.equal(suspBody.detail, 'Service suspended by control plane');

  // 3. Remote Control Bus: restore ACTIVE, trip named circuit, invalidate cache tag, broadcast remoteConfig
  interface AiRoutingConfig {
    provider: string;
    model: string;
  }
  let receivedConfig: AiRoutingConfig | null = null;
  const unsub = engine.onRemoteConfig<AiRoutingConfig>((cfg) => {
    receivedConfig = cfg;
  });

  const paymentCircuit = engine.useCircuit('payment_gateway');
  assert.equal(paymentCircuit.getState(), 'closed');

  engine.applyRemoteControl<AiRoutingConfig>({
    killSwitch: 'ACTIVE',
    circuitOverrides: {
      payment_gateway: 'open',
    },
    cacheInvalidations: {
      tags: ['orders'],
    },
    remoteConfig: {
      provider: 'openrouter',
      model: 'google/gemini-2.5-pro',
    },
  });

  assert.equal(engine.getKillSwitch(), 'ACTIVE');
  assert.equal(paymentCircuit.getState(), 'open');
  assert.equal(engine.cache.getEntry('orders:list'), null);
  assert.deepEqual(receivedConfig, {
    provider: 'openrouter',
    model: 'google/gemini-2.5-pro',
  });

  unsub();
  const activeOrderRes = await engine.fetch(new Request('http://n/api/v1/orders'));
  assert.equal(activeOrderRes.status, 200);

  engine.destroy();
});

test('Tigh 12. Zero-Dependency HMAC Crypto & Opt-In Pulse Daemon', async () => {
  const secret = 'tigh_control_plane_secret_2026';
  const payload = JSON.stringify({ event: 'heartbeat', ts: 1700000000 });

  const hex = signHmacSha256(secret, payload);
  assert.equal(hex.length, 64);

  // Verify with prefix and raw hex
  assert.equal(verifyHmacSignature(secret, payload, `sha256=${hex}`, 'sha256='), true);
  assert.equal(verifyHmacSignature(secret, payload, `sha256=${hex}`), true);
  assert.equal(verifyHmacSignature(secret, payload, hex), true);
  assert.equal(verifyHmacSignature(secret, payload, 'sha256=invalid_sig', 'sha256='), false);
  assert.equal(verifyHmacSignature('wrong_secret', payload, `sha256=${hex}`), false);

  const pulseEngine = new TighEngine();
  pulseEngine.registerProbe('db', () => true);

  // Opt-in rule: empty endpointUrl must not start timer
  const inertDaemon = pulseEngine.startPulse({
    endpointUrl: '',
    deploymentId: 'instance_prod_01',
    hmacSecret: secret,
  });
  assert.equal(inertDaemon.isRunning(), false);

  const originalFetch = globalThis.fetch;
  let capturedHeaders: Record<string, string> = {};
  let capturedBody = '';

  const remoteControlDirective = {
    killSwitch: 'THROTTLED' as const,
    circuitOverrides: {
      ai_upstream: 'open' as const,
    },
  };
  const controlSig = `sha256=${signHmacSha256(secret, JSON.stringify(remoteControlDirective))}`;

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    capturedHeaders = {
      signature: h.get('x-tigh-signature') || '',
      deployment: h.get('x-tigh-instance') || '',
    };
    capturedBody = String(init?.body || '');
    return new Response(
      JSON.stringify({
        remoteControl: remoteControlDirective,
        signature: controlSig,
      }),
      {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-tigh-signature': controlSig,
        },
      }
    );
  }) as typeof fetch;

  try {
    const daemon = pulseEngine.startPulse({
      endpointUrl: 'http://n/v1/pulse',
      deploymentId: 'instance_prod_01',
      hmacSecret: secret,
      intervalMs: 60000,
    });

    assert.equal(daemon.isRunning(), true);
    const ok = await daemon.pulseOnce();
    assert.equal(ok, true);
    assert.equal(capturedHeaders.deployment, 'instance_prod_01');
    assert.equal(
      verifyHmacSignature(secret, capturedBody, capturedHeaders.signature, 'sha256='),
      true
    );
    assert.equal(pulseEngine.getKillSwitch(), 'THROTTLED');
    assert.equal(pulseEngine.useCircuit('ai_upstream').getState(), 'open');
  } finally {
    globalThis.fetch = originalFetch;
    pulseEngine.destroy();
  }
});
