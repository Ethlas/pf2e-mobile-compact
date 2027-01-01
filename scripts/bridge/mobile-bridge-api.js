/**
 * Public Module Bridge API Facade for `pf2e-mobile-compact`.
 *
 * Exposes `game.modules.get("pf2e-mobile-compact").api` so both built-in recipes
 * (Issue #82 Force Barrage, future Issue #83 Bard Helper) and external Foundry modules
 * can run APIs/macros safely across live-canvas and headless mobile environments.
 */
import {
  MODULE_ID,
  MASTER_BRIDGE_SETTING,
  bridgeRegistry
} from "./bridge-registry.js";
import {
  getActiveScene,
  getCanvasCapabilities,
  meetsCanvasRequirement,
  collectSceneTokenAdapters,
  withActorExecutionScope,
  resolveModuleApi,
  findExternalMacro
} from "./headless-bridge.js";
import {
  extractDialogRoot,
  getDialogTitle,
  matchesDialogRule,
  applyDialogFieldRule,
  applyMobileDialogStyling,
  withDialogAutoConfigure
} from "./dialog-bridge.js";
import {
  resolveTargetsForBridge,
  runExternalWorkflow,
  invokeModuleApi,
  invokeMacro,
  runBridgeRecipe,
  dispatchBridge
} from "./module-bridge-engine.js";
import {
  syncSceneTokenPositions,
  getOriginToken,
  getTargetableToken,
  ensureTokenControlled,
  setTargetTokens
} from "../tokens/token-adapter.js";
import { shouldActivateMobile, isMobileCanvasDisabled } from "../utils/sheet-utils.js";

let cachedApi = null;

/**
 * Finds the currently rendered `PF2eMobileSheet` instance (optionally matching an actor ID).
 * @param {Actor|null} [actor=null]
 * @returns {object|null}
 */
export function getActiveMobileSheet(actor = null) {
  const instances = globalThis.foundry?.applications?.instances?.values?.();
  if (!instances) return null;

  for (const app of instances) {
    if (!app?.rendered) continue;
    const isMobileSheet = app.constructor?.name === "PF2eMobileSheet"
      || Boolean(app.element?.classList?.contains?.("pf2e-mobile-sheet"));
    if (!isMobileSheet) continue;
    if (!actor || app.actor?.id === actor.id) {
      return app;
    }
  }
  return null;
}

/**
 * Triggers a partial re-render on the active mobile sheet matching `actor` (if open).
 * @param {Actor|null} [actor=null]
 * @param {Array<string>} [parts=["header", "sheet"]]
 */
export function refreshMobileSheet(actor = null, parts = ["header", "sheet"]) {
  const sheet = getActiveMobileSheet(actor);
  if (sheet && typeof sheet.render === "function") {
    sheet.render({ parts });
  }
}

/**
 * Builds the public versioned bridge API object exposed on `game.modules.get("pf2e-mobile-compact").api`.
 * @returns {object}
 */
export function createMobileBridgeApi() {
  return {
    version: "1.0.0",
    moduleId: MODULE_ID,
    masterSetting: MASTER_BRIDGE_SETTING,
    env: {
      isMobileActive: shouldActivateMobile,
      isCanvasDisabled: isMobileCanvasDisabled,
      getActiveScene,
      getCanvasCapabilities,
      meetsCanvasRequirement,
      getActiveSheet: getActiveMobileSheet,
      refreshSheet: refreshMobileSheet
    },
    tokens: {
      syncScenePositions: syncSceneTokenPositions,
      collectSceneAdapters: collectSceneTokenAdapters,
      getOriginToken,
      getTargetableToken,
      ensureTokenControlled,
      getTargets: () => Array.from(globalThis.game?.user?.targets ?? []),
      setTargets: setTargetTokens,
      resolveTargets: resolveTargetsForBridge,
      withActorExecutionScope
    },
    dialogs: {
      extractDialogRoot,
      getDialogTitle,
      matchesDialogRule,
      applyDialogFieldRule,
      applyMobileDialogStyling,
      withDialogAutoConfigure
    },
    bridge: {
      registry: bridgeRegistry,
      resolveModuleApi,
      findExternalMacro,
      runExternalWorkflow,
      invokeModuleApi,
      invokeMacro,
      runBridgeRecipe,
      dispatch: dispatchBridge
    },
    registerBridge: (recipe) => bridgeRegistry.register(recipe),
    unregisterBridge: (id) => bridgeRegistry.unregister(id),
    getBridges: (domain = null) => bridgeRegistry.list(domain),
    getBridgeMetadata: (domain, request) => bridgeRegistry.getDomainMetadata(domain, request),
    dispatch: dispatchBridge,
    invokeModuleApi,
    invokeMacro
  };
}

/**
 * Registers bridge settings, creates the singleton API facade, and attaches it to
 * `game.modules.get("pf2e-mobile-compact").api`.
 * @returns {object}
 */
export function initializeMobileBridgeApi() {
  bridgeRegistry.registerAllSettings();
  if (!cachedApi) {
    cachedApi = createMobileBridgeApi();
  }
  const mod = globalThis.game?.modules?.get?.(MODULE_ID);
  if (mod) {
    mod.api = cachedApi;
  }
  return cachedApi;
}

/**
 * Fires the `pf2eMobileCompact.registerBridges` hook so external modules can register
 * declarative bridge recipes, then registers settings for any newly added recipes.
 * @param {object|null} [api=null]
 * @returns {object}
 */
export function notifyBridgeHook(api = null) {
  const resolvedApi = api ?? cachedApi ?? initializeMobileBridgeApi();
  const mod = globalThis.game?.modules?.get?.(MODULE_ID);
  if (mod && !mod.api) {
    mod.api = resolvedApi;
  }
  if (typeof globalThis.Hooks?.callAll === "function") {
    globalThis.Hooks.callAll("pf2eMobileCompact.registerBridges", resolvedApi);
  }
  bridgeRegistry.registerAllSettings();
  return resolvedApi;
}
