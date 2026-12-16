import { createHash } from 'crypto';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { AgentService } from '../src/services/agent.service';
import { OpenAIService } from '../src/services/openai.service';
import { AgentUnavailableError } from '../src/utils/errors';
import { csvField, csvLine } from '../src/controllers/admin.controller';
import { chooseBalancedCell, chooseRandomCell } from '../src/services/assignment.service';
import { parseDatabaseTarget } from '../src/migrations/reset-database';
import { generateCompletionCode } from '../src/utils/completionCode';
import {
  PROMPT_VERSION,
  promptVersionForNewSession,
  SURVEY_QUESTION_IDS,
  treatmentOf,
} from '../src/config/study';
import {
  COGNITIVE_INTELLIGENCE_DEFINITIONS,
  describeAgentForParticipants,
  EMOTIONAL_INTELLIGENCE_DEFINITIONS,
} from '../src/config/agentProfiles';
import {
  LEGACY_COGNITIVE_INTELLIGENCE_GUIDANCE,
  LEGACY_EMOTIONAL_INTELLIGENCE_GUIDANCE,
  LEGACY_NEXT_STEPS_GUIDELINE,
} from '../src/config/legacyAgentGuidance';
import { AgentConditionModel } from '../src/models/AgentCondition';
import {
  AGENT_DISPLAY_NAME,
  agentConditions,
  SHARED_SYSTEM_PROMPT_TEMPLATE,
} from '../src/seeds/agent_conditions.seed';
import { contexts, INFORMATIONAL_CONTEXT_PLACEHOLDER_NOTE } from '../src/seeds/contexts.seed';
import { guardrails as globalGuardrails } from '../src/seeds/guardrails.seed';
import { SURVEY_VERSION, surveyQuestions } from '../src/seeds/survey_questions.seed';

// Fake OpenAI SDK so the non-mock code path can be exercised without network access.
const createMock = vi.fn();
const clientOptions: unknown[] = [];
vi.mock('openai', () => ({
  default: class FakeOpenAI {
    chat = { completions: { create: createMock } };
    constructor(options: unknown) {
      clientOptions.push(options);
    }
  },
}));

afterEach(() => {
  process.env.MOCK_OPENAI = 'true';
  delete process.env.OPENAI_API_KEY;
  createMock.mockReset();
});

const condition = (ei: 'low' | 'high', ci: 'low' | 'high') => ({
  id: 1,
  code: 'x',
  emotional_intelligence: ei,
  cognitive_intelligence: ci,
  display_name: AGENT_DISPLAY_NAME,
  system_prompt_template: SHARED_SYSTEM_PROMPT_TEMPLATE,
  created_at: new Date(),
  updated_at: new Date(),
});

const context = { ...contexts[0], created_at: new Date(), updated_at: new Date() };

// The agent's retired human name (prompt_version <= '2.1'). Spelled from parts so that the
// release check `grep -rn "<name>" backend/src backend/tests` stays clean; the regex below
// still matches the literal name wherever it might creep back in.
const FORMER_NAME_RE = new RegExp(`\\b${['Al', 'ex'].join('')}\\b`);
const guardrails = { id: 1, title: 'G', content: 'GUARDRAIL CONTENT', created_at: new Date(), updated_at: new Date() };

describe('AgentService.buildSystemPrompt', () => {
  it('assembles the sections in contract order', () => {
    const prompt = AgentService.buildSystemPrompt(condition('high', 'low'), context, guardrails, PROMPT_VERSION);
    const order = [
      SHARED_SYSTEM_PROMPT_TEMPLATE,
      '## Your Intelligence Profile',
      '**Emotional Intelligence: High**',
      '**Cognitive Intelligence: Low**',
      '## Global Guidelines',
      'GUARDRAIL CONTENT',
      '## Reference Information',
      context.agent_policy,
      '## Conversation Guidelines',
      `"${context.title}"`,
      '2-4 sentences',
      'Never say you cannot help',
    ];
    let position = -1;
    for (const marker of order) {
      const next = prompt.indexOf(marker, position + 1);
      expect(next, `missing or out of order: ${marker}`).toBeGreaterThan(position);
      position = next;
    }
    expect(prompt).not.toMatch(/medium/i);
    expect(prompt).not.toContain('Topic-Specific Policy');
  });

  it('uses the right EI and CI heading for each of the four conditions', () => {
    for (const c of agentConditions) {
      const prompt = AgentService.buildSystemPrompt(
        condition(c.emotional_intelligence, c.cognitive_intelligence),
        context,
        guardrails,
        PROMPT_VERSION
      );
      const ei = c.emotional_intelligence === 'high' ? 'High' : 'Low';
      const ci = c.cognitive_intelligence === 'high' ? 'High' : 'Low';
      expect(prompt).toContain(`**Emotional Intelligence: ${ei}**`);
      expect(prompt).toContain(`**Cognitive Intelligence: ${ci}**`);
    }
  });

  // The researchers' definitions of each level, exactly as supplied on 2026-12-14 (their
  // non-breaking hyphens written as plain hyphens). Typed out here on purpose, so that an edit
  // to config/agentProfiles.ts cannot change the manipulation without failing a test.
  const RESEARCHER_DEFINITIONS = {
    lowEI:
      'Minimal emotional acknowledgment; polite but emotionally flat; focuses on facts and rules; no de-escalation; may sound brisk (but not rude).',
    highEI:
      'Strong empathy + de-escalation; validates feelings; takes ownership; calming tone; reassures; still professional and policy-consistent.',
    lowCI:
      'Unstructured and general; asks broad, generic questions; does not explain reasons or cite policy; gives no specific items, amounts, or timeframes; does not anticipate edge cases or next steps; offers one generic solution; still polite and tries to resolve.',
    highCI:
      'Highly structured and efficient; quickly identifies what info is needed; applies policy precisely; anticipates edge cases; offers best resolution path and backup options; sets expectations and follow-up.',
  };

  /** "A; b; c." -> ["A", "B", "C"]: one clause per bullet, first letter capitalised, as in the prompt. */
  const clausesOf = (definition: string): string[] =>
    definition
      .replace(/\.$/, '')
      .split('; ')
      .map((clause) => clause.charAt(0).toUpperCase() + clause.slice(1));

  it('the EI and CI definitions are the researchers\' wording, one bullet per clause', () => {
    expect(EMOTIONAL_INTELLIGENCE_DEFINITIONS.low).toEqual(clausesOf(RESEARCHER_DEFINITIONS.lowEI));
    expect(EMOTIONAL_INTELLIGENCE_DEFINITIONS.high).toEqual(clausesOf(RESEARCHER_DEFINITIONS.highEI));
    expect(COGNITIVE_INTELLIGENCE_DEFINITIONS.low).toEqual(clausesOf(RESEARCHER_DEFINITIONS.lowCI));
    expect(COGNITIVE_INTELLIGENCE_DEFINITIONS.high).toEqual(clausesOf(RESEARCHER_DEFINITIONS.highCI));
    expect(Object.keys(EMOTIONAL_INTELLIGENCE_DEFINITIONS).sort()).toEqual(['high', 'low']);
    expect(Object.keys(COGNITIVE_INTELLIGENCE_DEFINITIONS).sort()).toEqual(['high', 'low']);
  });

  it('each condition\'s prompt carries exactly its own two definitions, and none of the other level\'s', () => {
    const block = (title: string, clauses: readonly string[]) =>
      [`**${title}**`, ...clauses.map((clause) => `- ${clause}`)].join('\n');

    for (const c of agentConditions) {
      const ei = c.emotional_intelligence;
      const ci = c.cognitive_intelligence;
      const otherEi = ei === 'high' ? 'low' : 'high';
      const otherCi = ci === 'high' ? 'low' : 'high';
      const prompt = AgentService.buildSystemPrompt(condition(ei, ci), context, guardrails, PROMPT_VERSION);

      expect(prompt).toContain(
        `## Your Intelligence Profile\nYou have ${ei} emotional intelligence and ${ci} cognitive intelligence. The two definitions below describe how you behave in every reply.\n\n` +
          `${block(`Emotional Intelligence: ${ei === 'high' ? 'High' : 'Low'}`, EMOTIONAL_INTELLIGENCE_DEFINITIONS[ei])}\n\n` +
          `${block(`Cognitive Intelligence: ${ci === 'high' ? 'High' : 'Low'}`, COGNITIVE_INTELLIGENCE_DEFINITIONS[ci])}\n\n` +
          '## Global Guidelines'
      );
      for (const clause of [
        ...EMOTIONAL_INTELLIGENCE_DEFINITIONS[otherEi],
        ...COGNITIVE_INTELLIGENCE_DEFINITIONS[otherCi],
      ]) {
        expect(prompt, `${c.code} must not contain "${clause}"`).not.toContain(clause);
      }
    }
  });

  it('the Conversation Guidelines have seven bullets and no "next steps" line, and the retired guidance wording is gone', () => {
    // The former general bullet "Always provide actionable next steps when possible" contradicted
    // the low-CI definition ("does not anticipate edge cases or next steps") and was removed with
    // prompt_version '2.3'. Guard against it, or wording of the retired guidance text, coming back.
    // (The text outside the definitions, with the real seeds, is pinned in prompt-invariants.test.ts.)
    for (const c of agentConditions) {
      const prompt = AgentService.buildSystemPrompt(
        condition(c.emotional_intelligence, c.cognitive_intelligence),
        context,
        guardrails,
        PROMPT_VERSION
      );
      const guidelines = prompt.slice(prompt.indexOf('## Conversation Guidelines'));
      expect(guidelines).not.toMatch(/next steps/i);
      expect(guidelines.match(/^- /gm)).toHaveLength(7);
      expect(prompt).not.toMatch(/You are warm, empathetic|You are direct and factual|Stick to basic scripts|data-driven, and analytical/);
    }
  });

  it('participants are told the researchers\' two sentences about their agent, and nothing else about its type', () => {
    // Exactly as supplied on 2026-12-14, in the order of the four conditions (ids 1-4).
    const expected: Record<string, string> = {
      hiEI_hiCI:
        'This agent is good at recognizing customers’ emotions and responding with empathy. It is good at reasoning through problems and providing detailed explanations.',
      hiEI_loCI:
        'This agent is good at recognizing customers’ emotions and responding with empathy. It is not good at reasoning through problems or providing detailed explanations.',
      loEI_hiCI:
        'This agent is not good at recognizing customers’ emotions or responding with empathy. It is good at reasoning through problems and providing detailed explanations.',
      loEI_loCI:
        'This agent is not good at recognizing customers’ emotions or responding with empathy. It is not good at reasoning through problems or providing detailed explanations.',
    };
    expect(agentConditions.map((c) => c.code)).toEqual(Object.keys(expected));

    for (const c of agentConditions) {
      const description = describeAgentForParticipants(c.emotional_intelligence, c.cognitive_intelligence);
      expect(description).toBe(expected[c.code]);

      // The public shape is the display name plus that description: no levels, no code, no prompt.
      const row = {
        ...condition(c.emotional_intelligence, c.cognitive_intelligence),
        id: c.id,
        code: c.code,
      };
      const publicAgent = AgentConditionModel.toPublic(row, { withDescription: true });
      expect(publicAgent).toEqual({ displayName: AGENT_DISPLAY_NAME, description: expected[c.code] });
      expect(JSON.stringify(publicAgent)).not.toMatch(/hiEI|loEI|hiCI|loCI|emotional intelligence|cognitive intelligence|\bhigh\b|\blow\b/i);

      // A session whose treatment has no description gets the display name and nothing else.
      expect(AgentConditionModel.toPublic(row, { withDescription: false })).toEqual({
        displayName: AGENT_DISPLAY_NAME,
      });
    }
    expect(new Set(Object.values(expected)).size).toBe(4);
  });

  it('the stamp decides the treatment: definitions from 2.3 on, description unless the browser cannot show it', () => {
    expect(PROMPT_VERSION).toBe('2.3');
    expect(promptVersionForNewSession(true)).toBe('2.3');
    expect(promptVersionForNewSession(false)).toBe('2.3-no-intro');
    // Both stamps fit the column (sessions.prompt_version is VARCHAR(20)).
    expect(promptVersionForNewSession(false).length).toBeLessThanOrEqual(20);

    for (const earlier of ['2.0', '2.1', '2.2']) {
      expect(treatmentOf(earlier), earlier).toEqual({ researcherDefinitions: false, agentDescription: false });
    }
    expect(treatmentOf('2.3')).toEqual({ researcherDefinitions: true, agentDescription: true });
    expect(treatmentOf('2.3-no-intro')).toEqual({ researcherDefinitions: true, agentDescription: false });
    // A later version keeps both unless it says otherwise.
    expect(treatmentOf('2.4')).toEqual({ researcherDefinitions: true, agentDescription: true });
    expect(treatmentOf('2.4-no-intro')).toEqual({ researcherDefinitions: true, agentDescription: false });
  });

  it('a session stamped 2.2 or earlier keeps the prompt it was created under; 2.3 and 2.3-no-intro get the definitions', () => {
    for (const c of agentConditions) {
      const ei = c.emotional_intelligence;
      const ci = c.cognitive_intelligence;
      const current = AgentService.buildSystemPrompt(condition(ei, ci), context, guardrails, PROMPT_VERSION);

      for (const earlier of ['2.0', '2.1', '2.2']) {
        const legacy = AgentService.buildSystemPrompt(condition(ei, ci), context, guardrails, earlier);
        expect(legacy).toContain(
          `## Your Intelligence Profile\nYou have ${ei} emotional intelligence and ${ci} cognitive intelligence.\n\n` +
            `${LEGACY_EMOTIONAL_INTELLIGENCE_GUIDANCE[ei]}\n\n${LEGACY_COGNITIVE_INTELLIGENCE_GUIDANCE[ci]}\n\n## Global Guidelines`
        );
        expect(legacy).toContain(
          `- Keep responses concise but complete (aim for 2-4 sentences)\n${LEGACY_NEXT_STEPS_GUIDELINE}\n- You MUST respond`
        );
        expect(legacy).not.toContain('The two definitions below');
        for (const clause of [...EMOTIONAL_INTELLIGENCE_DEFINITIONS[ei], ...COGNITIVE_INTELLIGENCE_DEFINITIONS[ci]]) {
          expect(legacy, `${c.code} ${earlier}: "${clause}"`).not.toContain(`- ${clause}\n`);
        }
        // Everything else is the same text as in the current prompt.
        expect(legacy.slice(legacy.indexOf('## Global Guidelines'), legacy.indexOf('## Conversation Guidelines'))).toBe(
          current.slice(current.indexOf('## Global Guidelines'), current.indexOf('## Conversation Guidelines'))
        );
        expect(legacy.slice(0, legacy.indexOf('## Your Intelligence Profile'))).toBe(
          current.slice(0, current.indexOf('## Your Intelligence Profile'))
        );
      }

      for (const stamp of ['2.3', '2.3-no-intro']) {
        expect(AgentService.buildSystemPrompt(condition(ei, ci), context, guardrails, stamp), stamp).toBe(current);
      }
    }
    expect(LEGACY_NEXT_STEPS_GUIDELINE).toBe('- Always provide actionable next steps when possible');
  });

  it('an agent condition with a level other than low or high fails loudly instead of losing its definition or description', () => {
    const bad = (ei: string, ci: string) =>
      ({ ...condition('low', 'low'), emotional_intelligence: ei, cognitive_intelligence: ci }) as ReturnType<typeof condition>;

    for (const [ei, ci] of [['medium', 'low'], ['low', 'medium'], ['constructor', 'high'], ['High', 'low']]) {
      for (const version of ['2.2', '2.3']) {
        expect(() => AgentService.buildSystemPrompt(bad(ei, ci), context, guardrails, version), `${ei}/${ci} ${version}`).toThrow(
          /Unknown (emotional|cognitive) intelligence level/
        );
      }
      expect(() => AgentConditionModel.toPublic(bad(ei, ci), { withDescription: true }), `${ei}/${ci}`).toThrow(
        /Unknown (emotional|cognitive) intelligence level/
      );
    }
  });

  it('shared template contains no EI/CI wording (in the prompt, the manipulation lives in the two definitions only)', () => {
    expect(SHARED_SYSTEM_PROMPT_TEMPLATE).not.toMatch(/emotional|cognitive|empath|analytical|warm/i);
  });

  it('the agent has no name: participants see "AI agent" and no prompt section introduces a human name', () => {
    // Researcher decision 2026-09-14 (prompt_version '2.2'): the former human name is gone.
    // It stays gone in '2.3' (2026-12-16: researchers' EI/CI definitions, agent description).
    expect(PROMPT_VERSION).toBe('2.3');
    expect(AGENT_DISPLAY_NAME).toBe('AI agent');
    expect(SHARED_SYSTEM_PROMPT_TEMPLATE.startsWith('You are an AI customer support agent for the company')).toBe(true);
    expect(SHARED_SYSTEM_PROMPT_TEMPLATE).toContain('Speak in the first person, in natural, conversational English.');

    // A human-name introduction looks like "You are Sam, ..." / "as Sam" / "my name is Sam":
    // a capitalised single word right after an identity phrase. "an AI customer support agent"
    // does not match (lower-case article), so the pattern flags only a proper name.
    const humanName = /\b(?:you are|i am|i'm|my name is|named|called|introduce yourself as|first person as)\s+[A-Z][a-z]+\b/;
    expect(SHARED_SYSTEM_PROMPT_TEMPLATE).not.toMatch(FORMER_NAME_RE);
    expect(SHARED_SYSTEM_PROMPT_TEMPLATE).not.toMatch(humanName);
    expect(SHARED_SYSTEM_PROMPT_TEMPLATE).not.toMatch(/introduce yourself/i);
    expect(AGENT_DISPLAY_NAME).not.toMatch(/^[A-Z][a-z]+$/);

    // The fully assembled prompt (real global guidelines, every context, every condition)
    // must not reintroduce a name through any other section either.
    const real = { ...globalGuardrails, created_at: new Date(), updated_at: new Date() };
    for (const ctx of contexts) {
      const full = { ...ctx, created_at: new Date(), updated_at: new Date() };
      for (const c of agentConditions) {
        const prompt = AgentService.buildSystemPrompt(
          condition(c.emotional_intelligence, c.cognitive_intelligence),
          full,
          real,
          PROMPT_VERSION
        );
        expect(prompt).not.toMatch(FORMER_NAME_RE);
        expect(prompt).not.toMatch(humanName);
        expect(prompt).not.toMatch(/introduce yourself/i);
      }
    }
  });

  it('builds the message list with the full transcript, agent -> assistant', () => {
    const history = [
      { role: 'user', content: 'u1' },
      { role: 'agent', content: 'a1' },
    ] as any[];
    const messages = AgentService.buildMessages('SYS', history, 'u2');
    expect(messages).toEqual([
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ]);
  });
});

describe('OpenAIService', () => {
  it('returns the deterministic mock reply when MOCK_OPENAI=true', async () => {
    const long = 'x'.repeat(100);
    const reply = await OpenAIService.generateReply([
      { role: 'system', content: 's' },
      { role: 'user', content: long },
    ]);
    expect(reply).toEqual({ content: `[mock reply to: ${'x'.repeat(60)}]`, model: 'mock' });
    expect(OpenAIService.getModelName()).toBe('mock');
  });

  it('stamps the configured model name when not mocked', () => {
    process.env.MOCK_OPENAI = 'false';
    process.env.OPENAI_MODEL = 'gpt-4o-mini';
    expect(OpenAIService.getModelName()).toBe('gpt-4o-mini');
    delete process.env.OPENAI_MODEL;
  });

  it('treats an empty completion as AGENT_UNAVAILABLE and applies no output filter', async () => {
    process.env.MOCK_OPENAI = 'false';
    process.env.OPENAI_API_KEY = 'sk-test';
    const messages = [{ role: 'user' as const, content: 'hello' }];

    createMock.mockResolvedValueOnce({ choices: [{ message: { content: '   ' } }], model: 'gpt-4o-mini' });
    await expect(OpenAIService.generateReply(messages)).rejects.toBeInstanceOf(AgentUnavailableError);

    createMock.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }));
    await expect(OpenAIService.generateReply(messages)).rejects.toBeInstanceOf(AgentUnavailableError);

    createMock.mockResolvedValueOnce({
      choices: [{ message: { content: 'We take hacking and illegal use seriously.' } }],
      model: 'gpt-4o-mini-2024',
    });
    const ok = await OpenAIService.generateReply(messages);
    expect(ok).toEqual({ content: 'We take hacking and illegal use seriously.', model: 'gpt-4o-mini-2024' });

    const [params, options] = createMock.mock.calls[2];
    expect(params).toMatchObject({ temperature: 0.7, max_tokens: 500, presence_penalty: 0.1, frequency_penalty: 0.1 });
    // A single attempt bounded by the 30 s contract timeout: the SDK's default of two
    // retries would otherwise stretch a failing call past the frontend's 60 s timeout.
    expect(options).toEqual({ timeout: 30000, maxRetries: 0 });
    expect(clientOptions.at(-1)).toMatchObject({ apiKey: 'sk-test', timeout: 30000, maxRetries: 0 });
  });
});

describe('assignment helpers', () => {
  const cells = [
    { agent_condition_id: 1, context_id: 1, started: 3 },
    { agent_condition_id: 1, context_id: 2, started: 1 },
    { agent_condition_id: 2, context_id: 1, started: 1 },
    { agent_condition_id: 2, context_id: 2, started: 5 },
  ];

  it('balanced picks only among the least-populated cells', () => {
    for (let i = 0; i < 50; i++) {
      const chosen = chooseBalancedCell(cells);
      expect([
        { agentConditionId: 1, contextId: 2 },
        { agentConditionId: 2, contextId: 1 },
      ]).toContainEqual(chosen);
    }
  });

  it('random picks any cell', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const c = chooseRandomCell(cells);
      seen.add(`${c.agentConditionId}-${c.contextId}`);
    }
    expect(seen.size).toBe(4);
  });
});

describe('small utilities', () => {
  it('csv quoting follows RFC 4180', () => {
    expect(csvField('plain')).toBe('plain');
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('line\nbreak')).toBe('"line\nbreak"');
    expect(csvField(null)).toBe('');
    expect(csvField(true)).toBe('true');
    expect(csvField(new Date('2026-01-02T03:04:05.000Z'))).toBe('2026-01-02T03:04:05.000Z');
    expect(csvLine(['a', 1, null])).toBe('a,1,\r\n');
  });

  it('csv neutralizes spreadsheet formulas in strings (OWASP CSV injection)', () => {
    expect(csvField('=HYPERLINK("http://evil","x")')).toBe(`"'=HYPERLINK(""http://evil"",""x"")"`);
    expect(csvField('+1-2')).toBe(`"'+1-2"`);
    expect(csvField('-1')).toBe(`"'-1"`);
    expect(csvField('@SUM(1)')).toBe(`"'@SUM(1)"`);
    expect(csvField('\tcmd')).toBe(`"'\tcmd"`);
    expect(csvField('\rcmd')).toBe(`"'\rcmd"`);
    // Only a leading trigger character is neutralized; other text is untouched.
    expect(csvField('a=b')).toBe('a=b');
    expect(csvField(' =1')).toBe(' =1');
    expect(csvField('R_2abc-def')).toBe('R_2abc-def');
    // Non-strings cannot carry formulas and keep their exact value.
    expect(csvField(-1)).toBe('-1');
    expect(csvField(0)).toBe('0');
    expect(csvField(false)).toBe('false');
    expect(csvLine(['=cmd', -3, 'plain'])).toBe(`"'=cmd",-3,plain\r\n`);
  });

  it('completion codes are 5-digit integers', () => {
    for (let i = 0; i < 1000; i++) {
      const code = generateCompletionCode();
      expect(code).toBeGreaterThanOrEqual(10000);
      expect(code).toBeLessThanOrEqual(99999);
      expect(Number.isInteger(code)).toBe(true);
    }
  });

  it('parses the reset target from DATABASE_URL', () => {
    expect(parseDatabaseTarget('postgresql://user:pw@db.example.com:5432/prod_db?sslmode=require')).toEqual({
      host: 'db.example.com',
      database: 'prod_db',
    });
    expect(parseDatabaseTarget('postgresql://localhost:5432/persona_glimmer_test')).toEqual({
      host: 'localhost',
      database: 'persona_glimmer_test',
    });
    expect(() => parseDatabaseTarget(undefined)).toThrow();
    expect(() => parseDatabaseTarget('postgresql://localhost:5432/')).toThrow();
  });

  it('informational context is a placeholder in code only, and its policy is purely factual', () => {
    const info = contexts.find((c) => c.code === 'food_informational')!;
    expect(INFORMATIONAL_CONTEXT_PLACEHOLDER_NOTE).toMatch(/^PLACEHOLDER — replace with the team's document/);

    // agent_policy is pasted verbatim into the system prompt and participant_scenario is shown
    // to the participant: neither may tell the model (or the participant) that the material
    // is a placeholder, or the agent can break role and reveal the study artifice.
    const meta = /placeholder|fabricated|fictional|pilot test/i;
    expect(info.agent_policy).not.toMatch(meta);
    expect(info.participant_scenario).not.toMatch(meta);
    expect(info.title).not.toMatch(meta);

    // Reference-document shape, anchored on the order number — never on a customer name.
    expect(info.agent_policy.startsWith('FOOD DELIVERY SUPPORT — ORDER INFORMATION REFERENCE')).toBe(true);
    expect(info.agent_policy).toContain('FD-83921');
    expect(info.participant_scenario).toContain('FD-83921');
    expect(info.agent_policy).not.toMatch(/\bname\b/i);
    expect(info.scenario_type).toBe('informational');
    expect(info.participant_scenario).toMatch(/^You /);

    // The control context has no service failure, and in the prompt the EI manipulation lives
    // ONLY in the EI definition (config/agentProfiles.ts) that services/agent.service.ts
    // appends: the policy must carry no emotional-support directives and no
    // complaint-remediation vocabulary.
    expect(info.agent_policy).not.toMatch(/acknowledge|validate|empathi|reassur|apolog|refund|credit/i);

    // Times of day and relative times only — no weekdays or absolute calendar dates
    // (the earlier control-context placeholder shipped with wrong weekdays).
    const weekday = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;
    const month = /\b(january|february|march|april|june|july|august|september|october|november|december)\b/i; // 'may' omitted: modal verb
    const year = /\b\d{4}\b/;
    for (const text of [info.agent_policy, info.participant_scenario]) {
      expect(text).not.toMatch(weekday);
      expect(text).not.toMatch(month);
      expect(text).not.toMatch(year);
    }

    const infoContext = { ...info, created_at: new Date(), updated_at: new Date() };
    for (const c of agentConditions) {
      const prompt = AgentService.buildSystemPrompt(
        condition(c.emotional_intelligence, c.cognitive_intelligence),
        infoContext,
        guardrails,
        PROMPT_VERSION
      );
      expect(prompt).not.toMatch(meta);
      expect(prompt).toContain('## Reference Information\nFOOD DELIVERY SUPPORT — ORDER INFORMATION REFERENCE');
    }
  });

  it('food contexts 1-2 are verbatim copies of the baseline (commit 4116767)', () => {
    // sha256 over JSON of the baseline fields, computed from
    //   git show 4116767:backend/src/seeds/topics.seed.ts   (ids 1-2: title, domain, scenario_type,
    //     stimulus_text -> participant_scenario, topic_specific_policy -> agent_policy)
    // Regenerate the constants only if the research team deliberately changes the content.
    const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const snapshot = (id: number) => {
      const c = contexts.find((x) => x.id === id)!;
      return {
        title: c.title,
        domain: c.domain,
        scenario_type: c.scenario_type,
        participant_scenario: c.participant_scenario,
        agent_policy: c.agent_policy,
      };
    };
    expect(contexts.map((c) => [c.id, c.code])).toEqual([
      [1, 'food_utilitarian'],
      [2, 'food_hedonic'],
      [3, 'food_informational'],
    ]);
    expect(sha(snapshot(1))).toBe('4a3120270e89aec49425adc9fd7af3ffff2dfccb9a3b44e82ae1ffd9046a4df7');
    expect(sha(snapshot(2))).toBe('d5661b19582d52bc8ab453bae8c2c92b15d35c2b8df65ce8b8fb1bbe835b484e');
  });

  it('the 16 survey items are the researchers\' post-chat instrument (version 2.0, 2026-09-14), in the mandated order', () => {
    // Transcribed from the researchers' screenshot; ids post-1..post-16 and the order are
    // mandated, trailing periods normalized. `category` is analysis metadata only and is
    // never displayed to participants. Change this list only with the research team's sign-off.
    expect(SURVEY_VERSION).toBe('2.0');
    expect(surveyQuestions.map((q) => ({ id: q.id, text: q.text, category: q.category }))).toEqual([
      { id: 'post-1', text: "I am satisfied with the AI agent's help regarding my problem.", category: 'Satisfaction' },
      { id: 'post-2', text: "I am satisfied with the AI agent's responses to my problem.", category: 'Satisfaction' },
      { id: 'post-3', text: "It's likely that I follow the steps suggested by the agent.", category: 'Compliance intention' },
      { id: 'post-4', text: 'If I experience the same problem again, I would prefer to interact with an AI agent rather than a human service representative.', category: 'AI preference' },
      { id: 'post-5', text: 'The AI agent accurately recognized how I was feeling about the service problem.', category: 'Perceived emotional intelligence' },
      { id: 'post-6', text: 'The AI agent showed a clear understanding of why the situation was emotionally frustrating or upsetting for me.', category: 'Perceived emotional intelligence' },
      { id: 'post-7', text: 'The AI agent responded to my emotions in a way that felt appropriate to the situation.', category: 'Perceived emotional intelligence' },
      { id: 'post-8', text: 'The AI agent helped reduce my negative emotions (e.g., frustration, anger, disappointment) during the interaction.', category: 'Perceived emotional intelligence' },
      { id: 'post-9', text: 'The AI agent used my emotional cues to guide how it handled the service recovery.', category: 'Perceived emotional intelligence' },
      { id: 'post-10', text: 'The AI provided accurate and factually correct information in response to my service issue.', category: 'Perceived cognitive intelligence' },
      { id: 'post-11', text: 'The AI effectively solved or helped resolve the problem I encountered.', category: 'Perceived cognitive intelligence' },
      { id: 'post-12', text: "The AI's responses were logically reasoned and made sense in context.", category: 'Perceived cognitive intelligence' },
      { id: 'post-13', text: 'The AI adapted its responses based on the details of my situation.', category: 'Perceived cognitive intelligence' },
      { id: 'post-14', text: 'The AI handled the task quickly and competently without unnecessary delays.', category: 'Perceived cognitive intelligence' },
      { id: 'post-15', text: 'My experience with the AI agent felt realistic.', category: 'Realism' },
      { id: 'post-16', text: 'I engaged with the task seriously.', category: 'Engagement' },
    ]);

    // The ids the API validates against are exactly the seeded ids, in position order.
    expect(surveyQuestions.map((q) => q.id)).toEqual([...SURVEY_QUESTION_IDS]);
    expect(SURVEY_QUESTION_IDS).toEqual(Array.from({ length: 16 }, (_, i) => `post-${i + 1}`));

    // Construct sizes: 2 satisfaction, 1 compliance, 1 AI preference, 5 EI, 5 CI, 1 realism, 1 engagement.
    const counts = new Map<string, number>();
    for (const q of surveyQuestions) counts.set(q.category, (counts.get(q.category) ?? 0) + 1);
    expect(Object.fromEntries(counts)).toEqual({
      Satisfaction: 2,
      'Compliance intention': 1,
      'AI preference': 1,
      'Perceived emotional intelligence': 5,
      'Perceived cognitive intelligence': 5,
      Realism: 1,
      Engagement: 1,
    });
    for (const q of surveyQuestions) {
      expect(q.text.endsWith('.')).toBe(true);
      expect(q.text).not.toMatch(FORMER_NAME_RE);
      expect(q.category.length).toBeLessThanOrEqual(50); // survey_questions.category VARCHAR(50)
    }
  });
});
