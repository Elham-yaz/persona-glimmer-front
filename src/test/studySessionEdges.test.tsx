import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import Study from '@/pages/Study';
import { Toaster } from '@/components/ui/toaster';
import {
  clearSessionId,
  getSessionId,
  isSessionIdKeptInMemoryOnly,
  sessionApi,
  SESSION_STORAGE_KEY,
  setSessionId,
} from '@/lib/api';
import type { ChatMessage, SessionState } from '@/types';

// What happens around "Start the conversation" when the browser's stored session is not this
// tab's any more, when storage misbehaves, and after a re-sync has moved the tab to another
// session. The guard on the button is switched off here, as in study.test.tsx.
vi.mock('@/lib/agentIntro', () => ({ AGENT_INTRO_START_DELAY_MS: 0, AGENT_INTRO_BURST_GAP_MS: 0 }));

function fakeResponse(status: number, body: unknown): Response {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}
const ok = (data: unknown, status = 200) => fakeResponse(status, { success: true, data });
const fail = (status: number, code: string, message: string) =>
  fakeResponse(status, { success: false, error: { code, message } });

interface RecordedCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}
type Handler = (call: RecordedCall) => Response | Promise<Response>;

function installFetch(handler: Handler) {
  const calls: RecordedCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const call: RecordedCall = {
        method: (init?.method ?? 'GET').toUpperCase(),
        path: url.replace(/^https?:\/\/[^/]+/, ''),
        headers: Object.fromEntries(
          Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v])
        ),
        body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null,
      };
      calls.push(call);
      if (call.path === '/health') return ok({ status: 'ok' });
      return handler(call);
    })
  );
  return { calls };
}

const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_SESSION_ID = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const SCENARIO = 'You ordered dinner and one item is missing from the bag.';
const OTHER_SCENARIO = 'You have just placed an order and are curious about it.';
const DESCRIPTION_A =
  'This agent is good at recognizing customers’ emotions and responding with empathy. It is good at reasoning through problems and providing detailed explanations.';
const DESCRIPTION_B =
  'This agent is not good at recognizing customers’ emotions or responding with empathy. It is not good at reasoning through problems or providing detailed explanations.';
const INTRO_HEADING = 'About the AI agent you will chat with';
const START_LABEL = 'Start the conversation';
const AGENT_REPLY = 'Thanks for getting in touch.';

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: SESSION_ID,
    agent: { displayName: 'AI agent', description: DESCRIPTION_A },
    context: { id: 1, code: 'food_utilitarian', title: 'Missing Food Item', scenarioType: 'utilitarian', participantScenario: SCENARIO },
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
function otherSession(overrides: Partial<SessionState> = {}): SessionState {
  return makeSession({
    sessionId: OTHER_SESSION_ID,
    agent: { displayName: 'AI agent', description: DESCRIPTION_B },
    context: { id: 3, code: 'food_informational', title: 'Delivery Order Inquiry', scenarioType: 'informational', participantScenario: OTHER_SCENARIO },
    openingMessage: OTHER_SCENARIO,
    ...overrides,
  });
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
const messagesCalls = (calls: RecordedCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/sessions/me/messages');
const createCalls = (calls: RecordedCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/sessions');
const meCalls = (calls: RecordedCall[]) => calls.filter((c) => c.method === 'GET' && c.path === '/api/sessions/me');
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearSessionId();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Begin in this tab (session A, description A), then "another tab" changes what the browser stores. */
async function introThenOtherTab(handler: Handler, change: () => void) {
  const backend = installFetch((call) => {
    if (call.method === 'POST' && call.path === '/api/sessions') return ok(makeSession(), 201);
    return handler(call);
  });
  render(
    <>
      <Toaster />
      <Study />
    </>
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));
  const start = await screen.findByRole('button', { name: START_LABEL });
  expect(screen.getByTestId('agent-description').textContent).toBe(DESCRIPTION_A);
  change();
  fireEvent.click(start);
  return backend;
}

describe('Start the conversation when the browser no longer holds this tab\'s session', () => {
  it('stored id gone (site data cleared, or another tab got a 401): back to the landing page with an explanation, nothing sent', async () => {
    const { calls } = await introThenOtherTab(
      (call) => fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`),
      () => localStorage.removeItem(SESSION_STORAGE_KEY)
    );

    expect(await screen.findByRole('button', { name: 'Begin' })).toBeInTheDocument();
    await settle();
    expect(screen.queryByTestId('agent-description')).not.toBeInTheDocument();
    expect(messagesCalls(calls)).toHaveLength(0);
    expect(meCalls(calls)).toHaveLength(0);
    expect(await screen.findByText('Session not found')).toBeInTheDocument();
  });

  it('the other session is locked: this tab shows its questionnaire and sends nothing', async () => {
    const { calls } = await introThenOtherTab(
      (call) => {
        if (call.method === 'GET' && call.path === '/api/sessions/me' && call.headers.authorization === `Bearer ${OTHER_SESSION_ID}`) {
          return ok(otherSession({ interactionCount: 10, isLocked: true, messages: transcript(10) }));
        }
        return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
      },
      () => localStorage.setItem(SESSION_STORAGE_KEY, OTHER_SESSION_ID)
    );

    await screen.findByText('About your conversation');
    expect(messagesCalls(calls)).toHaveLength(0);
    expect(document.body.textContent).not.toContain(DESCRIPTION_A);
    expect(document.body.textContent).not.toContain(DESCRIPTION_B);
    // The participant is told why the screen changed.
    expect(await screen.findByText('This study is open in another tab')).toBeInTheDocument();
  });

  it('the other session is completed: this tab shows its completion code and sends nothing', async () => {
    const { calls } = await introThenOtherTab(
      (call) => {
        if (call.method === 'GET' && call.path === '/api/sessions/me' && call.headers.authorization === `Bearer ${OTHER_SESSION_ID}`) {
          return ok(otherSession({ interactionCount: 10, isLocked: true, surveyCompleted: true, completionCode: 24680, messages: transcript(10) }));
        }
        return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
      },
      () => localStorage.setItem(SESSION_STORAGE_KEY, OTHER_SESSION_ID)
    );

    expect(await screen.findByTestId('completion-code')).toHaveTextContent('24680');
    expect(messagesCalls(calls)).toHaveLength(0);
  });

  it('the other session already has messages: this tab joins that chat; no opening is sent; the next message goes to it', async () => {
    const { calls } = await introThenOtherTab(
      (call) => {
        if (call.method === 'GET' && call.path === '/api/sessions/me' && call.headers.authorization === `Bearer ${OTHER_SESSION_ID}`) {
          return ok(otherSession({ interactionCount: 2, messages: transcript(2) }));
        }
        if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
          return ok({ userMessage: msg(5, 'user', String(call.body?.content)), agentMessage: msg(6, 'agent', AGENT_REPLY), interactionCount: 3, isLocked: false, shouldShowSurvey: false });
        }
        return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
      },
      () => localStorage.setItem(SESSION_STORAGE_KEY, OTHER_SESSION_ID)
    );

    const input = await screen.findByLabelText('Your message');
    expect(screen.getByText('agent reply 2')).toBeInTheDocument();
    expect(screen.getByTestId('scenario-panel')).toHaveTextContent(OTHER_SCENARIO);
    await settle();
    expect(messagesCalls(calls)).toHaveLength(0);
    fireEvent.change(input, { target: { value: 'And now?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await screen.findByText(AGENT_REPLY);
    expect(messagesCalls(calls)).toHaveLength(1);
    expect(messagesCalls(calls)[0].headers.authorization).toBe(`Bearer ${OTHER_SESSION_ID}`);
    expect(messagesCalls(calls)[0].body?.clientMessageId).not.toBe('opening');
  });

  it('the other session is unknown to the server: landing page with the explanation, stored id cleared', async () => {
    const { calls } = await introThenOtherTab(
      (call) => {
        if (call.method === 'GET' && call.path === '/api/sessions/me') return fail(401, 'SESSION_INVALID', 'Unknown session');
        return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
      },
      () => localStorage.setItem(SESSION_STORAGE_KEY, OTHER_SESSION_ID)
    );

    expect(await screen.findByRole('button', { name: 'Begin' })).toBeInTheDocument();
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(await screen.findByText('Session not found')).toBeInTheDocument();
    expect(messagesCalls(calls)).toHaveLength(0);
  });

  it('the other session has no description and no messages yet (begun by a tab on the previous frontend): its own scenario is sent once, to it', async () => {
    const { calls } = await introThenOtherTab(
      (call) => {
        if (call.method === 'GET' && call.path === '/api/sessions/me' && call.headers.authorization === `Bearer ${OTHER_SESSION_ID}`) {
          return ok(otherSession({ agent: { displayName: 'AI agent' } }));
        }
        if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
          return ok({ userMessage: msg(1, 'user', String(call.body?.content)), agentMessage: msg(2, 'agent', AGENT_REPLY), interactionCount: 1, isLocked: false, shouldShowSurvey: false });
        }
        return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
      },
      () => localStorage.setItem(SESSION_STORAGE_KEY, OTHER_SESSION_ID)
    );

    await screen.findByText(AGENT_REPLY);
    const sends = messagesCalls(calls);
    expect(sends).toHaveLength(1);
    expect(sends[0].headers.authorization).toBe(`Bearer ${OTHER_SESSION_ID}`);
    expect(sends[0].body).toEqual({ clientMessageId: 'opening', content: OTHER_SCENARIO });
  });
});

describe('The opening message after this tab has been moved to another session by a re-sync', () => {
  // A tab that has already sent an opening in this page load is moved to a different, not yet
  // started session by refreshSession (here: the questionnaire of its
  // own session is submitted after another tab has begun a new session). The intro of that
  // session is shown; pressing Start must start ITS conversation.
  it('Start on the intro reached through a re-sync sends that session\'s opening message', async () => {
    const { calls } = installFetch((call) => {
      const bearer = call.headers.authorization;
      if (call.method === 'POST' && call.path === '/api/sessions') return ok(makeSession({ maxInteractions: 1 }), 201);
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        if (bearer === `Bearer ${SESSION_ID}`) {
          return ok({ userMessage: msg(1, 'user', String(call.body?.content)), agentMessage: msg(2, 'agent', 'Only reply of the first session.'), interactionCount: 1, isLocked: true, shouldShowSurvey: true });
        }
        return ok({ userMessage: msg(1, 'user', String(call.body?.content)), agentMessage: msg(2, 'agent', AGENT_REPLY), interactionCount: 1, isLocked: false, shouldShowSurvey: false });
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/survey') {
        return bearer === `Bearer ${OTHER_SESSION_ID}`
          ? fail(409, 'SESSION_NOT_LOCKED', 'Complete all 10 interactions before submitting the survey')
          : ok({ completionCode: 11111, alreadyCompleted: false });
      }
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return bearer === `Bearer ${OTHER_SESSION_ID}` ? ok(otherSession()) : ok(makeSession());
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });

    render(<Study />);
    fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));
    fireEvent.click(await screen.findByRole('button', { name: START_LABEL }));
    await screen.findByText('Only reply of the first session.');
    expect(messagesCalls(calls)).toHaveLength(1);

    fireEvent.click(await screen.findByRole('button', { name: /Continue to the questionnaire/ }));
    await screen.findByText('About your conversation');
    screen.getAllByRole('button', { name: 'Neutral' }).forEach((b) => fireEvent.click(b));

    // Another tab of the browser begins a new session before the questionnaire is submitted.
    localStorage.setItem(SESSION_STORAGE_KEY, OTHER_SESSION_ID);
    fireEvent.click(screen.getByRole('button', { name: /Submit questionnaire/ }));

    // The re-sync shows the session the browser now holds: its description first.
    await waitFor(() => expect(screen.getByTestId('agent-description').textContent).toBe(DESCRIPTION_B));
    fireEvent.click(screen.getByRole('button', { name: START_LABEL }));

    // Its conversation must start: the scenario of THAT session, sent once, to it.
    await waitFor(() => expect(messagesCalls(calls)).toHaveLength(2), { timeout: 1500 });
    expect(messagesCalls(calls)[1].headers.authorization).toBe(`Bearer ${OTHER_SESSION_ID}`);
    expect(messagesCalls(calls)[1].body).toEqual({ clientMessageId: 'opening', content: OTHER_SCENARIO });
    await screen.findByText(AGENT_REPLY);
  });
});

describe('Session id storage', () => {
  it('sessionApi.create sends showsAgentDescription only when the caller asks for it', async () => {
    const { calls } = installFetch((call) => {
      if (call.method === 'POST' && call.path === '/api/sessions') return ok(makeSession(), 201);
      return fail(404, 'NOT_FOUND', call.path);
    });
    await sessionApi.create();
    await sessionApi.create({ externalId: 'R_1' });
    await sessionApi.create({ showsAgentDescription: true });
    expect(createCalls(calls).map((c) => c.body)).toEqual([{}, { externalId: 'R_1' }, { showsAgentDescription: true }]);
  });

  it('with working storage nothing is kept in memory: once the stored id is removed (another tab, cleared site data) the tab has no session, as before', async () => {
    const { calls } = installFetch((call) => {
      if (call.method === 'POST' && call.path === '/api/sessions') return ok(makeSession(), 201);
      return fail(404, 'NOT_FOUND', call.path);
    });
    await sessionApi.create();
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBe(SESSION_ID);
    expect(getSessionId()).toBe(SESSION_ID);

    localStorage.removeItem(SESSION_STORAGE_KEY);
    expect(getSessionId()).toBeNull();
    const error = await sessionApi.sendMessage({ clientMessageId: 'x', content: 'hello' }).catch((e: unknown) => e);
    expect((error as { code?: string }).code).toBe('SESSION_INVALID');
    expect(messagesCalls(calls)).toHaveLength(0);
  });

  describe('when storage misbehaves', () => {
    let saved: Array<[object, PropertyDescriptor | undefined]> = [];
    const holders = (): object[] => ((window as unknown) !== globalThis ? [globalThis, window] : [globalThis]);
    const install = (fake: Partial<Storage>) => {
      saved = holders().map((holder) => [holder, Object.getOwnPropertyDescriptor(holder, 'localStorage')]);
      for (const holder of holders()) {
        Object.defineProperty(holder, 'localStorage', { configurable: true, writable: true, value: fake });
      }
    };
    afterEach(() => {
      for (const [holder, descriptor] of saved) {
        if (descriptor) Object.defineProperty(holder, 'localStorage', descriptor);
      }
      saved = [];
    });

    it('a browser whose localStorage silently drops writes (no exception) still completes Begin, Start and the first messages in one session', async () => {
      install({ getItem: () => null, setItem: () => undefined, removeItem: () => undefined, clear: () => undefined, key: () => null, length: 0 });
      let sequence = 0;
      const { calls } = installFetch((call) => {
        if (call.method === 'POST' && call.path === '/api/sessions') return ok(makeSession(), 201);
        if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
          const userMessage = msg(++sequence, 'user', String(call.body?.content));
          const agentMessage = msg(++sequence, 'agent', AGENT_REPLY);
          return ok({ userMessage, agentMessage, interactionCount: sequence / 2, isLocked: false, shouldShowSurvey: false });
        }
        return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
      });

      render(<Study />);
      fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));
      fireEvent.click(await screen.findByRole('button', { name: START_LABEL }));
      await screen.findByText(AGENT_REPLY);
      expect(createCalls(calls)).toHaveLength(1);
      expect(messagesCalls(calls)[0].headers.authorization).toBe(`Bearer ${SESSION_ID}`);
      expect(screen.queryByRole('button', { name: 'Begin' })).not.toBeInTheDocument();
    });

    it('the in-memory copy is only a fallback: an id that storage does hold wins over it', async () => {
      // The write of this tab's id fails once (quota); later the browser holds another id.
      const map = new Map<string, string>();
      let failNextWrite = true;
      install({
        getItem: (key: string) => (map.has(key) ? (map.get(key) as string) : null),
        setItem: (key: string, value: string) => {
          if (failNextWrite) {
            failNextWrite = false;
            throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
          }
          map.set(key, value);
        },
        removeItem: (key: string) => void map.delete(key),
        clear: () => map.clear(),
        key: () => null,
        length: 0,
      });
      installFetch((call) => {
        if (call.method === 'POST' && call.path === '/api/sessions') return ok(makeSession(), 201);
        return fail(404, 'NOT_FOUND', call.path);
      });
      await sessionApi.create();
      expect(getSessionId()).toBe(SESSION_ID); // from memory: the write did not take
      map.set(SESSION_STORAGE_KEY, OTHER_SESSION_ID);
      expect(getSessionId()).toBe(OTHER_SESSION_ID);
    });

    it('"kept in memory only" (the completion screen\'s warning) ends with the next id that storage does take', () => {
      const map = new Map<string, string>();
      let writesFail = true;
      install({
        getItem: (key: string) => (map.has(key) ? (map.get(key) as string) : null),
        setItem: (key: string, value: string) => {
          if (writesFail) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
          map.set(key, value);
        },
        removeItem: (key: string) => void map.delete(key),
        clear: () => map.clear(),
        key: () => null,
        length: 0,
      });
      expect(isSessionIdKeptInMemoryOnly()).toBe(false);

      setSessionId(SESSION_ID);
      expect(isSessionIdKeptInMemoryOnly()).toBe(true);
      expect(getSessionId()).toBe(SESSION_ID);

      writesFail = false;
      setSessionId(OTHER_SESSION_ID);
      expect(isSessionIdKeptInMemoryOnly()).toBe(false);
      expect(map.get(SESSION_STORAGE_KEY)).toBe(OTHER_SESSION_ID);
      expect(getSessionId()).toBe(OTHER_SESSION_ID);
    });
  });
});

describe('The "Start was pressed" note (sessionStorage)', () => {
  function startedBackend() {
    let stored = 0;
    return installFetch((call) => {
      if (call.method === 'POST' && call.path === '/api/sessions') return ok(makeSession(), 201);
      if (call.method === 'GET' && call.path === '/api/sessions/me') {
        return ok(makeSession({ interactionCount: stored, messages: transcript(stored) }));
      }
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        stored = 1;
        return ok({ userMessage: msg(1, 'user', String(call.body?.content)), agentMessage: msg(2, 'agent', 'agent reply 1'), interactionCount: 1, isLocked: false, shouldShowSurvey: false });
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });
  }

  it('is kept for this tab only: sessionStorage holds the session id, localStorage holds nothing about it, and a tab without the note shows the description again', async () => {
    let firstSend: ((response: Response) => void) | null = null;
    const { calls } = installFetch((call) => {
      if (call.method === 'POST' && call.path === '/api/sessions') return ok(makeSession(), 201);
      if (call.method === 'GET' && call.path === '/api/sessions/me') return ok(makeSession());
      if (call.method === 'POST' && call.path === '/api/sessions/me/messages') {
        return new Promise<Response>((resolve) => {
          firstSend = resolve; // the first reply never arrives in this test
        });
      }
      return fail(404, 'NOT_FOUND', `unhandled ${call.method} ${call.path}`);
    });
    const first = render(<Study />);
    fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));
    fireEvent.click(await screen.findByRole('button', { name: START_LABEL }));
    await waitFor(() => expect(messagesCalls(calls)).toHaveLength(1));
    expect(firstSend).not.toBeNull();

    expect(sessionStorage.getItem('study_intro_acknowledged')).toBe(SESSION_ID);
    expect(localStorage.getItem('study_intro_acknowledged')).toBeNull();
    expect(Object.keys(localStorage).filter((k) => k !== SESSION_STORAGE_KEY && k !== 'map')).toEqual([]);

    // Another tab of the same browser (own sessionStorage, shared localStorage), first reply still pending.
    first.unmount();
    sessionStorage.clear();
    render(<Study />);
    expect(await screen.findByRole('heading', { name: INTRO_HEADING })).toBeInTheDocument();
    expect(screen.getByTestId('agent-description').textContent).toBe(DESCRIPTION_A);
  });

  describe.each(['the sessionStorage accessor throws', 'sessionStorage.getItem and setItem throw'] as const)('when %s', (mode) => {
    let saved: Array<[object, PropertyDescriptor | undefined]> = [];
    const holders = (): object[] => ((window as unknown) !== globalThis ? [globalThis, window] : [globalThis]);
    beforeEach(() => {
      saved = holders().map((holder) => [holder, Object.getOwnPropertyDescriptor(holder, 'sessionStorage')]);
      const denied = () => {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      };
      for (const holder of holders()) {
        if (mode === 'the sessionStorage accessor throws') {
          Object.defineProperty(holder, 'sessionStorage', { configurable: true, get: denied });
        } else {
          const broken = { getItem: denied, setItem: denied, removeItem: denied, clear: () => undefined, key: () => null, length: 0 };
          Object.defineProperty(holder, 'sessionStorage', { configurable: true, writable: true, value: broken });
        }
      }
    });
    afterEach(() => {
      for (const [holder, descriptor] of saved) {
        if (descriptor) Object.defineProperty(holder, 'sessionStorage', descriptor);
      }
      saved = [];
    });

    it('the description is still shown after Begin, Start still starts the conversation, and a reload with messages resumes the chat', async () => {
      const { calls } = startedBackend();
      const first = render(<Study />);
      fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));

      // Not being able to read the note must never count as "Start was pressed".
      const start = await screen.findByRole('button', { name: START_LABEL });
      expect(screen.getByTestId('agent-description').textContent).toBe(DESCRIPTION_A);
      await settle();
      expect(messagesCalls(calls)).toHaveLength(0);

      // Not being able to write it must not stop the conversation from starting.
      fireEvent.click(start);
      await screen.findByText('agent reply 1');
      expect(messagesCalls(calls)).toHaveLength(1);

      first.unmount();
      render(<Study />);
      expect(await screen.findByLabelText('Your message')).toBeEnabled();
      expect(screen.queryByTestId('agent-description')).not.toBeInTheDocument();
    });
  });
});
