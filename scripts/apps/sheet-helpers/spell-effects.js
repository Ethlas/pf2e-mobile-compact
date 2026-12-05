/**
 * Spell-effect extraction and targeting classification (self / ally area / single target), the cast-time
 * effect plan, and the mobile chat tap-to-apply prompt. Application and recipient picking live in
 * effect-application.js and effect-recipients.js (re-exported here for existing imports).
 */

import { getTargetableToken } from "../../tokens/token-adapter.js";
import { isMultiTargetOrAreaSpell } from "./sheet-prompts.js";
import {
  SPELL_EFFECT_SOCKET_EVENT,
  normalizeUuid,
  buildSpellEffectSource,
  findExistingMatchingEffect,
  applyEffectToSingleActor,
  applySpellEffectToActors,
  registerSpellEffectSocket
} from "./effect-application.js";
import {
  escapeHtml,
  findAlliesInRange,
  promptEffectRecipients,
  promptSpellEffectRecipients
} from "./effect-recipients.js";
import {
  postGmEffectUndoMessage,
  handleGmEffectUndoClick,
  registerGmEffectUndoChatHook
} from "./effect-undo-chat.js";

export {
  SPELL_EFFECT_SOCKET_EVENT,
  normalizeUuid,
  buildSpellEffectSource,
  findExistingMatchingEffect,
  applyEffectToSingleActor,
  applySpellEffectToActors,
  registerSpellEffectSocket,
  findAlliesInRange,
  escapeHtml,
  promptEffectRecipients,
  promptSpellEffectRecipients,
  postGmEffectUndoMessage,
  handleGmEffectUndoClick,
  registerGmEffectUndoChatHook
};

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
export function extractUuidsFromDescription(html) {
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
 * Resolves compendium/world `@UUID` references into eligible PF2e `effect` items,
 * filtering out secondary `-immunity` effects when a primary effect is present.
 * @param {string[]} uuids
 * @returns {Promise<Array<{ doc: object, uuid: string, name: string, slug: string, hasAura: boolean }>>}
 */
export async function resolveEffectDocsFromUuids(uuids) {
  if (!Array.isArray(uuids) || uuids.length === 0 || typeof globalThis.fromUuid !== "function") {
    return [];
  }

  const resolved = [];
  for (const uuid of uuids) {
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

  return resolveEffectDocsFromUuids(candidateUuids);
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
      position: { width: Math.min(480, (globalThis.innerWidth || 496) - 16) },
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
          label: "Apply",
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
    await postGmEffectUndoMessage({
      caster: originActor ?? targetActor,
      originItem,
      effectName: doc.name,
      effectUuid: doc.uuid ?? null,
      entries: [{
        actorUuid: targetActor.uuid ?? null,
        actorName: targetActor.name ?? "Unknown",
        conditionSlug: slug ?? null,
        action: "condition",
        undone: false
      }]
    });
    globalThis.ui?.notifications?.info?.(`Applied ${doc.name} to ${targetActor.name}.`);
  } else {
    await applySpellEffectToActors({
      caster: originActor ?? targetActor,
      originItem,
      effectDoc: doc,
      castRank: msgRank ?? doc.system?.level?.value ?? null,
      recipients: [{ actor: targetActor, token: null }]
    });
  }

  sheet?.render?.({ parts: ["header", "sheet"] });
}
