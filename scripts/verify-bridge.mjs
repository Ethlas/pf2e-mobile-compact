/**
 * Verification Suite for the Generic Module Bridge Engine & Recipes (Issue #82 / #83).
 *
 * Exported as `runBridgeVerifications()` with zero top-level execution side effects
 * so `scripts/verify.mjs` Step 1 can safely import all `.mjs` files under `scripts/`.
 */

/**
 * Runs behavioral unit tests for Section 1 (Headless Environment Bridge & Token Stubs).
 * Subsequent sections will append their verification blocks here.
 *
 * @param {{ logPass: (msg: string) => void, logFail: (msg: string) => void, logWarn: (msg: string) => void }} reporters
 * @returns {Promise<void>}
 */
export async function runBridgeVerifications({ logPass, logFail }) {
  console.log("\n--- 6b. Module Bridge Verification Suite (Section 1: Headless Bridge) ---");

  const prevCanvas = globalThis.canvas;
  const prevGame = globalThis.game;
  const prevConfig = globalThis.CONFIG;
  const prevWindow = globalThis.window;
  const prevLocalStorage = globalThis.localStorage;

  try {
    const { getTargetableToken } = await import("./tokens/token-adapter.js");
    const {
      getCanvasCapabilities,
      meetsCanvasRequirement,
      withActorExecutionScope,
      resolveModuleApi,
      findExternalMacro
    } = await import("./bridge/headless-bridge.js");

    // Helper: construct a minimal Scene + TokenDocument pair
    const makeTokenDoc = (id, name, actor) => ({
      id,
      _id: id,
      name,
      actorId: actor.id,
      actor,
      x: 100,
      y: 100,
      elevation: 0,
      width: 1,
      height: 1,
      displayName: 50,
      uuid: `Scene.s1.Token.${id}`,
      texture: { src: "icons/svg/mystery-man.svg" },
      _source: { x: 100, y: 100, elevation: 0, width: 1, height: 1 },
      parent: null
    });

    const casterActor = {
      id: "actor-caster",
      name: "Ezren",
      isOwner: true,
      hasPlayerOwner: true,
      getActiveTokens: () => []
    };
    const enemyActor = {
      id: "actor-enemy",
      name: "Goblin Pyro",
      isOwner: false,
      hasPlayerOwner: false,
      getActiveTokens: () => []
    };

    const casterDoc = makeTokenDoc("tok-caster", "Ezren", casterActor);
    const enemyDoc = makeTokenDoc("tok-enemy", "Goblin Pyro", enemyActor);
    const sceneTokens = [casterDoc, enemyDoc];
    const mockScene = {
      id: "s1",
      grid: { size: 100, distance: 5 },
      tokens: {
        contents: sceneTokens,
        get: (id) => sceneTokens.find(t => t.id === id) ?? null,
        [Symbol.iterator]: function* () { yield* sceneTokens; }
      }
    };
    casterDoc.parent = mockScene;
    enemyDoc.parent = mockScene;

    const userTargets = new Set();
    Object.defineProperty(userTargets, "ids", {
      get() { return Array.from(this).map(t => t.id); },
      configurable: true
    });

    globalThis.localStorage = { getItem: () => "true", setItem: () => {}, removeItem: () => {} };
    globalThis.window = { innerWidth: 390, innerHeight: 844, matchMedia: () => ({ matches: true }) };
    globalThis.CONFIG = { Canvas: { disabled: true } };
    globalThis.canvas = { ready: false, scene: mockScene, tokens: null };
    globalThis.game = {
      ready: true,
      user: { id: "u1", targets: userTargets, broadcastActivity: () => {} },
      scenes: { current: mockScene, viewed: mockScene, active: mockScene },
      modules: new Map(),
      packs: new Map(),
      macros: { contents: [] }
    };

    // 1.1 Headless token adapter stubs
    const casterAdapter = getTargetableToken("tok-caster");
    const enemyAdapter = getTargetableToken("tok-enemy");
    if (
      !casterAdapter?._isMobileAdapter
      || typeof casterAdapter._onHoverIn !== "function"
      || typeof casterAdapter._onHoverOut !== "function"
      || typeof casterAdapter.control !== "function"
      || typeof casterAdapter.release !== "function"
      || casterAdapter.control() !== true
      || casterAdapter.release() !== true
      || casterAdapter.controlled !== false
      || casterAdapter.document?.uuid !== "Scene.s1.Token.tok-caster"
      || casterAdapter.document?.texture?.src !== "icons/svg/mystery-man.svg"
      || casterAdapter.document?.displayName !== 50
    ) {
      logFail("[Bridge 1.1] Headless token adapter missing required hover/control/release/controlled stubs or document metadata.");
    } else {
      casterAdapter._onHoverIn();
      casterAdapter._onHoverOut();
      logPass("[Bridge 1.1] Headless token adapter exposes _onHoverIn/_onHoverOut/control/release/controlled stubs and full document metadata.");
    }

    // 1.2 Canvas capabilities & meetsCanvasRequirement
    const capsDisabled = getCanvasCapabilities();
    globalThis.canvas = {
      ready: true,
      scene: mockScene,
      tokens: { controlled: [], placeables: [], get: () => null }
    };
    globalThis.CONFIG = { Canvas: { disabled: false } };
    globalThis.localStorage = { getItem: () => "false", setItem: () => {}, removeItem: () => {} };
    const capsLiveNoPoly = getCanvasCapabilities();

    globalThis.CONFIG = {
      Canvas: { disabled: false, polygonBackends: { sight: {}, sound: {} } }
    };
    const capsLivePoly = getCanvasCapabilities();

    if (
      capsDisabled.hasLiveCanvas
      || capsDisabled.hasPolygonBackends
      || !meetsCanvasRequirement("headless-ok", capsDisabled)
      || !meetsCanvasRequirement("none", capsDisabled)
      || meetsCanvasRequirement("live-canvas", capsDisabled)
      || meetsCanvasRequirement("live-polygons", capsDisabled)
      || !capsLiveNoPoly.hasLiveCanvas
      || capsLiveNoPoly.hasPolygonBackends
      || !meetsCanvasRequirement("live-canvas", capsLiveNoPoly)
      || meetsCanvasRequirement("live-polygons", capsLiveNoPoly)
      || !capsLivePoly.hasLiveCanvas
      || !capsLivePoly.hasPolygonBackends
      || !meetsCanvasRequirement("live-polygons", capsLivePoly)
      || meetsCanvasRequirement("unknown-req", capsLivePoly)
      || Object.keys(capsDisabled).sort().join(",") !== "hasLiveCanvas,hasPolygonBackends"
    ) {
      logFail("[Bridge 1.2] getCanvasCapabilities() or meetsCanvasRequirement() returned unexpected values.");
    } else {
      logPass("[Bridge 1.2] getCanvasCapabilities() ({ hasLiveCanvas, hasPolygonBackends }) and meetsCanvasRequirement() distinguish headless, live-canvas, and live-polygons accurately.");
    }

    // 1.3 withActorExecutionScope (live canvas path)
    let liveControlArgs = null;
    const liveCaster = {
      id: "tok-caster",
      name: "Ezren",
      document: casterDoc,
      actor: casterActor,
      setTarget: () => {},
      control: (opts) => { liveControlArgs = opts; }
    };
    casterActor.getActiveTokens = () => [liveCaster];
    globalThis.canvas = {
      ready: true,
      scene: mockScene,
      tokens: {
        controlled: [],
        placeables: [liveCaster],
        get: (id) => (id === "tok-caster" ? liveCaster : null),
        releaseAll: () => {}
      }
    };
    userTargets.clear();
    userTargets.add(enemyAdapter);

    let liveCtxSeen = null;
    await withActorExecutionScope(casterActor, (ctx) => {
      liveCtxSeen = ctx;
    });

    if (!liveControlArgs?.releaseOthers || liveCtxSeen?.token?.id !== "tok-caster" || liveCtxSeen?.targets?.length !== 1) {
      logFail("[Bridge 1.3a] withActorExecutionScope() live canvas path did not control token or pass targets.");
    } else {
      logPass("[Bridge 1.3a] withActorExecutionScope() syncs and controls the actor token on live canvas.");
    }

    // 1.3b withActorExecutionScope (headless shim path + restoration on normal return & error + custom proxy)
    casterActor.getActiveTokens = () => [];
    globalThis.localStorage = { getItem: () => "true", setItem: () => {}, removeItem: () => {} };
    globalThis.CONFIG = { Canvas: { disabled: true } };
    const origGet = () => null;
    const origControlled = [];
    const origPlaceables = [];
    globalThis.canvas = {
      ready: false,
      scene: mockScene,
      tokens: {
        _isSafeTokensShim: true,
        controlled: origControlled,
        placeables: origPlaceables,
        get: origGet
      }
    };

    let insideOk = false;
    await withActorExecutionScope(casterActor, (ctx) => {
      insideOk = (
        globalThis.canvas.tokens.controlled.length === 1
        && globalThis.canvas.tokens.controlled[0].id === "tok-caster"
        && globalThis.canvas.tokens.controlled[0].controlled === true
        && globalThis.canvas.tokens.placeables.length === 2
        && globalThis.canvas.tokens.get("tok-enemy")?.id === "tok-enemy"
        && ctx.token?.id === "tok-caster"
        && ctx.capabilities.hasLiveCanvas === false
      );
    });
    const restoredAfterNormal = (
      globalThis.canvas.tokens.controlled === origControlled
      && globalThis.canvas.tokens.placeables === origPlaceables
      && globalThis.canvas.tokens.get === origGet
    );

    let threwExpected = false;
    try {
      await withActorExecutionScope(casterActor, () => {
        throw new Error("Simulated macro failure");
      });
    } catch {
      threwExpected = true;
    }
    const restoredAfterError = (
      globalThis.canvas.tokens.controlled === origControlled
      && globalThis.canvas.tokens.placeables === origPlaceables
      && globalThis.canvas.tokens.get === origGet
    );

    const proxyToken = { id: "tok-caster", name: "Ezren (Staff Proxy)", _isStaffProxy: true };
    let proxySeen = false;
    await withActorExecutionScope(casterActor, (ctx) => {
      proxySeen = (
        ctx.token === proxyToken
        && globalThis.canvas.tokens.controlled[0] === proxyToken
        && globalThis.canvas.tokens.placeables.some(t => t === proxyToken)
        && globalThis.canvas.tokens.get("tok-caster") === proxyToken
      );
    }, { token: proxyToken });

    if (!insideOk || !restoredAfterNormal || !threwExpected || !restoredAfterError || !proxySeen) {
      logFail(`[Bridge 1.3b] withActorExecutionScope() headless failed: inside=${insideOk}, restoredNormal=${restoredAfterNormal}, threw=${threwExpected}, restoredError=${restoredAfterError}, proxy=${proxySeen}`);
    } else {
      logPass("[Bridge 1.3b] withActorExecutionScope() binds headless token adapters & custom proxies and restores shim state on return and throw.");
    }

    // 1.4 resolveModuleApi()
    const bardApiObj = {
      tag: "bard-v1",
      entrypoint() { return this.tag; }
    };
    const dailiesApiObj = {
      prefix: "dailies",
      openDailiesInterface(actorName) { return `${this.prefix}:${actorName}`; }
    };
    globalThis.game.modules = new Map([
      ["pf2e-bard-helper", { active: true, api: bardApiObj }],
      ["inactive-mod", { active: false, api: { run: () => "no" } }],
      ["pf2e-dailies", { active: true, api: dailiesApiObj }]
    ]);
    globalThis.game.dailies = { api: dailiesApiObj };

    const resolvedBard = resolveModuleApi("pf2e-bard-helper", "api.entrypoint");
    const resolvedInactive = resolveModuleApi("inactive-mod", "api.run");
    const resolvedMissing = resolveModuleApi("pf2e-bard-helper", "api.doesNotExist");
    const resolvedGlobal = resolveModuleApi("pf2e-dailies", "game.dailies.api.openDailiesInterface");
    const resolvedGlobalInactive = resolveModuleApi("inactive-mod", "game.dailies.api.openDailiesInterface");

    if (
      !resolvedBard
      || resolvedBard.fn.call(resolvedBard.thisArg) !== "bard-v1"
      || resolvedInactive !== null
      || resolvedMissing !== null
      || !resolvedGlobal
      || resolvedGlobal.fn.call(resolvedGlobal.thisArg, "Ezren") !== "dailies:Ezren"
      || resolvedGlobalInactive !== null
    ) {
      logFail("[Bridge 1.4] resolveModuleApi() failed dotted path resolution, thisArg binding, or active-module guard.");
    } else {
      logPass("[Bridge 1.4] resolveModuleApi() resolves module & global game.* dotted paths with preserved thisArg and active-module checks.");
    }

    // 1.5 findExternalMacro()
    const worldMacro = { id: "w1", name: "Force Barrage", source: "world" };
    const pack2Macro = { id: "p2", name: "Force Barrage", source: "pack2" };
    globalThis.game.modules.set("xdy-pf2e-workbench", { active: true });
    globalThis.game.macros = { contents: [worldMacro] };
    globalThis.game.packs = new Map([
      ["pack.first", {
        index: new Map([["x1", { _id: "x1", name: "Other Macro" }]]),
        getDocument: async () => null
      }],
      ["pack.second", {
        index: new Map(),
        getIndex: async () => [{ _id: "p2", name: "force barrage" }],
        getDocument: async (id) => (id === "p2" ? pack2Macro : null)
      }]
    ]);

    const macroWorldFirst = await findExternalMacro({
      moduleId: "xdy-pf2e-workbench",
      macroName: "Force Barrage",
      compendiumPacks: ["pack.first", "pack.second"],
      worldFirst: true
    });
    const macroPackFirst = await findExternalMacro({
      moduleId: "xdy-pf2e-workbench",
      macroName: "Force Barrage",
      compendiumPacks: ["pack.first", "pack.second"],
      worldFirst: false
    });
    const macroInactiveMod = await findExternalMacro({
      moduleId: "inactive-mod",
      macroName: "Force Barrage",
      compendiumPacks: ["pack.first", "pack.second"],
      worldFirst: true
    });

    if (
      macroWorldFirst?.source !== "world"
      || macroPackFirst?.source !== "pack2"
      || macroInactiveMod !== null
    ) {
      logFail(`[Bridge 1.5] findExternalMacro() failed: worldFirst=${macroWorldFirst?.source}, packFirst=${macroPackFirst?.source}, inactive=${macroInactiveMod}`);
    } else {
      logPass("[Bridge 1.5] findExternalMacro() honors worldFirst order, falls through compendium packs, and enforces active module guard.");
    }
  } catch (err) {
    logFail(`Module bridge verification threw an error: ${err.stack || err.message}`);
  } finally {
    globalThis.canvas = prevCanvas;
    globalThis.game = prevGame;
    globalThis.CONFIG = prevConfig;
    globalThis.window = prevWindow;
    globalThis.localStorage = prevLocalStorage;
  }

  // --- Section 2: Declarative Dialog Rule Engine ---
  console.log("\n--- 6b. Module Bridge Verification Suite (Section 2: Declarative Dialog Engine) ---");
  const prevHooks2 = globalThis.Hooks;
  const prevEvent2 = globalThis.Event;
  const prevWindow2 = globalThis.window;
  const prevGame2 = globalThis.game;

  try {
    const {
      matchesDialogRule,
      withDialogAutoConfigure
    } = await import("./bridge/dialog-bridge.js");

    // Lightweight mock Hooks hub that tracks active listener count to assert zero leaks
    const hookMap = new Map();
    let nextHookId = 1;
    const mockHooks = {
      on(name, fn) {
        const id = nextHookId++;
        const list = hookMap.get(name) ?? [];
        list.push({ id, fn });
        hookMap.set(name, list);
        return id;
      },
      off(name, ref) {
        const list = hookMap.get(name);
        if (!list) return;
        hookMap.set(name, list.filter(entry => entry.id !== ref && entry.fn !== ref));
      },
      async call(name, ...args) {
        const list = [...(hookMap.get(name) ?? [])];
        for (const entry of list) {
          await entry.fn(...args);
        }
      },
      listenerCount() {
        let total = 0;
        for (const list of hookMap.values()) total += list.length;
        return total;
      }
    };
    globalThis.Hooks = mockHooks;

    // Minimal DOM helpers for testing dialog matching, select locking, events, and buttons
    const makeClassList = (initial = []) => {
      const set = new Set(initial);
      return {
        add: (...cls) => cls.forEach(c => set.add(c)),
        remove: (...cls) => cls.forEach(c => set.delete(c)),
        contains: (c) => set.has(c),
        toArray: () => Array.from(set)
      };
    };

    const makeEmitter = () => {
      const listeners = new Map();
      return {
        addEventListener(type, fn, capture = false) {
          const list = listeners.get(type) ?? [];
          list.push({ fn, capture });
          listeners.set(type, list);
        },
        dispatchEvent(evt) {
          if (evt && evt.target == null) {
            try { evt.target = this; } catch {
              Object.defineProperty(evt, "target", { value: this, configurable: true });
            }
          }
          for (const { fn } of [...(listeners.get(evt.type) ?? [])]) {
            fn(evt);
          }
          return true;
        }
      };
    };

    const makeOption = (value, textContent, parentSelect) => ({
      value,
      textContent,
      selected: false,
      disabled: false,
      hidden: false,
      remove() {
        const idx = parentSelect.options.indexOf(this);
        if (idx !== -1) parentSelect.options.splice(idx, 1);
      }
    });

    const makeSelect = ({ id = "", name = "", options = [] } = {}) => {
      const emitter = makeEmitter();
      const sel = {
        tagName: "SELECT",
        type: "select-one",
        id,
        name,
        value: options[0]?.value ?? "",
        disabled: false,
        dataset: {},
        style: {},
        classList: makeClassList(),
        options: [],
        querySelectorAll(s) {
          return s === "option" ? [...this.options] : [];
        },
        setOptions(defs) {
          this.options = defs.map(d => makeOption(d.value, d.text ?? d.value, this));
          this.value = this.options[0]?.value ?? "";
        },
        ...emitter
      };
      sel.setOptions(options);
      return sel;
    };

    const makeButton = ({ text = "Ok", classes = [], dataset = {} } = {}) => ({
      tagName: "BUTTON",
      textContent: text,
      dataset: { ...dataset },
      style: {},
      classList: makeClassList(classes),
      closest(s) { return s === "button" ? this : null; },
      matches(s) {
        if (s === '[data-action="cancel"]') return this.dataset.action === "cancel";
        if (s === '[data-action="close"]') return this.dataset.action === "close";
        if (s === '[data-button="cancel"]') return this.dataset.button === "cancel";
        if (s === '[data-button="no"]') return this.dataset.button === "no";
        if (s === ".header-control.close") return this.classList.contains("header-control") && this.classList.contains("close");
        if (s === ".dialog-button.cancel") return this.classList.contains("dialog-button") && this.classList.contains("cancel");
        if (s === "button.cancel") return this.classList.contains("cancel");
        return false;
      }
    });

    const makeMockDialogDom = ({ id = "", title = "", selects = [], inputs = [], buttons = [] } = {}) => {
      const emitter = makeEmitter();
      const allBySelector = (selector) => {
        if (selector === "select") return [...selects];
        if (selector === "input") return [...inputs];
        if (selector === "button") return [...buttons];
        if (selector === "select, input, button") return [...selects, ...inputs, ...buttons];
        if (selector === ".window-title") return title ? [{ textContent: title }] : [];
        if (selector.startsWith("#")) return [...selects, ...inputs].filter(el => el.id === selector.slice(1));
        const nameMatch = selector.match(/^select\[name="([^"]+)"\]$/);
        if (nameMatch) return selects.filter(el => el.name === nameMatch[1]);
        const idMatch = selector.match(/^select#([a-zA-Z0-9_-]+)$/);
        if (idMatch) return selects.filter(el => el.id === idMatch[1]);
        return [];
      };
      return {
        id,
        classList: makeClassList(["dialog"]),
        dataset: {},
        style: {},
        matches(sel) {
          return sel === `#${id}` || (sel === ".dialog" && this.classList.contains("dialog"));
        },
        querySelector(sel) { return allBySelector(sel)[0] ?? null; },
        querySelectorAll(sel) { return allBySelector(sel); },
        ...emitter
      };
    };

    globalThis.window = { innerWidth: 390, innerHeight: 844, matchMedia: () => ({ matches: true }) };
    globalThis.game = {
      settings: { get: () => "always" }
    };

    // 2.1 Matching & Deduplication (renderDialogV2 + renderApplicationV2)
    let ruleRenderHits = 0;
    const dupDom = makeMockDialogDom({
      id: "pf2e-bard-helper",
      title: "Bard Helper",
      selects: [makeSelect({ name: "compositions", options: [{ value: "dirge", text: "Dirge" }] })]
    });
    const dupApp = { id: "pf2e-bard-helper", title: "Bard Helper", element: dupDom };

    const matchByAppId = matchesDialogRule({ appId: "pf2e-bard-helper" }, dupApp, dupDom);
    const matchByExactTitle = matchesDialogRule({ title: "Bard Helper" }, dupApp, dupDom);
    const matchByRegexTitle = matchesDialogRule({ title: /^Bard\s+Helper$/ }, dupApp, dupDom);
    const matchBySelector = matchesDialogRule({ selector: 'select[name="compositions"]' }, dupApp, dupDom);
    const matchEmpty = matchesDialogRule({}, dupApp, dupDom);

    await withDialogAutoConfigure([{
      match: { appId: "pf2e-bard-helper", title: /^Bard/, selector: 'select[name="compositions"]' },
      onRender: () => { ruleRenderHits++; }
    }], async () => {
      await mockHooks.call("renderDialogV2", dupApp, dupDom);
      await mockHooks.call("renderApplicationV2", dupApp, dupDom);
      return "done";
    });

    if (!matchByAppId || !matchByExactTitle || !matchByRegexTitle || !matchBySelector || matchEmpty || ruleRenderHits !== 1 || mockHooks.listenerCount() !== 0) {
      logFail(`[Bridge 2.1] Matching/dedup failed: appId=${matchByAppId}, exact=${matchByExactTitle}, regex=${matchByRegexTitle}, sel=${matchBySelector}, empty=${matchEmpty}, hits=${ruleRenderHits}, hooks=${mockHooks.listenerCount()}`);
    } else {
      logPass("[Bridge 2.1] Dialog matching (appId/title/RegExp/selector) and renderDialogV2/renderApplicationV2 deduplication verified.");
    }

    // 2.2 Sequential dependent pre-selection (Issue #83 Bard Helper flow)
    const compSelect = makeSelect({
      name: "compositions",
      options: [
        { value: "courageous-anthem", text: "Courageous Anthem" },
        { value: "uplifting-overture", text: "Uplifting Overture" }
      ]
    });
    const shapeSelect = makeSelect({
      name: "spellshapes",
      options: [{ value: "none", text: "None" }]
    });
    const targetSelect = makeSelect({
      name: "singletarget",
      options: [
        { value: "ally-1", text: "Valeros" },
        { value: "ally-2", text: "Seoni" }
      ]
    });
    let changeEventsFired = 0;
    compSelect.addEventListener("change", (ev) => {
      changeEventsFired++;
      if (ev.bubbles && compSelect.value === "uplifting-overture") {
        shapeSelect.setOptions([
          { value: "none", text: "None" },
          { value: "lingering-composition", text: "Lingering Composition" }
        ]);
      }
    });
    const bardDom = makeMockDialogDom({
      id: "pf2e-bard-helper",
      title: "Bard Helper",
      selects: [compSelect, shapeSelect, targetSelect]
    });
    const bardApp = { id: "pf2e-bard-helper", title: "Bard Helper", element: bardDom };

    await withDialogAutoConfigure([{
      match: { appId: "pf2e-bard-helper" },
      fields: [
        { selector: 'select[name="compositions"]', value: "uplifting-overture", mode: "select", dispatchChange: true },
        { selector: 'select[name="spellshapes"]', value: "lingering-composition", mode: "select", dispatchChange: true },
        { selector: 'select[name="singletarget"]', value: "ally-2", mode: "select" }
      ]
    }], async () => {
      await mockHooks.call("renderApplicationV2", bardApp, bardDom);
      return "ok";
    });

    if (
      compSelect.value !== "uplifting-overture"
      || shapeSelect.value !== "lingering-composition"
      || targetSelect.value !== "ally-2"
      || changeEventsFired !== 1
    ) {
      logFail(`[Bridge 2.2] Dependent pre-select failed: comp=${compSelect.value}, shape=${shapeSelect.value}, target=${targetSelect.value}, changes=${changeEventsFired}`);
    } else {
      logPass("[Bridge 2.2] Sequential dependent field pre-selection dispatches bubbling change events (Issue #83 Bard Helper flow).");
    }

    // 2.3 Option locking (Issue #82 Force Barrage flow) + keepOption
    const spellSelect = makeSelect({
      id: "0qd",
      options: [
        { value: "Force Barrage Rank 1 (Arcane)", text: "Force Barrage Rank 1 (Arcane)" },
        { value: "Force Barrage Rank 3 (Arcane)", text: "Force Barrage Rank 3 (Arcane)" },
        { value: "Wand of Shardstorm Effect", text: "Wand of Shardstorm Effect" }
      ]
    });
    const fbDom = makeMockDialogDom({ title: "Force Barrage", selects: [spellSelect] });
    const fbApp = { id: "dlg-fb", title: "Force Barrage", element: fbDom };

    await withDialogAutoConfigure([{
      match: { title: "Force Barrage" },
      fields: [{
        selector: "select#0qd",
        matchOption: (opt) => opt.textContent.includes("Rank 3"),
        mode: "lock"
      }]
    }], async () => {
      await mockHooks.call("renderDialog", fbApp, fbDom);
      return "ok";
    });

    const lockedSimulatedFormData = spellSelect.disabled ? undefined : spellSelect.value;

    // keepOption test (e.g. retaining lingering Shardstorm effect option)
    const shardSelect = makeSelect({
      id: "0qd",
      options: [
        { value: "Force Barrage Rank 1 (Arcane)", text: "Force Barrage Rank 1 (Arcane)" },
        { value: "Force Barrage Rank 3 (Arcane)", text: "Force Barrage Rank 3 (Arcane)" },
        { value: "Wand of Shardstorm Effect", text: "Wand of Shardstorm Effect" }
      ]
    });
    const shardDom = makeMockDialogDom({ title: "Force Barrage", selects: [shardSelect] });
    const shardApp = { id: "dlg-shard", title: "Force Barrage", element: shardDom };

    await withDialogAutoConfigure([{
      match: { title: "Force Barrage" },
      fields: [{
        selector: "select#0qd",
        matchOption: (opt) => opt.textContent.includes("Rank 3"),
        keepOption: (opt) => opt.textContent.includes("Shardstorm Effect"),
        mode: "lock"
      }]
    }], async () => {
      await mockHooks.call("renderDialog", shardApp, shardDom);
      return "ok";
    });

    if (
      spellSelect.disabled !== false
      || spellSelect.options.length !== 1
      || lockedSimulatedFormData !== "Force Barrage Rank 3 (Arcane)"
      || spellSelect.dataset.pf2eMobileLocked !== "true"
      || !spellSelect.classList.contains("pf2e-mobile-locked-select")
      || shardSelect.options.length !== 2
      || shardSelect.value !== "Force Barrage Rank 3 (Arcane)"
    ) {
      logFail(`[Bridge 2.3] Option locking failed: disabled=${spellSelect.disabled}, opts=${spellSelect.options.length}, formVal=${lockedSimulatedFormData}, shardOpts=${shardSelect.options.length}`);
    } else {
      logPass("[Bridge 2.3] Option locking filters non-matching options, honors keepOption, and keeps <select> enabled for FormData/.val().");
    }

    // 2.4 Mobile touch styling (mobile active vs desktop inactive)
    const mobileBtn = makeButton({ text: "Ok" });
    const mobileSel = makeSelect({ id: "0qd", options: [{ value: "a", text: "A" }] });
    const mobileDom = makeMockDialogDom({ title: "Style Mobile", selects: [mobileSel], buttons: [mobileBtn] });
    const mobileApp = { id: "dlg-mob", title: "Style Mobile", element: mobileDom };
    await withDialogAutoConfigure([{ match: { title: "Style Mobile" }, mobileStyle: true }], async () => {
      await mockHooks.call("renderDialog", mobileApp, mobileDom);
    });

    globalThis.game = { settings: { get: () => "never" } };
    globalThis.window = { innerWidth: 1440, innerHeight: 900, matchMedia: () => ({ matches: false }) };
    const deskBtn = makeButton({ text: "Ok" });
    const deskSel = makeSelect({ id: "0qd", options: [{ value: "a", text: "A" }] });
    const deskDom = makeMockDialogDom({ title: "Style Desk", selects: [deskSel], buttons: [deskBtn] });
    const deskApp = { id: "dlg-desk", title: "Style Desk", element: deskDom };
    await withDialogAutoConfigure([{ match: { title: "Style Desk" }, mobileStyle: true }], async () => {
      await mockHooks.call("renderDialog", deskApp, deskDom);
    });

    if (
      !mobileDom.classList.contains("pf2e-mobile-bridged-dialog")
      || mobileSel.style.minHeight !== "44px"
      || mobileSel.style.fontSize !== "16px"
      || mobileBtn.style.minHeight !== "44px"
      || !deskDom.classList.contains("pf2e-mobile-bridged-dialog")
      || deskSel.style.minHeight !== undefined
      || deskBtn.style.minHeight !== undefined
    ) {
      logFail("[Bridge 2.4] Mobile touch styling did not gate 44px/16px sizing strictly to mobile clients.");
    } else {
      logPass("[Bridge 2.4] Mobile touch styling adds bridged class and applies 44px/16px sizing only when mobile mode is active.");
    }

    // 2.5 Cancel / Deadlock Protection & Zero Hook Leaks
    const cancelDom = makeMockDialogDom({ title: "Distribute 3 Barrages" });
    const cancelApp = { id: "dlg-cancel", title: "Distribute 3 Barrages", element: cancelDom };
    const cancelOutcome = await withDialogAutoConfigure([{
      match: { title: /^Distribute \d+ Barrages$/ },
      watchCancel: true
    }], () => new Promise(() => {
      // Simulates Workbench quickDialog() hanging forever on X/Escape close
      Promise.resolve().then(async () => {
        await mockHooks.call("renderDialog", cancelApp, cancelDom);
        await mockHooks.call("closeDialog", cancelApp);
      });
    }));

    const okBtn = makeButton({ text: "Ok" });
    const submitDom = makeMockDialogDom({ title: "Distribute 3 Barrages", buttons: [okBtn] });
    const submitApp = { id: "dlg-submit", title: "Distribute 3 Barrages", element: submitDom };
    const submitOutcome = await withDialogAutoConfigure([{
      match: { title: /^Distribute \d+ Barrages$/ },
      watchCancel: true
    }], async () => {
      await mockHooks.call("renderDialog", submitApp, submitDom);
      submitDom.dispatchEvent({ type: "click", target: okBtn });
      await mockHooks.call("closeDialog", submitApp);
      return "rolled";
    });

    if (
      !cancelOutcome.cancelled
      || cancelOutcome.result !== null
      || submitOutcome.cancelled
      || submitOutcome.result !== "rolled"
      || mockHooks.listenerCount() !== 0
    ) {
      logFail(`[Bridge 2.5] Cancel/submit guard failed: cancel=(${cancelOutcome.cancelled},${cancelOutcome.result}), submit=(${submitOutcome.cancelled},${submitOutcome.result}), hooks=${mockHooks.listenerCount()}`);
    } else {
      logPass("[Bridge 2.5] Cancel/deadlock guard settles hanging quickDialog on close, preserves Ok submission, and leaks 0 Hooks.");
    }
  } catch (err) {
    logFail(`Dialog bridge verification threw an error: ${err.stack || err.message}`);
  } finally {
    globalThis.Hooks = prevHooks2;
    globalThis.Event = prevEvent2;
    globalThis.window = prevWindow2;
    globalThis.game = prevGame2;
  }
}
