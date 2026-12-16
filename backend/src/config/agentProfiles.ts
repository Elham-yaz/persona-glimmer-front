import type { IntelligenceLevel } from '../models/AgentCondition';

/**
 * The researchers' wording for the experimental manipulation (supplied 2026-12-14; live from
 * prompt_version '2.3'). Single source for two things:
 *
 *   1. the definition of each emotional-intelligence (EI) and cognitive-intelligence (CI) level
 *      that services/agent.service.ts puts into the agent's system prompt, and
 *   2. the two sentences a participant is shown about their assigned agent before the
 *      conversation starts (API field `agent.description`).
 *
 * The wording is the researchers' own. A definition is split into one list entry per clause
 * (their text separates the clauses with semicolons). Each entry starts with a capital letter,
 * the full stop that ends their definition is dropped, and their non-breaking hyphens (U+2011
 * in "de-escalation", "policy-consistent" and "follow-up") are plain hyphens; nothing else
 * differs. The four descriptions are theirs character for character, curly apostrophe
 * included. Change any of this only on the research team's instruction, and bump
 * PROMPT_VERSION in config/study.ts when you do, so that exports can tell the sessions apart.
 */

/** Emotional intelligence: how each level is defined to the model. */
export const EMOTIONAL_INTELLIGENCE_DEFINITIONS: Record<IntelligenceLevel, readonly string[]> = {
  low: [
    'Minimal emotional acknowledgment',
    'Polite but emotionally flat',
    'Focuses on facts and rules',
    'No de-escalation',
    'May sound brisk (but not rude)',
  ],
  high: [
    'Strong empathy + de-escalation',
    'Validates feelings',
    'Takes ownership',
    'Calming tone',
    'Reassures',
    'Still professional and policy-consistent',
  ],
};

/** Cognitive intelligence: how each level is defined to the model. */
export const COGNITIVE_INTELLIGENCE_DEFINITIONS: Record<IntelligenceLevel, readonly string[]> = {
  low: [
    'Unstructured and general',
    'Asks broad, generic questions',
    'Does not explain reasons or cite policy',
    'Gives no specific items, amounts, or timeframes',
    'Does not anticipate edge cases or next steps',
    'Offers one generic solution',
    'Still polite and tries to resolve',
  ],
  high: [
    'Highly structured and efficient',
    'Quickly identifies what info is needed',
    'Applies policy precisely',
    'Anticipates edge cases',
    'Offers best resolution path and backup options',
    'Sets expectations and follow-up',
  ],
};

/**
 * What a participant is told about their assigned agent, on a screen of its own after "Begin"
 * and before the first interaction. Indexed [emotional intelligence][cognitive intelligence].
 * These are the only words about the agent's type that ever reach a participant: the levels
 * themselves, the condition code and the definitions above stay on the server.
 */
export const PARTICIPANT_AGENT_DESCRIPTIONS: Record<
  IntelligenceLevel,
  Record<IntelligenceLevel, string>
> = {
  high: {
    high: 'This agent is good at recognizing customers’ emotions and responding with empathy. It is good at reasoning through problems and providing detailed explanations.',
    low: 'This agent is good at recognizing customers’ emotions and responding with empathy. It is not good at reasoning through problems or providing detailed explanations.',
  },
  low: {
    high: 'This agent is not good at recognizing customers’ emotions or responding with empathy. It is good at reasoning through problems and providing detailed explanations.',
    low: 'This agent is not good at recognizing customers’ emotions or responding with empathy. It is not good at reasoning through problems or providing detailed explanations.',
  },
};

const LEVELS: readonly string[] = ['low', 'high'];

/**
 * Guards every lookup by level. The table only allows 'low' and 'high' (CHECK constraints in
 * migration 001), so this cannot fail today; if a row ever held anything else, a loud error is
 * better than an agent without its definition or a participant without the description.
 */
export function assertIntelligenceLevel(value: string, dimension: string): asserts value is IntelligenceLevel {
  if (!LEVELS.includes(value)) {
    throw new Error(`Unknown ${dimension} level "${value}" (expected "low" or "high")`);
  }
}

/** The participant-facing description for one agent condition. */
export function describeAgentForParticipants(
  emotionalIntelligence: IntelligenceLevel,
  cognitiveIntelligence: IntelligenceLevel
): string {
  assertIntelligenceLevel(emotionalIntelligence, 'emotional intelligence');
  assertIntelligenceLevel(cognitiveIntelligence, 'cognitive intelligence');
  return PARTICIPANT_AGENT_DESCRIPTIONS[emotionalIntelligence][cognitiveIntelligence];
}
