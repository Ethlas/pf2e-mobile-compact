/**
 * Headless Environment, Canvas Capability, Module API, and Macro Bridge Helpers.
 *
 * Provides generic runtime primitives for invoking external Foundry VTT modules
 * and macros safely from PF2e Mobile Compact on both live-canvas sessions and
 * headless / disabled-canvas mobile sessions (such as iPhone Battery Saver).
 *
 * Used by:
 * - Section 2: Declarative Dialog Rule Engine (`dialog-bridge.js`)
 * - Section 3: Generic Module Bridge Engine (`module-bridge-engine.js`)
 * - Section 4: Issue #82 Force Barrage recipe (`recipes/force-barrage.js`)
 * - Future: Issue #83 PF2e Bard Helper recipe and third-party bridges
 */
import {
  syncSceneTokenPositions,
  getOriginToken,
  getTargetableToken,
  ensureTokenControlled
} from "../tokens/token-adapter.js";
import { ensureSafeCanvasTokens } from "../utils/sheet-utils.js";

/**
 * Resolves the active Foundry Scene document for headless or live canvas operations.
 * @param {Scene|null} [sceneOverride=null]
 * @returns {Scene|null}
 */
export function getActiveScene(sceneOverride = null) {
  const canvasObj = typeof canvas !== "undefined" ? canvas : null;
  return sceneOverride
    ?? canvasObj?.scene
    ?? globalThis.game?.scenes?.current
    ?? globalThis.game?.scenes?.viewed
    ?? globalThis.game?.scenes?.active
    ?? null;
}

/**
 * Reports the current client's canvas capabilities so external module bridges
 * can decide whether to run headlessly, bind token adapters, or gracefully fall back.
 * @returns {{
 *   hasLiveCanvas: boolean,
 *   hasPolygonBackends: boolean
 * }}
 */
export function getCanvasCapabilities() {
  const canvasObj = typeof canvas !== "undefined" ? canvas : null;
  const hasLiveCanvas = Boolean(
    canvasObj?.ready
    && canvasObj?.tokens
    && !canvasObj.tokens._isSafeTokensShim
    && Array.isArray(canvasObj.tokens.placeables)
  );
  const hasPolygonBackends = Boolean(
    hasLiveCanvas
    && globalThis.CONFIG?.Canvas?.polygonBackends?.sight
    && globalThis.CONFIG?.Canvas?.polygonBackends?.sound
  );

  return {
    hasLiveCanvas,
    hasPolygonBackends
  };
}

/**
 * Evaluates whether the current environment satisfies a declarative canvas requirement.
 * Supported requirements:
 * - `"none"` / `"headless-ok"`: always satisfied.
 * - `"live-canvas"`: requires a ready live canvas and non-shim `TokenLayer`.
 * - `"live-polygons"`: additionally requires `CONFIG.Canvas.polygonBackends.sight` and `.sound`.
 * Unknown requirement strings return `false`.
 * @param {string|null|undefined} [requirement="none"]
 * @param {ReturnType<typeof getCanvasCapabilities>} [capabilities]
 * @returns {boolean}
 */
export function meetsCanvasRequirement(requirement = "none", capabilities = getCanvasCapabilities()) {
  if (!requirement || requirement === "none" || requirement === "headless-ok") {
    return true;
  }
  if (requirement === "live-canvas") {
    return Boolean(capabilities?.hasLiveCanvas);
  }
  if (requirement === "live-polygons") {
    return Boolean(
      capabilities?.hasLiveCanvas
      && capabilities?.hasPolygonBackends
    );
  }
  return false;
}

/**
 * Collects targetable token placeables or headless adapters for every token on the scene.
 * @param {Scene|null} [sceneOverride=null]
 * @returns {Array<object>}
 */
export function collectSceneTokenAdapters(sceneOverride = null) {
  const scene = getActiveScene(sceneOverride);
  const rawTokens = scene?.tokens?.contents
    ?? (scene?.tokens ? Array.from(scene.tokens) : []);

  const adapters = [];
  for (const tokenDoc of rawTokens) {
    const tokenId = tokenDoc?.id ?? tokenDoc?._id;
    if (!tokenId) continue;
    const adapter = getTargetableToken(tokenId);
    if (adapter) adapters.push(adapter);
  }
  return adapters;
}

/**
 * Executes an async callback with the actor's token synchronized, resolved, and
 * visible to external code via `canvas.tokens.controlled` and `canvas.tokens.placeables`.
 *
 * - On live-canvas sessions: syncs `_source` positions and controls the actor's real token
 *   (unless `options.controlToken === false`).
 * - On headless / disabled-canvas sessions: temporarily binds scene token adapters onto
 *   the safe tokens shim (never mutating a real Foundry `TokenLayer`), and always restores
 *   previous shim state in `finally` even if `fn` throws.
 *
 * @template T
 * @param {Actor|null} actor
 * @param {(ctx: { actor: Actor|null, token: object|null, targets: Array<object>, capabilities: ReturnType<typeof getCanvasCapabilities>, scene: Scene|null }) => Promise<T>|T} fn
 * @param {object} [options={}]
 * @param {Scene|null} [options.scene=null]
 * @param {object|null} [options.token=null] Optional explicit token or scoped proxy override.
 * @param {boolean} [options.controlToken=true] Whether to call `ensureTokenControlled` on live canvas.
 * @returns {Promise<T>}
 */
export async function withActorExecutionScope(actor, fn, options = {}) {
  const scene = getActiveScene(options.scene ?? null);
  syncSceneTokenPositions(scene);

  const originToken = options.token ?? getOriginToken(actor, scene);
  const rawTargets = Array.from(globalThis.game?.user?.targets ?? []);
  const targets = rawTargets
    .map(t => (t?.id ? (getTargetableToken(t.id) ?? t) : t))
    .filter(Boolean);

  const capabilities = getCanvasCapabilities();
  const ctx = { actor, token: originToken, targets, capabilities, scene };

  if (capabilities.hasLiveCanvas) {
    if (options.controlToken !== false && actor) {
      ensureTokenControlled(actor);
    }
    return await fn(ctx);
  }

  // Headless / disabled canvas path: bind adapters strictly on the safe shim
  ensureSafeCanvasTokens();
  const canvasObj = typeof canvas !== "undefined" ? canvas : null;
  const tokensLayer = canvasObj?.tokens ?? globalThis.game?.canvas?.tokens ?? null;

  if (tokensLayer && (tokensLayer._isSafeTokensShim || !Array.isArray(tokensLayer.placeables))) {
    const prevControlled = tokensLayer.controlled;
    const prevPlaceables = tokensLayer.placeables;
    const prevGet = tokensLayer.get;

    const adapters = collectSceneTokenAdapters(scene);
    if (originToken) {
      const originId = originToken.id ?? originToken.document?.id ?? null;
      const existingIdx = originId ? adapters.findIndex(t => t.id === originId) : -1;
      if (existingIdx !== -1) {
        adapters[existingIdx] = originToken;
      } else {
        adapters.unshift(originToken);
      }
    }

    try {
      tokensLayer.controlled = originToken ? [originToken] : [];
      tokensLayer.placeables = adapters;
      tokensLayer.get = (id) => adapters.find(t => t.id === id) ?? null;
    } catch {}

    try {
      return await fn(ctx);
    } finally {
      try { tokensLayer.controlled = prevControlled; } catch {}
      try { tokensLayer.placeables = prevPlaceables; } catch {}
      try { tokensLayer.get = prevGet; } catch {}
    }
  }

  return await fn(ctx);
}

/**
 * Resolves a callable function from an active Foundry module or global `game.*` path
 * using a safe dotted-property walk (no `eval` or `new Function`).
 *
 * - If `apiPath` starts with `"game."` (or `moduleId` is empty), traversal starts at `globalThis.game`.
 *   When `moduleId` is also supplied, the module must still be active.
 * - Otherwise, traversal starts at `game.modules.get(moduleId)` (which must be active).
 *
 * @param {string|null|undefined} moduleId
 * @param {string|null|undefined} apiPath Dotted path such as `"api.entrypoint"` or `"game.dailies.api.openDailiesInterface"`.
 * @returns {{ fn: Function, thisArg: object|null, module: object|null } | null}
 */
export function resolveModuleApi(moduleId, apiPath) {
  if (!apiPath || typeof apiPath !== "string") return null;
  const trimmedPath = apiPath.trim();
  if (!trimmedPath) return null;

  const gameObj = globalThis.game ?? null;
  if (!gameObj) return null;

  let mod = null;
  if (moduleId) {
    mod = gameObj.modules?.get?.(moduleId) ?? null;
    if (!mod?.active) return null;
  }

  const isGamePath = trimmedPath.startsWith("game.") || !moduleId;
  const rawSegments = trimmedPath.startsWith("game.")
    ? trimmedPath.slice(5).split(".")
    : trimmedPath.split(".");
  const segments = rawSegments.map(s => s.trim()).filter(Boolean);
  if (segments.length === 0) return null;

  let current = isGamePath ? gameObj : mod;
  let parent = null;
  for (const segment of segments) {
    if (current === null || current === undefined) return null;
    parent = current;
    current = current[segment];
  }

  if (typeof current !== "function") return null;
  return {
    fn: current,
    thisArg: parent ?? null,
    module: mod
  };
}

/**
 * Matches a macro document or compendium index entry by exact name first, then
 * case-insensitive trimmed name.
 * @param {Array<object>} entries
 * @param {string} exactName
 * @param {string} lowerName
 * @returns {object|null}
 */
function findMatchingMacroEntry(entries, exactName, lowerName) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const exact = entries.find(m => m?.name === exactName);
  if (exact) return exact;
  return entries.find(m => String(m?.name ?? "").trim().toLowerCase() === lowerName) ?? null;
}

/**
 * Locates an external Foundry Macro by name across world macros and/or compendium packs.
 * Returns `null` immediately if `moduleId` is specified and that module is inactive.
 *
 * @param {object} [options={}]
 * @param {string|null} [options.moduleId=null] Optional required active module ID.
 * @param {string} options.macroName Macro display name to locate.
 * @param {Array<string>} [options.compendiumPacks=[]] Ordered list of compendium pack IDs.
 * @param {boolean} [options.worldFirst=true] Search world macros before compendium packs when true.
 * @returns {Promise<Macro|null>}
 */
export async function findExternalMacro({
  moduleId = null,
  macroName,
  compendiumPacks = [],
  worldFirst = true
} = {}) {
  if (!macroName || typeof macroName !== "string") return null;
  const exactName = macroName.trim();
  if (!exactName) return null;
  const lowerName = exactName.toLowerCase();

  const gameObj = globalThis.game ?? null;
  if (!gameObj) return null;

  if (moduleId) {
    const mod = gameObj.modules?.get?.(moduleId);
    if (!mod?.active) return null;
  }

  const findInWorld = async () => {
    const macros = gameObj.macros;
    if (!macros) return null;
    const list = Array.isArray(macros.contents)
      ? macros.contents
      : (typeof macros[Symbol.iterator] === "function" ? Array.from(macros) : []);
    if (list.length > 0) {
      return findMatchingMacroEntry(list, exactName, lowerName);
    }
    if (typeof macros.find === "function") {
      return macros.find(m => m?.name === exactName)
        ?? macros.find(m => String(m?.name ?? "").trim().toLowerCase() === lowerName)
        ?? null;
    }
    return null;
  };

  const findInPacks = async () => {
    if (!Array.isArray(compendiumPacks) || compendiumPacks.length === 0 || !gameObj.packs) {
      return null;
    }
    for (const packId of compendiumPacks) {
      const pack = gameObj.packs.get?.(packId);
      if (!pack) continue;

      let indexEntries = [];
      if (pack.index?.size > 0) {
        indexEntries = Array.from(pack.index.values ? pack.index.values() : pack.index);
      } else if (Array.isArray(pack.index) && pack.index.length > 0) {
        indexEntries = pack.index;
      } else if (typeof pack.getIndex === "function") {
        const loadedIndex = await pack.getIndex();
        if (loadedIndex?.values) {
          indexEntries = Array.from(loadedIndex.values());
        } else if (Array.isArray(loadedIndex)) {
          indexEntries = loadedIndex;
        }
      }

      const match = findMatchingMacroEntry(indexEntries, exactName, lowerName);
      if (!match) continue;

      const docId = match._id ?? match.id;
      if (docId && typeof pack.getDocument === "function") {
        const doc = await pack.getDocument(docId);
        if (doc) return doc;
      }
      return match;
    }
    return null;
  };

  const searchOrder = worldFirst ? [findInWorld, findInPacks] : [findInPacks, findInWorld];
  for (const searchFn of searchOrder) {
    const found = await searchFn();
    if (found) return found;
  }
  return null;
}
