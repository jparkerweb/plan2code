// What diff-view.js needs from the console's selectors.js: no agent is at
// work behind this window.
export const WORKING_GRACE_MS = 0;
export const agentWorking = () => false;
export const workingMs = () => 0;
export const patience = (ms) => ms;
