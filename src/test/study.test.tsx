import { StrictMode } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import Study from '@/pages/Study';
import { clearSessionId, SESSION_STORAGE_KEY } from '@/lib/api';
import type { ChatMessage, SessionState } from '@/types';
import { postChatSurveyInstruction, postChatSurveyQuestions } from '@/data/surveyQuestions';

// "Start the conversation" ignores presses for a moment after the intro screen appears (a guard
// against taps meant for "Begin"). These tests press it at once, so the guard is switched off
// here; src/test/agentIntroGuard.test.tsx tests the guard itself with the real values.
vi.mock('@/lib/agentIntro', () => ({ AGENT_INTRO_START_DELAY_MS: 0, AGENT_INTRO_BURST_GAP_MS: 0 }));

// ---------------------------------------------------------------------------
// Fake backend implementing docs/STUDY2_API.md over a mocked global fetch
// ---------------------------------------------------------------------------

interface FakeResponseInit {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

function fakeResponse({ status, body, headers = {} }: FakeResponseInit): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const headerMap = new Map(Object.entries({ 'content-type': 'application/json', ...headers }).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headerMap.get(name.toLowerCase()) ?? null },
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

const ok = (data: unknown, status = 200) => fakeResponse({ status, body: { success: true, data } });
const fail = (status: number, code: string, message: string) =>
  fakeResponse({ status, body: { success: false, error: { code, message } } });

interface RecordedCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

type Handler = (call: RecordedCall) => Response | Promise<Response>;

function installFetch(handler: Handler) {
  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const headers = Object.fromEntries(
      Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v])
    );
    const call: RecordedCall = {
      method: (init?.method ?? 'GET').toUpperCase(),
      path,
      headers,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
    };
    calls.push(call);
    if (path === '/health') return ok({ status: 'ok' });
    return handler(call);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_SESSION_ID = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const SCENARIO = 'You ordered dinner and one item is missing from the bag.';

// The researchers' four agent-type descriptions, as the backend sends them in `agent.description`
// (backend/src/config/agentProfiles.ts). The keys are only labels for the test output.
const AGENT_DESCRIPTIONS = {
  'high EI, high CI':
    'This agent is good at recognizing customers’ emotions and responding with empathy. It is good at reasoning through problems and providing detailed explanations.',
  'high EI, low CI':
    'This agent is good at recognizing customers’ emotions and responding with empathy. It is not good at reasoning through problems or providing detailed explanations.',
  'low EI, high CI':
    'This agent is not good at recognizing customers’ emotions or responding with empathy. It is good at reasoning through problems and providing detailed explanations.',
  'low EI, low CI':
    'This agent is not good at recognizing customers’ emotions or responding with empathy. It is not good at reasoning through problems or providing detailed explanations.',
} as const;
const DESCRIPTION = AGENT_DESCRIPTIONS['high EI, low CI'];
const INTRO_HEADING = 'About the AI agent you will chat with';
const START_LABEL = 'Start the conversation';

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: SESSION_ID,
    agent: { displayName: 'AI agent', description: DESCRIPTION },
    context: {
      id: 1,
      code: 'food_utilitarian',
      title: 'Missing Food Item',
      scenarioType: 'utilitarian',
      participantScenario: SCENARIO,
    },
    openingMessage: SCENARIO,
    maxInteractions: 10,
    interactionCount: 0,
    isLocked: false,
    surveyCompleted: false,
    completionCode: null,
    messages: [],
    ...overrides,
  };
}

function msg(sequence: number, role: 'user' | 'agent', content: string): ChatMessage {
  return { id: `m-${sequence}`, sequence, role, content, createdAt: new Date().toISOString() };
}

function transcript(pairs: number): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < pairs; i++) {
    out.push(msg(i * 2 + 1, 'user', `user message ${i + 1}`));
    out.push(msg(i * 2 + 2, 'agent', `agent reply ${i + 1}`));
  }
  return out;
}

const messagesCalls = (calls: RecordedCall[]) =>
  calls.filter((c) => c.method === 'POST' && c.path === '/api/sessions/me/messages');
const createCalls = (calls: RecordedCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/sessions');

const AGENT_REPLY = 'Thanks for getting in touch — I can help with that.';

/** Fake backend for a brand-new session: Begin returns `session`, every message gets a reply. */
function freshSessionBackend(session: SessionState = makeSession()) {
  let sequence = 0;
  return installFetch((call) => {
    if (call.method === 'POST' && call.path === '/api/sessions') {
      return ok(session, 201);
    }
    if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
      const userMessage = msg(++sequence, 'user', String(call.body?.content));
      const agentMessage = msg(++sequence, 'agent', AGENT_REPLY);
      return ok({ userMessage, agentMessage, interactionCount: sequence / 2, isLocked: false, shouldShowSurvey: false });
    }
    return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
  });
}

/** Lets pending promises and effects run, so "nothing was sent" is asserted after the dust settles. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const meCalls = (calls: RecordedCall[]) => calls.filter((c) => c.method === 'GET' && c.path === '/api/sessions/me');

/** What fetch rejects with when the per-attempt AbortController fires. */
function abortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearSessionId();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------

describe('Study flow', () => {
  it('renders the landing page; Begin creates a session and shows the agent description; Start sends the opening message exactly once', async () => {
    let sequence = 0;
    const { calls } = installFetch((call) => {
      if (call.method === 'POST' && call.path === '/api/sessions') {
        return ok(makeSession(), 201);
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        const userMessage = msg(++sequence, 'user', String(call.body?.content));
        const agentMessage = msg(++sequence, 'agent', 'I am sorry to hear that — let me look into it.');
        return ok({ userMessage, agentMessage, interactionCount: 1, isLocked: false, shouldShowSurvey: false });
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(
      <StrictMode>
        <Study />
      </StrictMode>
    );

    const begin = await screen.findByRole('button', { name: 'Begin' });
    expect(screen.getByText('Customer Service Conversation Study')).toBeInTheDocument();
    fireEvent.click(begin);

    // The agent intro screen comes first: the two sentences about the assigned agent, and the
    // conversation has not started (the session exists, but nothing has been sent).
    const start = await screen.findByRole('button', { name: START_LABEL });
    expect(screen.getByRole('heading', { name: INTRO_HEADING })).toBeInTheDocument();
    expect(screen.getByTestId('agent-description').textContent).toBe(DESCRIPTION);
    expect(createCalls(calls)).toHaveLength(1);
    // The create request tells the backend that this frontend shows the description
    expect(createCalls(calls)[0].body).toEqual({ showsAgentDescription: true });
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBe(SESSION_ID);
    await settle();
    expect(messagesCalls(calls)).toHaveLength(0);
    expect(screen.queryByLabelText('Your message')).not.toBeInTheDocument();
    expect(screen.queryByTestId('scenario-panel')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/hiEI|loEI|hiCI|loCI|food_utilitarian/);

    fireEvent.click(start);

    await screen.findByText('I am sorry to hear that — let me look into it.');

    // Still one session, and the description is not shown again during the chat
    expect(createCalls(calls)).toHaveLength(1);
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBe(SESSION_ID);
    expect(screen.queryByTestId('agent-description')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: INTRO_HEADING })).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(DESCRIPTION);

    // Opening auto-sent exactly once with the deterministic id and the session bearer
    const sends = messagesCalls(calls);
    expect(sends).toHaveLength(1);
    expect(sends[0].body).toEqual({ clientMessageId: 'opening', content: SCENARIO });
    expect(sends[0].headers.authorization).toBe(`Bearer ${SESSION_ID}`);

    // Counter comes from the API and the scenario card is shown
    expect(screen.getByTestId('interaction-counter')).toHaveTextContent('1 / 10');
    expect(screen.getByTestId('scenario-panel')).toHaveTextContent(SCENARIO);
    // The agent is shown exactly as the API names it (no human name; the API returns "AI agent")
    expect(screen.getAllByText('AI agent').length).toBeGreaterThan(0);

    // No condition or context code ever reaches the page
    expect(document.body.textContent).not.toMatch(/hiEI|loEI|hiCI|loCI|food_utilitarian/);
  });

  it('forwards rid and force from the URL when creating the session', async () => {
    window.history.replaceState({}, '', '/?rid=R_abc123&force=2,3#/');
    const { calls } = installFetch((call) => {
      if (call.method === 'POST' && call.path === '/api/sessions') {
        return ok(makeSession({ isLocked: true, interactionCount: 10, messages: transcript(10) }), 201);
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);
    fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));
    await screen.findByText('About your conversation');

    const create = calls.find((c) => c.method === 'POST' && c.path === '/api/sessions');
    expect(create?.body).toEqual({
      externalId: 'R_abc123',
      force: { agentConditionId: 2, contextId: 3 },
      showsAgentDescription: true,
    });
    window.history.replaceState({}, '', '/');
  });

  it('resumes a locked session straight into the survey; submit is disabled until all 16 answered; completion shows the code', async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, SESSION_ID);
    const { calls } = installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return ok(makeSession({ interactionCount: 10, isLocked: true, messages: transcript(10) }));
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/survey') {
        return ok({ completionCode: 48213, alreadyCompleted: false });
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);

    await screen.findByText('About your conversation');
    expect(screen.queryByLabelText('Your message')).not.toBeInTheDocument();
    // The agent description is not repeated next to the questionnaire (it would prime the items)
    expect(document.body.textContent).not.toMatch(/This agent is|good at/);

    // The researchers' instruction sentence sits above the items; the 16 items are rendered
    // verbatim in the mandated order, with the 1-7 anchors and no category labels.
    expect(screen.getByTestId('survey-instruction')).toHaveTextContent(postChatSurveyInstruction);
    expect(screen.getAllByTestId('survey-item-text').map((el) => el.textContent)).toEqual(
      postChatSurveyQuestions.map((q) => q.text)
    );
    expect(screen.getAllByText('Strongly disagree')).toHaveLength(16);
    expect(screen.getAllByText('Strongly agree')).toHaveLength(16);
    const categories = new Set(postChatSurveyQuestions.flatMap((q) => (q.category ? [q.category] : [])));
    expect(categories.size).toBeGreaterThan(0);
    categories.forEach((category) => expect(screen.queryByText(category)).not.toBeInTheDocument());

    const submit = screen.getByRole('button', { name: /Submit questionnaire/ });
    expect(submit).toBeDisabled();

    // Answer 15 of 16 → still disabled
    const neutralButtons = screen.getAllByRole('button', { name: 'Neutral' });
    expect(neutralButtons).toHaveLength(16);
    neutralButtons.slice(0, 15).forEach((b) => fireEvent.click(b));
    expect(screen.getByTestId('survey-progress')).toHaveTextContent('15 / 16 answered');
    expect(submit).toBeDisabled();

    // Answer the last one → enabled
    fireEvent.click(screen.getAllByRole('button', { name: 'Agree' })[15]);
    expect(submit).toBeEnabled();
    fireEvent.click(submit);

    const code = await screen.findByTestId('completion-code');
    expect(code).toHaveTextContent('48213');
    expect(screen.getByText(/Qualtrics/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/This agent is|good at/);

    const surveyCall = calls.find((c) => c.method === 'POST' && c.path === '/api/sessions/me/survey');
    const responses = surveyCall?.body?.responses as Array<{ questionId: string; value: number }>;
    expect(responses).toHaveLength(16);
    expect(responses.map((r) => r.questionId)).toEqual(Array.from({ length: 16 }, (_, i) => `post-${i + 1}`));
    expect(responses.slice(0, 15).every((r) => r.value === 4)).toBe(true);
    expect(responses[15].value).toBe(6);
    // Still the same session — a refresh would resolve to the same code via GET /me
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBe(SESSION_ID);
  });

  it('resuming a completed session goes straight to the completion code', async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, SESSION_ID);
    const { calls } = installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return ok(
          makeSession({
            interactionCount: 10,
            isLocked: true,
            surveyCompleted: true,
            completionCode: 55555,
            messages: transcript(10),
          })
        );
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);

    expect(await screen.findByTestId('completion-code')).toHaveTextContent('55555');
    expect(document.body.textContent).not.toMatch(/This agent is|good at/);
    expect(screen.queryByText('About your conversation')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Begin' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Your message')).not.toBeInTheDocument();
    expect(messagesCalls(calls)).toHaveLength(0);
  });

  it('AGENT_UNAVAILABLE keeps the draft, shows "Try again" and the retry reuses the same clientMessageId', async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, SESSION_ID);
    let attempt = 0;
    const { calls } = installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return ok(makeSession({ interactionCount: 1, messages: transcript(1) }));
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        attempt += 1;
        if (attempt === 1) {
          return fail(502, 'AGENT_UNAVAILABLE', 'The agent is temporarily unavailable. Please try sending your message again.');
        }
        return ok({
          userMessage: msg(3, 'user', String(call.body?.content)),
          agentMessage: msg(4, 'agent', 'Thanks for your patience — here is what I can do.'),
          interactionCount: 2,
          isLocked: false,
          shouldShowSurvey: false,
        });
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);

    const input = (await screen.findByLabelText('Your message')) as HTMLTextAreaElement;
    expect(input).toBeEnabled();
    fireEvent.change(input, { target: { value: 'Where is my order?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    // Error surfaced inline, draft preserved, no automatic retry of the 502 envelope
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The agent is temporarily unavailable');
    expect(messagesCalls(calls)).toHaveLength(1);
    expect((screen.getByLabelText('Your message') as HTMLTextAreaElement).value).toBe('Where is my order?');

    fireEvent.click(within(alert).getByRole('button', { name: /Try again/ }));

    await screen.findByText('Thanks for your patience — here is what I can do.');
    const sends = messagesCalls(calls);
    expect(sends).toHaveLength(2);
    expect(sends[0].body?.clientMessageId).toBe(sends[1].body?.clientMessageId);
    expect(sends[0].body?.clientMessageId).not.toBe('opening');
    expect(sends[1].body?.content).toBe('Where is my order?');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect((screen.getByLabelText('Your message') as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByTestId('interaction-counter')).toHaveTextContent('2 / 10');
  });

  it('a stale stored session (401 SESSION_INVALID) is cleared and the landing page is shown', async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, 'stale-session');
    installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return fail(401, 'SESSION_INVALID', 'Unknown session');
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);

    await screen.findByRole('button', { name: 'Begin' });
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
  });

  it('after the final interaction the chat locks and leads to the survey', async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, SESSION_ID);
    installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return ok(makeSession({ interactionCount: 9, messages: transcript(9) }));
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        return ok({
          userMessage: msg(19, 'user', String(call.body?.content)),
          agentMessage: msg(20, 'agent', 'Final reply.'),
          interactionCount: 10,
          isLocked: true,
          shouldShowSurvey: true,
        });
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);

    const input = await screen.findByLabelText('Your message');
    fireEvent.change(input, { target: { value: 'Thanks, bye.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    await screen.findByText('Final reply.');
    expect(screen.getByTestId('interaction-counter')).toHaveTextContent('10 / 10');
    expect(screen.queryByLabelText('Your message')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Continue to the questionnaire/ }));
    await screen.findByText('About your conversation');
    await waitFor(() => expect(screen.getByRole('button', { name: /Submit questionnaire/ })).toBeDisabled());
  });

  it('a 409 SESSION_LOCKED on send re-syncs from GET /me and shows the survey', async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, SESSION_ID);
    let meRequests = 0;
    const { calls } = installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        meRequests += 1;
        // Local state (9 interactions) is stale: another tab already sent the 10th.
        return meRequests === 1
          ? ok(makeSession({ interactionCount: 9, messages: transcript(9) }))
          : ok(makeSession({ interactionCount: 10, isLocked: true, messages: transcript(10) }));
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        return fail(409, 'SESSION_LOCKED', 'This session has reached the maximum number of interactions.');
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);

    const input = await screen.findByLabelText('Your message');
    expect(screen.getByTestId('interaction-counter')).toHaveTextContent('9 / 10');
    fireEvent.change(input, { target: { value: 'One more thing…' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    await screen.findByText('About your conversation');
    expect(messagesCalls(calls)).toHaveLength(1);
    expect(meCalls(calls)).toHaveLength(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Your message')).not.toBeInTheDocument();
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBe(SESSION_ID);
  });

  it('a 409 SESSION_COMPLETED on send re-syncs from GET /me and shows the completion code', async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, SESSION_ID);
    let meRequests = 0;
    const { calls } = installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        meRequests += 1;
        return meRequests === 1
          ? ok(makeSession({ interactionCount: 4, messages: transcript(4) }))
          : ok(
              makeSession({
                interactionCount: 10,
                isLocked: true,
                surveyCompleted: true,
                completionCode: 73105,
                messages: transcript(10),
              })
            );
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        return fail(409, 'SESSION_COMPLETED', 'This session has already been completed.');
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);

    fireEvent.change(await screen.findByLabelText('Your message'), { target: { value: 'Hello?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    expect(await screen.findByTestId('completion-code')).toHaveTextContent('73105');
    expect(messagesCalls(calls)).toHaveLength(1);
    expect(meCalls(calls)).toHaveLength(2);
  });

  it('a send that times out is not retried automatically; "Try again" reuses the same clientMessageId', async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, SESSION_ID);
    let attempt = 0;
    const { calls } = installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return ok(makeSession({ interactionCount: 1, messages: transcript(1) }));
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        attempt += 1;
        if (attempt === 1) throw abortError(); // the transport hung until the client-side timeout
        return ok({
          userMessage: msg(3, 'user', String(call.body?.content)),
          agentMessage: msg(4, 'agent', 'Sorry for the wait — I can help with that.'),
          interactionCount: 2,
          isLocked: false,
          shouldShowSurvey: false,
        });
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);

    const input = (await screen.findByLabelText('Your message')) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'Is anyone there?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/timed out/i);
    expect(messagesCalls(calls)).toHaveLength(1); // one attempt, no automatic retry
    expect((screen.getByLabelText('Your message') as HTMLTextAreaElement).value).toBe('Is anyone there?');
    expect(screen.getByTestId('interaction-counter')).toHaveTextContent('1 / 10');

    fireEvent.click(within(alert).getByRole('button', { name: /Try again/ }));

    await screen.findByText('Sorry for the wait — I can help with that.');
    const sends = messagesCalls(calls);
    expect(sends).toHaveLength(2);
    expect(sends[1].body?.clientMessageId).toBe(sends[0].body?.clientMessageId);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('interaction-counter')).toHaveTextContent('2 / 10');
  });
});

describe('Agent intro screen', () => {
  it.each(Object.entries(AGENT_DESCRIPTIONS))(
    'after Begin, a participant assigned the %s agent reads exactly that description, and nothing is sent yet',
    async (_label, description) => {
      const { calls } = freshSessionBackend(makeSession({ agent: { displayName: 'AI agent', description } }));

      render(<Study />);
      fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));

      expect(await screen.findByRole('heading', { name: INTRO_HEADING })).toBeInTheDocument();
      expect(screen.getByTestId('agent-description').textContent).toBe(description);
      expect(screen.getByRole('button', { name: START_LABEL })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Begin' })).not.toBeInTheDocument();
      // The screen is the heading, the two sentences and the button: no other word is added
      expect(document.body.textContent).toBe(`${INTRO_HEADING}${description}${START_LABEL}`);
      // Keyboard and screen-reader users land on the heading, not past the description
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: INTRO_HEADING }));

      // The conversation has not started: no chat, no scenario, no message request
      await settle();
      expect(messagesCalls(calls)).toHaveLength(0);
      expect(screen.queryByLabelText('Your message')).not.toBeInTheDocument();
      expect(screen.queryByTestId('scenario-panel')).not.toBeInTheDocument();
      expect(screen.queryByTestId('interaction-counter')).not.toBeInTheDocument();
      // None of the other three descriptions, and no condition code
      for (const other of Object.values(AGENT_DESCRIPTIONS)) {
        if (other !== description) expect(document.body.textContent).not.toContain(other);
      }
      expect(document.body.textContent).not.toMatch(/hiEI|loEI|hiCI|loCI|food_utilitarian/);
    }
  );

  it('a reload before the conversation has started shows the description again; Start then sends the opening message', async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, SESSION_ID);
    const { calls } = installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return ok(makeSession());
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        return ok({
          userMessage: msg(1, 'user', String(call.body?.content)),
          agentMessage: msg(2, 'agent', AGENT_REPLY),
          interactionCount: 1,
          isLocked: false,
          shouldShowSurvey: false,
        });
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(
      <StrictMode>
        <Study />
      </StrictMode>
    );

    const start = await screen.findByRole('button', { name: START_LABEL });
    expect(screen.getByTestId('agent-description').textContent).toBe(DESCRIPTION);
    await settle();
    expect(messagesCalls(calls)).toHaveLength(0);
    expect(createCalls(calls)).toHaveLength(0);

    fireEvent.click(start);

    await screen.findByText(AGENT_REPLY);
    const sends = messagesCalls(calls);
    expect(sends).toHaveLength(1);
    expect(sends[0].body).toEqual({ clientMessageId: 'opening', content: SCENARIO });
    expect(sends[0].headers.authorization).toBe(`Bearer ${SESSION_ID}`);
    expect(screen.queryByTestId('agent-description')).not.toBeInTheDocument();
  });

  it('a resumed conversation that already has messages goes straight to the chat, without the description', async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, SESSION_ID);
    const { calls } = installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return ok(makeSession({ interactionCount: 1, messages: transcript(1) }));
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);

    expect(await screen.findByLabelText('Your message')).toBeEnabled();
    expect(screen.getByText('agent reply 1')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: INTRO_HEADING })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: START_LABEL })).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-description')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(DESCRIPTION);
    await settle();
    expect(messagesCalls(calls)).toHaveLength(0);
  });

  it.each([
    ['no description field (a backend that predates it)', { displayName: 'AI agent' }],
    ['an empty description', { displayName: 'AI agent', description: '' }],
    ['a blank description', { displayName: 'AI agent', description: '   ' }],
    ['a null description', { displayName: 'AI agent', description: null }],
    ['a description that is not text', { displayName: 'AI agent', description: 42 }],
  ])('with %s, Begin skips the intro screen and the opening message is sent as before', async (_label, agent) => {
    const { calls } = freshSessionBackend(makeSession({ agent: agent as SessionState['agent'] }));

    render(<Study />);
    fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));

    await screen.findByText(AGENT_REPLY);
    expect(screen.queryByRole('heading', { name: INTRO_HEADING })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: START_LABEL })).not.toBeInTheDocument();
    const sends = messagesCalls(calls);
    expect(sends).toHaveLength(1);
    expect(sends[0].body).toEqual({ clientMessageId: 'opening', content: SCENARIO });
    expect(screen.getByTestId('interaction-counter')).toHaveTextContent('1 / 10');
  });

  it('when the opening message fails after Start, the chat offers "Try again" (the intro does not come back) and the retry reuses the "opening" id', async () => {
    let attempt = 0;
    const { calls } = installFetch((call) => {
      if (call.method === 'POST' && call.path === '/api/sessions') {
        return ok(makeSession(), 201);
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        attempt += 1;
        if (attempt === 1) {
          return fail(502, 'AGENT_UNAVAILABLE', 'The agent is temporarily unavailable. Please try sending your message again.');
        }
        return ok({
          userMessage: msg(1, 'user', String(call.body?.content)),
          agentMessage: msg(2, 'agent', AGENT_REPLY),
          interactionCount: 1,
          isLocked: false,
          shouldShowSurvey: false,
        });
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);
    fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));
    fireEvent.click(await screen.findByRole('button', { name: START_LABEL }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The agent is temporarily unavailable');
    expect(screen.queryByRole('heading', { name: INTRO_HEADING })).not.toBeInTheDocument();
    expect(screen.getByTestId('scenario-panel')).toHaveTextContent(SCENARIO);
    expect(messagesCalls(calls)).toHaveLength(1);

    fireEvent.click(within(alert).getByRole('button', { name: /Try again/ }));

    await screen.findByText(AGENT_REPLY);
    const sends = messagesCalls(calls);
    expect(sends).toHaveLength(2);
    expect(sends.map((c) => c.body)).toEqual([
      { clientMessageId: 'opening', content: SCENARIO },
      { clientMessageId: 'opening', content: SCENARIO },
    ]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-description')).not.toBeInTheDocument();
  });

  it('after a session is lost and the participant begins again, the new session gets its own intro screen', async () => {
    let created = 0;
    const { calls } = installFetch((call) => {
      if (call.method === 'POST' && call.path === '/api/sessions') {
        created += 1;
        return ok(
          created === 1
            ? makeSession({ agent: { displayName: 'AI agent', description: AGENT_DESCRIPTIONS['high EI, high CI'] } })
            : makeSession({
                sessionId: OTHER_SESSION_ID,
                agent: { displayName: 'AI agent', description: AGENT_DESCRIPTIONS['low EI, low CI'] },
              }),
          201
        );
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        if (call.headers.authorization !== `Bearer ${OTHER_SESSION_ID}`) {
          return fail(401, 'SESSION_INVALID', 'Unknown session');
        }
        return ok({
          userMessage: msg(1, 'user', String(call.body?.content)),
          agentMessage: msg(2, 'agent', AGENT_REPLY),
          interactionCount: 1,
          isLocked: false,
          shouldShowSurvey: false,
        });
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);

    // First session: intro, Start, and the server no longer knows the session
    fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));
    fireEvent.click(await screen.findByRole('button', { name: START_LABEL }));

    // Back on the landing page with the stored id cleared
    const beginAgain = await screen.findByRole('button', { name: 'Begin' });
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    fireEvent.click(beginAgain);

    // Second session: its own description first, then the conversation
    const start = await screen.findByRole('button', { name: START_LABEL });
    expect(screen.getByTestId('agent-description').textContent).toBe(AGENT_DESCRIPTIONS['low EI, low CI']);
    await settle();
    expect(messagesCalls(calls)).toHaveLength(1);
    fireEvent.click(start);

    await screen.findByText(AGENT_REPLY);
    expect(createCalls(calls)).toHaveLength(2);
    const sends = messagesCalls(calls);
    expect(sends).toHaveLength(2);
    expect(sends[1].headers.authorization).toBe(`Bearer ${OTHER_SESSION_ID}`);
    expect(sends[1].body).toEqual({ clientMessageId: 'opening', content: SCENARIO });
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBe(OTHER_SESSION_ID);
  });
});

describe('Agent intro screen: reloads, other tabs and blocked storage', () => {
  it('a reload after Start, while the first reply is still on its way, returns to the chat: the description is not shown a second time', async () => {
    let firstSend: ((response: Response) => void) | null = null;
    const backend = installFetch((call) => {
      if (call.method === 'POST' && call.path === '/api/sessions') {
        return ok(makeSession(), 201);
      }
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return ok(makeSession()); // nothing stored yet: the first exchange is still in flight
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        if (!firstSend) {
          return new Promise<Response>((resolve) => {
            firstSend = resolve; // the request of the first page load never comes back
          });
        }
        return ok({
          userMessage: msg(1, 'user', String(call.body?.content)),
          agentMessage: msg(2, 'agent', AGENT_REPLY),
          interactionCount: 1,
          isLocked: false,
          shouldShowSurvey: false,
        });
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    const firstLoad = render(<Study />);
    fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));
    fireEvent.click(await screen.findByRole('button', { name: START_LABEL }));
    await waitFor(() => expect(messagesCalls(backend.calls)).toHaveLength(1));
    expect(screen.getByTestId('scenario-panel')).toBeInTheDocument();

    // The participant reloads the tab: same localStorage and sessionStorage, a fresh page.
    firstLoad.unmount();
    render(<Study />);

    await screen.findByText(AGENT_REPLY);
    expect(screen.queryByRole('heading', { name: INTRO_HEADING })).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-description')).not.toBeInTheDocument();
    expect(createCalls(backend.calls)).toHaveLength(1);
    // The opening is sent again with the same idempotency key; the server stores it once.
    expect(messagesCalls(backend.calls).map((c) => c.body)).toEqual([
      { clientMessageId: 'opening', content: SCENARIO },
      { clientMessageId: 'opening', content: SCENARIO },
    ]);
  });

  it('a reload before Start was pressed still shows the description (the acknowledgement belongs to one session)', async () => {
    // This tab acknowledged the intro of an earlier, different session.
    sessionStorage.setItem('study_intro_acknowledged', OTHER_SESSION_ID);
    localStorage.setItem(SESSION_STORAGE_KEY, SESSION_ID);
    const { calls } = installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') return ok(makeSession());
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);

    expect(await screen.findByRole('heading', { name: INTRO_HEADING })).toBeInTheDocument();
    expect(screen.getByTestId('agent-description').textContent).toBe(DESCRIPTION);
    await settle();
    expect(messagesCalls(calls)).toHaveLength(0);
  });

  it('when another tab of the browser has started a different session, Start shows that session instead of sending this tab\'s scenario into it', async () => {
    const other = makeSession({
      sessionId: OTHER_SESSION_ID,
      agent: { displayName: 'AI agent', description: AGENT_DESCRIPTIONS['low EI, low CI'] },
      context: {
        id: 3,
        code: 'food_informational',
        title: 'Delivery Order Inquiry',
        scenarioType: 'informational',
        participantScenario: 'You have just placed an order and are curious about it.',
      },
      openingMessage: 'You have just placed an order and are curious about it.',
    });
    const { calls } = installFetch((call) => {
      if (call.method === 'POST' && call.path === '/api/sessions') {
        return ok(makeSession({ agent: { displayName: 'AI agent', description: AGENT_DESCRIPTIONS['high EI, high CI'] } }), 201);
      }
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return call.headers.authorization === `Bearer ${OTHER_SESSION_ID}`
          ? ok(other)
          : fail(401, 'SESSION_INVALID', 'Unknown session');
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        return ok({
          userMessage: msg(1, 'user', String(call.body?.content)),
          agentMessage: msg(2, 'agent', AGENT_REPLY),
          interactionCount: 1,
          isLocked: false,
          shouldShowSurvey: false,
        });
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);
    fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));
    const start = await screen.findByRole('button', { name: START_LABEL });
    expect(screen.getByTestId('agent-description').textContent).toBe(AGENT_DESCRIPTIONS['high EI, high CI']);

    // A second tab presses Begin: the id stored for the whole browser is now the other session's.
    localStorage.setItem(SESSION_STORAGE_KEY, OTHER_SESSION_ID);
    fireEvent.click(start);

    // Nothing is sent. This tab now shows the session the browser holds: its own description first.
    await waitFor(() =>
      expect(screen.getByTestId('agent-description').textContent).toBe(AGENT_DESCRIPTIONS['low EI, low CI'])
    );
    expect(messagesCalls(calls)).toHaveLength(0);
    expect(document.body.textContent).not.toContain(AGENT_DESCRIPTIONS['high EI, high CI']);

    fireEvent.click(screen.getByRole('button', { name: START_LABEL }));
    await screen.findByText(AGENT_REPLY);
    const sends = messagesCalls(calls);
    expect(sends).toHaveLength(1);
    expect(sends[0].headers.authorization).toBe(`Bearer ${OTHER_SESSION_ID}`);
    expect(sends[0].body).toEqual({
      clientMessageId: 'opening',
      content: 'You have just placed an order and are curious about it.',
    });
    expect(screen.getByTestId('scenario-panel')).toHaveTextContent('You have just placed an order');
  });

  describe.each(['reading localStorage throws', 'writing to localStorage throws'] as const)(
    'in a browser that refuses localStorage (%s)',
    (mode) => {
      let saved: Array<[object, PropertyDescriptor | undefined]> = [];
      const holders = (): object[] => ((window as unknown) !== globalThis ? [globalThis, window] : [globalThis]);

      beforeEach(() => {
        saved = holders().map((holder) => [holder, Object.getOwnPropertyDescriptor(holder, 'localStorage')]);
        for (const holder of holders()) {
          if (mode === 'reading localStorage throws') {
            Object.defineProperty(holder, 'localStorage', {
              configurable: true,
              get() {
                throw new DOMException('The operation is insecure.', 'SecurityError');
              },
            });
          } else {
            const blocked = {
              getItem: () => null,
              setItem: () => {
                throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
              },
              removeItem: () => undefined,
              clear: () => undefined,
              key: () => null,
              length: 0,
            };
            Object.defineProperty(holder, 'localStorage', { configurable: true, writable: true, value: blocked });
          }
        }
      });

      afterEach(() => {
        for (const [holder, descriptor] of saved) {
          if (descriptor) Object.defineProperty(holder, 'localStorage', descriptor);
        }
        saved = [];
      });

      it('the conversation still starts in the session whose description was shown (no second Begin, no second description)', async () => {
        const { calls } = freshSessionBackend(makeSession());

        render(<Study />);
        fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));
        fireEvent.click(await screen.findByRole('button', { name: START_LABEL }));

        await screen.findByText(AGENT_REPLY);
        expect(createCalls(calls)).toHaveLength(1);
        const sends = messagesCalls(calls);
        expect(sends).toHaveLength(1);
        expect(sends[0].headers.authorization).toBe(`Bearer ${SESSION_ID}`);
        expect(screen.queryByRole('button', { name: 'Begin' })).not.toBeInTheDocument();

        // A further message goes to the same session
        fireEvent.change(screen.getByLabelText('Your message'), { target: { value: 'And then?' } });
        fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
        await waitFor(() => expect(messagesCalls(calls)).toHaveLength(2));
        expect(messagesCalls(calls)[1].headers.authorization).toBe(`Bearer ${SESSION_ID}`);
      });

      it('the completion screen does not promise that the code will be shown again', async () => {
        installFetch((call) => {
          if (call.method === 'POST' && call.path === '/api/sessions') {
            return ok(
              makeSession({ interactionCount: 10, isLocked: true, surveyCompleted: true, completionCode: 31415, messages: transcript(10) }),
              201
            );
          }
          return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
        });

        render(<Study />);
        fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));

        expect(await screen.findByTestId('completion-code')).toHaveTextContent('31415');
        expect(screen.getByText(/enter the code before you close or reload this window/)).toBeInTheDocument();
        expect(screen.queryByText(/the same code will be shown again/)).not.toBeInTheDocument();
      });
    }
  );
});

describe('Completion screen', () => {
  it('the copy button puts the code on the clipboard and confirms', async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, SESSION_ID);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return ok(
          makeSession({
            interactionCount: 10,
            isLocked: true,
            surveyCompleted: true,
            completionCode: 55555,
            messages: transcript(10),
          })
        );
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    try {
      render(<Study />);

      expect(await screen.findByTestId('completion-code')).toHaveTextContent('55555');
      fireEvent.click(screen.getByRole('button', { name: /Copy code/ }));

      await screen.findByRole('button', { name: /Copied/ });
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith('55555');
      expect(screen.getByText(/enter this code/)).toBeInTheDocument();
      expect(screen.getByText(/close this window/)).toBeInTheDocument();
    } finally {
      delete (navigator as unknown as Record<string, unknown>).clipboard;
    }
  });

  it('when the code is missing, "Reload code" fetches GET /me again and shows it', async () => {
    localStorage.setItem(SESSION_STORAGE_KEY, SESSION_ID);
    let meRequests = 0;
    const { calls } = installFetch((call) => {
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        meRequests += 1;
        return ok(
          makeSession({
            interactionCount: 10,
            isLocked: true,
            surveyCompleted: true,
            completionCode: meRequests === 1 ? null : 61234,
            messages: transcript(10),
          })
        );
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);

    const reload = await screen.findByRole('button', { name: 'Reload code' });
    expect(screen.queryByTestId('completion-code')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Copy code/ })).not.toBeInTheDocument();

    fireEvent.click(reload);

    expect(await screen.findByTestId('completion-code')).toHaveTextContent('61234');
    expect(meCalls(calls)).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Reload code' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Copy code/ })).toBeInTheDocument();
  });
});
