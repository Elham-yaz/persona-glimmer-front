/**
 * Settings of the agent description screen ("About the AI agent you will chat with"), which
 * sits between "Begin" and the conversation (src/pages/Study.tsx, AgentIntroScreen).
 *
 * "Start the conversation" must not be reached by taps or clicks that were meant for "Begin".
 * On short screens (a phone held sideways) the participant scrolls down to reach Begin, and
 * this screen's button then appears in the same place, so an impatient second tap, or a burst
 * of taps, would start the conversation before the description had been seen at all. Two rules
 * absorb that. Neither is a reading-time requirement: nobody reads two sentences this fast, so
 * a press made after reading normally goes through. The button does not look disabled, and an
 * ignored press gives no sign; the participant presses again. That happens to a deliberate
 * press within 1.5 s of coming back to the tab, within 0.8 s of an earlier press on the button
 * and, in a browser that does not report the tab's return, to the first press after it (see
 * AGENT_INTRO_START_DELAY_MS below). Whether participants should be held on the screen for
 * longer is the research team's decision.
 */

/**
 * How long the screen must have been in front of the participant before the button reacts.
 * Only time in a visible tab counts: the pause starts again when the tab comes back to the front.
 * If the browser never reports that a hidden tab came back, the pause starts with the first
 * press instead (a hidden tab cannot be pressed by hand), so the button cannot stay dead. Such
 * a browser does not report later returns either, so the pause is then not started again.
 */
export const AGENT_INTRO_START_DELAY_MS = 1500;

/**
 * The button also ignores a press that follows another press on it by less than this: such a
 * press is part of a burst of taps that began before the screen appeared and is still going on.
 * A burst is thus held for as long as it lasts, however long that is, while someone pressing at
 * an unhurried rhythm gets through once the pause above is over.
 */
export const AGENT_INTRO_BURST_GAP_MS = 800;
