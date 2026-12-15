/**
 * Persistent Chrome Native Messaging client with request/response correlation.
 */

export const HOST_NAME = "com.ndr.validation.host";
const DEFAULT_TIMEOUT_MS = 30000;

export class NativeHostError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "NativeHostError";
    this.code = code || "NATIVE_HOST_ERROR";
    this.details = details;
  }
}

export class NativeMessagingClient {
  constructor(hostName = HOST_NAME) {
    this.hostName = hostName;
    this.port = null;
    this.pending = new Map();
    this.connected = false;
    this.lastDisconnectError = null;
    this.listeners = new Set();
  }

  onStatusChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emitStatus() {
    for (const fn of this.listeners) {
      try {
        fn({
          connected: this.connected,
          lastError: this.lastDisconnectError,
        });
      } catch (_) {
        // Ignore listener exceptions
      }
    }
  }

  ensureConnected() {
    if (this.port && this.connected) {
      return this.port;
    }
    this.lastDisconnectError = null;
    const port = chrome.runtime.connectNative(this.hostName);
    this.port = port;
    this.connected = true;

    port.onMessage.addListener((msg) => {
      const reqId = msg && msg.request_id;
      if (!reqId || !this.pending.has(reqId)) {
        return;
      }
      const entry = this.pending.get(reqId);
      this.pending.delete(reqId);
      clearTimeout(entry.timer);

      if (msg.ok) {
        entry.resolve(msg.data || {});
      } else {
        const err = msg.error || {};
        entry.reject(
          new NativeHostError(
            err.code || "HOST_ERROR",
            err.message || "Unknown native host error.",
            err.details || {}
          )
        );
      }
    });

    port.onDisconnect.addListener(() => {
      const runtimeErr = chrome.runtime.lastError ? chrome.runtime.lastError.message : null;
      this.connected = false;
      this.port = null;
      this.lastDisconnectError = runtimeErr || "Native Messaging host disconnected.";

      for (const [reqId, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(
          new NativeHostError(
            "NATIVE_DISCONNECTED",
            this.lastDisconnectError
          )
        );
        this.pending.delete(reqId);
      }
      this._emitStatus();
    });

    this._emitStatus();
    return port;
  }

  async request(action, profileUuid = null, payload = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const requestId = crypto.randomUUID();
    const port = this.ensureConnected();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(requestId)) {
          this.pending.delete(requestId);
          reject(
            new NativeHostError(
              "NATIVE_TIMEOUT",
              `Native host request '${action}' timed out after ${timeoutMs}ms.`
            )
          );
        }
      }, timeoutMs);

      this.pending.set(requestId, { resolve, reject, timer });
      try {
        port.postMessage({
          request_id: requestId,
          action,
          profile_uuid: profileUuid,
          payload,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new NativeHostError("POST_FAILED", err.message || String(err)));
      }
    });
  }

  disconnect() {
    if (this.port) {
      try {
        this.port.disconnect();
      } catch (_) {
        // Ignore
      }
      this.port = null;
      this.connected = false;
      this._emitStatus();
    }
  }
}

export const nativeClient = new NativeMessagingClient();
