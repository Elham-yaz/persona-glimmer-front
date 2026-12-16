import { randomUUID } from 'crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import pool, { closePool } from '../src/config/database';
import { MAX_INTERACTIONS, PROMPT_VERSION } from '../src/config/study';
import { AgentService, ChatMessage } from '../src/services/agent.service';
import { OpenAIService } from '../src/services/openai.service';
import { AgentUnavailableError } from '../src/utils/errors';
import {
  api,
  closeServer,
  createLockedSession,
  createSession,
  describeResponse,
  getMe,
  playInteractions,
  sendMessage,
  startServer,
  submitSurvey,
  UUID_RE,
  validSurveyBody,
} from './helpers';

beforeAll(async () => {
  await startServer();
});

afterAll(async () => {
  await closeServer();
  await closePool();
});

async function dbSession(sessionId: string) {
  const { rows } = await pool.query('SELECT * FROM sessions WHERE id = $1', [sessionId]);
  return rows[0];
}

// What a participant is told about the agent they were assigned (prompt_version '2.3'): one
// sentence about its emotional intelligence, one about its cognitive intelligence. Written here
// as sentence halves, independently of src/config/agentProfiles.ts (which holds the four
// two-sentence texts whole), so that the two spellings cross-check each other.
const EI_SENTENCE: Record<string, string> = {
  high: 'This agent is good at recognizing customers’ emotions and responding with empathy.',
  low: 'This agent is not good at recognizing customers’ emotions or responding with empathy.',
};
const CI_SENTENCE: Record<string, string> = {
  high: 'It is good at reasoning through problems and providing detailed explanations.',
  low: 'It is not good at reasoning through problems or providing detailed explanations.',
};

function descriptionFor(emotionalIntelligence: string, cognitiveIntelligence: string): string {
  return `${EI_SENTENCE[emotionalIntelligence]} ${CI_SENTENCE[cognitiveIntelligence]}`;
}

/** The description the session's own agent condition must be shown with, read from the database. */
async function expectedDescription(sessionId: string): Promise<string> {
  const { rows } = await pool.query(
    `SELECT ac.emotional_intelligence, ac.cognitive_intelligence
       FROM sessions s
       JOIN agent_conditions ac ON ac.id = s.agent_condition_id
      WHERE s.id = $1`,
    [sessionId]
  );
  return descriptionFor(rows[0].emotional_intelligence, rows[0].cognitive_intelligence);
}

/** Exactly the keys of the session state that POST /api/sessions and GET /api/sessions/me return. */
const STATE_KEYS = [
  'agent', 'completionCode', 'context', 'interactionCount', 'isLocked', 'maxInteractions',
  'messages', 'openingMessage', 'sessionId', 'surveyCompleted',
];

async function messageCount(sessionId: string): Promise<number> {
  const { rows } = await pool.query(
    'SELECT COUNT(*)::int AS n FROM session_messages WHERE session_id = $1',
    [sessionId]
  );
  return rows[0].n;
}

describe('POST /api/sessions', () => {
  it('creates a session with the contract shape; the participant description is the only thing it says about the condition', async () => {
    // What the current frontend sends: the Qualtrics id, and that it shows the agent description.
    const res = await api()
      .post('/api/sessions')
      .send({ externalId: 'R_qualtrics123', showsAgentDescription: true });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);

    const data = res.body.data;
    expect(Object.keys(data).sort()).toEqual(STATE_KEYS);
    expect(data.sessionId).toMatch(UUID_RE);
    // The agent object is exactly the display name plus the two-sentence description of the
    // assigned agent's type that the participant reads before the conversation starts.
    expect(data.agent).toEqual({
      displayName: 'AI agent',
      description: await expectedDescription(data.sessionId),
    });
    expect(Object.keys(data.context).sort()).toEqual(
      ['code', 'id', 'participantScenario', 'scenarioType', 'title'].sort()
    );
    expect([1, 2, 3]).toContain(data.context.id);
    expect(['food_utilitarian', 'food_hedonic', 'food_informational']).toContain(data.context.code);
    expect(data.openingMessage).toBe(data.context.participantScenario);
    expect(data.maxInteractions).toBe(MAX_INTERACTIONS);
    expect(data.interactionCount).toBe(0);
    expect(data.isLocked).toBe(false);
    expect(data.surveyCompleted).toBe(false);
    expect(data.completionCode).toBeNull();
    expect(data.messages).toEqual([]);

    // Everything else about the condition stays on the server: no level fields, no condition
    // code or id, no agent policy, and none of the definitions the model is given.
    const raw = JSON.stringify(res.body).toLowerCase();
    for (const forbidden of [
      'emotional', 'cognitive', 'intelligence', 'hiei', 'loei', 'hici', 'loci',
      'agentpolicy', 'agent_policy', 'policy:', 'agentconditionid', 'agent_condition',
      'de-escalation', 'edge cases', 'system_prompt', 'systemprompt',
    ]) {
      expect(raw, `response must not contain "${forbidden}"`).not.toContain(forbidden);
    }

    const row = await dbSession(data.sessionId);
    expect(row.external_id).toBe('R_qualtrics123');
    expect(row.prompt_version).toBe('2.3');
    expect(row.model).toBe('mock');
  });

  it('accepts an empty body', async () => {
    const res = await api().post('/api/sessions');
    expect(res.status).toBe(201);
  });

  it('a browser that does not say it shows the agent description gets no description and a stamp of its own', async () => {
    // A tab that loaded the frontend before 2.3 sends no such field (and goes from Begin
    // straight to the chat). The session works, but it must be distinguishable in the data.
    for (const body of [{ externalId: 'R_stale_tab' }, { externalId: 'R_stale_tab', showsAgentDescription: false }]) {
      const res = await api().post('/api/sessions').send(body);
      expect(res.status, describeResponse(res)).toBe(201);
      const data = res.body.data;
      expect(Object.keys(data).sort()).toEqual(STATE_KEYS);
      expect(data.agent).toEqual({ displayName: 'AI agent' });
      expect(JSON.stringify(res.body)).not.toMatch(/This agent is|good at/);

      const row = await dbSession(data.sessionId);
      expect(row.prompt_version).toBe('2.3-no-intro');

      // Never sent later either: not on resume, and not once the conversation has messages.
      expect((await getMe(data.sessionId)).body.data.agent).toEqual({ displayName: 'AI agent' });
      const sent = await sendMessage(data.sessionId, 'opening', data.openingMessage);
      expect(sent.status, describeResponse(sent)).toBe(200);
      expect((await getMe(data.sessionId)).body.data.agent).toEqual({ displayName: 'AI agent' });
      expect((await dbSession(data.sessionId)).prompt_version).toBe('2.3-no-intro');
    }
  });

  it('rejects a showsAgentDescription that is not a boolean', async () => {
    const res = await api().post('/api/sessions').send({ showsAgentDescription: 'yes' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toContain('showsAgentDescription');

    // Every problem is reported, and nothing is created. (This is also how a deploy can be
    // checked from outside without creating a session: a backend from before 2.3 ignores the
    // unknown field and reports only the externalId.)
    const before = (await pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n;
    const both = await api().post('/api/sessions').send({ externalId: 12345, showsAgentDescription: 'probe' });
    expect(both.status).toBe(400);
    expect(both.body.error.message).toContain('externalId');
    expect(both.body.error.message).toContain('showsAgentDescription');
    expect((await pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n).toBe(before);
  });

  it('rejects an externalId longer than 100 characters', async () => {
    const res = await api().post('/api/sessions').send({ externalId: 'x'.repeat(101) });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('agent description shown to participants', () => {
  afterEach(() => {
    delete process.env.ALLOW_FORCED_ASSIGNMENT;
  });

  it('gives each of the four agent conditions its own two sentences, in every context, on creation and on resume', async () => {
    const { rows: conditions } = await pool.query(
      'SELECT id, code, emotional_intelligence, cognitive_intelligence FROM agent_conditions ORDER BY id'
    );
    expect(conditions.map((c) => c.code).sort()).toEqual(
      ['hiEI_hiCI', 'hiEI_loCI', 'loEI_hiCI', 'loEI_loCI']
    );

    process.env.ALLOW_FORCED_ASSIGNMENT = 'true';
    const shown = new Map<string, string>();
    for (const condition of conditions) {
      for (const contextId of [1, 2, 3]) {
        const cell = `${condition.code} / context ${contextId}`;
        const session = await createSession({
          force: { agentConditionId: condition.id, contextId },
        });
        const row = await dbSession(session.sessionId);
        expect(row.agent_condition_id, cell).toBe(condition.id);
        expect(row.context_id, cell).toBe(contextId);

        expect(session.agent, cell).toEqual({
          displayName: 'AI agent',
          description: descriptionFor(condition.emotional_intelligence, condition.cognitive_intelligence),
        });

        const resumed = await getMe(session.sessionId);
        expect(resumed.status, describeResponse(resumed)).toBe(200);
        expect(resumed.body.data.agent, cell).toEqual(session.agent);

        shown.set(condition.code, session.agent.description ?? '(none)');
      }
    }

    // The researchers' four texts, whole.
    expect(Object.fromEntries(shown)).toEqual({
      hiEI_hiCI:
        'This agent is good at recognizing customers’ emotions and responding with empathy. It is good at reasoning through problems and providing detailed explanations.',
      hiEI_loCI:
        'This agent is good at recognizing customers’ emotions and responding with empathy. It is not good at reasoning through problems or providing detailed explanations.',
      loEI_hiCI:
        'This agent is not good at recognizing customers’ emotions or responding with empathy. It is good at reasoning through problems and providing detailed explanations.',
      loEI_loCI:
        'This agent is not good at recognizing customers’ emotions or responding with empathy. It is not good at reasoning through problems or providing detailed explanations.',
    });
  });
});

describe('the prompt handed to the model', () => {
  afterEach(() => {
    delete process.env.ALLOW_FORCED_ASSIGNMENT;
    vi.restoreAllMocks();
  });

  /** Records what generateReply is given, then lets the (mock) model answer as usual. */
  function recordModelInput(): ChatMessage[][] {
    const seen: ChatMessage[][] = [];
    const original = OpenAIService.generateReply.bind(OpenAIService);
    vi.spyOn(OpenAIService, 'generateReply').mockImplementation(async (messages) => {
      seen.push(messages);
      return original(messages);
    });
    return seen;
  }

  async function referenceRows() {
    const { rows: conditionRows } = await pool.query('SELECT * FROM agent_conditions ORDER BY id');
    const { rows: contextRows } = await pool.query('SELECT * FROM contexts ORDER BY id');
    const { rows: guardrailRows } = await pool.query('SELECT * FROM global_guardrails WHERE id = 1');
    return { conditionRows, contextRows, guardrail: guardrailRows[0] };
  }

  it('is the session\'s own cell, for each of the 12 cells: its two definitions and its context, then the transcript', async () => {
    const { conditionRows, contextRows, guardrail } = await referenceRows();
    const seen = recordModelInput();

    process.env.ALLOW_FORCED_ASSIGNMENT = 'true';
    for (const conditionRow of conditionRows) {
      for (const contextRow of contextRows) {
        const cell = `${conditionRow.code} / ${contextRow.code}`;
        const session = await createSession({
          force: { agentConditionId: conditionRow.id, contextId: contextRow.id },
        });
        seen.length = 0;
        const first = await sendMessage(session.sessionId, 'opening', session.openingMessage);
        expect(first.status, describeResponse(first)).toBe(200);
        expect(Object.keys(first.body.data).sort(), cell).toEqual(
          ['agentMessage', 'interactionCount', 'isLocked', 'shouldShowSurvey', 'userMessage']
        );
        expect(seen, cell).toHaveLength(1);

        const [system, ...rest] = seen[0];
        expect(system.role).toBe('system');
        expect(system.content, cell).toBe(AgentService.buildSystemPrompt(conditionRow, contextRow, guardrail, PROMPT_VERSION));
        const ei = conditionRow.emotional_intelligence === 'high' ? 'High' : 'Low';
        const ci = conditionRow.cognitive_intelligence === 'high' ? 'High' : 'Low';
        expect(system.content, cell).toContain(`**Emotional Intelligence: ${ei}**\n- `);
        expect(system.content, cell).toContain(`**Cognitive Intelligence: ${ci}**\n- `);
        expect(system.content, cell).toContain('The two definitions below describe how you behave in every reply.');
        expect(system.content, cell).toContain(`"${contextRow.title}"`);
        expect(rest, cell).toEqual([{ role: 'user', content: session.openingMessage }]);
      }
    }
  });

  it('a session created under 2.2 keeps its agent and its stamp after the 2.3 backend takes over, and is not sent the description', async () => {
    // What production holds at the moment of the deploy: a conversation that began under the
    // previous version. Reproduced by re-stamping a session, which is all that distinguishes it.
    const { conditionRows, contextRows, guardrail } = await referenceRows();
    process.env.ALLOW_FORCED_ASSIGNMENT = 'true';
    const session = await createSession({ force: { agentConditionId: 2, contextId: 2 } });
    await pool.query("UPDATE sessions SET prompt_version = '2.2' WHERE id = $1", [session.sessionId]);

    const resumed = await getMe(session.sessionId);
    expect(resumed.status).toBe(200);
    expect(resumed.body.data.agent).toEqual({ displayName: 'AI agent' });

    const seen = recordModelInput();
    await playInteractions(session, 2);
    expect(seen).toHaveLength(2);

    const conditionRow = conditionRows.find((row) => row.id === 2);
    const contextRow = contextRows.find((row) => row.id === 2);
    const legacyPrompt = AgentService.buildSystemPrompt(conditionRow, contextRow, guardrail, '2.2');
    for (const messages of seen) {
      expect(messages[0]).toEqual({ role: 'system', content: legacyPrompt });
    }
    // The previous wording, not the researchers' definitions.
    expect(legacyPrompt).toContain('- You are warm, empathetic, and emotionally attuned');
    expect(legacyPrompt).toContain('- Stick to basic scripts and standard responses');
    expect(legacyPrompt).toContain('- Always provide actionable next steps when possible');
    expect(legacyPrompt).not.toContain('The two definitions below');
    expect(legacyPrompt).not.toContain('- Validates feelings');

    // The stamp is written once, at creation: continuing the session does not touch it.
    const row = await dbSession(session.sessionId);
    expect(row.prompt_version).toBe('2.2');
    expect(row.interaction_count).toBe(2);
    expect((await getMe(session.sessionId)).body.data.agent).toEqual({ displayName: 'AI agent' });
  });
});

describe('GET /api/sessions/me (resume)', () => {
  it('rejects missing, malformed, and unknown session ids with 401 SESSION_INVALID', async () => {
    const missing = await api().get('/api/sessions/me');
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('SESSION_INVALID');

    const malformed = await getMe('not-a-uuid');
    expect(malformed.status).toBe(401);
    expect(malformed.body.error.code).toBe('SESSION_INVALID');

    const unknown = await getMe(randomUUID());
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe('SESSION_INVALID');
  });

  it('returns the same shape as creation with the transcript populated', async () => {
    const session = await createSession();
    await playInteractions(session, 2);

    const res = await getMe(session.sessionId);
    expect(res.status).toBe(200);
    const data = res.body.data;
    expect(data.sessionId).toBe(session.sessionId);
    expect(data.agent).toEqual({
      displayName: 'AI agent',
      description: await expectedDescription(session.sessionId),
    });
    expect(data.agent).toEqual(session.agent);
    expect(Object.keys(data).sort()).toEqual(STATE_KEYS);
    expect(data.context).toEqual(session.context);
    expect(data.openingMessage).toBe(session.openingMessage);
    expect(data.maxInteractions).toBe(MAX_INTERACTIONS);
    expect(data.interactionCount).toBe(2);
    expect(data.isLocked).toBe(false);
    expect(data.surveyCompleted).toBe(false);
    expect(data.completionCode).toBeNull();
    expect(data.messages.map((m: any) => m.sequence)).toEqual([1, 2, 3, 4]);
    expect(data.messages.map((m: any) => m.role)).toEqual(['user', 'agent', 'user', 'agent']);
    expect(data.messages[0].content).toBe(session.openingMessage);
    for (const m of data.messages) {
      expect(Object.keys(m).sort()).toEqual(['content', 'createdAt', 'id', 'role', 'sequence']);
    }
  });
});

describe('POST /api/sessions/me/messages', () => {
  it('counts the opening message as interaction 1 with sequences 1 and 2', async () => {
    const session = await createSession();
    const res = await sendMessage(session.sessionId, 'opening', session.openingMessage);
    expect(res.status).toBe(200);

    const data = res.body.data;
    expect(data.userMessage.sequence).toBe(1);
    expect(data.userMessage.role).toBe('user');
    expect(data.userMessage.content).toBe(session.openingMessage);
    expect(data.agentMessage.sequence).toBe(2);
    expect(data.agentMessage.role).toBe('agent');
    expect(data.agentMessage.content).toBe(`[mock reply to: ${session.openingMessage.slice(0, 60)}]`);
    expect(data.interactionCount).toBe(1);
    expect(data.isLocked).toBe(false);
    expect(data.shouldShowSurvey).toBe(false);
  });

  it('validates clientMessageId and content', async () => {
    const session = await createSession();
    const noId = await api()
      .post('/api/sessions/me/messages')
      .set('Authorization', `Bearer ${session.sessionId}`)
      .send({ content: 'hi' });
    expect(noId.status, describeResponse(noId)).toBe(400);

    const longId = await sendMessage(session.sessionId, 'x'.repeat(65), 'hi');
    expect(longId.status, describeResponse(longId)).toBe(400);

    const blank = await sendMessage(session.sessionId, randomUUID(), '   \n ');
    expect(blank.status).toBe(400);
    expect(blank.body.error.code).toBe('VALIDATION_ERROR');

    const tooLong = await sendMessage(session.sessionId, randomUUID(), 'a'.repeat(5001));
    expect(tooLong.status).toBe(400);

    expect(await messageCount(session.sessionId)).toBe(0);
  });

  it('locks the session at 10 interactions and rejects the 11th with 409 SESSION_LOCKED', async () => {
    const session = await createSession();
    await sendMessage(session.sessionId, 'opening', session.openingMessage);
    let last: any = null;
    for (let i = 2; i <= MAX_INTERACTIONS; i++) {
      const res = await sendMessage(session.sessionId, randomUUID(), `message ${i}`);
      expect(res.status).toBe(200);
      last = res.body.data;
      expect(last.interactionCount).toBe(i);
      expect(last.isLocked).toBe(i === MAX_INTERACTIONS);
      expect(last.shouldShowSurvey).toBe(i === MAX_INTERACTIONS);
    }
    expect(last.agentMessage.sequence).toBe(20);

    const eleventh = await sendMessage(session.sessionId, randomUUID(), 'one more');
    expect(eleventh.status).toBe(409);
    expect(eleventh.body.error.code).toBe('SESSION_LOCKED');

    const row = await dbSession(session.sessionId);
    expect(row.interaction_count).toBe(10);
    expect(row.is_locked).toBe(true);
    expect(row.locked_at).not.toBeNull();
    expect(await messageCount(session.sessionId)).toBe(20);

    const me = await getMe(session.sessionId);
    expect(me.body.data.isLocked).toBe(true);
    expect(me.body.data.messages).toHaveLength(20);
  });

  it('replays an already-processed clientMessageId with the same payload and no new rows', async () => {
    const session = await createSession();
    const id = randomUUID();
    const first = await sendMessage(session.sessionId, id, 'first attempt');
    expect(first.status).toBe(200);
    const rowsAfterFirst = await messageCount(session.sessionId);
    const countAfterFirst = (await dbSession(session.sessionId)).interaction_count;

    const replay = await sendMessage(session.sessionId, id, 'first attempt');
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);

    // Even a different body with the same id is treated as the same message.
    const replayDifferentBody = await sendMessage(session.sessionId, id, 'something else');
    expect(replayDifferentBody.status).toBe(200);
    expect(replayDifferentBody.body).toEqual(first.body);

    expect(await messageCount(session.sessionId)).toBe(rowsAfterFirst);
    expect((await dbSession(session.sessionId)).interaction_count).toBe(countAfterFirst);

    // Replaying the opening message also does not duplicate it.
    const opening1 = await sendMessage(session.sessionId, 'opening', session.openingMessage);
    const opening2 = await sendMessage(session.sessionId, 'opening', session.openingMessage);
    expect(opening2.body).toEqual(opening1.body);
    expect(await messageCount(session.sessionId)).toBe(rowsAfterFirst + 2);
  });

  it('never exceeds 10 interactions under 5 concurrent sends at count 8', async () => {
    const session = await createSession();
    await playInteractions(session, 8);
    expect((await dbSession(session.sessionId)).interaction_count).toBe(8);

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        sendMessage(session.sessionId, randomUUID(), `concurrent ${i}`)
      )
    );

    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 409, 409, 409]);
    for (const r of results.filter((r) => r.status === 409)) {
      expect(r.body.error.code).toBe('SESSION_LOCKED');
    }
    const successes = results.filter((r) => r.status === 200).map((r) => r.body.data);
    expect(successes.map((d) => d.interactionCount).sort((a, b) => a - b)).toEqual([9, 10]);
    expect(successes.map((d) => d.userMessage.sequence).sort((a, b) => a - b)).toEqual([17, 19]);

    const row = await dbSession(session.sessionId);
    expect(row.interaction_count).toBe(10);
    expect(row.is_locked).toBe(true);
    expect(await messageCount(session.sessionId)).toBe(20);
  });

  it('persists nothing and returns 502 AGENT_UNAVAILABLE when the model call fails', async () => {
    const session = await createSession();
    await playInteractions(session, 1);
    const before = await messageCount(session.sessionId);
    const id = randomUUID();

    const spy = vi
      .spyOn(OpenAIService, 'generateReply')
      .mockRejectedValueOnce(new Error('simulated network failure'));
    try {
      const failed = await sendMessage(session.sessionId, id, 'will fail');
      expect(failed.status).toBe(502);
      expect(failed.body).toEqual({
        success: false,
        error: {
          code: 'AGENT_UNAVAILABLE',
          message: 'The agent is temporarily unavailable. Please try sending your message again.',
        },
      });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }

    expect(await messageCount(session.sessionId)).toBe(before);
    expect((await dbSession(session.sessionId)).interaction_count).toBe(1);
    const { rows } = await pool.query(
      'SELECT 1 FROM session_messages WHERE session_id = $1 AND client_message_id = $2',
      [session.sessionId, id]
    );
    expect(rows).toHaveLength(0);

    // The frontend retries with the SAME clientMessageId; it now succeeds normally.
    const retry = await sendMessage(session.sessionId, id, 'will fail');
    expect(retry.status).toBe(200);
    expect(retry.body.data.interactionCount).toBe(2);
    expect(retry.body.data.userMessage.sequence).toBe(3);
  });

  it('treats an empty completion (AgentUnavailableError from the service) the same way', async () => {
    const session = await createSession();
    const spy = vi
      .spyOn(OpenAIService, 'generateReply')
      .mockRejectedValueOnce(new AgentUnavailableError());
    try {
      const failed = await sendMessage(session.sessionId, 'opening', session.openingMessage);
      expect(failed.status).toBe(502);
      expect(failed.body.error.code).toBe('AGENT_UNAVAILABLE');
    } finally {
      spy.mockRestore();
    }
    expect(await messageCount(session.sessionId)).toBe(0);
  });
});

describe('POST /api/sessions/me/survey', () => {
  it('returns 409 SESSION_NOT_LOCKED before 10 interactions', async () => {
    const session = await createSession();
    await playInteractions(session, 3);
    const res = await submitSurvey(session.sessionId, validSurveyBody());
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SESSION_NOT_LOCKED');
    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS n FROM session_survey_responses WHERE session_id = $1',
      [session.sessionId]
    );
    expect(rows[0].n).toBe(0);
  });

  it('rejects wrong counts, duplicate ids, unknown ids and out-of-range values with 400', async () => {
    const session = await createLockedSession();

    const fifteen = validSurveyBody();
    fifteen.responses.pop();
    expect((await submitSurvey(session.sessionId, fifteen)).status).toBe(400);

    const seventeen = validSurveyBody();
    seventeen.responses.push({ questionId: 'post-17', value: 4 });
    expect((await submitSurvey(session.sessionId, seventeen)).status).toBe(400);

    const duplicate = validSurveyBody();
    duplicate.responses[15] = { questionId: 'post-1', value: 4 };
    const dupRes = await submitSurvey(session.sessionId, duplicate);
    expect(dupRes.status).toBe(400);
    expect(dupRes.body.error.code).toBe('VALIDATION_ERROR');

    const unknownId = validSurveyBody();
    unknownId.responses[0] = { questionId: 'lit-1', value: 4 };
    expect((await submitSurvey(session.sessionId, unknownId)).status).toBe(400);

    expect((await submitSurvey(session.sessionId, validSurveyBody(() => 8))).status).toBe(400);
    expect((await submitSurvey(session.sessionId, validSurveyBody(() => 0))).status).toBe(400);
    expect((await submitSurvey(session.sessionId, validSurveyBody(() => 3.5))).status).toBe(400);

    const stringValue = validSurveyBody() as any;
    stringValue.responses[2].value = '5';
    expect((await submitSurvey(session.sessionId, stringValue)).status).toBe(400);

    expect((await submitSurvey(session.sessionId, {})).status).toBe(400);

    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS n FROM session_survey_responses WHERE session_id = $1',
      [session.sessionId]
    );
    expect(rows[0].n).toBe(0);
    expect((await dbSession(session.sessionId)).survey_completed).toBe(false);
  });

  it('stores exactly 16 rows, issues a unique 5-digit code, and is idempotent', async () => {
    const sessionA = await createLockedSession();
    const sessionB = await createLockedSession();

    const first = await submitSurvey(sessionA.sessionId, validSurveyBody());
    expect(first.status).toBe(200);
    expect(first.body.data.alreadyCompleted).toBe(false);
    const code = first.body.data.completionCode;
    expect(Number.isInteger(code)).toBe(true);
    expect(code).toBeGreaterThanOrEqual(10000);
    expect(code).toBeLessThanOrEqual(99999);

    const again = await submitSurvey(sessionA.sessionId, validSurveyBody(() => 7));
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ completionCode: code, alreadyCompleted: true });

    const { rows } = await pool.query(
      `SELECT question_id, response_value FROM session_survey_responses
       WHERE session_id = $1 ORDER BY NULLIF(regexp_replace(question_id, '\\D', '', 'g'), '')::int`,
      [sessionA.sessionId]
    );
    expect(rows).toHaveLength(16);
    expect(rows.map((r) => r.question_id)).toEqual(
      Array.from({ length: 16 }, (_, i) => `post-${i + 1}`)
    );
    // The idempotent re-submit wrote nothing: values are from the first submission.
    expect(rows.map((r) => r.response_value)).toEqual(validSurveyBody().responses.map((r) => r.value));

    const row = await dbSession(sessionA.sessionId);
    expect(row.survey_completed).toBe(true);
    expect(row.completion_code).toBe(code);
    expect(row.completed_at).not.toBeNull();

    const me = await getMe(sessionA.sessionId);
    expect(me.body.data.surveyCompleted).toBe(true);
    expect(me.body.data.completionCode).toBe(code);
    expect(me.body.data.isLocked).toBe(true);

    // Messages after completion are refused.
    const afterCompletion = await sendMessage(sessionA.sessionId, randomUUID(), 'hello again');
    expect(afterCompletion.status).toBe(409);
    expect(afterCompletion.body.error.code).toBe('SESSION_COMPLETED');

    // A second session gets a different code.
    const second = await submitSurvey(sessionB.sessionId, validSurveyBody());
    expect(second.status).toBe(200);
    expect(second.body.data.completionCode).not.toBe(code);

    const codes = await pool.query(
      'SELECT completion_code FROM sessions WHERE completion_code IS NOT NULL'
    );
    const values = codes.rows.map((r) => r.completion_code);
    expect(new Set(values).size).toBe(values.length);
  });

  it('replays an earlier clientMessageId after completion with shouldShowSurvey recomputed to false', async () => {
    const session = await createSession();
    await playInteractions(session, 9);
    const tenthId = randomUUID();
    const tenth = await sendMessage(session.sessionId, tenthId, 'tenth message');
    expect(tenth.status, describeResponse(tenth)).toBe(200);
    expect(tenth.body.data).toMatchObject({ interactionCount: 10, isLocked: true, shouldShowSurvey: true });

    const survey = await submitSurvey(session.sessionId, validSurveyBody());
    expect(survey.status, describeResponse(survey)).toBe(200);
    const rowsBefore = await messageCount(session.sessionId);

    // Same clientMessageId: 200 with the original messages, no writes, and shouldShowSurvey
    // reflects the CURRENT survey flag (deviation noted in the implementation: the replay does
    // not resurrect the survey prompt once the survey has been submitted).
    const replay = await sendMessage(session.sessionId, tenthId, 'tenth message');
    expect(replay.status, describeResponse(replay)).toBe(200);
    expect(replay.body.data.userMessage).toEqual(tenth.body.data.userMessage);
    expect(replay.body.data.agentMessage).toEqual(tenth.body.data.agentMessage);
    expect(replay.body.data).toMatchObject({ interactionCount: 10, isLocked: true, shouldShowSurvey: false });

    // A NEW clientMessageId is refused because the session is completed.
    const fresh = await sendMessage(session.sessionId, randomUUID(), 'one more');
    expect(fresh.status).toBe(409);
    expect(fresh.body.error.code).toBe('SESSION_COMPLETED');
    expect(await messageCount(session.sessionId)).toBe(rowsBefore);
  });

  it('requires a valid session', async () => {
    const res = await submitSurvey(randomUUID(), validSurveyBody());
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('SESSION_INVALID');
  });
});

describe('oversized request bodies', () => {
  it('returns 413 PAYLOAD_TOO_LARGE for a JSON body over the 100 kB express.json limit', async () => {
    const res = await api()
      .post('/api/sessions')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ externalId: 'x'.repeat(120_000) }));
    expect(res.status, describeResponse(res)).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});
