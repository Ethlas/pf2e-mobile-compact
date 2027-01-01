/**
 * Pure Declarative Bridge Registry & Client Settings Guard.
 *
 * Kept free of imports from `sheet-helpers/` so modules like `sheet-prompts.js`
 * can query bridge metadata (e.g., `allowMulti` targeting) without circular imports.
 */

/** @type {string} */
export const MODULE_ID = "pf2e-mobile-compact";

/** @type {string} */
export const MASTER_BRIDGE_SETTING = "enableExternalSpellBridges";

/**
 * Checks whether a namespaced setting has already been registered on Foundry's `game.settings`.
 * @param {string} key
 * @returns {boolean}
 */
function hasRegisteredSetting(key) {
  return Boolean(globalThis.game?.settings?.settings?.has?.(`${MODULE_ID}.${key}`));
}

/**
 * Idempotently registers the master client toggle enabling or disabling external module bridges.
 */
export function registerMasterBridgeSetting() {
  const settings = globalThis.game?.settings;
  if (!settings || typeof settings.register !== "function") return;
  if (hasRegisteredSetting(MASTER_BRIDGE_SETTING)) return;

  settings.register(MODULE_ID, MASTER_BRIDGE_SETTING, {
    name: "Enable External Module Bridges",
    hint: "When enabled, supported spells and activations automatically delegate to active companion modules (such as PF2e Workbench or PF2e Bard Helper).",
    scope: "client",
    config: true,
    type: Boolean,
    default: true
  });
}

/**
 * Idempotently registers a per-recipe client Boolean setting when supplied in `recipe.setting`.
 * @param {{ key?: string, name?: string, hint?: string, default?: boolean }|null|undefined} settingDef
 */
export function registerBridgeSetting(settingDef) {
  if (!settingDef?.key) return;
  const settings = globalThis.game?.settings;
  if (!settings || typeof settings.register !== "function") return;
  if (hasRegisteredSetting(settingDef.key)) return;

  settings.register(MODULE_ID, settingDef.key, {
    name: settingDef.name ?? settingDef.key,
    hint: settingDef.hint ?? "",
    scope: "client",
    config: true,
    type: Boolean,
    default: settingDef.default ?? true
  });
}

/**
 * Reads the master client toggle (`enableExternalSpellBridges`).
 * Returns `true` when the setting is not yet registered (e.g., unit tests or pre-init).
 * @returns {boolean}
 */
export function isMasterBridgeEnabled() {
  const settings = globalThis.game?.settings;
  if (!settings || typeof settings.get !== "function") return true;
  if (settings.settings?.has && !settings.settings.has(`${MODULE_ID}.${MASTER_BRIDGE_SETTING}`)) {
    return true;
  }
  try {
    return Boolean(settings.get(MODULE_ID, MASTER_BRIDGE_SETTING));
  } catch {
    return true;
  }
}

/**
 * Evaluates whether a bridge recipe is currently enabled (master setting,
 * required module active, and optional per-recipe client toggle).
 * @param {object} recipe
 * @returns {boolean}
 */
export function isBridgeRecipeEnabled(recipe) {
  if (!recipe || !isMasterBridgeEnabled()) return false;

  if (recipe.moduleId) {
    const mod = globalThis.game?.modules?.get?.(recipe.moduleId);
    if (!mod?.active) return false;
  }

  const settingKey = recipe.setting?.key;
  if (settingKey) {
    const settings = globalThis.game?.settings;
    const defaultVal = recipe.setting.default ?? true;
    if (settings && typeof settings.get === "function") {
      if (!settings.settings?.has || settings.settings.has(`${MODULE_ID}.${settingKey}`)) {
        try {
          if (!settings.get(MODULE_ID, settingKey)) return false;
        } catch {
          if (!defaultVal) return false;
        }
      } else if (!defaultVal) {
        return false;
      }
    } else if (!defaultVal) {
      return false;
    }
  }

  return true;
}

/**
 * Extracts normalized lowercase `spellSlug` and `itemSlug` strings from a bridge request.
 * @param {object|null|undefined} request
 * @returns {{ spellSlug: string, itemSlug: string }}
 */
export function extractRequestSlugs(request) {
  const rawSpellSlug = request?.spellSlug
    ?? request?.spell?.slug
    ?? request?.spell?.system?.slug
    ?? request?.sourceItem?.system?.spell?.system?.slug
    ?? "";
  const rawItemSlug = request?.itemSlug
    ?? request?.sourceItem?.slug
    ?? request?.sourceItem?.system?.slug
    ?? "";

  return {
    spellSlug: String(rawSpellSlug).trim().toLowerCase(),
    itemSlug: String(rawItemSlug).trim().toLowerCase()
  };
}

/**
 * Tests whether a registered recipe matches a given domain and request payload.
 * @param {object} recipe
 * @param {string} domain
 * @param {object} request
 * @returns {boolean}
 */
export function matchesBridgeRecipe(recipe, domain, request) {
  if (!recipe || !domain) return false;

  const domainMatches = Array.isArray(recipe.domain)
    ? recipe.domain.includes(domain)
    : recipe.domain === domain;
  if (!domainMatches) return false;

  if (!isBridgeRecipeEnabled(recipe)) return false;

  const { spellSlug, itemSlug } = extractRequestSlugs(request);
  const enrichedRequest = { ...request, spellSlug, itemSlug };

  const matchCfg = recipe.match;
  if (matchCfg && typeof matchCfg === "object") {
    const spellSlugs = Array.isArray(matchCfg.spellSlugs)
      ? matchCfg.spellSlugs.map(s => String(s).trim().toLowerCase()).filter(Boolean)
      : [];
    const itemSlugs = Array.isArray(matchCfg.itemSlugs)
      ? matchCfg.itemSlugs.map(s => String(s).trim().toLowerCase()).filter(Boolean)
      : [];

    if (spellSlugs.length > 0 || itemSlugs.length > 0) {
      const matchedSpell = spellSlug && spellSlugs.includes(spellSlug);
      const matchedItem = itemSlug && itemSlugs.includes(itemSlug);
      if (!matchedSpell && !matchedItem) return false;
    }

    if (Array.isArray(matchCfg.sourceTypes) && matchCfg.sourceTypes.length > 0) {
      if (!matchCfg.sourceTypes.includes(enrichedRequest.sourceType)) return false;
    }

    if (typeof matchCfg.predicate === "function" && !matchCfg.predicate(enrichedRequest)) {
      return false;
    }
  }

  if (typeof recipe.matches === "function" && !recipe.matches(enrichedRequest)) {
    return false;
  }

  return true;
}

/**
 * Registry storing declarative bridge recipes sorted by descending priority.
 */
export class BridgeRegistry {
  constructor() {
    /** @type {Map<string, object>} */
    this._recipes = new Map();
  }

  /**
   * Registers or replaces a declarative bridge recipe.
   * @param {object} recipe
   * @returns {object}
   */
  register(recipe) {
    if (!recipe || typeof recipe !== "object" || !recipe.id || !recipe.domain) {
      throw new Error("Bridge recipe must specify non-empty 'id' and 'domain' properties.");
    }
    this._recipes.set(recipe.id, recipe);
    if (recipe.setting) {
      registerBridgeSetting(recipe.setting);
    }
    return recipe;
  }

  /**
   * Removes a registered recipe by ID.
   * @param {string} id
   * @returns {boolean}
   */
  unregister(id) {
    return this._recipes.delete(id);
  }

  /**
   * Retrieves a registered recipe by ID.
   * @param {string} id
   * @returns {object|null}
   */
  get(id) {
    return this._recipes.get(id) ?? null;
  }

  /**
   * Lists registered recipes (optionally filtered by domain), sorted by descending priority.
   * @param {string|null} [domain=null]
   * @returns {Array<object>}
   */
  list(domain = null) {
    const entries = Array.from(this._recipes.values()).filter(r => {
      if (!domain) return true;
      return Array.isArray(r.domain) ? r.domain.includes(domain) : r.domain === domain;
    });
    return entries.sort((a, b) => (Number(b.priority ?? 0) - Number(a.priority ?? 0)));
  }

  /**
   * Registers the master bridge setting and per-recipe settings for all currently registered recipes.
   */
  registerAllSettings() {
    registerMasterBridgeSetting();
    for (const recipe of this._recipes.values()) {
      if (recipe.setting) {
        registerBridgeSetting(recipe.setting);
      }
    }
  }

  /**
   * Returns all enabled recipes matching the given domain and request, highest priority first.
   * @param {string} domain
   * @param {object} request
   * @returns {Array<object>}
   */
  findMatching(domain, request) {
    return this.list(domain).filter(recipe => matchesBridgeRecipe(recipe, domain, request));
  }

  /**
   * Aggregates targeting and effect-handling metadata from all matching recipes.
   * @param {string} domain
   * @param {object} request
   * @returns {{ allowMulti: boolean, skipDefaultTargeting: boolean, skipBuiltInEffects: boolean }}
   */
  getDomainMetadata(domain, request) {
    const matched = this.findMatching(domain, request);
    let allowMulti = false;
    let skipDefaultTargeting = false;
    let skipBuiltInEffects = false;

    for (const recipe of matched) {
      const meta = typeof recipe.getMetadata === "function" ? recipe.getMetadata(request) : null;
      if (recipe.targeting?.mode === "multi" || meta?.allowMulti) {
        allowMulti = true;
      }
      if (recipe.skipDefaultTargeting || meta?.skipDefaultTargeting) {
        skipDefaultTargeting = true;
      }
      if (recipe.skipBuiltInEffects || meta?.skipBuiltInEffects) {
        skipBuiltInEffects = true;
      }
    }

    return {
      allowMulti,
      skipDefaultTargeting,
      skipBuiltInEffects
    };
  }
}

/** Shared singleton registry instance used by sheet handlers and external modules. */
export const bridgeRegistry = new BridgeRegistry();
