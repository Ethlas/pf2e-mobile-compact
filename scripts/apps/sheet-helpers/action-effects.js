/**
 * Non-spell action and feat effect extraction, targeting classification (self / aura,
 * allies in range, single ally/creature), and prompt/application orchestration.
 */

import { getTargetableToken } from "../../tokens/token-adapter.js";
import {
  extractUuidsFromDescription,
  resolveEffectDocsFromUuids,
  normalizeUuid,
  promptEffectRecipients,
  applySpellEffectToActors
} from "./spell-effects.js";

/**
 * Checks whether an action or feat has the `attack` trait (so offensive strikes are excluded).
 * @param {object} item
 * @returns {boolean}
 */
function itemHasAttackTrait(item) {
  const rawTraits = item?.system?.traits?.value ?? [];
  const hasInArray = Array.isArray(rawTraits) && rawTraits.some(
    t => String(typeof t === "string" ? t : (t?.value ?? "")).toLowerCase() === "attack"
  );
  return Boolean(hasInArray || item?.traits?.has?.("attack"));
}

/**
 * Synchronous check determining whether a non-spell action/feat description embeds an effect `@UUID`.
 * Used during action context preparation to expose a Use button when no roll button exists.
 * @param {object} item
 * @returns {boolean}
 */
export function itemDescriptionHasEffectLink(item) {
  if (!item || itemHasAttackTrait(item)) return false;
  const desc = item.system?.description?.value;
  if (!desc || typeof desc !== "string") return false;

  if (/@UUID\[[^\]]*(?:effect)[^\]]*\]/i.test(desc)) {
    return true;
  }

  if (typeof globalThis.fromUuidSync === "function") {
    const uuids = extractUuidsFromDescription(desc);
    for (const uuid of uuids) {
      try {
        const doc = globalThis.fromUuidSync(uuid);
        if (doc?.type === "effect") return true;
      } catch {}
    }
  }

  return false;
}

/**
 * Resolves eligible PF2e `effect` items referenced in a non-spell action/feat description,
 * excluding attack actions and skipping `item.system.selfEffect.uuid`.
 * @param {object} item
 * @returns {Promise<Array<{ doc: object, uuid: string, name: string, slug: string, hasAura: boolean }>>}
 */
export async function resolveActionEffects(item) {
  if (!item || itemHasAttackTrait(item)) return [];
  const desc = item.system?.description?.value;
  if (!desc || typeof desc !== "string") return [];

  const selfUuid = normalizeUuid(item.system?.selfEffect?.uuid);
  const rawSelfUuid = String(item.system?.selfEffect?.uuid ?? "").trim();

  const seen = new Set();
  const candidateUuids = [];
  for (const raw of extractUuidsFromDescription(desc)) {
    const norm = normalizeUuid(raw);
    if ((selfUuid && norm === selfUuid) || (rawSelfUuid && raw === rawSelfUuid)) continue;
    if (seen.has(norm || raw)) continue;
    seen.add(norm || raw);
    candidateUuids.push(raw);
  }

  return resolveEffectDocsFromUuids(candidateUuids);
}

/**
 * Strips HTML tags and `@UUID[...]{label}` markup to plain lowercase text for rule-text parsing.
 * @param {string|null|undefined} html
 * @returns {string}
 */
function descriptionToPlainLower(html) {
  if (!html || typeof html !== "string") return "";
  return html
    .replace(/@UUID\[[^\]]*\]\{([^}]*)\}/g, "$1")
    .replace(/@UUID\[[^\]]*\]/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Classifies how a non-spell action's embedded effect should be targeted:
 * - `"self"`: effect carries an `Aura` rule element or only affects the user.
 * - `"allies-multi"`: affects allies in an emanation/aura/radius (`allies within X feet`).
 * - `"single-target"`: affects a single ally/willing creature/adjacent ally.
 * @param {object} item
 * @param {{ hasAura?: boolean }|null} effectInfo
 * @param {Actor|null} [actor]
 * @returns {{ mode: "self"|"allies-multi"|"single-target", rangeFeet: number|null, includesSelf: boolean, isAllySpell: boolean }}
 */
export function classifyActionEffectTargeting(item, effectInfo, actor = null) {
  if (effectInfo?.hasAura) {
    return {
      mode: "self",
      rangeFeet: 0,
      includesSelf: true,
      isAllySpell: true
    };
  }

  const text = descriptionToPlainLower(item?.system?.description?.value);

  // 2. Multi-ally / emanation area
  const emanationMatch = text.match(/(\d+)-(?:foot|ft\.?)\s+(?:emanation|aura)/);
  const alliesWithinMatch = text.match(/allies\s+within\s+(\d+)\s*(?:feet|foot)\b/);
  const multiAlliesMatch = /(?:all|each|any number of)\s+all(?:y|ies)\b/.test(text);
  if (emanationMatch || alliesWithinMatch || multiAlliesMatch) {
    const withinMatch = text.match(/within\s+(\d+)\s*feet\b/);
    const rawRange = emanationMatch?.[1] ?? alliesWithinMatch?.[1] ?? withinMatch?.[1] ?? null;
    const rangeFeet = rawRange !== null ? parseInt(rawRange, 10) : null;
    const includesSelf = !/other than you|allies but not you/.test(text);
    return {
      mode: "allies-multi",
      rangeFeet: Number.isFinite(rangeFeet) ? rangeFeet : null,
      includesSelf,
      isAllySpell: true
    };
  }

  // 3. Single ally / willing creature
  if (/\b(?:an?|one|1|target|adjacent|willing)\s+(?:ally|willing creature|creature|ally's)\b/.test(text)) {
    let rangeFeet = null;
    const withinMatch = text.match(/within\s+(\d+)\s*feet\b/);
    if (withinMatch) {
      rangeFeet = parseInt(withinMatch[1], 10);
    } else if (/\b(?:adjacent|within reach|touch)\b/.test(text)) {
      const reach = typeof actor?.getReach === "function" ? actor.getReach() : 5;
      rangeFeet = Number.isFinite(reach) && reach > 0 ? reach : 5;
    }
    const includesSelf = /\byou or an ally\b|\bcreature\b/.test(text);
    return {
      mode: "single-target",
      rangeFeet: Number.isFinite(rangeFeet) ? rangeFeet : null,
      includesSelf,
      isAllySpell: true
    };
  }

  // 4. Default self-effect fallback
  return {
    mode: "self",
    rangeFeet: 0,
    includesSelf: true,
    isAllySpell: true
  };
}

/**
 * Resolves embedded action effects and recipient targeting before executing a non-spell action.
 * Returns `false` if cancelled, `{ handledTargeting: false, effectPlan: null }` if no effects apply,
 * or `{ handledTargeting: true, targetToken, isMultiOrArea, skipRetarget, effectPlan }`.
 * @param {object} sheet
 * @param {object} item
 * @returns {Promise<object|false>}
 */
export async function prepareActionEffects(sheet, item) {
  const effects = await resolveActionEffects(item);
  if (effects.length === 0) {
    return { handledTargeting: false, effectPlan: null };
  }

  const classification = classifyActionEffectTargeting(item, effects[0], sheet.actor);
  if (classification.mode === "self") {
    return {
      handledTargeting: true,
      targetToken: null,
      isMultiOrArea: false,
      skipRetarget: true,
      effectPlan: {
        effectDoc: effects[0].doc,
        recipients: [{ actor: sheet.actor, token: sheet.token ?? null }],
        castRank: null,
        applyEffect: true
      }
    };
  }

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
            castRank: null,
            applyEffect: true
          }
        };
      }
    }
  }

  const picked = await promptEffectRecipients(sheet, item, effects, classification, {
    applyLabel: "Use & Apply",
    skipLabel: "Use Only",
    summaryText: classification.rangeFeet ? `Range: ${classification.rangeFeet} ft` : ""
  });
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
      castRank: null,
      applyEffect: picked.applyEffect
    }
  };
}

/**
 * Applies the resolved non-spell action effect plan to all chosen recipient actors.
 * @param {object} sheet
 * @param {object} item
 * @param {object|null} effectPrep
 */
export async function applyActionEffectPlan(sheet, item, effectPrep) {
  if (!effectPrep?.effectPlan?.applyEffect || !effectPrep.effectPlan.recipients?.length) {
    return;
  }
  await applySpellEffectToActors({
    caster: sheet.actor,
    originItem: item,
    effectDoc: effectPrep.effectPlan.effectDoc,
    castRank: null,
    recipients: effectPrep.effectPlan.recipients,
    casterToken: sheet.token ?? null
  });
}
