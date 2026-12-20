import type { Engine } from '../engine-interface';
import type { PulseConfig, RemoteControlPayload } from '../types';
import { signHmacSha256, verifyHmacSignature } from '../crypto';

/**
 * TighPulseDaemon: Opt-in background telemetry push & remote control-plane polling daemon.
 */
export class TighPulseDaemon {
  private readonly engine: Engine;
  private readonly config: Required<PulseConfig>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(engine: Engine, config: PulseConfig) {
    this.engine = engine;
    this.config = {
      endpointUrl: config.endpointUrl,
      deploymentId: config.deploymentId,
      hmacSecret: config.hmacSecret,
      intervalMs: config.intervalMs ?? 5000,
      timeoutMs: config.timeoutMs ?? 3000,
      signatureHeader: config.signatureHeader ?? 'x-tigh-signature',
      deploymentHeader: config.deploymentHeader ?? 'x-tigh-instance',
    };
  }

  /**
   * Starts the periodic background pulse timer if `endpointUrl` is non-empty.
   */
  start(): this {
    this.stop();
    if (!this.config.endpointUrl || this.config.endpointUrl.trim() === '') {
      return this;
    }
    this.running = true;
    this.timer = setInterval(() => {
      void this.pulseOnce();
    }, this.config.intervalMs);

    if (typeof (this.timer as any)?.unref === 'function') {
      (this.timer as any).unref();
    }
    return this;
  }

  /**
   * Executes a single telemetry push and processes any signed remoteControl directives.
   * Never throws so a downed control plane cannot disrupt the application.
   */
  async pulseOnce(): Promise<boolean> {
    if (!this.config.endpointUrl || this.config.endpointUrl.trim() === '') {
      return false;
    }
    try {
      const metrics = this.engine.flushMetrics();
      const health = await this.engine.runHealthProbes();

      const bodyObj = {
        deploymentId: this.config.deploymentId,
        timestamp: Date.now(),
        killSwitch: this.engine.getKillSwitch(),
        metrics,
        health,
      };

      const bodyJson = JSON.stringify(bodyObj);
      const hmac = signHmacSha256(this.config.hmacSecret, bodyJson);

      const response = await globalThis.fetch(this.config.endpointUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          [this.config.signatureHeader]: `sha256=${hmac}`,
          [this.config.deploymentHeader]: this.config.deploymentId,
        },
        body: bodyJson,
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });

      if (!response.ok) {
        return false;
      }

      const rawText = await response.text();
      if (!rawText) {
        return true;
      }

      const parsed = JSON.parse(rawText) as {
        remoteControl?: RemoteControlPayload;
        signature?: string;
      };

      if (parsed && typeof parsed.remoteControl === 'object' && parsed.remoteControl !== null) {
        const headerSig =
          response.headers.get(this.config.signatureHeader) ||
          response.headers.get(this.config.signatureHeader.toLowerCase());
        const bodySig =
          typeof parsed.signature === 'string'
            ? parsed.signature
            : typeof parsed.remoteControl.signature === 'string'
            ? parsed.remoteControl.signature
            : undefined;
        const signature = headerSig || bodySig;

        if (signature) {
          const { signature: _embeddedSig, ...cleanControl } = parsed.remoteControl;
          const controlJson = JSON.stringify(cleanControl);

          const isValidControl =
            verifyHmacSignature(this.config.hmacSecret, controlJson, signature) ||
            verifyHmacSignature(this.config.hmacSecret, rawText, signature);

          if (isValidControl) {
            this.engine.applyRemoteControl(cleanControl);
          }
        }
      }

      return true;
    } catch {
      return false;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * Stops the periodic background pulse timer.
   */
  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
