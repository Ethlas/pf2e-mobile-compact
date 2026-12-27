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

/** The statistics offered directly in the dropdown, most used first. The rest is behind "Other". */
const QUICK_INITIATIVE_STATISTICS = ["perception", "stealth", "deception"];

/** Value of the dropdown option that opens the dialog with all skills. */
const OTHER_INITIATIVE_OPTION = "other";

/**
 * Formats a modifier with its sign, e.g. 7 -> "+7", -1 -> "-1".
 * @param {number} mod
 * @returns {string}
 */
function signed(mod) {
  return mod >= 0 ? `+${mod}` : `${mod}`;
}

/**
 * Builds the options of the header's initiative dropdown: one per quick statistic, with pf2e's own
 * label and modifier for it.
 * @param {object} actor
 * @returns {Array<{slug: string, label: string, mod: string}>}
 */
export function prepareInitiativeOptions(actor) {
  return QUICK_INITIATIVE_STATISTICS.flatMap(slug => {
    const stat = actor.getStatistic?.(slug) ?? (slug === "perception" ? actor.perception : actor.skills?.[slug]);
    if (!stat) return [];
    const mod = stat.mod ?? stat.check?.mod ?? stat.totalModifier ?? 0;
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
    return (await promptStatisticSelection(sheet, "Initiative", skills)) || null;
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
