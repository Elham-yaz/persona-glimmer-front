// Guards on the fully assembled prompts: the 12 real ones (seeded persona, seeded guardrails,
// all three seeded contexts), not the stubbed ones the unit tests build. The definitions
// themselves are pinned word for word in unit.test.ts; this file covers everything around them
// and the complete result.
import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { AgentService } from '../src/services/agent.service';
import {
  COGNITIVE_INTELLIGENCE_DEFINITIONS,
  EMOTIONAL_INTELLIGENCE_DEFINITIONS,
} from '../src/config/agentProfiles';
import { PROMPT_VERSION } from '../src/config/study';
import {
  AGENT_DISPLAY_NAME,
  agentConditions,
  SHARED_SYSTEM_PROMPT_TEMPLATE,
} from '../src/seeds/agent_conditions.seed';
import { contexts } from '../src/seeds/contexts.seed';
import { guardrails } from '../src/seeds/guardrails.seed';

const now = new Date();
const realGuardrails = { ...guardrails, created_at: now, updated_at: now };

function realPrompt(
  c: (typeof agentConditions)[number],
  ctx: (typeof contexts)[number],
  promptVersion: string = PROMPT_VERSION
): string {
  return AgentService.buildSystemPrompt(
    {
      id: c.id,
      code: c.code,
      emotional_intelligence: c.emotional_intelligence,
      cognitive_intelligence: c.cognitive_intelligence,
      display_name: AGENT_DISPLAY_NAME,
      system_prompt_template: SHARED_SYSTEM_PROMPT_TEMPLATE,
      created_at: now,
      updated_at: now,
    },
    { ...ctx, created_at: now, updated_at: now },
    realGuardrails,
    promptVersion
  );
}

/** The prompt with the level words, the two headings and every definition bullet removed. */
function outsideDefinitions(prompt: string, ei: 'low' | 'high', ci: 'low' | 'high'): string {
  const bullets = new Set(
    [...EMOTIONAL_INTELLIGENCE_DEFINITIONS[ei], ...COGNITIVE_INTELLIGENCE_DEFINITIONS[ci]].map((x) => `- ${x}`)
  );
  return prompt
    .split('\n')
    .filter((line) => !bullets.has(line))
    .filter((line) => !/^\*\*(Emotional|Cognitive) Intelligence: (Low|High)\*\*$/.test(line))
    .join('\n')
    .replace(
      `You have ${ei} emotional intelligence and ${ci} cognitive intelligence.`,
      'You have {EI} emotional intelligence and {CI} cognitive intelligence.'
    );
}

/** One digest over the 12 prompts of a version, in seed order (conditions, then contexts). */
function digestOfAllPrompts(promptVersion: string): string {
  const digest = createHash('sha256');
  for (const c of agentConditions) {
    for (const ctx of contexts) {
      digest.update(`${c.code}/${ctx.code}\n${realPrompt(c, ctx, promptVersion)}\u0000`, 'utf8');
    }
  }
  return digest.digest('hex');
}

// Words that belong to the manipulated behaviour (taken from the researchers' definitions and
// from the guidance text they replaced).
const STEERING =
  /acknowledg|validat|empath|feelings|reassur|de-escalat|\bcalm|ownership|\bwarm(?! pita)|\bcaring|apolog|next (?:best )?steps?|follow-up|edge cases?|\bstructured|\bspecific|backup options?|timeframes?|\bgeneric|\bdetailed|\bconcise|\bcomplete\b/i;

// Lines outside the definitions that are KNOWN to touch that behaviour and were deliberately
// left in place (docs/ARCHITECTURE.md section 14, open item 8, plus the builder's length bullet).
const KNOWN_EXCEPTIONS = new Set([
  '2. Be truthful to the reference information you have been given. Base every statement about policies, orders, fees, delivery estimates, and remedies on that material. If the reference information does not cover something, say what you can confirm and offer the next best step (for example, a follow-up from the appropriate team) rather than guessing.',
  '- Acknowledge the emotional disappointment - this was a special occasion',
  '- Validate feelings about the special moment being spoiled',
  '- Keep responses concise but complete (aim for 2-4 sentences)',
]);

describe(`the assembled prompt outside the two definitions (real seeds, all 12 cells, version ${PROMPT_VERSION})`, () => {
  it('is identical for the four conditions of a context', () => {
    for (const ctx of contexts) {
      const variants = new Set(
        agentConditions.map((c) =>
          outsideDefinitions(realPrompt(c, ctx), c.emotional_intelligence, c.cognitive_intelligence)
        )
      );
      expect(variants.size, ctx.code).toBe(1);
    }
  });

  it('touches the manipulated behaviour only in the known, documented lines', () => {
    const offending = new Set<string>();
    for (const ctx of contexts) {
      for (const c of agentConditions) {
        const rest = outsideDefinitions(realPrompt(c, ctx), c.emotional_intelligence, c.cognitive_intelligence);
        for (const line of rest.split('\n')) {
          if (STEERING.test(line) && !KNOWN_EXCEPTIONS.has(line)) offending.add(`${ctx.code}: ${line}`);
        }
      }
    }
    expect([...offending]).toEqual([]);
  });
});

describe('the 12 complete prompts are frozen per prompt_version', () => {
  // SHA-256 over the 12 prompts of a version. Any change to the definitions or to the builder's
  // own lines changes the digest of the current version: that is a new treatment, so add a new
  // PROMPT_VERSION with a new digest instead of editing an existing one.
  //
  // The persona, the global guidelines and the context policies are part of every prompt too,
  // but they are seeded text, read from the database on every message and not versioned: a
  // seed change reaches every session, whatever its stamp, and changes BOTH digests. When a
  // seed is changed on purpose (for example the context-3 placeholder is replaced), bump
  // PROMPT_VERSION, recompute both digests and pause the study link across the re-seed.
  const FROZEN: Record<string, string> = {
    // What the backend deployed until 2026-12-16 (commit b1f00fb) sent; computed from that
    // commit's own builder. Sessions stamped 2.2 or earlier must keep getting exactly this.
    '2.2': 'ee82662738c1254fceaad1e488eed048424eed1220d6865c8f905b7a67256d40',
    // The researchers' definitions (2026-12-16).
    '2.3': 'a154de89ce60d4abd6b4a8b799792e14b20e9e76ac48d63eff0c06211b64a830',
  };

  it('the current version has a frozen digest and matches it', () => {
    expect(Object.keys(FROZEN)).toContain(PROMPT_VERSION);
    expect(digestOfAllPrompts(PROMPT_VERSION)).toBe(FROZEN[PROMPT_VERSION]);
  });

  it('sessions stamped 2.2, 2.1 or 2.0 are still sent exactly what the previous backend sent', () => {
    for (const earlier of ['2.2', '2.1', '2.0']) {
      expect(digestOfAllPrompts(earlier), earlier).toBe(FROZEN['2.2']);
    }
  });

  it('a session whose browser could not show the description gets the same agent as any other 2.3 session', () => {
    expect(digestOfAllPrompts('2.3-no-intro')).toBe(FROZEN['2.3']);
  });
});
