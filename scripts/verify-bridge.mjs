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
}
