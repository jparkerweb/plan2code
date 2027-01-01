// Plan2Code Web Console - what the User Preferences dialog is.
//
// Its tabs in order, which one opens, and what Back to default resets on
// each. No DOM access at module scope, and its one import is the data-only
// palette.js: the page and `node --test` both import this file.

import { SOUND_EVENTS, soundKey, PICKABLE_SOUNDS, soundFileKey } from "./palette.js";

const tab = (id, label, hint, sections) => Object.freeze({ id, label, hint, sections: Object.freeze(sections) });

// Each section id names one fieldset in the dialog (its data-section).
export const PREFS_TABS = Object.freeze([
  tab("appearance", "Appearance", "Mode, width, color, theme, moving art, role, feedback, intro", ["mode", "width", "accent", "theme", "role", "feedback", "intro"]),
  tab("agents", "Agents & models", "Your CLIs and models", ["agents"]),
  tab("subagents", "Subagents", "Hand independent work to subagents, skill by skill", ["subagents"]),
  tab("system", "System", "Cleanup, suggestions, desktop app", ["cleanup", "suggestions", "desktop"]),
  tab("sounds", "Sounds & activities", "What plays", ["sounds", "activities"]),
]);

// The tab the dialog opens on: the one asked for when there is such a tab,
// else Appearance. Nothing is remembered between opens.
export function prefsOpenTab(asked) {
  return PREFS_TABS.some((t) => t.id === asked) ? asked : "appearance";
}

// The looks keys Back to default resets on a tab, or null where it has
// nothing to reset (and is hidden).
export function prefsResetScope(tab) {
  if (tab === "appearance") return ["themeId", "theme", "movingArt", "randomTheme", "width", "textSize", "accent", "role", "hideRating", "skipIntro"];
  if (tab === "sounds") return ["sound", ...Object.keys(SOUND_EVENTS).map(soundKey), ...PICKABLE_SOUNDS.map(soundFileKey), "hideActivities", "activitySounds", "gameMusic"];
  return null;
}

// How long an Undo stays offered after Reset this tab, Use Default or a theme switch.
export const RESET_UNDO_MS = 8000;
