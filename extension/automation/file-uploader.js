/**
 * Proof file upload via Chrome Debugger API (CDP).
 * Supports direct <input type="file"> (mock forms) and Google Picker modals
 * using:
 *   1. CDP Input.dispatchDragEvent (dragEnter/dragOver/drop) onto the Picker dropzone
 *   2. Page.setInterceptFileChooserDialog + Browse click fallback
 */

import { attachDebugger, detachDebugger, dispatchTrustedClickAt, sendCdp } from "./cdp-helper.js";
import { sendTabCommand } from "./form-detector.js";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function findFileInputInDocument(debuggee) {
  const doc = await sendCdp(debuggee, "DOM.getDocument", { depth: -1, pierce: true });
  if (!doc || !doc.root) return null;

  function walk(node) {
    if (!node) return null;
    if (node.nodeName === "INPUT" && Array.isArray(node.attributes)) {
      for (let i = 0; i < node.attributes.length; i += 2) {
        if (node.attributes[i] === "type" && String(node.attributes[i + 1]).toLowerCase() === "file") {
          return node.nodeId;
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        const found = walk(child);
        if (found) return found;
      }
    }
    if (node.contentDocument) {
      const found = walk(node.contentDocument);
      if (found) return found;
    }
    if (Array.isArray(node.shadowRoots)) {
      for (const sr of node.shadowRoots) {
        const found = walk(sr);
        if (found) return found;
      }
    }
    return null;
  }

  return walk(doc.root);
}

async function setFileInputAndNotify(debuggee, nodeId, filePath) {
  await sendCdp(debuggee, "DOM.setFileInputFiles", {
    nodeId,
    files: [filePath],
  });
  try {
    const resolved = await sendCdp(debuggee, "DOM.resolveNode", { nodeId });
    if (resolved && resolved.object && resolved.object.objectId) {
      await sendCdp(debuggee, "Runtime.callFunctionOn", {
        objectId: resolved.object.objectId,
        functionDeclaration: `function() {
          this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        }`,
      });
    }
  } catch (_) {
    // Non-fatal if node already triggered change natively
  }
}

async function getAllTargets() {
  return new Promise((resolve) => {
    chrome.debugger.getTargets((targets) => {
      resolve(targets || []);
    });
  });
}

// Evaluates inside a document (piercing open Shadow DOMs and accessible same-origin child iframes)
// to locate the Google Picker "Browse" button, dropzone coordinates, or "Upload" tab.
function buildPickerActionExpr(assumePicker) {
  return `(() => {
    function norm(s) {
      return String(s || '').replace(/\\u00A0/g, ' ').replace(/\\s+/g, ' ').trim().toLowerCase();
    }
    function isVis(el) {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const win = el.ownerDocument && el.ownerDocument.defaultView;
      if (!win) return false;
      const st = win.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }
    function queryAllDeep(rootNode, selector) {
      const out = [];
      function walk(node) {
        if (!node) return;
        if (node.querySelectorAll) {
          out.push(...node.querySelectorAll(selector));
          const all = node.querySelectorAll('*');
          for (const el of all) {
            if (el.shadowRoot) walk(el.shadowRoot);
          }
        }
      }
      walk(rootNode);
      return out;
    }
    function scanDoc(doc, offsetX, offsetY, inPickerContext) {
      const urlStr = String((doc.location && doc.location.href) || '');
      const hasInsertDialog = queryAllDeep(doc, '[role="dialog"]').some((d) =>
        isVis(d) && /insert file|upload 1 supported file/i.test(norm(d.textContent))
      );
      const isPicker = inPickerContext || hasInsertDialog || /(picker|drive\\.google\\.com)/i.test(urlStr);
      if (isPicker) {
        const btns = queryAllDeep(doc, 'button, [role="button"], input[type="button"], a[role="button"]');
        const browse = btns.find((el) => {
          if (!isVis(el)) return false;
          const txt = norm(el.getAttribute('aria-label') || el.textContent || el.value);
          return txt === 'browse' || txt === 'select a file from your device';
        });
        if (browse) {
          browse.scrollIntoView({ block: 'center', inline: 'center' });
          const r = browse.getBoundingClientRect();
          // Prefer the actual dropzone container containing "drag a file" text if visible
          const dropTextEl = queryAllDeep(doc, 'div, span, p').find((el) =>
            isVis(el) && /drag a file to upload/i.test(norm(el.textContent))
          );
          let dropX = Math.round(offsetX + r.left + r.width / 2);
          let dropY = Math.max(20, Math.round(offsetY + r.top - 45));
          if (dropTextEl) {
            const dr = dropTextEl.getBoundingClientRect();
            dropX = Math.round(offsetX + dr.left + dr.width / 2);
            dropY = Math.max(20, Math.round(offsetY + dr.top - 25));
          }
          return {
            status: 'browse_ready',
            x: Math.round(offsetX + r.left + r.width / 2),
            y: Math.round(offsetY + r.top + r.height / 2),
            dropX,
            dropY,
            url: urlStr.slice(0, 80),
          };
        }
        const uploadTab = queryAllDeep(doc, '[role="tab"], button, [role="button"]').find((el) => {
          if (!isVis(el)) return false;
          return norm(el.getAttribute('aria-label') || el.textContent) === 'upload';
        });
        if (uploadTab && uploadTab.getAttribute('aria-selected') !== 'true') {
          const r = uploadTab.getBoundingClientRect();
          return {
            status: 'need_upload_tab',
            x: Math.round(offsetX + r.left + r.width / 2),
            y: Math.round(offsetY + r.top + r.height / 2),
          };
        }
      }
      const frames = queryAllDeep(doc, 'iframe');
      for (const f of frames) {
        if (!isVis(f)) continue;
        const fr = f.getBoundingClientRect();
        const src = String(f.getAttribute('src') || '');
        const childIsPicker = isPicker || /(picker|drive\\.google\\.com)/i.test(src);
        try {
          if (f.contentDocument) {
            const res = scanDoc(f.contentDocument, offsetX + fr.left, offsetY + fr.top, childIsPicker);
            if (res) return res;
          }
        } catch (_) {
          // Cross-origin frame handled separately
        }
      }
      return null;
    }
    return scanDoc(document, 0, 0, ${assumePicker ? "true" : "false"});
  })()`;
}

async function scanPickerInDebuggee(debuggee, assumePicker = false) {
  const res = await sendCdp(debuggee, "Runtime.evaluate", {
    expression: buildPickerActionExpr(assumePicker),
    returnByValue: true,
  });
  return res && res.result ? res.result.value : null;
}

async function getVisiblePickerIframeRect(tabDebuggee) {
  const res = await sendCdp(tabDebuggee, "Runtime.evaluate", {
    expression: `(() => {
      const frames = Array.from(document.querySelectorAll('iframe'));
      for (const f of frames) {
        const src = String(f.getAttribute('src') || '');
        if (!/(picker|drive\\.google\\.com|upload)/i.test(src)) continue;
        const r = f.getBoundingClientRect();
        if (r.width > 100 && r.height > 100) {
          return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
        }
      }
      return null;
    })()`,
    returnByValue: true,
  });
  return res && res.result ? res.result.value : null;
}

async function trustedClickOnDebuggee(debuggee, x, y) {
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
}

async function installSafeDropNavigationGuard(debuggee) {
  // Prevent Chrome's default action (opening file:///... in a tab) if a drop misses
  // or hits before the Picker dropzone attaches its handler, without stopping propagation.
  await sendCdp(debuggee, "Runtime.evaluate", {
    expression: `(() => {
      function attachGuard(win) {
        if (!win || win.__ndrDropGuardInstalled) return;
        win.__ndrDropGuardInstalled = true;
        win.addEventListener('dragover', (e) => e.preventDefault(), false);
        win.addEventListener('drop', (e) => e.preventDefault(), false);
      }
      function walk(win) {
        attachGuard(win);
        try {
          const frames = win.document.querySelectorAll('iframe');
          for (const f of frames) {
            try {
              if (f.contentWindow) walk(f.contentWindow);
            } catch (_) {}
          }
        } catch (_) {}
      }
      walk(window);
    })()`,
  }).catch(() => {});
}

async function dispatchDropFileOnTab(tabDebuggee, x, y, filePath) {
  await installSafeDropNavigationGuard(tabDebuggee);
  const data = {
    items: [],
    files: [filePath],
    dragOperationsMask: 1, // Copy
  };
  await sendCdp(tabDebuggee, "Input.dispatchDragEvent", {
    type: "dragEnter",
    x,
    y,
    data,
  });
  await sleep(60);
  await sendCdp(tabDebuggee, "Input.dispatchDragEvent", {
    type: "dragOver",
    x,
    y,
    data,
  });
  await sleep(60);
  await sendCdp(tabDebuggee, "Input.dispatchDragEvent", {
    type: "drop",
    x,
    y,
    data,
  });
}

export async function uploadProofFileViaCdp(
  tabId,
  proofMeta,
  uploadTimeoutMs = 45000,
  onDiag = null
) {
  const diagLog = (msg) => {
    if (typeof onDiag === "function") {
      try {
        onDiag(msg);
      } catch (_) { }
    }
  };

  const openResp = await sendTabCommand(tabId, { type: "CS_OPEN_FILE_PICKER" });
  if (!openResp || !openResp.ok) {
    throw new Error((openResp && openResp.error) || "Could not open NDR Proof file upload control.");
  }

  if (openResp.mode === "picker_modal" && openResp.rect) {
    const existingTargets = await getAllTargets();
    const alreadyOpen = existingTargets.some(
      (t) => t.type === "iframe" && /(picker|drive\.google\.com)/i.test(t.url || "")
    );
    if (!alreadyOpen) {
      await dispatchTrustedClickAt(tabId, openResp.rect.x, openResp.rect.y);
      await sleep(500);
    }
  }

  const tabDebuggee = { tabId };
  const attachedTargets = new Map();
  let attachedTab = false;
  let fileChooserPromiseResolve = null;
  let fileChooserPromiseReject = null;
  let fileChooserDone = false;
  let dropDispatched = false;
  let lastDiag = "";

  const fileChooserPromise = new Promise((resolve, reject) => {
    fileChooserPromiseResolve = resolve;
    fileChooserPromiseReject = reject;
  });

  const onDebuggerEvent = async (source, method, params) => {
    if (method !== "Page.fileChooserOpened") return;
    if (source.tabId !== tabId && !attachedTargets.has(source.targetId)) return;
    if (fileChooserDone) return;
    try {
      if (!params.backendNodeId) {
        throw new Error("Picker used showOpenFilePicker without backendNodeId.");
      }
      await sendCdp(source, "DOM.setFileInputFiles", {
        backendNodeId: params.backendNodeId,
        files: [proofMeta.file_path],
      });
      fileChooserDone = true;
      fileChooserPromiseResolve(true);
    } catch (err) {
      fileChooserPromiseReject(err);
    }
  };

  chrome.debugger.onEvent.addListener(onDebuggerEvent);

  try {
    await attachDebugger(tabDebuggee);
    attachedTab = true;
    await sendCdp(tabDebuggee, "Page.enable");
    await sendCdp(tabDebuggee, "DOM.enable");
    await sendCdp(tabDebuggee, "Runtime.enable");

    if (openResp.mode === "direct_input") {
      const nodeId = await findFileInputInDocument(tabDebuggee);
      if (!nodeId) {
        throw new Error("Direct <input type='file'> not found in NDR Proof container.");
      }
      await setFileInputAndNotify(tabDebuggee, nodeId, proofMeta.file_path);
      fileChooserDone = true;
    } else {
      await sendCdp(tabDebuggee, "Page.setInterceptFileChooserDialog", { enabled: true });

      const deadline = Date.now() + Math.min(uploadTimeoutMs, 18000);
      let uploaded = false;

      while (Date.now() < deadline && !uploaded && !fileChooserDone) {
        // 1. Check same-origin Picker inside tabDebuggee
        const tabScan = await scanPickerInDebuggee(tabDebuggee, false).catch(() => null);
        if (tabScan && tabScan.status === "need_upload_tab") {
          lastDiag = "tab_upload_tab_click";
          await trustedClickOnDebuggee(tabDebuggee, tabScan.x, tabScan.y).catch(() => { });
          await sleep(400);
          continue;
        }
        if (tabScan && tabScan.status === "browse_ready") {
          if (!dropDispatched) {
            dropDispatched = true;
            // Allow Picker modal fade-in animation & drop handlers to settle, then re-measure
            await sleep(450);
            const settled = (await scanPickerInDebuggee(tabDebuggee, false).catch(() => null)) || tabScan;
            if (settled.status !== "browse_ready") {
              continue;
            }
            lastDiag = `tab_drop(${settled.dropX},${settled.dropY})`;
            diagLog(`Dropping '${proofMeta.filename}' onto Picker dropzone (${settled.dropX},${settled.dropY})`);
            await dispatchDropFileOnTab(tabDebuggee, settled.dropX, settled.dropY, proofMeta.file_path);
            await sleep(1800);
            const afterDrop = await scanPickerInDebuggee(tabDebuggee, false).catch(() => null);
            if (!afterDrop || afterDrop.status !== "browse_ready") {
              diagLog("Picker accepted dropped file; upload in progress");
              uploaded = true;
              break;
            }
            diagLog("Drop did not hide Browse; trying Browse fileChooser fallback");
          }

          lastDiag = `tab_browse(${tabScan.x},${tabScan.y})`;
          await trustedClickOnDebuggee(tabDebuggee, tabScan.x, tabScan.y);
          await Promise.race([fileChooserPromise, sleep(3000)]);
          if (fileChooserDone) {
            await sleep(1200);
            uploaded = true;
            break;
          }
        }

        // 2. Check cross-origin OOPIF iframe targets
        const targets = await getAllTargets();
        const allIframes = targets.filter(
          (t) =>
            t.type === "iframe" &&
            !/recaptcha|doubleclick|youtube|gstatic|docs\.google\.com\/forms/i.test(t.url || "")
        );
        const preferred = allIframes.filter((t) =>
          /(picker|drive\.google\.com|upload)/i.test(t.url || "")
        );
        const candidates = preferred.length > 0 ? preferred : allIframes;
        if (candidates.length > 0) {
          lastDiag = `iframes(${candidates.length})=${candidates.map((t) => (t.url || "").slice(0, 60)).join("|")}`;
        }

        for (const pt of candidates) {
          let td = attachedTargets.get(pt.id);
          if (!td) {
            td = { targetId: pt.id };
            try {
              await attachDebugger(td);
              attachedTargets.set(pt.id, td);
              await sendCdp(td, "Page.enable");
              await sendCdp(td, "DOM.enable");
              await sendCdp(td, "Runtime.enable");
              await sendCdp(td, "Page.setInterceptFileChooserDialog", { enabled: true });
            } catch (attErr) {
              lastDiag += ` attachErr=${attErr.message}`;
              continue;
            }
          }

          const scan = await scanPickerInDebuggee(td, true).catch(() => null);
          if (scan && scan.status === "need_upload_tab") {
            await trustedClickOnDebuggee(td, scan.x, scan.y).catch(() => { });
            await sleep(400);
            continue;
          }
          if (scan && scan.status === "browse_ready") {
            if (!dropDispatched) {
              dropDispatched = true;
              await sleep(450);
              const settled = (await scanPickerInDebuggee(td, true).catch(() => null)) || scan;
              await installSafeDropNavigationGuard(td);
              const iframeRect = await getVisiblePickerIframeRect(tabDebuggee).catch(() => null);
              const absDropX = iframeRect ? iframeRect.left + settled.dropX : settled.dropX;
              const absDropY = iframeRect ? iframeRect.top + settled.dropY : settled.dropY;
              lastDiag = `oopif_drop(${absDropX},${absDropY})`;
              diagLog(`Dropping '${proofMeta.filename}' onto iframe dropzone (${absDropX},${absDropY})`);
              await dispatchDropFileOnTab(tabDebuggee, absDropX, absDropY, proofMeta.file_path);
              await sleep(1800);
              const afterDrop = await scanPickerInDebuggee(td, true).catch(() => null);
              if (!afterDrop || afterDrop.status !== "browse_ready") {
                diagLog("Picker accepted dropped file; upload in progress");
                uploaded = true;
                break;
              }
            }

            lastDiag = `oopif_browse(${scan.x},${scan.y})`;
            await trustedClickOnDebuggee(td, scan.x, scan.y);
            await Promise.race([fileChooserPromise, sleep(3000)]);
            if (fileChooserDone) {
              await sleep(1200);
              uploaded = true;
              break;
            }
            const pickerNodeId = await findFileInputInDocument(td).catch(() => null);
            if (pickerNodeId) {
              await setFileInputAndNotify(td, pickerNodeId, proofMeta.file_path);
              uploaded = true;
              break;
            }
          }
        }

        if (uploaded || fileChooserDone) break;
        await sleep(350);
      }

      if (!uploaded && !fileChooserDone) {
        diagLog(`Picker upload aborted: ${lastDiag}`);
        throw new Error(
          `Could not upload proof file via Google Picker (${lastDiag}).`
        );
      }
    }
  } finally {
    chrome.debugger.onEvent.removeListener(onDebuggerEvent);
    for (const td of attachedTargets.values()) {
      await sendCdp(td, "Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => { });
      await detachDebugger(td);
    }
    if (attachedTab) {
      await sendCdp(tabDebuggee, "Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => { });
      await detachDebugger(tabDebuggee);
    }
  }

  // Wait for Google Forms / mock form to confirm upload completion in DOM
  const verifyResp = await sendTabCommand(tabId, {
    type: "CS_WAIT_PROOF_UPLOADED",
    expectedFilename: proofMeta.filename,
    timeoutMs: uploadTimeoutMs,
  });

  if (!verifyResp || !verifyResp.ok || !verifyResp.uploaded) {
    throw new Error(
      `${(verifyResp && verifyResp.error) || "Proof file upload did not complete verification."} [${lastDiag}; chooser=${fileChooserDone}]`
    );
  }

  return verifyResp;
}
