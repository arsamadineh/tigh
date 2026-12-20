import type {
  CircuitBreakerConfig,
  CircuitBreakerStats,
  EngineConfig,
  EngineRoute,
  HealthProbeFn,
  HealthProbeResult,
  HealthReport,
  HttpMethod,
  KillSwitchState,
  MiddlewareFn,
  NextFn,
  PulseConfig,
  RateLimitConfig,
  RemoteControlPayload,
  RouteCacheConfig,
  RouteHandler,
  RouteParams,
  TighRequest,
  TighResponse,
  MetricsSnapshot,
} from './types';
import type { Engine } from './engine-interface';
import { TighRadixRouter, normalizePath } from './router/radix-router';
import { PrebuiltCache, withSingleFlight, type CacheItemMeta } from './cache/prebuilt-cache';
import { TighGcraRateLimiter } from './rate-limiter/gcra';
import { TighCircuitBreaker, CircuitOpenError } from './circuit-breaker/circuit-breaker';
import { TighMetrics } from './telemetry/metrics';
import { TighPulseDaemon } from './telemetry/pulse';

export const DEFAULT_CONFIG: EngineConfig = {
  cache: { maxSize: 2000, defaultTTL: 60000, checkInterval: 30000 },
  rateLimit: { windowMs: 60000, maxRequests: 100, strategy: 'gcra' },
  circuitBreaker: {
    failureThreshold: 5,
    recoveryTimeout: 30000,
    halfOpenMaxAttempts: 3,
    monitoringPeriod: 60000,
  },
  enableMetrics: true,
  enableCache: true,
  enableRateLimit: true,
  enableCircuitBreaker: true,
  cors: {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'],
    headers: [
      'Content-Type',
      'Accept',
      'Authorization',
      'X-Requested-With',
      'X-Api-Key',
      'X-Request-Id',
    ],
    maxAge: 86400,
  },
  problemBaseUrl: 'about:blank',
};

function parseBool(v: string | undefined): boolean {
  return v === '1' || v === 'true' || v === 'yes';
}

function sortQuery(query: Record<string, string>): string {
  const keys = Object.keys(query);
  if (keys.length === 0) return '';
  if (keys.length === 1) {
    const k = keys[0]!;
    return `${k}=${encodeURIComponent(query[k] ?? '')}`;
  }
  return keys
    .sort()
    .map((k) => `${k}=${encodeURIComponent(query[k] ?? '')}`)
    .join('&');
}

/** Simple, deterministic djb2 hash for ETag generation (zero dependencies). */
export function simpleHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h).toString(16);
}

const sharedEncoder = new TextEncoder();

/** Headers that belong to one client or one exchange and must not be replayed from the cache. */
const UNCACHED_HEADERS = new Set(['set-cookie', 'x-cache', 'x-request-id', 'date']);

function cacheableHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => {
      const key = name.toLowerCase();
      return !UNCACHED_HEADERS.has(key) && !key.includes('ratelimit');
    })
  );
}

/**
 * Builds an internal TighResponse with a pre-serialized Uint8Array body.
 * Pre-serializing ensures hot-path and cache hits never call JSON.stringify repeatedly.
 */
export function jsonBody(
  value: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): TighResponse {
  const body = typeof value === 'string' ? value : JSON.stringify(value);
  const bytes = sharedEncoder.encode(body);
  const etag = `W/"${simpleHash(body)}"`;
  return {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, max-age=0',
      etag,
      ...extraHeaders,
    },
    body: bytes,
  };
}

/**
 * Builds an internal TighResponse with a plain-text Uint8Array body.
 */
export function textBody(
  value: string,
  status = 200,
  extraHeaders: Record<string, string> = {}
): TighResponse {
  const bytes = sharedEncoder.encode(value);
  const etag = `W/"${simpleHash(value)}"`;
  return {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'private, max-age=0',
      etag,
      ...extraHeaders,
    },
    body: bytes,
  };
}

/**
 * Builds an empty TighResponse (e.g. for 204 No Content).
 */
export function emptyBody(
  status = 204,
  extraHeaders: Record<string, string> = {}
): TighResponse {
  return { status, headers: extraHeaders, body: null };
}

/**
 * Builds an RFC 7807 Problem Details response.
 */
export function problemResponse(
  status: number,
  title: string,
  detail?: string,
  type = 'about:blank',
  extraHeaders: Record<string, string> = {}
): TighResponse {
  const body = JSON.stringify({ type, title, status, detail });
  return {
    status,
    headers: {
      'content-type': 'application/problem+json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
    body: sharedEncoder.encode(body),
  };
}

/**
 * Converts an internal TighResponse to a standard Fetch API Response.
 */
export function toWebResponse(res: TighResponse): globalThis.Response {
  const body = res.body === null ? null : (res.body as unknown as BodyInit);
  return new globalThis.Response(body, {
    status: res.status,
    headers: res.headers,
  });
}

/**
 * Converts a Web-standard Request to an internal TighRequest.
 * Automatically decodes and normalizes Unicode/Persian path and query parameters to NFC.
 */
export async function toTighRequest(request: globalThis.Request): Promise<TighRequest> {
  const url = new URL(request.url, 'http://n');
  const pathname = url.pathname;

  // NFC-decode Persian / Unicode path
  const path = pathname.includes('%')
    ? pathname
        .split('/')
        .map((s) => {
          try {
            return decodeURIComponent(s).normalize('NFC');
          } catch {
            return s.normalize('NFC');
          }
        })
        .join('/')
    : pathname.normalize('NFC');

  const query: Record<string, string> = {};
  url.searchParams.forEach((v, k) => {
    query[k] = v.normalize('NFC');
  });

  const headers: Record<string, string> = {};
  request.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });

  let body: unknown = undefined;
  let rawBody: string | Uint8Array | undefined = undefined;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const ct = headers['content-type'] || '';
    try {
      if (ct.includes('application/json')) {
        const text = await request.clone().text();
        rawBody = text;
        body = text.length > 0 ? JSON.parse(text) : undefined;
      } else if (
        ct.includes('application/x-www-form-urlencoded') ||
        ct.includes('multipart/form-data')
      ) {
        const fd = await request.clone().formData();
        const obj: Record<string, unknown> = {};
        fd.forEach((v, k) => {
          obj[k] = v;
        });
        body = obj;
      } else {
        const text = await request.clone().text();
        rawBody = text;
        body = text.length > 0 ? text : undefined;
      }
    } catch {
      body = undefined;
    }
  }

  const clientIp =
    headers['cf-connecting-ip'] ||
    (headers['x-forwarded-for'] ? headers['x-forwarded-for'].split(',')[0]?.trim() : undefined) ||
    headers['x-real-ip'] ||
    'anonymous';

  return {
    method: request.method as HttpMethod,
    path: normalizePath(path),
    url: request.url,
    headers,
    query,
    params: {},
    body,
    rawBody,
    ip: clientIp,
    timestamp: Date.now(),
  };
}

/**
 * TighEngine: High-performance, zero-dependency, multi-runtime TypeScript API Engine.
 */
export class TighEngine implements Engine {
  readonly router: TighRadixRouter;
  readonly cache: PrebuiltCache;
  readonly rateLimiter: TighGcraRateLimiter;
  readonly circuitBreaker: TighCircuitBreaker;
  readonly metrics: TighMetrics;
  private config: EngineConfig;

  private routeDefs: Map<string, EngineRoute> = new Map(); // key: "METHOD path"
  private compiledPipelines: Map<string, RouteHandler> = new Map();
  private routeRateLimiters: Map<string, TighGcraRateLimiter> = new Map();
  private routeCircuitBreakers: Map<string, TighCircuitBreaker> = new Map();
  private namedCircuits: Map<string, TighCircuitBreaker> = new Map();
  private namedLimiters: Map<string, TighGcraRateLimiter> = new Map();
  private healthProbes: Map<string, HealthProbeFn> = new Map();
  private killSwitchState: KillSwitchState = 'ACTIVE';
  private readonly emergencyLimiter: TighGcraRateLimiter;
  private remoteConfigListeners: Array<(config: any) => void> = [];
  private pulseDaemon: TighPulseDaemon | null = null;
  private routeInflight: Map<string, Promise<TighResponse>> = new Map();
  private middlewares: MiddlewareFn[] = [];
  private prebuiltCorsHeaders: Record<string, string>;

  constructor(config: Partial<EngineConfig> = {}) {
    this.config = {
      ...DEFAULT_CONFIG,
      ...config,
      cache: { ...DEFAULT_CONFIG.cache, ...config.cache },
      rateLimit: { ...DEFAULT_CONFIG.rateLimit, ...config.rateLimit },
      circuitBreaker: { ...DEFAULT_CONFIG.circuitBreaker, ...config.circuitBreaker },
      cors: { ...DEFAULT_CONFIG.cors, ...config.cors },
    };
    this.router = new TighRadixRouter();
    this.cache = new PrebuiltCache(this.config.cache);
    this.rateLimiter = new TighGcraRateLimiter(this.config.rateLimit);
    this.emergencyLimiter = new TighGcraRateLimiter({
      ...this.config.rateLimit,
      maxRequests: Math.max(1, Math.floor(this.config.rateLimit.maxRequests * 0.2)),
    });
    this.circuitBreaker = new TighCircuitBreaker(this.config.circuitBreaker);
    this.metrics = new TighMetrics();
    this.prebuiltCorsHeaders = this.buildCorsHeaders();
  }

  private routeKey(method: HttpMethod, path: string): string {
    return `${method} ${normalizePath(path)}`;
  }

  route(definition: EngineRoute): Engine {
    const normalizedPath = normalizePath(definition.path);
    const key = this.routeKey(definition.method, normalizedPath);
    const def: EngineRoute = {
      ...definition,
      path: normalizedPath,
    };
    this.router.addRoute(def.method, def.path, def.handler, []);
    this.routeDefs.set(key, def);

    if (def.rateLimit && typeof def.rateLimit === 'object') {
      this.routeRateLimiters.set(
        key,
        new TighGcraRateLimiter({ ...this.config.rateLimit, ...def.rateLimit })
      );
    }
    if (def.circuitBreaker && typeof def.circuitBreaker === 'object') {
      this.routeCircuitBreakers.set(
        key,
        new TighCircuitBreaker({ ...this.config.circuitBreaker, ...def.circuitBreaker })
      );
    }

    this.compiledPipelines.set(key, this.compileRoutePipeline(key, def));
    return this;
  }

  get(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine {
    return this.register('GET', path, handler, middlewaresOrOptions, options);
  }
  post(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine {
    return this.register('POST', path, handler, middlewaresOrOptions, options);
  }
  put(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine {
    return this.register('PUT', path, handler, middlewaresOrOptions, options);
  }
  delete(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine {
    return this.register('DELETE', path, handler, middlewaresOrOptions, options);
  }
  patch(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine {
    return this.register('PATCH', path, handler, middlewaresOrOptions, options);
  }
  options(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine {
    return this.register('OPTIONS', path, handler, middlewaresOrOptions, options);
  }
  head(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine {
    return this.register('HEAD', path, handler, middlewaresOrOptions, options);
  }

  private register(
    method: HttpMethod,
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine {
    let middlewares: MiddlewareFn[] | undefined;
    let opts: Partial<EngineRoute> | undefined;

    if (Array.isArray(middlewaresOrOptions)) {
      middlewares = middlewaresOrOptions;
      opts = options;
    } else {
      opts = middlewaresOrOptions;
      middlewares = opts?.middlewares;
    }

    const def: EngineRoute = {
      method,
      path,
      handler,
      middlewares,
      cache: opts?.cache,
      rateLimit: opts?.rateLimit,
      circuitBreaker: opts?.circuitBreaker,
    };
    return this.route(def);
  }

  use(middleware: MiddlewareFn): Engine {
    this.middlewares.push(middleware);
    // Clear compiled pipelines so they lazily recompile with the new global middleware
    this.compiledPipelines.clear();
    return this;
  }

  group(prefix: string, callback: (router: Engine) => void): Engine {
    const normalizedPrefix = normalizePath(prefix);
    const subEngine: Engine = {
      metrics: this.metrics,
      route: (def: EngineRoute) => {
        const fullPath = normalizePath(`${normalizedPrefix}/${def.path.replace(/^\//, '')}`);
        return this.route({ ...def, path: fullPath });
      },
      get: (path, handler, arg3, arg4) =>
        this.get(normalizePath(`${normalizedPrefix}/${path.replace(/^\//, '')}`), handler, arg3 as any, arg4),
      post: (path, handler, arg3, arg4) =>
        this.post(normalizePath(`${normalizedPrefix}/${path.replace(/^\//, '')}`), handler, arg3 as any, arg4),
      put: (path, handler, arg3, arg4) =>
        this.put(normalizePath(`${normalizedPrefix}/${path.replace(/^\//, '')}`), handler, arg3 as any, arg4),
      delete: (path, handler, arg3, arg4) =>
        this.delete(normalizePath(`${normalizedPrefix}/${path.replace(/^\//, '')}`), handler, arg3 as any, arg4),
      patch: (path, handler, arg3, arg4) =>
        this.patch(normalizePath(`${normalizedPrefix}/${path.replace(/^\//, '')}`), handler, arg3 as any, arg4),
      options: (path, handler, arg3, arg4) =>
        this.options(normalizePath(`${normalizedPrefix}/${path.replace(/^\//, '')}`), handler, arg3 as any, arg4),
      head: (path, handler, arg3, arg4) =>
        this.head(normalizePath(`${normalizedPrefix}/${path.replace(/^\//, '')}`), handler, arg3 as any, arg4),
      use: (mw) => {
        this.use(async (req, next) => {
          if (req.path.startsWith(normalizedPrefix)) {
            return mw(req, next);
          }
          return next();
        });
        return subEngine;
      },
      group: (subPrefix, subCb) =>
        this.group(normalizePath(`${normalizedPrefix}/${subPrefix.replace(/^\//, '')}`), subCb),
      handle: (m, p, r) => this.handle(m, p, r),
      flushMetrics: () => this.flushMetrics(),
      invalidateCache: (p) => this.invalidateCache(p),
      invalidateTag: (t) => this.invalidateTag(t),
      warmCache: (k, v, ttl, meta) => this.warmCache(k, v, ttl, meta),
      useCircuit: (name, cfg) => this.useCircuit(name, cfg),
      useLimiter: (name, cfg) => this.useLimiter(name, cfg),
      registerProbe: (name, fn) => {
        this.registerProbe(name, fn);
        return subEngine;
      },
      runHealthProbes: () => this.runHealthProbes(),
      setKillSwitch: (s) => this.setKillSwitch(s),
      getKillSwitch: () => this.getKillSwitch(),
      updateConfig: (p) => this.updateConfig(p),
      applyRemoteControl: (p) => this.applyRemoteControl(p),
      onRemoteConfig: (l) => this.onRemoteConfig(l),
      startPulse: (c) => this.startPulse(c),
      destroy: () => this.destroy(),
      fetch: (r) => this.fetch(r),
    };

    callback(subEngine);
    return this;
  }

  private buildCorsHeaders(): Record<string, string> {
    const c = this.config.cors;
    const origin = Array.isArray(c.origin) ? c.origin.join(', ') : c.origin;
    const headers: Record<string, string> = {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': c.methods.join(', '),
      'access-control-allow-headers': c.headers.join(', '),
      'access-control-max-age': String(c.maxAge),
    };
    if (c.credentials) {
      headers['access-control-allow-credentials'] = 'true';
    }
    return headers;
  }

  /**
   * Compiles the middleware + telemetry + S3-FIFO cache + single-flight + SWR + circuit breaker
   * pipeline ONCE per route, avoiding per-request array/closure allocations on the hot path.
   */
  private compileRoutePipeline(key: string, def: EngineRoute): RouteHandler {
    const middlewares: MiddlewareFn[] = [
      ...this.middlewares,
      ...(def.middlewares || []),
    ];

    // 1. Per-route GCRA rate limiter (if configured on route)
    const routeLimiter = this.routeRateLimiters.get(key);
    if (routeLimiter) {
      middlewares.push(async (r, next) => {
        const res = routeLimiter.check(r);
        const rlHeaders = routeLimiter.headers(res);
        if (!res.allowed) {
          return jsonBody(
            { error: 'Too Many Requests', message: 'Route rate limit exceeded' },
            429,
            rlHeaders
          );
        }
        const downstream = await next();
        return {
          ...downstream,
          headers: { ...rlHeaders, ...downstream.headers },
        };
      });
    }

    // 2. Metrics tracking middleware
    if (this.config.enableMetrics) {
      middlewares.push(async (r, next) => {
        const started = performance.now();
        try {
          const response = await next();
          this.metrics.recordRequest(
            r.method,
            def.path,
            response.status,
            performance.now() - started
          );
          return response;
        } catch (error) {
          this.metrics.recordRequest(
            r.method,
            def.path,
            500,
            performance.now() - started
          );
          throw error;
        }
      });
    }

    // 3. Zero-Decode PrebuiltCache + True Single-Flight Coalescing + Stale-While-Revalidate (SWR)
    if (this.config.enableCache && def.cache) {
      const cacheConfig = def.cache;
      const keyFn = cacheConfig.key;
      const shouldCacheFn = cacheConfig.shouldCache;
      const ttl = cacheConfig.ttl;
      const swr = cacheConfig.swr;
      const tags = cacheConfig.tags;

      middlewares.push(async (r, next) => {
        const cc = r.headers['cache-control'] || '';
        const bypass =
          parseBool(r.query.random) ||
          cc.includes('no-cache') ||
          cc.includes('no-store') ||
          (shouldCacheFn && !shouldCacheFn(r));

        if (bypass) return next();

        const cacheKey = keyFn
          ? keyFn(r)
          : `${r.method}:${r.path}?${sortQuery(r.query)}`;

        // Fast-path zero-decode lookup
        const entry = this.cache.getEntry(cacheKey);
        if (entry) {
          const { item, isStale } = entry;
          if (isStale) {
            // Stale-While-Revalidate: trigger non-blocking background refresh
            if (!this.routeInflight.has(cacheKey)) {
              const bgPromise = (async () => {
                try {
                  const fresh = await next();
                  if (fresh.status >= 200 && fresh.status < 300 && fresh.body !== null) {
                    this.cache.set(cacheKey, fresh.body, ttl, {
                      swr,
                      etag: fresh.headers.etag,
                      contentType: fresh.headers['content-type'],
                      status: fresh.status,
                      tags,
                      headers: cacheableHeaders(fresh.headers),
                    });
                  }
                  return fresh;
                } finally {
                  this.routeInflight.delete(cacheKey);
                }
              })();
              this.routeInflight.set(cacheKey, bgPromise);
            }
          }

          return {
            status: item.status ?? 200,
            headers: {
              'content-type': item.contentType ?? 'application/json; charset=utf-8',
              'cache-control': 'private, max-age=0',
              ...item.headers,
              ...(item.etag ? { etag: item.etag } : {}),
              'x-cache': isStale ? 'STALE' : 'HIT',
            },
            body: item.value,
          };
        }

        // True Single-Flight Request Coalescing on Cold Cache Miss
        const existingInflight = this.routeInflight.get(cacheKey);
        if (existingInflight) {
          const coalesced = await existingInflight;
          return {
            ...coalesced,
            headers: { ...coalesced.headers, 'x-cache': 'HIT' },
          };
        }

        const flightPromise = (async () => {
          try {
            const response = await next();
            if (response.status >= 200 && response.status < 300 && response.body !== null) {
              this.cache.set(cacheKey, response.body, ttl, {
                swr,
                etag: response.headers.etag,
                contentType: response.headers['content-type'],
                status: response.status,
                tags,
                headers: cacheableHeaders(response.headers),
              });
            }
            return response;
          } finally {
            this.routeInflight.delete(cacheKey);
          }
        })();

        this.routeInflight.set(cacheKey, flightPromise);
        const response = await flightPromise;
        return {
          ...response,
          headers: { ...response.headers, 'x-cache': 'MISS' },
        };
      });
    }

    // 4. Circuit breaker around actual route handler
    const routeCb =
      def.circuitBreaker === false
        ? null
        : this.routeCircuitBreakers.get(key) ??
          (this.config.enableCircuitBreaker ? this.circuitBreaker : null);

    const terminalHandler: RouteHandler = routeCb
      ? (r: TighRequest) => routeCb.execute(() => def.handler(r))
      : (r: TighRequest) => def.handler(r);

    // Compose middleware chain right-to-left into a single function
    let composed: RouteHandler = terminalHandler;
    for (let i = middlewares.length - 1; i >= 0; i--) {
      const mw = middlewares[i]!;
      const nextHandler = composed;
      composed = (req: TighRequest) => Promise.resolve(mw(req, () => Promise.resolve(nextHandler(req))));
    }

    return composed;
  }

  private isHealthOrTelemetryPath(normalizedPath: string): boolean {
    return (
      normalizedPath === '/health' ||
      normalizedPath === '/metrics' ||
      normalizedPath === '/telemetry' ||
      normalizedPath.endsWith('/health') ||
      normalizedPath.endsWith('/metrics') ||
      normalizedPath.endsWith('/telemetry')
    );
  }

  async handle(method: HttpMethod, path: string, req: TighRequest): Promise<TighResponse> {
    const corsHeaders = this.prebuiltCorsHeaders;
    const normalized = normalizePath(path);
    req.path = normalized;

    // 0. Control-Plane Kill-Switch Enforcement
    if (this.killSwitchState === 'SUSPENDED') {
      if (this.config.enableMetrics) {
        this.metrics.recordRequest(method, normalized, 503, 0);
      }
      return problemResponse(
        503,
        'Service Suspended',
        'Service suspended by control plane',
        this.config.problemBaseUrl || 'about:blank',
        corsHeaders
      );
    }

    if (this.killSwitchState === 'MAINTENANCE' && !this.isHealthOrTelemetryPath(normalized)) {
      if (this.config.enableMetrics) {
        this.metrics.recordRequest(method, normalized, 503, 0);
      }
      return problemResponse(
        503,
        'Service Unavailable',
        'Service is currently in maintenance mode',
        this.config.problemBaseUrl || 'about:blank',
        { ...corsHeaders, 'Retry-After': '60' }
      );
    }

    // Fast-path OPTIONS handling for CORS preflight
    if (method === 'OPTIONS') {
      return {
        ...emptyBody(204),
        headers: { ...corsHeaders },
      };
    }

    if (this.killSwitchState === 'THROTTLED') {
      const emergencyRate = this.emergencyLimiter.check(req);
      const emergencyHeaders = this.emergencyLimiter.headers(emergencyRate);
      if (!emergencyRate.allowed) {
        if (this.config.enableMetrics) {
          this.metrics.recordRequest(method, normalized, 429, 0);
        }
        return jsonBody(
          { error: 'Too Many Requests', message: 'Emergency throttle limit exceeded' },
          429,
          { ...corsHeaders, ...emergencyHeaders }
        );
      }
    }

    // HEAD requests match GET routes
    const matchMethod = method === 'HEAD' ? 'GET' : method;
    const match = this.router.match(matchMethod, normalized);

    if (!match) {
      const res = problemResponse(
        404,
        'Not Found',
        `No route found for ${method} ${normalized}`,
        this.config.problemBaseUrl || 'about:blank'
      );
      if (this.config.enableMetrics) {
        this.metrics.recordRequest(method, normalized, 404, 0);
      }
      return { ...res, headers: { ...res.headers, ...corsHeaders } };
    }

    req.params = match.params;
    const key = this.routeKey(match.route.method, match.route.path);
    const def = this.routeDefs.get(key)!;

    // Global rate limiter check (unless explicitly disabled on this route via rateLimit: false)
    let rateHeaders: Record<string, string> = {};
    if (this.config.enableRateLimit && def.rateLimit !== false) {
      const rateResult = this.rateLimiter.check(req);
      rateHeaders = this.rateLimiter.headers(rateResult);
      if (!rateResult.allowed) {
        if (this.config.enableMetrics) {
          this.metrics.recordRequest(method, normalized, 429, 0);
        }
        return jsonBody(
          { error: 'Too Many Requests', message: 'Rate limit exceeded' },
          429,
          { ...corsHeaders, ...rateHeaders }
        );
      }
    }

    let pipeline = this.compiledPipelines.get(key);
    if (!pipeline) {
      pipeline = this.compileRoutePipeline(key, def);
      this.compiledPipelines.set(key, pipeline);
    }

    let response: TighResponse;
    try {
      response = await pipeline(req);
    } catch (error) {
      const err = error as Error;
      if (err instanceof CircuitOpenError) {
        response = jsonBody(
          {
            error: 'Service Unavailable',
            message: 'Circuit breaker is open. Please retry later.',
          },
          503,
          { 'retry-after': String(err.retryAfter) }
        );
      } else {
        response = problemResponse(
          500,
          'Internal Server Error',
          err.message || 'Unknown server error',
          this.config.problemBaseUrl || 'about:blank'
        );
      }
    }

    // HEAD requests return response headers with null body
    if (method === 'HEAD') {
      response = { ...response, body: null };
    }

    if (parseBool(req.query.random)) {
      response = {
        ...response,
        headers: { ...response.headers, 'cache-control': 'no-store' },
      };
    }

    // Conditional HTTP Revalidation: 304 Not Modified
    const inm = req.headers['if-none-match'];
    if (inm && response.headers.etag && inm === response.headers.etag) {
      response = {
        status: 304,
        headers: {
          etag: response.headers.etag,
          'cache-control': response.headers['cache-control'] ?? 'private, max-age=0',
          ...(response.headers['x-cache'] ? { 'x-cache': response.headers['x-cache'] } : {}),
        },
        body: null,
      };
    }

    return {
      ...response,
      headers: { ...corsHeaders, ...rateHeaders, ...response.headers },
    };
  }

  async fetch(request: globalThis.Request): Promise<globalThis.Response> {
    const ourReq = await toTighRequest(request);
    const res = await this.handle(ourReq.method, ourReq.path, ourReq);
    return toWebResponse(res);
  }

  /**
   * Registers or retrieves a named standalone circuit breaker on the engine instance.
   */
  useCircuit(name: string, config?: Partial<CircuitBreakerConfig>): TighCircuitBreaker {
    const existing = this.namedCircuits.get(name);
    if (existing) {
      if (config) {
        existing.updateConfig(config);
      }
      return existing;
    }
    const cb = new TighCircuitBreaker({ ...this.config.circuitBreaker, ...config });
    this.namedCircuits.set(name, cb);
    return cb;
  }

  /**
   * Registers or retrieves a named standalone GCRA rate limiter on the engine instance.
   */
  useLimiter(name: string, config?: Partial<RateLimitConfig>): TighGcraRateLimiter {
    const existing = this.namedLimiters.get(name);
    if (existing) {
      if (config) {
        existing.updateConfig(config);
      }
      return existing;
    }
    const limiter = new TighGcraRateLimiter({ ...this.config.rateLimit, ...config });
    this.namedLimiters.set(name, limiter);
    return limiter;
  }

  /**
   * Registers a named health check probe function.
   */
  registerProbe(name: string, probeFn: HealthProbeFn): Engine {
    this.healthProbes.set(name, probeFn);
    return this;
  }

  /**
   * Executes all registered health check probes and returns an aggregated status report.
   */
  async runHealthProbes(): Promise<HealthReport> {
    const probes: Record<string, HealthProbeResult> = {};
    const entries = [...this.healthProbes.entries()];

    await Promise.all(
      entries.map(async ([name, probeFn]) => {
        const started = performance.now();
        try {
          const res = await probeFn();
          const latencyMs = Number((performance.now() - started).toFixed(2));
          if (typeof res === 'boolean') {
            probes[name] = {
              status: res ? 'healthy' : 'unhealthy',
              latencyMs,
            };
          } else {
            probes[name] = {
              ...res,
              latencyMs: res.latencyMs ?? latencyMs,
            };
          }
        } catch (err) {
          const latencyMs = Number((performance.now() - started).toFixed(2));
          probes[name] = {
            status: 'unhealthy',
            latencyMs,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })
    );

    let status: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';
    for (const probe of Object.values(probes)) {
      if (probe.status === 'unhealthy') {
        status = 'unhealthy';
        break;
      }
      if (probe.status === 'degraded') {
        status = 'degraded';
      }
    }

    return {
      ok: status === 'healthy',
      status,
      timestamp: Date.now(),
      probes,
    };
  }

  /**
   * Sets the engine runtime kill-switch state.
   */
  setKillSwitch(state: KillSwitchState): void {
    this.killSwitchState = state;
  }

  /**
   * Gets the current engine runtime kill-switch state.
   */
  getKillSwitch(): KillSwitchState {
    return this.killSwitchState;
  }

  /**
   * Dynamically mutates engine, rate limiter, and circuit breaker configuration in-place.
   */
  updateConfig(partial: Partial<EngineConfig>): void {
    this.config = {
      ...this.config,
      ...partial,
      cache: { ...this.config.cache, ...partial.cache },
      rateLimit: { ...this.config.rateLimit, ...partial.rateLimit },
      circuitBreaker: { ...this.config.circuitBreaker, ...partial.circuitBreaker },
      cors: { ...this.config.cors, ...partial.cors },
    };

    if (partial.rateLimit) {
      this.rateLimiter.updateConfig(this.config.rateLimit);
      this.emergencyLimiter.updateConfig({
        ...this.config.rateLimit,
        maxRequests: Math.max(1, Math.floor(this.config.rateLimit.maxRequests * 0.2)),
      });
      for (const [key, limiter] of this.routeRateLimiters.entries()) {
        const def = this.routeDefs.get(key);
        limiter.updateConfig({
          ...this.config.rateLimit,
          ...(def?.rateLimit && typeof def.rateLimit === 'object' ? def.rateLimit : {}),
        });
      }
    }

    if (partial.circuitBreaker) {
      this.circuitBreaker.updateConfig(this.config.circuitBreaker);
      for (const [key, cb] of this.routeCircuitBreakers.entries()) {
        const def = this.routeDefs.get(key);
        cb.updateConfig({
          ...this.config.circuitBreaker,
          ...(def?.circuitBreaker && typeof def.circuitBreaker === 'object'
            ? def.circuitBreaker
            : {}),
        });
      }
    }

    if (partial.cors) {
      this.prebuiltCorsHeaders = this.buildCorsHeaders();
    }

    if (
      partial.enableMetrics !== undefined ||
      partial.enableCache !== undefined ||
      partial.enableCircuitBreaker !== undefined
    ) {
      this.compiledPipelines.clear();
    }
  }

  /**
   * Applies a remote control-plane payload (kill-switch, circuit overrides, cache invalidations,
   * and custom typed remoteConfig broadcast).
   */
  applyRemoteControl<T = Record<string, unknown>>(payload: RemoteControlPayload<T>): void {
    if (payload.killSwitch) {
      this.setKillSwitch(payload.killSwitch);
    }

    if (payload.engineConfig) {
      this.updateConfig(payload.engineConfig);
    }

    if (payload.circuitOverrides) {
      for (const [name, state] of Object.entries(payload.circuitOverrides)) {
        if (name === 'global' || name === 'default') {
          this.circuitBreaker.forceState(state);
        }
        this.useCircuit(name).forceState(state);
        const routeCb = this.routeCircuitBreakers.get(name);
        if (routeCb) {
          routeCb.forceState(state);
        }
      }
    }

    if (payload.rateLimitOverrides) {
      for (const [name, cfg] of Object.entries(payload.rateLimitOverrides)) {
        this.useLimiter(name, cfg);
      }
    }

    if (payload.cacheInvalidations) {
      if (Array.isArray(payload.cacheInvalidations)) {
        for (const item of payload.cacheInvalidations) {
          this.invalidateTag(item);
          this.invalidateCache(item);
        }
      } else {
        if (payload.cacheInvalidations.tags) {
          for (const tag of payload.cacheInvalidations.tags) {
            this.invalidateTag(tag);
          }
        }
        if (payload.cacheInvalidations.patterns) {
          for (const pattern of payload.cacheInvalidations.patterns) {
            this.invalidateCache(pattern);
          }
        }
      }
    }

    if (payload.remoteConfig !== undefined) {
      for (const listener of this.remoteConfigListeners) {
        listener(payload.remoteConfig);
      }
    }
  }

  /**
   * Subscribes to custom remote configuration updates broadcast via `applyRemoteControl`.
   * Returns an unsubscribe function.
   */
  onRemoteConfig<T = Record<string, unknown>>(listener: (config: T) => void): () => void {
    this.remoteConfigListeners.push(listener);
    return () => {
      const idx = this.remoteConfigListeners.indexOf(listener);
      if (idx > -1) {
        this.remoteConfigListeners.splice(idx, 1);
      }
    };
  }

  /**
   * Starts the periodic control-plane pulse daemon if `config.endpointUrl` is non-empty.
   */
  startPulse(config: PulseConfig): TighPulseDaemon {
    if (this.pulseDaemon) {
      this.pulseDaemon.stop();
      this.pulseDaemon = null;
    }
    const daemon = new TighPulseDaemon(this, config);
    if (!config?.endpointUrl || config.endpointUrl.trim() === '') {
      return daemon;
    }
    this.pulseDaemon = daemon;
    this.pulseDaemon.start();
    return this.pulseDaemon;
  }

  /**
   * Stops the active control-plane pulse daemon if running.
   */
  stopPulse(): void {
    if (this.pulseDaemon) {
      this.pulseDaemon.stop();
      this.pulseDaemon = null;
    }
  }

  /**
   * Pre-warms a serialized JSON value directly into S3-FIFO PrebuiltCache with ETag & tags.
   */
  warmCache(key: string, value: unknown, ttl?: number, meta?: CacheItemMeta): void {
    const bodyStr = typeof value === 'string' ? value : JSON.stringify(value);
    const bytes = sharedEncoder.encode(bodyStr);
    const etag = `W/"${simpleHash(bodyStr)}"`;
    this.cache.set(key, bytes, ttl, {
      etag,
      contentType: 'application/json; charset=utf-8',
      status: 200,
      ...meta,
    });
  }

  flushMetrics(): MetricsSnapshot {
    const cStats = this.cache.getStats();
    this.metrics.updateCacheStats(
      cStats.hits,
      cStats.misses,
      cStats.size,
      cStats.memoryBytes
    );
    const rlStats = this.rateLimiter.getStats();
    this.metrics.updateRateLimitStats(
      rlStats.totalRequests,
      rlStats.rejected,
      rlStats.byKey
    );
    this.metrics.updateCircuitBreakerStats(this.circuitBreaker.getStats());

    const namedCircuitsStats: Record<string, CircuitBreakerStats> = {};
    for (const [name, cb] of this.namedCircuits.entries()) {
      namedCircuitsStats[name] = cb.getStats();
    }
    this.metrics.updateNamedCircuits(namedCircuitsStats);

    const namedLimitersStats: Record<string, { totalRequests: number; rejected: number }> = {};
    for (const [name, limiter] of this.namedLimiters.entries()) {
      const s = limiter.getStats();
      namedLimitersStats[name] = {
        totalRequests: s.totalRequests,
        rejected: s.rejected,
      };
    }
    this.metrics.updateNamedLimiters(namedLimitersStats);

    return this.metrics.snapshot();
  }

  invalidateCache(pattern: string): number {
    return this.cache.invalidatePattern(pattern);
  }

  invalidateTag(tag: string): number {
    return this.cache.invalidateTag(tag);
  }

  destroy(): void {
    this.stopPulse();
    this.cache.destroy();
    this.rateLimiter.destroy();
    this.emergencyLimiter.destroy();
    for (const rl of this.routeRateLimiters.values()) rl.destroy();
    this.routeRateLimiters.clear();
    for (const rl of this.namedLimiters.values()) rl.destroy();
    this.namedLimiters.clear();
    this.circuitBreaker.reset();
    for (const cb of this.routeCircuitBreakers.values()) cb.reset();
    this.routeCircuitBreakers.clear();
    for (const cb of this.namedCircuits.values()) cb.reset();
    this.namedCircuits.clear();
    this.healthProbes.clear();
    this.remoteConfigListeners = [];
    this.routeDefs.clear();
    this.compiledPipelines.clear();
    this.routeInflight.clear();
    this.metrics.reset();
  }
}
