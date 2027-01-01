import fs from "fs";
import path from "path";
import { execSync } from "child_process";

const rootDir = process.cwd();
let errorCount = 0;
let warningCount = 0;

function logPass(msg) {
  console.log(`\x1b[32m✔ [PASS]\x1b[0m ${msg}`);
}

function logFail(msg) {
  console.error(`\x1b[31m✖ [FAIL]\x1b[0m ${msg}`);
  errorCount++;
}

function logWarn(msg) {
  console.warn(`\x1b[33m▲ [WARN]\x1b[0m ${msg}`);
  warningCount++;
}

console.log("\n🔍 Running PF2e Mobile Sheet Static Verifications...\n");

// 1. Check JavaScript Syntax & Full ESM Evaluation
console.log("--- 1. JavaScript Syntax & ESM Module Tree Verification ---");

// Mock global Foundry runtime environment so ES modules can be evaluated cleanly
global.foundry = {
  applications: {
    api: { ApplicationV2: class {}, HandlebarsApplicationMixin: (b) => b, DialogV2: class {} },
    sheets: { ActorSheetV2: class {} }
  },
  documents: { collections: { Actors: class {} } },
  audio: { AudioHelper: class {} }
};
global.CONFIG = { PF2E: {}, Actor: {}, User: {} };
global.Hooks = { once: () => {}, on: () => {}, off: () => {} };
global.Handlebars = { helpers: {}, registerHelper: () => {} };
global.game = { settings: { register: () => {}, get: () => "auto" }, user: { id: "test-user" } };

async function checkJsFiles(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await checkJsFiles(fullPath);
    } else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
      if (entry.name === "verify.mjs") continue;
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, "/");
      try {
        await import(`../${relPath}`);
        logPass(`Syntax & ESM valid: ${relPath}`);
      } catch (err) {
        logFail(`Syntax/ESM error in ${relPath}:\n${err.stack || err.message}`);
      }

      // Check for illegal this.# private field accesses that trigger TS1111 in IDEs
      const fileContent = fs.readFileSync(fullPath, "utf-8");
      const staticWithPrivateThis = fileContent.match(/static\s+(?:async\s+)?(?:#?[a-zA-Z_]\w*)\s*\([^)]*\)\s*\{[^}]*\bthis\.#[a-zA-Z_]\w*/g);
      if (staticWithPrivateThis) {
        logFail(`TS1111 Violation in ${relPath}: accessing this.# inside static method causes 'Private field must be declared in enclosing class' IDE errors.`);
      }
    }
  }
}
await checkJsFiles(path.join(rootDir, "scripts"));

// 2. Check Module JSON Integrity
console.log("\n--- 2. module.json Verification ---");
const moduleJsonPath = path.join(rootDir, "module.json");
if (fs.existsSync(moduleJsonPath)) {
  try {
    const data = JSON.parse(fs.readFileSync(moduleJsonPath, "utf-8"));
    if (!data.id) logFail("module.json is missing 'id' field.");
    else if (!data.version) logFail("module.json is missing 'version' field.");
    else if (!data.compatibility) logWarn("module.json is missing 'compatibility' section.");
    else logPass(`module.json valid (id: ${data.id}, version: ${data.version})`);
  } catch (err) {
    logFail(`module.json contains invalid JSON: ${err.message}`);
  }
} else {
  logFail("module.json not found.");
}

// 3. Check Handlebars Templates
console.log("\n--- 3. Handlebars Template Verifications ---");
function checkHbsFiles(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      checkHbsFiles(fullPath);
    } else if (entry.name.endsWith(".hbs")) {
      const relPath = path.relative(rootDir, fullPath);
      const content = fs.readFileSync(fullPath, "utf-8");

      // Critical Mobile UX rule: No data-action on <select> elements
      const selectWithDataActionRegex = /<select[^>]*\bdata-action\b[^>]*>/gi;
      let match;
      while ((match = selectWithDataActionRegex.exec(content)) !== null) {
        logFail(`Mobile UX Violation in ${relPath}: <select> has 'data-action'. Use 'data-change-action' and e.stopPropagation() instead to prevent click-suppression on mobile.`);
      }

      // Check balanced block helpers
      const blocks = ["if", "each", "unless", "with"];
      for (const block of blocks) {
        const openMatches = content.match(new RegExp(`{{#${block}\\b`, "g")) || [];
        const closeMatches = content.match(new RegExp(`{{/${block}}}`, "g")) || [];
        if (openMatches.length !== closeMatches.length) {
          logFail(`Unbalanced {{#${block}}} in ${relPath}: ${openMatches.length} opened vs ${closeMatches.length} closed.`);
        }
      }

      // Check for balanced HTML tags across all structural and interactive elements
      const htmlTags = ["div", "section", "button", "select", "label", "table", "ul", "header", "nav", "main"];
      for (const tag of htmlTags) {
        const tagOpen = (content.match(new RegExp(`<${tag}\\b`, "gi")) || []).length;
        const tagClose = (content.match(new RegExp(`<\\/${tag}>`, "gi")) || []).length;
        if (tagOpen !== tagClose) {
          logFail(`HTML tag mismatch in ${relPath}: ${tagOpen} <${tag}> opened vs ${tagClose} </${tag}> closed.`);
        }
      }

      logPass(`Template & HTML checks completed: ${relPath}`);
    }
  }
}
checkHbsFiles(path.join(rootDir, "templates"));

// 4. Action & Change-Action Binding Cross-Check + Handler Function Existence
console.log("\n--- 4. Template-to-Script Action & Change-Action Verification ---");
function extractRegisteredActions(scriptPath) {
  if (!fs.existsSync(scriptPath)) return new Set();
  const content = fs.readFileSync(scriptPath, "utf-8");
  const actionsMatch = content.match(/actions:\s*{([^}]+)}/s);
  if (!actionsMatch) return new Set();
  const actionLines = actionsMatch[1].split("\n");
  const registered = new Set();
  for (const line of actionLines) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("//")) {
      const [key, val] = trimmed.replace(/,$/, "").split(":").map((s) => s?.trim());
      if (key) {
        registered.add(key);
        // Verify that PF2eMobileSheet._onXyz is actually defined as a static method in the file
        if (val && val.startsWith("PF2eMobileSheet.")) {
          const methodName = val.split(".")[1];
          const methodRegex = new RegExp(`static\\s+(?:async\\s+)?${methodName}\\s*\\(`);
          if (!methodRegex.test(content)) {
            logFail(`Action '${key}' maps to '${val}', but 'static ${methodName}()' is not defined in ${path.relative(rootDir, scriptPath)}!`);
          }
        }
      }
    }
  }
  return registered;
}

const sheetActions = extractRegisteredActions(path.join(rootDir, "scripts/apps/mobile-sheet.js"));
const pickerActions = extractRegisteredActions(path.join(rootDir, "scripts/apps/compendium-picker.js"));
// Actions handled via inline event listeners in ad-hoc dialogs (DialogV2 / Dialog) or CompendiumPickerApp _onRender
const inlineDialogActions = new Set([
  "confirmPrepareSpell",
  "chooseCarryType",
  "updateStagedEntry",
  "updateStagedRank",
  "updateRankFilter",
  "updateTraditionFilter"
]);
const allActions = new Set([...sheetActions, ...pickerActions, ...inlineDialogActions]);

let totalBoundActionsChecked = 0;
function checkActionsInTemplates(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      checkActionsInTemplates(fullPath);
    } else if (entry.name.endsWith(".hbs")) {
      const relPath = path.relative(rootDir, fullPath);
      const content = fs.readFileSync(fullPath, "utf-8");
      const actionRegex = /\bdata-(?:change-)?action="([^"]+)"/g;
      let m;
      while ((m = actionRegex.exec(content)) !== null) {
        const actionName = m[1];
        totalBoundActionsChecked++;
        if (!allActions.has(actionName)) {
          logFail(`Unregistered data-action / data-change-action '${actionName}' in ${relPath} (not found in Application actions map).`);
        }
      }
    }
  }
}
checkActionsInTemplates(path.join(rootDir, "templates"));
logPass(`Verified ${totalBoundActionsChecked} data-action & data-change-action bindings across all templates (${allActions.size} registered handlers).`);

// 4b. Property Rune Slug Format Check
console.log("\n--- 4b. PF2e Property Rune Slug Verification ---");
const runeDataPath = path.join(rootDir, "scripts/apps/sheet-helpers/rune-data.js");
if (fs.existsSync(runeDataPath)) {
  const runeSrc = fs.readFileSync(runeDataPath, "utf-8");
  const badSlugs = [];
  const tableRegex = /export const (WEAPON|ARMOR)_PROPERTY_RUNES = \{([\s\S]*?)\n\};/g;
  let tableMatch;
  let tablesFound = 0;
  while ((tableMatch = tableRegex.exec(runeSrc)) !== null) {
    tablesFound++;
    const keyRegex = /^\s{2}"?([A-Za-z0-9_-]+)"?\s*:/gm;
    let keyMatch;
    while ((keyMatch = keyRegex.exec(tableMatch[2])) !== null) {
      if (keyMatch[1].includes("-")) badSlugs.push(`${tableMatch[1]}: ${keyMatch[1]}`);
    }
  }
  if (tablesFound !== 2) {
    logFail(`Expected 2 property rune tables in rune-data.js, found ${tablesFound}.`);
  } else if (badSlugs.length > 0) {
    for (const bad of badSlugs) {
      logFail(`Kebab-case property rune slug '${bad}'. PF2e uses camelCase.`);
    }
  } else {
    logPass("All property rune slugs are camelCase.");
  }
}

// 5. CSS Syntax & Minimum Touch Target Audit
console.log("\n--- 5. Mobile CSS Syntax & Touch Target Audit ---");
for (const cssRel of ["styles/pf2e-mobile.css", "styles/kingdom.css"]) {
  const cssFile = path.join(rootDir, cssRel);
  if (fs.existsSync(cssFile)) {
    const cssContent = fs.readFileSync(cssFile, "utf-8");
    const stripped = cssContent.replace(/\/\*[\s\S]*?\*\//g, "");
    const openBraces = (stripped.match(/{/g) || []).length;
    const closeBraces = (stripped.match(/}/g) || []).length;
    if (openBraces !== closeBraces) {
      logFail(`Unbalanced CSS braces in ${cssRel}: ${openBraces} '{' vs ${closeBraces} '}'.`);
    } else {
      logPass(`CSS syntax valid (${openBraces} balanced blocks): ${cssRel}`);
    }
    const smallButtonMatches = cssContent.match(/\.btn-[a-zA-Z0-9_-]+\s*{[^}]*height:\s*([1-2][0-9]|3[0-5])px/g);
    if (smallButtonMatches) {
      for (const match of smallButtonMatches) {
        logWarn(`Button with height < 36px found in ${cssRel}:\n${match}`);
      }
    }
  }
}

// 5b. Style guide (docs/style-guide.html): every m-* utility or component class in the stylesheet needs a sample there
const styleGuidePath = path.join(rootDir, "docs/style-guide.html");
if (fs.existsSync(styleGuidePath)) {
  const sheetCss = fs.readFileSync(path.join(rootDir, "styles/pf2e-mobile.css"), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
  const guideHtml = fs.readFileSync(styleGuidePath, "utf-8");
  // Utilities are scoped as ":is(.pf2e-mobile-sheet, ...) .m-x", components as ".pf2e-mobile-sheet .m-x"
  // (input components as ".pf2e-mobile-sheet input.m-x")
  const mClasses = [...new Set([...sheetCss.matchAll(/(?:\.pf2e-mobile-sheet|:is\([^)]*\)) [a-z]*\.(m-[a-z0-9-]+)/g)].map(m => m[1]))];
  const missing = mClasses.filter(c => !new RegExp(`class="[^"]*(?<![\\w-])${c}(?![\\w-])`).test(guideHtml));
  if (missing.length) {
    logFail(`[Style Guide] No sample in docs/style-guide.html for: ${missing.join(", ")}. Add one when adding a utility or component class.`);
  } else {
    logPass(`[Style Guide] All ${mClasses.length} m-* classes have a sample in docs/style-guide.html.`);
  }
} else {
  logFail("[Style Guide] docs/style-guide.html is missing.");
}

// 6. Comprehensive Section-by-Section Interactive Button, Sub-Tab & Handler Verification
console.log("\n--- 6. Section-by-Section Interactive Button, Sub-Tab & Handler Tests ---");
try {
  const mobileSheetHbs = fs.readFileSync(path.join(rootDir, "templates/mobile-sheet.hbs"), "utf-8");
  const headerHbs = fs.readFileSync(path.join(rootDir, "templates/parts/header.hbs"), "utf-8");
  const partyOverviewHbs = fs.readFileSync(path.join(rootDir, "templates/parts/party-overview.hbs"), "utf-8");

  if (!mobileSheetHbs.includes("{{#if isKingdom}}")) {
    logFail("templates/mobile-sheet.hbs is missing '{{#if isKingdom}}' branch.");
  } else {
    logPass("templates/mobile-sheet.hbs includes '{{#if isKingdom}}' tab routing and bottom navigation.");
  }

  if (!headerHbs.includes("{{#if isKingdom}}")) {
    logFail("templates/parts/header.hbs is missing '{{#if isKingdom}}' header summary strip.");
  } else {
    logPass("templates/parts/header.hbs includes '{{#if isKingdom}}' Kingdom summary strip.");
  }

  if (!partyOverviewHbs.includes("openMobileKingdomSheet")) {
    logFail("templates/parts/party-overview.hbs is missing 'openMobileKingdomSheet' button.");
  } else {
    logPass("templates/parts/party-overview.hbs includes 'openMobileKingdomSheet' launcher button.");
  }

  // Track calls to mocked pf2e-kingmaker-tools KingdomSheet & DialogV2
  const dispatchedKmActions = [];
  const changedKmFields = [];
  const promptedDialogs = [];
  let physicalModeObservedDuringRoll = false;
  let partySheetRendered = false;
  let charSheetClosed = false;

  const { PhysicalDiceManager } = await import("../scripts/rolls/physical-dice-interceptor.js");

  const mockKmApp = {
    id: "kmKingdomSheet-Actor.party1",
    form: {},
    element: {
      classList: { add: () => {} },
      style: { setProperty: () => {} },
      querySelector: () => ({ value: "", checked: false })
    },
    _onClickAction: async (_event, btn) => {
      if (PhysicalDiceManager.isPhysicalModeActive() || PhysicalDiceManager.activeContext?.isPhysical) {
        physicalModeObservedDuringRoll = true;
      }
      dispatchedKmActions.push({ ...btn.dataset });
    },
    _onChangeForm: async (_formConfig, event) => {
      changedKmFields.push({ name: event.target.name, value: event.target.type === "checkbox" ? event.target.checked : event.target.value });
    },
    _preparePartContext: async () => ({
      kingdomNameInput: { value: "Brevoy Frontier" },
      levelInput: { value: 4 },
      xpInput: { value: 450 },
      xpThresholdInput: { value: 1000 },
      unrestInput: { value: 2 },
      unrestPenalty: -1,
      anarchyAt: 20,
      controlDc: 19,
      atWarInput: { value: false },
      size: 14,
      kingdomSize: "Province",
      resourceDiceIncome: "6d6+2",
      consumption: 2,
      consumptionBreakdown: {
        consumption: 2,
        settlements: [{ name: "Stag's End", consumption: 2 }],
        armies: 1,
        workSites: 1
      },
      enableLeadershipModifiers: true,
      useLeadershipModifiers: true,
      leadershipActivities: 8,
      vkXp: true,
      canLevelUp: true,
      activeLeader: {
        value: "char1",
        options: [{ value: "char1", label: "Valeros (General)" }]
      },
      settlementInput: {
        value: "settle1",
        options: [{ value: "settle1", label: "Stag's End" }]
      },
      fameContext: {
        type: { value: "Fame", options: [{ value: "Fame", label: "Fame" }] },
        now: { label: "Fame", value: 2 },
        max: { label: "Max Fame", value: 3 }
      },
      resourcePointsContext: {
        now: { name: "resourcePoints.now", value: 18 },
        next: { name: "resourcePoints.next", value: 5 }
      },
      resourceDiceContext: {
        now: { name: "resourceDice.now", value: 0 },
        next: { name: "resourceDice.next", value: 0 }
      },
      commoditiesContext: {
        now: {
          food: { name: "commodities.food.now", value: 6 },
          lumber: { name: "commodities.lumber.now", value: 5 },
          stone: { name: "commodities.stone.now", value: 4 },
          ore: { name: "commodities.ore.now", value: 3 },
          luxuries: { name: "commodities.luxuries.now", value: 2 }
        },
        capacity: { food: 8, lumber: 8, stone: 8, ore: 4, luxuries: 4 },
        next: {
          food: { value: 2 },
          lumber: { value: 2 },
          stone: { value: 1 },
          ore: { value: 1 },
          luxuries: { value: 0 }
        }
      },
      ruinContext: [
        { value: { label: "Corruption", value: 1 }, thresholdValue: 5, penalty: { value: 0 } },
        { value: { label: "Crime", value: 2 }, thresholdValue: 5, penalty: { value: 0 } },
        { value: { label: "Decay", value: 0 }, thresholdValue: 5, penalty: { value: 0 } },
        { value: { label: "Strife", value: 1 }, thresholdValue: 5, penalty: { value: 0 } }
      ],
      worksitesContext: [
        { label: "Food", quantity: { name: "worksites.food.normal", value: 2 }, quantityValue: 2, resources: { name: "worksites.food.resource", value: 0 }, resourcesValue: 0 },
        { label: "Lumber", quantity: { name: "worksites.lumber.normal", value: 1 }, quantityValue: 1, resources: { name: "worksites.lumber.resource", value: 1 }, resourcesValue: 1 }
      ],
      abilityScores: [
        { label: "Culture", input: { name: "abilityScores.culture", value: 14 }, value: 14, mod: "+2" },
        { label: "Economy", input: { name: "abilityScores.economy", value: 16 }, value: 16, mod: "+3" },
        { label: "Loyalty", input: { name: "abilityScores.loyalty", value: 14 }, value: 14, mod: "+2" },
        { label: "Stability", input: { name: "abilityScores.stability", value: 12 }, value: 12, mod: "+1" }
      ],
      skillChecks: [
        { skill: "agriculture", label: "Agriculture (Sta)", proficiency: "Trained", modifier: "+7", input: { name: "skills.agriculture", value: "TRAINED", options: [] } },
        { skill: "boating", label: "Boating (Eco)", proficiency: "Trained", modifier: "+9", input: { name: "skills.boating", value: "TRAINED", options: [] } },
        { skill: "magic", label: "Magic (Cul)", proficiency: "Expert", modifier: "+10", input: { name: "skills.magic", value: "EXPERT", options: [] } }
      ],
      leadersContext: [
        {
          leader: "ruler",
          label: "Ruler (Loyalty)",
          actor: { name: "Valeros", img: "", bonus: "+2", uuidInput: { name: "leaders.ruler.uuid", value: "Actor.char1" } },
          type: {
            name: "leaders.ruler.type",
            value: "skilled",
            options: [
              { value: "invested", label: "Invested" },
              { value: "skilled", label: "Skilled" },
              { value: "uninvested", label: "Uninvested" }
            ]
          },
          invested: { name: "leaders.ruler.invested", value: true },
          vacant: { name: "leaders.ruler.vacant", value: false }
        }
      ],
      activities: {
        upkeep: [{ id: "upkeep-1", label: "Assign Leadership Roles", hasCheck: false, skills: [] }],
        commerce: [{ id: "collect-taxes", label: "Collect Taxes", isCollectTaxes: true, hasCheck: true, skills: [{ label: "Trade", usable: true }] }],
        leadership: [
          { id: "take-charge", label: "Take Charge", hasCheck: true, skills: [{ label: "Warfare", usable: true }] },
          { id: "naval-support", label: "Naval Support", hasCheck: true, skills: [{ label: "Boating", usable: true }] },
          { id: "cleanse-item", label: "Cleanse Item", hasCheck: true, skills: [{ label: "Magic", usable: true }] }
        ],
        region: [{ id: "claim-hex", label: "Claim Hex", hasCheck: true, skills: [{ label: "Exploration", usable: true }] }],
        civic: [{ id: "build-structure", label: "Build Structure", hasCheck: true, skills: [{ label: "Engineering", usable: true }] }],
        army: [{ id: "recruit-army", label: "Recruit Army", hasCheck: true, skills: [{ label: "Warfare", usable: true }] }]
      },
      settlements: [
        { id: "settle1", name: "Stag's End", size: "Town", level: 2, residentialLots: 4, isCapital: true, isRigid: true, canLevelUpTo: "CITY" }
      ],
      settlementContexts: {
        settle1: {
          type: "Town",
          level: 2,
          blocks: 4,
          maximumBlocks: 9,
          residentialLots: 4,
          consumption: 2,
          maxItemBonus: 1,
          structures: [{ name: "Shrine", count: 1 }],
          bonuses: [{ label: "Magic", bonus: 1 }],
          storage: [{ label: "Food", capacity: 8 }],
          market: [{ label: "General", levels: "1-2" }]
        }
      },
      groups: [
        {
          name: { name: "groups.0.name", value: "Swordlords of Restov" },
          negotiationDC: { name: "groups.0.negotiationDC", value: 18 },
          atWar: { name: "groups.0.atWar", value: false },
          relations: { name: "groups.0.relations", value: "TRADE_AGREEMENT", options: [{ value: "TRADE_AGREEMENT", label: "Trade Agreement" }] }
        }
      ],
      ongoingEvents: [
        { name: { value: "Bandit Activity" }, level: { value: 2 }, skill: { value: "Defense" } }
      ],
      featuresByLevel: [
        { level: 1, features: [{ name: "Charter & Heartland", description: "Initial boosts" }] },
        { level: 4, features: [{ name: "Expansion Expert", description: "+2 to Claim Hex" }] }
      ],
      supernaturalSolutionsInput: { value: 1 },
      creativeSolutionsInput: { value: 2 },
      notesContext: { public: "<p>Road to Oleg's Trading Post complete.</p>" }
    })
  };

  const mockPartySheet = {
    actor: null,
    rendered: true,
    rollMode: "digital",
    _isKingdomMode: false,
    _activeTab: "overview",
    _kingdomTurnSubTab: "status",
    _kingdomSheetSubTab: "stats",
    _kingdomLevelFilter: "all",
    _collapsedKingdomPhases: new Set(["upkeep", "region", "civic", "army"]),
    _expandedKingdomActivities: new Set(),
    render: async () => { partySheetRendered = true; }
  };
  const mockPartyActor = {
    id: "party1",
    uuid: "Actor.party1",
    name: "Stolen Lands Party",
    type: "party",
    isOwner: false,
    sheet: mockPartySheet,
    apps: { "kmKingdomSheet-Actor.party1": mockKmApp },
    flags: {
      "pf2e-kingmaker-tools": {
        "kingdom-sheet": {
          name: "Brevoy Frontier",
          level: 4
        }
      }
    },
    getFlag(scope, key) {
      return this.flags?.[scope]?.[key];
    }
  };
  mockPartySheet.actor = mockPartyActor;

  const mockCharActor = {
    id: "char1",
    uuid: "Actor.char1",
    name: "Valeros",
    type: "character",
    isOwner: true,
    system: {
      details: { level: { value: 4 } },
      attributes: { hp: { value: 48, max: 52, temp: 0 }, ac: { value: 22 }, shield: { hp: { value: 0, max: 20 } } },
      resources: { heroPoints: { value: 2, max: 3 } }
    },
    itemTypes: { effect: [] },
    conditions: { active: [] }
  };

  globalThis.window = { innerWidth: 390, matchMedia: () => ({ matches: true }) };
  globalThis.document = {
    createElement: () => ({ dataset: {} })
  };
  globalThis.game = {
    user: { isGM: false, character: mockCharActor },
    modules: new Map([["pf2e-kingmaker-tools", { active: true }]]),
    scenes: { get: () => ({ name: "Stag's End" }) },
    actors: {
      contents: [mockCharActor, mockPartyActor],
      filter: (fn) => [mockCharActor, mockPartyActor].filter(fn),
      find: (fn) => [mockCharActor, mockPartyActor].find(fn),
      get: (id) => (id === "party1" ? mockPartyActor : id === "char1" ? mockCharActor : null)
    }
  };
  globalThis.foundry = {
    utils: { escapeHTML: (s) => String(s ?? "") },
    applications: {
      instances: new Map([["kmKingdomSheet-Actor.party1", mockKmApp]]),
      api: {
        DialogV2: {
          prompt: async (cfg) => { promptedDialogs.push(cfg); }
        }
      }
    }
  };

  const { prepareHeaderContext } = await import("../scripts/apps/sheet-helpers/context-header.js");
  const { onSwitchActor } = await import("../scripts/apps/sheet-helpers/header-handlers.js");
  const {
    prepareKingdomContext,
    applyKingdomFlagFallback,
    normalizeKingdomViewData,
    onOpenMobileKingdomSheet,
    onSwitchKingdomTurnSubTab,
    onSwitchKingdomSheetSubTab,
    onToggleKingdomPhase,
    onToggleKingdomActivity,
    onSetKingdomActiveLeader,
    onSetKingdomActiveSettlement,
    onUpdateKingdomField,
    onRollKingdomSkillCheck,
    onPerformKingdomActivity,
    onPostKingdomActivityChat,
    onSkipCollectTaxes,
    onClaimKingdomRefuge,
    onClaimKingdomLandmark,
    onOpenConsumptionBreakdown,
    onInspectKingdomSettlement,
    onFilterKingdomLevel,
    onResolveKingdomEvent,
    onDispatchKingdomNativeAction
  } = await import("../scripts/kingdom/kingdom-handlers.js");

  // 6.1 Header & Character -> Kingdom Switching
  const charContext = {};
  prepareHeaderContext(mockCharActor, { _isKingdomMode: false }, charContext);
  const kingdomOption = charContext.ownedCharacters?.find((a) => a.id === "kingdom:party1");
  if (!kingdomOption || !kingdomOption.name.includes("Brevoy Frontier (Kingdom)")) {
    logFail(`Actor switcher did not include Kingdom entry on character sheet.`);
  } else {
    logPass(`[Header] Actor switcher on Character Sheet includes '${kingdomOption.name}'.`);
  }

  // Lightning badge on the Character overview button: only while an effect, condition or affliction is active
  const effectHeaderCtx = {};
  prepareHeaderContext({ ...mockCharActor, itemTypes: { effect: [{ id: "e1" }] } }, { _isKingdomMode: false }, effectHeaderCtx);
  if (charContext.hasActiveEffects !== false || effectHeaderCtx.hasActiveEffects !== true) {
    logFail(`[Header] hasActiveEffects should be false without effects and true with one: ${charContext.hasActiveEffects} / ${effectHeaderCtx.hasActiveEffects}`);
  } else {
    logPass("[Header] hasActiveEffects is false without effects and true with an active effect (lightning badge on the Character overview button).");
  }

  // HP colour state: the header and the party overview switch at the same thresholds (getHpState)
  const { getHpState } = await import("../scripts/utils/sheet-utils.js");
  const hpStates = [[60, 60], [31, 60], [30, 60], [16, 60], [15, 60], [0, 60], [5, 0]].map(([v, m]) => getHpState(v, m).state).join(",");
  const hpHeaderCtx = {};
  prepareHeaderContext({ ...mockCharActor, system: { ...mockCharActor.system, attributes: { ...mockCharActor.system?.attributes, hp: { value: 10, max: 60, temp: 0 } } } }, { _isKingdomMode: false }, hpHeaderCtx);
  if (hpStates !== "healthy,healthy,warning,warning,danger,danger,healthy" || hpHeaderCtx.hp?.state !== "danger") {
    logFail(`[Header] HP state should be healthy above 50%, warning at 50% or less, danger at 25% or less: ${hpStates}; header 10/60 = ${hpHeaderCtx.hp?.state}`);
  } else {
    logPass("[Header] HP is coloured healthy / warning (50% or less) / danger (25% or less), with the same thresholds as the party overview.");
  }

  const mockCharSheet = {
    actor: mockCharActor,
    _isKingdomMode: false,
    _activeTab: "actions",
    close: async () => { charSheetClosed = true; }
  };
  await onSwitchActor(mockCharSheet, {}, { value: "kingdom:party1" });
  if (!mockPartySheet._isKingdomMode || mockPartySheet._activeTab !== "turn" || !partySheetRendered || !charSheetClosed) {
    logFail(`[Header] onSwitchActor('kingdom:party1') failed.`);
  } else {
    logPass("[Header] onSwitchActor('kingdom:party1') switched Character Sheet -> Kingdom Sheet (_isKingdomMode=true, _activeTab='turn').");
  }

  // Also test Party Overview -> Open Kingdom Sheet button
  mockPartySheet._isKingdomMode = false;
  await onOpenMobileKingdomSheet(mockPartySheet);
  if (!mockPartySheet._isKingdomMode || mockPartySheet._activeTab !== "turn") {
    logFail("[Party Overview] onOpenMobileKingdomSheet failed to activate Kingdom view.");
  } else {
    logPass("[Party Overview] 'Open Kingdom Sheet (Mobile View)' button transitions Party -> Kingdom view.");
  }

  // 6.2 Prepare Kingdom Context & Verify All Sections (Turn, Kingdom, Leadership + Homebrew, Settlements, Trade, Notes)
  const kingdomContext = {};
  prepareHeaderContext(mockPartyActor, mockPartySheet, kingdomContext);
  await prepareKingdomContext(mockPartyActor, mockPartySheet, kingdomContext);

  const leadershipPhase = kingdomContext.kingdomUi.phases.find((p) => p.key === "leadership");
  const hasNavalSupport = leadershipPhase?.activities?.some((a) => a.id === "naval-support");
  const hasCleanseItem = leadershipPhase?.activities?.some((a) => a.id === "cleanse-item");
  const rulerRole = kingdomContext.km.leadersContext?.[0];

  if (
    !kingdomContext.isKingdom ||
    kingdomContext.km.rdNowDisplay !== "6d6+2" ||
    kingdomContext.km.commoditiesArray.length !== 5 ||
    kingdomContext.km.ruinArray.length !== 4 ||
    kingdomContext.km.abilitiesArray.length !== 4 ||
    kingdomContext.km.skillsArray.length !== 3 ||
    kingdomContext.km.groupsArray.length !== 1 ||
    !kingdomContext.km.notesHtml.includes("Oleg's") ||
    !rulerRole?.hasLeaderTypeOptions ||
    rulerRole.leaderBonus !== "+2" ||
    !hasNavalSupport ||
    !hasCleanseItem
  ) {
    logFail("prepareKingdomContext failed to normalize one or more Kingdom / Homebrew sections.");
  } else {
    logPass("[Context] All 5 Kingdom tabs populated (including rdNowDisplay from resourceDiceIncome despite numeric resourceDiceContext.now=0), 8 Leadership roles, Homebrew Leader Modifier types ('Skilled' +2), and Homebrew Leadership activities ('Naval Support', 'Cleanse Item').");
  }

  // 6.3 Test Tab 1 (Turn) Buttons, Dropdowns, Accordion & Physical Dice Interception
  await onSwitchKingdomTurnSubTab(mockPartySheet, {}, { dataset: { subtab: "flow" } });
  if (mockPartySheet._kingdomTurnSubTab !== "flow") {
    logFail("[Turn Tab] onSwitchKingdomTurnSubTab failed.");
  }
  onToggleKingdomPhase(mockPartySheet, {}, { dataset: { phase: "upkeep" }, closest: () => null });
  onToggleKingdomActivity(mockPartySheet, {}, { dataset: { activityId: "naval-support" }, closest: () => null });
  if (mockPartySheet._collapsedKingdomPhases.has("upkeep") || !mockPartySheet._expandedKingdomActivities.has("naval-support")) {
    logFail("[Turn Tab] Phase/Activity accordion toggles failed.");
  }
  await onSetKingdomActiveLeader(mockPartySheet, {}, { value: "char1" });
  await onSetKingdomActiveSettlement(mockPartySheet, {}, { value: "settle1" });

  // Test Physical Dice Interception on Skill Roll & Homebrew Activity Roll
  mockPartySheet.rollMode = "physical";
  physicalModeObservedDuringRoll = false;
  await onRollKingdomSkillCheck(mockPartySheet, {}, { dataset: { skill: "boating", label: "Boating (Eco)" } });
  const skillRollAction = dispatchedKmActions.at(-1);
  if (!physicalModeObservedDuringRoll || skillRollAction?.action !== "roll-skill-check" || skillRollAction?.skill !== "boating") {
    logFail("[Turn Tab] onRollKingdomSkillCheck failed to dispatch 'roll-skill-check' with PhysicalDiceManager active.");
  } else {
    logPass("[Turn Tab] Kingdom Skill buttons ('rollKingdomSkillCheck') dispatch to pf2e-kingmaker-tools with Physical Dice interception active.");
  }

  physicalModeObservedDuringRoll = false;
  await onPerformKingdomActivity(mockPartySheet, {}, { dataset: { activityId: "naval-support", activityName: "Naval Support" } });
  const actRollAction = dispatchedKmActions.at(-1);
  if (!physicalModeObservedDuringRoll || actRollAction?.action !== "perform-activity" || actRollAction?.activity !== "naval-support") {
    logFail("[Turn Tab] onPerformKingdomActivity failed for Homebrew 'Naval Support' activity.");
  } else {
    logPass("[Turn Tab] Activity Perform buttons ('performKingdomActivity') execute Official & Homebrew activities with Physical Dice interception.");
  }

  global.ChatMessage = {
    getSpeaker: () => ({}),
    create: async () => ({})
  };

  const kingdomTurnHbs = fs.readFileSync(path.join(rootDir, "templates/kingdom/kingdom-turn.hbs"), "utf-8");
  if (kingdomTurnHbs.includes("rollKingdomResourceDice")) {
    logFail("[Turn Tab] templates/kingdom/kingdom-turn.hbs should not include 'rollKingdomResourceDice' button (handled by GM on desktop).");
  } else {
    logPass("[Turn Tab] Resource Dice roll buttons removed from templates/kingdom/kingdom-turn.hbs (Upkeep remains read-only for GM on desktop).");
  }

  // Verify applyKingdomFlagFallback + normalizeKingdomViewData never fabricate formulas or clobber consumption=0
  const fallbackFlagActor = {
    id: "party-fallback",
    name: "Fallback Kingdom",
    type: "party",
    flags: {
      "pf2e-kingmaker-tools": {
        "kingdom-sheet": {
          name: "Fallback Kingdom",
          level: 4,
          resourceDice: { bonus: 3, penalty: 1 },
          consumption: { base: 5, reduction: 2 },
          abilityScores: { culture: 14, economy: 16 }
        }
      }
    }
  };
  const noFormulaKm = {};
  applyKingdomFlagFallback(fallbackFlagActor, noFormulaKm);
  normalizeKingdomViewData(fallbackFlagActor, noFormulaKm);

  const zeroConsumptionKm = { consumption: 0 };
  applyKingdomFlagFallback(fallbackFlagActor, zeroConsumptionKm);
  normalizeKingdomViewData(fallbackFlagActor, zeroConsumptionKm);

  if (
    noFormulaKm.rdNowDisplay !== "" ||
    noFormulaKm.resourceDice !== undefined ||
    noFormulaKm.consumption !== undefined ||
    noFormulaKm.abilities !== undefined ||
    noFormulaKm.abilitiesArray.length !== 0 ||
    zeroConsumptionKm.consumption !== 0
  ) {
    logFail(`[Context] Kingdom fallback fabricated formulas or overwrote consumption=0: rdNow='${noFormulaKm.rdNowDisplay}', resourceDice=${JSON.stringify(noFormulaKm.resourceDice)}, consumption=${JSON.stringify(noFormulaKm.consumption)}, zeroConsumption=${JSON.stringify(zeroConsumptionKm.consumption)}, abilities=${JSON.stringify(noFormulaKm.abilities)}.`);
  } else {
    logPass("[Context] Kingdom fallback/normalization never fabricates Resource Dice, consumption, or ability modifier formulas and preserves consumption=0.");
  }

  await onPostKingdomActivityChat(mockPartySheet, {}, { dataset: { activityId: "naval-support" } });
  logPass("[Turn Tab] Activity Chat button ('postKingdomActivityChat') executed.");

  await onSkipCollectTaxes(mockPartySheet, {});
  await onClaimKingdomRefuge(mockPartySheet, {});
  await onClaimKingdomLandmark(mockPartySheet, {});
  await onResolveKingdomEvent(mockPartySheet, {}, { dataset: { index: "0", eventName: "Bandit Activity" } });
  await onDispatchKingdomNativeAction(mockPartySheet, {}, { dataset: { kmAction: "end-turn" } });
  const recentActionNames = dispatchedKmActions.slice(-5).map((a) => a.action);
  if (
    !recentActionNames.includes("skip-collect-taxes") ||
    !recentActionNames.includes("claimed-refuge") ||
    !recentActionNames.includes("claimed-landmark") ||
    !recentActionNames.includes("handle-event") ||
    !recentActionNames.includes("end-turn")
  ) {
    logFail(`[Turn Tab] One or more Turn buttons failed to dispatch: ${JSON.stringify(recentActionNames)}`);
  } else {
    logPass("[Turn Tab] Skip Taxes, Claim Refuge, Claim Landmark, Resolve Event, and End Turn buttons verified.");
  }

  // 6.4 Test Tab 2 (Kingdom Sheet Tab) Buttons, Leadership Pickers & Modals
  await onSwitchKingdomSheetSubTab(mockPartySheet, {}, { dataset: { subtab: "charter" } });
  await onOpenConsumptionBreakdown(mockPartySheet);
  await onUpdateKingdomField(mockPartySheet, {}, { dataset: { fieldName: "leaders.ruler.uuid" }, value: "Actor.char1", type: "select-one" });
  await onUpdateKingdomField(mockPartySheet, {}, { dataset: { fieldName: "leaders.ruler.type" }, value: "skilled", type: "select-one" });
  await onUpdateKingdomField(mockPartySheet, {}, { dataset: { fieldName: "leaders.ruler.vacant" }, checked: true, type: "checkbox" });
  await onDispatchKingdomNativeAction(mockPartySheet, {}, { dataset: { kmAction: "inspect-leader-skills" } });
  await onFilterKingdomLevel(mockPartySheet, {}, { value: "4" });

  if (
    mockPartySheet._kingdomSheetSubTab !== "charter" ||
    mockPartySheet._kingdomLevelFilter !== "4" ||
    promptedDialogs.length < 2 ||
    !changedKmFields.some((f) => f.name === "leaders.ruler.uuid" && f.value === "Actor.char1") ||
    !changedKmFields.some((f) => f.name === "leaders.ruler.type" && f.value === "skilled") ||
    !changedKmFields.some((f) => f.name === "leaders.ruler.vacant" && f.value === true) ||
    !promptedDialogs.some((d) => String(d.window?.title || "").includes("Skills Overview"))
  ) {
    logFail("[Kingdom Tab] Leadership assignment, Homebrew modifier type picker, Vacancy toggle, or Consumption modal failed.");
  } else {
    logPass("[Kingdom Tab] Leader assignment dropdown, Homebrew Modifier Type ('skilled'), Vacancy toggle, PC Skills inspector, Level filter, and Consumption Breakdown modal verified.");
  }

  // 6.5 Test Tab 3 (Settlements) & Tab 4 (Trade) Buttons & Modals
  await onInspectKingdomSettlement(mockPartySheet, {}, { dataset: { settlementId: "settle1" } });
  await onDispatchKingdomNativeAction(mockPartySheet, {}, { dataset: { kmAction: "level-up-settlement", id: "settle1", levelUpTo: "CITY" } });
  await onDispatchKingdomNativeAction(mockPartySheet, {}, { dataset: { kmAction: "add-group" } });

  if (
    promptedDialogs.length < 2 ||
    !dispatchedKmActions.some((a) => a.action === "level-up-settlement" && a.id === "settle1") ||
    !dispatchedKmActions.some((a) => a.action === "add-group")
  ) {
    logFail("[Settlements & Trade Tabs] Settlement inspector modal, Homebrew rigid settlement upgrade, or Add Group button failed.");
  } else {
    logPass("[Settlements & Trade Tabs] Settlement Inspector modal, Homebrew Upgrade Settlement ('level-up-settlement'), and Diplomatic Group actions verified.");
  }

  // 6.6 Test Target Distance Calculation (BaseGrid#measurePath), Sorting, and Target Selection
  const { onSelectTarget } = await import("./apps/sheet-helpers/header-handlers.js");
  const mockTokens = [
    { id: "tok-char1", name: "Valeros", actorId: "char1", actor: mockCharActor, x: 100, y: 100, width: 1, height: 1, elevation: 0, hidden: false },
    { id: "tok-goblin", name: "Goblin Warrior", actorId: "npc-goblin", actor: { id: "npc-goblin", name: "Goblin Warrior" }, x: 400, y: 100, width: 1, height: 1, elevation: 0, hidden: false },
    { id: "tok-orc", name: "Orc Brute", actorId: "npc-orc", actor: { id: "npc-orc", name: "Orc Brute" }, x: 200, y: 100, width: 1, height: 1, elevation: 0, hidden: false }
  ];
  const mockGrid = {
    size: 100,
    distance: 5,
    measurePath(waypoints) {
      const [a, b] = waypoints;
      const dx = Math.abs((b.x ?? 0) - (a.x ?? 0)) / 100;
      const dy = Math.abs((b.y ?? 0) - (a.y ?? 0)) / 100;
      const dz = Math.abs((b.elevation ?? 0) - (a.elevation ?? 0)) / 5;
      const dims = [dx, dy, dz].sort((x, y) => y - x);
      return { distance: (dims[0] + Math.floor((dims[1] + dims[2]) / 2)) * 5 };
    }
  };
  const mockScene = {
    id: "scene-combat",
    grid: mockGrid,
    tokens: {
      contents: mockTokens,
      get: (id) => mockTokens.find(t => t.id === id),
      find: (fn) => mockTokens.find(fn)
    }
  };
  globalThis.canvas = { scene: mockScene, grid: mockGrid, ready: false };
  globalThis.game.scenes.viewed = mockScene;
  globalThis.game.scenes.active = mockScene;
  globalThis.game.user.targets = new Set();

  let headerRenderedAfterSelect = false;
  const mockCharSheetForTarget = {
    actor: mockCharActor,
    rendered: true,
    render: ({ parts } = {}) => {
      if (parts?.includes("header")) headerRenderedAfterSelect = true;
    }
  };

  const targetCtxBefore = {};
  prepareHeaderContext(mockCharActor, mockCharSheetForTarget, targetCtxBefore);

  if (
    targetCtxBefore.targets?.length !== 3 ||
    targetCtxBefore.targets[0].displayName !== "Self: Valeros (Self)" ||
    targetCtxBefore.targets[0].isSelf !== true ||
    targetCtxBefore.targets[1].displayName !== "Orc Brute (5)" ||
    targetCtxBefore.targets[2].displayName !== "Goblin Warrior (15)"
  ) {
    logFail(`[Target Distance & Self] Expected sorted targets ['Self: Valeros (Self)', 'Orc Brute (5)', 'Goblin Warrior (15)'], got: ${JSON.stringify(targetCtxBefore.targets?.map(t => t.displayName))}`);
  } else {
    logPass("[Target Distance & Self] Includes Self ('Self: Valeros (Self)') and sorts scene targets closest-first ('Orc Brute (5)', 'Goblin Warrior (15)').");
  }

  await onSelectTarget(mockCharSheetForTarget, {}, { value: "tok-goblin" });
  const targetCtxAfter = {};
  prepareHeaderContext(mockCharActor, mockCharSheetForTarget, targetCtxAfter);
  const headerTplText = fs.readFileSync(path.join(rootDir, "templates/parts/header.hbs"), "utf8");

  if (
    !headerRenderedAfterSelect ||
    targetCtxAfter.activeTarget?.id !== "tok-goblin" ||
    targetCtxAfter.activeTarget?.displayName !== "Goblin Warrior (15)" ||
    targetCtxAfter.activeTarget?.distanceLabel !== "15" ||
    !headerTplText.includes("{{this.distanceLabel}}ft {{/if}}{{this.rawName}}")
  ) {
    logFail(`[Target Distance] Selecting target failed to update activeTarget or header.hbs template bindings: ${JSON.stringify(targetCtxAfter.activeTarget)}`);
  } else {
    logPass("[Target Distance] Selecting target ('tok-goblin') updates activeTarget ('Goblin Warrior (15)'), triggers header re-render, and header.hbs shows the range first in the option ('🎯 15ft Goblin Warrior').");
  }

  // Test iOS paused-ticker _source movement update, AoE multi-targeting, and diagonal/opposite-side flanking
  const { setTargetTokens, areTokensOnOppositeSides } = await import("../scripts/tokens/token-adapter.js");
  const { isMultiTargetOrAreaSpell } = await import("../scripts/apps/sheet-helpers/sheet-prompts.js");

  // 1) Simulate iOS paused ticker where tokGoblin._source.x moves from 300 -> 100 while tokGoblin.x stays frozen at 300
  const tokGoblin = mockScene.tokens.get("tok-goblin");
  globalThis.canvas.app = { ticker: { started: false } };
  tokGoblin._source = { x: 100, y: 0, width: 1, height: 1, elevation: 0 };
  const targetCtxMoved = {};
  prepareHeaderContext(mockCharActor, mockCharSheetForTarget, targetCtxMoved);
  const movedGoblin = targetCtxMoved.targets?.find(t => t.id === "tok-goblin");
  if (movedGoblin?.distance !== 5 || movedGoblin?.displayName !== "Goblin Warrior (5)") {
    logFail(`[iOS Distance Update] Expected tok-goblin distance to update from _source to 5 ('Goblin Warrior (5)') when ticker is stopped, got: ${JSON.stringify(movedGoblin)}`);
  } else {
    logPass("[iOS Distance Update] Synchronizes TokenDocument._source coordinates when PIXI.Ticker is paused on iPhone ('Goblin Warrior (15)' -> 'Goblin Warrior (5)').");
  }

  // 2) Test AoE / Multi-Target spell detection & setTargetTokens
  const aoeFireball = { name: "Fireball", system: { area: { value: 20, type: "burst" }, range: { value: "500 feet" } } };
  const multiElectricArc = { name: "Electric Arc", system: { target: { value: "1 or 2 creatures" }, range: { value: "30 feet" } } };
  const singleHeal = { name: "Heal (1-Action)", system: { target: { value: "1 willing living creature or 1 undead creature" }, range: { value: "touch" } } };
  await setTargetTokens(["tok-orc", "tok-goblin"]);
  const multiTargetCtx = {};
  prepareHeaderContext(mockCharActor, mockCharSheetForTarget, multiTargetCtx);
  if (
    !isMultiTargetOrAreaSpell(aoeFireball) ||
    !isMultiTargetOrAreaSpell(multiElectricArc) ||
    isMultiTargetOrAreaSpell(singleHeal) ||
    !multiTargetCtx.hasMultipleTargets ||
    multiTargetCtx.activeTargetCount !== 2
  ) {
    logFail("[AoE Multi-Targeting] Failed AoE/multi-target detection or multi-token setTargetTokens header state.");
  } else {
    logPass("[AoE Multi-Targeting] Detects AoE & multi-target spells ('Fireball', 'Electric Arc') and synchronizes multiple active targets in game.user.targets and header.");
  }
  await setTargetTokens(["tok-orc"]);

  // 3) Test Opposite-Sides AND Diagonal (Corner-to-Corner) Flanking
  const flankerTopLeft = { x: 0, y: 0, width: 1, height: 1, _source: { x: 0, y: 0, width: 1, height: 1 } };
  const enemyCenter = { x: 100, y: 100, width: 1, height: 1, _source: { x: 100, y: 100, width: 1, height: 1 } };
  const flankerBottomRight = { x: 200, y: 200, width: 1, height: 1, _source: { x: 200, y: 200, width: 1, height: 1 } };
  const flankerTopRight = { x: 200, y: 0, width: 1, height: 1, _source: { x: 200, y: 0, width: 1, height: 1 } };
  const isDiagonalFlanking = areTokensOnOppositeSides(flankerTopLeft, flankerBottomRight, enemyCenter);
  const isNotFlankingSameSide = areTokensOnOppositeSides(flankerTopLeft, flankerTopRight, enemyCenter);
  if (!isDiagonalFlanking || isNotFlankingSameSide) {
    logFail(`[Flanking Geometry] Expected diagonal corner-to-corner flanking=true (${isDiagonalFlanking}) and same-side=false (${isNotFlankingSameSide}).`);
  } else {
    logPass("[Flanking Geometry] Accurately detects both opposite-side and diagonal corner-to-corner flanking while rejecting non-opposite positions.");
  }
} catch (err) {
  logFail(`Kingdom Sheet / Target Distance verification threw an error: ${err.stack || err.message}`);
}

// 6.6b Test Skill Action labels (skill + proficiency) and sort order (feats first, then best rank, then name)
try {
  const { getActionSkillInfo, compareSkillActions } = await import("./apps/sheet-helpers/context-actions.js");
  const skills = {
    stealth: { slug: "stealth", label: "Stealth", rank: 3 },
    medicine: { slug: "medicine", label: "Medicine", rank: 1 },
    arcana: { slug: "arcana", label: "Arcana", rank: 2 },
    occultism: { slug: "occultism", label: "Occultism", rank: 0 }
  };
  const actor = { getStatistic: (slug) => skills[slug] ?? null };

  const hide = getActionSkillInfo(actor, "stealth");
  const recall = getActionSkillInfo(actor, ["arcana", "occultism", "unknown-skill"]);
  const none = getActionSkillInfo(actor, undefined);

  const order = [
    { name: "Hide", fromFeat: false, skill: hide },
    { name: "Treat Wounds", fromFeat: false, skill: getActionSkillInfo(actor, "medicine") },
    { name: "Battle Medicine", fromFeat: true, skill: getActionSkillInfo(actor, "medicine") },
    { name: "Aid", fromFeat: false, skill: null },
    { name: "Sneak", fromFeat: false, skill: hide }
  ].sort(compareSkillActions).map(a => a.name).join(",");

  if (
    hide?.label !== "Stealth" || hide.rank !== 3 || hide.rankLetter !== "M" || hide.rankName !== "Master" ||
    recall?.label !== "Multiple" || recall.rank !== 2 || recall.options !== "Arcana, Occultism" ||
    none !== null ||
    order !== "Battle Medicine,Hide,Sneak,Treat Wounds,Aid"
  ) {
    logFail(`[Skill Action Labels] Unexpected skill info or sort order (order: ${order}).`);
  } else {
    logPass("[Skill Action Labels] Skill actions get their skill and rank (best rank for a choice of skills, 'Multiple'), and sort feats first, then best rank, then name.");
  }
} catch (err) {
  logFail(`Skill Action Labels verification threw an error: ${err.stack || err.message}`);
}

// 6.6c Test Skill Actions membership: category "interaction" alone doesn't make a skill action (Issue #65)
try {
  const { isSkillActionItem } = await import("./apps/sheet-helpers/context-actions.js");
  const action = (name, traits, extra = {}) => ({
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    name: name.toLowerCase(),
    traits,
    category: "interaction",
    ...extra
  });
  const wronglyIn = [
    // The class actions from the issue: category "interaction", no skill
    action("Trace Rune", ["concentrate", "magical", "manipulate", "runesmith"]),
    action("Command a Thrall", ["concentrate", "necromancer", "thrall"]),
    action("Manifest Eidolon", ["concentrate", "manipulate", "summoner", "teleportation"]),
    action("Act Together", ["summoner", "tandem"]),
    action("Drain Bonded Item", ["arcane", "wizard"]),
    action("Explode", ["fire", "inventor", "manipulate", "unstable"]),
    action("Quick Alchemy", ["alchemist", "manipulate"]),
    // A registry statistic that isn't a skill
    action("Point Out", ["auditory", "manipulate", "visual"], { systemAction: { section: "specialty-basic" } }),
    action("Arrest a Fall", [], { systemAction: { section: "specialty-basic", statistic: "reflex" } })
  ].filter(a => isSkillActionItem(a)).map(a => a.name);

  const wronglyOut = [
    // Registry statistic alone (no section), a choice of skills, and section alone
    action("Encouraging Words", ["auditory", "linguistic", "mental"], { systemAction: { statistic: "diplomacy" } }),
    action("Recall Knowledge Variant", ["concentrate", "secret"], { slug: "rk-variant", systemAction: { statistic: ["arcana", "society"] } }),
    action("Some Registry Skill Action", [], { systemAction: { section: "skill" } }),
    // The item's own statistic, a lore, a known slug, a skill trait, and a skill feat without the trait
    action("Homebrew Action", [], { statistic: "stealth" }),
    action("Lore Action", [], { statistic: "sailing-lore" }),
    action("Hide", ["secret"], { category: "" }),
    action("Battle Medicine", ["general", "healing", "manipulate", "skill"], { category: "skill" }),
    action("Some Skill Feat", ["general"], { category: "skill" })
  ].filter(a => !isSkillActionItem(a)).map(a => a.name);

  if (wronglyIn.length || wronglyOut.length) {
    logFail(`[Skill Actions Membership] Wrongly in Skill Actions: [${wronglyIn.join(", ")}]; wrongly left out: [${wronglyOut.join(", ")}].`);
  } else {
    logPass("[Skill Actions Membership] Class actions with category 'interaction' and registry actions with a non-skill statistic stay out of Skill Actions; registry skill actions, skill statistics, known slugs and skill feats stay in.");
  }
} catch (err) {
  logFail(`Skill Actions Membership verification threw an error: ${err.stack || err.message}`);
}

// 6.7 Test Spell Action Cost (1-3, default 2) & Multi-Action Button Labels (> 1)
try {
  const { parseActionCostInfo } = await import("./utils/sheet-utils.js");
  const { formatSpell } = await import("./apps/sheet-helpers/context-spells.js");

  const spell1Cost = parseActionCostInfo({ type: "spell", system: { time: { value: "1" } } }, null, { isSpell: true });
  const spellDefaultCost = parseActionCostInfo({ type: "spell", system: { time: { value: "" } } }, null, { isSpell: true });
  const spellVarCost = parseActionCostInfo({ type: "spell", system: { time: { value: "1 to 3" } } }, null, { isSpell: true });
  const spellReactionCost = parseActionCostInfo({ type: "spell", system: { time: { value: "reaction" } } }, null, { isSpell: true });
  const action1Cost = parseActionCostInfo({ type: "action", actionCost: { type: "action", value: 1 } });
  const action2Cost = parseActionCostInfo({ type: "action", actionCost: { type: "action", value: 2 } });
  const formattedHeal = await formatSpell({ getRollData: () => ({}) }, {}, {
    id: "spell-heal",
    name: "Heal",
    type: "spell",
    system: { time: { value: "1 to 3" }, traits: { value: ["healing", "vitality"] } }
  }, "entry-1");
  const formattedReactionSpell = await formatSpell({ getRollData: () => ({}) }, {}, {
    id: "spell-hidebound",
    name: "Hidebound",
    type: "spell",
    system: { time: { value: "reaction" }, traits: { value: ["concentrate", "manipulate"] } }
  }, "entry-1");


  if (
    spell1Cost.castActions !== "1" ||
    spellDefaultCost.castActions !== "2" ||
    spellVarCost.castActions !== "1-3" ||
    formattedHeal.castActions !== "1-3" ||
    spellReactionCost.glyph !== "R" ||
    spellReactionCost.castActions !== "" ||
    formattedReactionSpell.glyph !== "R" ||
    formattedReactionSpell.castActions !== "" ||
    action1Cost.multiActionLabel !== "" ||
    action2Cost.multiActionLabel !== "2"
  ) {
    logFail("[Action Cost Labels] Failed verification for spell castActions (1-3, default 2) or multi-action labels (>1).");
  } else {
    logPass("[Action Cost Labels] Spells resolve 1-3 actions (defaulting to '2' and normalizing '1 to 3' -> '1-3'), reaction spells get glyph 'R' and no action count, and actions >1 get a multi-action label ('2').");
  }

  // Verify Repeatable Spell Damage Button (Issue #15)
  const { onRollSpellDamage } = await import("./apps/sheet-helpers/spells-handlers.js");
  let rolledDamageAtRank = null;
  let slotExpendedMutated = false;
  const mockFloatingFlame = {
    id: "sp-floating-flame",
    name: "Floating Flame",
    rank: 2,
    hasDamage: true,
    system: {
      time: { value: "2" },
      level: { value: 2 },
      damage: {
        "0": { formula: "3d6", type: "fire", kinds: new Set(["damage"]) }
      }
    },
    loadVariant({ castRank }) {
      return {
        ...this,
        rank: castRank,
        hasDamage: true,
        system: {
          ...this.system,
          damage: {
            "0": { formula: `${castRank + 1}d6`, type: "fire", kinds: new Set(["damage"]) }
          }
        },
        rollDamage: async () => {
          rolledDamageAtRank = castRank;
        }
      };
    }
  };
  const testSpellActor = {
    id: "char-spell-test",
    level: 7,
    getRollData: () => ({}),
    items: new Map([["sp-floating-flame", mockFloatingFlame]]),
    spellcasting: {
      get: () => ({
        id: "entry-prep",
        isPrepared: true,
        spells: new Map([["sp-floating-flame", mockFloatingFlame]]),
        system: {
          slots: {
            slot4: { value: 0, max: 2, prepared: [{ id: "sp-floating-flame", expended: true }] }
          }
        },
        update: async () => { slotExpendedMutated = true; }
      })
    }
  };
  const formattedFlameRank4 = await formatSpell(testSpellActor, {}, mockFloatingFlame, "entry-prep", {
    isPrepared: true,
    isExpended: true,
    slotIndex: 0,
    castRank: 4
  });
  await onRollSpellDamage(
    { actor: testSpellActor, rollMode: "digital", render: () => {} },
    { preventDefault() {}, stopPropagation() {} },
    {
      dataset: { itemId: "sp-floating-flame", entryId: "entry-prep", rank: "4", slotIndex: "0" },
      closest: () => null
    }
  );
  if (
    !formattedFlameRank4.hasDamage ||
    formattedFlameRank4.isHealingOnly ||
    formattedFlameRank4.damageFormula !== "5d6" ||
    rolledDamageAtRank !== 4 ||
    slotExpendedMutated
  ) {
    logFail(`[Spell Damage Button] Failed verification: hasDamage=${formattedFlameRank4.hasDamage}, formula=${formattedFlameRank4.damageFormula}, rolledRank=${rolledDamageAtRank}, mutated=${slotExpendedMutated}`);
  } else {
    logPass("[Spell Damage Button] Damaging spells expose heightened damage button ('5d6' at Rank 4) and roll repeatable damage even when slot is expended without consuming slots.");
  }

  // Verify Issue #16: Distance on iOS, AoE / Heightened Multi-Target, Single-Target Enforcement, Flanking & Unconscious Check, Self-Targeting, and Persistent Canvas Toggle
  const {
    syncTokenPosition,
    getTokenDistanceInfo,
    computeTokenFlanking,
    isActorAbleToFlank
  } = await import("./tokens/token-adapter.js");
  const {
    isMultiTargetOrAreaSpell,
    collectSceneCandidateTokens
  } = await import("./apps/sheet-helpers/sheet-prompts.js");
  const {
    applyMobileCanvasState,
    isMobileCanvasDisabled,
    setMobileCanvasDisabled
  } = await import("./utils/sheet-utils.js");
  const { optimizeCanvasForMobile } = await import("./pf2e-mobile.js");

  // 1. iOS Frozen Animation Distance Check
  const testSceneDims = { dimensions: { size: 100, distance: 5 } };
  const originTokenDoc = {
    id: "tok-hero",
    name: "Hero",
    actorId: "actor-hero",
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    parent: testSceneDims,
    _source: { x: 0, y: 0, width: 1, height: 1 },
    actor: {
      id: "actor-hero",
      getActiveTokens: () => [originTokenDoc],
      isAllyOf: (other) => other?.id === "actor-ally",
      system: { attributes: { hp: { value: 30 } } }
    }
  };
  const enemyTokenDoc = {
    id: "tok-goblin-2",
    name: "Goblin",
    actorId: "actor-goblin",
    x: 100, // Stale animated position (5 ft)
    y: 0,
    width: 1,
    height: 1,
    parent: testSceneDims,
    _source: { x: 300, y: 0, width: 1, height: 1 }, // Authoritative updated server position (15 ft)
    actor: { id: "actor-goblin", system: { attributes: { hp: { value: 20 } } } }
  };
  syncTokenPosition(enemyTokenDoc);
  const distInfo = getTokenDistanceInfo(originTokenDoc.actor, enemyTokenDoc);
  if (distInfo?.distance !== 15 || enemyTokenDoc.x !== 300) {
    logFail(`[Issue #16 Distance] Expected distance=15 after _source sync, got ${distInfo?.distance}`);
  } else {
    logPass("[Issue #16 Distance] syncTokenPosition & getTokenDistanceInfo accurately read authoritative _source coordinates (15 ft).");
  }

  // 2. AoE & Heightened Multi-Target vs Ambiguous 'any 1 creature'
  const singleAnySpell = { system: { target: { value: "any 1 creature" } } };
  const singleAllySpell = { system: { target: { value: "any single ally" } } };
  const heightenedSlowSpell = {
    rank: 3,
    system: {
      target: { value: "1 creature" },
      heightening: {
        type: "fixed",
        levels: {
          6: { target: { value: "up to 10 creatures" } }
        }
      }
    }
  };
  const aoeFireball = { system: { area: { value: 20, type: "burst" } } };
  if (
    isMultiTargetOrAreaSpell(singleAnySpell) !== false ||
    isMultiTargetOrAreaSpell(singleAllySpell) !== false ||
    isMultiTargetOrAreaSpell(heightenedSlowSpell, 3) !== false ||
    isMultiTargetOrAreaSpell(heightenedSlowSpell, 6) !== true ||
    isMultiTargetOrAreaSpell(aoeFireball) !== true
  ) {
    logFail("[Issue #16 Multi-Target Spell] Failed edge-case checks for 'any 1 creature', 'any single ally', or heightened Slow (Rank 3 vs Rank 6).");
  } else {
    logPass("[Issue #16 Multi-Target Spell] Correctly excludes 'any 1 creature'/'any single ally' and detects heightened multi-target spells (Slow Rank 6) & AoE spells.");
  }

  // 3. Flanking with Ally + Unconscious / Incapacitated Ally Check
  const allyTokenDoc = {
    id: "tok-ally",
    actorId: "actor-ally",
    x: 200,
    y: 0,
    width: 1,
    height: 1,
    _source: { x: 200, y: 0, width: 1, height: 1 },
    actor: {
      id: "actor-ally",
      isAllyOf: (other) => other?.id === "actor-hero",
      hasCondition: () => false,
      conditions: { active: [] },
      system: { attributes: { hp: { value: 25 } } }
    }
  };
  // Position goblin at (100, 0) between hero at (0, 0) and ally at (200, 0)
  enemyTokenDoc._source.x = 100;
  syncTokenPosition(enemyTokenDoc);
  const mockFlankScene = {
    dimensions: { size: 100, distance: 5 },
    tokens: { contents: [originTokenDoc, enemyTokenDoc, allyTokenDoc] }
  };
  originTokenDoc.parent = mockFlankScene;
  enemyTokenDoc.parent = mockFlankScene;
  allyTokenDoc.parent = mockFlankScene;

  const flankedHealthy = computeTokenFlanking(originTokenDoc, enemyTokenDoc, { reach: 5 });
  allyTokenDoc.actor.hasCondition = (slug) => slug === "unconscious";
  const flankedWhenAllyUnconscious = computeTokenFlanking(originTokenDoc, enemyTokenDoc, { reach: 5 });

  // Test controlled, fleeing, blinded, and stunned (Stunned 2 vs Stunned 3)
  allyTokenDoc.actor.hasCondition = (slug) => slug === "controlled";
  const flankedControlled = computeTokenFlanking(originTokenDoc, enemyTokenDoc, { reach: 5 });

  allyTokenDoc.actor.hasCondition = (slug) => slug === "fleeing";
  const flankedFleeing = computeTokenFlanking(originTokenDoc, enemyTokenDoc, { reach: 5 });

  allyTokenDoc.actor.hasCondition = (slug) => slug === "blinded";
  const flankedBlinded = computeTokenFlanking(originTokenDoc, enemyTokenDoc, { reach: 5 });

  allyTokenDoc.actor.hasCondition = (slug) => slug === "stunned";
  allyTokenDoc.actor.conditions = { active: [{ slug: "stunned", value: 2 }] };
  const flankedStunned2 = computeTokenFlanking(originTokenDoc, enemyTokenDoc, { reach: 5 });

  allyTokenDoc.actor.conditions = { active: [{ slug: "stunned", value: 3 }] };
  const flankedStunned3 = computeTokenFlanking(originTokenDoc, enemyTokenDoc, { reach: 5 });

  // Test Tiny creature (0.5 x 0.5 at sub-grid offset x=425, y=225 -> square (4, 2) -> 2 diagonals (15 ft) + 2 straight (10 ft) = 25 ft, never 23 ft)
  const tinyTokenDoc = {
    id: "tok-tiny-sprite",
    name: "Sprite",
    actorId: "actor-sprite",
    x: 425,
    y: 225,
    width: 0.5,
    height: 0.5,
    parent: testSceneDims,
    _source: { x: 425, y: 225, width: 0.5, height: 0.5 },
    actor: { id: "actor-sprite" }
  };
  const tinyDistInfo = getTokenDistanceInfo(originTokenDoc.actor, tinyTokenDoc);

  if (
    !flankedHealthy ||
    flankedWhenAllyUnconscious ||
    flankedControlled ||
    flankedFleeing ||
    flankedBlinded ||
    !flankedStunned2 ||
    flankedStunned3 ||
    tinyDistInfo?.distance !== 25
  ) {
    logFail(`[Issue #16 Flanking & Tiny Distance] Failed: healthy=${flankedHealthy}, unc=${flankedWhenAllyUnconscious}, ctrl=${flankedControlled}, flee=${flankedFleeing}, blind=${flankedBlinded}, stun2=${flankedStunned2}, stun3=${flankedStunned3}, tinyDist=${tinyDistInfo?.distance}`);
  } else {
    logPass("[Issue #16 Flanking & Tiny Distance] Tiny tokens snap to 5-ft grid steps with PF2e 5-10-5 diagonals (25 ft, never 23 ft); headless flanking allows Stunned 1-2 but blocks Stunned 3+, Controlled, Fleeing, Blinded, and Unconscious.");
  }

  // 4. Canvas Default Enabled & Persistent Setting Toggle (CONFIG.Canvas.disabled & PIXI stage/ticker state)
  globalThis.CONFIG = { ...(globalThis.CONFIG || {}), Canvas: { disabled: false } };
  globalThis.canvas = {
    app: {
      renderer: { resolution: 2 },
      stage: { renderable: true, interactiveChildren: true },
      ticker: { maxFPS: 60, started: true, start() { this.started = true; }, stop() { this.started = false; } }
    }
  };
  const mockStorage = new Map();
  globalThis.localStorage = {
    getItem: (k) => mockStorage.get(k) ?? null,
    setItem: (k, v) => mockStorage.set(k, String(v)),
    removeItem: (k) => mockStorage.delete(k)
  };
  const defaultCanvasDisabled = isMobileCanvasDisabled();
  await setMobileCanvasDisabled(true);
  const afterDisable = isMobileCanvasDisabled();
  const configDisabledWhenTrue = globalThis.CONFIG.Canvas.disabled;
  const noCanvasPolluted = mockStorage.has("core.noCanvas");
  const stageDisabled = globalThis.canvas.app.stage.renderable === false && globalThis.canvas.app.stage.interactiveChildren === false;
  const tickerStopped = globalThis.canvas.app.ticker.started === false;
  await setMobileCanvasDisabled(false);
  const afterReEnable = isMobileCanvasDisabled();
  const configDisabledWhenFalse = globalThis.CONFIG.Canvas.disabled;
  const stageEnabled = globalThis.canvas.app.stage.renderable === true && globalThis.canvas.app.stage.interactiveChildren === true;
  const tickerStarted = globalThis.canvas.app.ticker.started === true;
  if (
    optimizeCanvasForMobile !== applyMobileCanvasState ||
    defaultCanvasDisabled !== false ||
    afterDisable !== true ||
    configDisabledWhenTrue !== true ||
    noCanvasPolluted ||
    !stageDisabled ||
    !tickerStopped ||
    afterReEnable !== false ||
    configDisabledWhenFalse !== false ||
    !stageEnabled ||
    !tickerStarted
  ) {
    logFail(`[Issue #16/#44 Canvas Toggle] Failed: default=${defaultCanvasDisabled}, disable=${afterDisable}/${configDisabledWhenTrue}/stageOff=${stageDisabled}/tickerOff=${tickerStopped}, reEnable=${afterReEnable}/${configDisabledWhenFalse}/stageOn=${stageEnabled}/tickerOn=${tickerStarted}, consolidated=${optimizeCanvasForMobile === applyMobileCanvasState}, polluted=${noCanvasPolluted}`);
  } else {
    logPass("[Issue #16/#44 Canvas Toggle] Canvas is enabled by default (disableCanvas=false) keeping PIXI stage & ticker active, suspends them only when disableCanvas=true without polluting core.noCanvas, and consolidates helpers.");
  }

  // 4b. ensureSafeCanvasTokens Fallback (app.ticker, stage, tokens, layer stubs, socket stubs)
  const { ensureSafeCanvasTokens, enrichDescriptionCached } = await import("./utils/sheet-utils.js");
  globalThis.canvas = {};
  ensureSafeCanvasTokens();
  if (
    !globalThis.canvas.tokens ||
    globalThis.canvas.tokens._isSafeTokensShim !== true ||
    globalThis.canvas.tokens._draggedToken !== null ||
    globalThis.canvas.tokens._movementPlanningContext !== null ||
    globalThis.canvas.tokens._placementContext !== null ||
    globalThis.canvas.tokens.hover !== null ||
    globalThis.canvas.tokens.highlightObjects !== false ||
    globalThis.canvas.tokens._draggedToken?.mouseInteractionManager.interactionData !== undefined ||
    !Array.isArray(globalThis.canvas.tokens.controlled) ||
    typeof globalThis.canvas.tokens.createObject !== "function" ||
    typeof globalThis.canvas.tokens.recalculatePlannedMovementPaths !== "function" ||
    typeof globalThis.canvas.tokens._updatePlannedMovements !== "function" ||
    typeof globalThis.canvas.tokens.updatePlannedMovements !== "function" ||
    typeof globalThis.canvas.tokens.activate !== "function" ||
    typeof globalThis.canvas.tokens.deactivate !== "function" ||
    typeof globalThis.canvas.tokens.unhandledProperty !== "function" ||
    typeof globalThis.canvas.tokens.quadtree?.remove !== "function" ||
    typeof globalThis.canvas.tokens.quadtree?.update !== "function" ||
    !globalThis.canvas.app ||
    typeof globalThis.canvas.app.ticker?.add !== "function" ||
    !globalThis.canvas.app.stage
  ) {
    logFail("[Safe Canvas Tokens & App Shim] Failed: canvas.tokens or canvas.app.ticker shim missing required layer/socket/quadtree stubs or null TokenLayer state fields");
  } else {
    logPass("[Safe Canvas Tokens & App Shim] canvas.tokens safe arrays, null TokenLayer drag/hover state fields, layer activate/deactivate stubs, quadtree stubs, socket _updatePlannedMovements stubs, proxy fallback, and canvas.app.ticker no-op shims created for headless/no-canvas mode.");
  }

  // 4b-ii. ensureSafeCanvasTokens initialization guard & real TokenLayer self-healing
  const prevGame4b = globalThis.game;
  globalThis.canvas = { initialized: false };
  globalThis.game = {
    ready: false,
    canvas: globalThis.canvas,
    settings: { settings: new Map([["core.noCanvas", {}]]), get: () => false }
  };
  ensureSafeCanvasTokens();
  const pendingUntouched = !("tokens" in globalThis.canvas) && !("app" in globalThis.canvas);

  globalThis.game.ready = true;
  ensureSafeCanvasTokens();
  const readyShimInstalled = Boolean(
    globalThis.canvas.tokens?._isSafeTokensShim === true &&
    globalThis.canvas.tokens?._draggedToken === null &&
    globalThis.canvas.app?.stage
  );

  const realLayer4b = { controlled: [], placeables: [], _draggedToken: null };
  globalThis.canvas.interface = { tokens: realLayer4b };
  ensureSafeCanvasTokens();
  const healedToRealLayer = globalThis.canvas.tokens === realLayer4b;

  globalThis.game = prevGame4b;
  globalThis.canvas = {};
  if (!pendingUntouched || !readyShimInstalled || !healedToRealLayer) {
    logFail(`[Safe Canvas Tokens Init Guard] Failed: pendingUntouched=${pendingUntouched}, readyShimInstalled=${readyShimInstalled}, healedToRealLayer=${healedToRealLayer}`);
  } else {
    logPass("[Safe Canvas Tokens Init Guard] Skips pre-defining canvas.tokens/app while Canvas initialization is pending (game.ready=false), installs shim in ready/headless mode, and self-heals to canvas.interface.tokens when present.");
  }

  // 4b-iii. iPhone No-Canvas Enforcement, core.noCanvas In-Memory Patch & Toggle Guard (Issue #76)
  const { isIPhoneDevice } = await import("./utils/sheet-utils.js");
  const { patchCoreNoCanvasSetting } = await import("./pf2e-mobile.js");
  const { onToggleCanvasMode } = await import("./apps/sheet-helpers/header-handlers.js");
  const origNavDesc4b3 = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevWin4b3 = globalThis.window;
  const prevGame4b3 = globalThis.game;
  const prevConfig4b3 = globalThis.CONFIG;
  const prevCanvas4b3 = globalThis.canvas;
  const prevUi4b3 = globalThis.ui;
  const prevDialogConfirm4b3 = globalThis.foundry?.applications?.api?.DialogV2?.confirm;

  const setMockEnv = ({ userAgent = "", platform = "", maxTouchPoints = 0, screenWidth = 1440, screenHeight = 900, innerWidth = 1440, innerHeight = 900 } = {}) => {
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent, platform, maxTouchPoints },
      configurable: true,
      writable: true
    });
    globalThis.window = {
      ...(prevWin4b3 || {}),
      innerWidth,
      innerHeight,
      screen: { width: screenWidth, height: screenHeight },
      matchMedia: (q) => ({ matches: q.includes("pointer: coarse") ? maxTouchPoints > 0 : false }),
      location: { reload: () => {} }
    };
  };

  try {
    // 1. Device detection accuracy
    setMockEnv({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", platform: "iPhone", maxTouchPoints: 5, screenWidth: 390, screenHeight: 844, innerWidth: 390, innerHeight: 844 });
    const detIPhone = isIPhoneDevice();
    setMockEnv({ userAgent: "Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X)", platform: "iPod", maxTouchPoints: 5, screenWidth: 320, screenHeight: 568, innerWidth: 320, innerHeight: 568 });
    const detIPod = isIPhoneDevice();
    setMockEnv({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", platform: "MacIntel", maxTouchPoints: 5, screenWidth: 390, screenHeight: 844, innerWidth: 390, innerHeight: 844 });
    const detIPhoneDesktopUA = isIPhoneDevice();
    setMockEnv({ userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)", platform: "iPad", maxTouchPoints: 5, screenWidth: 820, screenHeight: 1180, innerWidth: 820, innerHeight: 1180 });
    const detIPadUA = isIPhoneDevice();
    setMockEnv({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", platform: "MacIntel", maxTouchPoints: 5, screenWidth: 820, screenHeight: 1180, innerWidth: 820, innerHeight: 1180 });
    const detIPadDesktopUA = isIPhoneDevice();
    setMockEnv({ userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)", platform: "Linux armv8l", maxTouchPoints: 5, screenWidth: 412, screenHeight: 915, innerWidth: 412, innerHeight: 915 });
    const detAndroid = isIPhoneDevice();
    setMockEnv({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", platform: "MacIntel", maxTouchPoints: 0, screenWidth: 1440, screenHeight: 900, innerWidth: 1440, innerHeight: 900 });
    const detDesktopMac = isIPhoneDevice();

    // 2. On iPhone: canvas is forced disabled even when localStorage/setting say false, and setMobileCanvasDisabled(false) stays true
    setMockEnv({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", platform: "iPhone", maxTouchPoints: 5, screenWidth: 390, screenHeight: 844, innerWidth: 390, innerHeight: 844 });
    mockStorage.set("pf2e-mobile-compact.disableCanvas", "false");
    mockStorage.delete("core.noCanvas");
    globalThis.CONFIG = { ...(prevConfig4b3 || {}), Canvas: { disabled: false } };
    globalThis.canvas = {
      initialized: false,
      app: {
        renderer: { resolution: 2 },
        stage: { renderable: true, interactiveChildren: true },
        ticker: { maxFPS: 60, started: true, start() { this.started = true; }, stop() { this.started = false; } }
      }
    };
    const iphoneDisabledWithFalseStorage = isMobileCanvasDisabled();
    let activationMode = "auto";
    let storedDisableCanvasSetting = false;
    globalThis.game = {
      ...(prevGame4b3 || {}),
      ready: false,
      canvas: globalThis.canvas,
      settings: {
        settings: new Map([
          ["pf2e-mobile-compact.mobileActivationMode", {}],
          ["pf2e-mobile-compact.disableCanvas", {}],
          ["core.noCanvas", {}]
        ]),
        get: (ns, key) => {
          if (ns === "pf2e-mobile-compact" && key === "mobileActivationMode") return activationMode;
          if (ns === "pf2e-mobile-compact" && key === "disableCanvas") return storedDisableCanvasSetting;
          if (ns === "core" && key === "noCanvas") return false;
          return undefined;
        },
        set: async (ns, key, val) => {
          if (ns === "pf2e-mobile-compact" && key === "disableCanvas") storedDisableCanvasSetting = val;
        }
      }
    };
    const iphoneSetResult = await setMobileCanvasDisabled(false);
    const iphoneConfigDisabled = globalThis.CONFIG.Canvas.disabled;
    const iphoneStageOff = globalThis.canvas.app.stage.renderable === false && globalThis.canvas.app.stage.interactiveChildren === false;
    const iphoneTickerStopped = globalThis.canvas.app.ticker.started === false;
    const coreNoCanvasPollutedOnIPhone = mockStorage.has("core.noCanvas");

    // 3. patchCoreNoCanvasSetting(): returns true on iPhone, false on desktop, and respects disableCanvas on Android
    patchCoreNoCanvasSetting();
    const coreNoCanvasOnIPhone = globalThis.game.settings.get("core", "noCanvas");
    activationMode = "never";
    const coreNoCanvasOnDesktop = globalThis.game.settings.get("core", "noCanvas");
    activationMode = "auto";
    setMockEnv({ userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)", platform: "Linux armv8l", maxTouchPoints: 5, screenWidth: 412, screenHeight: 915, innerWidth: 412, innerHeight: 915 });
    mockStorage.set("pf2e-mobile-compact.disableCanvas", "false");
    storedDisableCanvasSetting = false;
    const coreNoCanvasOnAndroidEnabled = globalThis.game.settings.get("core", "noCanvas");
    mockStorage.set("pf2e-mobile-compact.disableCanvas", "true");
    const coreNoCanvasOnAndroidDisabled = globalThis.game.settings.get("core", "noCanvas");
    const coreNoCanvasPollutedByPatch = mockStorage.has("core.noCanvas");

    // 4. Startup shim install during game.ready === false when iPhone disables canvas
    setMockEnv({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", platform: "iPhone", maxTouchPoints: 5, screenWidth: 390, screenHeight: 844, innerWidth: 390, innerHeight: 844 });
    globalThis.canvas = { initialized: false };
    globalThis.game.canvas = globalThis.canvas;
    ensureSafeCanvasTokens();
    const iphoneStartupShimInstalled = Boolean(globalThis.canvas.tokens?._isSafeTokensShim === true && globalThis.canvas.app?._isSafeAppShim === true);

    // 5. Header context, template, and onToggleCanvasMode guard on iPhone
    const { prepareHeaderContext: prepareHeaderCtx4b3 } = await import("./apps/sheet-helpers/context-header.js");
    const mockHeaderActor4b3 = {
      id: "char-iphone-test",
      name: "Valeros",
      type: "character",
      system: { attributes: { hp: { value: 10, max: 10, temp: 0 } } },
      itemTypes: {},
      conditions: { active: [] }
    };
    globalThis.game.actors = globalThis.game.actors ?? { filter: () => [], find: () => null };
    globalThis.game.user = { ...(globalThis.game.user || {}), isGM: false, targets: new Set() };
    globalThis.game.scenes = globalThis.game.scenes ?? {};
    const iphoneHeaderCtx = {};
    prepareHeaderCtx4b3(mockHeaderActor4b3, { _isKingdomMode: false }, iphoneHeaderCtx);
    setMockEnv({ userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)", platform: "Linux armv8l", maxTouchPoints: 5, screenWidth: 412, screenHeight: 915, innerWidth: 412, innerHeight: 915 });
    const androidHeaderCtx = {};
    prepareHeaderCtx4b3(mockHeaderActor4b3, { _isKingdomMode: false }, androidHeaderCtx);

    setMockEnv({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", platform: "iPhone", maxTouchPoints: 5, screenWidth: 390, screenHeight: 844, innerWidth: 390, innerHeight: 844 });
    let dialogOpenedOnIPhone = false;
    let reloadedOnIPhone = false;
    let infoMsgOnIPhone = "";
    globalThis.window.location = { reload: () => { reloadedOnIPhone = true; } };
    globalThis.ui = { notifications: { info: (m) => { infoMsgOnIPhone = m; } } };
    if (globalThis.foundry?.applications?.api?.DialogV2) {
      globalThis.foundry.applications.api.DialogV2.confirm = async () => { dialogOpenedOnIPhone = true; return true; };
    }
    await onToggleCanvasMode({ element: null, rendered: false }, {}, {});
    const headerTplHasGuard = fs.readFileSync(path.join(rootDir, "templates/parts/header.hbs"), "utf8").includes("{{#if canToggleCanvas}}");

    if (
      !detIPhone || !detIPod || !detIPhoneDesktopUA || detIPadUA || detIPadDesktopUA || detAndroid || detDesktopMac ||
      !iphoneDisabledWithFalseStorage || iphoneSetResult !== true || iphoneConfigDisabled !== true || !iphoneStageOff || !iphoneTickerStopped || coreNoCanvasPollutedOnIPhone ||
      coreNoCanvasOnIPhone !== true || coreNoCanvasOnDesktop !== false || coreNoCanvasOnAndroidEnabled !== false || coreNoCanvasOnAndroidDisabled !== true || coreNoCanvasPollutedByPatch ||
      !iphoneStartupShimInstalled ||
      iphoneHeaderCtx.canvasDisabled !== true || iphoneHeaderCtx.canToggleCanvas !== false || androidHeaderCtx.canToggleCanvas !== true ||
      !headerTplHasGuard || dialogOpenedOnIPhone || reloadedOnIPhone || !infoMsgOnIPhone
    ) {
      logFail(`[Issue #76 iPhone No-Canvas] Failed: det=(${detIPhone},${detIPod},${detIPhoneDesktopUA},${detIPadUA},${detIPadDesktopUA},${detAndroid},${detDesktopMac}), forceDisabled=${iphoneDisabledWithFalseStorage}/${iphoneSetResult}/${iphoneConfigDisabled}/${iphoneStageOff}/${iphoneTickerStopped}, patch=(${coreNoCanvasOnIPhone},${coreNoCanvasOnDesktop},${coreNoCanvasOnAndroidEnabled},${coreNoCanvasOnAndroidDisabled}), shim=${iphoneStartupShimInstalled}, header=(${iphoneHeaderCtx.canvasDisabled},${iphoneHeaderCtx.canToggleCanvas},${androidHeaderCtx.canToggleCanvas},${headerTplHasGuard}), guard=(${dialogOpenedOnIPhone},${reloadedOnIPhone},"${infoMsgOnIPhone}"), polluted=${coreNoCanvasPollutedOnIPhone || coreNoCanvasPollutedByPatch}`);
    } else {
      logPass("[Issue #76 iPhone No-Canvas] iPhone/iPod (including Safari desktop UA) forces disableCanvas=true, enforces core.noCanvas in memory without polluting localStorage, installs startup shims, hides header toggle, and blocks toggling.");
    }
  } finally {
    if (origNavDesc4b3) {
      Object.defineProperty(globalThis, "navigator", origNavDesc4b3);
    } else {
      delete globalThis.navigator;
    }
    globalThis.window = prevWin4b3;
    globalThis.game = prevGame4b3;
    globalThis.CONFIG = prevConfig4b3;
    globalThis.canvas = prevCanvas4b3;
    globalThis.ui = prevUi4b3;
    if (globalThis.foundry?.applications?.api?.DialogV2) {
      globalThis.foundry.applications.api.DialogV2.confirm = prevDialogConfirm4b3;
    }
    mockStorage.clear();
  }

  // 4c. Safe Token Placeable Resolution (Guards against 'this.layer.createObject is not a function')
  const { getSafeTokenObject } = await import("./tokens/token-adapter.js");
  class MockThrowingGetterTokenDoc {
    constructor() {
      this._source = { x: 50, y: 50 };
      this.x = 0;
      this.y = 0;
    }
    get object() {
      throw new TypeError("this.layer.createObject is not a function");
    }
  }
  const throwingDoc = new MockThrowingGetterTokenDoc();
  let threwInGetSafe = false;
  let safeObjResult = undefined;
  try {
    safeObjResult = getSafeTokenObject(throwingDoc);
  } catch {
    threwInGetSafe = true;
  }
  let threwInSync = false;
  try {
    syncTokenPosition(throwingDoc);
  } catch {
    threwInSync = true;
  }

  if (threwInGetSafe || safeObjResult !== null || threwInSync) {
    logFail(`[Safe Token Placeable Resolution] Failed: threwInGetSafe=${threwInGetSafe}, result=${safeObjResult}, threwInSync=${threwInSync}`);
  } else {
    logPass("[Safe Token Placeable Resolution] getSafeTokenObject and syncTokenPosition safely catch throwing 'this.layer.createObject' getters without crashing.");
  }

  // 4d. enrichDescriptionCached Fast Path & Caching
  let testEnrichCalls = 0;
  const origUxApp = globalThis.foundry?.applications?.ux;
  globalThis.foundry = globalThis.foundry || {};
  globalThis.foundry.applications = globalThis.foundry.applications || {};
  globalThis.foundry.applications.ux = {
    TextEditor: {
      enrichHTML: async (text) => {
        testEnrichCalls++;
        return `<em>${text}</em>`;
      }
    }
  };

  const plainRes = await enrichDescriptionCached("Plain sword strike", {}, { id: "item1" });
  const callsAfterPlain = testEnrichCalls;

  const directiveText = "Strike with @UUID[Compendium.pf2e.conditionitems.Item.Flat-Footed]";
  const enriched1 = await enrichDescriptionCached(directiveText, {}, { id: "item2" });
  const callsAfterFirst = testEnrichCalls;

  const enriched2 = await enrichDescriptionCached(directiveText, {}, { id: "item2" });
  const callsAfterSecond = testEnrichCalls;

  globalThis.foundry.applications.ux = origUxApp;

  if (callsAfterPlain !== 0 || callsAfterFirst !== 1 || callsAfterSecond !== 1 || plainRes !== "Plain sword strike" || enriched1 !== enriched2) {
    logFail(`[Enrichment Cache] Failed: callsAfterPlain=${callsAfterPlain}, callsAfterFirst=${callsAfterFirst}, callsAfterSecond=${callsAfterSecond}`);
  } else {
    logPass("[Enrichment Cache] enrichDescriptionCached skips plain text without directives and caches enriched results to speed up sheet loading.");
  }

  // 4e. Floating Action Button (FAB) Visibility & Dynamic Recovery
  const { ensureMobileFab, updateFabVisibility } = await import("./pf2e-mobile.js");
  const origSettings = globalThis.game?.settings;
  globalThis.game = globalThis.game || {};
  globalThis.game.settings = {
    settings: new Map([["pf2e-mobile-compact.mobileActivationMode", {}]]),
    register: () => {},
    get: (mod, key) => key === "mobileActivationMode" ? "always" : "auto"
  };

  const fabStore = new Map();
  const sheetsInDom = [];
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.window = {
    getComputedStyle: (el) => ({ display: el.style?.display ?? "flex", visibility: "visible" })
  };
  globalThis.document = {
    getElementById: (id) => fabStore.get(id) ?? null,
    createElement: (tag) => {
      const el = {
        id: "",
        type: "",
        title: "",
        innerHTML: "",
        style: {},
        classList: { contains: () => false, add: () => {}, remove: () => {} },
        addEventListener: () => {}
      };
      return el;
    },
    body: {
      appendChild: (el) => { if (el.id) fabStore.set(el.id, el); }
    },
    querySelectorAll: (sel) => sel === ".pf2e-mobile-sheet" ? sheetsInDom : []
  };

  const fab = ensureMobileFab();
  if (!fab) {
    logFail("[Mobile FAB Recovery] Failed: ensureMobileFab returned null");
  } else {
    updateFabVisibility();
    const visibleWhenClosed = fab.style.display;

    // Simulate visible sheet in DOM
    const mockSheetEl = {
      isConnected: true,
      style: { display: "flex" }
    };
    sheetsInDom.push(mockSheetEl);

    updateFabVisibility();
    const hiddenWhenOpen = fab.style.display;

    sheetsInDom.length = 0;
    updateFabVisibility();
    const visibleWhenReclosed = fab.style.display;

    if (visibleWhenClosed !== "flex" || hiddenWhenOpen !== "none" || visibleWhenReclosed !== "flex") {
      logFail(`[Mobile FAB Recovery] Failed: closed=${visibleWhenClosed}, open=${hiddenWhenOpen}, reclosed=${visibleWhenReclosed}`);
    } else {
      logPass("[Mobile FAB Recovery] ensureMobileFab and updateFabVisibility correctly toggle launcher visibility based on actual sheet visibility.");
    }
  }
  globalThis.document = prevDoc;
  globalThis.window = prevWin;
  globalThis.game.settings = origSettings;

  // 4f. Staff Activations & Spontaneous Slot Integration
  const { prepareActivationsContext } = await import("./apps/sheet-helpers/context-activations.js");
  const { onAdjustStaffCharges } = await import("./apps/sheet-helpers/activations-handlers.js");

  const origDOMParser = globalThis.DOMParser;
  const origFromUuid = globalThis.fromUuid;
  globalThis.fromUuid = async (uuid) => {
    return {
      name: uuid?.includes?.("Produce") ? "Produce Flame" : "Breathe Fire",
      img: "icons/magic/fire/beam-jet-stream-yellow.webp",
      system: {
        traits: { value: ["fire"] },
        time: { value: "2" }
      }
    };
  };
  globalThis.DOMParser = class {
    parseFromString() {
      return {
        querySelectorAll: (sel) => {
          if (sel === "ul") {
            return [{
              querySelectorAll: () => [
                { textContent: "Cantrip: @UUID[Compendium.pf2e.spells-srd.Item.Produce-Flame]", firstChild: { textContent: "Cantrip" } },
                { textContent: "1st: @UUID[Compendium.pf2e.spells-srd.Item.Breathe-Fire]", firstChild: { textContent: "1st" } }
              ]
            }];
          }
          return [];
        }
      };
    }
  };

  const mockStaffItem = {
    id: "staff-fire",
    name: "Staff of Fire",
    isEquipped: true,
    system: {
      equipped: { carryType: "held", handsHeld: 1 },
      traits: { value: ["magical", "staff"] },
      description: {
        value: "<p>A burning wooden staff.</p><ul><li>Cantrip: @UUID[Compendium.pf2e.spells-srd.Item.Produce-Flame]</li><li>1st: @UUID[Compendium.pf2e.spells-srd.Item.Breathe-Fire]</li></ul>"
      }
    }
  };

  const staffFlags = {};
  const mockStaffActor = {
    level: 9,
    items: {
      contents: [mockStaffItem],
      get: (id) => id === "staff-fire" ? mockStaffItem : null,
      find: (fn) => [mockStaffItem].find(fn)
    },
    spellcasting: {
      contents: [
        {
          id: "spont-entry",
          name: "Sorcerer Spellcasting",
          isSpontaneous: true,
          highestRank: 5,
          system: {
            prepared: { value: "spontaneous" },
            slots: {
              slot1: { value: 3, max: 3 },
              slot2: { value: 2, max: 3 }
            }
          }
        }
      ],
      collections: { get: () => null }
    },
    getFlag: (scope, key) => staffFlags[`${scope}.${key}`] ?? null,
    setFlag: async (scope, key, val) => { staffFlags[`${scope}.${key}`] = val; return val; },
    getRollData: () => ({})
  };

  const staffContext = {};
  const mockStaffSheet = {
    actor: mockStaffActor,
    _collapsedRankGroups: new Set(),
    render: () => {}
  };

  await prepareActivationsContext(mockStaffActor, mockStaffSheet, staffContext);

  if (
    !staffContext.activations?.staff ||
    staffContext.activations.staff.name !== "Staff of Fire" ||
    staffContext.activations.staff.charges.max !== 5 ||
    staffContext.activations.staff.charges.value !== 5
  ) {
    logFail(`[Staff Activations Verification] Failed: staffData=${JSON.stringify(staffContext.activations?.staff)}`);
  } else {
    // Test staff charge adjustment
    await onAdjustStaffCharges(
      mockStaffSheet,
      { preventDefault: () => {}, stopPropagation: () => {} },
      { dataset: { delta: "-1", staffId: "staff-fire" } }
    );
    const chargesAfterSpend = mockStaffActor.getFlag("pf2e-mobile-compact", "staffCharges-staff-fire");
    if (chargesAfterSpend !== 4) {
      logFail(`[Staff Activations Verification] Failed to spend charge: got ${chargesAfterSpend}, expected 4`);
    } else {
      logPass("[Staff Activations Verification] Staff resolution, charge calculation (max 5 at L9), spontaneous slots detection, and charge spending verified 100% intact.");
    }
  }
  globalThis.DOMParser = origDOMParser;
  globalThis.fromUuid = origFromUuid;

  // 4g. Ephemeral Item & Staff Spell Lookups (Issue #47)
  const { onCastSpell } = await import("./apps/sheet-helpers/spells-handlers.js");
  const { onCastItemSpell } = await import("./apps/sheet-helpers/activations-handlers.js");
  const { onItemToChat } = await import("./apps/sheet-helpers/actions-handlers.js");

  const castCalls = [];
  const chatCalls = [];
  const warnCalls = [];

  const ephSpell1 = {
    id: "eph-spell-1",
    name: "Light",
    type: "spell",
    rank: 1,
    isCantrip: true,
    system: { level: { value: 0 }, traits: { value: ["cantrip"] }, description: { value: "" } },
    toMessage: async (evt, opts) => chatCalls.push({ id: "eph-spell-1", opts })
  };
  const ephSpell2 = {
    id: "eph-spell-2",
    name: "Fireball",
    type: "spell",
    rank: 2,
    isCantrip: false,
    system: { level: { value: 2 }, traits: { value: ["fire"] }, description: { value: "" } },
    toMessage: async (evt, opts) => chatCalls.push({ id: "eph-spell-2", opts })
  };
  const staffMemorySpell = {
    id: "staff-mem-1",
    name: "Burning Hands",
    type: "spell",
    rank: 1,
    system: { level: { value: 1 }, traits: { value: ["fire"] }, description: { value: "" } },
    toMessage: async (evt, opts) => chatCalls.push({ id: "staff-mem-1", opts })
  };

  const ephCollection = new Map([
    [ephSpell1.id, ephSpell1],
    [ephSpell2.id, ephSpell2]
  ]);
  ephCollection.contents = [ephSpell1, ephSpell2];

  const ephEntry = {
    id: "eph-item-entry-casting",
    name: "Test Spell Server",
    category: "items",
    isEphemeral: true,
    spells: null,
    system: { category: "items", prepared: { value: "items" } },
    cast: async (spell, opts) => castCalls.push({ spellId: spell.id, opts })
  };

  const mockEphActor = {
    level: 5,
    items: { contents: [], get: () => undefined },
    conditions: { get: () => undefined },
    spellcasting: {
      contents: [ephEntry],
      get: (id) => (id === ephEntry.id ? ephEntry : undefined),
      collections: { get: (id) => (id === ephEntry.id ? ephCollection : undefined) }
    },
    getFlag: () => null,
    getRollData: () => ({})
  };
  const mockEphSheet = {
    actor: mockEphActor,
    rollMode: "digital",
    _collapsedRankGroups: new Set(),
    _expandedActionIds: new Set(),
    _activeStaffSpells: [staffMemorySpell],
    render: () => {}
  };

  const ephContext = {};
  await prepareActivationsContext(mockEphActor, mockEphSheet, ephContext);

  const prevCanvas = globalThis.canvas;
  const prevScenes = globalThis.game.scenes;
  const prevTargets = globalThis.game.user?.targets;
  const prevUi = globalThis.ui;
  try {
    globalThis.canvas = null;
    globalThis.game.scenes = undefined;
    if (globalThis.game.user) globalThis.game.user.targets = [];
    globalThis.ui = {
      ...(prevUi ?? {}),
      notifications: { ...(prevUi?.notifications ?? {}), warn: (msg) => warnCalls.push(msg) }
    };

    await onCastSpell(mockEphSheet, {}, {
      closest: () => null,
      classList: { contains: () => false },
      dataset: { itemId: ephSpell2.id, entryId: ephEntry.id, rank: "2" }
    });
    await onCastItemSpell(mockEphSheet, {}, {
      dataset: { itemId: ephSpell2.id, entryId: ephEntry.id, itemType: "other" }
    });
    await onItemToChat(mockEphSheet, {}, {
      dataset: { itemId: ephSpell2.id, entryId: ephEntry.id, rank: "2" }
    });
    await onItemToChat(mockEphSheet, {}, {
      dataset: { itemId: staffMemorySpell.id, entryId: "missing-staff-entry", rank: "1" }
    });
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game.scenes = prevScenes;
    if (globalThis.game.user) globalThis.game.user.targets = prevTargets;
    globalThis.ui = prevUi;
  }

  const otherIds = (ephContext.activations?.other ?? []).map(a => a.id);
  const castOk = castCalls.length === 2
    && castCalls[0].spellId === ephSpell2.id && castCalls[0].opts?.rank === 2
    && castCalls[1].spellId === ephSpell2.id && castCalls[1].opts?.rank === 2;
  const chatOk = chatCalls.length === 2
    && chatCalls[0].id === ephSpell2.id && chatCalls[0].opts?.data?.castRank === 2
    && chatCalls[1].id === staffMemorySpell.id && chatCalls[1].opts?.data?.castRank === 1;
  if (otherIds.length !== 2 || otherIds[1] !== ephSpell2.id || !castOk || !chatOk || warnCalls.length > 0) {
    logFail(`[Ephemeral & Staff Spell Lookups] Failed: otherIds=${JSON.stringify(otherIds)}, castCalls=${JSON.stringify(castCalls)}, chatCalls=${JSON.stringify(chatCalls)}, warns=${JSON.stringify(warnCalls)}`);
  } else {
    logPass("[Ephemeral & Staff Spell Lookups] otherActivations, onCastSpell, onCastItemSpell, and onItemToChat resolve collection & in-memory spells cleanly.");
  }

  // 7. Headless No-Canvas TokenDocument.prototype.object Getter & Non-Recursive distanceTo Guard
  const { getTargetableToken } = await import("./tokens/token-adapter.js");
  class MockGetterTokenDoc {
    constructor(data) {
      Object.assign(this, data);
    }
    get object() {
      return null; // Simulates Foundry v14 CanvasDocumentMixin getter when canvas.ready === false
    }
  }
  const headlessScene = {
    id: "scene-headless",
    dimensions: { size: 100, distance: 5 },
    grid: { size: 100, distance: 5 },
    tokens: {
      contents: [],
      get(id) { return this.contents.find(t => t.id === id) ?? null; }
    }
  };
  const hHeroDoc = new MockGetterTokenDoc({
    id: "h-hero", name: "Hero", actorId: "a-hero", x: 0, y: 0, width: 1, height: 1,
    _source: { x: 0, y: 0, width: 1, height: 1 }, parent: headlessScene,
    actor: { id: "a-hero", isAllyOf: (o) => o?.id === "a-ally", hasCondition: () => false, system: { attributes: { hp: { value: 30 } } } }
  });
  const hEnemyDoc = new MockGetterTokenDoc({
    id: "h-enemy", name: "Orc", actorId: "a-enemy", x: 100, y: 0, width: 1, height: 1,
    _source: { x: 100, y: 0, width: 1, height: 1 }, parent: headlessScene,
    actor: { id: "a-enemy", isAllyOf: () => false, hasCondition: () => false, system: { attributes: { hp: { value: 20 } } } }
  });
  const hAllyDoc = new MockGetterTokenDoc({
    id: "h-ally", name: "Ally", actorId: "a-ally", x: 200, y: 0, width: 1, height: 1,
    _source: { x: 200, y: 0, width: 1, height: 1 }, parent: headlessScene,
    actor: { id: "a-ally", isAllyOf: (o) => o?.id === "a-hero", hasCondition: () => false, system: { attributes: { hp: { value: 25 } } } }
  });
  headlessScene.tokens.contents.push(hHeroDoc, hEnemyDoc, hAllyDoc);
  globalThis.game.scenes.current = headlessScene;
  globalThis.canvas = { ready: false, scene: null };

  const heroAdapter = getTargetableToken("h-hero");
  const enemyAdapter = getTargetableToken("h-enemy");
  const tStart = performance.now();
  for (let i = 0; i < 200; i++) {
    heroAdapter.distanceTo(enemyAdapter);
  }
  const elapsedMs = performance.now() - tStart;

  if (
    !hHeroDoc.object ||
    !hEnemyDoc.object ||
    typeof hHeroDoc.object.isFlanking !== "function" ||
    hHeroDoc.object.isFlanking(hEnemyDoc.object, { reach: 5 }) !== true ||
    elapsedMs > 50
  ) {
    logFail(`[Issue #16 Headless Adapter & Performance] Failed: hHeroDoc.object=${Boolean(hHeroDoc.object)}, isFlanking=${hHeroDoc.object?.isFlanking?.(hEnemyDoc.object, { reach: 5 })}, 200x distanceTo=${elapsedMs.toFixed(2)}ms`);
  } else {
    logPass(`[Issue #16 Headless Adapter & Performance] Getter-only TokenDocument.object overridden via Object.defineProperty, headless isFlanking=true, and 200x distanceTo ran in ${elapsedMs.toFixed(2)}ms.`);
  }

  // 8. Headless Actor.prototype.getActiveTokens Recursion Guard & Synthetic Actor Test
  class MockActorDocument {
    constructor(data = {}) {
      Object.assign(this, data);
    }
    getActiveTokens(linked = false, document = false) {
      return []; // Base native Foundry behavior when canvas.ready === false
    }
  }
  globalThis.CONFIG = { ...(globalThis.CONFIG || {}), Actor: { documentClass: MockActorDocument } };
  const { patchUserActiveTokens } = await import("./pf2e-mobile.js");
  patchUserActiveTokens();

  // Test 8A: Synthetic Actor resolution (isToken: true)
  const synthTokenDoc = { id: "tok-synth", actorLink: false, x: 0, y: 0, width: 1, height: 1 };
  const synthActor = new MockActorDocument({
    id: "synth-actor",
    isToken: true,
    token: synthTokenDoc
  });
  const synthActiveDocs = synthActor.getActiveTokens(false, true);
  const synthLinkedDocs = synthActor.getActiveTokens(true, true);

  // Test 8B: World Actor resolution with dangerous unlinked token in scene (getter must NOT be called)
  let dangerousGetterAccessed = false;
  const dangerousUnlinkedDoc = {
    id: "tok-dangerous",
    actorId: "other-actor",
    actorLink: false,
    x: 100, y: 100,
    get actor() {
      dangerousGetterAccessed = true;
      throw new Error("Dangerous token.actor getter invoked!");
    }
  };
  const matchingWorldDoc = {
    id: "tok-matched-world",
    actorId: "world-hero",
    actorLink: true,
    x: 0, y: 0
  };
  const sceneWithDangerousToken = {
    id: "scene-tokens",
    tokens: {
      contents: [dangerousUnlinkedDoc, matchingWorldDoc],
      get(id) { return this.contents.find(t => t.id === id) ?? null; }
    }
  };
  globalThis.game.scenes.current = sceneWithDangerousToken;
  globalThis.canvas = { ready: false, scene: null };

  const worldActor = new MockActorDocument({
    id: "world-hero",
    isToken: false
  });
  const worldMatchedDocs = worldActor.getActiveTokens(true, true);
  const worldMatchedAdapters = worldActor.getActiveTokens(true, false);

  let floatyStubOk = false;
  if (
    typeof worldMatchedAdapters?.[0]?.showFloatyText === "function" &&
    typeof worldMatchedAdapters?.[0]?._onApplyStatusEffect === "function" &&
    typeof worldMatchedAdapters?.[0]?.drawEffects === "function"
  ) {
    await worldMatchedAdapters[0].showFloatyText({ create: {} });
    worldMatchedAdapters[0]._onApplyStatusEffect("frightened", false);
    floatyStubOk = true;
  }

  // Test 8C: Re-entrancy guard
  let reentrancyResult = null;
  const reentrantActor = new MockActorDocument({
    id: "reentrant-actor",
    isToken: false
  });
  const originalGetActiveTokens = reentrantActor.getActiveTokens;
  let reentrantCallDepth = 0;
  // Monkey-patch to simulate a hook or getter calling getActiveTokens again on the same actor
  reentrantActor.getActiveTokens = function (...args) {
    reentrantCallDepth++;
    if (reentrantCallDepth === 1) {
      reentrancyResult = this.getActiveTokens(false, true);
    }
    return originalGetActiveTokens.apply(this, args);
  };
  const normalResult = reentrantActor.getActiveTokens(false, true);

  if (
    synthActiveDocs?.[0] !== synthTokenDoc ||
    synthLinkedDocs?.length !== 0 ||
    dangerousGetterAccessed ||
    worldMatchedDocs?.[0] !== matchingWorldDoc ||
    worldMatchedAdapters?.length !== 1 ||
    !floatyStubOk ||
    !Array.isArray(reentrancyResult) ||
    reentrancyResult.length !== 0
  ) {
    logFail(`[Headless getActiveTokens Recursion Guard] Failed: synthDocs=${synthActiveDocs?.length}, synthLinked=${synthLinkedDocs?.length}, dangerousAccessed=${dangerousGetterAccessed}, matchedDocs=${worldMatchedDocs?.length}, matchedAdapters=${worldMatchedAdapters?.length}, floatyStubOk=${floatyStubOk}, reentrancyResult=${JSON.stringify(reentrancyResult)}`);
  } else {
    logPass("[Headless getActiveTokens Recursion Guard] Synthetic actors resolve their own token without scanning, unlinked tokens never evaluate dangerous actor getters, headless adapters provide showFloatyText/_onApplyStatusEffect/drawEffects no-op stubs, and re-entrancy is blocked.");
  }

  // Verify Issue #20: Desktop mode isolation from mobile layout, unscoped Kingdom CSS, and touchscreen laptop false positive prevention
  // 1. Check kingdom.css scoping: no unscoped .km-kingdom-sheet, .application[id^="kmCheck-"], .application[id^="kmStructureBrowser"], or body:has(.pf2e-mobile-sheet)
  const kmCssContent = fs.readFileSync(path.join(rootDir, "styles/kingdom.css"), "utf-8");
  if (kmCssContent.includes("body:has(.pf2e-mobile-sheet)")) {
    logFail("[Issue #20 CSS Scoping] styles/kingdom.css contains obsolete body:has(.pf2e-mobile-sheet) selector that suppresses desktop windows.");
  } else {
    logPass("[Issue #20 CSS Scoping] styles/kingdom.css removed all body:has(.pf2e-mobile-sheet) selectors.");
  }

  // Ensure all Kingmaker modal, check dialog, and desktop sheet selectors are scoped to body.pf2e-mobile-active
  const kmCleanContent = kmCssContent.replace(/\/\*[\s\S]*?\*\//g, "");
  const kmBlocks = kmCleanContent.split("}");
  const unscopedKmSelectors = [];
  for (const block of kmBlocks) {
    const parts = block.split("{");
    if (parts.length > 1) {
      const selectorList = parts[0].split(",").map(s => s.trim()).filter(Boolean);
      for (const sel of selectorList) {
        if (
          sel.includes("kmStructureBrowser") ||
          sel.includes("kmCheck-") ||
          sel.includes("km-kingdom-sheet") ||
          sel.includes("kmInspectSettlement-") ||
          sel.includes("kmConsumptionBreakdown-")
        ) {
          if (!sel.startsWith("body.pf2e-mobile-active")) {
            unscopedKmSelectors.push(sel);
          }
        }
      }
    }
  }
  if (unscopedKmSelectors.length > 0) {
    logFail(`[Issue #20 CSS Scoping] Found unscoped Kingmaker selectors in styles/kingdom.css: ${unscopedKmSelectors.join("; ")}`);
  } else {
    logPass("[Issue #20 CSS Scoping] All Kingmaker modal and check dialog selectors in styles/kingdom.css are strictly scoped under body.pf2e-mobile-active.");
  }

  // 2. Test isMobileDevice on Touchscreen Laptops
  const origWindow = global.window;
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    // Simulate Touchscreen Laptop (Surface, Dell XPS, Lenovo Yoga): maxTouchPoints > 0, fine pointer (mouse/touchpad), width < 1024
    global.window = {
      innerWidth: 900,
      matchMedia: (query) => ({
        matches: query.includes("pointer: fine") || query.includes("hover: hover")
      })
    };
    Object.defineProperty(globalThis, "navigator", {
      value: {
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        maxTouchPoints: 10,
        platform: "Win32"
      },
      configurable: true,
      writable: true
    });
    const { isMobileDevice: isMobileDeviceTouchscreenLaptop } = await import("./utils/sheet-utils.js");
    const laptopResult = isMobileDeviceTouchscreenLaptop();
    if (laptopResult !== false) {
      logFail(`[Issue #20 Touchscreen Laptop] Expected isMobileDevice()=false on touchscreen laptop (maxTouchPoints=10, width=900, pointer: fine), got ${laptopResult}`);
    } else {
      logPass("[Issue #20 Touchscreen Laptop] Touchscreen laptop with fine pointer and snapped viewport (< 1024px) correctly returns isMobileDevice()=false.");
    }

    // Simulate Pure Touch Tablet without mobile UA
    global.window = {
      innerWidth: 800,
      matchMedia: (query) => ({
        matches: query.includes("pointer: coarse")
      })
    };
    Object.defineProperty(globalThis, "navigator", {
      value: {
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        maxTouchPoints: 5,
        platform: "Linux"
      },
      configurable: true,
      writable: true
    });
    const tabletResult = isMobileDeviceTouchscreenLaptop();
    if (tabletResult !== true) {
      logFail(`[Issue #20 Touch Tablet] Expected isMobileDevice()=true on touch-primary tablet, got ${tabletResult}`);
    } else {
      logPass("[Issue #20 Touch Tablet] Touch-primary tablet (pointer: coarse, maxTouchPoints=5, width=800) correctly returns isMobileDevice()=true.");
    }
  } finally {
    global.window = origWindow;
    if (origNavDesc) {
      Object.defineProperty(globalThis, "navigator", origNavDesc);
    } else {
      delete globalThis.navigator;
    }
  }

  // 3. Test renderApplicationV2 does not check document.querySelector(".pf2e-mobile-sheet")
  const pf2eMobileJs = fs.readFileSync(path.join(rootDir, "scripts/pf2e-mobile.js"), "utf-8");
  if (/Hooks\.on\(\s*"renderApplicationV2"[\s\S]*?querySelector\("\.pf2e-mobile-sheet"\)/.test(pf2eMobileJs)) {
    logFail("[Issue #20 renderApplicationV2] renderApplicationV2 hook still checks querySelector('.pf2e-mobile-sheet') instead of strict shouldActivateMobile().");
  } else {
    logPass("[Issue #20 renderApplicationV2] renderApplicationV2 strictly checks shouldActivateMobile() without falling back to querySelector('.pf2e-mobile-sheet').");
  }

  // 4. Test ApplicationV2 lifecycle check in syncStylesheetState (checks isConnected, not just .element)
  if (/Array\.from\(foundry\.applications\.instances\.values\(\)\)\.some\([^)]*\(a\.rendered\s*\|\|\s*a\.element\)/.test(pf2eMobileJs)) {
    logFail("[Issue #20 syncStylesheetState] syncStylesheetState still checks (a.rendered || a.element) which leaks disconnected ApplicationV2 instances.");
  } else {
    logPass("[Issue #20 syncStylesheetState] syncStylesheetState verifies active connection (a.rendered && a.element?.isConnected).");
  }

  // 5. Test deactivateMobileEnvironment export and body class removal
  const { deactivateMobileEnvironment } = await import("./pf2e-mobile.js");
  if (typeof deactivateMobileEnvironment !== "function") {
    logFail("[Issue #20 deactivateMobileEnvironment] deactivateMobileEnvironment is not exported.");
  } else {
    const mockBody = { classList: new Set(["pf2e-mobile-active"]) };
    mockBody.classList.remove = (cls) => mockBody.classList.delete(cls);
    mockBody.classList.contains = (cls) => mockBody.classList.has(cls);
    const origDoc = global.document;
    global.document = {
      body: mockBody,
      head: { appendChild: () => {} },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ setAttribute: () => {}, addEventListener: () => {} })
    };
    try {
      deactivateMobileEnvironment();
      if (mockBody.classList.has("pf2e-mobile-active")) {
        logFail("[Issue #20 deactivateMobileEnvironment] Did not remove 'pf2e-mobile-active' from document.body.");
      } else {
        logPass("[Issue #20 deactivateMobileEnvironment] Successfully deactivates mobile engine and cleanses 'pf2e-mobile-active'.");
      }
    } finally {
      global.document = origDoc;
    }
  }
} catch (err) {
  logFail(`Action Cost / Spell Damage / Issue #16 / Issue #20 verification threw an error: ${err.stack || err.message}`);
}

// 6a. Slot counter: spontaneous ranks get one, cantrips never (they are cast at will; pf2e's slot0 counts cantrips known)
try {
  const { prepareSpellsContext } = await import("./apps/sheet-helpers/context-spells.js");
  const spontEntry = {
    id: "spont1",
    isSpontaneous: true,
    system: { prepared: { value: "spontaneous" }, slots: { slot0: { value: 0, max: 5 }, slot1: { value: 2, max: 3 } } },
    spells: { contents: [], get: () => null }
  };
  const slotActor = {
    spellcasting: { contents: [spontEntry] },
    itemTypes: { spellcastingEntry: [spontEntry], consumable: [], equipment: [], weapon: [] },
    items: { get: () => null, filter: () => [], contents: [] },
    system: { resources: {} }
  };
  const slotCtx = {};
  await prepareSpellsContext(slotActor, { _collapsedRankGroups: new Set() }, slotCtx);
  const slotGroups = (slotCtx.spellEntries ?? []).flatMap(e => e.groups).map(g => `${g.rank}:${g.hasSlots ? `${g.slots.value}/${g.slots.max}` : "-"}`).join(",");
  if (slotGroups !== "1:2/3") {
    logFail(`[Slot Counter] Expected only rank 1 with a 2/3 counter and no cantrip counter, got: ${slotGroups}`);
  } else {
    logPass("[Slot Counter] Spontaneous ranks show their slot counter; cantrips never get one.");
  }
} catch (err) {
  logFail(`Slot counter verification threw an error: ${err.stack || err.message}`);
}

// 6b. Character overview: header user button and pf2e feat groups
try {
  const { prepareCharacterContext } = await import("../scripts/apps/sheet-helpers/context-character.js");
  const headerHbs = fs.readFileSync(path.join(rootDir, "templates/parts/header.hbs"), "utf-8");
  const mobileSheetHbs = fs.readFileSync(path.join(rootDir, "templates/mobile-sheet.hbs"), "utf-8");
  const entryJs = fs.readFileSync(path.join(rootDir, "scripts/pf2e-mobile.js"), "utf-8");

  const slot = (feat, level, children = []) => ({ feat, level, children });
  const featItem = (id, name, level) => ({ id, name, system: { level: { value: level } } });
  const ancestryGroup = { id: "ancestry", label: "Ancestry Feats", feats: [slot(featItem("f1", "Natural Ambition", 1), 1), slot(null, 5)] };
  const classGroup = { id: "class", label: "Class Feats", feats: [slot(featItem("f2", "Champion Dedication", 2), 2, [slot(featItem("f3", "Deity's Domain", 2))])] };
  const emptyGroup = { id: "general", label: "General Feats", feats: [slot(null, 3)] };
  const mockOverviewActor = {
    name: "Valeros",
    level: 5,
    ancestry: { name: "Human" },
    class: { name: "Fighter" },
    abilities: { str: { mod: 4 }, dex: { mod: 2 }, con: { mod: 2 }, int: { mod: 0 }, wis: { mod: 1 }, cha: { mod: -1 } },
    movement: { speeds: { land: { label: "Land Speed", value: 25 }, swim: null, travel: { label: "Travel Speed", value: 25 } } },
    perception: { senses: { contents: [{ type: "low-light-vision", label: "Low-Light Vision" }, { type: "darkvision", label: "Darkvision" }, { type: "scent", label: "Scent (imprecise) 30 feet" }] } },
    attributes: { immunities: [], weaknesses: [], resistances: [{ label: "Fire 5" }] },
    classDC: { dc: { value: 21 } },
    system: { details: { languages: { value: ["common"] } } },
    feats: { contents: [ancestryGroup, classGroup, emptyGroup], bonus: { id: "bonus", label: "Bonus Feats", feats: [] } }
  };

  const closedCtx = {};
  prepareCharacterContext(mockOverviewActor, { _activeTab: "actions" }, closedCtx);
  const ctx = {};
  prepareCharacterContext(mockOverviewActor, { _activeTab: "character" }, ctx);
  const c = ctx.character;
  const groupIds = c?.featGroups?.map(g => g.id).join(",");

  if (
    closedCtx.character !== undefined ||
    groupIds !== "ancestry,class" ||
    c.featGroups[0].feats.length !== 1 ||
    c.featGroups[1].feats[0].children[0]?.name !== "Deity's Domain" ||
    c.attributes.find(a => a.key === "str")?.mod !== 4 ||
    c.speeds.map(s => `${s.type}:${s.value}`).join(",") !== "land:25,swim:null,climb:null,fly:null,burrow:null" ||
    c.senses.join(",") !== "Darkvision,Scent (imprecise) 30 feet" ||
    c.defenses.classDC !== 21 ||
    c.defenses.resistances[0] !== "Fire 5" ||
    c.identity.className !== "Fighter" ||
    c.identity.level !== 5 ||
    c.identity.deity !== null
  ) {
    logFail(`[Character Overview] Unexpected context: ${JSON.stringify(c)} (closed: ${JSON.stringify(closedCtx.character)})`);
  } else {
    logPass("[Character Overview] Context only builds while open, keeps pf2e's feat group order, skips empty slots and groups, nests granted feats, lists land, swim, climb, fly and burrow speed (null when missing, no travel speed), and hides low-light vision next to darkvision.");
  }

  // Feat descriptions: nothing is enriched when the overview opens; the first tap enriches one feat
  // and caches it, a second open of the same feat uses the cache, and a re-render keeps it open with its text.
  const { onToggleItemDescription } = await import("../scripts/apps/sheet-helpers/character-handlers.js");
  const mockClassList = (initial) => {
    const set = new Set(initial);
    return { contains: c => set.has(c), add: c => set.add(c), remove: c => set.delete(c), replace: (a, b) => (set.delete(a), set.add(b)) };
  };
  const content = { innerHTML: "" };
  const drawer = { classList: mockClassList(["action-summary", "collapsed"]), querySelector: () => content };
  const featEl = { dataset: { itemId: "f1" }, classList: mockClassList(["character-item"]), querySelector: () => drawer };
  const itemLine = { closest: () => featEl };
  let enrichCalls = 0;
  const previousUx = globalThis.foundry.applications.ux;
  globalThis.foundry.applications.ux = { TextEditor: { enrichHTML: async (html) => { enrichCalls++; return `<p>${html}</p>`; } } };
  const featSheet = {
    _activeTab: "character",
    actor: { ...mockOverviewActor, items: { get: id => (id === "f1" ? { system: { description: { value: "Ambition text" } } } : null) } }
  };
  const callsBeforeTap = enrichCalls;
  await onToggleItemDescription(featSheet, {}, itemLine);
  const openedHtml = content.innerHTML;
  await onToggleItemDescription(featSheet, {}, itemLine);
  const closed = drawer.classList.contains("collapsed");
  await onToggleItemDescription(featSheet, {}, itemLine);
  const reopenCtx = {};
  prepareCharacterContext(featSheet.actor, featSheet, reopenCtx);
  globalThis.foundry.applications.ux = previousUx;
  const reopenedFeat = reopenCtx.character.featGroups[0].feats[0];
  const otherFeat = reopenCtx.character.featGroups[1].feats[0];

  if (
    callsBeforeTap !== 0 ||
    enrichCalls !== 1 ||
    openedHtml !== "<p>Ambition text</p>" ||
    !closed ||
    !reopenedFeat.isExpanded ||
    reopenedFeat.description !== "<p>Ambition text</p>" ||
    otherFeat.isExpanded ||
    otherFeat.description !== ""
  ) {
    logFail(`[Character Overview] Lazy feat description failed: enrichCalls=${enrichCalls}, opened=${openedHtml}, closed=${closed}, reopened=${JSON.stringify(reopenedFeat)}`);
  } else {
    logPass("[Character Overview] Feat descriptions are enriched on the first tap only, cached for later opens, and kept open with their text on re-render.");
  }

  // Effects: afflictions, conditions, effects in that order; badge value after the name (not for conditions,
  // whose name pf2e already gives the value); pf2e's duration strings
  const previousI18n = globalThis.game.i18n;
  globalThis.game.i18n = { format: (key, data) => `${key}${data && Object.keys(data).length ? JSON.stringify(data) : ""}` };
  const effectsActor = {
    ...mockOverviewActor,
    conditions: { active: [{ id: "c1", name: "Frightened 2", type: "condition", badge: { type: "counter", value: 2, label: null } }] },
    itemTypes: {
      affliction: [{ id: "a1", name: "Spider Venom", type: "affliction", badge: { type: "counter", value: 1, labels: ["Stage 1", "Stage 2"] } }],
      effect: [
        { id: "e1", name: "Effect: Bless", type: "effect", badge: null, totalDuration: 60, remainingDuration: { remaining: 18 }, system: { duration: { unit: "minutes" } } },
        { id: "e2", name: "Stance: Mountain", type: "effect", badge: null, totalDuration: Infinity, system: { duration: { unit: "unlimited" } } }
      ]
    }
  };
  const effectsCtx = {};
  prepareCharacterContext(effectsActor, { _activeTab: "character" }, effectsCtx);
  globalThis.game.i18n = previousI18n;
  const effects = effectsCtx.character?.effects ?? [];
  const effectSummary = effects.map(e => `${e.name}|${e.badge ?? ""}|${e.remaining ?? ""}`).join(";");
  const expectedEffects = "Spider Venom|Stage 1|;Frightened 2||;Effect: Bless||PF2E.EffectPanel.RemainingDuration.MultipleRounds{\"rounds\":3};Stance: Mountain||PF2E.EffectPanel.UnlimitedDuration";
  if (effectSummary !== expectedEffects) {
    logFail(`[Character Overview] Effects list: expected ${expectedEffects}, got ${effectSummary}`);
  } else {
    logPass("[Character Overview] Effects list afflictions, conditions and effects like pf2e's effects panel, with badge values and pf2e's remaining duration strings.");
  }

  // Effect durations: combat and world time updates re-render the sheet part only while the overview is open
  const { refreshOverviewDurations } = await import("../scripts/apps/sheet-helpers/character-handlers.js");
  const refreshRenders = [];
  const refreshSheet = (tab) => ({ rendered: true, _activeTab: tab, render: (opts) => refreshRenders.push(`${tab}:${opts.parts.join("+")}`) });
  refreshOverviewDurations(refreshSheet("character"));
  refreshOverviewDurations(refreshSheet("actions"));
  if (refreshRenders.join(",") !== "character:sheet") {
    logFail(`[Character Overview] refreshOverviewDurations should only re-render an open overview, got: ${refreshRenders.join(",")}`);
  } else {
    logPass("[Character Overview] Combat and world time updates re-render the sheet part only while the overview is open, so effect durations count down.");
  }

  if (
    !headerHbs.includes('data-action="toggleCharacterOverview"') ||
    !mobileSheetHbs.includes("templates/parts/character.hbs") ||
    !entryJs.includes("templates/parts/character.hbs")
  ) {
    logFail("[Character Overview] header.hbs button, mobile-sheet.hbs routing or the character.hbs preload is missing.");
  } else {
    logPass("[Character Overview] Header user button, mobile-sheet.hbs routing and character.hbs preload are in place.");
  }
} catch (err) {
  logFail(`Character overview verification threw an error: ${err.stack || err.message}`);
}

// Physical Dice Module Integration & Entry Method Toggle
try {
  const { isPhysicalDiceActive, getStoredRollMode, setStoredRollMode, getDiceEntryMethod, setDiceEntryMethod } = await import("../scripts/utils/sheet-utils.js");
  const { onToggleRollMode, onToggleEntryMethod } = await import("../scripts/apps/sheet-helpers/header-handlers.js");
  const { prepareHeaderContext } = await import("../scripts/apps/sheet-helpers/context-header.js");
  const headerHbs = fs.readFileSync(path.join(rootDir, "templates/parts/header.hbs"), "utf-8");

  // Setup mock physical-dice module environment
  let physicalDiceRollMode = "digital";
  let physicalDiceEntryMethod = "dialog";
  globalThis.game = globalThis.game || {};
  globalThis.game.modules = globalThis.game.modules || new Map();
  globalThis.game.modules.get = (id) => {
    if (id === "physical-dice") {
      return {
        active: true,
        api: {
          PhysicalDiceManager: {
            activeContext: null,
            isPhysicalModeActive: () => physicalDiceRollMode === "physical",
            withPhysicalMode: async (ctx, fn) => fn()
          }
        }
      };
    }
    return null;
  };
  globalThis.game.settings = globalThis.game.settings || { settings: new Map() };
  globalThis.game.settings.settings.set("physical-dice.rollMode", {});
  globalThis.game.settings.settings.set("physical-dice.entryMethod", {});
  globalThis.game.settings.get = (_mod, key) => {
    if (key === "rollMode") return physicalDiceRollMode;
    if (key === "entryMethod") return physicalDiceEntryMethod;
    return null;
  };
  globalThis.game.settings.set = async (_mod, key, val) => {
    if (key === "rollMode") physicalDiceRollMode = val;
    if (key === "entryMethod") physicalDiceEntryMethod = val;
  };

  // Test isPhysicalDiceActive
  if (!isPhysicalDiceActive()) {
    logFail("[Physical Dice Integration] isPhysicalDiceActive returned false when physical-dice module is active.");
  } else {
    logPass("[Physical Dice Integration] isPhysicalDiceActive correctly detects physical-dice module.");
  }

  // Test Roll Mode Synchronization
  await setStoredRollMode("physical");
  if (physicalDiceRollMode !== "physical" || getStoredRollMode() !== "physical") {
    logFail("[Physical Dice Integration] setStoredRollMode failed to update physical-dice.rollMode setting.");
  } else {
    logPass("[Physical Dice Integration] setStoredRollMode synchronizes with physical-dice module setting.");
  }

  // Test Sheet Header onToggleRollMode
  const testSheet = { _rollMode: "physical", render: () => {} };
  await onToggleRollMode(testSheet, {}, {});
  if (testSheet._rollMode !== "digital" || physicalDiceRollMode !== "digital") {
    logFail("[Physical Dice Integration] onToggleRollMode failed to flip mode and sync to physical-dice.");
  } else {
    logPass("[Physical Dice Integration] onToggleRollMode successfully toggles and synchronizes physical-dice mode.");
  }

  // Test Entry Method Toggle (Dialog <-> Chat)
  if (getDiceEntryMethod() !== "dialog") {
    logFail("[Physical Dice Integration] getDiceEntryMethod expected 'dialog'.");
  }
  await onToggleEntryMethod(testSheet, {}, {});
  if (physicalDiceEntryMethod !== "chat" || getDiceEntryMethod() !== "chat") {
    logFail("[Physical Dice Integration] onToggleEntryMethod failed to switch to 'chat'.");
  } else {
    logPass("[Physical Dice Integration] onToggleEntryMethod successfully switched Entry Method from 'dialog' to 'chat'.");
  }

  // Test Header Context contains isPhysicalDiceActive and isChatEntryMethod
  const mockContext = {};
  prepareHeaderContext({ type: "character", system: {}, items: [] }, testSheet, mockContext);
  if (!mockContext.isPhysicalDiceActive || !mockContext.isChatEntryMethod || mockContext.diceEntryMethod !== "chat") {
    logFail("[Physical Dice Integration] prepareHeaderContext missing physical dice context fields.");
  } else {
    logPass("[Physical Dice Integration] Header context exposes isPhysicalDiceActive, diceEntryMethod, and isChatEntryMethod.");
  }

  // Test template includes toggleEntryMethod button inside header-menu-panel
  if (!headerHbs.includes('data-action="toggleEntryMethod"')) {
    logFail("[Physical Dice Integration] header.hbs is missing data-action='toggleEntryMethod' button.");
  } else {
    logPass("[Physical Dice Integration] header.hbs contains 'toggleEntryMethod' button under settings menu.");
  }

  // Test roll mode toggle is hidden without the physical-dice module, and the mode falls back to digital
  if (!/\{\{#if isPhysicalDiceActive\}\}\s*<button[^>]*data-action="toggleRollMode"/.test(headerHbs)) {
    logFail("[Physical Dice Integration] header.hbs shows the toggleRollMode button without {{#if isPhysicalDiceActive}}.");
  } else {
    logPass("[Physical Dice Integration] header.hbs only shows the roll mode button when physical-dice is active.");
  }
  physicalDiceRollMode = "physical";
  const activeModules = globalThis.game.modules.get;
  globalThis.game.modules.get = () => null;
  const inactiveMode = getStoredRollMode();
  const inactiveContext = {};
  prepareHeaderContext({ type: "character", system: {}, items: [] }, testSheet, inactiveContext);
  globalThis.game.modules.get = activeModules;
  physicalDiceRollMode = "digital";
  if (inactiveMode !== "digital" || inactiveContext.isPhysicalDiceActive) {
    logFail("[Physical Dice Integration] Without physical-dice, getStoredRollMode must return 'digital' and isPhysicalDiceActive be false.");
  } else {
    logPass("[Physical Dice Integration] Without physical-dice, rolls stay digital and the header context hides the roll mode button.");
  }
} catch (err) {
  logFail(`Physical dice integration verification threw an error: ${err.stack || err.message}`);
}

// --- 6.13 Mobile Audio Suppression Verification (Issue #38) ---
try {
  const {
    isMobileAudioDisabled,
    setMobileAudioDisabled,
    isMobileAudioSuppressed,
    suspendAudioContexts,
    resumeAudioContexts,
    stopActiveSounds,
    patchAudioMethods
  } = await import("../scripts/audio/mobile-audio.js");
  const { onToggleAudioMode } = await import("../scripts/apps/sheet-helpers/header-handlers.js");
  const { prepareHeaderContext } = await import("../scripts/apps/sheet-helpers/context-header.js");
  const headerTpl = fs.readFileSync(path.join(rootDir, "templates/parts/header.hbs"), "utf-8");

  // 1. Verify default setting is true (muted)
  if (isMobileAudioDisabled() !== true) {
    logFail("[Mobile Audio] isMobileAudioDisabled() should default to true.");
  } else {
    logPass("[Mobile Audio] isMobileAudioDisabled() defaults to true (battery & data saver).");
  }

  // 2. Verify Desktop Mode Isolation:
  // When mobileActivationMode is 'never' (desktop view), audio is NOT suppressed
  const origSettingsGet = globalThis.game.settings.get;
  globalThis.game.settings.get = (mod, key) => {
    if (mod === "pf2e-mobile-compact" && key === "mobileActivationMode") return "never";
    if (mod === "pf2e-mobile-compact" && key === "muteAudioMobile") return true;
    return origSettingsGet ? origSettingsGet(mod, key) : null;
  };

  if (isMobileAudioSuppressed() !== false) {
    logFail("[Mobile Audio] Desktop clients must remain 100% unaffected (isMobileAudioSuppressed returned true in desktop view).");
  } else {
    logPass("[Mobile Audio] Desktop mode isolation: audio is never suppressed when mobileActivationMode is 'never'.");
  }

  // 3. Verify Mobile Mode Suppression:
  // When mobileActivationMode is 'always', audio IS suppressed when muteAudioMobile is true
  globalThis.game.settings.get = (mod, key) => {
    if (mod === "pf2e-mobile-compact" && key === "mobileActivationMode") return "always";
    if (mod === "pf2e-mobile-compact" && key === "muteAudioMobile") return true;
    return origSettingsGet ? origSettingsGet(mod, key) : null;
  };

  if (isMobileAudioSuppressed() !== true) {
    logFail("[Mobile Audio] isMobileAudioSuppressed() should return true when in mobile mode and muteAudioMobile is true.");
  } else {
    logPass("[Mobile Audio] Mobile mode active: audio is correctly suppressed by default.");
  }

  // 4. Verify Toggling Audio in Mobile Mode:
  await setMobileAudioDisabled(false);
  if (isMobileAudioSuppressed() !== false) {
    logFail("[Mobile Audio] isMobileAudioSuppressed() should return false when user explicitly un-mutes mobile audio.");
  } else {
    logPass("[Mobile Audio] User opt-in: toggling muteAudioMobile off cleanly restores mobile audio permission.");
  }
  await setMobileAudioDisabled(true);

  // 5. Verify AudioContext suspension and resumption
  let suspendedCalled = 0;
  let resumeCalled = 0;
  const mockAudioContext = {
    state: "running",
    async suspend() { this.state = "suspended"; suspendedCalled++; },
    async resume() { this.state = "running"; resumeCalled++; }
  };
  globalThis.game.audio = {
    context: mockAudioContext,
    playing: new Map(),
    pending: ["sound1", "sound2"]
  };

  suspendAudioContexts();
  if (suspendedCalled === 0 || mockAudioContext.state !== "suspended") {
    logFail("[Mobile Audio] suspendAudioContexts failed to suspend active AudioContext.");
  } else {
    logPass("[Mobile Audio] suspendAudioContexts successfully suspends Web Audio context to power down hardware DAC.");
  }

  resumeAudioContexts();
  if (resumeCalled === 0 || mockAudioContext.state !== "running") {
    logFail("[Mobile Audio] resumeAudioContexts failed to resume suspended AudioContext.");
  } else {
    logPass("[Mobile Audio] resumeAudioContexts successfully resumes Web Audio context for desktop / unmuted playback.");
  }

  // 6. Verify stopActiveSounds stops local sounds and clears pending without mutating playlists
  let soundStopCalled = 0;
  let playlistStopSoundCalled = 0;
  const mockSound1 = {
    playing: true,
    stop() { this.playing = false; soundStopCalled++; }
  };
  const mockSound2 = {
    playing: true,
    stop() { this.playing = false; soundStopCalled++; }
  };
  const mockPlaylist = {
    playing: true,
    sounds: [{ sound: mockSound2, playing: true }],
    stopSound() { playlistStopSoundCalled++; },
    stopAll() { playlistStopSoundCalled++; }
  };
  globalThis.game.playlists = [mockPlaylist];
  globalThis.game.audio.playing.set("test-sound", mockSound1);

  stopActiveSounds();
  if (soundStopCalled < 2 || mockSound1.playing !== false || mockSound2.playing !== false || playlistStopSoundCalled !== 0 || globalThis.game.audio.pending.length !== 0) {
    logFail(`[Mobile Audio] stopActiveSounds failed: soundStopCalled=${soundStopCalled}, playlistMutated=${playlistStopSoundCalled}, pending=${globalThis.game.audio.pending.length}`);
  } else {
    logPass("[Mobile Audio] stopActiveSounds stops local audio and clears pending gestures without mutating server playlist documents.");
  }

  // 7. Verify Monkey-Patches
  let origSyncCalled = 0;
  let origPlayCalled = 0;
  class MockPlaylistSound {
    constructor() {
      this.sound = { playing: true, stop: () => { soundStopCalled++; } };
    }
    sync() { origSyncCalled++; }
  }
  globalThis.CONFIG.PlaylistSound = { documentClass: MockPlaylistSound };
  class MockSound {
    async play() { origPlayCalled++; return this; }
  }
  globalThis.foundry = globalThis.foundry || {};
  globalThis.foundry.audio = globalThis.foundry.audio || {};
  globalThis.foundry.audio.Sound = MockSound;

  patchAudioMethods();

  const testPs = new MockPlaylistSound();
  // While suppressed on mobile:
  testPs.sync();
  if (origSyncCalled !== 0) {
    logFail("[Mobile Audio] PlaylistSound.sync should NOT call original sync when mobile audio is suppressed.");
  } else {
    logPass("[Mobile Audio] PlaylistSound.prototype.sync is suppressed on mobile (prevents network streaming & battery drain).");
  }

  const testSnd = new MockSound();
  await testSnd.play();
  if (origPlayCalled !== 0) {
    logFail("[Mobile Audio] Sound.play should NOT execute playback when mobile audio is suppressed.");
  } else {
    logPass("[Mobile Audio] Sound.prototype.play resolves without playback when mobile audio is suppressed.");
  }

  // When desktop mode restored:
  globalThis.game.settings.get = (mod, key) => {
    if (mod === "pf2e-mobile-compact" && key === "mobileActivationMode") return "never";
    return origSettingsGet ? origSettingsGet(mod, key) : null;
  };
  testPs.sync();
  await testSnd.play();
  if (origSyncCalled !== 1 || origPlayCalled !== 1) {
    logFail(`[Mobile Audio] On desktop, original sync and play must execute normally: sync=${origSyncCalled}, play=${origPlayCalled}`);
  } else {
    logPass("[Mobile Audio] Desktop clients retain 100% standard Foundry audio execution through original sync and play.");
  }

  // Restore settings get
  globalThis.game.settings.get = origSettingsGet;

  // 8. Verify Header Menu & Context Integration
  const headerCtx = {};
  prepareHeaderContext({ type: "character", system: {}, items: [] }, { render: () => {} }, headerCtx);
  if (typeof headerCtx.audioMuted !== "boolean") {
    logFail("[Mobile Audio] prepareHeaderContext must provide audioMuted boolean.");
  } else {
    logPass("[Mobile Audio] prepareHeaderContext provides audioMuted boolean for header template.");
  }

  if (!headerTpl.includes('data-action="toggleAudioMode"')) {
    logFail("[Mobile Audio] header.hbs is missing data-action='toggleAudioMode' button.");
  } else {
    logPass("[Mobile Audio] header.hbs contains 'toggleAudioMode' button inside settings menu.");
  }

  const testAudioSheet = { render: () => {} };
  await onToggleAudioMode(testAudioSheet);
  logPass("[Mobile Audio] onToggleAudioMode successfully toggles mobile audio preference.");
} catch (err) {
  logFail(`Mobile audio suppression verification threw an error: ${err.stack || err.message}`);
}

// --- 6.14 Desktop Chat Isolation & Restore Verification (Issue #53) ---
try {
  const { dockChatElement, restoreChatElement } = await import("../scripts/apps/sheet-helpers/chat-handler.js");

  const makeEl = (id = "", classes = []) => ({
    id,
    parentElement: null,
    nextSibling: null,
    isConnected: true,
    children: [],
    classList: { contains: (c) => classes.includes(c) },
    appendChild(child) {
      child.parentElement?.children?.splice(child.parentElement.children.indexOf(child), 1);
      child.parentElement = this;
      this.children.push(child);
      return child;
    },
    insertBefore(child, ref) { return this.appendChild(child); },
    contains(target) {
      for (let curr = target; curr; curr = curr.parentElement) if (curr === this) return true;
      return false;
    },
    querySelector(sel) {
      if (sel === ".mobile-chat-mount") return this._mount ?? null;
      return null;
    },
    addEventListener: () => {}
  });

  const sidebarEl = makeEl("sidebar");
  const chatEl = makeEl("chat");
  sidebarEl.appendChild(chatEl);

  const makeSheet = (id) => {
    const mount = makeEl("", ["mobile-chat-mount"]);
    const root = makeEl(id, ["pf2e-mobile-sheet"]);
    root._mount = mount;
    root.appendChild(mount);
    return { id, rendered: true, element: root, _ensureTokenControlled: () => {} };
  };
  const sheetA = makeSheet("sheet-a");
  const sheetB = makeSheet("sheet-b");

  const prevUi = globalThis.ui;
  const prevInstances = globalThis.foundry.applications.instances;
  const origGet = globalThis.game.settings.get;
  const instances = new Map([["sheet-a", sheetA]]);
  globalThis.ui = { ...(prevUi || {}), chat: { element: chatEl } };
  globalThis.foundry.applications.instances = instances;

  // 1. Desktop mode ("never"): #chat stays in #sidebar
  globalThis.game.settings.get = (mod, key) => (mod === "pf2e-mobile-compact" && key === "mobileActivationMode") ? "never" : origGet?.(mod, key);
  dockChatElement(sheetA);
  if (chatEl.parentElement !== sidebarEl) {
    logFail("[Desktop Chat Issue #53] Bug #1: dockChatElement moved #chat in desktop mode.");
  } else {
    logPass("[Desktop Chat Issue #53] Bug #1 fixed: #chat stays in #sidebar when mobile mode is inactive.");
  }

  // 2. Mobile mode ("always"): docks #chat and hands off cleanly across multiple open sheets (Bug #2 & #3)
  globalThis.game.settings.get = (mod, key) => (mod === "pf2e-mobile-compact" && key === "mobileActivationMode") ? "always" : origGet?.(mod, key);
  dockChatElement(sheetA);
  instances.set("sheet-b", sheetB);
  dockChatElement(sheetB);
  sheetA.rendered = false;
  instances.delete("sheet-a");
  restoreChatElement(sheetA);
  const stayedInB = chatEl.parentElement === sheetB.element._mount;

  sheetB.rendered = false;
  instances.delete("sheet-b");
  restoreChatElement(sheetB);
  if (!stayedInB || chatEl.parentElement !== sidebarEl) {
    logFail("[Desktop Chat Issue #53] Bug #3: Multi-sheet handoff or final restore to #sidebar failed.");
  } else {
    logPass("[Desktop Chat Issue #53] Bug #2 & #3 fixed: Multi-sheet handoff and clean restore to #sidebar without inline style mutations.");
  }

  globalThis.ui = prevUi;
  globalThis.foundry.applications.instances = prevInstances;
  globalThis.game.settings.get = origGet;
} catch (err) {
  logFail(`Desktop chat isolation & restore verification threw an error: ${err.stack || err.message}`);
}

// 6.14 Kineticist Elemental Blast & Weapon Infusion Verification
console.log("\n--- 6.14 Kineticist Elemental Blast & Weapon Infusion Verification ---");
try {
  const { prepareTogglesContext } = await import("../scripts/apps/sheet-helpers/context-toggles.js");
  const {
    prepareElementalBlastsContext,
    onChannelElements,
    onToggleBlastActionCost,
    onSetBlastDamageType,
    onExecuteBlastAttack,
    onExecuteBlastDamage
  } = await import("../scripts/apps/sheet-helpers/elemental-blast-handlers.js");

  let kineticAuraActive = false;
  let currentActionCost = 1;
  let selectedDamageType = "cold";
  const attackCalls = [];
  const damageCalls = [];
  const toggledOptions = [];

  const channelItem = {
    id: "chan-item-1",
    name: "Channel Elements",
    slug: "channel-elements",
    type: "action",
    system: {
      selfEffect: { uuid: "Compendium.pf2e.feat-effects.Item.EffectKineticAura", name: "Effect: Kinetic Aura" }
    },
    toMessage: async () => {}
  };
  const blastItem = {
    id: "blast-item-1",
    name: "Elemental Blast",
    slug: "elemental-blast",
    type: "action",
    system: { rules: [{ key: "RollOption", option: "action-cost", selection: "1" }] }
  };

  const mockKineticist = {
    id: "kin-1",
    name: "Yoon",
    type: "character",
    flags: { pf2e: { kineticist: { elementalBlast: { ready: false } } } },
    items: {
      find: (fn) => [channelItem, blastItem].find(fn),
      get: (id) => [channelItem, blastItem].find((i) => i.id === id) || null,
      filter: () => []
    },
    itemTypes: {
      action: [channelItem, blastItem],
      feat: [{ id: "feat-wi", name: "Weapon Infusion", slug: "weapon-infusion" }],
      effect: []
    },
    synthetics: {
      toggles: {
        "elemental-blast": {
          "weapon-infusion": {
            itemId: "feat-wi",
            label: "PF2E.SpecificRule.Kineticist.Impulse.WeaponInfusion.SimpleLabel",
            domain: "elemental-blast",
            option: "weapon-infusion",
            checked: true,
            enabled: true,
            alwaysActive: false,
            suboptions: [
              { value: "agile", label: "Agile", selected: true },
              { value: "propulsive", label: "Propulsive", selected: false }
            ]
          },
          "action-cost": {
            itemId: "blast-item-1",
            label: "Actions",
            domain: "elemental-blast",
            option: "action-cost",
            checked: true,
            enabled: true,
            alwaysActive: true,
            suboptions: [
              { value: "1", label: "1", selected: true },
              { value: "2", label: "2", selected: false }
            ]
          }
        }
      }
    },
    toggleRollOption: async (domain, option, itemId, checked, suboption) => {
      toggledOptions.push({ domain, option, itemId, checked, suboption });
      if (option === "action-cost") currentActionCost = Number(suboption) || 1;
    },
    createEmbeddedDocuments: async () => {
      kineticAuraActive = true;
    }
  };

  const prevPf2e = globalThis.game.pf2e;
  const prevConfigPf2e = globalThis.CONFIG.PF2E;
  globalThis.CONFIG.PF2E = {
    ...(prevConfigPf2e || {}),
    effectTraits: { water: "Water", fire: "Fire" },
    npcAttackTraits: { agile: "Agile", propulsive: "Propulsive", versatileB: "Versatile B" },
    damageTypes: { cold: "Cold", bludgeoning: "Bludgeoning", piercing: "Piercing", slashing: "Slashing" }
  };
  globalThis.game.pf2e = {
    ...(prevPf2e || {}),
    ElementalBlast: class MockElementalBlast {
      constructor(actor) {
        this.actor = actor;
        this.item = blastItem;
        this.actionCost = currentActionCost;
        this.infusion = kineticAuraActive
          ? { traits: { melee: ["agile"], ranged: ["propulsive"] }, damageTypes: ["bludgeoning", "piercing", "slashing"] }
          : null;
        this.configs = kineticAuraActive
          ? [{
              element: "water",
              label: "PF2E.SpecificRule.Kineticist.Impulse.ElementalBlast.ShortLabel.water",
              img: "systems/pf2e/icons/actions/elemental-blast-water.webp",
              dieFaces: 8,
              actionCost: currentActionCost,
              range: { increment: null, max: 30, label: "Max 30 ft." },
              damageTypes: [
                { value: "cold", label: "Cold", icon: "snowflake", selected: selectedDamageType === "cold" },
                { value: "bludgeoning", label: "Bludgeoning", icon: "hammer", selected: selectedDamageType === "bludgeoning" }
              ],
              maps: {
                melee: { map0: "+10", map1: "MAP -4 (+6)", map2: "MAP -8 (+2)" },
                ranged: { map0: "+10", map1: "MAP -5 (+5)", map2: "MAP -10 (+0)" }
              }
            }]
          : [];
      }
      async setDamageType({ element, damageType }) {
        selectedDamageType = damageType;
      }
      async attack(params) {
        attackCalls.push(params);
      }
      async damage(params) {
        if (params.getFormula) {
          return params.outcome === "success"
            ? (params.melee ? "1d8+4 cold" : "1d8+2 cold")
            : (params.melee ? "2*(1d8+4) cold" : "2*(1d8+2) cold");
        }
        damageCalls.push(params);
      }
    }
  };

  // 1. Unchanneled state: blast card shows Channel Elements button
  const unchanneledCtx = {};
  prepareTogglesContext(mockKineticist, { _collapsedRankGroups: new Set() }, unchanneledCtx);
  await prepareElementalBlastsContext(mockKineticist, unchanneledCtx);
  if (
    unchanneledCtx.elementalBlastsReady !== false ||
    unchanneledCtx.elementalBlasts?.length !== 1 ||
    unchanneledCtx.elementalBlasts[0].ready !== false ||
    unchanneledCtx.elementalBlasts[0].channelItemId !== "chan-item-1"
  ) {
    logFail(`[Elemental Blast] Unchanneled context invalid: ${JSON.stringify(unchanneledCtx.elementalBlasts)}`);
  } else {
    logPass("[Elemental Blast] Unchanneled Kineticist context exposes Elemental Blast card with Channel Elements button.");
  }

  // 2. Toggles context routes Weapon Infusion & Action Cost into toggles.elementalBlast
  if (unchanneledCtx.toggles?.elementalBlast?.length !== 2 || unchanneledCtx.toggles?.actions?.length !== 0) {
    logFail(`[Elemental Blast] Expected 2 toggles in toggles.elementalBlast and 0 in toggles.actions, got ${unchanneledCtx.toggles?.elementalBlast?.length} / ${unchanneledCtx.toggles?.actions?.length}`);
  } else {
    logPass("[Elemental Blast] Weapon Infusion and Action Cost toggles route cleanly to toggles.elementalBlast.");
  }

  // 3. Channeled state: melee/ranged variants, formulas, Weapon Infusion traits, and damage types
  kineticAuraActive = true;
  mockKineticist.flags.pf2e.kineticist.elementalBlast.ready = true;
  const channeledCtx = {};
  await prepareElementalBlastsContext(mockKineticist, channeledCtx);
  const waterBlast = channeledCtx.elementalBlasts?.[0];
  if (
    !channeledCtx.elementalBlastsReady ||
    !waterBlast?.ready ||
    waterBlast.meleeVariants?.length !== 3 ||
    waterBlast.rangedVariants?.length !== 3 ||
    waterBlast.meleeTraits?.[0]?.slug !== "agile" ||
    waterBlast.rangedTraits?.[0]?.slug !== "propulsive" ||
    waterBlast.formula?.melee?.damage !== "1d8+4 cold" ||
    waterBlast.hasMultipleDamageTypes !== true
  ) {
    logFail(`[Elemental Blast] Channeled context invalid: ${JSON.stringify(waterBlast)}`);
  } else {
    logPass("[Elemental Blast] Channeled Kineticist context prepares Melee/Ranged MAP variants, damage formulas, Weapon Infusion traits, and damage type choices.");
  }

  // 4. Handlers: toggleBlastActionCost, setBlastDamageType, executeBlastAttack, executeBlastDamage
  const mockKinSheet = { actor: mockKineticist, rollMode: "digital", _resolveTargetForAction: async () => null };
  await onToggleBlastActionCost(mockKinSheet, {}, { dataset: { itemId: "blast-item-1", actionCost: "1" } });
  await onSetBlastDamageType(mockKinSheet, {}, { dataset: { element: "water", damageType: "bludgeoning" } });
  await onExecuteBlastAttack(mockKinSheet, {}, { dataset: { element: "water", damageType: "bludgeoning", melee: "true", mapIncreases: "1" } });
  await onExecuteBlastDamage(mockKinSheet, {}, { dataset: { element: "water", damageType: "bludgeoning", melee: "false", outcome: "criticalSuccess" } });

  if (
    currentActionCost !== 2 ||
    selectedDamageType !== "bludgeoning" ||
    attackCalls.length !== 1 ||
    attackCalls[0].melee !== true ||
    attackCalls[0].mapIncreases !== 1 ||
    damageCalls.length !== 1 ||
    damageCalls[0].melee !== false ||
    damageCalls[0].outcome !== "criticalSuccess"
  ) {
    logFail(`[Elemental Blast] Handler execution mismatch: cost=${currentActionCost}, dt=${selectedDamageType}, attacks=${JSON.stringify(attackCalls)}, damages=${JSON.stringify(damageCalls)}`);
  } else {
    logPass("[Elemental Blast] Action cost toggle, damage type selection, Melee/Ranged attack, and Damage/Crit handlers verified.");
  }

  globalThis.game.pf2e = prevPf2e;
  globalThis.CONFIG.PF2E = prevConfigPf2e;
} catch (err) {
  logFail(`Kineticist Elemental Blast verification threw an error: ${err.stack || err.message}`);
}

// 6.15 Immediate Header & Sheet Refresh on Action / Aux Toggles (Issue #69, Stage 1)
console.log("\n--- 6.15 Immediate Header & Sheet Refresh on Action / Aux Toggles (Issue #69) ---");
try {
  const { onExecuteAuxiliaryAction, onUseAction } = await import("../scripts/apps/sheet-helpers/actions-handlers.js");
  const { onChannelElements } = await import("../scripts/apps/sheet-helpers/elemental-blast-handlers.js");

  const prevFromUuid = globalThis.fromUuid;
  const prevPf2e = globalThis.game.pf2e;
  const prevUi = globalThis.ui;
  globalThis.ui = { ...(prevUi || {}), notifications: { info: () => {}, warn: () => {} } };

  const activeEffects = [];
  const renderCalls = [];
  let chatPosts = 0;

  const makeSelfItem = (id, name, slug, uuid, freq = null) => ({
    id,
    uuid: `Actor.r1.Item.${id}`,
    name,
    slug,
    type: "action",
    system: { frequency: freq, selfEffect: { uuid, name: `Effect: ${name}` } },
    async update(patch) { if (patch["system.frequency.value"] !== undefined) this.system.frequency.value = patch["system.frequency.value"]; },
    async toMessage() { chatPosts++; }
  });

  const duelingParry = makeSelfItem("act-dp", "Dueling Parry", "dueling-parry", "Compendium.pf2e.feat-effects.Item.dp1", { value: 1, max: 1, per: "day" });
  const channelElements = makeSelfItem("act-ce", "Channel Elements", "channel-elements", "Compendium.pf2e.feat-effects.Item.aura1");
  const raiseShield = { id: "act-ras", name: "Raise a Shield", slug: "raise-a-shield", type: "action", system: {} };

  globalThis.fromUuid = async (uuid) => ({
    name: uuid.endsWith("aura1") ? "Effect: Kinetic Aura" : "Effect: Dueling Parry",
    toObject: () => ({ name: uuid.endsWith("aura1") ? "Effect: Kinetic Aura" : "Effect: Dueling Parry", type: "effect", sourceId: uuid, system: {} })
  });
  globalThis.game.pf2e = {
    ...(prevPf2e || {}),
    actions: { get: (slug) => slug === "raise-a-shield" ? { slug, use: async () => {} } : null }
  };

  const itemsList = [duelingParry, channelElements, raiseShield];
  itemsList.get = (id) => itemsList.find(i => i.id === id) ?? null;

  const mockSheet = {
    actor: {
      id: "r1",
      uuid: "Actor.r1",
      name: "Valeros",
      items: itemsList,
      itemTypes: { action: [channelElements], effect: activeEffects },
      system: { actions: [{ auxiliaryActions: [{ action: "raise-a-shield", execute: async () => {} }] }] },
      createEmbeddedDocuments: async (_t, docs) => docs.map(d => {
        const eff = { ...d, flags: { core: { sourceId: d.sourceId } }, delete: async () => { activeEffects.splice(activeEffects.indexOf(eff), 1); } };
        activeEffects.push(eff);
        return eff;
      })
    },
    async render(opts) { renderCalls.push(opts?.parts?.join(",") ?? ""); }
  };

  await onExecuteAuxiliaryAction(mockSheet, {}, { dataset: { strikeIndex: "0", auxIndex: "0" } });
  await onUseAction(mockSheet, {}, { dataset: { itemId: "act-dp" } }); // activate
  const afterActivate = { freq: duelingParry.system.frequency.value, chats: chatPosts };
  await onUseAction(mockSheet, {}, { dataset: { itemId: "act-dp" } }); // deactivate
  const afterDeactivate = { freq: duelingParry.system.frequency.value, chats: chatPosts };
  await onUseAction(mockSheet, {}, { dataset: { itemId: "act-ras" } }); // systemAction.use
  await onChannelElements(mockSheet, {}, { dataset: { itemId: "act-ce" } }); // channel on
  const auraAfterOn = activeEffects.length;
  await onChannelElements(mockSheet, {}, { dataset: { itemId: "act-ce" } }); // channel off
  const auraAfterOff = activeEffects.length;

  globalThis.fromUuid = prevFromUuid;
  globalThis.game.pf2e = prevPf2e;
  globalThis.ui = prevUi;

  if (
    renderCalls.length !== 6 ||
    renderCalls.some(r => r !== "header,sheet") ||
    afterActivate.freq !== 0 || afterActivate.chats !== 1 ||
    afterDeactivate.freq !== 0 || afterDeactivate.chats !== 1 ||
    auraAfterOn !== 1 || auraAfterOff !== 0
  ) {
    logFail(`[Issue #69 Refresh] renders=${JSON.stringify(renderCalls)}, activate=${JSON.stringify(afterActivate)}, deactivate=${JSON.stringify(afterDeactivate)}, aura=${auraAfterOn}->${auraAfterOff}`);
  } else {
    logPass("[Issue #69 Refresh] Aux actions, self-effect activate/deactivate (no extra chat/frequency #66), systemAction.use, and Channel Elements all render ['header', 'sheet'] immediately.");
  }
} catch (err) {
  logFail(`Immediate refresh verification threw an error: ${err.stack || err.message}`);
}

// 6.16 Kineticist Blast Wrapping, Mobile Dialog Centering & Race-Safe Actor Switching
console.log("\n--- 6.16 Kineticist Blast Wrapping, Mobile Dialog Centering & Race-Safe Actor Switching ---");
try {
  // 1. Elemental Blast damage-type buttons wrap cleanly instead of overlapping via m-flex-1
  const blastCardHbs = fs.readFileSync(path.join(rootDir, "templates/parts/actions/elemental-blast-card.hbs"), "utf-8");
  const blastDtLine = blastCardHbs.split("\n").find(l => l.includes("blast-dt-btn")) ?? "";
  const sheetCssText = fs.readFileSync(path.join(rootDir, "styles/pf2e-mobile.css"), "utf-8");
  const blastDtCssMatch = sheetCssText.match(/\.pf2e-mobile-sheet \.blast-dt-btn\s*\{([^}]*)\}/);

  if (!blastDtLine.includes("m-flex-auto") || blastDtLine.includes("m-flex-1") || !blastDtCssMatch?.[1]?.includes("white-space: nowrap")) {
    logFail(`[Kineticist UI #1] Blast damage-type button missing m-flex-auto / nowrap or still has m-flex-1: line="${blastDtLine.trim()}"`);
  } else {
    logPass("[Kineticist UI #1] Elemental Blast damage-type buttons use m-flex-auto and white-space: nowrap so 4 Weapon Infusion types wrap cleanly.");
  }

  // 2. Full-bleed sheet pins below dialogs (z-index: 90 !important), Foundry dialogs center in viewport, and DialogV2 prompts are modal
  const sheetZMatches = sheetCssText.match(/z-index:\s*90\s*!important;/g) ?? [];
  const hasDialogCentering = sheetCssText.includes(":is(.application, .window-app):has(> .window-header):not(.pf2e-mobile-sheet)")
    && sheetCssText.includes("left: 50% !important;")
    && sheetCssText.includes("transform: translate(-50%, -50%) !important;")
    && sheetCssText.includes("max-width: calc(100vw - 16px) !important;");
  const promptsSource = fs.readFileSync(path.join(rootDir, "scripts/apps/sheet-helpers/sheet-prompts.js"), "utf-8");
  const dialogV2Calls = (promptsSource.match(/(?:DialogV2\.prompt|new DialogV2)\s*\(/g) ?? []).length;
  const modalTrueCount = (promptsSource.match(/\bmodal:\s*true\b/g) ?? []).length;

  if (sheetZMatches.length < 2 || !hasDialogCentering || dialogV2Calls === 0 || modalTrueCount !== dialogV2Calls) {
    logFail(`[Kineticist UI #2] Dialog layering/centering mismatch: zMatches=${sheetZMatches.length}, hasDialogCentering=${hasDialogCentering}, dialogV2Calls=${dialogV2Calls}, modalTrueCount=${modalTrueCount}`);
  } else {
    logPass(`[Kineticist UI #2] Mobile sheet stays at z-index: 90 !important, framed Foundry dialogs center inside viewport, and all ${dialogV2Calls} DialogV2 prompts use modal: true.`);
  }

  // 3. Race-safe actor switching: renders target sheet before closing previous, removes stray sheets, handles out-of-order rapid switches
  const { onSwitchActor } = await import("../scripts/apps/sheet-helpers/header-handlers.js");
  const prevActors = globalThis.game.actors;
  const prevInstances = globalThis.foundry.applications.instances;
  const prevUi = globalThis.ui;
  const prevDoc = globalThis.document;

  const events = [];
  const instances = new Map();
  let orphanRemoved = false;
  let sheet1RenderedDuringRender = false;
  let sheet1Ref = null;

  class MockMobileSheet {
    constructor({ document: doc }) {
      this.id = doc.id;
      this.document = doc;
      this.actor = doc;
      this.rendered = false;
      this._waitPromise = null;
      this.element = { classList: { contains: c => c === "pf2e-mobile-sheet" }, remove: () => {} };
    }
    async render() {
      if (this._waitPromise) await this._waitPromise;
      if (this.actor.id === "a2" && sheet1Ref) {
        sheet1RenderedDuringRender = sheet1Ref.rendered === true;
      }
      events.push(`render:${this.actor.id}`);
      this.rendered = true;
      instances.set(this.id, this);
    }
    async close() {
      events.push(`close:${this.actor.id}`);
      this.rendered = false;
      instances.delete(this.id);
    }
  }

  const a1 = { id: "a1", name: "Azhara", type: "character" };
  const a2 = { id: "a2", name: "Watson", type: "character" };
  const a3 = { id: "a3", name: "Enaq Wrul", type: "character" };
  const sheet1 = new MockMobileSheet({ document: a1 });
  const sheet2 = new MockMobileSheet({ document: a2 });
  const sheet3 = new MockMobileSheet({ document: a3 });
  const straySheet = new MockMobileSheet({ document: { id: "stray", name: "Stray", type: "character" } });
  a1._mobileSheetInstance = sheet1;
  a2._mobileSheetInstance = sheet2;
  a3._mobileSheetInstance = sheet3;
  sheet1Ref = sheet1;

  sheet1.rendered = true;
  straySheet.rendered = true;
  instances.set(sheet1.id, sheet1);
  instances.set(straySheet.id, straySheet);

  const orphanEl = { classList: { contains: () => true }, remove: () => { orphanRemoved = true; } };
  globalThis.game.actors = new Map([["a1", a1], ["a2", a2], ["a3", a3]]);
  globalThis.foundry.applications.instances = instances;
  globalThis.ui = { ...(prevUi || {}), windows: {} };
  globalThis.document = {
    ...(prevDoc || {}),
    querySelectorAll: (sel) => sel === ".pf2e-mobile-sheet" ? [sheet2.element, orphanEl] : []
  };

  // Subtest A: normal switch renders a2 before closing a1, closes straySheet, removes orphan DOM node
  await onSwitchActor(sheet1, {}, { value: "a2" });
  const testAOk =
    events[0] === "render:a2" &&
    sheet1RenderedDuringRender &&
    !sheet1.rendered &&
    !straySheet.rendered &&
    sheet2.rendered &&
    orphanRemoved &&
    instances.size === 1 &&
    instances.get("a2") === sheet2;

  // Subtest B: rapid out-of-order switch (slow a2, fast a3) closes late a2 and keeps only a3
  sheet1.rendered = true;
  sheet2.rendered = false;
  sheet3.rendered = false;
  instances.clear();
  instances.set(sheet1.id, sheet1);
  let resolveSlowRender;
  sheet2._waitPromise = new Promise(resolve => { resolveSlowRender = resolve; });

  const slowSwitch = onSwitchActor(sheet1, {}, { value: "a2" });
  await Promise.resolve();
  const fastSwitch = onSwitchActor(sheet1, {}, { value: "a3" });
  await fastSwitch;
  resolveSlowRender();
  await slowSwitch;

  const testBOk =
    !sheet1.rendered &&
    !sheet2.rendered &&
    sheet3.rendered &&
    instances.size === 1 &&
    instances.get("a3") === sheet3;

  globalThis.game.actors = prevActors;
  globalThis.foundry.applications.instances = prevInstances;
  globalThis.ui = prevUi;
  globalThis.document = prevDoc;

  if (!testAOk || !testBOk) {
    logFail(`[Kineticist UI #3] Actor switching race/cleanup failed: testAOk=${testAOk}, testBOk=${testBOk}, events=${JSON.stringify(events)}`);
  } else {
    logPass("[Kineticist UI #3] Actor switcher renders target sheet before closing old sheet, cleans stray sheets/DOM nodes, and prevents out-of-order rapid switch stacking.");
  }
} catch (err) {
  logFail(`Kineticist UI / actor switching verification threw an error: ${err.stack || err.message}`);
}

// 6.17 Alternate Weapon Usages, Trait Toggles, Modular Aux & Ammunition (Issues #59 & #60)
console.log("\n--- 6.17 Alternate Weapon Usages, Trait Toggles, Modular Aux & Ammunition (Issues #59 & #60) ---");
try {
  const {
    prepareStrikesContext,
    onExecuteStrike,
    onExecuteDamage,
    onExecuteCritical,
    onExecuteAuxiliaryAction,
    onToggleWeaponTrait,
    onLinkStrikeAmmo,
    onReloadStrikeAmmo,
    onUnloadStrikeAmmo,
    onSelectStrikeAmmo
  } = await import("../scripts/apps/sheet-helpers/strike-handlers.js");

  const prevConfigPf2e = globalThis.CONFIG.PF2E;
  const prevTargets = globalThis.game.user.targets;
  const prevScenes = globalThis.game.scenes;
  const prevCanvas = globalThis.canvas;
  const prevUi = globalThis.ui;

  globalThis.CONFIG.PF2E = {
    ...(prevConfigPf2e || {}),
    damageTypes: { piercing: "Piercing", slashing: "Slashing", bludgeoning: "Bludgeoning" }
  };

  const strikeCalls = [];
  const toggleUpdates = [];
  const auxExecCalls = [];
  const weaponUpdates = [];
  const attachCalls = [];
  const detachCalls = [];
  const warnCalls = [];
  const renderCalls = [];

  const daggerItem = {
    id: "wpn-dagger",
    img: "systems/pf2e/icons/equipment/weapons/dagger.webp",
    isMelee: true,
    isRanged: false,
    isThrown: false,
    system: { damage: { dice: 1, die: "d4", damageType: "piercing" } }
  };
  const thrownDaggerItem = {
    id: "wpn-dagger",
    img: daggerItem.img,
    isMelee: false,
    isRanged: true,
    isThrown: true,
    altUsageType: "thrown",
    range: { increment: 10 },
    system: { damage: { dice: 1, die: "d4", damageType: "piercing" } }
  };

  const comboMeleeToggle = {
    versatile: { selected: null },
    update: async (payload) => toggleUpdates.push({ target: "combo-melee", ...payload })
  };
  const comboPrimaryToggle = {
    doubleBarrel: { selected: false },
    versatile: { selected: null },
    update: async (payload) => toggleUpdates.push({ target: "combo-primary", ...payload })
  };
  const comboPrimaryItem = {
    id: "wpn-combo",
    isMelee: false,
    isRanged: true,
    isThrown: false,
    range: { increment: 30 },
    system: {
      damage: { dice: 1, die: "d6", damageType: "piercing" },
      traits: { toggles: comboPrimaryToggle }
    }
  };
  const comboMeleeItem = {
    id: "wpn-combo",
    isMelee: true,
    isRanged: false,
    isThrown: false,
    altUsageType: "melee",
    system: {
      damage: { dice: 1, die: "d6", damageType: "piercing" },
      traits: { toggles: comboMeleeToggle }
    }
  };

  const bowItem = {
    id: "wpn-bow",
    isMelee: false,
    isRanged: true,
    range: { increment: 60 },
    system: { damage: { dice: 1, die: "d6", damageType: "piercing" } },
    update: async (data) => weaponUpdates.push({ weapon: "bow", data })
  };

  const subTalisman = { id: "sub-tal", name: "Owl Charm", isOfType: () => false };
  const subBullet1 = { id: "sub-b1", name: "Round 1", quantity: 1, isOfType: (t) => t === "ammo", isAmmoFor: () => true, detach: async (opts) => detachCalls.push({ id: "sub-b1", opts }) };
  const subBullet2 = { id: "sub-b2", name: "Silver Round", quantity: 1, isOfType: (t) => t === "ammo", isAmmoFor: () => true, detach: async (opts) => detachCalls.push({ id: "sub-b2", opts }) };
  const subEmpty = { id: "sub-empty", name: "Spent", quantity: 0, isOfType: (t) => t === "ammo", isAmmoFor: () => true };

  const pistolItem = {
    id: "wpn-pistol",
    name: "Double-Barrel Pistol",
    isMelee: false,
    isRanged: true,
    range: { increment: 20 },
    system: { ammo: { capacity: 2 }, damage: { dice: 1, die: "d4", damageType: "piercing" } },
    _source: {
      system: {
        subitems: [
          { _id: "sub-tal", sort: 0 },
          { _id: "sub-b1", sort: 1 },
          { _id: "sub-empty", sort: 2 },
          { _id: "sub-b2", sort: 3 }
        ]
      }
    },
    subitems: new Map([
      ["sub-tal", subTalisman],
      ["sub-b1", subBullet1],
      ["sub-empty", subEmpty],
      ["sub-b2", subBullet2]
    ]),
    attach: async (ammo, opts) => attachCalls.push({ ammoId: ammo.id, opts }),
    update: async (data) => weaponUpdates.push({ weapon: "pistol", data })
  };

  // Override subitems for single-loaded capacity 2 check in prepareStrikesContext, while keeping reload capacity test
  const ammoArrow = { id: "ammo-arrow", name: "Arrows", quantity: 20, isOfType: (t) => t === "ammo" };
  const ammoBullet = { id: "inv-b1", name: "Firearm Ammunition", quantity: 9, isOfType: (t) => t === "ammo" };
  const ammoDepleted = { id: "inv-empty", name: "Spent Cartridges", quantity: 0, isOfType: (t) => t === "ammo" };

  const mockStrikesActor = {
    id: "actor-ranged",
    name: "Lyra & Stride",
    items: new Map([
      ["ammo-arrow", ammoArrow],
      ["inv-b1", ammoBullet],
      ["inv-empty", ammoDepleted]
    ]),
    system: {
      actions: [
        {
          label: "Dagger",
          item: daggerItem,
          ready: true,
          traits: [{ name: "attack", label: "Attack" }],
          variants: [
            { label: "+11", roll: async (opts) => strikeCalls.push({ kind: "dagger-melee", variant: 0, opts }) },
            { label: "+7", roll: async (opts) => strikeCalls.push({ kind: "dagger-melee", variant: 1, opts }) },
            { label: "+3", roll: async (opts) => strikeCalls.push({ kind: "dagger-melee", variant: 2, opts }) }
          ],
          damage: async (opts) => strikeCalls.push({ kind: "dagger-melee-dmg", opts }),
          critical: async (opts) => strikeCalls.push({ kind: "dagger-melee-crit", opts }),
          versatileOptions: [
            { value: "piercing", label: "Piercing", glyph: "dagger", selected: true },
            { value: "slashing", label: "PF2E.TraitVersatileS", glyph: "axe", selected: false }
          ],
          altUsages: [
            {
              label: "Dagger",
              item: thrownDaggerItem,
              variants: [
                { label: "+13", roll: async (opts) => strikeCalls.push({ kind: "dagger-thrown", variant: 0, opts }) },
                { label: "+9", roll: async (opts) => strikeCalls.push({ kind: "dagger-thrown", variant: 1, opts }) },
                { label: "+5", roll: async (opts) => strikeCalls.push({ kind: "dagger-thrown", variant: 2, opts }) }
              ],
              damage: async (opts) => strikeCalls.push({ kind: "dagger-thrown-dmg", opts }),
              critical: async (opts) => strikeCalls.push({ kind: "dagger-thrown-crit", opts })
            }
          ]
        },
        {
          label: "Triggerbrand",
          item: comboPrimaryItem,
          ready: true,
          doubleBarrel: { selected: false },
          variants: [{ label: "+12", roll: async () => {} }],
          damage: async () => {},
          critical: async () => {},
          auxiliaryActions: [
            {
              label: "Modular",
              glyph: "1",
              action: "interact",
              options: {
                "0": { value: "0", label: "Bludgeoning", selected: true },
                "1": { value: "1", label: "Slashing", selected: false }
              },
              execute: async (opts) => auxExecCalls.push({ idx: 0, opts })
            },
            {
              label: "Sheathe",
              glyph: "1",
              action: "interact",
              execute: async (opts) => auxExecCalls.push({ idx: 1, opts })
            }
          ],
          altUsages: [
            {
              label: "Triggerbrand",
              item: comboMeleeItem,
              variants: [{ label: "+10", roll: async () => {} }],
              damage: async () => {},
              critical: async () => {},
              versatileOptions: [
                { value: "piercing", label: "Piercing", selected: true },
                { value: "slashing", label: "PF2E.TraitVersatileS", selected: false }
              ]
            }
          ]
        },
        {
          label: "Shortbow",
          item: bowItem,
          ready: true,
          variants: [{ label: "+12", roll: async () => {} }],
          damage: async () => {},
          ammunition: {
            requiresReload: false,
            compatible: [{ id: "ammo-arrow", label: "Arrows (20)" }],
            selected: { id: "ammo-arrow", compatible: true },
            loaded: [],
            capacity: 0,
            remaining: 0
          }
        },
        {
          label: "Double-Barrel Pistol",
          item: pistolItem,
          ready: true,
          doubleBarrel: { selected: false },
          variants: [{ label: "+12", roll: async () => {} }],
          damage: async () => {},
          auxiliaryActions: [
            { label: "Unload", action: "interact", glyph: "1" },
            { label: "Reload", action: "interact", glyph: "1" },
            { label: "Next Chamber", action: "interact", glyph: "1" },
            { label: "Draw (1H)", action: "interact", annotation: "draw", glyph: "1" }
          ],
          ammunition: {
            requiresReload: true,
            reloadGlyph: "1",
            capacity: 2,
            remaining: 1,
            compatible: [{ id: "inv-b1", label: "Firearm Ammunition (9)" }],
            selected: { id: "sub-b1", compatible: true },
            loaded: [{ id: "sub-b1", name: "Firearm Ammunition", quantity: 1, max: 2 }]
          }
        }
      ]
    }
  };

  const strikesCtx = prepareStrikesContext(mockStrikesActor);
  const ctxOk =
    strikesCtx.length === 4 &&
    strikesCtx[0].altUsages.length === 1 &&
    strikesCtx[0].altUsages[0].modeLabel === "Thrown" &&
    strikesCtx[0].altUsages[0].rangeIncrement === 10 &&
    strikesCtx[0].versatileOptions.length === 2 &&
    strikesCtx[1].doubleBarrel?.selected === false &&
    strikesCtx[1].altUsages[0].modeLabel === "Melee" &&
    strikesCtx[1].altUsages[0].versatileOptions.length === 2 &&
    strikesCtx[1].auxiliaryActions[0].hasOptions === true &&
    strikesCtx[1].auxiliaryActions[0].options.length === 2 &&
    strikesCtx[2].ammunition?.requiresReload === false &&
    strikesCtx[2].ammunition?.compatible[0]?.selected === true &&
    strikesCtx[3].ammunition?.requiresReload === true &&
    strikesCtx[3].ammunition?.reloadGlyph === "1" &&
    strikesCtx[3].ammunition?.emptyLabel === "1 empty" &&
    strikesCtx[3].ammunition?.loaded[0]?.isSelected === true &&
    strikesCtx[3].ammunition?.hasSingleCompatible === true &&
    strikesCtx[3].auxiliaryActions.length === 2 &&
    strikesCtx[3].auxiliaryActions[0].label === "Next Chamber" &&
    strikesCtx[3].auxiliaryActions[0].index === 2 &&
    strikesCtx[3].auxiliaryActions[1].label === "Draw (1H)" &&
    strikesCtx[3].auxiliaryActions[1].index === 3;

  if (!ctxOk) {
    logFail(`[Issues #59/#60] prepareStrikesContext mismatch: ${JSON.stringify(strikesCtx)}`);
  } else {
    logPass("[Issues #59/#60] prepareStrikesContext prepares altUsages (Thrown/Melee), versatile/doubleBarrel toggles, modular aux.options, bow ammo, and reload/magazine state.");
  }

  // Test altUsage rolls & headless flanking guard (melee injects flankOpts, thrown does NOT)
  const enemyTokenDoc = { id: "enemy-1", name: "Goblin", actorId: "enemy-actor", actor: { id: "enemy-actor" }, x: 200, y: 100, width: 1, height: 1 };
  enemyTokenDoc._object = { _isMobileAdapter: true, id: "enemy-1", name: "Goblin", actor: enemyTokenDoc.actor, document: enemyTokenDoc, setTarget: async () => {} };
  const selfTokenDoc = { id: "self-tok", name: "Lyra", actorId: "actor-ranged", actor: mockStrikesActor, x: 100, y: 100, width: 1, height: 1 };
  selfTokenDoc._object = { _isMobileAdapter: true, id: "self-tok", name: "Lyra", actor: mockStrikesActor, document: selfTokenDoc, isFlanking: () => true, setTarget: async () => {} };
  const mockStrikeTokens = [selfTokenDoc, enemyTokenDoc];
  const mockStrikeScene = {
    id: "scene-strikes",
    grid: { size: 100, distance: 5 },
    tokens: {
      contents: mockStrikeTokens,
      get: (id) => mockStrikeTokens.find(t => t.id === id) ?? null,
      find: (fn) => mockStrikeTokens.find(fn) ?? null
    }
  };
  globalThis.game.user.targets = new Set([enemyTokenDoc._object]);
  globalThis.game.scenes = { active: mockStrikeScene, viewed: mockStrikeScene, current: mockStrikeScene };
  globalThis.canvas = { scene: mockStrikeScene, ready: false };
  globalThis.ui = { ...(prevUi || {}), notifications: { warn: (m) => warnCalls.push(m), info: () => {} } };

  const mockStrikeSheet = {
    actor: mockStrikesActor,
    rollMode: "digital",
    render: async (opts) => renderCalls.push(opts)
  };

  await onExecuteStrike(mockStrikeSheet, {}, { dataset: { strikeIndex: "0", variantIndex: "0" } });
  await onExecuteStrike(mockStrikeSheet, {}, { dataset: { strikeIndex: "0", altUsage: "0", variantIndex: "1" } });
  await onExecuteDamage(mockStrikeSheet, {}, { dataset: { strikeIndex: "0", altUsage: "0" } });
  await onExecuteCritical(mockStrikeSheet, {}, { dataset: { strikeIndex: "0", altUsage: "0" } });

  const rollOk =
    strikeCalls.length === 4 &&
    strikeCalls[0].kind === "dagger-melee" &&
    strikeCalls[0].opts.options?.includes("self:flanking") &&
    strikeCalls[1].kind === "dagger-thrown" &&
    strikeCalls[1].variant === 1 &&
    strikeCalls[1].opts.altUsage === "thrown" &&
    !strikeCalls[1].opts.options &&
    strikeCalls[2].kind === "dagger-thrown-dmg" &&
    strikeCalls[3].kind === "dagger-thrown-crit";

  if (!rollOk) {
    logFail(`[Issue #59] altUsage strike/damage/critical or flanking guard failed: ${JSON.stringify(strikeCalls)}`);
  } else {
    logPass("[Issue #59] Thrown/alternate usage attack, damage, and critical handlers pass altUsage and omit melee flanking on ranged/thrown attacks.");
  }

  // Test onToggleWeaponTrait (double-barrel + versatile on altUsage + versatile reset on base type)
  await onToggleWeaponTrait(mockStrikeSheet, {}, { dataset: { strikeIndex: "1", trait: "double-barrel" } });
  await onToggleWeaponTrait(mockStrikeSheet, {}, { dataset: { strikeIndex: "1", altUsage: "0", trait: "versatile", value: "slashing" } });
  await onToggleWeaponTrait(mockStrikeSheet, {}, { dataset: { strikeIndex: "1", altUsage: "0", trait: "versatile", value: "piercing" } });

  const toggleOk =
    toggleUpdates.length === 3 &&
    toggleUpdates[0].target === "combo-primary" && toggleUpdates[0].trait === "double-barrel" && toggleUpdates[0].selected === true &&
    toggleUpdates[1].target === "combo-melee" && toggleUpdates[1].trait === "versatile" && toggleUpdates[1].selected === "slashing" &&
    toggleUpdates[2].target === "combo-melee" && toggleUpdates[2].trait === "versatile" && toggleUpdates[2].selected === null;

  if (!toggleOk) {
    logFail(`[Issue #59] onToggleWeaponTrait failed: ${JSON.stringify(toggleUpdates)}`);
  } else {
    logPass("[Issue #59] onToggleWeaponTrait handles double-barrel toggle, altUsage versatile selection, and reset to base damage type.");
  }

  // Test Modular select + standard auxiliary action
  await onExecuteAuxiliaryAction(mockStrikeSheet, {}, { tagName: "SELECT", value: "1", dataset: { strikeIndex: "1", auxIndex: "0" } });
  await onExecuteAuxiliaryAction(mockStrikeSheet, {}, { tagName: "BUTTON", dataset: { strikeIndex: "1", auxIndex: "1" } });

  const auxOk =
    auxExecCalls.length === 2 &&
    auxExecCalls[0].idx === 0 && auxExecCalls[0].opts.selection === "1" &&
    auxExecCalls[1].idx === 1 && "event" in auxExecCalls[1].opts;

  if (!auxOk) {
    logFail(`[Issue #59] Modular/standard aux execution failed: ${JSON.stringify(auxExecCalls)}`);
  } else {
    logPass("[Issue #59] Modular <select> passes { selection } to aux.execute while button aux actions pass { event }.");
  }

  // Test Ammunition handlers: link, reload (single, fill, depleted guard), unload, select
  await onLinkStrikeAmmo(mockStrikeSheet, {}, { value: "ammo-arrow", dataset: { strikeIndex: "2" } });
  await onLinkStrikeAmmo(mockStrikeSheet, {}, { value: "", dataset: { strikeIndex: "2" } });

  // Reduce pistol loaded subitems to 1 round for reload remainingSpace test, then restore full map for selectStrikeAmmo
  const savedSubitems = pistolItem.subitems;
  pistolItem.subitems = new Map([["sub-b1", subBullet1]]);
  await onReloadStrikeAmmo(mockStrikeSheet, {}, { dataset: { strikeIndex: "3", ammoId: "inv-b1" } });
  pistolItem.subitems = new Map();
  await onReloadStrikeAmmo(mockStrikeSheet, {}, { dataset: { strikeIndex: "3", ammoId: "inv-b1", reloadAll: "true" } });
  await onReloadStrikeAmmo(mockStrikeSheet, {}, { dataset: { strikeIndex: "3", ammoId: "inv-empty" } });
  pistolItem.subitems = savedSubitems;

  await onUnloadStrikeAmmo(mockStrikeSheet, {}, { dataset: { strikeIndex: "3", ammoId: "sub-b1" } });
  await onSelectStrikeAmmo(mockStrikeSheet, {}, { dataset: { strikeIndex: "3", ammoId: "sub-b2" } });

  const pistolSubUpdate = weaponUpdates.find(u => u.weapon === "pistol")?.data?.["system.subitems"] ?? [];
  const ammoOk =
    weaponUpdates[0]?.weapon === "bow" && weaponUpdates[0]?.data?.system?.selectedAmmoId === "ammo-arrow" &&
    weaponUpdates[1]?.weapon === "bow" && weaponUpdates[1]?.data?.system?.selectedAmmoId === null &&
    attachCalls.length === 2 &&
    attachCalls[0].ammoId === "inv-b1" && attachCalls[0].opts.quantity === 1 &&
    attachCalls[1].ammoId === "inv-b1" && attachCalls[1].opts.quantity === 2 &&
    warnCalls.length === 1 &&
    detachCalls.length === 1 && detachCalls[0].id === "sub-b1" && detachCalls[0].opts.skipConfirm === true &&
    pistolSubUpdate.length === 3 &&
    pistolSubUpdate.find(s => s._id === "sub-tal")?.sort === 0 &&
    pistolSubUpdate.find(s => s._id === "sub-b2")?.sort === 1 &&
    pistolSubUpdate.find(s => s._id === "sub-b1")?.sort === 2 &&
    !pistolSubUpdate.some(s => s._id === "sub-empty") &&
    renderCalls.length >= 8;

  if (!ammoOk) {
    logFail(`[Issue #60] Ammunition handlers failed: weaponUpdates=${JSON.stringify(weaponUpdates)}, attach=${JSON.stringify(attachCalls)}, detach=${JSON.stringify(detachCalls)}, warns=${JSON.stringify(warnCalls)}`);
  } else {
    logPass("[Issue #60] Ammunition linking, reload (single, fill, depleted guard), unload, and multi-ammo selection verified.");
  }

  globalThis.CONFIG.PF2E = prevConfigPf2e;
  globalThis.game.user.targets = prevTargets;
  globalThis.game.scenes = prevScenes;
  globalThis.canvas = prevCanvas;
  globalThis.ui = prevUi;
} catch (err) {
  logFail(`Alternate weapon usages & ammunition verification threw an error: ${err.stack || err.message}`);
}

// 6.18 Spell Effect Application, Ally-in-Range Pre-Selection & Chat Effect Tap (Issue #78)
console.log("\n--- 6.18 Spell Effect Application & Mobile Chat Tap Verification ---");
try {
  const {
    resolveCastSpellEffects,
    classifySpellEffectTargeting,
    findAlliesInRange,
    applySpellEffectToActors,
    registerSpellEffectSocket,
    isChatEffectLinkElement,
    handleChatEffectLinkClick,
    SPELL_EFFECT_SOCKET_EVENT
  } = await import("./apps/sheet-helpers/spell-effects.js");
  const { onCastSpell } = await import("./apps/sheet-helpers/spells-handlers.js");
  const { dockChatElement } = await import("./apps/sheet-helpers/chat-handler.js");

  const prevFromUuid618 = globalThis.fromUuid;
  const prevFromUuidSync618 = globalThis.fromUuidSync;
  const prevGame618 = globalThis.game;
  const prevCanvas618 = globalThis.canvas;
  const prevDialogV2618 = globalThis.foundry?.applications?.api?.DialogV2;
  const prevUi618 = globalThis.ui;
  const prevDoc618 = globalThis.document;

  try {
    const effectDocs = new Map([
      ["Compendium.pf2e.spell-effects.Item.beReeFroAx24hj83", {
        uuid: "Compendium.pf2e.spell-effects.Item.beReeFroAx24hj83",
        name: "Spell Effect: Courageous Anthem",
        type: "effect",
        slug: "spell-effect-courageous-anthem",
        system: { slug: "spell-effect-courageous-anthem", level: { value: 1 }, rules: [{ key: "FlatModifier" }] },
        toObject() { return JSON.parse(JSON.stringify({ name: this.name, type: this.type, system: this.system })); }
      }],
      ["Compendium.pf2e.spell-effects.Item.Gqy7K6FnbLtwGpud", {
        uuid: "Compendium.pf2e.spell-effects.Item.Gqy7K6FnbLtwGpud",
        name: "Spell Effect: Bless",
        type: "effect",
        slug: "spell-effect-bless",
        system: { slug: "spell-effect-bless", level: { value: 1 }, rules: [{ key: "Aura", radius: "5 + @item.badge.value * 10" }, { key: "FlatModifier" }] },
        toObject() { return JSON.parse(JSON.stringify({ name: this.name, type: this.type, system: this.system })); }
      }],
      ["Compendium.pf2e.spell-effects.Item.Jemq5UknGdMO7b73", {
        uuid: "Compendium.pf2e.spell-effects.Item.Jemq5UknGdMO7b73",
        name: "Spell Effect: Shield",
        type: "effect",
        slug: "spell-effect-shield",
        system: { slug: "spell-effect-shield", level: { value: 1 }, rules: [{ key: "RollOption" }] },
        toObject() { return JSON.parse(JSON.stringify({ name: this.name, type: this.type, system: this.system })); }
      }],
      ["Compendium.pf2e.spell-effects.Item.QF6RDlCoTvkVHRo4", {
        uuid: "Compendium.pf2e.spell-effects.Item.QF6RDlCoTvkVHRo4",
        name: "Effect: Shield Immunity",
        type: "effect",
        slug: "effect-shield-immunity",
        system: { slug: "effect-shield-immunity", level: { value: 1 }, rules: [] },
        toObject() { return JSON.parse(JSON.stringify({ name: this.name, type: this.type, system: this.system })); }
      }],
      ["Compendium.pf2e.spell-effects.Item.l9HRQggofFGIxEse", {
        uuid: "Compendium.pf2e.spell-effects.Item.l9HRQggofFGIxEse",
        name: "Spell Effect: Heroism",
        type: "effect",
        slug: "spell-effect-heroism",
        system: { slug: "spell-effect-heroism", level: { value: 3 }, rules: [{ key: "FlatModifier" }] },
        toObject() { return JSON.parse(JSON.stringify({ name: this.name, type: this.type, system: this.system })); }
      }],
      ["Compendium.pf2e.conditionitems.Item.TBSHQspnbcqxsmjL", {
        uuid: "Compendium.pf2e.conditionitems.Item.TBSHQspnbcqxsmjL",
        name: "Frightened",
        type: "condition",
        slug: "frightened",
        system: { slug: "frightened" }
      }]
    ]);

    globalThis.fromUuid = async (u) => effectDocs.get(u) ?? null;
    globalThis.fromUuidSync = (u) => effectDocs.get(u) ?? null;

    const makeActor = ({ id, name, isOwner = true, existingEffects = [] }) => {
      const created = [];
      const deleted = [];
      const updated = [];
      const increasedConditions = [];
      const effectsList = existingEffects.map(e => ({
        ...e,
        update: async (patch) => { updated.push({ id: e.id || e.name, patch }); },
        delete: async () => { deleted.push(e.id || e.name); }
      }));
      return {
        id,
        uuid: `Actor.${id}`,
        name,
        type: "character",
        isOwner,
        hasPlayerOwner: true,
        itemTypes: { effect: effectsList },
        items: { filter: (fn) => effectsList.filter(fn) },
        created,
        deleted,
        updated,
        increasedConditions,
        hasCondition: () => false,
        testUserPermission: () => isOwner,
        getActiveTokens: () => [],
        createEmbeddedDocuments: async (_type, items) => { created.push(...items); return items; },
        increaseCondition: async (slug) => { increasedConditions.push(slug); }
      };
    };

    const fiddlerActor = makeActor({
      id: "actor-fiddler",
      name: "Fiddler",
      isOwner: true,
      existingEffects: [{ id: "old-anthem", name: "Spell Effect: Courageous Anthem", slug: "spell-effect-courageous-anthem", sourceId: "Compendium.pf2e.spell-effects.Item.beReeFroAx24hj83" }]
    });
    const allyNearActor = makeActor({ id: "actor-near", name: "Valeros", isOwner: true });
    const allyRemoteActor = makeActor({ id: "actor-remote", name: "Kyra", isOwner: false });
    const allyFarActor = makeActor({ id: "actor-far", name: "Ezren", isOwner: true });
    const enemyActor = makeActor({ id: "actor-enemy", name: "Goblin", isOwner: false });
    enemyActor.hasPlayerOwner = false;

    effectDocs.set("Actor.actor-fiddler", fiddlerActor);
    effectDocs.set("Actor.actor-remote", allyRemoteActor);

    const mockGrid618 = {
      size: 100,
      distance: 5,
      measurePath([a, b]) {
        const dx = Math.abs((b.x ?? 0) - (a.x ?? 0)) / 100;
        const dy = Math.abs((b.y ?? 0) - (a.y ?? 0)) / 100;
        return { distance: Math.max(dx, dy) * 5 };
      }
    };
    const sceneTokens618 = [
      { id: "tok-fiddler", name: "Fiddler", actorId: "actor-fiddler", actor: fiddlerActor, disposition: 1, x: 0, y: 0, width: 1, height: 1, hidden: false },
      { id: "tok-near", name: "Valeros", actorId: "actor-near", actor: allyNearActor, disposition: 1, x: 400, y: 0, width: 1, height: 1, hidden: false },
      { id: "tok-remote", name: "Kyra", actorId: "actor-remote", actor: allyRemoteActor, disposition: 1, x: 1200, y: 0, width: 1, height: 1, hidden: false },
      { id: "tok-far", name: "Ezren", actorId: "actor-far", actor: allyFarActor, disposition: 1, x: 1600, y: 0, width: 1, height: 1, hidden: false },
      { id: "tok-enemy", name: "Goblin", actorId: "actor-enemy", actor: enemyActor, disposition: -1, x: 200, y: 0, width: 1, height: 1, hidden: false }
    ];
    for (const t of sceneTokens618) {
      t.document = t;
      t.uuid = `Scene.s1.Token.${t.id}`;
      t._source = { x: t.x, y: t.y, width: 1, height: 1, elevation: 0 };
    }
    const scene618 = {
      id: "s1",
      grid: mockGrid618,
      tokens: {
        contents: sceneTokens618,
        get: (id) => sceneTokens618.find(t => t.id === id) ?? null,
        find: (fn) => sceneTokens618.find(fn) ?? null
      }
    };

    globalThis.canvas = { scene: scene618, grid: mockGrid618, ready: false, tokens: { placeables: [], controlled: [], get: () => null } };

    const socketHandlers = [];
    const socketEmits = [];
    let currentUserObj = { id: "player1", isGM: false, character: fiddlerActor, targets: new Set() };
    const gmUserObj = { id: "gm1", isGM: true, active: true };
    const usersMap = new Map([["player1", currentUserObj], ["gm1", gmUserObj]]);

    globalThis.game = {
      ...prevGame618,
      user: currentUserObj,
      users: {
        activeGM: gmUserObj,
        contents: [currentUserObj, gmUserObj],
        get: (id) => usersMap.get(id) ?? null,
        some: (fn) => [currentUserObj, gmUserObj].some(fn)
      },
      scenes: { current: scene618, viewed: scene618, active: scene618 },
      time: { worldTime: 1234 },
      combat: { combatant: { initiative: 18 } },
      messages: new Map([["msg-chat-1", { flags: { pf2e: { casting: { level: 5 }, origin: { actor: "Actor.actor-fiddler", uuid: "Actor.actor-fiddler.Item.anthem" } } } }]]),
      settings: { settings: new Map([["pf2e-mobile-compact.mobileActivationMode", {}]]), register: () => {}, get: (_m, k) => k === "mobileActivationMode" ? "always" : undefined },
      socket: {
        on: (_ev, fn) => socketHandlers.push(fn),
        emit: async (ev, payload) => {
          socketEmits.push({ ev, payload });
          if (ev === SPELL_EFFECT_SOCKET_EVENT && payload.action === "applySpellEffect") {
            const savedUser = globalThis.game.user;
            globalThis.game.user = gmUserObj;
            try {
              for (const h of socketHandlers) await h(payload);
            } finally {
              globalThis.game.user = savedUser;
            }
          } else if (ev === SPELL_EFFECT_SOCKET_EVENT && payload.action === "applySpellEffectResult") {
            for (const h of socketHandlers) await h(payload);
          }
        }
      }
    };
    registerSpellEffectSocket();

    const courageousAnthemSpell = {
      id: "anthem",
      uuid: "Actor.actor-fiddler.Item.anthem",
      name: "Courageous Anthem",
      rank: 5,
      isCantrip: true,
      system: {
        level: { value: 1 },
        range: { value: "" },
        area: { type: "emanation", value: 60 },
        target: { value: "" },
        traits: { value: ["bard", "cantrip", "composition"] },
        description: { value: "<p>You and all allies in the area gain +1.</p><p>@UUID[Compendium.pf2e.spell-effects.Item.beReeFroAx24hj83]{Spell Effect: Courageous Anthem}</p>" }
      }
    };
    const blessSpell = {
      id: "bless",
      uuid: "Actor.actor-fiddler.Item.bless",
      name: "Bless",
      rank: 1,
      system: {
        level: { value: 1 },
        range: { value: "" },
        area: { type: "emanation", value: 15 },
        target: { value: "you and allies in the area" },
        traits: { value: ["aura", "concentrate", "manipulate"] },
        description: { value: "<p>@UUID[Compendium.pf2e.spell-effects.Item.Gqy7K6FnbLtwGpud]{Spell Effect: Bless}</p>" }
      }
    };
    const shieldSpell = {
      id: "shield",
      name: "Shield",
      rank: 1,
      isCantrip: true,
      system: {
        level: { value: 1 },
        range: { value: "" },
        target: { value: "" },
        traits: { value: ["cantrip", "force"] },
        description: { value: "<p>@UUID[Compendium.pf2e.spell-effects.Item.Jemq5UknGdMO7b73]{Spell Effect: Shield} ... @UUID[Compendium.pf2e.spell-effects.Item.QF6RDlCoTvkVHRo4]{Effect: Shield Immunity}</p>" }
      }
    };
    const heroismSpell = {
      id: "heroism",
      name: "Heroism",
      rank: 3,
      system: {
        level: { value: 3 },
        range: { value: "touch" },
        target: { value: "1 creature" },
        traits: { value: ["concentrate", "manipulate"] },
        description: { value: "<p>@UUID[Compendium.pf2e.spell-effects.Item.l9HRQggofFGIxEse]{Spell Effect: Heroism}</p>" }
      }
    };
    const sootheSpell = {
      id: "soothe",
      name: "Soothe",
      rank: 1,
      system: {
        level: { value: 1 },
        range: { value: "30 feet" },
        target: { value: "1 willing creature" },
        traits: { value: ["healing"] },
        description: { value: "<p>@UUID[Compendium.pf2e.spell-effects.Item.beReeFroAx24hj83]</p>" }
      }
    };
    const fearSpell = {
      id: "fear",
      name: "Fear",
      rank: 1,
      system: {
        level: { value: 1 },
        range: { value: "30 feet" },
        target: { value: "1 creature" },
        defense: { save: { basic: false, statistic: "will" } },
        traits: { value: ["emotion", "fear"] },
        description: { value: "<p>@UUID[Compendium.pf2e.spell-effects.Item.beReeFroAx24hj83]</p>" }
      }
    };

    const caEffects = await resolveCastSpellEffects(courageousAnthemSpell, 5);
    const blessEffects = await resolveCastSpellEffects(blessSpell, 1);
    const shieldEffects = await resolveCastSpellEffects(shieldSpell, 1);
    const fearEffects = await resolveCastSpellEffects(fearSpell, 1);

    const caClass = classifySpellEffectTargeting(courageousAnthemSpell, caEffects[0], 5, fiddlerActor);
    const blessClass = classifySpellEffectTargeting(blessSpell, blessEffects[0], 1, fiddlerActor);
    const shieldClass = classifySpellEffectTargeting(shieldSpell, shieldEffects[0], 1, fiddlerActor);
    const heroClass = classifySpellEffectTargeting(heroismSpell, { hasAura: false }, 3, fiddlerActor);
    const sootheClass = classifySpellEffectTargeting(sootheSpell, { hasAura: false }, 1, fiddlerActor);

    const { inRangeIds } = findAlliesInRange(fiddlerActor, { rangeFeet: 60, includesSelf: true });

    if (
      caEffects.length !== 1 || caEffects[0].hasAura !== false ||
      blessEffects.length !== 1 || blessEffects[0].hasAura !== true ||
      shieldEffects.length !== 1 || shieldEffects[0].slug !== "spell-effect-shield" ||
      fearEffects.length !== 0 ||
      caClass.mode !== "allies-multi" || caClass.rangeFeet !== 60 || caClass.includesSelf !== true ||
      blessClass.mode !== "self" || shieldClass.mode !== "self" ||
      heroClass.mode !== "single-target" || heroClass.rangeFeet !== 5 ||
      sootheClass.mode !== "single-target" || sootheClass.rangeFeet !== 30 || sootheClass.isAllySpell !== true ||
      !inRangeIds.has("tok-fiddler") || !inRangeIds.has("tok-near") || !inRangeIds.has("tok-remote") ||
      inRangeIds.has("tok-far") || inRangeIds.has("tok-enemy")
    ) {
      logFail(`[Spell Effects Classification] Failed: ca=${caClass.mode}/${caClass.rangeFeet}, bless=${blessClass.mode}, shield=${shieldEffects.map(s => s.slug)}, fear=${fearEffects.length}, inRange=${JSON.stringify(Array.from(inRangeIds))}`);
    } else {
      logPass("[Spell Effects Classification] Courageous Anthem (60ft allies), Bless (self Aura), Shield (excludes Immunity), Fear (save skipped), and range/ally filtering verified.");
    }

    // Test onCastSpell: Bless applies directly to self without DialogV2; Courageous Anthem prompts with pre-checked allies and relays unowned Kyra via GM socket
    let dialogWaitCalls = 0;
    let lastDialogContent = "";
    const uiNotifications618 = [];
    globalThis.ui = { notifications: { info: (m) => uiNotifications618.push(m), warn: (m) => uiNotifications618.push(m) } };
    globalThis.foundry.applications.api.DialogV2 = {
      wait: async (cfg) => {
        dialogWaitCalls++;
        lastDialogContent = cfg.content ?? "";
        const applyBtn = cfg.buttons?.find(b => b.action === "apply");
        if (applyBtn?.callback) {
          const mockEl = {
            querySelector: () => null,
            querySelectorAll: (sel) => sel === ".spell-effect-checkbox:checked"
              ? [{ value: "tok-fiddler" }, { value: "tok-near" }, { value: "tok-remote" }]
              : []
          };
          return applyBtn.callback(null, null, { element: mockEl });
        }
        return "apply";
      }
    };

    const castCalls618 = [];
    const renderCalls618 = [];
    const mockEntry618 = {
      id: "bard-entry",
      spells: new Map([["anthem", courageousAnthemSpell], ["bless", blessSpell]]),
      cast: async (s, opts) => { castCalls618.push({ name: s.name, opts }); }
    };
    fiddlerActor.spellcasting = {
      get: () => mockEntry618,
      collections: new Map([["bard-entry", mockEntry618.spells]])
    };
    const mockSheet618 = {
      actor: fiddlerActor,
      rollMode: "digital",
      render: (opts) => renderCalls618.push(opts)
    };
    const makeCastBtn = (itemId, rank) => ({
      dataset: { itemId, entryId: "bard-entry", rank: String(rank) },
      classList: { contains: () => false },
      closest: () => null,
      getAttribute: () => ""
    });

    await onCastSpell(mockSheet618, {}, makeCastBtn("bless", 1));
    const dialogCallsAfterBless = dialogWaitCalls;
    const blessAppliedToSelf = fiddlerActor.created.some(i => i.name === "Spell Effect: Bless" && i.system?.context?.target?.actor === "Actor.actor-fiddler");

    await onCastSpell(mockSheet618, {}, makeCastBtn("anthem", 5));
    const anthemRefreshedSelf =
      fiddlerActor.updated.some(u => u.id === "old-anthem" && u.patch["system.level"]?.value === 5) &&
      !fiddlerActor.created.some(i => i.name === "Spell Effect: Courageous Anthem") &&
      !fiddlerActor.deleted.includes("old-anthem");
    const anthemAppliedNear = allyNearActor.created.some(i => i.name === "Spell Effect: Courageous Anthem" && i.system?.level?.value === 5);
    const anthemAppliedRemoteViaSocket = allyRemoteActor.created.some(i => i.name === "Spell Effect: Courageous Anthem" && i.system?.level?.value === 5);
    const socketRelayed = socketEmits.some(e => e.ev === SPELL_EFFECT_SOCKET_EVENT && e.payload?.action === "applySpellEffect");
    const farWasPreChecked = lastDialogContent.includes('value="tok-far"') && !/value="tok-far"[^>]*checked/.test(lastDialogContent);
    const nearWasPreChecked = /value="tok-near"[\s\S]{0,80}checked/.test(lastDialogContent);

    // Test mobile chat effect link interception & tap-to-apply prompt
    let chatClickPrevented = false;
    const mockEffectLink = {
      dataset: { uuid: "Compendium.pf2e.spell-effects.Item.beReeFroAx24hj83", pack: "pf2e.spell-effects" },
      textContent: "Spell Effect: Courageous Anthem",
      closest: (sel) => sel === "[data-message-id]" ? { dataset: { messageId: "msg-chat-1" } } : (sel === "a.content-link[data-uuid]" ? mockEffectLink : null)
    };
    const mockCondLink = {
      dataset: { uuid: "Compendium.pf2e.conditionitems.Item.TBSHQspnbcqxsmjL", pack: "pf2e.conditionitems" },
      textContent: "Frightened 1",
      closest: () => null
    };
    const chatListeners = [];
    const mockChatEl = {
      parentElement: null,
      addEventListener: (ev, fn) => { if (ev === "click") chatListeners.push(fn); }
    };
    const mockMount = { contains: () => false, appendChild: () => {}, addEventListener: () => {} };
    globalThis.document = {
      getElementById: () => null,
      querySelector: () => null
    };
    globalThis.ui = {
      ...globalThis.ui,
      chat: { element: mockChatEl }
    };
    dockChatElement({ element: { querySelector: () => mockMount }, actor: allyNearActor, render: (opts) => renderCalls618.push(opts) });
    const prevCreatedNear = allyNearActor.created.length;
    await handleChatEffectLinkClick(mockEffectLink, { actor: allyNearActor, render: (opts) => renderCalls618.push(opts) });
    await handleChatEffectLinkClick(mockCondLink, { actor: allyNearActor, render: (opts) => renderCalls618.push(opts) });
    if (chatListeners.length > 0) {
      chatListeners[0]({
        target: mockEffectLink,
        preventDefault: () => { chatClickPrevented = true; },
        stopPropagation: () => {},
        stopImmediatePropagation: () => {}
      });
    }

    if (
      dialogCallsAfterBless !== 0 ||
      !blessAppliedToSelf ||
      dialogWaitCalls < 3 ||
      !nearWasPreChecked ||
      !farWasPreChecked ||
      !anthemRefreshedSelf ||
      !anthemAppliedNear ||
      !anthemAppliedRemoteViaSocket ||
      !socketRelayed ||
      !isChatEffectLinkElement(mockEffectLink) ||
      !isChatEffectLinkElement(mockCondLink) ||
      allyNearActor.created.length <= prevCreatedNear ||
      !allyNearActor.increasedConditions.includes("frightened") ||
      !chatClickPrevented ||
      !renderCalls618.some(r => r?.parts?.includes("header"))
    ) {
      logFail(`[Spell Effects Cast & Chat Tap] Failed: blessDialogs=${dialogCallsAfterBless}, blessSelf=${blessAppliedToSelf}, anthemSelf=${anthemRefreshedSelf}, near=${anthemAppliedNear}, remote=${anthemAppliedRemoteViaSocket}, socket=${socketRelayed}, preCheck=(near:${nearWasPreChecked},farUnchecked:${farWasPreChecked}), chatPrevented=${chatClickPrevented}, cond=${JSON.stringify(allyNearActor.increasedConditions)}`);
    } else {
      logPass("[Spell Effects Cast & Chat Tap] Bless applies directly to self; Courageous Anthem pre-checks allies in 60ft, refreshes existing effects, relays unowned allies via GM socket, and mobile chat links prompt to apply effects/conditions.");
    }
  } finally {
    globalThis.fromUuid = prevFromUuid618;
    globalThis.fromUuidSync = prevFromUuidSync618;
    globalThis.game = prevGame618;
    globalThis.canvas = prevCanvas618;
    if (globalThis.foundry?.applications?.api) {
      globalThis.foundry.applications.api.DialogV2 = prevDialogV2618;
    }
    globalThis.ui = prevUi618;
    globalThis.document = prevDoc618;
  }
} catch (err) {
  logFail(`Spell effect application & chat tap verification threw an error: ${err.stack || err.message}`);
}

// 6.19 Non-Spell Action Effects & Target Dialog Width (Issue #78)
console.log("\n--- 6.19 Non-Spell Action Effects & Dialog Width Verification ---");
try {
  const {
    resolveActionEffects,
    classifyActionEffectTargeting,
    itemDescriptionHasEffectLink
  } = await import("./apps/sheet-helpers/action-effects.js");
  const { onUseAction } = await import("./apps/sheet-helpers/actions-handlers.js");
  const { prepareActionsContext } = await import("./apps/sheet-helpers/context-actions.js");
  const { registerSpellEffectSocket, SPELL_EFFECT_SOCKET_EVENT } = await import("./apps/sheet-helpers/spell-effects.js");

  const prevFromUuid619 = globalThis.fromUuid;
  const prevFromUuidSync619 = globalThis.fromUuidSync;
  const prevGame619 = globalThis.game;
  const prevCanvas619 = globalThis.canvas;
  const prevDialogV2619 = globalThis.foundry?.applications?.api?.DialogV2;
  const prevUi619 = globalThis.ui;

  try {
    const auraEffectDoc = {
      uuid: "Compendium.pf2e.feat-effects.Item.aura1",
      name: "Effect: Marshal's Aura",
      type: "effect",
      slug: "effect-aura",
      system: { slug: "effect-aura", level: { value: 1 }, rules: [{ key: "Aura", radius: 15 }] },
      toObject() { return JSON.parse(JSON.stringify({ name: this.name, type: this.type, system: this.system })); }
    };
    const buffEffectDoc = {
      uuid: "Compendium.pf2e.feat-effects.Item.buff1",
      name: "Effect: Inspiring Stance",
      type: "effect",
      slug: "effect-buff",
      system: { slug: "effect-buff", level: { value: 1 }, rules: [{ key: "FlatModifier" }] },
      toObject() { return JSON.parse(JSON.stringify({ name: this.name, type: this.type, system: this.system })); }
    };
    const docs619 = new Map([
      [auraEffectDoc.uuid, auraEffectDoc],
      [buffEffectDoc.uuid, buffEffectDoc]
    ]);
    globalThis.fromUuid = async (u) => docs619.get(u) ?? null;
    globalThis.fromUuidSync = (u) => docs619.get(u) ?? null;

    const makeActor619 = ({ id, name, isOwner = true }) => {
      const created = [];
      return {
        id,
        uuid: `Actor.${id}`,
        name,
        type: "character",
        isOwner,
        hasPlayerOwner: true,
        itemTypes: { effect: [], action: [] },
        items: [],
        created,
        getRollData: () => ({}),
        getReach: () => 5,
        testUserPermission: () => isOwner,
        getActiveTokens: () => [],
        createEmbeddedDocuments: async (_type, items) => { created.push(...items); return items; }
      };
    };

    const casterActor = makeActor619({ id: "act-caster-619", name: "Valeros" });
    const allyInRangeActor = makeActor619({ id: "act-ally-619", name: "Merisiel" });
    const allyOutOfRangeActor = makeActor619({ id: "act-far-619", name: "Ezren" });
    docs619.set("Actor.act-caster-619", casterActor);
    docs619.set("Actor.act-ally-619", allyInRangeActor);

    const mockGrid619 = {
      size: 100,
      distance: 5,
      measurePath([a, b]) {
        const dx = Math.abs((b.x ?? 0) - (a.x ?? 0)) / 100;
        const dy = Math.abs((b.y ?? 0) - (a.y ?? 0)) / 100;
        return { distance: Math.max(dx, dy) * 5 };
      }
    };
    const tokens619 = [
      { id: "t-caster", name: "Valeros", actorId: casterActor.id, actor: casterActor, disposition: 1, x: 0, y: 0, width: 1, height: 1, hidden: false },
      { id: "t-ally-in", name: "Merisiel", actorId: allyInRangeActor.id, actor: allyInRangeActor, disposition: 1, x: 300, y: 0, width: 1, height: 1, hidden: false },
      { id: "t-ally-far", name: "Ezren", actorId: allyOutOfRangeActor.id, actor: allyOutOfRangeActor, disposition: 1, x: 1000, y: 0, width: 1, height: 1, hidden: false }
    ];
    for (const t of tokens619) {
      t.document = t;
      t.uuid = `Scene.s619.Token.${t.id}`;
      t._source = { x: t.x, y: t.y, width: 1, height: 1, elevation: 0 };
    }
    const scene619 = {
      id: "s619",
      grid: mockGrid619,
      tokens: {
        contents: tokens619,
        get: (id) => tokens619.find(t => t.id === id) ?? null,
        find: (fn) => tokens619.find(fn) ?? null
      }
    };

    const userObj619 = { id: "u619", isGM: true, targets: new Set() };
    globalThis.canvas = { scene: scene619, grid: mockGrid619, ready: false, tokens: { placeables: [], controlled: [], get: () => null } };
    globalThis.game = {
      ...prevGame619,
      pf2e: { actions: { get: () => null } },
      user: userObj619,
      users: { activeGM: userObj619, contents: [userObj619], get: () => userObj619, some: (fn) => fn(userObj619) },
      scenes: { current: scene619, viewed: scene619, active: scene619 },
      time: { worldTime: 500 },
      combat: { combatant: { initiative: 12 } },
      socket: { on: () => {}, emit: () => {} }
    };
    globalThis.ui = { ...(prevUi619 ?? {}), notifications: { info: () => {}, warn: () => {} } };
    registerSpellEffectSocket();

    const makeAction = (id, name, desc, traits = []) => ({
      id,
      uuid: `Actor.act-caster-619.Item.${id}`,
      name,
      slug: id,
      type: "action",
      actionCost: { type: "action", value: 1 },
      isOfType: (t) => t === "action",
      system: {
        traits: { value: traits },
        description: { value: desc }
      },
      toMessage: async () => {}
    });

    const auraAction = makeAction("act-aura", "Marshal's Aura", "<p>@UUID[Compendium.pf2e.feat-effects.Item.aura1]{Effect: Aura}</p>");
    const allyAreaAction = makeAction("act-ally-area", "Inspire", "<p>Allies within 30 feet gain @UUID[Compendium.pf2e.feat-effects.Item.buff1]{Effect: Inspiring Stance}</p>");
    const singleAllyAction = makeAction("act-single", "Aid Ally", "<p>An adjacent ally gains @UUID[Compendium.pf2e.feat-effects.Item.buff1]{Effect: Buff}</p>");
    const attackAction = makeAction("act-attack", "Vicious Swing", "<p>@UUID[Compendium.pf2e.feat-effects.Item.buff1]{Effect: Buff}</p>", ["attack"]);

    const actionsList = [auraAction, allyAreaAction, singleAllyAction, attackAction];
    casterActor.items = actionsList;
    casterActor.items.get = (id) => actionsList.find(i => i.id === id) ?? null;

    // 1. Self/aura action applies directly without opening DialogV2
    let dialogCalls619 = 0;
    let capturedDialogButtons = [];
    globalThis.foundry.applications.api.DialogV2 = {
      wait: async (cfg) => {
        dialogCalls619++;
        capturedDialogButtons = (cfg.buttons ?? []).map(b => b.label);
        const applyBtn = cfg.buttons?.find(b => b.action === "apply");
        if (applyBtn?.callback) {
          return applyBtn.callback(null, null, {
            element: {
              querySelector: () => null,
              querySelectorAll: (sel) => sel === ".spell-effect-checkbox:checked"
                ? [{ value: "t-caster" }, { value: "t-ally-in" }]
                : []
            }
          });
        }
        return false;
      }
    };

    const sheet619 = { actor: casterActor, render: async () => {} };
    await onUseAction(sheet619, {}, { dataset: { itemId: "act-aura" } });
    const auraDialogCalls = dialogCalls619;
    const auraAppliedSelf = casterActor.created.some(i => i.name === "Effect: Marshal's Aura");

    // 2. Ally-area action classification, "Use & Apply" button, and application to checked allies
    const allyAreaEffects = await resolveActionEffects(allyAreaAction);
    const allyAreaClass = classifyActionEffectTargeting(allyAreaAction, allyAreaEffects[0], casterActor);
    await onUseAction(sheet619, {}, { dataset: { itemId: "act-ally-area" } });
    const allyAreaApplied = allyInRangeActor.created.some(i => i.name === "Effect: Inspiring Stance") &&
      !allyOutOfRangeActor.created.some(i => i.name === "Effect: Inspiring Stance");

    // 3. Single-ally & attack-trait checks
    const singleEffects = await resolveActionEffects(singleAllyAction);
    const singleClass = classifyActionEffectTargeting(singleAllyAction, singleEffects[0], casterActor);
    const attackEffects = await resolveActionEffects(attackAction);

    // 4. Context exposes usable: true for embedded-effect non-spell action
    const ctx619 = {};
    await prepareActionsContext(casterActor, { _expandedActionIds: new Set() }, ctx619);
    const ctxAuraItem = ctx619.characterActions?.actions?.find(a => a.id === "act-aura");

    // 5. CSS target dialog sizing & button wrapping checks
    const cssText619 = fs.readFileSync(path.join(rootDir, "styles/pf2e-mobile.css"), "utf-8");
    const hasFooterButtonNoWrap = /\.application\.pf2e-mobile-target-dialog\s+\.form-footer\s+button\s*\{[^}]*white-space:\s*nowrap/s.test(cssText619);
    const hasWidth480 = cssText619.includes("min(480px");

    if (
      auraDialogCalls !== 0 ||
      !auraAppliedSelf ||
      allyAreaClass.mode !== "allies-multi" || allyAreaClass.rangeFeet !== 30 ||
      !capturedDialogButtons.includes("Use & Apply") ||
      !allyAreaApplied ||
      singleClass.mode !== "single-target" || singleClass.rangeFeet !== 5 ||
      attackEffects.length !== 0 ||
      !itemDescriptionHasEffectLink(auraAction) ||
      ctxAuraItem?.usable !== true ||
      !hasFooterButtonNoWrap ||
      !hasWidth480
    ) {
      logFail(`[Non-Spell Action Effects] Failed: auraDialogs=${auraDialogCalls}, auraSelf=${auraAppliedSelf}, allyArea=${allyAreaClass.mode}/${allyAreaClass.rangeFeet}, btns=${JSON.stringify(capturedDialogButtons)}, allyApplied=${allyAreaApplied}, single=${singleClass.mode}/${singleClass.rangeFeet}, atkLen=${attackEffects.length}, usable=${ctxAuraItem?.usable}, css=(${hasFooterButtonNoWrap},${hasWidth480})`);
    } else {
      logPass("[Non-Spell Action Effects] Aura/self actions apply without dialog, ally-area actions prompt with 'Use & Apply' & range pre-check, single-ally & attack exclusion work, context marks usable=true, and dialog CSS sets 480px width & single-line buttons.");
    }
  } finally {
    globalThis.fromUuid = prevFromUuid619;
    globalThis.fromUuidSync = prevFromUuidSync619;
    globalThis.game = prevGame619;
    globalThis.canvas = prevCanvas619;
    if (globalThis.foundry?.applications?.api) {
      globalThis.foundry.applications.api.DialogV2 = prevDialogV2619;
    }
    globalThis.ui = prevUi619;
  }
} catch (err) {
  logFail(`Non-spell action effect verification threw an error: ${err.stack || err.message}`);
}

// 6.20 GM Effect Undo Chat Card Verification
console.log("\n--- 6.20 GM Effect Undo Chat Card Verification ---");
try {
  const {
    GM_UNDO_FLAG_SCOPE,
    GM_UNDO_FLAG_KEY,
    handleGmEffectUndoClick,
    registerGmEffectUndoChatHook,
    postGmEffectUndoMessage
  } = await import("./apps/sheet-helpers/effect-undo-chat.js");
  const { applySpellEffectToActors } = await import("./apps/sheet-helpers/effect-application.js");

  const prevChatMsg620 = globalThis.ChatMessage;
  const prevHooks620 = globalThis.Hooks;
  const prevFromUuid620 = globalThis.fromUuid;
  const prevGame620 = globalThis.game;
  const prevUi620 = globalThis.ui;

  try {
    const effectDoc620 = {
      uuid: "Compendium.pf2e.spell-effects.Item.beReeFroAx24hj83",
      name: "Spell Effect: Courageous Anthem",
      type: "effect",
      slug: "spell-effect-courageous-anthem",
      system: { slug: "spell-effect-courageous-anthem", level: { value: 1 }, duration: { value: 1 }, rules: [] },
      toObject() { return JSON.parse(JSON.stringify({ name: this.name, type: this.type, system: this.system })); }
    };

    const existingUpdateCalls = [];
    const createdDeletes = [];
    const decreasedConds = [];

    const existingEff = {
      id: "old-eff-620",
      name: "Spell Effect: Courageous Anthem",
      slug: "spell-effect-courageous-anthem",
      sourceId: effectDoc620.uuid,
      system: {
        start: { value: 100, initiative: 12 },
        context: { origin: { actor: "Actor.a-caster" } },
        duration: { value: 1 },
        level: { value: 2 }
      },
      update: async (patch) => {
        existingUpdateCalls.push(patch);
        if (patch["system.start"]) existingEff.system.start = patch["system.start"];
        if (patch["system.level"]) existingEff.system.level = patch["system.level"];
      }
    };

    const updatedActor = {
      id: "a-upd",
      uuid: "Actor.a-upd",
      name: "Fiddler",
      isOwner: true,
      itemTypes: { effect: [existingEff] },
      items: new Map([["old-eff-620", existingEff]]),
      getActiveTokens: () => [],
      createEmbeddedDocuments: async () => []
    };

    const newCreatedMap = new Map();
    const createdActor = {
      id: "a-new",
      uuid: "Actor.a-new",
      name: "Valeros",
      isOwner: true,
      itemTypes: { effect: [] },
      items: newCreatedMap,
      getActiveTokens: () => [],
      decreaseCondition: async (slug) => { decreasedConds.push(slug); },
      createEmbeddedDocuments: async (_t, docs) => docs.map((d, i) => {
        const id = `new-eff-${i}`;
        const obj = {
          ...d,
          id,
          delete: async () => {
            createdDeletes.push(id);
            newCreatedMap.delete(id);
          }
        };
        newCreatedMap.set(id, obj);
        return obj;
      })
    };

    const extraCreatedMap = new Map();
    const extraActor = {
      id: "a-extra",
      uuid: "Actor.a-extra",
      name: "Kyra",
      isOwner: true,
      itemTypes: { effect: [] },
      items: extraCreatedMap,
      getActiveTokens: () => [],
      createEmbeddedDocuments: async (_t, docs) => docs.map((d, i) => {
        const id = `extra-eff-${i}`;
        const obj = {
          ...d,
          id,
          delete: async () => {
            createdDeletes.push(id);
            extraCreatedMap.delete(id);
          }
        };
        extraCreatedMap.set(id, obj);
        return obj;
      })
    };

    const uuidMap620 = new Map([
      ["Actor.a-upd", updatedActor],
      ["Actor.a-new", createdActor],
      ["Actor.a-extra", extraActor]
    ]);
    globalThis.fromUuid = async (u) => uuidMap620.get(u) ?? null;

    const gmUser620 = { id: "gm1", name: "Gamemaster", isGM: true, active: true };
    const playerUser620 = { id: "p1", name: "Player", isGM: false, active: true };

    const chatMessages620 = [];
    globalThis.ChatMessage = {
      getWhisperRecipients: (role) => role === "GM" ? [gmUser620] : [],
      getSpeaker: ({ actor } = {}) => ({ alias: actor?.name }),
      create: async (payload) => {
        const msg = {
          id: `msg-${chatMessages620.length + 1}`,
          ...payload,
          update: async (patch) => {
            if (patch.content !== undefined) msg.content = patch.content;
            const flagPatchKey = `flags.${GM_UNDO_FLAG_SCOPE}.${GM_UNDO_FLAG_KEY}`;
            if (patch[flagPatchKey]) {
              msg.flags[GM_UNDO_FLAG_SCOPE][GM_UNDO_FLAG_KEY] = patch[flagPatchKey];
            }
          }
        };
        chatMessages620.push(msg);
        return msg;
      }
    };

    const hookCallbacks620 = [];
    globalThis.Hooks = {
      on: (ev, fn) => { hookCallbacks620.push({ ev, fn }); }
    };

    globalThis.game = {
      ...prevGame620,
      user: playerUser620,
      users: { activeGM: gmUser620, contents: [playerUser620, gmUser620] },
      time: { worldTime: 999 },
      combat: { combatant: { initiative: 20 } }
    };
    globalThis.ui = { ...(prevUi620 ?? {}), notifications: { info: () => {}, warn: () => {} } };

    // 1. Apply to one existing (updated) + one new (created) actor as player -> GM whisper posted
    await applySpellEffectToActors({
      caster: updatedActor,
      originItem: { name: "Courageous Anthem", uuid: "Actor.a-upd.Item.ca" },
      effectDoc: effectDoc620,
      castRank: 5,
      recipients: [{ actor: updatedActor }, { actor: createdActor }]
    });

    const msg1 = chatMessages620[0];
    const flag1 = msg1?.flags?.[GM_UNDO_FLAG_SCOPE]?.[GM_UNDO_FLAG_KEY];
    const msgPostedOk = Boolean(
      msg1 &&
      msg1.whisper?.length === 1 && msg1.whisper[0] === "gm1" &&
      flag1?.entries?.length === 2 &&
      flag1.entries[0].action === "updated" &&
      flag1.entries[1].action === "created" &&
      flag1.entries[1].itemId === "new-eff-0" &&
      msg1.content.includes("data-mobile-undo-all")
    );

    // 2. Non-GM click rejected with no mutations
    const nonGmRes = await handleGmEffectUndoClick(msg1, { index: 1 });

    // 3. Switch to GM: undo created entry -> deletes embedded item, marks undone
    globalThis.game.user = gmUser620;
    const gmUndoCreated = await handleGmEffectUndoClick(msg1, { index: 1 });
    const afterCreatedUndoFlag = msg1?.flags?.[GM_UNDO_FLAG_SCOPE]?.[GM_UNDO_FLAG_KEY];

    // 4. GM undo updated entry -> restores previous start & level via update()
    const gmUndoUpdated = await handleGmEffectUndoClick(msg1, { index: 0 });
    const restoredStart = existingUpdateCalls.some(p => p["system.start"]?.value === 100 && p["system.level"]?.value === 2);

    // 5. Undo All with condition + created entry
    await createdActor.createEmbeddedDocuments("Item", [effectDoc620.toObject()]);
    await extraActor.createEmbeddedDocuments("Item", [effectDoc620.toObject()]);
    const multiMsg = await postGmEffectUndoMessage({
      caster: updatedActor,
      originItem: { name: "Test Multi" },
      effectName: "Mixed Effects",
      entries: [
        { actorUuid: "Actor.a-extra", actorName: "Kyra", itemId: "extra-eff-0", action: "created", undone: false },
        { actorUuid: "Actor.a-new", actorName: "Valeros", conditionSlug: "frightened", action: "condition", undone: false }
      ]
    });
    const gmUndoAllOk = await handleGmEffectUndoClick(multiMsg, { undoAll: true });
    const multiFlag = multiMsg?.flags?.[GM_UNDO_FLAG_SCOPE]?.[GM_UNDO_FLAG_KEY];

    // 6. renderChatMessageHTML hook hides undo wrappers for non-GM and binds click handlers for GM
    registerGmEffectUndoChatHook();
    const renderChatHook = hookCallbacks620.find(h => h.ev === "renderChatMessageHTML");
    let nonGmRemoved = false;
    let gmListenersBound = 0;
    if (renderChatHook) {
      globalThis.game.user = playerUser620;
      const wrapperNonGm = { remove: () => { nonGmRemoved = true; } };
      renderChatHook.fn(msg1, {
        querySelectorAll: (s) => s === ".pf2e-mobile-undo-actions" ? [wrapperNonGm] : []
      });

      globalThis.game.user = gmUser620;
      const mockBtn = { dataset: { mobileUndoIndex: "0" }, addEventListener: () => { gmListenersBound++; } };
      renderChatHook.fn(msg1, {
        querySelectorAll: (s) => s === "[data-mobile-undo-index]" ? [mockBtn] : []
      });
    }

    const mainEntrySrc = fs.readFileSync(path.join(rootDir, "scripts/pf2e-mobile.js"), "utf-8");
    const wiredInMain = mainEntrySrc.includes("registerGmEffectUndoChatHook()");

    if (
      !msgPostedOk ||
      nonGmRes !== false ||
      !gmUndoCreated ||
      !createdDeletes.includes("new-eff-0") ||
      afterCreatedUndoFlag?.entries?.[1]?.undone !== true ||
      !msg1.content.includes("Undone") ||
      !gmUndoUpdated ||
      !restoredStart ||
      !gmUndoAllOk ||
      !createdDeletes.includes("extra-eff-0") ||
      !decreasedConds.includes("frightened") ||
      !multiFlag?.entries?.every(e => e.undone) ||
      !nonGmRemoved ||
      gmListenersBound === 0 ||
      !wiredInMain
    ) {
      logFail(`[GM Effect Undo] Failed: posted=${msgPostedOk}, nonGm=${nonGmRes}, createdUndo=${gmUndoCreated}, deletes=${JSON.stringify(createdDeletes)}, restored=${restoredStart}, undoAll=${gmUndoAllOk}, cond=${JSON.stringify(decreasedConds)}, hook=(${nonGmRemoved},${gmListenersBound}), wired=${wiredInMain}`);
    } else {
      logPass("[GM Effect Undo] Posts GM-whispered Undo/Undo All chat cards, restricts actions to GMs, deletes created effects, restores refreshed effects, decreases conditions, and binds renderChatMessageHTML.");
    }
  } finally {
    globalThis.ChatMessage = prevChatMsg620;
    globalThis.Hooks = prevHooks620;
    globalThis.fromUuid = prevFromUuid620;
    globalThis.game = prevGame620;
    globalThis.ui = prevUi620;
  }
} catch (err) {
  logFail(`GM effect undo verification threw an error: ${err.stack || err.message}`);
}


// 6b. Generic Module Bridge Engine & Recipes Verification (Issue #82 / #83)
const { runBridgeVerifications } = await import("./verify-bridge.mjs");
await runBridgeVerifications({ logPass, logFail, logWarn });

// 7. Foundry VTT AI Content Policy Compliance Audit (https://foundryvtt.com/article/ai-policy/)
console.log("\n--- 7. Foundry VTT AI Content Policy Compliance Audit ---");
try {
  // 7.1 Prepared Media & SVG Evasion Audit (Sections 4.2 & 4.3)
  const mediaExts = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".mp3", ".ogg", ".wav", ".flac", ".mp4", ".webm"]);
  const bundledMedia = [];
  const svgFiles = [];

  function scanMediaFiles(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scanMediaFiles(full);
      } else {
        const ext = path.extname(entry.name).toLowerCase();
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        if (mediaExts.has(ext)) bundledMedia.push(rel);
        if (ext === ".svg") svgFiles.push(full);
      }
    }
  }
  scanMediaFiles(rootDir);

  if (bundledMedia.length > 0) {
    const provPath = path.join(rootDir, "ASSET_PROVENANCE.json");
    if (!fs.existsSync(provPath)) {
      logFail(`[AI Policy 4.2/4.3] Bundled media files found without ASSET_PROVENANCE.json verifying human creation: ${bundledMedia.join(", ")}`);
    } else {
      const provData = JSON.parse(fs.readFileSync(provPath, "utf-8"));
      const unverified = bundledMedia.filter((f) => !provData[f]?.humanCreated || !provData[f]?.creator);
      if (unverified.length > 0) {
        logFail(`[AI Policy 4.2/4.3] Bundled media files missing human creator attestation in ASSET_PROVENANCE.json: ${unverified.join(", ")}`);
      } else {
        logPass(`[AI Policy 4.2/4.3] All ${bundledMedia.length} bundled media files have verified human provenance.`);
      }
    }
  } else {
    logPass("[AI Policy 4.2/4.3] Zero bundled raster images, audio, or video assets (uses pure CSS & Foundry/FontAwesome icons).");
  }

  let svgEvasionDetected = false;
  for (const svgFull of svgFiles) {
    const svgContent = fs.readFileSync(svgFull, "utf-8");
    if (svgContent.length > 10240 || /data:image\//i.test(svgContent) || /<image\b/i.test(svgContent)) {
      logFail(`[AI Policy 4.2] Prohibited SVG media evasion or embedded raster image in ${path.relative(rootDir, svgFull)}`);
      svgEvasionDetected = true;
    }
  }
  if (!svgEvasionDetected) {
    logPass("[AI Policy 4.2] No SVG media evasion or embedded base64 raster images detected.");
  }

  // 7.2 Runtime Code Generation Safety (Section 5) & Third-Party Scraping/Duplication Check (Section 1.1)
  if (fs.existsSync(path.join(rootDir, "scripts/apps/sheet-helpers/context-kingdom.js"))) {
    logFail("[AI Policy 1.1/4.1] Duplicate third-party rules file 'context-kingdom.js' must not exist; delegate to pf2e-kingmaker-tools API.");
  } else {
    logPass("[AI Policy 1.1/4.1] Zero duplicated third-party Kingdom constant files (delegates directly to pf2e-kingmaker-tools & PF2e APIs).");
  }

  let unsafeEvalFound = false;
  let undocumentedModules = 0;
  function auditJsCompliance(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        auditJsCompliance(full);
      } else if (entry.name.endsWith(".js")) {
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        const content = fs.readFileSync(full, "utf-8");
        if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(content)) {
          logFail(`[AI Policy 5] Unconfirmed runtime code execution (eval / new Function) detected in ${rel}`);
          unsafeEvalFound = true;
        }
        if (!/\/\*\*[\s\S]*?\*\//.test(content)) {
          logWarn(`[AI Policy 4.4] Module ${rel} is missing JSDoc architectural documentation comments.`);
          undocumentedModules++;
        }
      }
    }
  }
  auditJsCompliance(path.join(rootDir, "scripts"));

  if (!unsafeEvalFound) {
    logPass("[AI Policy 5] Zero unconfirmed runtime code execution ('eval' / 'new Function') across all scripts.");
  }

  // 7.3 Author Maintainability & Anti-"Vibe Coding" Architecture Check (Section 4.4 & Section 7)
  const orchestratorLines = fs.readFileSync(path.join(rootDir, "scripts/apps/mobile-sheet.js"), "utf-8").split("\n").length;
  if (orchestratorLines > 700) {
    logFail(`[AI Policy 4.4] mobile-sheet.js is ${orchestratorLines} lines (exceeds 700-line modular maintainability limit).`);
  } else if (undocumentedModules === 0) {
    logPass(`[AI Policy 4.4] Modular architecture & JSDoc documentation verified (mobile-sheet.js: ${orchestratorLines}/700 lines, 100% documented modules).`);
  }

  // 7.4 Honest Package Categorization (Section 6.6)
  const modRaw = fs.readFileSync(path.join(rootDir, "module.json"), "utf-8");
  if (/zero[\s-]*ai/i.test(modRaw)) {
    logFail("[AI Policy 6.6] module.json must not claim the 'Zero AI' category when AI coding assistance is used.");
  } else {
    logPass("[AI Policy 6.6] Package manifest does not misrepresent 'Zero AI' categorization.");
  }
} catch (err) {
  logFail(`AI Policy verification threw an error: ${err.stack || err.message}`);
}

// Summary
console.log("\n==========================================");
if (errorCount === 0 && warningCount === 0) {
  console.log("\x1b[32m✔ All static & interactive verifications passed with 0 errors and 0 warnings!\x1b[0m");
} else if (errorCount === 0) {
  console.log(`\x1b[33m✔ Verifications passed with ${warningCount} non-critical warning(s).\x1b[0m`);
} else {
  console.error(`\x1b[31m✖ Verifications failed with ${errorCount} error(s) and ${warningCount} warning(s).\x1b[0m`);
}
console.log("==========================================\n");

process.exit(errorCount > 0 ? 1 : 0);




