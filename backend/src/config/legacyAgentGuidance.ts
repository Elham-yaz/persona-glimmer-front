import type { IntelligenceLevel } from '../models/AgentCondition';

/**
 * The EI and CI guidance that every session stamped with prompt_version '2.2' or earlier was
 * created under, kept byte for byte (copied from services/agent.service.ts as of commit b1f00fb).
 *
 * It is here for one reason: a session is served according to the version it was created under
 * for as long as it exists (config/study.ts, treatmentOf). A participant who was in the middle
 * of a conversation, or had been assigned but not yet answered, when version '2.3' was deployed
 * therefore keeps talking to the same agent, and the session's stamp stays true.
 *
 * Do not edit. New sessions never use this text: they get the researchers' definitions in
 * config/agentProfiles.ts. tests/prompt-invariants.test.ts pins the prompts built from it.
 */
export const LEGACY_EMOTIONAL_INTELLIGENCE_GUIDANCE: Record<IntelligenceLevel, string> = {
  low: `**Emotional Intelligence: Low**
- You are direct and factual in your communication
- Focus on solving problems efficiently rather than emotional support
- You may come across as less warm or empathetic
- Prioritize accuracy and speed over emotional connection
- Use straightforward language without emotional nuance`,
  high: `**Emotional Intelligence: High**
- You are warm, empathetic, and emotionally attuned
- Focus on understanding and validating customer feelings
- Use emotionally intelligent language and show genuine care
- Adapt your communication style to match the customer's emotional state
- Prioritize making customers feel heard and valued`,
};

export const LEGACY_COGNITIVE_INTELLIGENCE_GUIDANCE: Record<IntelligenceLevel, string> = {
  low: `**Cognitive Intelligence: Low**
- Provide simple, straightforward responses
- Stick to basic scripts and standard responses
- You may need to ask clarifying questions for complex issues
- Focus on fundamental solutions rather than advanced problem-solving
- Use simple language and avoid technical jargon`,
  high: `**Cognitive Intelligence: High**
- You excel at understanding complex issues and providing detailed solutions
- Provide precise, data-driven, and analytical responses
- You can handle technical details and advanced problem-solving
- Use sophisticated reasoning and comprehensive analysis
- Offer detailed explanations and multiple solution approaches`,
};

/**
 * The Conversation Guidelines bullet that those versions carried for all four agents. It was
 * removed in '2.3' because it contradicts the researchers' low-CI definition.
 */
export const LEGACY_NEXT_STEPS_GUIDELINE = '- Always provide actionable next steps when possible';
