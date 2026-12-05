/**
 * Effect application: builds PF2e effect items for a recipient, refreshes or creates them on the
 * recipient actor, and relays the write through the active GM (socket) when the user does not own the recipient.
 * Shared by spell casts, non-spell actions and the chat tap-to-apply prompt.
 */

import { postGmEffectUndoMessage } from "./effect-undo-chat.js";

export const SPELL_EFFECT_SOCKET_EVENT = "module.pf2e-mobile-compact";

let socketRegistered = false;
const pendingSocketRequests = new Map();

/**
 * Normalizes a compendium UUID so 4-part references match 5-part Item UUIDs.
 * @param {string|null|undefined} uuid
 * @returns {string}
 */
export function normalizeUuid(uuid) {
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
 * Builds an embedded PF2e effect item object with optional cast rank, origin, and start time.
 * @param {object} params
 * @returns {object}
 */
export function buildSpellEffectSource({ caster, originItem, spell, effectDoc, castRank, targetActor, casterToken = null, targetToken = null }) {
  const item = originItem ?? spell ?? null;
  const source = typeof effectDoc.toObject === "function"
    ? effectDoc.toObject()
    : foundry.utils.deepClone(effectDoc);
  delete source._id;
  source._id = null;

  if (!source.system) source.system = {};
  if (typeof castRank === "number" && !Number.isNaN(castRank) && castRank > 0) {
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

  const itemOrigin = typeof item?.getOriginData === "function" ? item.getOriginData() : null;
  const entry = item?.spellcasting ?? null;
  source.system.context = {
    origin: {
      actor: caster?.uuid ?? null,
      item: item?.uuid ?? null,
      token: resolvedCasterToken?.uuid ?? null,
      spellcasting: itemOrigin?.spellcasting ?? (entry ? {
        attribute: {
          type: entry.attribute ?? "cha",
          mod: entry.statistic?.attributeModifier?.value ?? 0
        },
        tradition: entry.tradition ?? null
      } : null),
      rollOptions: itemOrigin?.rollOptions ?? []
    },
    target: {
      actor: targetActor?.uuid ?? null,
      token: resolvedTargetToken?.uuid ?? null
    },
    roll: null
  };

  const worldTime = globalThis.game?.time?.worldTime ?? 0;
  const initiative = globalThis.game?.combat?.combatant?.initiative ?? null;
  source.system.start = { value: worldTime, initiative };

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
 * Safely clones a JSON-serializable object for undo state snapshots.
 * @param {unknown} value
 * @returns {unknown}
 */
function cloneUndoValue(value) {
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
 * Applies a built effect source to one actor, refreshing an existing matching effect in place
 * when possible (avoiding delete/recreate hook races), or replacing/creating it.
 * @param {Actor} targetActor
 * @param {object} effectDoc
 * @param {object} effectSource
 * @returns {Promise<{ actorUuid: string|null, actorName: string, itemId: string|null, action: "updated"|"created", previous?: object, undone: boolean }|null>}
 */
export async function applyEffectToSingleActor(targetActor, effectDoc, effectSource) {
  if (!targetActor || typeof targetActor.createEmbeddedDocuments !== "function") return null;
  const existing = findExistingMatchingEffect(targetActor, effectDoc);
  if (existing) {
    if (typeof existing.update === "function") {
      const previous = {
        start: cloneUndoValue(existing.system?.start),
        context: cloneUndoValue(existing.system?.context),
        duration: cloneUndoValue(existing.system?.duration),
        level: cloneUndoValue(existing.system?.level)
      };
      await existing.update({
        "system.start": effectSource.system.start,
        "system.context": effectSource.system.context,
        "system.duration": effectSource.system?.duration ?? existing.system?.duration,
        ...(effectSource.system?.level ? { "system.level": effectSource.system.level } : {})
      });
      return {
        actorUuid: targetActor.uuid ?? null,
        actorName: targetActor.name ?? "Unknown",
        itemId: existing.id ?? existing._id ?? null,
        action: "updated",
        previous,
        undone: false
      };
    }
    if (typeof existing.delete === "function") {
      await existing.delete();
    } else if (typeof targetActor.deleteEmbeddedDocuments === "function" && existing.id) {
      await targetActor.deleteEmbeddedDocuments("Item", [existing.id]);
    }
  }
  const createdDocs = await targetActor.createEmbeddedDocuments("Item", [effectSource]);
  const createdItem = Array.isArray(createdDocs) ? createdDocs[0] : null;
  return {
    actorUuid: targetActor.uuid ?? null,
    actorName: targetActor.name ?? "Unknown",
    itemId: createdItem?.id ?? createdItem?._id ?? null,
    action: "created",
    undone: false
  };
}

function hasActiveGM() {
  if (globalThis.game?.users?.activeGM) return true;
  const list = globalThis.game?.users?.contents ?? (globalThis.game?.users ? Array.from(globalThis.game.users) : []);
  return list.some(u => u?.isGM && u?.active);
}

/**
 * Applies an effect to one or more recipient actors (owned locally, unowned via active GM socket).
 * @param {object} params
 * @returns {Promise<{ appliedNames: string[], skippedNames: string[] }>}
 */
export async function applySpellEffectToActors({ caster, originItem, spell, effectDoc, castRank, recipients, casterToken = null }) {
  const resolvedOriginItem = originItem ?? spell ?? null;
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
  const appliedEntries = [];
  const skippedNames = [];
  const remoteEntries = [];

  for (const { actor: targetActor, token: targetToken } of uniqueRecipients) {
    const canModify = Boolean(globalThis.game?.user?.isGM || targetActor.isOwner);
    if (canModify) {
      try {
        const source = buildSpellEffectSource({
          caster,
          originItem: resolvedOriginItem,
          effectDoc,
          castRank,
          targetActor,
          casterToken,
          targetToken
        });
        const entryRecord = await applyEffectToSingleActor(targetActor, effectDoc, source);
        if (entryRecord) {
          appliedEntries.push(entryRecord);
          appliedNames.push(targetActor.name);
        }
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
          resolve({ appliedNames: [], appliedEntries: [], failedNames: remoteEntries.map(e => e.targetActor.name) });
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
          originItemUuid: resolvedOriginItem?.uuid ?? null,
          effectUuid: effectDoc.uuid ?? null,
          castRank: castRank ?? null,
          targets: remoteEntries.map(e => ({
            actorUuid: e.targetActor.uuid,
            tokenUuid: e.targetToken?.uuid ?? null
          }))
        });
      });
      appliedNames.push(...(remoteResult?.appliedNames ?? []));
      appliedEntries.push(...(remoteResult?.appliedEntries ?? []));
      skippedNames.push(...(remoteResult?.failedNames ?? []));
    } else {
      skippedNames.push(...remoteEntries.map(e => e.targetActor.name));
    }
  }

  if (appliedEntries.length > 0) {
    await postGmEffectUndoMessage({
      caster,
      originItem: resolvedOriginItem,
      effectName: effectDoc.name,
      effectUuid: effectDoc.uuid ?? null,
      entries: appliedEntries
    });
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
    const appliedEntries = [];
    const failedNames = [];
    try {
      const sender = data.senderId ? globalThis.game?.users?.get?.(data.senderId) : null;
      const caster = data.casterUuid && typeof globalThis.fromUuid === "function" ? await globalThis.fromUuid(data.casterUuid) : null;
      const effectDoc = data.effectUuid && typeof globalThis.fromUuid === "function" ? await globalThis.fromUuid(data.effectUuid) : null;
      const itemUuid = data.originItemUuid ?? data.spellUuid ?? null;
      const originItem = itemUuid && typeof globalThis.fromUuid === "function" ? await globalThis.fromUuid(itemUuid) : null;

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
              originItem,
              effectDoc,
              castRank: data.castRank,
              targetActor,
              targetToken
            });
            const entryRecord = await applyEffectToSingleActor(targetActor, effectDoc, source);
            if (entryRecord) appliedEntries.push(entryRecord);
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
      appliedEntries,
      failedNames
    });
  });
}
