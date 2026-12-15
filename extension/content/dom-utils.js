/**
 * Shared DOM utilities using MutationObserver and condition-based waiting.
 * Compatible with classic content-script execution and Node test environments.
 */

(function attachDomUtils(root) {
  function normalizeText(value) {
    return String(value || "")
      .replace(/\u00A0/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function stripRequiredMarker(label) {
    return normalizeText(label).replace(/\s*\*\s*$/, "").trim();
  }

  function isElementVisible(el) {
    if (!el || typeof el.getBoundingClientRect !== "function") {
      return false;
    }
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function setNativeInputValue(inputEl, value) {
    const proto = Object.getPrototypeOf(inputEl);
    const descriptor =
      Object.getOwnPropertyDescriptor(proto, "value") ||
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(inputEl, value);
    } else {
      inputEl.value = value;
    }
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
    inputEl.dispatchEvent(new Event("blur", { bubbles: true }));
  }

  function waitForCondition(predicate, timeoutMs = 12000, intervalMs = 100) {
    return new Promise((resolve, reject) => {
      try {
        const immediate = predicate();
        if (immediate) {
          resolve(immediate);
          return;
        }
      } catch (_) {
        // Continue waiting
      }

      let finished = false;
      let observer = null;
      let pollTimer = null;
      let timeoutTimer = null;

      const cleanup = () => {
        finished = true;
        if (observer) observer.disconnect();
        if (pollTimer) clearInterval(pollTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
      };

      const evaluate = () => {
        if (finished) return;
        try {
          const res = predicate();
          if (res) {
            cleanup();
            resolve(res);
          }
        } catch (_) {
          // Keep waiting until timeout
        }
      };

      if (typeof MutationObserver !== "undefined" && document.body) {
        observer = new MutationObserver(evaluate);
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      }

      pollTimer = setInterval(evaluate, intervalMs);
      timeoutTimer = setTimeout(() => {
        if (finished) return;
        cleanup();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for DOM condition.`));
      }, timeoutMs);
    });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  const api = {
    normalizeText,
    stripRequiredMarker,
    isElementVisible,
    setNativeInputValue,
    waitForCondition,
    sleep,
  };

  root.NdrDomUtils = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
