# Issue #82 — Generic Module Bridge Engine & Force Barrage Macro Integration

**Branch**: `feat/82-force-barrage-bridge-api` (branched off `origin/main`)
**Issues Covered**:
- **#82**: `feat(spells): enforce PF2e Workbench Force Barrage macro on cast`
- **Foundation for #83**: `feat(spells): enforce PF2e Bard Helper on bard composition casts`

---

## 1. Design Decisions (Locked In)

1. **Generic Declarative Module Bridge Engine**: Sheet handlers (`spells-handlers.js`, `activations-handlers.js`, `inventory-handlers.js`) do not hardcode third-party module calls. External modules and macros are invoked through a generic bridge layer (`scripts/bridge/`) using declarative recipes (`module-api` or `macro`).
2. **Dropdown Locking for Force Barrage**: `Which spell?` in the PF2e Workbench Force Barrage dialog locks to the exact spell/rank/item selected in the mobile sheet (keeping non-matching options filtered/disabled while keeping `<select>` enabled so `FormData` / `.val()` always reads cleanly).
3. **Client (User) Settings**: One master client toggle (`enableExternalSpellBridges`, default `true`) plus per-recipe client toggles (e.g., Force Barrage, Bard Helper).
4. **Activation Scope**: Bridges run whenever casting from `PF2eMobileSheet` (desktop, tablet, and phone).
5. **Git Workflow**: Dedicated branch off `origin/main` with a PR for review. Never commit, push, merge, or deploy without explicit authorization.
6. **AI Content Policy Compliance**: Zero copied third-party rules or code; runtime delegation to official module APIs and compendiums. Full JSDoc headers on all `.js` modules and zero `eval` / `new Function`.

---

## 2. Planned Bridge Architecture (`scripts/bridge/`)

| Module | Responsibility | Section |
| --- | --- | --- |
| `scripts/bridge/headless-bridge.js` | `getActiveScene`, `getCanvasCapabilities` (`{ hasLiveCanvas, hasPolygonBackends }`), `meetsCanvasRequirement`, `collectSceneTokenAdapters`, `withActorExecutionScope`, `resolveModuleApi`, `findExternalMacro` | Section 1 |
| `scripts/bridge/dialog-bridge.js` | Declarative `Dialog` / `DialogV2` / `ApplicationV2` rule runner (`fields` pre-select & option locking, `dispatchChange`, mobile touch sizing, cancel/close deadlock protection) | Section 2 |
| `scripts/bridge/module-bridge-engine.js` | `BridgeRegistry`, `invokeModuleApi`, `invokeMacro`, `runBridgeRecipe` | Section 3 |
| `scripts/bridge/mobile-bridge-api.js` | Public `game.modules.get("pf2e-mobile-compact").api` facade + `pf2eMobileCompact.registerBridges` hook | Section 3 |
| `scripts/bridge/recipes/force-barrage.js` | Issue #82 declarative Force Barrage recipe (+ staff proxy wrapper & *Wand of Shardstorm* support) | Section 4 |
| `scripts/bridge/recipes/bard-helper.js` *(future #83)* | Issue #83 declarative PF2e Bard Helper recipe (drops in with zero sheet-handler changes) | Issue #83 |

---

## 3. Section-by-Section Progress Tracker

- [x] **Section 1 — Branch, Tracker & Headless Environment Bridge**
  - Created branch `feat/82-force-barrage-bridge-api` off `origin/main`.
  - Added headless token adapter stubs (`_onHoverIn`, `_onHoverOut`, `control`, `release`, `controlled`) in `scripts/tokens/token-adapter.js`.
  - Created `scripts/bridge/headless-bridge.js` (simplified `getCanvasCapabilities()` to `{ hasLiveCanvas, hasPolygonBackends }` and renamed `withActorCanvasScope` -> `withActorExecutionScope`).
  - Created `scripts/verify-bridge.mjs` (no top-level side effects) and wired into `scripts/verify.mjs` before Section 7.
  - Created this progress tracker (`docs/issues/issue-82-module-bridge-api.md`).
  - Verified with `node scripts/verify.mjs` (0 errors, 0 warnings; Bridge 1.1–1.5 all passed).
- [x] **Section 2 — Declarative Dialog Rule Engine (`scripts/bridge/dialog-bridge.js`)**
  - Match dialogs by `appId`, exact `title`, `RegExp` `title`, CSS `selector`, or predicate with per-`(rule, app)` deduplication.
  - Pre-select (`mode: "select"`) sequentially with bubbling `change` dispatch and lock (`mode: "lock"`) by filtering options without disabling `<select>` (supporting `keepOption`).
  - Mobile touch sizing (`mobileStyle: true`, 44px/16px gated to active mobile clients) and cancel/close deadlock protection (`watchCancel: true`) with guaranteed `Hooks.off` cleanup.
  - Added Section 2 behavioral tests (`Bridge 2.1`–`2.5`) to `scripts/verify-bridge.mjs`.
- [x] **Section 3 — Generic Module Bridge Engine, Public API & Sheet Hooks**
  - Created `scripts/bridge/bridge-registry.js` (pure registry + master `enableExternalSpellBridges` & per-recipe client settings; zero circular imports with `sheet-helpers`).
  - Created `scripts/bridge/module-bridge-engine.js` (`resolveTargetsForBridge`, `runExternalWorkflow`, `invokeModuleApi`, `invokeMacro`, `runBridgeRecipe`, `dispatchBridge`).
  - Created `scripts/bridge/mobile-bridge-api.js` exposing `game.modules.get("pf2e-mobile-compact").api` and firing `pf2eMobileCompact.registerBridges` on `ready`.
  - Wired generic `dispatchBridge("spell", ...)` into `spells-handlers.js`, `activations-handlers.js` (`onCastStaffSpell`, `onCastItemSpell`), `inventory-handlers.js` (`onUseConsumable`), `sheet-prompts.js` (`isMultiTargetOrAreaSpell`), and `pf2e-mobile.js`.
  - Added Section 3 behavioral tests (`Bridge 3.1`–`3.5`) to `scripts/verify-bridge.mjs`.
- [ ] **Section 4 — Issue #82 Force Barrage Recipe & Specialty Wands**
  - Create `scripts/bridge/recipes/force-barrage.js` covering Prepared, Spontaneous/Signature, Innate, Focus, Wand (with overcharged fallback), Scroll, *Wand of Shardstorm* + `mani-ef`, and Staff (pure charges & 1 Charge + Spontaneous Slot proxy).
  - Surface specialty equipment wands (e.g., *Wand of Shardstorm*) in `context-activations.js`.
  - Add comprehensive Force Barrage simulation tests to `scripts/verify-bridge.mjs`.
- [ ] **Section 5 — Docs, Changelog & Final Verification**
  - Update `CHANGELOG.md` under `## [Unreleased]`.
  - Finalize API usage docs in this file for #83 and external modules.
  - Run `node scripts/verify.mjs` and `node scripts/build.mjs`.

---

## 4. Live Foundry Manual Verification Checklist (Run After Section 4/5)

- [ ] Desktop & Mobile (Canvas ON): Cast Force Barrage from Prepared, Spontaneous (multiple ranks), Innate, Wand, Scroll, *Wand of Shardstorm*, and Staff (pure charges + 1 Charge + Slot) on 1 target and 2+ targets.
- [ ] iPhone / Disabled Canvas (Canvas OFF): Confirm caster token resolution, multi-target preservation, hover stub safety, and combined damage rolls.
- [ ] Cancel Dialog #1 (`Force Barrage`) and Dialog #2 (`Distribute N Barrages`): Confirm zero deadlock and zero expended resources.
- [ ] Physical Dice Mode ON: Confirm manual dice prompts work cleanly.
- [ ] Overcharged Wand (`uses.value === 0`): Confirm graceful fallback to native `item.consume()`.
- [ ] `xdy-pf2e-workbench` disabled or user setting OFF: Confirm clean fallback to standard mobile casting.
