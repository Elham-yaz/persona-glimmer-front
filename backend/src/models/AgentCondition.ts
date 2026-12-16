import { describeAgentForParticipants } from '../config/agentProfiles';
import { Queryable, db } from './db';

export type IntelligenceLevel = 'low' | 'high';

export interface AgentCondition {
  id: number;
  code: string;
  emotional_intelligence: IntelligenceLevel;
  cognitive_intelligence: IntelligenceLevel;
  display_name: string;
  system_prompt_template: string;
  created_at: Date;
  updated_at: Date;
}

/**
 * The only agent information ever exposed to participants: the display name and, for sessions
 * whose treatment includes it (config/study.ts, treatmentOf: stamped '2.3' or later, and not
 * '-no-intro'), the researchers' two-sentence description of the agent's type, which the
 * frontend shows before the conversation starts. The levels themselves, the condition code and
 * the prompt text are never part of it.
 */
export interface AgentConditionPublic {
  displayName: string;
  description?: string;
}

export class AgentConditionModel {
  static async findById(id: number, client?: Queryable): Promise<AgentCondition | null> {
    const result = await db(client).query('SELECT * FROM agent_conditions WHERE id = $1', [id]);
    return (result.rows[0] as AgentCondition) || null;
  }

  static async findAll(client?: Queryable): Promise<AgentCondition[]> {
    const result = await db(client).query('SELECT * FROM agent_conditions ORDER BY id');
    return result.rows as AgentCondition[];
  }

  /**
   * `withDescription` is the session's own treatment: a session that was created without the
   * description (an older version, or an older frontend) is never sent it later either.
   */
  static toPublic(
    condition: AgentCondition,
    options: { withDescription: boolean }
  ): AgentConditionPublic {
    const agent: AgentConditionPublic = { displayName: condition.display_name };
    if (options.withDescription) {
      agent.description = describeAgentForParticipants(
        condition.emotional_intelligence,
        condition.cognitive_intelligence
      );
    }
    return agent;
  }
}
