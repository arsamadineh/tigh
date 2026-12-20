# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.0] - 2026-12-20

### Added

- Stale-while-revalidate caching (`cache.swr`) with a single background refresh per key.
- Cache tags (`cache.tags`) and `engine.invalidateTag()`.
- `engine.warmCache()` to fill the cache before traffic arrives.
- Per-route rate limits and circuit breakers. Pass `false` to turn either off for one route.
- Named limiters and circuits through `engine.useLimiter()` and `engine.useCircuit()`.
- `checkKey()` on the GCRA limiter for use outside HTTP requests, and a cost per call.
- Health probes: `engine.registerProbe()` and `engine.runHealthProbes()`.
- Kill switch with `ACTIVE`, `THROTTLED`, `MAINTENANCE` and `SUSPENDED` states.
- `engine.updateConfig()` to change limits and circuits at runtime without losing state.
- `TighPulseDaemon` and `engine.startPulse()`, an opt-in metrics push with HMAC-signed remote commands.
- `signHmacSha256()` and `verifyHmacSignature()`, also available from `tigh/crypto`.
- `rawBody` on requests, for signature checks.
- Custom counters and gauges in telemetry and the Prometheus output.
- Node adapter options: `maxBodyBytes`, `trustedProxies` and `compressJson`.

### Changed

- Route pipelines are compiled once per route instead of being built on every request.
- Concurrent requests for an uncached route now share one handler call.
- The Node adapter ignores forwarded IP headers unless the socket address is in `trustedProxies`.
- The Node adapter returns 413 for bodies above 1 MiB and 400 for malformed JSON.
- The Node adapter no longer exposes internal error messages in 500 responses.
- Unknown routes and CORS preflight requests no longer consume rate limit quota.
- The `Engine` interface has new required methods.
- Background timers no longer keep a process alive.

### Fixed

- Cache hits keep the headers set by the handler, such as `Link`. Before, they were dropped.
- The Next.js adapter passes the route type check in Next.js 15.
- The built package now loads in plain Node.js. Relative imports in `dist` had no file extensions, so only bundlers could read them.
- Installation instructions now point to the release package.

---

## [1.0.0] - 2026-10-28

### Major Architectural Enhancements & Features

- **Radix (Patricia) Trie Router (`TighRadixRouter`)**:
  - Sub-microsecond compiled route matching per HTTP method with zero lookup allocations.
  - Full support for dynamic bracket parameters `[param]`, colon parameters `:param`, and trailing wildcards `*`.
  - Automatic mid-segment edge splitting and reverse-insertion edge reorganization.
  - Unicode NFC normalization and URL path decoding (full support for Persian and international characters).

- **S3-FIFO Prebuilt Response Cache (`PrebuiltCache`)**:
  - Zero-copy storage of pre-serialized `Uint8Array` response byte fragments.
  - Eliminates repetitive runtime `JSON.stringify` on cached hot paths.
  - S3-FIFO 3-queue cache eviction (`in`, `probation`, `main`) with W-TinyLFU ghost ledger admission.
  - Single-flight request coalescing (`withSingleFlight`) to prevent cache thundering herds under high concurrency.
  - Wildcard pattern cache invalidation (`engine.invalidateCache('pattern:*')`).

- **GCRA Rate Limiter (`TighGcraRateLimiter`)**:
  - Implements the Generic Cell Rate Algorithm (virtual clock leaky bucket).
  - Emits standard IETF rate limiting headers (`RateLimit`, `RateLimit-Policy`, `Retry-After`) alongside legacy `X-RateLimit-*`.
  - Configurable IP resolver and custom key generator.

- **Circuit Breaker (`TighCircuitBreaker`)**:
  - State machine with `closed`, `open`, and `half-open` states.
  - Automatic fast-fail with HTTP 503 and `Retry-After` header during outages.
  - Smooth self-healing and recovery probing in half-open state.

- **Bounded Telemetry & DDSketch (`TighMetrics`, `DDSketch`)**:
  - Streaming quantile estimation (P50, P90, P95, P99) with logarithmic bucketing.
  - Strict bounded memory consumption (zero memory growth over time).
  - Built-in Prometheus exposition format generator (`metrics.toPrometheus()`).

- **Web-Standard Server Boundary (`TighEngine.fetch`)**:
  - Built around the Fetch API standard `Request` and `Response`.
  - Built-in CORS preflight and OPTIONS handling.
  - Automatic deterministic ETag calculation with conditional HTTP 304 Not Modified responses.
  - RFC 7807 Problem Details for 404, 500, and client errors.

- **Multi-Runtime Adapters**:
  - `tigh/adapters/bun`: Native `Bun.serve` integration.
  - `tigh/adapters/cloudflare`: Native Cloudflare Workers fetch handler.
  - `tigh/adapters/next`: Drop-in handler for Next.js App Router (`route.ts`).
  - `tigh/adapters/node`: Native Node.js `http.createServer` and Connect/Express middleware.

- **Backward Compatibility**:
  - Preserved legacy v0 class interfaces (`TighCache`, `TighRateLimiter`, `TighCircuitBreaker`, `TighEngine`) and types.

---

## [0.0.1-beta] - 2026-07-06

### Added
- Initial release of Tigh API engine
- Trie-based routing system with path parameters and wildcards
- LRU cache with TTL support and pattern-based invalidation
- Rate limiting with three strategies: Token Bucket, Sliding Window, Fixed Window
- Automatic circuit breaker with failure detection and recovery
- Chainable middleware system with built-in CORS and timing
- Next.js adapter for API routes
