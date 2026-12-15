/**
 * Centralized Chrome DevTools Protocol (chrome.debugger) helper for
 * bound-tab operations: file input injection and trusted element clicks.
 */

export function attachDebugger(debuggee) {
  return new Promise((resolve, reject) => {
    chrome.debugger.attach(debuggee, "1.3", () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

export function detachDebugger(debuggee) {
  return new Promise((resolve) => {
    chrome.debugger.detach(debuggee, () => {
      resolve();
    });
  });
}

export function sendCdp(debuggee, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand(debuggee, method, params, (result) => {
      if (chrome.runtime.lastError) {
        reject(new Error(`${method}: ${chrome.runtime.lastError.message}`));
      } else {
        resolve(result || {});
      }
    });
  });
}

export async function dispatchTrustedClickAt(tabId, x, y) {
  const debuggee = { tabId };
  await attachDebugger(debuggee);
  try {
    await sendCdp(debuggee, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      button: "none",
      clickCount: 0,
    });
    await sendCdp(debuggee, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await sendCdp(debuggee, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
  } finally {
    await detachDebugger(debuggee);
  }
}
