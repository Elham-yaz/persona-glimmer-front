# Admin guide: the researcher dashboard and data exports

The admin dashboard is part of the frontend at **`/#/admin`** (a plain `/admin` visit is redirected
there). It shows the Study 2 data live from the backend and downloads full CSV exports. Access is
controlled by one shared secret, the backend's `ADMIN_API_KEY`.

## 1. Getting in

1. Open `https://<the Netlify site>/#/admin` (production: `https://zesty-heliotrope-b3362c.netlify.app/#/admin`; locally `http://localhost:8080/#/admin`).
2. Enter the **admin API key**. This is the value of the `ADMIN_API_KEY` environment variable on the
   backend (Render dashboard -> service `persona-glimmer-backend` -> Environment). Nothing about the
   key is stored in the frontend build; whoever operates the backend hands the value to the
   researchers who need data access.
3. The dashboard calls `GET /api/admin/verify` with the key. If the backend accepts it, the key is kept
   in the browser's `sessionStorage` for that tab only and the data loads. Closing the tab forgets
   the key; you will be asked for it again next time.

If the backend is asleep (Render free tier) the first call can take 30-60 seconds. The dashboard
polls `/health` before the key check and before the first data load: the key form shows "Verifying..."
on its button while it waits, and once the key is accepted (or on a reload with the key already in
`sessionStorage`) the dashboard shows "Connecting to backend..." while the tabs load.

**Logout** (top right) forgets the key and returns to the study landing page. A key the backend no
longer accepts (for example after a rotation) sends you back to the key form automatically.

## 2. What each tab shows

The header shows the active **assignment mode** (`random` or `balanced`) reported by the backend.
**Refresh** reloads every tab with the filters and page currently selected.

### Dashboard
- Six totals: sessions, in progress (fewer than 10 interactions), locked (10 interactions, survey not
  yet submitted), completed (survey submitted), messages, survey responses.
- **Cell distribution**: a 4 x 3 table, agent condition (`hiEI_hiCI`, `hiEI_loCI`, `loEI_hiCI`,
  `loEI_loCI`) by context (`food_utilitarian`, `food_hedonic`, `food_informational`). Each cell shows
  `started / completed` sessions, with row totals. This is the view to watch for balance during data
  collection.
- The three **Export** buttons (sessions, messages, surveys).

### Sessions
- One row per session: created time, session id (shortened; hover for the full UUID), external id
  (the Qualtrics `ResponseID` if the study link carried `?rid=`), agent code, context code,
  interaction count, status, completion code, model and prompt version.
- Filters: agent condition, context, status. Pages of 100.
- Click a row (or **View**) for the **session detail**: status, interactions, completion code,
  external id, model / prompt version, locked-at and completed-at times, the full **transcript** in
  sequence order (1 = the auto-sent scenario, 2 = the first agent reply, ..., 20 = the tenth reply)
  and the 16 **survey responses** with the item text (the text shown is the current instrument, version
  `2.0`; for sessions with prompt version `2.1`, collected before 2026-09-14, the same ids refer to the
  earlier version-1.0 items).

### Messages
- Every participant and agent message across all sessions, newest first: time, session (click to open
  the detail view), sequence number, role, agent code, context code, content (truncated; hover for the
  full text).
- Filters: session id (paste the UUID and press Apply), agent condition, context. Pages of 100.

### Surveys
- One row per answered item: time, session, question id (hover for the item text), value (1-7),
  agent code, context code, completion code.
- Filter: session id. Pages of 100.

Nothing in the dashboard can modify data; every admin endpoint is read-only.

## 3. Exports

Exports are generated **server-side** by `GET /api/admin/export?type=...` and streamed as a CSV file,
so they contain **every row** regardless of what is on screen or which filters are set. The browser
fetches the file with the key in a header and saves it as `study2-<type>-<YYYY-MM-DD>.csv`.

| Export | One row per | Columns |
|---|---|---|
| `sessions` | session | `id, external_id, agent_condition_id, agent_code, emotional_intelligence, cognitive_intelligence, context_id, context_code, interaction_count, is_locked, survey_completed, completion_code, model, prompt_version, created_at, locked_at, completed_at` |
| `messages` | message | `id, session_id, agent_code, context_code, sequence, role, content, is_fallback, client_message_id, created_at` -- ordered by session start, then `sequence` |
| `surveys` | answered item | `id, session_id, agent_code, context_code, completion_code, question_id, response_value, created_at` |

Notes for analysis:
- Timestamps are ISO 8601 in UTC. Booleans are `true`/`false`. Dates in this guide and in the other
  documents (2026-09-14, 2026-12-16) are US Eastern calendar dates of deploys; every `created_at`,
  `locked_at` and `completed_at` in the exports and the date in an export file name are UTC, and the
  dashboard shows your browser's local time, so an evening deploy in the US falls on the next UTC
  day. Select a treatment by `prompt_version`, never by calendar date.
- Fields are quoted per RFC 4180 (message content can contain commas, quotes and line breaks). A
  text field that starts with `=`, `+`, `-`, `@`, tab or CR is prefixed with a single quote so a
  spreadsheet will not evaluate it as a formula; strip that leading quote if you process the file
  programmatically and it matters.
- `completion_code` is the join key to Qualtrics (participants type it in); `external_id` is the
  second join key when the study link passed `?rid=${e://Field/ResponseID}`.
- Survey item text is not in the CSV. It is fixed in the `survey_questions` table (version `2.0`, the
  16-item instrument the researchers supplied on 2026-09-14) and in `src/data/surveyQuestions.ts`; ids are
  `post-1` ... `post-16`. Sessions whose `prompt_version` is `2.1` were collected before 2026-09-14 and
  answered the previous version-1.0 items under the same ids, so join the surveys export to the sessions
  export (`session_id` in surveys = `id` in sessions) and split on `prompt_version` before pooling responses. (Those sessions also
  saw the agent under a human first name; since 2026-09-14 it is shown only as "AI agent".)
  `prompt_version` is stamped from code at session creation, whereas the display name, the prompt
  template and the item text come from the seeded tables, which change only when `npm run seed` is run
  on the production database. The backend deploy and that re-seed are separate steps, so a session
  created between them carries `2.2` but saw the old agent and items: compare `created_at` with the
  deploy and seed times and exclude anything in the gap (the study link should be paused across both).
- **Prompt version 2.3** (deployed 2026-12-16 US Eastern; the UTC instants are in the deploy record
  at the end of this section). `prompt_version` is written once, when the session is created, and
  the session is served according to it until it ends, so the stamp says what the participant got:
  - `2.3`: before the conversation the participant was shown a two-sentence description of the
    assigned agent's type ("This agent is good / not good at recognizing customers' emotions ...
    It is good / not good at reasoning through problems ..."; abbreviated here, exact texts in
    `ARCHITECTURE.md` section 2), and the agent was prompted with the researchers' definitions of
    each EI and CI level. The general guideline "Always provide actionable next steps when
    possible" was also removed for all four agents.
  - `2.3-no-intro`: the same agent as `2.3`, but the description was **not** shown. The session was
    begun in a browser tab that had loaded the page before the new frontend was published and so
    still ran the old one, which goes from Begin straight to the chat. Exclude these sessions, or
    analyse them separately; do not pool them with `2.3`.
  - `2.2`: the participant was told nothing about the agent's type and the agent ran on the
    earlier guidance. This holds for the whole session, including a session that was still running
    (or had been assigned but not yet started) when 2.3 was deployed: the new backend keeps
    serving it the 2.2 wording and never sends it the description.

  Split on `prompt_version` before pooling anything. Read the column as text and compare it with
  the exact strings `"2.2"`, `"2.3"` and `"2.3-no-intro"` (in pandas `dtype={'prompt_version': str}`,
  in R `colClasses`): a numeric or ordered comparison would lump `2.3-no-intro` in with `2.3`. The
  messages and surveys exports carry no `prompt_version`; join them to the sessions export
  (`session_id` in messages and surveys = `id` in sessions). No timestamp comparison is needed for
  this deploy, with one precaution: around the
  "backend live" time in the deploy record below, the old and the new backend process may both
  have answered requests for a short while, and the old one ignores the stamp. A `2.3` session
  with a message stored earlier than two minutes after that time may have received a reply built
  with the 2.2 wording: look at such sessions, or exclude them. (A `2.2` session whose `created_at`
  is later than that of the earliest `2.3` or `2.3-no-intro` session shows that both processes
  were in fact answering.)
- There is no column for the description screen. For a `2.3` session, the `created_at` of message 1
  minus the session's `created_at` is the time from session creation to the storing of the first
  exchange: the time until the press on "Start the conversation" that was accepted (the button
  ignores presses until the screen has been in view for 1.5 seconds, and presses within 0.8 seconds
  of another), plus the model's response time and any failed attempts or retries.
  It bounds the time to that press from above. It is not the total time the description was
  visible if the page was reloaded before the button was pressed. Messages 1 and 2 share one
  timestamp.
- `is_fallback` is always `false` in v2 (a failed model call persists nothing); the column exists for
  compatibility.
- The dashboard's cell grid, and `balanced` assignment if it is ever switched on, count sessions
  of every prompt version together (and zero-interaction and operator sessions). Follow the cell
  counts of one version from the sessions export, filtered on `prompt_version`.
- Sessions with `interaction_count = 0` are participants who pressed Begin but never received the
  first reply, or duplicates from a retried session-create request. From `prompt_version` `2.3`
  they also include participants who read the description of their agent and left without
  starting the conversation. That drop-out happens after the participant has been told the
  condition, so do not drop these rows silently: report zero-interaction sessions over sessions
  created, per `agent_code` and `context_code`. The data cannot separate the three cases, because
  the description screen is not logged.
- A participant who starts again (a private window, another browser, cleared site data) gets a new
  session and possibly another agent, and since `2.3` is shown that agent's description as well.
  When the study link passes `rid`, an `external_id` with more than one session that has messages
  marks such a participant; decide in advance whether to keep their first session or exclude them.
- Operator test sessions are not participants. Exclude every session whose `external_id` starts
  with `t2-` (the 2026-09-14 production test, listed in `STUDY2_PROD_TEST_2026-09-14.md` §5,
  together with the three sessions that test left with an empty `external_id`, listed there by
  id, unless they have been deleted since) or `t3-` (the 2026-12-16 deploy tests, below). Tag future tests the same way: the tag has to be in
  the link when the test is run (`?rid=t4-...`); it cannot be added afterwards.

**Deploy record** (UTC, the time zone of the exports; the times are when the new version was first
seen answering from outside, by polling every 10 to 30 seconds, so the real switch was slightly
earlier):

| Prompt version | Frontend published (Netlify) | Backend live (Render) | Operator test sessions to exclude |
|---|---|---|---|
| `2.3` | 2026-12-16 13:09:25 | 2026-12-16 13:12:08 | `external_id` starting with `t3-` (two sessions, below) |

Notes on this deploy:

- Between the two times the new frontend ran against the previous backend: sessions begun then
  went from Begin straight to the chat and are stamped `2.2`, as before the deploy.
- A probe at 13:11:38 was still answered by the previous backend process and the one at 13:12:08
  by the new one; three more probes from 13:14:09 on were all answered by the new one. The
  "two minutes" precaution above therefore ends at 13:14:08: look at any `2.3` session that has a
  message with `created_at` before that.
- `t3-inflight-2026-12-16`: created at about 13:09:48 under the previous backend (so stamped
  `2.2`), two interactions before the backend switch and a third at about 13:14:50 after it; it
  was resumed without a description, as intended. Left unfinished at 3 interactions.
- `t3-deploy-2026-12-16`: created at about 13:15:05 through the live site in a browser (it was
  shown a description, so it is stamped `2.3`: the low-EI, low-CI one, context `food_hedonic`),
  10 interactions with the real model, questionnaire filled in with arbitrary answers, completed.

The same endpoints work from the command line, which is convenient for scheduled pulls:

```bash
curl -s -o sessions.csv "https://persona-glimmer-backend-kmrl.onrender.com/api/admin/export?type=sessions" \
  -H "x-admin-api-key: $ADMIN_API_KEY"
```

## 4. Changing or rotating the key

1. Generate a new value, e.g. `openssl rand -hex 32`.
2. Set `ADMIN_API_KEY` to it in the backend environment (Render -> service -> Environment) and let the
   service restart. Locally, edit `backend/.env` and restart `npm run dev`.
3. Tell the researchers the new value. No frontend change or redeploy is needed: the dashboard only
   ever asks for the key at runtime. Anyone still holding the old key gets `401` on their next request
   and is returned to the key form.

Rotate the key whenever someone who had it leaves the project, or if it was ever pasted somewhere it
should not have been. Never commit the key or put it in documentation.

## 5. Security properties worth knowing

- The backend compares the header against `ADMIN_API_KEY` in constant time and **fails closed**: if
  the variable is empty at request time, every admin request gets `403 ADMIN_NOT_CONFIGURED` (the
  server also refuses to start without it, so this is a backstop). There is no fallback key and no
  development bypass.
- All admin routes share one rate limit of 100 requests per IP per 15 minutes; rejected keys count,
  which throttles brute-forcing.
- The dashboard sees condition codes and EI/CI levels; participants never do. `POST /api/sessions`
  and `GET /api/sessions/me` return the neutral display name, the scenario and, for sessions
  stamped `2.3`, the two-sentence description of the assigned agent's type that the participant is
  shown before the conversation -- which tells them, in words, whether the agent is good at empathy
  and at reasoning.
- The database stores no names, emails, IP addresses or user agents. The only participant-supplied
  identifiers are the optional `external_id` and the message text itself.

## 6. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| "Access denied" on the key form | The key does not match `ADMIN_API_KEY` exactly (check for stray whitespace), or the backend is unreachable. |
| Error mentions "Admin API is disabled" | `ADMIN_API_KEY` is not set on the backend. Set it and restart the service. |
| "Connecting to backend..." for a long time | Render cold start; wait up to a minute. If it never connects, check `https://<backend>/health`. |
| "Too many requests" | The 100 / 15 min admin limit was hit (Refresh loads four endpoints at once, exports one each). Wait for the window to pass. |
| Export downloads an empty or truncated file | The connection dropped mid-stream; run the export again. The endpoint is stateless. |
| Export fails immediately with a network or gateway error | Unlike the other admin calls, the export is a single plain `fetch`: it does not poll `/health` first and is not retried, so against a sleeping Render instance it fails at once. Wait until the dashboard itself has loaded (or press Refresh), then run the export again. |
| A rejected key keeps sending you back to the form | The key was rotated on the backend; obtain the new value. |

For the endpoint shapes see [`docs/API.md`](./API.md) and [`docs/STUDY2_API.md`](./STUDY2_API.md);
for how the data is produced see [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md).
