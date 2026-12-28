import { PhysicalDiceManager } from "../../rolls/physical-dice-interceptor.js";
import { promptStatisticSelection } from "./sheet-prompts.js";

/**
 * Initiative: the header's initiative dropdown and its roll.
 *
 * pf2e rolls initiative with the statistic named in the actor's `system.initiative.statistic`
 * (Perception, or a skill such as Stealth when Avoiding Notice). Its own character sheet has a
 * dropdown that sets this field. The mobile dropdown does the same and then rolls right away:
 * the modifier, the roll and the encounter update all stay pf2e's (`actor.initiative.roll`).
 */

/** Key of the per-user setting that holds the skills offered directly in the dropdown. */
export const INITIATIVE_SKILLS_SETTING = "initiativeSkills";

/** The setting's default: the skills most used for initiative after Perception. */
export const DEFAULT_INITIATIVE_SKILLS = ["stealth", "deception"];

/** Value of the dropdown option that opens the dialog with all skills. */
const OTHER_INITIATIVE_OPTION = "other";

/**
 * Choices of the setting: pf2e's skills, slug -> label. The labels are pf2e's translation keys;
 * Foundry's settings form translates them when it shows the choices.
 * @returns {Record<string, string>}
 */
export function getInitiativeSkillChoices() {
  return Object.fromEntries(Object.entries(CONFIG.PF2E?.skills ?? {}).map(([slug, skill]) => {
    const label = typeof skill === "object" ? skill?.label : skill;
    return [slug, typeof label === "string" ? label : slug];
  }));
}

/**
 * The skills to offer directly in the dropdown: the ones picked in the setting, in pf2e's own
 * skill order. Perception always comes first and is not part of the setting.
 * @returns {string[]}
 */
function getQuickInitiativeSkills() {
  let picked = DEFAULT_INITIATIVE_SKILLS;
  try {
    picked = Array.from(game.settings.get("pf2e-mobile-compact", INITIATIVE_SKILLS_SETTING) ?? []);
  } catch {
    // Setting not registered (yet): keep the default
  }
  const order = Object.keys(CONFIG.PF2E?.skills ?? {});
  return order.length ? order.filter(slug => picked.includes(slug)) : picked;
}

/**
 * Formats a modifier with its sign, e.g. 7 -> "+7", -1 -> "-1".
 * @param {number} mod
 * @returns {string}
 */
function signed(mod) {
  return mod >= 0 ? `+${mod}` : `${mod}`;
}

/**
 * The modifier pf2e would roll initiative with if the given statistic were the actor's initiative
 * statistic. That is not the statistic's own modifier: pf2e adds what applies to initiative only
 * (e.g. the Incredible Initiative feat, or the penalty of ponderous armor).
 *
 * Nothing is calculated here. pf2e builds `actor.initiative` (its `ActorInitiative`) from a
 * statistic slug; the same class is asked to build one for another slug, and its `mod` is read.
 * Building it changes nothing on the actor. If that fails, the statistic's own modifier is used.
 * @param {object} actor
 * @param {string} slug - "perception" or a skill slug
 * @returns {number|null} the modifier, or null when the actor does not have the statistic
 */
export function getInitiativeModifier(actor, slug) {
  const stat = actor.getStatistic?.(slug) ?? (slug === "perception" ? actor.perception : actor.skills?.[slug]);
  if (!stat) return null;
  const current = actor.initiative;
  try {
    if (current && actor.system?.initiative?.statistic === slug && Number.isFinite(current.mod)) return current.mod;
    if (current) {
      const mod = new current.constructor(actor, { statistic: slug, tiebreakPriority: current.tiebreakPriority }).mod;
      if (Number.isFinite(mod)) return mod;
    }
  } catch (err) {
    console.warn("PF2e Mobile Sheet | Could not get the initiative modifier for", slug, err);
  }
  return stat.mod ?? stat.check?.mod ?? stat.totalModifier ?? 0;
}

/**
 * Builds the options of the header's initiative dropdown: Perception and the skills picked in the
 * setting, each with pf2e's own label and the modifier initiative is rolled with for it.
 * @param {object} actor
 * @returns {Array<{slug: string, label: string, mod: string}>}
 */
export function prepareInitiativeOptions(actor) {
  return ["perception", ...getQuickInitiativeSkills()].flatMap(slug => {
    const stat = actor.getStatistic?.(slug) ?? (slug === "perception" ? actor.perception : actor.skills?.[slug]);
    const mod = getInitiativeModifier(actor, slug);
    if (!stat || mod === null) return [];
    const label = typeof stat.label === "string" ? game.i18n.localize(stat.label) : slug;
    return [{ slug, label, mod: signed(mod) }];
  });
}

/**
 * Resolves the dropdown's value to the slug of the statistic to roll initiative with.
 * "Other" opens a dialog with all of pf2e's skills.
 * @param {object} sheet
 * @param {string} choice - a statistic slug or "other"
 * @returns {Promise<string|null>} the slug, or null when the dialog was cancelled or the choice is unknown
 */
async function resolveInitiativeStatistic(sheet, choice) {
  const skills = Object.keys(CONFIG.PF2E?.skills ?? {});
  if (choice === OTHER_INITIATIVE_OPTION) {
    return (await promptStatisticSelection(sheet, "Initiative", skills, slug => getInitiativeModifier(sheet.actor, slug))) || null;
  }
  return choice === "perception" || skills.includes(choice) ? choice : null;
}

/**
 * Action handler: roll Initiative check and add to combat when combat is active.
 * Called from the header's initiative dropdown with the chosen statistic (or "other") as its value.
 * The dropdown's first option is its closed label, so it is set back to it and picking the same
 * option again rolls again. The chosen statistic is saved on the actor, like pf2e's own sheet does,
 * so pf2e builds the initiative roll for it.
 * @param {object} sheet
 * @param {Event} event
 * @param {HTMLElement} target
 */
export async function onRollInitiative(sheet, event, target) {
  if (target instanceof HTMLSelectElement) {
    const choice = target.value;
    target.selectedIndex = 0;
    const statistic = await resolveInitiativeStatistic(sheet, choice);
    if (!statistic) return;
    if (sheet.actor.system?.initiative?.statistic !== statistic) {
      await sheet.actor.update({ "system.initiative.statistic": statistic });
    }
  }

  const combat = game.combat;
  let combatant = combat ? combat.combatants.find(c => c.actor?.id === sheet.actor.id || c.actor === sheet.actor) : null;

  if (combat && !combatant) {
    const scene = combat.scene ?? canvas?.scene ?? game.scenes.viewed ?? game.scenes.active;
    const tokenDoc = sheet.token ?? sheet.actor.getActiveTokens(true, true)[0] ?? sheet.actor.getActiveTokens()[0]?.document ?? scene?.tokens?.find(t => t.actorId === sheet.actor.id) ?? null;

    if (tokenDoc) {
      const created = await combat.createEmbeddedDocuments("Combatant", [{
        tokenId: tokenDoc.id,
        actorId: sheet.actor.id,
        sceneId: scene?.id ?? tokenDoc.scene?.id,
        hidden: tokenDoc.hidden ?? false
      }]);
      combatant = created[0] ?? null;
    } else {
      try {
        const created = await combat.createEmbeddedDocuments("Combatant", [{
          actorId: sheet.actor.id,
          sceneId: scene?.id,
          hidden: false
        }]);
        combatant = created[0] ?? null;
      } catch {
        ui.notifications?.warn?.(`No token found on scene for ${sheet.actor.name}.`);
      }
    }
  }

  await PhysicalDiceManager.withPhysicalMode({
    title: "Initiative Check",
    actor: sheet.actor
  }, async () => {
    if (typeof sheet.actor.initiative?.roll === "function" && combat) {
      await sheet.actor.initiative.roll({ event, combatant: combatant || undefined });
    } else if (typeof sheet.actor.initiative?.statistic?.roll === "function") {
      await sheet.actor.initiative.statistic.roll({ event });
    } else if (typeof sheet.actor.rollInitiative === "function") {
      await sheet.actor.rollInitiative({ createCombatants: true, initiativeOptions: { event } });
    } else if (typeof sheet.actor.perception?.roll === "function") {
      await sheet.actor.perception.roll({ event });
    }
  }, sheet.rollMode === "physical");
}
