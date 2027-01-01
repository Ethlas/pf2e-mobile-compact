/**
 * Generic Declarative Module Bridge Engine.
 *
 * Orchestrates external Foundry VTT module API calls and macro invocations safely
 * across live-canvas and headless mobile sessions by composing:
 * - Pre-flight targeting (`resolveTargetsForBridge`)
 * - Canvas capability guards (`meetsCanvasRequirement`)
 * - Actor/token execution scoping (`withActorExecutionScope`)
 * - Declarative dialog automation & cancel protection (`withDialogAutoConfigure`)
 * - Physical Dice interception (`PhysicalDiceManager.withPhysicalMode`)
 * - Mobile sheet refresh after execution
 */
import { bridgeRegistry, extractRequestSlugs } from "./bridge-registry.js";
import {
  getCanvasCapabilities,
  meetsCanvasRequirement,
  withActorExecutionScope,
  resolveModuleApi,
  findExternalMacro
} from "./headless-bridge.js";
import { withDialogAutoConfigure } from "./dialog-bridge.js";
import { PhysicalDiceManager } from "../rolls/physical-dice-interceptor.js";
import { setTargetTokens, getTargetableToken } from "../tokens/token-adapter.js";
import {
  resolveTargetForAction,
  formatSpellTargetSummary
} from "../apps/sheet-helpers/sheet-prompts.js";

/**
 * Resolves and synchronizes user target tokens according to a declarative targeting config.
 * Supports `"none"`, `"preserve"`, `"single"`, and `"multi"` modes.
 * @param {object|null|undefined} targetingConfig
 * @param {object} [context={}]
 * @returns {Promise<{ cancelled: boolean, targets: Array<object> }>}
 */
export async function resolveTargetsForBridge(targetingConfig, context = {}) {
  const mode = targetingConfig?.mode ?? "preserve";
  const currentTargets = Array.from(globalThis.game?.user?.targets ?? [])
    .map(t => (t?.id ? (getTargetableToken(t.id) ?? t) : t))
    .filter(Boolean);

  if (mode === "none" || mode === "preserve") {
    return { cancelled: false, targets: currentTargets };
  }

  const minTargets = targetingConfig?.minTargets ?? (mode === "multi" ? 1 : 0);
  const hasFastPath = (mode === "multi" && currentTargets.length >= Math.max(1, minTargets))
    || (mode === "single" && currentTargets.length === 1);

  if (hasFastPath) {
    if (targetingConfig?.syncExisting !== false) {
      const ids = currentTargets.map(t => t.id).filter(Boolean);
      if (ids.length > 0) await setTargetTokens(ids);
    }
    return { cancelled: false, targets: currentTargets };
  }

  const label = targetingConfig?.label
    ?? (context.spell?.name ? `Cast ${context.spell.name}` : "Select Targets");
  const subtitle = targetingConfig?.subtitle
    ?? (context.spell ? formatSpellTargetSummary(context.spell) : "");

  const res = await resolveTargetForAction(context.sheet, label, {
    allowMulti: mode === "multi",
    includeSelf: targetingConfig?.includeSelf ?? true,
    subtitle
  });

  if (res === false) {
    return { cancelled: true, targets: [] };
  }

  const chosenTokens = Array.isArray(res) ? res.filter(Boolean) : (res ? [res] : []);
  if (chosenTokens.length < minTargets) {
    globalThis.ui?.notifications?.warn?.(
      targetingConfig?.minTargetsMessage ?? `At least ${minTargets} target(s) required.`
    );
    return { cancelled: true, targets: [] };
  }

  await setTargetTokens(chosenTokens.map(t => t.id).filter(Boolean));
  return { cancelled: false, targets: chosenTokens };
}

/**
 * Runs an external workflow callback under canvas-capability guards, target resolution,
 * execution scoping, declarative dialog automation, Physical Dice context, and sheet refresh.
 * @param {object} config
 * @param {(ctx: object) => Promise<any>|any} invokeFn
 * @returns {Promise<{ handled: boolean, cancelled?: boolean, result?: any, appliedRules?: Array<object>, reason?: string }>}
 */
export async function runExternalWorkflow(config, invokeFn) {
  const requirement = config?.canvasRequirement ?? "headless-ok";
  const capabilities = getCanvasCapabilities();

  if (!meetsCanvasRequirement(requirement, capabilities)) {
    const policy = config?.onCanvasUnavailable ?? "fallback";
    if (policy === "warn-and-fallback" || policy === "warn") {
      globalThis.ui?.notifications?.info?.(
        config?.canvasUnavailableMessage
        ?? "This integration requires an active canvas — falling back to standard mobile handling."
      );
      return { handled: false, reason: "canvas-unavailable" };
    }
    if (policy === "block") {
      globalThis.ui?.notifications?.warn?.(
        config?.canvasUnavailableMessage
        ?? "This integration requires an active canvas."
      );
      return { handled: true, cancelled: true, reason: "canvas-unavailable" };
    }
    return { handled: false, reason: "canvas-unavailable" };
  }

  const baseContext = config?.context ?? config ?? {};
  const targetRes = await resolveTargetsForBridge(config?.targeting, baseContext);
  if (targetRes.cancelled) {
    return { handled: true, cancelled: true, reason: "target-cancelled" };
  }

  const scopeOverride = typeof config?.prepareScope === "function"
    ? await config.prepareScope({ ...baseContext, targets: targetRes.targets })
    : null;

  try {
    return await withActorExecutionScope(
      scopeOverride?.actor ?? config?.actor ?? null,
      async (execCtx) => {
        const fullCtx = {
          ...baseContext,
          ...execCtx,
          targets: targetRes.targets.length > 0 ? targetRes.targets : execCtx.targets
        };
        const dialogRules = typeof config?.dialogRules === "function"
          ? config.dialogRules(fullCtx)
          : config?.dialogRules;

        const runWithDialogs = () => withDialogAutoConfigure(
          dialogRules,
          () => invokeFn(fullCtx),
          fullCtx
        );

        let outcome;
        if (config?.physicalDice !== false) {
          const isPhysical = config?.isPhysical
            ?? (config?.rollMode === "physical" || config?.sheet?.rollMode === "physical");
          const physCtx = {
            ...(config?.physicalContext ?? {}),
            actor: config?.physicalContext?.actor ?? config?.actor ?? null,
            target: config?.physicalContext?.target ?? fullCtx.targets?.[0] ?? null
          };
          outcome = await PhysicalDiceManager.withPhysicalMode(physCtx, runWithDialogs, isPhysical);
          if (outcome === null) {
            outcome = { cancelled: true, result: null, appliedRules: [] };
          }
        } else {
          outcome = await runWithDialogs();
        }

        if (!outcome.cancelled && typeof config?.afterExecute === "function") {
          await config.afterExecute(fullCtx, outcome.result);
        }

        if (
          config?.refreshSheet !== false
          && config?.sheet?.render
          && (!outcome.cancelled || config?.refreshOnCancel === true)
        ) {
          config.sheet.render({ parts: config.refreshParts ?? ["header", "sheet"] });
        }

        return {
          handled: true,
          cancelled: Boolean(outcome.cancelled),
          result: outcome.result,
          appliedRules: outcome.appliedRules
        };
      },
      {
        token: scopeOverride?.token ?? config?.token ?? null,
        controlToken: config?.controlToken !== false
      }
    );
  } finally {
    if (typeof scopeOverride?.cleanup === "function") {
      await scopeOverride.cleanup();
    }
  }
}

/**
 * Resolves and invokes a callable method exposed by an active Foundry module (or global `game.*` path)
 * through `runExternalWorkflow()`.
 * @param {object} config
 * @returns {Promise<{ handled: boolean, cancelled?: boolean, result?: any, appliedRules?: Array<object>, reason?: string }>}
 */
export async function invokeModuleApi(config) {
  const resolved = resolveModuleApi(config?.moduleId, config?.path);
  if (!resolved) {
    return { handled: false, reason: "api-not-found" };
  }

  return runExternalWorkflow(config, async (ctx) => {
    const args = typeof config?.args === "function"
      ? config.args(ctx)
      : (Array.isArray(config?.args) ? config.args : []);
    return await resolved.fn.apply(resolved.thisArg, args);
  });
}

/**
 * Locates and executes a world or compendium macro through `runExternalWorkflow()`.
 * @param {object} config
 * @returns {Promise<{ handled: boolean, cancelled?: boolean, result?: any, appliedRules?: Array<object>, reason?: string }>}
 */
export async function invokeMacro(config) {
  const macro = await findExternalMacro({
    moduleId: config?.moduleId ?? null,
    macroName: config?.macroName,
    compendiumPacks: config?.compendiumPacks ?? [],
    worldFirst: config?.worldFirst !== false
  });
  if (!macro) {
    if (config?.warnIfMissing) {
      globalThis.ui?.notifications?.warn?.(
        config?.missingMessage ?? `Macro "${config?.macroName}" could not be found.`
      );
    }
    return { handled: false, reason: "macro-not-found" };
  }

  return runExternalWorkflow(config, async (ctx) => {
    const extraScope = typeof config?.macroScope === "function"
      ? config.macroScope(ctx)
      : (config?.macroScope ?? {});
    return await macro.execute({
      actor: ctx.actor,
      token: ctx.token,
      ...extraScope
    });
  });
}

/**
 * Executes a single declarative bridge recipe against a normalized request payload.
 * @param {object} recipe
 * @param {object} request
 * @returns {Promise<{ handled: boolean, cancelled?: boolean, result?: any, appliedRules?: Array<object>, reason?: string }>}
 */
export async function runBridgeRecipe(recipe, request) {
  const req = { ...request, ...extractRequestSlugs(request) };
  const invokeCfg = recipe?.invoke;
  if (!invokeCfg || typeof invokeCfg !== "object") {
    return { handled: false, reason: "invalid-invoke" };
  }

  const workflowConfig = {
    context: req,
    actor: req.actor ?? null,
    sheet: req.sheet ?? null,
    rollMode: req.rollMode ?? req.sheet?.rollMode,
    canvasRequirement: recipe.canvasRequirement ?? "headless-ok",
    onCanvasUnavailable: recipe.onCanvasUnavailable ?? "fallback",
    canvasUnavailableMessage: recipe.canvasUnavailableMessage,
    targeting: recipe.targeting,
    physicalDice: recipe.physicalDice ?? true,
    physicalContext: recipe.physicalContext ?? {
      title: req.spell?.name ? `Cast ${req.spell.name}` : recipe.id,
      actor: req.actor ?? null
    },
    prepareScope: recipe.prepareScope,
    dialogRules: recipe.dialogRules,
    afterExecute: recipe.afterExecute,
    refreshSheet: recipe.refreshSheet,
    refreshParts: recipe.refreshParts,
    refreshOnCancel: recipe.refreshOnCancel,
    controlToken: recipe.controlToken
  };

  if (invokeCfg.type === "module-api") {
    return invokeModuleApi({
      ...workflowConfig,
      moduleId: invokeCfg.moduleId ?? recipe.moduleId,
      path: invokeCfg.path,
      args: invokeCfg.args
    });
  }

  if (invokeCfg.type === "macro") {
    return invokeMacro({
      ...workflowConfig,
      moduleId: invokeCfg.moduleId ?? recipe.moduleId,
      macroName: invokeCfg.macroName,
      compendiumPacks: invokeCfg.compendiumPacks,
      worldFirst: invokeCfg.worldFirst,
      macroScope: invokeCfg.macroScope,
      warnIfMissing: invokeCfg.warnIfMissing,
      missingMessage: invokeCfg.missingMessage
    });
  }

  if (invokeCfg.type === "custom" && typeof invokeCfg.fn === "function") {
    return runExternalWorkflow(workflowConfig, (ctx) => invokeCfg.fn(req, ctx));
  }

  return { handled: false, reason: "invalid-invoke" };
}

/**
 * Dispatches a sheet action request (e.g., `"spell"`, `"item"`, `"action"`) across all
 * matching enabled recipes in descending priority order. Stops at the first recipe that
 * returns `{ handled: true }`.
 * @param {string} domain
 * @param {object} request
 * @returns {Promise<{ handled: boolean, recipeId?: string, cancelled?: boolean, result?: any, appliedRules?: Array<object>, reason?: string }>}
 */
export async function dispatchBridge(domain, request) {
  const candidates = bridgeRegistry.findMatching(domain, request);
  let lastReason = undefined;
  for (const recipe of candidates) {
    const res = await runBridgeRecipe(recipe, request);
    if (res?.handled) {
      return { ...res, recipeId: recipe.id };
    }
    if (res?.reason) lastReason = res.reason;
  }
  return lastReason ? { handled: false, reason: lastReason } : { handled: false };
}
