/**
 * Semantic Google Forms DOM detector, mapper, filler, and read-back validator.
 * Uses ARIA roles, accessible labels, and question containers rather than generated class names.
 */

(function attachGoogleFormsAdapter(root) {
  const U = root.NdrDomUtils || (typeof require !== "undefined" ? require("./dom-utils.js") : null);

  // Explicit allowlist of label variants (no unsafe fuzzy matching)
  const FIELD_LABEL_ALIASES = {
    shipment_type: ["shipment type"],
    dc_code: ["dc code"],
    date: ["date"],
    awb: ["awb"],
    failed_reason: ["faild reason", "failed reason"],
    ndr_proof: ["ndr proof"],
  };

  function resolveFieldKey(rawTitle) {
    const clean = U.stripRequiredMarker(rawTitle).toLowerCase();
    for (const [key, variants] of Object.entries(FIELD_LABEL_ALIASES)) {
      if (variants.includes(clean)) {
        return key;
      }
    }
    return null;
  }

  function extractCanonicalFormId(urlString) {
    try {
      const url = new URL(urlString);
      // Google Forms public /d/e/<id>/... or edit-preview /d/<id>/...
      const matchPublic = url.pathname.match(/\/forms\/d\/e\/([a-zA-Z0-9_-]+)/);
      if (matchPublic) return `gform:${matchPublic[1]}`;
      const matchDirect = url.pathname.match(/\/forms\/d\/([a-zA-Z0-9_-]+)/);
      if (matchDirect) return `gform:${matchDirect[1]}`;

      // Local mock test form fallback
      const mockEl =
        typeof document !== "undefined" ? document.querySelector("[data-canonical-form-id]") : null;
      if (mockEl && mockEl.getAttribute("data-canonical-form-id")) {
        return mockEl.getAttribute("data-canonical-form-id");
      }
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost") {
        return `mock:${url.pathname}`;
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  function detectAuthOrCaptchaBlock() {
    const url = window.location.href;
    if (/accounts\.google\.com/i.test(url)) {
      return { blocked: true, reason: "Google Account sign-in required. Sign in manually and resume." };
    }
    const captcha = document.querySelector(
      'iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"], [class*="captcha" i], #captcha'
    );
    if (captcha && U.isElementVisible(captcha)) {
      return { blocked: true, reason: "CAPTCHA challenge detected. Complete it manually and resume." };
    }
    const bodyText = U.normalizeText(document.body ? document.body.innerText : "");
    if (/you need permission/i.test(bodyText) || /request access/i.test(bodyText)) {
      return { blocked: true, reason: "Form access restricted (permission required)." };
    }
    return { blocked: false, reason: null };
  }

  function getFormTitle() {
    const h1 =
      document.querySelector('[role="heading"][aria-level="1"]') ||
      document.querySelector("h1");
    if (h1) {
      return U.normalizeText(h1.textContent);
    }
    return U.normalizeText(document.title).replace(/\s*-\s*Google Forms$/i, "");
  }

  function getSectionName() {
    const headings = Array.from(document.querySelectorAll('[role="heading"][aria-level="2"], [data-section-title]'));
    for (const el of headings) {
      if (U.isElementVisible(el)) {
        const text = U.normalizeText(el.textContent);
        if (text) return text;
      }
    }
    return "";
  }

  function findActionButtons() {
    const buttons = Array.from(document.querySelectorAll('[role="button"], button, input[type="submit"]'));
    const byLabel = {};
    for (const btn of buttons) {
      if (!U.isElementVisible(btn)) continue;
      const label = U.normalizeText(btn.getAttribute("aria-label") || btn.textContent || btn.value);
      const lower = label.toLowerCase();
      if (lower === "next") byLabel.next = btn;
      else if (lower === "back") byLabel.back = btn;
      else if (lower === "submit") byLabel.submit = btn;
      else if (lower === "clear form") byLabel.clear = btn;
    }
    return byLabel;
  }

  function getQuestionContainers() {
    const items = Array.from(document.querySelectorAll('[role="listitem"], .ndr-question-item'));
    return items.filter((el) => {
      if (!U.isElementVisible(el)) return false;
      // Ignore nested listitems (e.g. uploaded file chips inside NDR Proof)
      const parentItem = el.parentElement && el.parentElement.closest('[role="listitem"], .ndr-question-item');
      if (parentItem) return false;
      const hasHeading = Boolean(
        el.querySelector('[role="heading"], .ndr-question-title, label')
      );
      const hasControl = Boolean(
        el.querySelector('[role="radio"], [role="listbox"], [role="checkbox"], input, select, textarea, [role="button"], button')
      );
      return hasHeading && hasControl;
    });
  }

  function getQuestionTitle(container) {
    const heading =
      container.querySelector('[role="heading"]') ||
      container.querySelector(".ndr-question-title") ||
      container.querySelector("label");
    if (!heading) return "";
    return U.normalizeText(heading.textContent);
  }

  function isQuestionRequired(container, rawTitle) {
    if (/\*\s*$/.test(U.normalizeText(rawTitle))) return true;
    if (container.querySelector('[aria-required="true"], [required]')) return true;
    return false;
  }

  function extractRadioOptions(container) {
    const radios = Array.from(container.querySelectorAll('[role="radio"], input[type="radio"]'));
    const options = [];
    for (const r of radios) {
      let label =
        r.getAttribute("data-value") ||
        r.getAttribute("aria-label") ||
        r.value ||
        "";
      if (!label) {
        const labelEl = r.closest("label") || container.querySelector(`label[for="${r.id}"]`);
        if (labelEl) label = labelEl.textContent;
      }
      const clean = U.normalizeText(label);
      if (clean && !options.includes(clean)) {
        options.push(clean);
      }
    }
    return options;
  }

  function extractDropdownOptions(container) {
    // Support standard <select> (mock form / accessible fallback)
    const select = container.querySelector("select");
    if (select) {
      return Array.from(select.options)
        .map((opt) => U.normalizeText(opt.textContent || opt.value))
        .filter((txt) => txt && txt.toLowerCase() !== "choose");
    }
    // Support Google Forms [role="listbox"] options currently in DOM
    const opts = Array.from(container.querySelectorAll('[role="option"]'));
    return opts
      .map((el) => U.normalizeText(el.getAttribute("data-value") || el.textContent))
      .filter((txt) => txt && txt.toLowerCase() !== "choose");
  }

  function detectConfirmationPage() {
    const bodyText = U.normalizeText(document.body ? document.body.innerText : "");
    const confirmedTextMatch =
      /your response has been recorded\.?/i.test(bodyText) ||
      /thank you.*response.*recorded/i.test(bodyText);

    const links = Array.from(document.querySelectorAll("a"));
    const submitAnotherLink = links.find((a) =>
      /submit another response/i.test(U.normalizeText(a.textContent))
    );

    const isFormResponsePath = /\/formResponse(\?|$)/i.test(window.location.pathname) ||
      Boolean(document.querySelector('[data-confirmation-page="true"]'));

    if (confirmedTextMatch || (isFormResponsePath && submitAnotherLink)) {
      return {
        isConfirmation: true,
        confirmationText: confirmedTextMatch ? "Your response has been recorded." : bodyText.slice(0, 200),
        hasSubmitAnotherLink: Boolean(submitAnotherLink),
        submitAnotherHref: submitAnotherLink ? submitAnotherLink.href : null,
      };
    }
    return { isConfirmation: false };
  }

  function detectCurrentFormState() {
    const authBlock = detectAuthOrCaptchaBlock();
    const canonicalFormId = extractCanonicalFormId(window.location.href);

    if (authBlock.blocked) {
      return {
        supported: false,
        pageType: "AUTH_OR_CAPTCHA",
        canonicalFormId,
        error: authBlock.reason,
      };
    }

    const confirmation = detectConfirmationPage();
    if (confirmation.isConfirmation) {
      return {
        supported: true,
        pageType: "CONFIRMATION",
        canonicalFormId,
        title: getFormTitle(),
        confirmation,
      };
    }

    if (!canonicalFormId) {
      return {
        supported: false,
        pageType: "UNSUPPORTED",
        canonicalFormId: null,
        error: "Active tab is not a recognized Google Form or local test form.",
      };
    }

    const title = getFormTitle();
    const sectionName = getSectionName();
    const containers = getQuestionContainers();
    const buttons = findActionButtons();

    const mappedFields = {};
    const fieldSummaries = [];
    const duplicateKeys = [];
    const unmappedQuestions = [];

    for (const container of containers) {
      const rawTitle = getQuestionTitle(container);
      const key = resolveFieldKey(rawTitle);
      if (!key) {
        if (rawTitle) {
          unmappedQuestions.push(U.stripRequiredMarker(rawTitle));
        }
        continue;
      }

      if (mappedFields[key]) {
        duplicateKeys.push(key);
        continue;
      }

      const required = isQuestionRequired(container, rawTitle);
      let inputType = "unknown";
      let options = [];

      if (container.querySelector('[role="radio"], input[type="radio"]')) {
        inputType = "radio";
        options = extractRadioOptions(container);
      } else if (container.querySelector('[role="listbox"], select')) {
        inputType = "dropdown";
        options = extractDropdownOptions(container);
      } else if (container.querySelector('input[type="date"]')) {
        inputType = "date";
      } else if (
        container.querySelector('[role="button"]') &&
        /add file/i.test(U.normalizeText(container.textContent))
      ) {
        inputType = "file";
      } else if (container.querySelector('input[type="file"]')) {
        inputType = "file";
      } else if (container.querySelector('input[type="text"], input:not([type]), textarea')) {
        inputType = "text";
      }

      mappedFields[key] = {
        key,
        rawTitle,
        required,
        inputType,
        options,
        container,
      };
      fieldSummaries.push({
        key,
        rawTitle,
        required,
        inputType,
        options,
      });
    }

    if (duplicateKeys.length > 0) {
      return {
        supported: false,
        pageType: "AMBIGUOUS",
        canonicalFormId,
        title,
        error: `Ambiguous duplicate form question(s) detected: ${duplicateKeys.join(", ")}`,
      };
    }

    if (unmappedQuestions.length > 0) {
      return {
        supported: false,
        pageType: "UNSUPPORTED",
        canonicalFormId,
        title,
        sectionName,
        unmappedQuestions,
        error: `Unexpected or changed Google Form question(s) detected: ${unmappedQuestions.join(", ")}`,
      };
    }

    // Identify Step 1 (Shipment Type)
    if (mappedFields.shipment_type && buttons.next && !mappedFields.awb) {
      const opts = mappedFields.shipment_type.options;
      const hasForward = opts.includes("Forward Shipment");
      const hasReverse = opts.includes("Reverse Pickup");
      if (!hasForward) {
        return {
          supported: false,
          pageType: "UNSUPPORTED",
          canonicalFormId,
          title,
          error: "Shipment type question is missing 'Forward Shipment' option.",
        };
      }
      return {
        supported: true,
        pageType: "STEP_1",
        canonicalFormId,
        title,
        sectionName,
        shipmentOptions: opts,
        hasReversePickup: hasReverse,
        fields: fieldSummaries,
        schemaHash: `${canonicalFormId}|STEP1|${opts.join(",")}`,
      };
    }

    // Identify Step 2 (Forward Shipment section)
    if (
      mappedFields.dc_code &&
      mappedFields.date &&
      mappedFields.awb &&
      mappedFields.failed_reason &&
      mappedFields.ndr_proof
    ) {
      const dcOptions = mappedFields.dc_code.options;
      const failedReasonOptions = mappedFields.failed_reason.options;
      const maxSizeMatch = U.normalizeText(mappedFields.ndr_proof.container.textContent).match(
        /max\s+(\d+)\s*mb/i
      );
      const maxFileBytes = maxSizeMatch ? Number(maxSizeMatch[1]) * 1024 * 1024 : 10 * 1024 * 1024;

      return {
        supported: true,
        pageType: "STEP_2_FWD",
        canonicalFormId,
        title,
        sectionName,
        dcOptions,
        failedReasonOptions,
        maxFileBytes,
        hasSubmitButton: Boolean(buttons.submit),
        hasBackButton: Boolean(buttons.back),
        fields: fieldSummaries,
        schemaHash: `${canonicalFormId}|FWD|${dcOptions.join(",")}|${failedReasonOptions.join(",")}`,
      };
    }

    return {
      supported: false,
      pageType: "UNSUPPORTED",
      canonicalFormId,
      title,
      sectionName,
      fields: fieldSummaries,
      error: "Current page does not match supported DAILY NDR VALIDATION Step 1 or Forward Shipment fields.",
    };
  }

  function findMappedContainer(key) {
    const containers = getQuestionContainers();
    const matches = containers.filter((c) => resolveFieldKey(getQuestionTitle(c)) === key);
    if (matches.length !== 1) {
      throw new Error(
        `Expected exactly 1 container for field '${key}', found ${matches.length}.`
      );
    }
    return matches[0];
  }

  async function selectRadioOption(fieldKey, targetLabel) {
    const container = findMappedContainer(fieldKey);
    const radios = Array.from(container.querySelectorAll('[role="radio"], input[type="radio"]'));
    const matching = radios.filter((r) => {
      const val =
        r.getAttribute("data-value") ||
        r.getAttribute("aria-label") ||
        r.value ||
        U.normalizeText((r.closest("label") || {}).textContent);
      return U.normalizeText(val) === U.normalizeText(targetLabel);
    });
    if (matching.length !== 1) {
      throw new Error(
        `Radio option '${targetLabel}' for '${fieldKey}' matched ${matching.length} elements.`
      );
    }
    const target = matching[0];
    target.scrollIntoView({ block: "center" });
    target.click();
    await U.sleep(150);

    const selected = readBackRadio(container);
    if (selected !== U.normalizeText(targetLabel)) {
      throw new Error(
        `Failed to verify radio selection '${targetLabel}' for '${fieldKey}' (got '${selected}').`
      );
    }
    return selected;
  }

  function readBackRadio(container) {
    const ariaChecked = container.querySelector('[role="radio"][aria-checked="true"]');
    if (ariaChecked) {
      return U.normalizeText(
        ariaChecked.getAttribute("data-value") || ariaChecked.getAttribute("aria-label")
      );
    }
    const nativeChecked = container.querySelector('input[type="radio"]:checked');
    if (nativeChecked) {
      const labelEl = nativeChecked.closest("label");
      return U.normalizeText(nativeChecked.value || (labelEl ? labelEl.textContent : ""));
    }
    return "";
  }

  function getCenterRect(el) {
    const pre = el.getBoundingClientRect();
    const inViewport =
      pre.top >= 0 &&
      pre.left >= 0 &&
      pre.bottom <= (window.innerHeight || document.documentElement.clientHeight) &&
      pre.right <= (window.innerWidth || document.documentElement.clientWidth);
    if (!inViewport) {
      el.scrollIntoView({ block: "center", inline: "nearest" });
    }
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  }

  function isClickableOptionVisible(el) {
    if (!U.isElementVisible(el)) return false;
    // Collapsed Google Forms listbox options often have offsetParent === null or zero-clipped rect
    if (el.offsetParent === null && window.getComputedStyle(el).position !== "fixed") {
      return false;
    }
    const r = el.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return false;
    if (typeof document.elementFromPoint === "function") {
      const cx = Math.round(r.left + r.width / 2);
      const cy = Math.round(r.top + r.height / 2);
      const hit = document.elementFromPoint(cx, cy);
      if (hit && (el === hit || el.contains(hit))) {
        return true;
      }
      // If covered by another element (like the collapsed background copy behind the open menu), reject
      if (hit && !el.contains(hit)) {
        return false;
      }
    }
    return true;
  }

  function findDropdownOptionElement(container, targetLabel) {
    const normalizedTarget = U.normalizeText(targetLabel);
    const allOptions = Array.from(document.querySelectorAll('[role="option"]'));
    const textMatches = allOptions.filter(
      (el) => U.normalizeText(el.getAttribute("data-value") || el.textContent) === normalizedTarget
    );

    // 1. Prefer top-most clickable overlay option outside container
    const overlayClickable = textMatches.filter(
      (el) => !container.contains(el) && isClickableOptionVisible(el)
    );
    if (overlayClickable.length >= 1) {
      return overlayClickable[0];
    }

    // 2. Prefer top-most clickable option inside container (when Google Forms renders menu inside container)
    const inlineClickable = textMatches.filter(
      (el) => container.contains(el) && isClickableOptionVisible(el)
    );
    if (inlineClickable.length >= 1) {
      return inlineClickable[inlineClickable.length - 1];
    }

    // 3. Fallback when elementFromPoint isn't decisive (e.g. background/scrolled tab)
    const overlayVisible = textMatches.filter(
      (el) => !container.contains(el) && U.isElementVisible(el)
    );
    if (overlayVisible.length >= 1) {
      return overlayVisible[0];
    }

    const listbox = container.querySelector('[role="listbox"]');
    const isExpanded = listbox && listbox.getAttribute("aria-expanded") === "true";
    const inlineVisible = textMatches.filter(
      (el) => container.contains(el) && U.isElementVisible(el)
    );
    if (inlineVisible.length === 1) {
      return inlineVisible[0];
    }
    if (isExpanded && inlineVisible.length > 1) {
      return inlineVisible[inlineVisible.length - 1];
    }
    return null;
  }

  async function selectDropdownOption(fieldKey, targetLabel, timeoutMs = 8000) {
    const container = findMappedContainer(fieldKey);
    const select = container.querySelector("select");
    if (select) {
      const matchOpt = Array.from(select.options).filter(
        (o) => U.normalizeText(o.textContent || o.value) === U.normalizeText(targetLabel)
      );
      if (matchOpt.length !== 1) {
        throw new Error(`Dropdown option '${targetLabel}' matched ${matchOpt.length} items.`);
      }
      select.value = matchOpt[0].value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return U.normalizeText(matchOpt[0].textContent || matchOpt[0].value);
    }

    const listbox = container.querySelector('[role="listbox"]');
    if (!listbox) {
      throw new Error(`No dropdown listbox found for '${fieldKey}'.`);
    }

    const normalizedTarget = U.normalizeText(targetLabel);

    // If already selected to exact target value, verify and return
    if (readBackDropdown(container) === normalizedTarget) {
      return normalizedTarget;
    }

    // Open Google Forms dropdown if not already expanded
    if (listbox.getAttribute("aria-expanded") !== "true") {
      listbox.scrollIntoView({ block: "center" });
      listbox.focus();
      for (const evType of ["mousedown", "mouseup", "click"]) {
        listbox.dispatchEvent(new MouseEvent(evType, { bubbles: true, cancelable: true, view: window }));
      }
    }

    // Wait briefly (1200ms) for synthetic click to reveal the option; if Google Forms
    // requires a trusted browser click, fail fast with rect coordinates for CDP click.
    let targetOption = null;
    try {
      targetOption = await U.waitForCondition(
        () => findDropdownOptionElement(container, normalizedTarget),
        Math.min(timeoutMs, 1200),
        80
      );
    } catch (_) {
      const rect = getCenterRect(listbox);
      const err = new Error(
        `Dropdown '${fieldKey}' did not reveal option '${normalizedTarget}' via synthetic click.`
      );
      err.needsTrustedDropdownClick = true;
      err.listboxRect = rect;
      throw err;
    }

    targetOption.scrollIntoView({ block: "nearest" });
    for (const evType of ["mousedown", "mouseup", "click"]) {
      targetOption.dispatchEvent(new MouseEvent(evType, { bubbles: true, cancelable: true, view: window }));
    }
    await U.sleep(250);

    const readBack = readBackDropdown(container);
    if (readBack !== normalizedTarget) {
      throw new Error(
        `Dropdown read-back mismatch for '${fieldKey}': expected '${normalizedTarget}', got '${readBack}'.`
      );
    }
    return readBack;
  }

  function getDropdownStageInfo(fieldKey, targetLabel) {
    const container = findMappedContainer(fieldKey);
    const listbox = container.querySelector('[role="listbox"]');
    if (!listbox) {
      throw new Error(`No dropdown listbox found for '${fieldKey}'.`);
    }
    const normalizedTarget = U.normalizeText(targetLabel);
    const already = readBackDropdown(container);
    if (already === normalizedTarget) {
      return { status: "selected", value: already };
    }
    const optEl = findDropdownOptionElement(container, normalizedTarget);
    if (optEl) {
      return { status: "option_visible", rect: getCenterRect(optEl) };
    }
    if (listbox.getAttribute("aria-expanded") === "true") {
      return { status: "opening", rect: getCenterRect(listbox) };
    }
    return { status: "closed", rect: getCenterRect(listbox) };
  }

  function readBackDropdown(container) {
    const select = container.querySelector("select");
    if (select) {
      const opt = select.options[select.selectedIndex];
      const txt = opt ? U.normalizeText(opt.textContent || opt.value) : "";
      return txt.toLowerCase() === "choose" ? "" : txt;
    }
    const selectedOpt = container.querySelector('[role="option"][aria-selected="true"]');
    if (selectedOpt) {
      const val = U.normalizeText(
        selectedOpt.getAttribute("data-value") || selectedOpt.textContent
      );
      return val.toLowerCase() === "choose" ? "" : val;
    }
    const listbox = container.querySelector('[role="listbox"]');
    if (listbox) {
      const visibleSelected = Array.from(listbox.querySelectorAll('[role="option"]')).find(
        (el) => el.getAttribute("aria-selected") === "true"
      );
      if (visibleSelected) {
        const val = U.normalizeText(
          visibleSelected.getAttribute("data-value") || visibleSelected.textContent
        );
        return val.toLowerCase() === "choose" ? "" : val;
      }
      // Fallback: inspect only visible leaf text inside the collapsed listbox trigger
      const visibleLeaves = Array.from(listbox.querySelectorAll("*"))
        .filter((el) => el.children.length === 0 && U.isElementVisible(el))
        .map((el) => U.normalizeText(el.textContent))
        .filter((t) => t && t.toLowerCase() !== "choose" && t !== "arrow_drop_down");
      if (visibleLeaves.length > 0) {
        return visibleLeaves[0];
      }
    }
    return "";
  }

  async function extractDropdownOptionsLive(fieldKey, timeoutMs = 8000) {
    const container = findMappedContainer(fieldKey);
    const select = container.querySelector("select");
    if (select) {
      return extractDropdownOptions(container);
    }
    const listbox = container.querySelector('[role="listbox"]');
    if (!listbox) return [];

    const alreadyOptions = extractDropdownOptions(container);
    if (alreadyOptions.length > 0) {
      return alreadyOptions;
    }

    listbox.scrollIntoView({ block: "center" });
    listbox.click();
    const visibleOptions = await U.waitForCondition(() => {
      const opts = Array.from(document.querySelectorAll('[role="option"]'))
        .filter((el) => U.isElementVisible(el))
        .map((el) => U.normalizeText(el.getAttribute("data-value") || el.textContent))
        .filter((txt) => txt && txt.toLowerCase() !== "choose");
      return opts.length > 0 ? opts : null;
    }, timeoutMs);

    // Close dropdown by pressing Escape or clicking Choose
    const chooseOpt = Array.from(document.querySelectorAll('[role="option"]')).find(
      (el) => U.isElementVisible(el) && U.normalizeText(el.textContent).toLowerCase() === "choose"
    );
    if (chooseOpt) {
      chooseOpt.click();
    } else {
      listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      document.body.click();
    }
    await U.sleep(150);
    return Array.from(new Set(visibleOptions));
  }

  async function fillDateField(isoDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
      throw new Error(`Invalid ISO date '${isoDate}'. Expected YYYY-MM-DD.`);
    }
    const container = findMappedContainer("date");
    const dateInput = container.querySelector('input[type="date"]');
    if (dateInput) {
      dateInput.scrollIntoView({ block: "center" });
      U.setNativeInputValue(dateInput, isoDate);
      await U.sleep(120);
      if (dateInput.value !== isoDate) {
        throw new Error(`Date read-back mismatch: expected '${isoDate}', got '${dateInput.value}'.`);
      }
      return dateInput.value;
    }

    // Fallback for split Month/Day/Year Google Forms inputs
    const [yyyy, mm, dd] = isoDate.split("-");
    const yearEl = container.querySelector('input[aria-label*="Year" i]');
    const monthEl = container.querySelector('input[aria-label*="Month" i]');
    const dayEl = container.querySelector('input[aria-label*="Day" i]');
    if (yearEl && monthEl && dayEl) {
      U.setNativeInputValue(dayEl, dd);
      U.setNativeInputValue(monthEl, mm);
      U.setNativeInputValue(yearEl, yyyy);
      await U.sleep(120);
      return `${yearEl.value}-${monthEl.value.padStart(2, "0")}-${dayEl.value.padStart(2, "0")}`;
    }

    throw new Error("Could not locate Date input control.");
  }

  function readBackDate() {
    const container = findMappedContainer("date");
    const dateInput = container.querySelector('input[type="date"]');
    if (dateInput) {
      return String(dateInput.value || "");
    }
    const yearEl = container.querySelector('input[aria-label*="Year" i]');
    const monthEl = container.querySelector('input[aria-label*="Month" i]');
    const dayEl = container.querySelector('input[aria-label*="Day" i]');
    if (yearEl && monthEl && dayEl && yearEl.value && monthEl.value && dayEl.value) {
      return `${yearEl.value}-${String(monthEl.value).padStart(2, "0")}-${String(dayEl.value).padStart(2, "0")}`;
    }
    return "";
  }

  async function fillAwbField(awbString) {
    const container = findMappedContainer("awb");
    const input = container.querySelector('input[type="text"], input:not([type]), textarea');
    if (!input) {
      throw new Error("Could not locate AWB text input.");
    }
    input.scrollIntoView({ block: "center" });
    U.setNativeInputValue(input, String(awbString));
    await U.sleep(120);
    if (String(input.value) !== String(awbString)) {
      throw new Error(`AWB read-back mismatch: expected '${awbString}', got '${input.value}'.`);
    }
    return String(input.value);
  }

  function readBackAwb() {
    const container = findMappedContainer("awb");
    const input = container.querySelector('input[type="text"], input:not([type]), textarea');
    return input ? String(input.value) : "";
  }

  function isPickerModalOpen() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
    return dialogs.some((d) => {
      if (!U.isElementVisible(d)) return false;
      const txt = U.normalizeText(d.textContent).toLowerCase();
      return /insert file|upload 1 supported file|my drive/.test(txt);
    });
  }

  function readBackProofStatus(expectedFilename) {
    if (isPickerModalOpen()) {
      return { uploaded: false, filename: null, error: "Insert file picker dialog is still open." };
    }
    const container = findMappedContainer("ndr_proof");
    const text = U.normalizeText(container.textContent);
    const hasError = /upload failed|couldn'?t upload|file is too large|exceeds/i.test(text);
    if (hasError) {
      return { uploaded: false, error: text };
    }
    if (/\buploading\b/i.test(text)) {
      return { uploaded: false, filename: null, error: "Proof file is still uploading." };
    }

    // Check native <input type="file"> (mock form)
    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput && fileInput.files && fileInput.files.length > 0) {
      if (fileInput.files.length > 1) {
        return { uploaded: false, filename: null, error: "Multiple files attached in NDR Proof field." };
      }
      const actualName = fileInput.files[0].name;
      return {
        uploaded: actualName === expectedFilename,
        filename: actualName,
        error: actualName === expectedFilename ? null : `Uploaded '${actualName}', expected '${expectedFilename}'.`,
      };
    }

    const removeControls = Array.from(
      container.querySelectorAll(
        '[aria-label*="Remove" i], [aria-label*="Delete" i], [aria-label*="Clear" i], [data-remove-file]'
      )
    ).filter((el) => U.isElementVisible(el));
    if (removeControls.length > 1) {
      return {
        uploaded: false,
        filename: null,
        error: `Multiple (${removeControls.length}) proof attachments detected; expected exactly 1.`,
      };
    }

    // Check Google Forms uploaded attachment chip containing exact filename + remove button
    const chips = Array.from(
      container.querySelectorAll('[data-filename], [aria-label*="Remove" i], [role="listitem"], a, span, div')
    );
    const filenameMatch = chips.some(
      (el) =>
        U.normalizeText(el.textContent) === expectedFilename ||
        el.getAttribute("data-filename") === expectedFilename
    );
    const hasRemoveControl = removeControls.length === 1;

    if (filenameMatch && (hasRemoveControl || text.includes(expectedFilename))) {
      return { uploaded: true, filename: expectedFilename, error: null };
    }

    return {
      uploaded: false,
      filename: null,
      error: "Uploaded proof filename not yet visible in NDR Proof field.",
    };
  }

  function inspectStep2Cleanliness() {
    const dcContainer = findMappedContainer("dc_code");
    const reasonContainer = findMappedContainer("failed_reason");
    const proofContainer = findMappedContainer("ndr_proof");

    const dcCode = readBackDropdown(dcContainer);
    const date = readBackDate();
    const awb = readBackAwb();
    const failedReason = readBackRadio(reasonContainer);
    const modalOpen = isPickerModalOpen();
    const fileInput = proofContainer.querySelector('input[type="file"]');
    const hasInputFile = Boolean(fileInput && fileInput.files && fileInput.files.length > 0);
    const hasRemoveChip = Array.from(
      proofContainer.querySelectorAll(
        '[aria-label*="Remove" i], [aria-label*="Delete" i], [aria-label*="Clear" i], [data-remove-file]'
      )
    ).some((el) => U.isElementVisible(el));
    const hasStaleProof = modalOpen || hasInputFile || hasRemoveChip;
    const isClean = !dcCode && !date && !awb && !failedReason && !hasStaleProof;
    return {
      isClean,
      dcCode,
      date,
      awb,
      failedReason,
      hasStaleProof,
      modalOpen,
    };
  }

  async function clearStaleFormState() {
    // 1. Close any open Insert file dialog first
    const closeBtns = Array.from(
      document.querySelectorAll('[role="dialog"] button[aria-label*="Close" i], [role="dialog"] [role="button"][aria-label*="Close" i]')
    ).filter((el) => U.isElementVisible(el));
    for (const btn of closeBtns) {
      btn.click();
      await U.sleep(200);
    }

    const before = inspectStep2Cleanliness();
    if (before.isClean) {
      return { cleared: true, needsReload: false };
    }

    // 2. Remove any attached proof chips if present
    const proofContainer = findMappedContainer("ndr_proof");
    const removeBtns = Array.from(
      proofContainer.querySelectorAll('[aria-label*="Remove" i], [aria-label*="Delete" i], [data-remove-file]')
    ).filter((el) => U.isElementVisible(el));
    for (const btn of removeBtns) {
      btn.click();
      await U.sleep(200);
    }

    // 3. Use Google Forms 'Clear form' if available
    const buttons = findActionButtons();
    if (buttons.clear) {
      buttons.clear.click();
      await U.sleep(300);
      // Confirm Google Forms modal dialog ("Clear form?")
      const confirmBtn = Array.from(
        document.querySelectorAll('[role="dialog"] [role="button"], [role="dialog"] button')
      ).find((el) => U.isElementVisible(el) && /^clear form$/i.test(U.normalizeText(el.textContent)));
      if (confirmBtn) {
        confirmBtn.click();
        await U.sleep(400);
      }
    }

    const after = inspectStep2Cleanliness();
    return { cleared: after.isClean, needsReload: !after.isClean, after };
  }

  function collectValidationErrors() {
    const alerts = Array.from(document.querySelectorAll('[role="alert"]'))
      .filter((el) => U.isElementVisible(el))
      .map((el) => U.normalizeText(el.textContent))
      .filter((txt) => txt.length > 0 && !/this is a required question/i.test(txt));
    return alerts;
  }

  function readBackAllForwardFields(expectedFilename) {
    const state = detectCurrentFormState();
    if (!state.supported || state.pageType !== "STEP_2_FWD") {
      throw new Error("Form is not on Forward Shipment Step 2 during read-back.");
    }
    const dcContainer = findMappedContainer("dc_code");
    const reasonContainer = findMappedContainer("failed_reason");
    return {
      canonicalFormId: state.canonicalFormId,
      title: state.title,
      dcCode: readBackDropdown(dcContainer),
      date: readBackDate(),
      awb: readBackAwb(),
      failedReason: readBackRadio(reasonContainer),
      proof: readBackProofStatus(expectedFilename),
      validationErrors: collectValidationErrors(),
    };
  }

  function clickActionButton(kind) {
    const buttons = findActionButtons();
    const btn = buttons[kind];
    if (!btn) {
      throw new Error(`Button '${kind}' is not visible on the current form page.`);
    }
    btn.scrollIntoView({ block: "center" });
    btn.click();
    return true;
  }

  function clickAddFileButton() {
    const container = findMappedContainer("ndr_proof");
    const addBtn = Array.from(container.querySelectorAll('[role="button"], button')).find((el) =>
      /add file/i.test(U.normalizeText(el.textContent))
    );
    if (!addBtn) {
      const directFile = container.querySelector('input[type="file"]');
      if (directFile) {
        return { mode: "direct_input" };
      }
      throw new Error("Could not find 'Add File' button in NDR Proof field.");
    }
    const rect = getCenterRect(addBtn);
    addBtn.click();
    return { mode: "picker_modal", rect };
  }

  function clickSubmitAnotherResponse() {
    const links = Array.from(document.querySelectorAll("a"));
    const link = links.find((a) =>
      /submit another response/i.test(U.normalizeText(a.textContent))
    );
    if (!link) {
      throw new Error("Could not find 'Submit another response' link.");
    }
    link.click();
    return true;
  }

  const api = {
    resolveFieldKey,
    extractCanonicalFormId,
    detectCurrentFormState,
    selectRadioOption,
    selectDropdownOption,
    getDropdownStageInfo,
    readBackDropdownValue: (fieldKey) => readBackDropdown(findMappedContainer(fieldKey)),
    extractDropdownOptionsLive,
    fillDateField,
    fillAwbField,
    readBackProofStatus,
    readBackAllForwardFields,
    inspectStep2Cleanliness,
    clearStaleFormState,
    clickActionButton,
    clickAddFileButton,
    clickSubmitAnotherResponse,
  };

  root.NdrFormsAdapter = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
