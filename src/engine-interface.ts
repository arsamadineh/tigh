import type { TighCircuitBreaker } from './circuit-breaker/circuit-breaker';
import type { TighGcraRateLimiter } from './rate-limiter/gcra';
import type { TighMetrics } from './telemetry/metrics';
import type {
  CircuitBreakerConfig,
  EngineConfig,
  EngineRoute,
  HealthProbeResult,
  HealthReport,
  HttpMethod,
  KillSwitchState,
  MetricsSnapshot,
  MiddlewareFn,
  PulseConfig,
  RateLimitConfig,
  RemoteControlPayload,
  RouteHandler,
  TighRequest,
  TighResponse,
} from './types';

/**
 * Unified Engine interface.
 */
export interface Engine {
  readonly metrics: TighMetrics;
  route(definition: EngineRoute): Engine;
  get(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine;
  post(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine;
  put(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine;
  delete(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine;
  patch(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine;
  options(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine;
  head(
    path: string,
    handler: RouteHandler,
    middlewaresOrOptions?: MiddlewareFn[] | Partial<EngineRoute>,
    options?: Partial<EngineRoute>
  ): Engine;
  use(middleware: MiddlewareFn): Engine;
  group(prefix: string, callback: (router: Engine) => void): Engine;
  handle(method: HttpMethod, path: string, req: TighRequest): Promise<TighResponse>;
  flushMetrics(): MetricsSnapshot;
  invalidateCache(pattern: string): number;
  invalidateTag?(tag: string): number;
  warmCache(
    key: string,
    value: unknown,
    ttl?: number,
    meta?: { swr?: number; tags?: string[] }
  ): void;
  useCircuit(name: string, config?: Partial<CircuitBreakerConfig>): TighCircuitBreaker;
  useLimiter(name: string, config?: Partial<RateLimitConfig>): TighGcraRateLimiter;
  registerProbe(
    name: string,
    probeFn: () => Promise<HealthProbeResult | boolean> | HealthProbeResult | boolean
  ): Engine;
  runHealthProbes(): Promise<HealthReport>;
  setKillSwitch(state: KillSwitchState): void;
  getKillSwitch(): KillSwitchState;
  updateConfig(partial: Partial<EngineConfig>): void;
  applyRemoteControl<T = Record<string, unknown>>(payload: RemoteControlPayload<T>): void;
  onRemoteConfig<T = Record<string, unknown>>(listener: (config: T) => void): () => void;
  startPulse(config: PulseConfig): void;
  destroy(): void;
  /** Web-standard Fetch API boundary */
  fetch(request: globalThis.Request): Promise<globalThis.Response>;
}
