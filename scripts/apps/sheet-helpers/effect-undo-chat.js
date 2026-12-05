/**
 * GM whisper chat card and undo handlers for effects/conditions applied by mobile sheets.
 * Posts a whisper to active/configured GMs listing each recipient with per-entry Undo and
 * Undo All buttons so GMs (on desktop or mobile) can revert unintended applications.
 */

import { escapeHtml } from "./effect-recipients.js";

export const GM_UNDO_FLAG_SCOPE = "pf2e-mobile-compact";
export const GM_UNDO_FLAG_KEY = "effectUndo";

let hookRegistered = false;

/**
 * Safely deep-clones a plain JSON-serializable snapshot value.
 * @param {unknown} value
 * @returns {unknown}
 */
function cloneSnapshot(value) {
  if (value === null || value === undefined) return null;
  if (typeof globalThis.foundry?.utils?.deepClone === "function") {
    return globalThis.foundry.utils.deepClone(value);
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

/**
 * Resolves all GM user IDs on the world for whispering undo controls.
 * @returns {string[]}
 */
export function getGmRecipientIds() {
  const whisperIds = globalThis.ChatMessage?.getWhisperRecipients?.("GM")
    ?.map(u => u?.id)
    .filter(Boolean);
  if (Array.isArray(whisperIds) && whisperIds.length > 0) {
    return Array.from(new Set(whisperIds));
  }

  const users = globalThis.game?.users?.contents
    ?? (globalThis.game?.users ? Array.from(globalThis.game.users) : []);
  return Array.from(new Set(users.filter(u => u?.isGM && u?.id).map(u => u.id)));
}

/**
 * Builds self-contained HTML for the GM effect-undo whisper card (works on both
 * desktop Foundry and inside docked mobile chat, without `<a class="content-link">`).
 * @param {{ effectName: string, casterName?: string, originItemName?: string|null, entries: Array<object> }} flagData
 * @returns {string}
 */
export function buildGmEffectUndoContent(flagData) {
  const effectName = escapeHtml(flagData?.effectName ?? "Effect");
  const casterName = escapeHtml(flagData?.casterName ?? "Unknown");
  const originItemName = flagData?.originItemName ? escapeHtml(flagData.originItemName) : "";
  const entries = Array.isArray(flagData?.entries) ? flagData.entries : [];

  const sourceLine = originItemName
    ? `Applied by <strong>${casterName}</strong> via <em>${originItemName}</em>`
    : `Applied by <strong>${casterName}</strong>`;

  const rowsHtml = entries.map((entry, idx) => {
    const actorName = escapeHtml(entry?.actorName ?? "Unknown");
    const kindLabel = entry?.action === "updated"
      ? ' <span style="opacity:0.75;font-size:0.85em;">(refreshed)</span>'
      : (entry?.action === "condition"
        ? ' <span style="opacity:0.75;font-size:0.85em;">(condition)</span>'
        : "");

    const actionHtml = entry?.undone
      ? '<span style="opacity:0.7;font-style:italic;">Undone</span>'
      : `<span class="pf2e-mobile-undo-actions"><button type="button" data-mobile-undo-index="${idx}" style="min-height:34px;padding:2px 10px;cursor:pointer;border-radius:4px;"><i class="fa-solid fa-rotate-left"></i> Undo</button></span>`;

    return `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 6px;border:1px solid rgba(128,128,128,0.3);border-radius:4px;">
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;"><strong>${actorName}</strong>${kindLabel}</span>
        ${actionHtml}
      </div>
    `;
  }).join("");

  const activeCount = entries.filter(e => !e?.undone).length;
  const undoAllHtml = activeCount >= 2
    ? `
      <div class="pf2e-mobile-undo-actions" style="margin-top:6px;">
        <button type="button" data-mobile-undo-all="1" style="width:100%;min-height:36px;padding:4px 10px;cursor:pointer;border-radius:4px;">
          <i class="fa-solid fa-rotate-left"></i> Undo All (${activeCount})
        </button>
      </div>
    `
    : "";

  return `
    <div class="pf2e-mobile-effect-undo-card" style="display:flex;flex-direction:column;gap:6px;">
      <div style="display:flex;flex-direction:column;gap:2px;">
        <div><i class="fa-solid fa-bolt"></i> <strong>${effectName}</strong></div>
        <div style="font-size:0.85em;opacity:0.85;">${sourceLine}</div>
      </div>
      <div style="display:flex;flex-direction:column;gap:4px;">
        ${rowsHtml}
      </div>
      ${undoAllHtml}
    </div>
  `;
}

/**
 * Posts a GM-whispered chat card with Undo controls after effects or conditions are applied.
 * @param {object} params
 * @returns {Promise<object|null>}
 */
export async function postGmEffectUndoMessage({ caster, originItem, effectName, effectUuid = null, entries }) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (typeof globalThis.ChatMessage?.create !== "function") return null;

  const gmIds = getGmRecipientIds();
  if (gmIds.length === 0) return null;

  const flagData = {
    effectName: effectName ?? "Effect",
    effectUuid: effectUuid ?? null,
    casterName: caster?.name ?? globalThis.game?.user?.name ?? "Unknown",
    originItemName: originItem?.name ?? null,
    entries: entries.map(e => ({ ...e, undone: Boolean(e?.undone) }))
  };

  try {
    const speaker = caster && typeof globalThis.ChatMessage.getSpeaker === "function"
      ? globalThis.ChatMessage.getSpeaker({ actor: caster })
      : undefined;
    return await globalThis.ChatMessage.create({
      whisper: gmIds,
      speaker,
      content: buildGmEffectUndoContent(flagData),
      flags: {
        [GM_UNDO_FLAG_SCOPE]: {
          [GM_UNDO_FLAG_KEY]: flagData
        }
      }
    });
  } catch (err) {
    console.warn("pf2e-mobile-compact | Failed to post GM effect undo message:", err);
    return null;
  }
}

/**
 * Reverts a single recorded effect or condition application entry on its target actor.
 * @param {object} entry
 * @returns {Promise<{ ok: boolean, reason?: string, summary?: string }>}
 */
export async function undoAppliedEffectEntry(entry) {
  const actor = entry?.actorUuid && typeof globalThis.fromUuid === "function"
    ? await globalThis.fromUuid(entry.actorUuid).catch(() => null)
    : null;
  if (!actor) {
    return { ok: false, reason: "Actor not found" };
  }

  if (entry.action === "condition" && entry.conditionSlug) {
    if (typeof actor.decreaseCondition === "function") {
      await actor.decreaseCondition(entry.conditionSlug);
    }
    return { ok: true, summary: `Decreased ${entry.conditionSlug} on ${entry.actorName ?? actor.name}` };
  }

  const existingItem = entry.itemId ? actor.items?.get?.(entry.itemId) ?? null : null;

  if (entry.action === "updated" && existingItem && entry.previous && typeof existingItem.update === "function") {
    const patch = {};
    if (entry.previous.start != null) patch["system.start"] = cloneSnapshot(entry.previous.start);
    if (entry.previous.context != null) patch["system.context"] = cloneSnapshot(entry.previous.context);
    if (entry.previous.duration != null) patch["system.duration"] = cloneSnapshot(entry.previous.duration);
    if (entry.previous.level != null) patch["system.level"] = cloneSnapshot(entry.previous.level);

    if (Object.keys(patch).length > 0) {
      await existingItem.update(patch);
    }
    return { ok: true, summary: `Restored previous effect on ${entry.actorName ?? actor.name}` };
  }

  if (existingItem) {
    if (typeof existingItem.delete === "function") {
      await existingItem.delete();
    } else if (typeof actor.deleteEmbeddedDocuments === "function" && entry.itemId) {
      await actor.deleteEmbeddedDocuments("Item", [entry.itemId]);
    }
  }
  return { ok: true, summary: `Removed from ${entry.actorName ?? actor.name}` };
}

/**
 * Re-renders any currently open mobile sheet belonging to `actorUuids`.
 * @param {Set<string>} actorUuids
 */
function rerenderAffectedMobileSheets(actorUuids) {
  if (!actorUuids || actorUuids.size === 0) return;
  const instances = globalThis.foundry?.applications?.instances?.values?.();
  if (!instances) return;
  for (const app of instances) {
    if (app?.rendered && app?.actor?.uuid && actorUuids.has(app.actor.uuid) && typeof app.render === "function") {
      app.render({ parts: ["header", "sheet"] });
    }
  }
}

/**
 * Executes GM-authorized undo for either one recipient entry or all remaining entries on a chat card.
 * @param {object} message
 * @param {object} [options={}]
 * @param {number|null} [options.index=null]
 * @param {boolean} [options.undoAll=false]
 * @returns {Promise<boolean>}
 */
export async function handleGmEffectUndoClick(message, { index = null, undoAll = false } = {}) {
  if (!globalThis.game?.user?.isGM) return false;

  const rawFlag = message?.flags?.[GM_UNDO_FLAG_SCOPE]?.[GM_UNDO_FLAG_KEY];
  if (!rawFlag?.entries?.length) return false;

  const updatedFlag = cloneSnapshot(rawFlag);
  const targetIndices = undoAll
    ? updatedFlag.entries.map((e, i) => (!e?.undone ? i : -1)).filter(i => i >= 0)
    : (Number.isInteger(index) && index >= 0 && index < updatedFlag.entries.length && !updatedFlag.entries[index]?.undone
      ? [index]
      : []);

  if (targetIndices.length === 0) return false;

  const undoneActors = [];
  const affectedUuids = new Set();

  for (const i of targetIndices) {
    const entry = updatedFlag.entries[i];
    try {
      const res = await undoAppliedEffectEntry(entry);
      if (res.ok) {
        entry.undone = true;
        undoneActors.push(entry.actorName ?? "Unknown");
        if (entry.actorUuid) affectedUuids.add(entry.actorUuid);
      }
    } catch (err) {
      console.warn(`pf2e-mobile-compact | Failed to undo effect for ${entry?.actorName}:`, err);
    }
  }

  if (undoneActors.length === 0) return false;

  rerenderAffectedMobileSheets(affectedUuids);

  if (typeof message.update === "function") {
    await message.update({
      content: buildGmEffectUndoContent(updatedFlag),
      [`flags.${GM_UNDO_FLAG_SCOPE}.${GM_UNDO_FLAG_KEY}`]: updatedFlag
    });
  }

  globalThis.ui?.notifications?.info?.(
    `Undid ${updatedFlag.effectName} for ${undoneActors.join(", ")}.`
  );
  return true;
}

/**
 * Registers the `renderChatMessageHTML` hook to hide Undo controls from non-GM users
 * and bind click handlers for GMs.
 */
export function registerGmEffectUndoChatHook() {
  if (hookRegistered || typeof globalThis.Hooks?.on !== "function") return;
  hookRegistered = true;

  globalThis.Hooks.on("renderChatMessageHTML", (message, htmlEl) => {
    const flagData = message?.flags?.[GM_UNDO_FLAG_SCOPE]?.[GM_UNDO_FLAG_KEY];
    if (!flagData) return;

    const el = htmlEl?.[0] ?? htmlEl;
    if (!el || typeof el.querySelectorAll !== "function") return;

    const actionWrappers = Array.from(el.querySelectorAll(".pf2e-mobile-undo-actions"));
    if (!globalThis.game?.user?.isGM) {
      for (const w of actionWrappers) {
        if (typeof w.remove === "function") {
          w.remove();
        } else if (w.style) {
          w.style.display = "none";
        }
      }
      return;
    }

    for (const btn of el.querySelectorAll("[data-mobile-undo-index]")) {
      btn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const idx = parseInt(btn.dataset.mobileUndoIndex, 10);
        btn.disabled = true;
        try {
          await handleGmEffectUndoClick(message, { index: idx });
        } finally {
          btn.disabled = false;
        }
      });
    }

    for (const btn of el.querySelectorAll("[data-mobile-undo-all]")) {
      btn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        btn.disabled = true;
        try {
          await handleGmEffectUndoClick(message, { undoAll: true });
        } finally {
          btn.disabled = false;
        }
      });
    }
  });
}
