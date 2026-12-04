/**
 * Spell-effect extraction, ally-in-range targeting, GM socket relay,
 * and mobile chat tap-to-apply effect prompt helpers.
 */

import { getTargetableToken } from "../../tokens/token-adapter.js";
import { collectSceneCandidateTokens, isMultiTargetOrAreaSpell, formatSpellTargetSummary } from "./sheet-prompts.js";

export const SPELL_EFFECT_SOCKET_EVENT = "module.pf2e-mobile-compact";

let socketRegistered = false;
const pendingSocketRequests = new Map();

/**
 * Escapes HTML special characters for safe dialog interpolation.
 * @param {unknown} str
 * @returns {string}
 */
function escapeHtml(str) {
  const esc = globalThis.foundry?.utils?.escapeHTML;
  if (typeof esc === "function") return esc(String(str ?? ""));
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Normalizes a compendium UUID so 4-part references match 5-part Item UUIDs.
 * @param {string|null|undefined} uuid
 * @returns {string}
 */
function normalizeUuid(uuid) {
  const trimmed = String(uuid ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("Compendium.")) {
    const parts = trimmed.split(".");
    if (parts.length === 4) {
      return `${parts[0]}.${parts[1]}.${parts[2]}.Item.${parts[3]}`;
    }
  }
  return trimmed;
}

/**
 * Returns the heightened/variant spell document when available.
 * @param {object} spell
 * @param {number} [castRank]
 * @returns {object}
 */
function resolveVariantSpell(spell, castRank) {
  if (!spell) return spell;
  const effectiveRank = (typeof castRank === "number" && !Number.isNaN(castRank) && castRank > 0)
    ? castRank
    : (spell.rank ?? spell.system?.location?.heightenedLevel ?? spell.system?.level?.value ?? 1);
  if (typeof spell.loadVariant === "function" && effectiveRank > 0) {
    try {
      return spell.loadVariant({ castRank: effectiveRank }) ?? spell;
    } catch {
      return spell;
    }
  }
  return spell;
}

/**
 * Checks whether a spell requires an attack roll or saving throw (offensive spells).
 * @param {object} spell
 * @returns {boolean}
 */
function isOffensiveSpell(spell) {
  if (!spell) return false;
  if (spell.system?.defense?.save) return true;
  const traits = spell.system?.traits?.value ?? [];
  const hasAttack = Array.isArray(traits)
    ? traits.some(t => String(t).toLowerCase() === "attack")
    : Boolean(spell.traits?.has?.("attack"));
  return Boolean(hasAttack || spell.traits?.has?.("attack"));
}

/**
 * Extracts all `@UUID[...]` item references from an HTML description string.
 * @param {string|null|undefined} html
 * @returns {string[]}
 */
function extractUuidsFromDescription(html) {
  if (!html || typeof html !== "string") return [];
  const matches = [];
  const regex = /@UUID\[([^\]]+)\]/g;
  let m;
  while ((m = regex.exec(html)) !== null) {
    const raw = String(m[1] ?? "").trim();
    if (raw) matches.push(raw);
  }
  return matches;
}

/**
 * Resolves eligible cast-time PF2e `effect` items referenced by a spell.
 * Skips offensive spells (saving throws or spell attacks) and secondary immunity
 * effects when a primary effect is present.
 * @param {object} spell
 * @param {number} [castRank]
 * @returns {Promise<Array<{ doc: object, uuid: string, name: string, slug: string, hasAura: boolean }>>}
 */
export async function resolveCastSpellEffects(spell, castRank) {
  if (!spell) return [];
  const variant = resolveVariantSpell(spell, castRank);
  if (isOffensiveSpell(variant) || isOffensiveSpell(spell)) return [];

  const candidateUuids = [];
  const seen = new Set();
  const addUuid = (u) => {
    const raw = String(u ?? "").trim();
    if (!raw || seen.has(raw)) return;
    seen.add(raw);
    candidateUuids.push(raw);
  };

  addUuid(variant?.system?.selfEffect?.uuid);
  addUuid(spell?.system?.selfEffect?.uuid);
  for (const u of extractUuidsFromDescription(variant?.system?.description?.value)) addUuid(u);
  for (const u of extractUuidsFromDescription(spell?.system?.description?.value)) addUuid(u);

  if (candidateUuids.length === 0 || typeof globalThis.fromUuid !== "function") return [];

  const resolved = [];
  for (const uuid of candidateUuids) {
    try {
      const doc = await globalThis.fromUuid(uuid);
      if (doc && doc.type === "effect") {
        const slug = String(doc.slug ?? doc.system?.slug ?? "");
        const rules = Array.isArray(doc.system?.rules) ? doc.system.rules : [];
        const hasAura = rules.some(r => r?.key === "Aura");
        resolved.push({
          doc,
          uuid: doc.uuid ?? uuid,
          name: doc.name ?? "Effect",
          slug,
          hasAura
        });
      }
    } catch {}
  }

  if (resolved.length <= 1) return resolved;

  const nonImmunity = resolved.filter(e =>
    !e.slug.endsWith("-immunity") && !/immunity/i.test(e.name)
  );
  return nonImmunity.length > 0 ? nonImmunity : resolved;
}

/**
 * Determines whether a spell is a beneficial buff/healing spell for allies or self.
 * @param {object} spell
 * @returns {boolean}
 */
export function isAllyBeneficialSpell(spell) {
  if (!spell || isOffensiveSpell(spell)) return false;
  const targetStr = String(spell.system?.target?.value ?? "").toLowerCase();
  const descStr = String(spell.system?.description?.value ?? "").toLowerCase();
  const traits = Array.isArray(spell.system?.traits?.value)
    ? spell.system.traits.value.map(t => String(t).toLowerCase())
    : [];

  if (/\b(ally|allies|willing|you)\b/.test(targetStr)) return true;
  if (traits.includes("composition") || traits.includes("healing")) return true;
  if (/\b(ally|allies|willing|you and)\b/.test(descStr)) return true;
  return false;
}

/**
 * Determines whether a spell's beneficial area/target includes the caster ("you").
 * @param {object} spell
 * @returns {boolean}
 */
export function spellIncludesSelf(spell) {
  if (!spell) return true;
  const targetStr = String(spell.system?.target?.value ?? "").toLowerCase();
  const descStr = String(spell.system?.description?.value ?? "").toLowerCase();
  const combined = `${targetStr} ${descStr}`;

  if (/\bother than you\b/.test(combined)) return false;
  if (/\b(you and|yourself|you or|willing creature|1 creature|creatures)\b/.test(combined)) return true;
  return true;
}

/**
 * Parses the effective range or emanation radius in feet for a spell.
 * Returns `null` if unlimited or unparseable.
 * @param {object} spell
 * @param {number} [castRank]
 * @param {Actor|null} [actor]
 * @returns {number|null}
 */
export function getSpellEffectiveRangeFeet(spell, castRank, actor = null) {
  const variant = resolveVariantSpell(spell, castRank);
  const docs = variant && variant !== spell ? [variant, spell] : [spell];

  for (const doc of docs) {
    const areaType = String(doc?.area?.type ?? doc?.system?.area?.type ?? "").toLowerCase();
    const areaVal = Number(doc?.area?.value ?? doc?.system?.area?.value ?? 0);
    if (areaType === "emanation" && Number.isFinite(areaVal) && areaVal > 0) {
      return areaVal;
    }
  }

  for (const doc of docs) {
    const rangeStr = String(doc?.system?.range?.value ?? "").trim().toLowerCase();
    if (!rangeStr) continue;
    if (rangeStr === "touch") {
      const reach = typeof actor?.getReach === "function" ? actor.getReach() : 5;
      return Number.isFinite(reach) && reach > 0 ? reach : 5;
    }
    const ftMatch = rangeStr.match(/(\d+)\s*(?:feet|foot|ft)\b/i);
    if (ftMatch) {
      const parsed = parseInt(ftMatch[1], 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }

  for (const doc of docs) {
    const areaVal = Number(doc?.area?.value ?? doc?.system?.area?.value ?? 0);
    if (Number.isFinite(areaVal) && areaVal > 0) return areaVal;
  }

  return null;
}

/**
 * Classifies how a spell's effect should be targeted on cast:
 * - `"self"`: aura spells (e.g., *Bless*) or self-only spells (e.g., *Shield*, *Sure Strike*).
 * - `"allies-multi"`: ally-buff emanations/multi-target spells without Aura (e.g., *Courageous Anthem*).
 * - `"multi-target"`: non-ally multi-target/area effect spells.
 * - `"single-target"`: single-target spells (e.g., *Heroism*, *Soothe*, *Haste*).
 * @param {object} spell
 * @param {{ hasAura?: boolean }|null} effectInfo
 * @param {number} [castRank]
 * @param {Actor|null} [actor]
 * @returns {{ mode: "self"|"allies-multi"|"multi-target"|"single-target", rangeFeet: number|null, includesSelf: boolean, isAllySpell: boolean }}
 */
export function classifySpellEffectTargeting(spell, effectInfo, castRank, actor = null) {
  const sys = spell?.system ?? {};
  const rangeStr = String(sys.range?.value ?? "").trim().toLowerCase();
  const targetStr = String(sys.target?.value ?? "").trim().toLowerCase();
  const hasArea = Boolean(spell?.area?.value || spell?.area?.type || sys.area?.value || sys.area?.type);
  const includesSelf = spellIncludesSelf(spell);
  const isAllySpell = isAllyBeneficialSpell(spell);

  if (
    effectInfo?.hasAura ||
    (!rangeStr && !targetStr && !hasArea) ||
    targetStr === "self" ||
    targetStr === "you"
  ) {
    return {
      mode: "self",
      rangeFeet: 0,
      includesSelf: true,
      isAllySpell: true
    };
  }

  const rangeFeet = getSpellEffectiveRangeFeet(spell, castRank, actor);
  if (isMultiTargetOrAreaSpell(spell, castRank)) {
    return {
      mode: isAllySpell ? "allies-multi" : "multi-target",
      rangeFeet,
      includesSelf,
      isAllySpell
    };
  }

  return {
    mode: "single-target",
    rangeFeet,
    includesSelf,
    isAllySpell
  };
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
 * @param {object} spell
 * @param {Array<object>} effects
 * @param {{ mode: string, rangeFeet: number|null, includesSelf: boolean, isAllySpell: boolean }} classification
 * @returns {Promise<{ effectInfo: object, recipients: Array<{ actor: Actor, token: object|null }>, applyEffect: boolean }|false>}
 */
export async function promptSpellEffectRecipients(sheet, spell, effects, classification) {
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
    : `<div class="m-text-sm m-color-soft">Effect: <strong class="m-color-strong">${escapeHtml(effects[0]?.name ?? spell.name)}</strong></div>`;

  const rangeLabel = classification.rangeFeet !== null ? `≤${classification.rangeFeet}ft` : "In Range";
  const summaryText = formatSpellTargetSummary(spell);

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
      ${summaryText ? `<div class="m-text-xs m-color-muted">${escapeHtml(summaryText)}</div>` : ""}
      ${effectSelectHtml}
      ${quickButtonsHtml}
      <div class="m-flex-col m-gap-4" style="max-height: 260px; overflow-y: auto;">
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
    window: { title: `Apply Effect: ${spell.name}` },
    classes: ["pf2e-mobile-target-dialog"],
    content,
    modal: true,
    rejectClose: false,
    render: (event, dialog) => bindQuickControls(dialog?.element ?? dialog),
    buttons: [
      {
        action: "apply",
        label: "Cast & Apply",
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
        label: "Cast Only",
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
 * Builds an embedded PF2e spell effect item object with cast rank, origin, and start time.
 * @param {object} params
 * @returns {object}
 */
export function buildSpellEffectSource({ caster, spell, effectDoc, castRank, targetActor, casterToken = null, targetToken = null }) {
  const source = typeof effectDoc.toObject === "function"
    ? effectDoc.toObject()
    : foundry.utils.deepClone(effectDoc);
  delete source._id;
  source._id = null;

  if (!source.system) source.system = {};
  if (typeof castRank === "number" && castRank > 0) {
    source.system.level = { ...(source.system.level ?? {}), value: castRank };
  }

  const resolvedCasterToken = casterToken
    ?? caster?.getActiveTokens?.(true, true)?.[0]
    ?? caster?.getActiveTokens?.()?.[0]?.document
    ?? null;
  const resolvedTargetToken = targetToken
    ?? targetActor?.getActiveTokens?.(true, true)?.[0]
    ?? targetActor?.getActiveTokens?.()?.[0]?.document
    ?? null;

  const spellOrigin = typeof spell?.getOriginData === "function" ? spell.getOriginData() : null;
  const entry = spell?.spellcasting ?? null;
  source.system.context = {
    origin: {
      actor: caster?.uuid ?? null,
      item: spell?.uuid ?? null,
      token: resolvedCasterToken?.uuid ?? null,
      spellcasting: spellOrigin?.spellcasting ?? (entry ? {
        attribute: {
          type: entry.attribute ?? "cha",
          mod: entry.statistic?.attributeModifier?.value ?? 0
        },
        tradition: entry.tradition ?? null
      } : null),
      rollOptions: spellOrigin?.rollOptions ?? []
    },
    target: {
      actor: targetActor?.uuid ?? null,
      token: resolvedTargetToken?.uuid ?? null
    },
    roll: null
  };

  const worldTime = globalThis.game?.time?.worldTime ?? 0;
  const initiative = globalThis.game?.combat?.combatant?.initiative ?? null;
  if (!source.system.start || !source.system.start.value) {
    source.system.start = { value: worldTime, initiative };
  }

  return source;
}

/**
 * Finds an existing matching effect on `targetActor` so recasting refreshes instead of stacking.
 * @param {Actor} targetActor
 * @param {object} effectDoc
 * @returns {object|null}
 */
export function findExistingMatchingEffect(targetActor, effectDoc) {
  const effects = Array.isArray(targetActor?.itemTypes?.effect)
    ? targetActor.itemTypes.effect
    : (Array.isArray(targetActor?.items) ? targetActor.items.filter(i => i?.type === "effect") : []);
  if (effects.length === 0) return null;

  const targetUuid = normalizeUuid(effectDoc?.uuid ?? effectDoc?.sourceId);
  const targetSlug = String(effectDoc?.slug ?? effectDoc?.system?.slug ?? "").trim().toLowerCase();

  return effects.find(e => {
    const srcIds = [e.sourceId, e._stats?.compendiumSource, e._stats?.duplicateSource, e.flags?.core?.sourceId]
      .filter(Boolean)
      .map(normalizeUuid);
    if (targetUuid && srcIds.includes(targetUuid)) return true;
    const eSlug = String(e.slug ?? e.system?.slug ?? "").trim().toLowerCase();
    return Boolean(targetSlug && eSlug && eSlug === targetSlug);
  }) ?? null;
}

/**
 * Applies a built effect source to one actor, replacing an existing matching effect if present.
 * @param {Actor} targetActor
 * @param {object} effectDoc
 * @param {object} effectSource
 * @returns {Promise<boolean>}
 */
export async function applyEffectToSingleActor(targetActor, effectDoc, effectSource) {
  if (!targetActor || typeof targetActor.createEmbeddedDocuments !== "function") return false;
  const existing = findExistingMatchingEffect(targetActor, effectDoc);
  if (existing) {
    if (typeof existing.delete === "function") {
      await existing.delete();
    } else if (typeof targetActor.deleteEmbeddedDocuments === "function" && existing.id) {
      await targetActor.deleteEmbeddedDocuments("Item", [existing.id]);
    }
  }
  await targetActor.createEmbeddedDocuments("Item", [effectSource]);
  return true;
}

function hasActiveGM() {
  if (globalThis.game?.users?.activeGM) return true;
  const list = globalThis.game?.users?.contents ?? (globalThis.game?.users ? Array.from(globalThis.game.users) : []);
  return list.some(u => u?.isGM && u?.active);
}

/**
 * Applies a spell effect to one or more recipient actors (owned locally, unowned via active GM socket).
 * @param {object} params
 * @returns {Promise<{ appliedNames: string[], skippedNames: string[] }>}
 */
export async function applySpellEffectToActors({ caster, spell, effectDoc, castRank, recipients, casterToken = null }) {
  const uniqueRecipients = [];
  const seenActors = new Set();
  for (const r of recipients ?? []) {
    const actor = r?.actor;
    if (!actor) continue;
    const key = actor.uuid ?? actor.id ?? actor;
    if (seenActors.has(key)) continue;
    seenActors.add(key);
    uniqueRecipients.push(r);
  }

  if (!effectDoc || uniqueRecipients.length === 0) {
    return { appliedNames: [], skippedNames: [] };
  }

  const appliedNames = [];
  const skippedNames = [];
  const remoteEntries = [];

  for (const { actor: targetActor, token: targetToken } of uniqueRecipients) {
    const canModify = Boolean(globalThis.game?.user?.isGM || targetActor.isOwner);
    if (canModify) {
      try {
        const source = buildSpellEffectSource({
          caster,
          spell,
          effectDoc,
          castRank,
          targetActor,
          casterToken,
          targetToken
        });
        await applyEffectToSingleActor(targetActor, effectDoc, source);
        appliedNames.push(targetActor.name);
      } catch (err) {
        console.warn(`pf2e-mobile-compact | Failed to apply ${effectDoc.name} to ${targetActor.name}:`, err);
        skippedNames.push(targetActor.name);
      }
    } else {
      remoteEntries.push({ targetActor, targetToken });
    }
  }

  if (remoteEntries.length > 0) {
    if (globalThis.game?.socket && hasActiveGM()) {
      const requestId = `se-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const remoteResult = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingSocketRequests.delete(requestId);
          resolve({ appliedNames: [], failedNames: remoteEntries.map(e => e.targetActor.name) });
        }, 4000);
        pendingSocketRequests.set(requestId, (payload) => {
          clearTimeout(timer);
          pendingSocketRequests.delete(requestId);
          resolve(payload);
        });
        globalThis.game.socket.emit(SPELL_EFFECT_SOCKET_EVENT, {
          action: "applySpellEffect",
          requestId,
          senderId: globalThis.game.user?.id ?? null,
          casterUuid: caster?.uuid ?? null,
          spellUuid: spell?.uuid ?? null,
          effectUuid: effectDoc.uuid ?? null,
          castRank: castRank ?? null,
          targets: remoteEntries.map(e => ({
            actorUuid: e.targetActor.uuid,
            tokenUuid: e.targetToken?.uuid ?? null
          }))
        });
      });
      appliedNames.push(...(remoteResult?.appliedNames ?? []));
      skippedNames.push(...(remoteResult?.failedNames ?? []));
    } else {
      skippedNames.push(...remoteEntries.map(e => e.targetActor.name));
    }
  }

  if (appliedNames.length > 0) {
    globalThis.ui?.notifications?.info?.(`Applied ${effectDoc.name} to ${appliedNames.join(", ")}.`);
  }
  if (skippedNames.length > 0) {
    globalThis.ui?.notifications?.warn?.(`Could not apply ${effectDoc.name} to ${skippedNames.join(", ")} (requires GM online or ownership).`);
  }

  return { appliedNames, skippedNames };
}

/**
 * Registers the GM socket relay listener so non-GM players can apply ally buffs to unowned tokens.
 */
export function registerSpellEffectSocket() {
  if (socketRegistered || typeof globalThis.game?.socket?.on !== "function") return;
  socketRegistered = true;

  globalThis.game.socket.on(SPELL_EFFECT_SOCKET_EVENT, async (data) => {
    if (!data || typeof data !== "object") return;

    if (data.action === "applySpellEffectResult" && data.requestId) {
      const cb = pendingSocketRequests.get(data.requestId);
      if (cb) cb(data);
      return;
    }

    if (data.action !== "applySpellEffect") return;

    const currentUser = globalThis.game?.user;
    if (!currentUser?.isGM) return;
    const activeGM = globalThis.game?.users?.activeGM;
    if (activeGM && activeGM.id !== currentUser.id) return;

    const appliedNames = [];
    const failedNames = [];
    try {
      const sender = data.senderId ? globalThis.game?.users?.get?.(data.senderId) : null;
      const caster = data.casterUuid && typeof globalThis.fromUuid === "function" ? await globalThis.fromUuid(data.casterUuid) : null;
      const effectDoc = data.effectUuid && typeof globalThis.fromUuid === "function" ? await globalThis.fromUuid(data.effectUuid) : null;
      const spell = data.spellUuid && typeof globalThis.fromUuid === "function" ? await globalThis.fromUuid(data.spellUuid) : null;

      const senderOwnsCaster = Boolean(
        sender && (sender.isGM || (caster && (caster.testUserPermission?.(sender, "OWNER") || caster.ownership?.[sender.id] === 3)))
      );
      if (!senderOwnsCaster || !effectDoc || effectDoc.type !== "effect") {
        for (const t of data.targets ?? []) {
          const tActor = t.actorUuid && typeof globalThis.fromUuid === "function" ? await globalThis.fromUuid(t.actorUuid) : null;
          failedNames.push(tActor?.name ?? "Unknown");
        }
      } else {
        for (const t of data.targets ?? []) {
          const targetActor = t.actorUuid && typeof globalThis.fromUuid === "function" ? await globalThis.fromUuid(t.actorUuid) : null;
          const targetToken = t.tokenUuid && typeof globalThis.fromUuid === "function" ? await globalThis.fromUuid(t.tokenUuid) : null;
          if (!targetActor) continue;
          try {
            const source = buildSpellEffectSource({
              caster,
              spell,
              effectDoc,
              castRank: data.castRank,
              targetActor,
              targetToken
            });
            await applyEffectToSingleActor(targetActor, effectDoc, source);
            appliedNames.push(targetActor.name);
          } catch {
            failedNames.push(targetActor.name);
          }
        }
      }
    } catch {}

    globalThis.game.socket.emit(SPELL_EFFECT_SOCKET_EVENT, {
      action: "applySpellEffectResult",
      requestId: data.requestId,
      appliedNames,
      failedNames
    });
  });
}

/**
 * Orchestrates cast-time effect resolution and targeting before casting a spell.
 * Returns `false` if cancelled, `{ handledTargeting: false, effectPlan: null }` if no cast effects exist,
 * or `{ handledTargeting: true, targetToken, isMultiOrArea, skipRetarget, effectPlan }`.
 * @param {object} sheet
 * @param {object} spell
 * @param {number} [castRank]
 * @returns {Promise<object|false>}
 */
export async function prepareSpellCastEffects(sheet, spell, castRank) {
  const effectiveRank = (typeof castRank === "number" && !Number.isNaN(castRank) && castRank > 0)
    ? castRank
    : (spell?.rank ?? spell?.system?.location?.heightenedLevel ?? spell?.system?.level?.value ?? 1);

  const effects = await resolveCastSpellEffects(spell, effectiveRank);
  if (effects.length === 0) {
    return { handledTargeting: false, effectPlan: null };
  }

  const classification = classifySpellEffectTargeting(spell, effects[0], effectiveRank, sheet.actor);
  if (classification.mode === "self") {
    return {
      handledTargeting: true,
      targetToken: null,
      isMultiOrArea: false,
      skipRetarget: true,
      effectPlan: {
        effectDoc: effects[0].doc,
        recipients: [{ actor: sheet.actor, token: sheet.token ?? null }],
        castRank: effectiveRank,
        applyEffect: true
      }
    };
  }

  // Single-target ally/creature spell: fast-path when exactly 1 valid target is already selected
  if (classification.mode === "single-target") {
    const currentTargets = Array.from(globalThis.game?.user?.targets ?? []).filter(t => t.id);
    if (currentTargets.length === 1) {
      const primary = getTargetableToken(currentTargets[0].id) ?? currentTargets[0];
      const primaryActor = primary?.actor ?? primary?.document?.actor ?? null;
      const isSelf = primaryActor?.id === sheet.actor?.id;
      if (primaryActor && (classification.includesSelf || !isSelf)) {
        return {
          handledTargeting: true,
          targetToken: primary,
          isMultiOrArea: false,
          skipRetarget: false,
          effectPlan: {
            effectDoc: effects[0].doc,
            recipients: [{ actor: primaryActor, token: primary?.document ?? primary }],
            castRank: effectiveRank,
            applyEffect: true
          }
        };
      }
    }
  }

  const picked = await promptSpellEffectRecipients(sheet, spell, effects, classification);
  if (picked === false) return false;

  const isMulti = classification.mode === "allies-multi" || classification.mode === "multi-target";
  const firstToken = picked.recipients?.[0]?.token ?? null;
  return {
    handledTargeting: true,
    targetToken: isMulti ? null : firstToken,
    isMultiOrArea: isMulti,
    skipRetarget: isMulti,
    effectPlan: {
      effectDoc: picked.effectInfo?.doc ?? effects[0].doc,
      recipients: picked.recipients,
      castRank: effectiveRank,
      applyEffect: picked.applyEffect
    }
  };
}

/**
 * Synchronous check determining whether a clicked chat `.content-link` element
 * represents an effect or condition link.
 * @param {HTMLElement|null} linkEl
 * @returns {boolean}
 */
export function isChatEffectLinkElement(linkEl) {
  if (!linkEl) return false;
  const uuid = String(linkEl.dataset?.uuid ?? "").trim();
  if (!uuid) return false;
  const pack = String(linkEl.dataset?.pack ?? "").toLowerCase();
  const type = String(linkEl.dataset?.type ?? "").toLowerCase();
  if (pack.includes("effect") || pack.includes("condition") || type === "effect" || type === "condition") {
    return true;
  }
  const text = String(linkEl.textContent ?? "").trim().toLowerCase();
  if (/^(?:spell |feat |item |equipment |stance )?effect:/.test(text)) return true;
  if (typeof globalThis.fromUuidSync === "function") {
    try {
      const syncDoc = globalThis.fromUuidSync(uuid);
      if (syncDoc?.type === "effect" || syncDoc?.type === "condition") return true;
    } catch {}
  }
  return false;
}

/**
 * Handles tapping an effect or condition link in mobile chat by prompting to apply it
 * to the active sheet's character (or viewing the item sheet).
 * @param {HTMLElement} linkEl
 * @param {object|null} sheet
 */
export async function handleChatEffectLinkClick(linkEl, sheet) {
  const uuid = String(linkEl?.dataset?.uuid ?? "").trim();
  if (!uuid || typeof globalThis.fromUuid !== "function") return;

  let doc = null;
  try {
    doc = await globalThis.fromUuid(uuid);
  } catch {
    doc = null;
  }
  if (!doc) return;

  if (doc.type !== "effect" && doc.type !== "condition") {
    doc.sheet?.render?.(true);
    return;
  }

  const targetActor = (sheet?.actor?.type === "character" ? sheet.actor : null)
    ?? globalThis.game?.user?.character
    ?? sheet?.actor;

  if (!targetActor) {
    doc.sheet?.render?.(true);
    return;
  }

  // Extract optional origin/rank metadata from the enclosing chat message
  const msgEl = linkEl.closest?.("[data-message-id]");
  const messageId = msgEl?.dataset?.messageId;
  const chatMsg = messageId ? globalThis.game?.messages?.get?.(messageId) : null;
  const msgRank = Number(chatMsg?.flags?.pf2e?.casting?.level ?? chatMsg?.item?.rank ?? 0) || null;
  const originActorUuid = chatMsg?.flags?.pf2e?.origin?.actor ?? null;
  const originActor = originActorUuid ? await globalThis.fromUuid(originActorUuid).catch(() => null) : null;
  const originItemUuid = chatMsg?.flags?.pf2e?.origin?.uuid ?? null;
  const originItem = originItemUuid ? await globalThis.fromUuid(originItemUuid).catch(() => null) : null;

  const isCondition = doc.type === "condition";
  const alreadyActive = isCondition
    ? Boolean(targetActor.hasCondition?.(doc.slug ?? doc.system?.slug))
    : Boolean(findExistingMatchingEffect(targetActor, doc));

  const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
  let choice = "apply";
  if (DialogV2?.wait) {
    choice = await DialogV2.wait({
      window: { title: `Apply ${doc.name}?` },
      classes: ["pf2e-mobile-target-dialog"],
      modal: true,
      rejectClose: false,
      content: `
        <div class="m-dialog m-flex-col m-gap-8" style="padding: 6px 2px;">
          <p class="m-text-base m-color-strong" style="margin: 0;">
            Apply <strong>${escapeHtml(doc.name)}</strong> to <strong>${escapeHtml(targetActor.name)}</strong>?
          </p>
          ${alreadyActive ? '<p class="m-text-sm m-color-warning" style="margin: 0;">Already active — applying will refresh or increment it.</p>' : ""}
        </div>
      `,
      buttons: [
        {
          action: "apply",
          label: `Apply to ${targetActor.name}`,
          icon: "fa-solid fa-check",
          default: true
        },
        {
          action: "view",
          label: "View",
          icon: "fa-solid fa-eye"
        },
        {
          action: "cancel",
          label: "Cancel",
          icon: "fa-solid fa-times"
        }
      ]
    });
  }

  if (choice === "view") {
    doc.sheet?.render?.(true);
    return;
  }
  if (choice !== "apply") return;

  if (isCondition) {
    const slug = doc.slug ?? doc.system?.slug;
    if (typeof targetActor.increaseCondition === "function" && slug) {
      await targetActor.increaseCondition(slug);
    } else if (typeof targetActor.createEmbeddedDocuments === "function") {
      const condSource = typeof doc.toObject === "function" ? doc.toObject() : foundry.utils.deepClone(doc);
      delete condSource._id;
      await targetActor.createEmbeddedDocuments("Item", [condSource]);
    }
    globalThis.ui?.notifications?.info?.(`Applied ${doc.name} to ${targetActor.name}.`);
  } else {
    await applySpellEffectToActors({
      caster: originActor ?? targetActor,
      spell: originItem,
      effectDoc: doc,
      castRank: msgRank ?? doc.system?.level?.value ?? null,
      recipients: [{ actor: targetActor, token: null }]
    });
  }

  sheet?.render?.({ parts: ["header", "sheet"] });
}
