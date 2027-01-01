/**
 * Declarative Dialog Rule Engine for External Foundry Module Bridges.
 *
 * Intercepts Foundry `Dialog`, `DialogV2`, and `ApplicationV2` windows during an
 * external module API or macro call to:
 * - Match target dialogs by `appId`, exact or RegExp `title`, CSS `selector`, or predicate.
 * - Pre-select fields sequentially with bubbling `change` events (supporting dependent fields).
 * - Lock `<select>` dropdowns by filtering non-matching `<option>` elements while keeping
 *   the `<select>` enabled so `FormData` and jQuery `.val()` always read the locked value.
 * - Apply mobile-friendly touch sizing (`44px` min-height, `16px` font-size) and stop
 *   `<select>` click propagation on mobile clients.
 * - Watch for dialog cancellation / window close without submission to prevent hanging
 *   Promises (such as legacy `Dialog` wrappers lacking a `close` callback).
 */
import { shouldActivateMobile } from "../utils/sheet-utils.js";

const RENDER_HOOKS = ["renderDialog", "renderDialogV2", "renderApplicationV2"];
const CLOSE_HOOKS = ["closeDialog", "closeDialogV2", "closeApplicationV2"];
const CANCEL_BUTTON_SELECTORS = [
  '[data-action="cancel"]',
  '[data-action="close"]',
  '[data-button="cancel"]',
  '[data-button="no"]',
  ".header-control.close",
  ".dialog-button.cancel",
  "button.cancel"
];

/**
 * Unwraps a dialog root `HTMLElement` from a Foundry render hook's `(app, html)` arguments.
 * Supports jQuery wrappers, raw elements, and `ApplicationV2#element`.
 * @param {object|null} app
 * @param {object|HTMLElement|null} htmlOrEl
 * @returns {HTMLElement|object|null}
 */
export function extractDialogRoot(app, htmlOrEl) {
  const candidates = [
    htmlOrEl?.[0],
    htmlOrEl,
    app?.element?.[0],
    app?.element
  ];
  for (const cand of candidates) {
    if (cand && typeof cand.querySelector === "function") {
      return cand;
    }
  }
  return null;
}

/**
 * Extracts the trimmed display title from a Foundry dialog instance or its DOM element.
 * @param {object|null} app
 * @param {HTMLElement|object|null} rootEl
 * @returns {string}
 */
export function getDialogTitle(app, rootEl) {
  return String(
    app?.title
    ?? app?.options?.window?.title
    ?? app?.data?.title
    ?? rootEl?.querySelector?.(".window-title")?.textContent
    ?? ""
  ).trim();
}

/**
 * Tests whether a rendered dialog matches all criteria defined in a rule's `match` object.
 * Returns `false` if `match` is missing or contains no criteria keys.
 * @param {object|null} match
 * @param {object|null} app
 * @param {HTMLElement|object|null} rootEl
 * @returns {boolean}
 */
export function matchesDialogRule(match, app, rootEl) {
  if (!match || typeof match !== "object") return false;

  let hasCriterion = false;

  if (match.appId !== undefined) {
    hasCriterion = true;
    const appId = String(app?.id ?? app?.options?.id ?? rootEl?.id ?? "");
    if (match.appId instanceof RegExp) {
      if (!match.appId.test(appId)) return false;
    } else if (appId !== String(match.appId)) {
      return false;
    }
  }

  if (match.title !== undefined) {
    hasCriterion = true;
    const title = getDialogTitle(app, rootEl);
    if (match.title instanceof RegExp) {
      if (!match.title.test(title)) return false;
    } else {
      const expected = String(match.title).trim();
      if (title !== expected && title.toLowerCase() !== expected.toLowerCase()) {
        return false;
      }
    }
  }

  if (match.selector !== undefined) {
    hasCriterion = true;
    const sel = String(match.selector);
    const matchesRoot = Boolean(rootEl?.matches?.(sel));
    const matchesChild = Boolean(rootEl?.querySelector?.(sel));
    if (!matchesRoot && !matchesChild) return false;
  }

  if (typeof match.predicate === "function") {
    hasCriterion = true;
    if (!match.predicate(app, rootEl)) return false;
  }

  return hasCriterion;
}

/**
 * Dispatches a bubbling DOM event safely across browser and Node test environments.
 * @param {HTMLElement|object} el
 * @param {string} eventName
 */
function dispatchDomEvent(el, eventName) {
  if (!el || typeof el.dispatchEvent !== "function") return;
  let evt;
  if (typeof globalThis.Event === "function") {
    evt = new globalThis.Event(eventName, { bubbles: true, cancelable: true });
  } else {
    evt = { type: eventName, bubbles: true, cancelable: true, target: el };
  }
  el.dispatchEvent(evt);
}

/**
 * Applies a single declarative field rule to a dialog's DOM root.
 *
 * For `<select>` elements:
 * - `mode: "select"` (default) sets `.value` and option `.selected`.
 * - `mode: "lock"` also removes non-matching `<option>` elements (preserving any matching
 *   `keepOption(opt, context)`) while keeping the `<select>` **enabled** so `FormData`
 *   and `.val()` continue to report the locked value.
 *
 * @param {HTMLElement|object|null} rootEl
 * @param {object} fieldRule
 * @param {object} [context={}]
 * @returns {{ applied: boolean, value?: any, locked?: boolean, reason?: string }}
 */
export function applyDialogFieldRule(rootEl, fieldRule, context = {}) {
  if (!rootEl || !fieldRule?.selector) {
    return { applied: false, reason: "not-found" };
  }
  const el = rootEl.querySelector?.(fieldRule.selector);
  if (!el) return { applied: false, reason: "not-found" };

  const tag = String(el.tagName ?? "").toLowerCase();
  const type = String(el.type ?? "").toLowerCase();
  const mode = typeof fieldRule.mode === "function"
    ? fieldRule.mode(context)
    : (fieldRule.mode ?? "select");

  // <select> (or select-like element exposing .options)
  if (tag === "select" || Array.isArray(el.options) || (el.options && typeof el.options.length === "number")) {
    const options = Array.from(el.options ?? el.querySelectorAll?.("option") ?? []);
    let matchedOption = null;

    if (typeof fieldRule.matchOption === "function") {
      matchedOption = options.find(opt => Boolean(fieldRule.matchOption(opt, context))) ?? null;
    } else {
      const rawVal = typeof fieldRule.value === "function" ? fieldRule.value(context) : fieldRule.value;
      if (rawVal === null || rawVal === undefined) {
        return { applied: false, reason: "no-value" };
      }
      const targetStr = String(rawVal);
      const targetTrim = targetStr.trim();
      const targetLower = targetTrim.toLowerCase();
      matchedOption = options.find(opt => String(opt.value ?? "") === targetStr)
        ?? options.find(opt => String(opt.textContent ?? "").trim() === targetTrim)
        ?? options.find(opt => String(opt.textContent ?? "").trim().toLowerCase() === targetLower)
        ?? null;
    }

    if (!matchedOption) return { applied: false, reason: "option-not-found" };

    el.value = matchedOption.value;
    for (const opt of options) {
      opt.selected = opt === matchedOption;
    }

    const isLocked = mode === "lock";
    if (isLocked) {
      for (const opt of options) {
        if (opt === matchedOption) continue;
        if (typeof fieldRule.keepOption === "function" && fieldRule.keepOption(opt, context)) {
          continue;
        }
        if (typeof opt.remove === "function") {
          opt.remove();
        } else {
          opt.disabled = true;
          opt.hidden = true;
        }
      }
      if (el.dataset) el.dataset.pf2eMobileLocked = "true";
      el.classList?.add?.("pf2e-mobile-locked-select");
    }

    if (fieldRule.dispatchChange !== false) {
      dispatchDomEvent(el, "change");
    }
    return { applied: true, value: matchedOption.value, locked: isLocked };
  }

  // Checkbox / radio input
  if (type === "checkbox" || type === "radio") {
    const rawVal = typeof fieldRule.value === "function" ? fieldRule.value(context) : fieldRule.value;
    if (rawVal === null || rawVal === undefined) {
      return { applied: false, reason: "no-value" };
    }
    el.checked = Boolean(rawVal);
    if (fieldRule.dispatchChange !== false) {
      dispatchDomEvent(el, "change");
    }
    return { applied: true, value: el.checked, locked: false };
  }

  // Text / number / other inputs & textareas
  const rawVal = typeof fieldRule.value === "function" ? fieldRule.value(context) : fieldRule.value;
  if (rawVal === null || rawVal === undefined) {
    return { applied: false, reason: "no-value" };
  }
  el.value = String(rawVal);
  if (fieldRule.dispatchInput === true) {
    dispatchDomEvent(el, "input");
  }
  if (fieldRule.dispatchChange !== false) {
    dispatchDomEvent(el, "change");
  }
  return { applied: true, value: el.value, locked: false };
}

/**
 * Adds mobile bridge dialog class, stops `<select>` click propagation once so native
 * touch pickers open reliably, and applies touch-safe sizing when mobile mode is active.
 * @param {HTMLElement|object|null} rootEl
 */
export function applyMobileDialogStyling(rootEl) {
  if (!rootEl) return;
  rootEl.classList?.add?.("pf2e-mobile-bridged-dialog");

  const selects = rootEl.querySelectorAll?.("select") ?? [];
  for (const sel of selects) {
    if (!sel.dataset?.pf2eMobileSelectBound && typeof sel.addEventListener === "function") {
      sel.addEventListener("click", (ev) => ev?.stopPropagation?.());
      if (sel.dataset) sel.dataset.pf2eMobileSelectBound = "true";
    }
  }

  if (!shouldActivateMobile()) return;

  const controls = rootEl.querySelectorAll?.("select, input, button") ?? [];
  for (const ctrl of controls) {
    if (!ctrl?.style) continue;
    ctrl.style.minHeight = "44px";
    ctrl.style.fontSize = "16px";
  }
}

/**
 * Determines whether a clicked button represents a cancel or close action rather than submit.
 * @param {HTMLElement|object|null} btn
 * @returns {boolean}
 */
function isCancelButton(btn) {
  if (!btn) return false;
  if (typeof btn.matches === "function") {
    for (const sel of CANCEL_BUTTON_SELECTORS) {
      if (btn.matches(sel)) return true;
    }
  }
  const action = String(btn.dataset?.action ?? "").toLowerCase();
  const button = String(btn.dataset?.button ?? "").toLowerCase();
  if (action === "cancel" || action === "close" || button === "cancel" || button === "no") {
    return true;
  }
  if (btn.classList?.contains?.("cancel")) return true;
  if (btn.classList?.contains?.("close") && btn.classList?.contains?.("header-control")) return true;
  const text = String(btn.textContent ?? "").trim().toLowerCase();
  return text === "cancel" || text === "close";
}

/**
 * Executes an async external workflow while applying declarative dialog automation rules
 * and guarding against unresolved cancel/close Promises.
 *
 * All temporary `Hooks.on` listeners are guaranteed to be removed via `Hooks.off` in `finally`.
 *
 * @template T
 * @param {Array<object>|object|null} rawRules
 * @param {() => Promise<T>|T} fn
 * @param {object} [context={}]
 * @returns {Promise<{ cancelled: boolean, result: T|null, appliedRules: Array<object>, app?: object, rule?: object }>}
 */
export async function withDialogAutoConfigure(rawRules, fn, context = {}) {
  const rules = (Array.isArray(rawRules) ? rawRules : (rawRules ? [rawRules] : [])).filter(Boolean);
  if (rules.length === 0) {
    const result = await fn();
    return { cancelled: false, result, appliedRules: [] };
  }

  const seenPerRule = rules.map(() => new WeakSet());
  const watchedApps = new Map();
  const appliedRules = [];
  const registeredHooks = [];
  let cancelSettled = false;

  let resolveCancel;
  const cancelPromise = new Promise((resolve) => {
    resolveCancel = resolve;
  });

  const onRender = async (app, htmlOrEl) => {
    if (cancelSettled) return;
    const rootEl = extractDialogRoot(app, htmlOrEl);

    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if (rule.once !== false && app && typeof app === "object" && seenPerRule[i].has(app)) {
        continue;
      }
      if (!matchesDialogRule(rule.match, app, rootEl)) {
        continue;
      }
      if (app && typeof app === "object") {
        seenPerRule[i].add(app);
      }

      if (rule.mobileStyle !== false && rootEl) {
        applyMobileDialogStyling(rootEl);
      }

      if (rule.watchCancel !== false && app && !watchedApps.has(app)) {
        const entry = { submitted: false, rule };
        watchedApps.set(app, entry);
        if (rootEl && typeof rootEl.addEventListener === "function") {
          rootEl.addEventListener("click", (ev) => {
            const btn = ev?.target?.closest?.("button")
              ?? (String(ev?.target?.tagName ?? "").toLowerCase() === "button" ? ev.target : null);
            if (btn && !isCancelButton(btn)) {
              entry.submitted = true;
            }
          }, true);
          rootEl.addEventListener("submit", () => {
            entry.submitted = true;
          }, true);
        }
      }

      const fieldResults = [];
      if (Array.isArray(rule.fields) && rootEl) {
        for (const fieldRule of rule.fields) {
          const res = applyDialogFieldRule(rootEl, fieldRule, context);
          fieldResults.push({ selector: fieldRule.selector, ...res });
          if (res.applied && fieldRule.dispatchChange !== false) {
            await Promise.resolve();
          }
        }
      }

      if (typeof rule.onRender === "function") {
        await rule.onRender(app, rootEl, context);
      }

      appliedRules.push({ ruleIndex: i, app, fields: fieldResults });
    }
  };

  const onClose = (app) => {
    const watched = watchedApps.get(app);
    if (!watched) return;
    watchedApps.delete(app);
    if (!watched.submitted && !cancelSettled) {
      cancelSettled = true;
      resolveCancel({
        cancelled: true,
        result: null,
        app,
        rule: watched.rule,
        appliedRules
      });
    }
  };

  const hooksObj = globalThis.Hooks;
  if (hooksObj && typeof hooksObj.on === "function") {
    for (const hookName of RENDER_HOOKS) {
      const token = hooksObj.on(hookName, onRender);
      registeredHooks.push({ hookName, ref: typeof token === "number" ? token : onRender });
    }
    for (const hookName of CLOSE_HOOKS) {
      const token = hooksObj.on(hookName, onClose);
      registeredHooks.push({ hookName, ref: typeof token === "number" ? token : onClose });
    }
  }

  const fnPromise = Promise.resolve()
    .then(() => fn())
    .then((result) => ({ cancelled: false, result, appliedRules }));

  try {
    const outcome = await Promise.race([fnPromise, cancelPromise]);
    if (outcome.cancelled) {
      fnPromise.catch(() => {});
    }
    return outcome;
  } finally {
    if (hooksObj && typeof hooksObj.off === "function") {
      for (const { hookName, ref } of registeredHooks) {
        try { hooksObj.off(hookName, ref); } catch {}
      }
    }
  }
}
