# 🎓 StudyBuddy + 😈 RivalBuddy — Multi-Agent Study App

> Two AI agents that collaborate (and argue) over your study material: a **coach** that builds
> quizzes, flashcards and explanations, and a **rival** that answers in positive, neutral or mean
> tones — chosen by a rule-based policy, with every decision measured.

**Live app:** https://studybuddy-public.vercel.app
**Report (PDF):** [report/main.pdf](report/main.pdf)

---

## About

StudyBuddy is a web application built for the *Web Client-Side Programming* course (Project 2).
It combines a hand-built front end with an **agentic back end** on Node.js/Express and the Google
Gemini API. Unlike a plain chatbot, the back end runs **loops with tools**: the model declares a
tool call, the server executes it, the structured result goes back to the model, and the loop
stops on an explicit rule.

### The two agents

| Agent | Role | Tools | Stopping rule |
| --- | --- | --- | --- |
| 🎓 **Coach** (StudyBuddy) | Builds study material | `generateQuiz`, `generateFlashcards`, `explainConcept` | plain-text answer **or** `MAX_STEPS = 4` |
| 😈 **Rival** (RivalBuddy) | Sparring partner; critiques and forces revisions | `askCoach` (real handoff into the coach loop) | plain-text answer **or** `RIVAL_MAX_STEPS = 3` |

**Feedback / revision loop.** Every artefact card has a **⚔️ Rival review** button:

```
🎓 coach artefact → 😈 rival critique (rule-based checklist) → 🎓 coach revision → 😈 re-check
                                              └────── stops on: pass | max_revisions (2) | revision_failed
```

The handoff, every tool call, and each revision are shown live in the trace.

### The rival's tone: positive / neutral / mean

The tone is **not** guessed by the model. `tone.js` classifies the situation and applies a
deterministic policy, in this precedence:

| # | Rule | Tone |
| --- | --- | --- |
| 1 | `safety-rule` — distress detected | always **positive** |
| 2 | `recovery-rule` — model/API failure | always **positive** |
| 3 | `explicit-request` — “be mean / be nice / be neutral” | as asked |
| 4 | `user-preference` — the Rival mood selector | as selected |
| 5 | `retaliation-rule` — user is insulting | **mean** |
| 6 | `mercy-rule` / `mid-score` / `rival-deflects-high-score` — score reported | <40% **positive**, 40–79 **neutral**, ≥80% **mean** |
| 7 | `graceful-acceptance` — praise | **positive** |
| 8 | weighted branches — greeting / quiz request / challenge / small talk | sampled (40/40/20 …) |

Every turn logs `{tone, situation, rule, preference, stopReason, latencyMs}` — never the raw
message — and the in-app **📈 Rival tone metrics** panel shows:

- tone distribution (counts + %),
- a **situation × tone** matrix (“in which situation does it choose each tone”),
- which policy rules actually fired,
- revision-loop stats (cycles, critique rounds, coach revisions, stop reasons, recovery fallbacks).

Server-side events are also aggregated at `GET /api/metrics` and appended (sanitised) to
`logs/metrics.jsonl`.

### Endpoints

| Method | Route | Purpose |
| --- | --- | --- |
| POST | `/api/agent` | coach agent loop |
| POST | `/api/rival` | rival chat **or** `{artefact}` review/revision cycle |
| GET | `/api/metrics` | aggregated, sanitised tone/loop metrics |
| GET | `/api/health` | model, key presence, agents, fault-injection flag |

## Tech stack

- **Front end:** HTML5, CSS3, vanilla ES6 JavaScript (no framework)
- **Back end:** Node.js, Express 5
- **AI:** Google Gemini (`gemini-3.5-flash-lite` by default, `GEMINI_MODEL` overrides) via REST —
  function calling for tool use, JSON schema for structured output
- **Deployment:** Vercel (static site + serverless functions)
- **Tests:** dependency-free `scripts/test.mjs` (unit + integration + fault injection), Playwright
  UI suite `scripts/shoot.mjs`
- **Report:** LaTeX (compiled to PDF)

> **Why `gemini-3.5-flash-lite`?** Measured with `npm run bench`: `gemini-3.8-flash` answered in
> 20–72 s (Vercel's function cap is 30 s), while the lite model answers in ~1.5 s with the same
> function-calling and JSON-schema support. Set `GEMINI_MODEL` to switch back.

## Run locally

```bash
npm install
cp .env.example .env      # then paste your Gemini API key into .env
npm start                 # http://localhost:3000
```

## Tests

```bash
npm test              # full suite: unit + integration + 3 live-model cases
npm run test:unit     # offline only (no server, no API calls, ~1 s)
npm run shots         # Playwright UI checks + report figures (mock mode)
npm run bench         # model latency comparison (a few API calls)
npm run keycheck      # pre-push secret scanner
```

`npm test` starts its own server on port 3299 with **fault injection enabled**
(`ALLOW_TEST_FAULTS=1`) and covers: normal tasks, invalid inputs (400/405/413/404), simulated API
failures (502 + recovery template), simulated tool failures, loop termination for both agents,
the tone-policy table, all three revision-loop stop reasons, and the metrics endpoint.
Results are retained in `test/results/run-*.json` + `run-*.log` (sanitised — API keys redacted).

## 🔐 API key security

**The API key is never committed to GitHub.**

1. `.env` is listed in `.gitignore` from the very first commit.
2. The server reads it with `process.env.GEMINI_API_KEY` — it is never sent to the browser.
3. On Vercel, the key is pasted into **Settings → Environment Variables** only.
4. Before every push: `npm run keycheck` scans all source files for leaked credentials.
5. Test logs are passed through a redaction filter before being written to disk.

`.env.example` is committed with placeholder values only.

## Project structure

```
├── server.js            Express server for local dev (mounts ./api)
├── agent.js             Coach agent loop, tool schemas + implementations
├── rival.js             Rival agent loop + critique→revise pipeline
├── tone.js              Rule-based tone policy (pure, unit-tested)
├── critique.js          Artefact checklist / validators (pure, unit-tested)
├── metrics.js           Sanitised event log + aggregation
├── api/
│   ├── agent.js         POST /api/agent
│   ├── rival.js         POST /api/rival  (chat + review cycle)
│   ├── metrics.js       GET  /api/metrics
│   └── health.js        GET  /api/health
├── scripts/
│   ├── test.mjs         test suite -> test/results/ (retained logs)
│   ├── shoot.mjs        Playwright UI tests + report figures
│   ├── bench.mjs        model latency benchmark
│   └── keycheck.js      pre-push secret scanner
├── public/
│   ├── index.html       chat layout, mode switch, metrics panel
│   ├── styles.css       theming, rival bubbles, metrics bars, responsive
│   └── app.js           client logic: modes, trace, quiz, metrics storage
├── test/results/        committed test evidence (JSON + sanitised logs)
├── report/              LaTeX report, compiled PDF and figures/
└── .env.example         placeholder environment variables
```

## Deploy (Vercel)

The handlers in `api/` are the **same modules** the local Express server mounts, so local dev and
production run identical code.

1. Push the repository to GitHub.
2. On [vercel.com](https://vercel.com): **Add New → Project** → import the repo
   (framework preset **Other** — `vercel.json` declares `public/` as the static output).
   Leave **Settings → Root Directory** *empty*: if it points at `public`, Vercel skips the
   `api/` folder and every endpoint 404s while the UI still loads.
3. **Settings → Environment Variables** → add `GEMINI_API_KEY` (secret value, never in git).
   Optionally `GEMINI_MODEL` to override the default model.
4. **Deploy** → the site is live at https://studybuddy-public.vercel.app.
5. Locally, `npm start` runs the same handlers through Express.

**Known limitation:** on Vercel each `api/*.js` file is its own serverless instance, so the
in-memory metrics buffer is per-instance; the in-app panel aggregates events in the browser
(`localStorage`), which is the authoritative display, and `logs/metrics.jsonl` retains the
server-side stream per instance.

## Author

_student name / student ID / course_
