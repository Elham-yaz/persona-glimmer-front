// A session is served by its own prompt_version stamp for its whole life: the same prompt on
// every interaction, the description only if its treatment includes one, and a stamp that
// nothing rewrites (not the 10th interaction that locks it, not the questionnaire, not the
// completion code). Stamps 2.0-2.2 stand for sessions created before the 2.3 backend was
// deployed; they are reproduced here by re-stamping, which is all that distinguishes them.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import pool, { closePool } from '../src/config/database';
import { treatmentOf } from '../src/config/study';
import { AgentService, ChatMessage } from '../src/services/agent.service';
import { OpenAIService } from '../src/services/openai.service';
import {
  api,
  closeServer,
  createSession,
  describeResponse,
  getMe,
  sendMessage,
  startServer,
  submitSurvey,
  validSurveyBody,
} from './helpers';

beforeAll(async () => {
  await startServer();
});

afterAll(async () => {
  await closeServer();
  await closePool();
});

afterEach(() => {
  delete process.env.ALLOW_FORCED_ASSIGNMENT;
  vi.restoreAllMocks();
});

async function stampOf(sessionId: string): Promise<string> {
  const { rows } = await pool.query('SELECT prompt_version FROM sessions WHERE id = $1', [sessionId]);
  return rows[0].prompt_version;
}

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

describe('a session keeps its stamp and its treatment from the first interaction to the completion code', () => {
  // [stamp, the builder version whose prompt every one of its 10 interactions must get]
  it.each([
    ['2.0', '2.2'],
    ['2.1', '2.2'],
    ['2.2', '2.2'],
    ['2.3-no-intro', '2.3'],
  ])('stamp %s: the %s prompt on all 10 interactions, never a description, stamp unchanged through lock, survey and completion', async (stamp, promptOf) => {
    process.env.ALLOW_FORCED_ASSIGNMENT = 'true';
    const force = { agentConditionId: 4, contextId: 3 };
    const session = await createSession({ showsAgentDescription: stamp !== '2.3-no-intro', force });
    if (stamp !== '2.3-no-intro') {
      await pool.query('UPDATE sessions SET prompt_version = $2 WHERE id = $1', [session.sessionId, stamp]);
    }
    const plain = { displayName: 'AI agent' };
    const condition = (await pool.query('SELECT * FROM agent_conditions WHERE id = $1', [force.agentConditionId])).rows[0];
    const context = (await pool.query('SELECT * FROM contexts WHERE id = $1', [force.contextId])).rows[0];
    const guardrail = (await pool.query('SELECT * FROM global_guardrails WHERE id = 1')).rows[0];
    const expectedPrompt = AgentService.buildSystemPrompt(condition, context, guardrail, promptOf);
    // The two treatments really are different prompts for this cell.
    expect(AgentService.buildSystemPrompt(condition, context, guardrail, '2.2')).not.toBe(
      AgentService.buildSystemPrompt(condition, context, guardrail, '2.3')
    );

    expect((await getMe(session.sessionId)).body.data.agent).toEqual(plain);
    const seen = recordModelInput();
    for (let i = 1; i <= 10; i++) {
      const res = await sendMessage(session.sessionId, `m-${i}`, i === 1 ? session.openingMessage : `message ${i}`);
      expect(res.status, describeResponse(res)).toBe(200);
      expect(JSON.stringify(res.body), `interaction ${i}`).not.toMatch(/description|This agent is/);
      expect(seen, `interaction ${i}`).toHaveLength(i);
      expect(seen[i - 1][0], `interaction ${i}`).toEqual({ role: 'system', content: expectedPrompt });
      expect(await stampOf(session.sessionId), `interaction ${i}`).toBe(stamp);
      expect((await getMe(session.sessionId)).body.data.agent, `interaction ${i}`).toEqual(plain);
    }
    expect((await getMe(session.sessionId)).body.data.isLocked).toBe(true);

    const survey = await submitSurvey(session.sessionId, validSurveyBody());
    expect(survey.status, describeResponse(survey)).toBe(200);
    expect(JSON.stringify(survey.body)).not.toMatch(/description|This agent is/);
    expect(await stampOf(session.sessionId)).toBe(stamp);
    const done = await getMe(session.sessionId);
    expect(done.body.data.surveyCompleted).toBe(true);
    expect(done.body.data.agent).toEqual(plain);
  });

  it('stamp 2.3: the description and the stamp survive lock, survey and completion', async () => {
    const session = await createSession();
    expect(session.agent.description).toMatch(/^This agent is /);
    for (let i = 1; i <= 10; i++) {
      const res = await sendMessage(session.sessionId, `m-${i}`, i === 1 ? session.openingMessage : `message ${i}`);
      expect(res.status, describeResponse(res)).toBe(200);
    }
    expect(await stampOf(session.sessionId)).toBe('2.3');
    expect((await getMe(session.sessionId)).body.data.agent).toEqual(session.agent);
    expect((await submitSurvey(session.sessionId, validSurveyBody())).status).toBe(200);
    expect(await stampOf(session.sessionId)).toBe('2.3');
    expect((await getMe(session.sessionId)).body.data.agent).toEqual(session.agent);
  });
});

describe('showsAgentDescription counts only as the boolean true', () => {
  it.each([
    ['the string "true"', 'true'],
    ['the string "false"', 'false'],
    ['the number 1', 1],
    ['the number 0', 0],
    ['null', null],
    ['an empty string', ''],
    ['an array', [true]],
    ['an object', { value: true }],
  ])('%s is a 400 and creates nothing', async (_name, value) => {
    const before = (await pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n;
    const res = await api().post('/api/sessions').send({ showsAgentDescription: value });
    expect(res.status, describeResponse(res)).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toContain('showsAgentDescription');
    expect((await pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n).toBe(before);
  });
});

describe('treatmentOf on stamps that no code writes', () => {
  it('only the exact strings 2.0, 2.1 and 2.2 select the earlier treatment; anything else is served as the current version', () => {
    // No code writes such stamps (the column is set once, by the INSERT). This pins what would
    // happen to a hand-edited one, so that a change of this behaviour is a decision.
    for (const odd of ['', '2', '2.2 ', ' 2.2', '2.20', 'v2.2', '2.10']) {
      expect(treatmentOf(odd), JSON.stringify(odd)).toEqual({ researcherDefinitions: true, agentDescription: true });
    }
    // The suffix is matched exactly, at the end.
    expect(treatmentOf('2.3-NO-INTRO')).toEqual({ researcherDefinitions: true, agentDescription: true });
    expect(treatmentOf('2.3-no-intro ')).toEqual({ researcherDefinitions: true, agentDescription: true });
  });
});
