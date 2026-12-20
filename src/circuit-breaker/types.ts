/**
 * States of the circuit breaker state machine.
 */
export type CircuitState = 'closed' | 'open' | 'half-open';

/**
 * Circuit breaker configuration parameters.
 */
export interface CircuitBreakerConfig {
  /** Number of consecutive failures before tripping to open */
  failureThreshold: number;
  /** Duration in milliseconds the circuit remains open before entering half-open */
  recoveryTimeout: number;
  /** Number of trial requests allowed in half-open state */
  halfOpenMaxAttempts: number;
  /** Rolling monitoring period in milliseconds */
  monitoringPeriod: number;
}

/**
 * Circuit breaker telemetry statistics.
 */
export interface CircuitBreakerStats {
  state: CircuitState;
  failures: number;
  successes: number;
  totalTrips: number;
}
