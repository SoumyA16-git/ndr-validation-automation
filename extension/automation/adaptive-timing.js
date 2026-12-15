/**
 * Adaptive timeout controller for low-spec PCs and slow hub internet connections.
 * Automatically stretches timeouts up to 120,000ms (2 minutes) when slowness
 * is observed, without requiring manual configuration.
 */

export const MAX_ADAPTIVE_TIMEOUT_MS = 120000;

export class AdaptiveTiming {
  constructor() {
    this.samples = [];
    this.multiplier = 1.0;
  }

  recordSample(durationMs, expectedBaselineMs = 2000) {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return this.multiplier;
    const ratio = durationMs / Math.max(500, expectedBaselineMs);
    this.samples.push(ratio);
    if (this.samples.length > 8) {
      this.samples.shift();
    }
    const maxRecent = Math.max(...this.samples);
    const avgRecent = this.samples.reduce((a, b) => a + b, 0) / this.samples.length;
    const blended = Math.max(avgRecent, maxRecent * 0.85);
    this.multiplier = Math.min(4.0, Math.max(1.0, Number(blended.toFixed(2))));
    return this.multiplier;
  }

  bumpForSlowness(factor = 1.5) {
    this.multiplier = Math.min(4.0, Number((this.multiplier * factor).toFixed(2)));
    return this.multiplier;
  }

  scale(baseMs, floorMs = baseMs, capMs = MAX_ADAPTIVE_TIMEOUT_MS) {
    const scaled = Math.round(Number(baseMs) * this.multiplier);
    return Math.min(capMs, Math.max(floorMs, scaled));
  }

  getElementTimeout(configBaseMs = 12000) {
    return this.scale(configBaseMs, 12000, MAX_ADAPTIVE_TIMEOUT_MS);
  }

  getNavigationTimeout(configBaseMs = 20000) {
    return this.scale(configBaseMs, 20000, MAX_ADAPTIVE_TIMEOUT_MS);
  }

  getUploadTimeout(configBaseMs = 45000) {
    return this.scale(configBaseMs, 45000, MAX_ADAPTIVE_TIMEOUT_MS);
  }

  getConfirmTimeout(configBaseMs = 30000) {
    return this.scale(configBaseMs, 30000, MAX_ADAPTIVE_TIMEOUT_MS);
  }
}
