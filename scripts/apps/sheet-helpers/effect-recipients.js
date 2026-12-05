/**
 * Effect recipient picker: finds allies in range on the scene and shows the confirmation dialog
 * (pre-checked allies, quick buttons, Apply / Skip / Cancel) used by spell casts and non-spell actions.
 */

import { getTargetableToken } from "../../tokens/token-adapter.js";
import { collectSceneCandidateTokens, formatSpellTargetSummary } from "./sheet-prompts.js";

/**
 * Escapes HTML special characters for safe dialog interpolation.
 * @param {unknown} str
 * @returns {string}
 */
export function escapeHtml(str) {
  const esc = globalThis.foundry?.utils?.escapeHTML;
  if (typeof esc === "function") return esc(String(str ?? ""));
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Collects scene token candidates and identifies ally tokens within `rangeFeet`.
 * @param {Actor} actor
 * @param {object} [options={}]
 * @param {number|null} [options.rangeFeet=null]
 * @param {boolean} [options.includesSelf=true]
 * @returns {{ candidates: Array<object>, inRangeIds: Set<string> }}
 */
export function findAlliesInRange(actor, { rangeFeet = null, includesSelf = true } = {}) {
  const candidates = collectSceneCandidateTokens(actor, { includeSelf: includesSelf });
  const inRangeIds = new Set();

  for (const t of candidates) {
    if (!t.isAlly) continue;
    if (!includesSelf && t.isSelf) continue;
    if (rangeFeet === null || t.distance === null || t.distance <= rangeFeet) {
      inRangeIds.add(t.id);
    }
  }

  return { candidates, inRangeIds };
}

/**
 * Resolves the underlying `Actor` for a scene token ID or adapter.
 * @param {string} tokenId
 * @param {Actor|null} fallbackCaster
 * @returns {{ actor: Actor|null, token: object|null }}
 */
function resolveRecipientFromTokenId(tokenId, fallbackCaster = null) {
  if (tokenId === "__self__" && fallbackCaster) {
    return { actor: fallbackCaster, token: null };
  }
  const token = getTargetableToken(tokenId);
  const doc = token?.document ?? token;
  const actor = token?.actor ?? doc?.actor ?? null;
  return { actor, token: doc ?? token ?? null };
}

/**
 * Prompts the user to confirm effect recipients (pre-checking allies in range for ally buffs).
 * Returns `false` if cancelled, or `{ effectInfo, recipients, applyEffect }`.
 * @param {object} sheet
 * @param {object} item
 * @param {Array<object>} effects
 * @param {{ mode: string, rangeFeet: number|null, includesSelf: boolean, isAllySpell: boolean }} classification
 * @param {object} [options={}]
 * @param {string} [options.applyLabel="Cast & Apply"]
 * @param {string} [options.skipLabel="Cast Only"]
 * @param {string} [options.summaryText]
 * @returns {Promise<{ effectInfo: object, recipients: Array<{ actor: Actor, token: object|null }>, applyEffect: boolean }|false>}
 */
export async function promptEffectRecipients(
  sheet,
  item,
  effects,
  classification,
  { applyLabel = "Cast & Apply", skipLabel = "Cast Only", summaryText } = {}
) {
  const actor = sheet.actor;
  const { candidates: rawCandidates, inRangeIds } = findAlliesInRange(actor, {
    rangeFeet: classification.rangeFeet,
    includesSelf: classification.includesSelf
  });

  const candidates = rawCandidates.length > 0
    ? rawCandidates
    : (classification.includesSelf && actor
      ? [{
        id: "__self__",
        rawName: actor.name,
        displayName: `Self: ${actor.name} (Self)`,
        distance: 0,
        distanceLabel: "Self",
        isSelf: true,
        isEnemy: false,
        isAlly: true,
        selected: true
      }]
      : []);

  const isMulti = classification.mode === "allies-multi" || classification.mode === "multi-target";
  const preCheckedIds = new Set();
  if (classification.mode === "allies-multi") {
    for (const id of inRangeIds) preCheckedIds.add(id);
  } else if (isMulti) {
    for (const c of candidates) {
      if (c.selected) preCheckedIds.add(c.id);
    }
  } else {
    const selectedAlly = candidates.find(c => c.selected && (!classification.isAllySpell || c.isAlly));
    const preferred = selectedAlly
      ?? candidates.find(c => inRangeIds.has(c.id) && !c.isSelf)
      ?? candidates.find(c => inRangeIds.has(c.id))
      ?? candidates[0];
    if (preferred) preCheckedIds.add(preferred.id);
  }

  const effectSelectHtml = effects.length > 1
    ? `
      <div class="m-flex-col m-gap-4">
        <label for="spell-effect-choice" class="m-text-sm m-semibold m-color-soft">Effect to Apply:</label>
        <select id="spell-effect-choice" onclick="event.stopPropagation()" class="m-compact m-text-base"
          style="width: 100%; border-radius: 6px; padding: 8px; background: var(--m-bg-control, #222); color: var(--m-text-strong, #fff); border: 1px solid var(--m-border-strong, #444);">
          ${effects.map((e, i) => `<option value="${i}">${escapeHtml(e.name)}</option>`).join("")}
        </select>
      </div>
    `
    : `<div class="m-text-sm m-color-soft">Effect: <strong class="m-color-strong">${escapeHtml(effects[0]?.name ?? item.name)}</strong></div>`;

  const rangeLabel = classification.rangeFeet !== null ? `≤${classification.rangeFeet}ft` : "In Range";
  const resolvedSummary = summaryText ?? "";

  const rowsHtml = candidates.map(t => {
    const inRange = inRangeIds.has(t.id);
    const outOfRange = classification.rangeFeet !== null && t.distance !== null && t.distance > classification.rangeFeet;
    const badgeClass = t.isSelf ? "m-color-info" : (t.isEnemy ? "m-color-danger" : "m-color-success");
    const badgeText = t.isSelf ? "Self" : (t.isEnemy ? "Enemy" : "Ally");
    const distText = t.distanceLabel
      ? `${escapeHtml(t.distanceLabel)}${outOfRange ? ` (Out of ${classification.rangeFeet}ft)` : ""}`
      : "";

    return `
      <label class="spell-effect-row m-card m-flex-row m-align-center m-justify-between m-gap-8"
        data-token-id="${escapeHtml(t.id)}"
        data-in-range="${inRange ? "1" : "0"}"
        data-is-self="${t.isSelf ? "1" : "0"}"
        style="min-height: 44px; padding: 6px 10px; cursor: pointer;">
        <span class="m-flex-row m-align-center m-gap-8 m-min-w-0 m-flex-1">
          <input type="checkbox" class="spell-effect-checkbox" value="${escapeHtml(t.id)}"
            ${preCheckedIds.has(t.id) ? "checked" : ""}
            style="width: 20px; height: 20px; accent-color: #e65100; flex-shrink: 0; cursor: pointer;" />
          <span class="m-text-md m-semibold m-color-strong m-truncate">${escapeHtml(t.rawName)}</span>
        </span>
        <span class="m-flex-row m-align-center m-gap-6 m-shrink-0">
          ${distText ? `<span class="m-text-xs ${outOfRange ? "m-color-warning" : "m-color-muted"}">${distText}</span>` : ""}
          <span class="m-badge-neutral m-text-xs m-bold ${badgeClass}">${badgeText}</span>
        </span>
      </label>
    `;
  }).join("");

  const quickButtonsHtml = isMulti ? `
    <div class="m-flex-row m-gap-6">
      <button type="button" class="spell-effect-quick-btn m-compact m-flex-1 m-text-sm m-semibold" data-quick="allies"
        style="border-radius: 6px; background: rgba(34, 197, 94, 0.16); color: #86efac; border: 1px solid rgba(34, 197, 94, 0.45); cursor: pointer;">
        🤝 Allies (${rangeLabel})
      </button>
      ${classification.includesSelf ? `
      <button type="button" class="spell-effect-quick-btn m-compact m-flex-1 m-text-sm m-semibold" data-quick="self"
        style="border-radius: 6px; background: rgba(59, 130, 246, 0.18); color: #93c5fd; border: 1px solid rgba(59, 130, 246, 0.45); cursor: pointer;">
        👤 +Self
      </button>` : ""}
      <button type="button" class="spell-effect-quick-btn m-compact m-flex-1 m-text-sm m-semibold" data-quick="clear"
        style="border-radius: 6px; background: rgba(255, 255, 255, 0.08); color: #d4d4d8; border: 1px solid #444; cursor: pointer;">
        ✖ Clear
      </button>
    </div>
  ` : "";

  const content = `
    <div class="m-dialog m-flex-col m-gap-8" style="padding: 4px 2px;">
      ${resolvedSummary ? `<div class="m-text-xs m-color-muted">${escapeHtml(resolvedSummary)}</div>` : ""}
      ${effectSelectHtml}
      ${quickButtonsHtml}
      <div class="m-flex-col m-gap-4" style="max-height: min(260px, 40dvh); overflow-y: auto;">
        ${rowsHtml || '<p class="m-text-sm m-color-muted">No scene tokens found.</p>'}
      </div>
    </div>
  `;

  const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
  if (!DialogV2?.wait) {
    const recipients = Array.from(preCheckedIds)
      .map(id => resolveRecipientFromTokenId(id, actor))
      .filter(r => r.actor);
    return { effectInfo: effects[0], recipients, applyEffect: recipients.length > 0 };
  }

  const bindQuickControls = (root) => {
    if (!root) return;
    const checkboxes = Array.from(root.querySelectorAll(".spell-effect-checkbox"));
    if (!isMulti) {
      checkboxes.forEach(cb => {
        cb.addEventListener("change", () => {
          if (cb.checked) {
            for (const other of checkboxes) {
              if (other !== cb) other.checked = false;
            }
          }
        });
      });
    }
    root.querySelectorAll(".spell-effect-quick-btn").forEach(btn => {
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const mode = btn.dataset.quick;
        for (const cb of checkboxes) {
          const row = cb.closest(".spell-effect-row");
          if (mode === "clear") {
            cb.checked = false;
          } else if (mode === "allies") {
            cb.checked = row?.dataset.inRange === "1";
          } else if (mode === "self" && row?.dataset.isSelf === "1") {
            cb.checked = true;
          }
        }
      });
    });
    const sel = root.querySelector("#spell-effect-choice");
    sel?.addEventListener("click", e => e.stopPropagation());
  };

  const result = await DialogV2.wait({
    window: { title: `Apply Effect: ${item.name}` },
    classes: ["pf2e-mobile-target-dialog"],
    position: { width: Math.min(480, (globalThis.innerWidth || 496) - 16) },
    content,
    modal: true,
    rejectClose: false,
    render: (event, dialog) => bindQuickControls(dialog?.element ?? dialog),
    buttons: [
      {
        action: "apply",
        label: applyLabel,
        icon: "fa-solid fa-wand-magic-sparkles",
        default: true,
        callback: (event, button, dialog) => {
          const root = dialog?.element ?? dialog;
          const idx = parseInt(root?.querySelector?.("#spell-effect-choice")?.value ?? "0", 10);
          const effectInfo = effects[idx] ?? effects[0];
          const tokenIds = Array.from(root?.querySelectorAll?.(".spell-effect-checkbox:checked") ?? [])
            .map(cb => cb.value)
            .filter(Boolean);
          return { effectInfo, tokenIds, applyEffect: true };
        }
      },
      {
        action: "castOnly",
        label: skipLabel,
        icon: "fa-solid fa-forward",
        callback: () => ({ effectInfo: effects[0], tokenIds: [], applyEffect: false })
      },
      {
        action: "cancel",
        label: "Cancel",
        icon: "fa-solid fa-times"
      }
    ]
  });

  if (!result || typeof result !== "object") return false;
  const recipients = (result.tokenIds ?? [])
    .map(id => resolveRecipientFromTokenId(id, actor))
    .filter(r => r.actor);
  return {
    effectInfo: result.effectInfo ?? effects[0],
    recipients,
    applyEffect: Boolean(result.applyEffect && recipients.length > 0)
  };
}

/**
 * Convenience wrapper for spell effect recipient prompts, including spell target/range summary.
 * @param {object} sheet
 * @param {object} spell
 * @param {Array<object>} effects
 * @param {{ mode: string, rangeFeet: number|null, includesSelf: boolean, isAllySpell: boolean }} classification
 * @returns {Promise<{ effectInfo: object, recipients: Array<{ actor: Actor, token: object|null }>, applyEffect: boolean }|false>}
 */
export const promptSpellEffectRecipients = (sheet, spell, effects, classification) =>
  promptEffectRecipients(sheet, spell, effects, classification, {
    summaryText: formatSpellTargetSummary(spell)
  });
