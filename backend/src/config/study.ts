/**
 * Study-wide constants and environment-driven switches.
 * Single source of truth for the backend; the frontend reads these values from API responses.
 */

export const MAX_INTERACTIONS = 10;
// Prompt version trail (stamped on every session so exports can be split by prompt):
// '2.0' — original Study 2 prompt (agent introduced by a human first name; booking-inquiry
//   control context).
// '2.1' (2026-09-07): context 3 replaced with the food-delivery informational context
//   (food_informational) and the global guidelines reworded to match.
// '2.2' (2026-09-14): the agent is unnamed — display_name and the shared template say
//   "AI agent" instead of a human first name — and the post-chat survey instrument was replaced
//   (survey_questions version '2.0'; see seeds/survey_questions.seed.ts).
// '2.3' (deployed 2026-12-16): the EI and CI blocks of the prompt carry the researchers'
//   definitions of each level, and the general "Always provide actionable next steps when
//   possible" guideline is gone because the CI definitions now decide that
//   (services/agent.service.ts). From this version on, participants are also shown a
//   two-sentence description of their agent's type before the conversation starts (API field
//   agent.description). All of this wording lives in config/agentProfiles.ts; none of it is
//   seeded, so this version needs no `npm run seed`.
// '2.3-no-intro': a session created under '2.3' by a browser that did not say it shows that
//   description (a tab still running an older frontend). Same agent as '2.3', but the
//   participant was not told its type. See promptVersionForNewSession below.
export const PROMPT_VERSION = '2.3';

/**
 * How a session is served, read from its prompt_version stamp.
 *
 * A session is served according to the version it was created under for as long as it exists:
 * the stamp is written once, at creation, and both the agent's prompt and the participant's
 * screens follow it. Deploying a new version therefore never changes the agent of a
 * conversation that has already begun, and the stamp always describes what the participant
 * actually got.
 */
export interface SessionTreatment {
  /**
   * The agent prompt carries the researchers' EI/CI definitions (config/agentProfiles.ts).
   * False for sessions stamped '2.2' or earlier, which keep the guidance they were created
   * under (config/legacyAgentGuidance.ts).
   */
  researcherDefinitions: boolean;
  /** The participant is shown the description of the assigned agent's type before the conversation. */
  agentDescription: boolean;
}

/** Stamps written before the researchers' definitions and the agent description existed. */
const VERSIONS_BEFORE_2_3: ReadonlySet<string> = new Set(['2.0', '2.1', '2.2']);

/** Suffix of the stamp of a session whose browser does not show the agent description. */
export const NO_DESCRIPTION_SUFFIX = '-no-intro';

/**
 * The stamp for a session that is being created. The frontend says in the create request
 * whether it shows the agent description (`showsAgentDescription: true`); every frontend from
 * '2.3' on does. A request without it comes from a tab that loaded an older frontend, which
 * goes from Begin straight to the chat, so that session gets a stamp of its own and can be
 * told apart in the exports.
 */
export function promptVersionForNewSession(clientShowsAgentDescription: boolean): string {
  return clientShowsAgentDescription ? PROMPT_VERSION : `${PROMPT_VERSION}${NO_DESCRIPTION_SUFFIX}`;
}

export function treatmentOf(promptVersion: string): SessionTreatment {
  const beforeDefinitions = VERSIONS_BEFORE_2_3.has(promptVersion);
  return {
    researcherDefinitions: !beforeDefinitions,
    agentDescription: !beforeDefinitions && !promptVersion.endsWith(NO_DESCRIPTION_SUFFIX),
  };
}

export const SURVEY_QUESTION_COUNT = 16;
export const SURVEY_QUESTION_IDS: readonly string[] = Array.from(
  { length: SURVEY_QUESTION_COUNT },
  (_, i) => `post-${i + 1}`
);
export const SURVEY_MIN_VALUE = 1;
export const SURVEY_MAX_VALUE = 7;

export const COMPLETION_CODE_MIN = 10000;
export const COMPLETION_CODE_MAX = 99999;
export const COMPLETION_CODE_MAX_ATTEMPTS = 20;

export const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

export type AssignmentMode = 'random' | 'balanced';

// Environment switches are read at call time (not import time) so tests can toggle them.
export function getAssignmentMode(): AssignmentMode {
  return process.env.ASSIGNMENT_MODE === 'balanced' ? 'balanced' : 'random';
}

export function isForcedAssignmentAllowed(): boolean {
  return process.env.ALLOW_FORCED_ASSIGNMENT === 'true';
}

export function isMockOpenAI(): boolean {
  return process.env.MOCK_OPENAI === 'true';
}

export function getOpenAIModel(): string {
  return (process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL).trim();
}

export function areRateLimitsDisabled(): boolean {
  return process.env.DISABLE_RATE_LIMITS === 'true';
}

/**
 * Names of the environment variables that must be present for the server to start.
 * OPENAI_API_KEY is only required when the OpenAI service is not mocked.
 */
export function getRequiredEnvVars(): string[] {
  const required = ['DATABASE_URL', 'ADMIN_API_KEY'];
  if (!isMockOpenAI()) {
    required.push('OPENAI_API_KEY');
  }
  return required;
}

// Rate limits (per docs/STUDY2_API.md §1). Configurable because participants often
// share one public IP (university NAT, computer labs): the per-IP session-creation
// limit must comfortably exceed the number of participants who may start from one
// network within an hour.
export const DEFAULT_SESSION_CREATE_LIMIT_PER_HOUR = 60;
export const DEFAULT_MESSAGE_LIMIT_PER_MINUTE = 30;

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = (process.env[name] ?? '').trim();
  // Strict: the whole value must be a positive decimal integer ('1.5x' or '12abc' fall back).
  if (!/^[0-9]+$/.test(raw)) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/** Max POST /api/sessions per IP per hour (env SESSION_CREATE_LIMIT_PER_HOUR). */
export function getSessionCreateLimitPerHour(): number {
  return positiveIntFromEnv('SESSION_CREATE_LIMIT_PER_HOUR', DEFAULT_SESSION_CREATE_LIMIT_PER_HOUR);
}

/** Max POST /api/sessions/me/messages per session per minute (env MESSAGE_LIMIT_PER_MINUTE). */
export function getMessageLimitPerMinute(): number {
  return positiveIntFromEnv('MESSAGE_LIMIT_PER_MINUTE', DEFAULT_MESSAGE_LIMIT_PER_MINUTE);
}
