import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Study from '@/pages/Study';
import { AGENT_INTRO_BURST_GAP_MS, AGENT_INTRO_START_DELAY_MS } from '@/lib/agentIntro';
import { toast } from '@/hooks/use-toast';
import { clearSessionId, SESSION_STORAGE_KEY } from '@/lib/api';

// The guard on "Start the conversation", with its real values (study.test.tsx switches it off),
// on a clock the test controls: performance.now is what the guard reads, so nothing here waits.

const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_SESSION_ID = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const SCENARIO = 'You ordered dinner and one item is missing from the bag.';
const OTHER_SCENARIO = 'You have just placed an order and are curious about it.';
const DESCRIPTION_A =
  'This agent is good at recognizing customers’ emotions and responding with empathy. It is good at reasoning through problems and providing detailed explanations.';
const DESCRIPTION_B =
  'This agent is not good at recognizing customers’ emotions or responding with empathy. It is not good at reasoning through problems or providing detailed explanations.';
const HEADING = 'About the AI agent you will chat with';
const START = 'Start the conversation';

function response(status: number, body: unknown): Response {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

const session = (id: string, description: string, scenario: string) => ({
  sessionId: id,
  agent: { displayName: 'AI agent', description },
  context: { id: 1, code: 'food_utilitarian', title: 'Missing Food Item', scenarioType: 'utilitarian', participantScenario: scenario },
  openingMessage: scenario,
  maxInteractions: 10,
  interactionCount: 0,
  isLocked: false,
  surveyCompleted: false,
  completionCode: null,
  messages: [],
});

function stubBackend() {
  const sends: Array<{ bearer: string | undefined; content: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const path = url.replace(/^https?:\/\/[^/]+/, '');
      const method = (init?.method ?? 'GET').toUpperCase();
      const bearer = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (path === '/health') return response(200, { status: 'ok' });
      if (method === 'POST' && path === '/api/sessions') {
        return response(201, { success: true, data: session(SESSION_ID, DESCRIPTION_A, SCENARIO) });
      }
      if (method === 'GET' && path === '/api/sessions/me' && bearer === `Bearer ${SESSION_ID}`) {
        return response(200, { success: true, data: session(SESSION_ID, DESCRIPTION_A, SCENARIO) });
      }
      if (method === 'GET' && path === '/api/sessions/me' && bearer === `Bearer ${OTHER_SESSION_ID}`) {
        return response(200, { success: true, data: session(OTHER_SESSION_ID, DESCRIPTION_B, OTHER_SCENARIO) });
      }
      if (method === 'POST' && path === '/api/sessions/me/messages') {
        const body = JSON.parse(String(init?.body)) as { content: unknown };
        sends.push({ bearer, content: body.content });
        return response(200, {
          success: true,
          data: {
            userMessage: { id: 'm1', sequence: 1, role: 'user', content: body.content, createdAt: new Date().toISOString() },
            agentMessage: { id: 'm2', sequence: 2, role: 'agent', content: 'Hello from the agent.', createdAt: new Date().toISOString() },
            interactionCount: 1,
            isLocked: false,
            shouldShowSurvey: false,
          },
        });
      }
      return response(404, { success: false, error: { code: 'NOT_FOUND', message: path } });
    })
  );
  return sends;
}

let now = 0;
let visibility: DocumentVisibilityState = 'visible';

function setVisibility(state: DocumentVisibilityState) {
  visibility = state;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearSessionId();
  now = 10_000;
  visibility = 'visible';
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pressStart = () => fireEvent.click(screen.getByRole('button', { name: START }));
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

async function beginAndReachIntro(strict = false) {
  const sends = stubBackend();
  render(strict ? <StrictMode><Study /></StrictMode> : <Study />);
  fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));
  await screen.findByRole('button', { name: START });
  return sends;
}

async function expectStillOnIntro(sends: unknown[], description = DESCRIPTION_A) {
  await settle();
  expect(screen.getByRole('heading', { name: HEADING })).toBeInTheDocument();
  expect(screen.getByTestId('agent-description').textContent).toBe(description);
  expect(screen.queryByLabelText('Your message')).not.toBeInTheDocument();
  expect(sends).toHaveLength(0);
}

describe('"Start the conversation": the guard against presses meant for Begin', () => {
  it('uses the documented values: 1.5 s on screen, 0.8 s between presses', () => {
    expect(AGENT_INTRO_START_DELAY_MS).toBe(1500);
    expect(AGENT_INTRO_BURST_GAP_MS).toBe(800);
  });

  it('a press 1499 ms after the screen appeared is ignored; an unhurried later press starts the conversation', async () => {
    const sends = await beginAndReachIntro();
    expect(screen.getByRole('button', { name: START })).toBeEnabled(); // it does not look disabled

    now += 1499;
    pressStart();
    await expectStillOnIntro(sends);

    now += 800;
    pressStart();
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
    expect(sends).toEqual([{ bearer: `Bearer ${SESSION_ID}`, content: SCENARIO }]);
    expect(screen.queryByTestId('agent-description')).not.toBeInTheDocument();
  });

  it('a first press exactly 1500 ms after the screen appeared starts the conversation', async () => {
    const sends = await beginAndReachIntro();
    now += 1500;
    pressStart();
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
    expect(sends).toHaveLength(1);
  });

  it.each([250, 400, 700, 799])(
    'a burst of taps every %i ms is held for as long as it lasts, also beyond 1.5 s; the next unhurried press works',
    async (interval) => {
      const sends = await beginAndReachIntro();
      for (let elapsed = interval; elapsed <= 4000; elapsed += interval) {
        now += interval;
        pressStart();
      }
      await expectStillOnIntro(sends);

      now += 800;
      pressStart();
      expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
      expect(sends).toHaveLength(1);
    }
  );

  it('someone pressing at an unhurried rhythm is not trapped: the first press after 1.5 s gets through', async () => {
    const sends = await beginAndReachIntro();
    now += 900;
    pressStart(); // too early
    await expectStillOnIntro(sends);
    now += 900;
    pressStart(); // 1.8 s on screen, 0.9 s after the previous press
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
    expect(sends).toHaveLength(1);
  });

  it('a double click after the description has been up for a while starts the conversation once', async () => {
    const sends = await beginAndReachIntro();
    now += 12_000;
    pressStart();
    now += 150;
    // The second half of the double click finds the chat, not the button.
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: START })).not.toBeInTheDocument();
    expect(sends).toHaveLength(1);
  });

  it('only time in a visible tab counts: after the tab was hidden the pause starts again', async () => {
    const sends = await beginAndReachIntro();
    setVisibility('hidden');
    now += 60_000; // a minute in another tab
    pressStart(); // cannot happen by hand in a hidden tab, but must not count either
    await expectStillOnIntro(sends);

    setVisibility('visible');
    now += 1000;
    pressStart(); // one tap right after coming back
    await expectStillOnIntro(sends);

    now += 800; // 1.8 s in view, 0.8 s after the previous press
    pressStart();
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
    expect(sends).toHaveLength(1);
  });

  it('a screen that appears while the tab is hidden does not start counting until the tab is shown', async () => {
    const sends = stubBackend();
    render(<Study />);
    const begin = await screen.findByRole('button', { name: 'Begin' });
    visibility = 'hidden'; // the participant switches away while Begin is working
    fireEvent.click(begin);
    await screen.findByRole('button', { name: START });
    now += 30_000;
    setVisibility('visible');
    now += 126; // one tap right on return
    pressStart();
    await expectStillOnIntro(sends);
    now += 1500;
    pressStart();
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
  });

  // A browser that does not report that a hidden tab is back in front (no visibilitychange,
  // no pageshow): the screen never learns that it is in view, and the button must not stay dead.
  describe('when the browser never reports that the tab came back', () => {
    it('the first press only starts the pause; a press 1.5 s later starts the conversation', async () => {
      const sends = await beginAndReachIntro();
      setVisibility('hidden');
      now += 60_000; // back in front by now, but nothing told the page

      pressStart();
      await expectStillOnIntro(sends);

      now += 1499;
      pressStart(); // 1 ms short of the pause that the first press started
      await expectStillOnIntro(sends);

      now += 800;
      pressStart();
      expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
      expect(sends).toEqual([{ bearer: `Bearer ${SESSION_ID}`, content: SCENARIO }]);
    });

    it('also when the screen appeared in a hidden tab: first press ignored, a press exactly 1.5 s later works', async () => {
      const sends = stubBackend();
      render(<Study />);
      const begin = await screen.findByRole('button', { name: 'Begin' });
      visibility = 'hidden';
      fireEvent.click(begin);
      await screen.findByRole('button', { name: START });
      now += 30_000;

      pressStart();
      await expectStillOnIntro(sends);

      now += 1500;
      pressStart();
      expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
      expect(sends).toHaveLength(1);
    });

    it.each([250, 700])('a burst of taps every %i ms is still held, and the next unhurried press works', async (interval) => {
      const sends = await beginAndReachIntro();
      setVisibility('hidden');
      now += 60_000;
      for (let elapsed = 0; elapsed <= 4000; elapsed += interval) {
        pressStart();
        now += interval;
      }
      await expectStillOnIntro(sends);

      now += 800;
      pressStart();
      expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
      expect(sends).toHaveLength(1);
    });
  });

  it('a page brought back from the back/forward cache (pageshow) gets a fresh pause', async () => {
    const sends = await beginAndReachIntro();
    now += 20_000; // the description has been up for a while, the button is live
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });

    now += 300;
    pressStart(); // one tap right on return
    await expectStillOnIntro(sends);

    now += 1200;
    pressStart();
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
    expect(sends).toHaveLength(1);
  });

  it('a pageshow that arrives while the tab is reported hidden does not start the pause', async () => {
    const sends = await beginAndReachIntro();
    now += 20_000;
    visibility = 'hidden'; // restored into a background tab; no visibilitychange was sent
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });

    now += 5000;
    pressStart(); // the first press in view starts the pause, as in a browser that reports nothing
    await expectStillOnIntro(sends);

    now += 1500;
    pressStart();
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
    expect(sends).toHaveLength(1);
  });

  it('the screen removes its listeners when it goes away', async () => {
    const spies = {
      visibilitychange: [vi.spyOn(document, 'addEventListener'), vi.spyOn(document, 'removeEventListener')],
      pageshow: [vi.spyOn(window, 'addEventListener'), vi.spyOn(window, 'removeEventListener')],
    } as const;
    const listeners = (type: keyof typeof spies, which: 0 | 1) =>
      spies[type][which].mock.calls.filter(([name]) => name === type).map(([, listener]) => listener);

    await beginAndReachIntro();
    expect(listeners('visibilitychange', 0)).toHaveLength(1);
    expect(listeners('pageshow', 0)).toHaveLength(1);
    expect(listeners('visibilitychange', 1)).toHaveLength(0);
    expect(listeners('pageshow', 1)).toHaveLength(0);

    now += 1500;
    pressStart();
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
    expect(listeners('visibilitychange', 1)).toEqual(listeners('visibilitychange', 0));
    expect(listeners('pageshow', 1)).toEqual(listeners('pageshow', 0));
  });

  it('under React StrictMode (effects run twice on mount) the pause is the same', async () => {
    const sends = await beginAndReachIntro(true);
    now += 1499;
    pressStart();
    await expectStillOnIntro(sends);
    now += 800;
    pressStart();
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
    expect(sends).toHaveLength(1);
  });

  it('a reload before Start shows the description again with a fresh pause and the focus on the heading', async () => {
    const sends = stubBackend();
    const first = render(<Study />);
    fireEvent.click(await screen.findByRole('button', { name: 'Begin' }));
    await screen.findByRole('button', { name: START });
    now += 5000; // the first page load has had the screen up for 5 s

    first.unmount();
    render(<Study />);
    await screen.findByRole('button', { name: START });
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: HEADING }));
    now += 300;
    pressStart();
    await expectStillOnIntro(sends);
    now += 1200;
    pressStart();
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
    expect(sends).toHaveLength(1);
  });

  it('the pause runs once per appearance: a re-render of the page (a toast) does not restart it', async () => {
    const sends = await beginAndReachIntro();
    now += 1600;
    act(() => {
      toast({ title: 'Something unrelated' }); // Study subscribes to the toast store and re-renders
    });
    pressStart();
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
    expect(sends).toHaveLength(1);
  });

  it('a description swapped in because another tab replaced the session gets its own pause and the focus', async () => {
    const sends = await beginAndReachIntro();
    expect(screen.getByTestId('agent-description').textContent).toBe(DESCRIPTION_A);

    now += 1600;
    localStorage.setItem(SESSION_STORAGE_KEY, OTHER_SESSION_ID); // another tab pressed Begin
    pressStart();
    await waitFor(() => expect(screen.getByTestId('agent-description').textContent).toBe(DESCRIPTION_B));
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: HEADING }));

    // The second half of a double click must not carry the participant past the description
    // that has just replaced the one they were reading.
    now += 200;
    pressStart();
    await expectStillOnIntro(sends, DESCRIPTION_B);

    now += 1300;
    pressStart();
    expect(await screen.findByText('Hello from the agent.')).toBeInTheDocument();
    expect(sends).toEqual([{ bearer: `Bearer ${OTHER_SESSION_ID}`, content: OTHER_SCENARIO }]);
  });
});
