import {
  assertIntelligenceLevel,
  COGNITIVE_INTELLIGENCE_DEFINITIONS,
  EMOTIONAL_INTELLIGENCE_DEFINITIONS,
} from '../config/agentProfiles';
import {
  LEGACY_COGNITIVE_INTELLIGENCE_GUIDANCE,
  LEGACY_EMOTIONAL_INTELLIGENCE_GUIDANCE,
  LEGACY_NEXT_STEPS_GUIDELINE,
} from '../config/legacyAgentGuidance';
import { treatmentOf } from '../config/study';
import { AgentCondition, IntelligenceLevel } from '../models/AgentCondition';
import { Context } from '../models/Context';
import { GlobalGuardrail } from '../models/GlobalGuardrail';
import { SessionMessage } from '../models/SessionMessage';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/**
 * Prompt assembly (contract §6):
 *
 *   [condition.system_prompt_template]
 *   ## Your Intelligence Profile      <- EI definition (low|high) + CI definition (low|high)
 *   ## Global Guidelines              <- global_guardrails.content
 *   ## Reference Information          <- context.agent_policy
 *   ## Conversation Guidelines        <- stay within context.title; first message = the situation;
 *                                        2-4 sentences; never say you cannot help
 *
 * The EI and CI definitions are the researchers' wording (config/agentProfiles.ts, from
 * prompt_version '2.3'). They are the experimental manipulation, so the builder no longer adds
 * an instruction of its own about next steps: the former Conversation Guidelines bullet "Always
 * provide actionable next steps when possible" applied to all four agents and contradicted the
 * low-CI definition ("does not anticipate edge cases or next steps"). Seeded text and the
 * builder's 2-4 sentence bullet still overlap with the definitions in places
 * (docs/ARCHITECTURE.md section 14, open item 8).
 *
 * The prompt follows the session's own prompt_version stamp (config/study.ts, treatmentOf). A
 * session stamped '2.2' or earlier keeps, byte for byte, the profile block and the guidelines
 * it was created under (config/legacyAgentGuidance.ts), so a conversation that was already
 * running when '2.3' was deployed is not handed a different agent halfway through.
 */
export class AgentService {
  static buildSystemPrompt(
    condition: AgentCondition,
    context: Context,
    guardrails: GlobalGuardrail | null,
    // The session's own stamp. Required on purpose: a call that forgot it would silently build
    // the newest prompt for a session that was created under an earlier one.
    promptVersion: string
  ): string {
    const { researcherDefinitions } = treatmentOf(promptVersion);
    const ei = condition.emotional_intelligence;
    const ci = condition.cognitive_intelligence;
    assertIntelligenceLevel(ei, 'emotional intelligence');
    assertIntelligenceLevel(ci, 'cognitive intelligence');

    let prompt = condition.system_prompt_template.trim();

    prompt += `\n\n## Your Intelligence Profile\n`;
    prompt += `You have ${ei} emotional intelligence and ${ci} cognitive intelligence.`;
    if (researcherDefinitions) {
      prompt += ` The two definitions below describe how you behave in every reply.\n\n`;
      prompt += `${this.getEmotionalIntelligenceGuidance(ei)}\n\n`;
      prompt += `${this.getCognitiveIntelligenceGuidance(ci)}\n\n`;
    } else {
      prompt += `\n\n`;
      prompt += `${LEGACY_EMOTIONAL_INTELLIGENCE_GUIDANCE[ei]}\n\n`;
      prompt += `${LEGACY_COGNITIVE_INTELLIGENCE_GUIDANCE[ci]}\n\n`;
    }

    if (guardrails) {
      prompt += `## Global Guidelines\n${guardrails.content.trim()}\n\n`;
    }

    prompt += `## Reference Information\n${context.agent_policy.trim()}\n\n`;

    prompt += `## Conversation Guidelines\n`;
    prompt += `- Stay within the scope of the current situation: "${context.title}"\n`;
    prompt += `- The customer's first message describes their situation; treat it as the context for the entire conversation and respond to it directly\n`;
    prompt += `- Rely on the Reference Information above for every policy, record, or remedy you mention; do not invent details that are not supported by it\n`;
    prompt += `- If the customer raises something unrelated to this situation, politely steer the conversation back to it\n`;
    prompt += `- Keep responses concise but complete (aim for 2-4 sentences)\n`;
    if (!researcherDefinitions) {
      prompt += `${LEGACY_NEXT_STEPS_GUIDELINE}\n`;
    }
    prompt += `- You MUST respond to every customer message; be conversational and natural, matching your intelligence profile\n`;
    prompt += `- Never say you cannot help or that you don't know — always provide a helpful response within the scope of this situation\n`;

    return prompt;
  }

  /**
   * Full OpenAI message list: system prompt, the whole transcript so far
   * (agent -> assistant), then the new participant message.
   */
  static buildMessages(
    systemPrompt: string,
    history: SessionMessage[],
    newUserMessage: string
  ): ChatMessage[] {
    const messages: ChatMessage[] = [{ role: 'system', content: systemPrompt }];
    for (const message of history) {
      messages.push({
        role: message.role === 'user' ? 'user' : 'assistant',
        content: message.content,
      });
    }
    messages.push({ role: 'user', content: newUserMessage });
    return messages;
  }

  /** "**Emotional Intelligence: Low|High**" followed by the researchers' definition, one bullet per clause. */
  private static getEmotionalIntelligenceGuidance(level: IntelligenceLevel): string {
    return AgentService.formatDefinition(
      'Emotional Intelligence',
      level,
      EMOTIONAL_INTELLIGENCE_DEFINITIONS[level]
    );
  }

  /** "**Cognitive Intelligence: Low|High**" followed by the researchers' definition, one bullet per clause. */
  private static getCognitiveIntelligenceGuidance(level: IntelligenceLevel): string {
    return AgentService.formatDefinition(
      'Cognitive Intelligence',
      level,
      COGNITIVE_INTELLIGENCE_DEFINITIONS[level]
    );
  }

  private static formatDefinition(
    dimension: string,
    level: IntelligenceLevel,
    clauses: readonly string[]
  ): string {
    const label = level === 'high' ? 'High' : 'Low';
    return [`**${dimension}: ${label}**`, ...clauses.map((clause) => `- ${clause}`)].join('\n');
  }
}
