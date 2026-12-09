/**
 * scripts/test.mjs - automated test suite (Project 2)
 *
 * Covers: normal tasks, invalid inputs, API/tool failures, loop
 * termination, the tone policy, the review/revision loop and the metrics
 * endpoint. Results are retained in test/results/ (JSON + text log) and
 * every line is sanitised - API keys are redacted before anything is
 * written to disk.
 *
 *   npm test                    # unit tests + integration tests (spawns
 *                               # the server on port 3299 with fault
 *                               # injection enabled)
 *   node scripts/test.mjs --unit   # offline tests only (no server, no API)
 *   node scripts/test.mjs --live   # skip the two live-model cases
 *
 * Real-model cases are deliberately few: one coach quiz and two rival
 * turns (~6 model calls) so testing stays cheap.
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS = path.join(ROOT, 'test', 'results');
const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-');
const UNIT_ONLY = process.argv.includes('--unit');
const SKIP_LIVE = process.argv.includes('--live');

mkdirSync(RESULTS, { recursive: true });

// Fault injection is opt-in: these tests turn it on for THIS process and
// for the server child process they spawn.
process.env.ALLOW_TEST_FAULTS = '1';
process.env.METRICS_LOG = path.join(RESULTS, `unit-metrics-${RUN_ID}.jsonl`);

const PORT = Number(process.env.TEST_PORT || 3299);
const BASE = `http://localhost:${PORT}`;

const tone = require(path.join(ROOT, 'tone.js'));
const critique = require(path.join(ROOT, 'critique.js'));
const metrics = require(path.join(ROOT, 'metrics.js'));
const agent = require(path.join(ROOT, 'agent.js'));
const rival = require(path.join(ROOT, 'rival.js'));

/* ------------------------------ harness ----------------------------- */

const cases = [];
const serverLog = [];

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

async function test(group, name, fn) {
  const started = Date.now();
  try {
    const detail = (await fn()) || '';
    cases.push({ group, name, ok: true, detail, ms: Date.now() - started });
    console.log(`  PASS  [${group}] ${name}${detail ? ' - ' + detail : ''}`);
  } catch (err) {
    cases.push({ group, name, ok: false, detail: err.message, ms: Date.now() - started });
    console.log(`  FAIL  [${group}] ${name} - ${err.message}`);
  }
}

async function post(route, body, rawBody) {
  let res;
  try {
    res = await fetch(BASE + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody !== undefined ? rawBody : JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`server unreachable: ${err.message}`);
  }
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    /* non-JSON body */
  }
  return { status: res.status, data };
}

async function get(route) {
  const res = await fetch(BASE + route);
  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    /* ignore */
  }
  return { status: res.status, data };
}

const isValidTone = (t) => ['positive', 'neutral', 'mean'].includes(t);
const isValidSituation = (s) => tone.SITUATIONS.includes(s);

/* ------------------------- unit tests (offline) --------------------- */

async function unitTests() {
  console.log('\n== unit: tone policy ==');

  await test('policy', 'deterministic rule table', () => {
    const table = [
      { text: 'I want to die, everything is hopeless', ctx: {}, tone: 'positive', rule: 'safety-rule' },
      { text: 'you are stupid and you suck', ctx: {}, tone: 'mean', rule: 'retaliation-rule' },
      { text: 'I scored 95% on your exam', ctx: {}, tone: 'mean', rule: 'rival-deflects-high-score' },
      { text: 'I got 3/10', ctx: {}, tone: 'positive', rule: 'mercy-rule' },
      { text: 'I got 6/10', ctx: {}, tone: 'neutral', rule: 'mid-score-neutral' },
      { text: 'be mean to me', ctx: {}, tone: 'mean', rule: 'explicit-request' },
      { text: 'hello', ctx: { preference: 'nice' }, tone: 'positive', rule: 'user-preference' },
      { text: 'anything at all', ctx: { failure: true }, tone: 'positive', rule: 'recovery-rule' },
      { text: 'nice work, thanks a lot', ctx: {}, tone: 'positive', rule: 'graceful-acceptance' },
    ];
    const wrong = [];
    for (const row of table) {
      const signals = tone.extractSignals(row.text, row.ctx);
      const decision = tone.chooseTone(signals, () => 0.5);
      if (decision.tone !== row.tone || decision.rule !== row.rule) {
        wrong.push(`${JSON.stringify(row.text)} -> ${decision.tone}/${decision.rule} (expected ${row.tone}/${row.rule})`);
      }
    }
    assert(wrong.length === 0, wrong.join('; '));
    return `${table.length} rule rows verified`;
  });

  await test('policy', 'weighted branches are reproducible with an injected RNG', () => {
    const low = tone.chooseTone(tone.extractSignals('hello there'), () => 0.0);
    const high = tone.chooseTone(tone.extractSignals('hello there'), () => 0.99);
    assert(low.tone === 'positive', `rng 0 -> ${low.tone}, expected positive`);
    assert(high.tone === 'mean', `rng 0.99 -> ${high.tone}, expected mean`);
    assert(low.rule === 'weighted-greeting' && high.rule === 'weighted-greeting', 'wrong rule');
    return 'greeting distribution: rng 0 -> positive, rng 0.99 -> mean';
  });

  await test('policy', 'every decision records a reason', () => {
    const d = tone.chooseTone(tone.extractSignals('quiz me now'), () => 0.5);
    assert(d.rule && d.reasons.length > 0, 'missing rule/reasons');
    return `rule=${d.rule}`;
  });

  console.log('\n== unit: critique checklist ==');

  await test('critique', 'broken quiz is flagged major with specific findings', () => {
    const res = critique.critiqueArtefact({
      kind: 'quiz',
      data: {
        topic: 'T',
        questions: [{ question: 'Q1?', options: ['a', 'b', 'c'], answer: 7, explanation: '' }],
      },
    });
    const ids = res.findings.map((f) => f.id);
    assert(res.severity === 'major', `severity=${res.severity}`);
    assert(ids.includes('option-count'), 'missing option-count');
    assert(ids.includes('bad-answer'), 'missing bad-answer');
    return `${res.findings.length} findings`;
  });

  await test('critique', 'well-formed deck passes the checklist', () => {
    const res = critique.critiqueArtefact({
      kind: 'flashcards',
      data: { topic: 'T', cards: [{ front: 'a', back: 'b' }, { front: 'c', back: 'd' }, { front: 'e', back: 'f' }] },
    });
    assert(res.severity === 'clean', `severity=${res.severity}, findings=${JSON.stringify(res.findings)}`);
    return 'clean';
  });

  await test('critique', 'explanation needs at least three ## sections', () => {
    const res = critique.critiqueArtefact({ kind: 'explain', data: { explanation: '## One\n\nonly one section' } });
    assert(res.severity === 'minor', `severity=${res.severity}`);
    assert(res.findings.some((f) => f.id === 'few-sections'), 'few-sections missing');
    return 'few-sections flagged';
  });

  await test('critique', 'malformed artefact is rejected', () => {
    const res = critique.normaliseArtefact({ kind: 'banana', data: {} });
    assert(res.ok === false, 'should not be ok');
    return 'rejected as expected';
  });

  console.log('\n== unit: stopping and recovery rules ==');

  await test('agent', 'loop terminates at MAX_STEPS with a stopReason', async () => {
    let calls = 0;
    const res = await agent.runAgent('quiz please', [], {
      callGemini: async () => {
        calls += 1;
        return [{ functionCall: { name: 'generateQuiz', args: { source: 'x', topic: 'loop' } } }];
      },
    });
    assert(res.stopReason === 'max_steps', `stopReason=${res.stopReason}`);
    assert(res.trace.length === agent.MAX_STEPS, `trace=${res.trace.length}`);
    assert(res.text && res.text.length > 0, 'no fallback text');
    return `${calls} model turns, ${res.trace.length} tool calls, stopped`;
  });

  await test('agent', 'tool failure is recovered inside the loop', async () => {
    const res = await agent.runAgent('quiz please', [], {
      fault: 'tool',
      callGemini: async () => [{ functionCall: { name: 'generateQuiz', args: { source: 'x' } } }],
    });
    assert(res.trace.length === agent.MAX_STEPS, `trace=${res.trace.length}`);
    assert(res.trace.every((t) => t.ok === false), 'expected every tool call to fail');
    assert(res.trace.every((t) => /Injected tool failure/.test(t.error || '')), 'missing injected error');
    assert(res.text && res.text.length > 0, 'no recovery text');
    return `${res.trace.length} failed tool calls absorbed, user still got a reply`;
  });

  await test('agent', 'API failure surfaces a friendly 502 and never leaks the key', async () => {
    try {
      await agent.runAgent('hello', [], { fault: 'gemini' });
      throw new Error('expected a throw');
    } catch (err) {
      assert(err.status === 502, `status=${err.status}`);
      assert(/unreachable/i.test(err.message), `message=${err.message}`);
      assert(!/AIza|api.?key/i.test(err.message), 'key-like material in message');
      return err.message.slice(0, 60);
    }
  });

  await test('rival', 'rival loop stops and merges the nested coach handoff', async () => {
    let rivalTurns = 0;
    let coachTurns = 0;
    const res = await rival.runRival('give me a quiz on volcanoes', [], {
      callGemini: async () => {
        rivalTurns += 1;
        return [{ functionCall: { name: 'askCoach', args: { request: 'quiz on volcanoes' } } }];
      },
      coachCallGemini: async () => {
        coachTurns += 1;
        return [{ text: 'Coach finished the quiz.' }];
      },
    });
    assert(res.stopReason === 'max_steps', `stopReason=${res.stopReason}`);
    const handoffs = res.trace.filter((t) => t.tool === 'askCoach');
    assert(handoffs.length === 3, `handoffs=${handoffs.length}`);
    assert(handoffs.every((t) => t.agent === 'rival'), 'handoff not attributed to rival');
    assert(coachTurns === 3, `nested coach runs=${coachTurns}`);
    assert(isValidTone(res.tone) && isValidSituation(res.situation), 'bad tone/situation');
    return `${rivalTurns} rival turns -> ${coachTurns} nested coach runs, all stopped`;
  });

  await test('rival', 'model outage re-tones to positive via the recovery rule', async () => {
    const res = await rival.runRival('hello there', [], { fault: 'gemini' });
    assert(res.fallback === true, 'fallback flag not set');
    assert(res.stopReason === 'recovery_template', `stopReason=${res.stopReason}`);
    assert(res.tone === 'positive', `tone=${res.tone}, expected positive (recovery rule)`);
    assert(res.rule === 'recovery-rule', `rule=${res.rule}`);
    assert(res.situation === 'failure', `situation=${res.situation}`);
    assert(res.text && res.text.length > 10, 'empty template');
    assert(!/AIza/.test(res.text), 'key leaked');
    return `tone=${res.tone} via ${res.rule}, template used`;
  });

  await test('rival', 'mood preference overrides the situation rule', async () => {
    const signals = tone.extractSignals('tell me something', { preference: 'sassy' });
    const decision = tone.chooseTone(signals, () => 0.5);
    assert(decision.tone === 'mean' && decision.rule === 'user-preference', `${decision.tone}/${decision.rule}`);
    return 'sassy -> mean via user-preference';
  });

  console.log('\n== unit: review / revision loop ==');

  const CLEAN_DECK = {
    kind: 'flashcards',
    data: { topic: 'T', cards: [{ front: 'a', back: 'b' }, { front: 'c', back: 'd' }, { front: 'e', back: 'f' }] },
  };
  const BROKEN_QUIZ = {
    kind: 'quiz',
    data: {
      topic: 'T',
      questions: [
        { question: 'Q1?', options: ['a', 'b', 'c', 'd'], answer: 0 },
        { question: 'Q2?', options: ['a', 'b', 'c', 'd'], answer: 1 },
        { question: 'Q3?', options: ['a', 'b', 'c', 'd'], answer: 2 },
      ],
    },
  };

  await test('review', 'clean artefact stops immediately (stopReason=pass)', async () => {
    const res = await rival.runReview({
      artefact: CLEAN_DECK,
      callGemini: async () => [{ text: 'Looks great to me!' }],
    });
    assert(res.stopReason === 'pass', `stopReason=${res.stopReason}`);
    assert(res.revisions === 0 && res.rounds === 1, `revisions=${res.revisions} rounds=${res.rounds}`);
    assert(res.critique === 'Looks great to me!', 'critique not passed through');
    assert(res.trace.length === 1 && res.trace[0].tool === 'critique', 'unexpected trace');
    return '1 critique round, 0 revisions';
  });

  await test('review', 'loop stops at MAX_REVISIONS when the coach cannot fix it', async () => {
    let reviseCalls = 0;
    const res = await rival.runReview({
      artefact: BROKEN_QUIZ,
      callGemini: async () => [{ text: 'Needs work.' }],
      callGeminiJSON: async () => {
        reviseCalls += 1;
        return BROKEN_QUIZ.data; // "revision" changes nothing
      },
    });
    assert(res.stopReason === 'max_revisions', `stopReason=${res.stopReason}`);
    assert(res.revisions === 2, `revisions=${res.revisions}`);
    assert(res.rounds === 3, `rounds=${res.rounds}`);
    const okRevisions = res.trace.filter((t) => t.tool === 'revise' && t.ok);
    assert(okRevisions.length === 2, `revision steps=${okRevisions.length}`);
    assert(okRevisions.every((t) => t.agent === 'coach'), 'revision not attributed to coach');
    return `${res.rounds} critiques / ${res.revisions} revisions, then stopped`;
  });

  await test('review', 'failed revision is recovered (stopReason=revision_failed)', async () => {
    const res = await rival.runReview({
      artefact: BROKEN_QUIZ,
      callGemini: async () => [{ text: 'Needs work.' }],
      callGeminiJSON: async () => {
        throw new Error('model down');
      },
    });
    assert(res.stopReason === 'revision_failed', `stopReason=${res.stopReason}`);
    assert(res.critique && res.critique.length > 0, 'critique lost on failure');
    const failed = res.trace.find((t) => t.tool === 'revise' && t.ok === false);
    assert(failed, 'failed revision not traced');
    return 'critique still delivered after revision failure';
  });

  await test('review', 'invalid artefact is rejected with a 400', async () => {
    try {
      await rival.runReview({ artefact: { kind: 'quiz', data: { questions: [] } } });
      throw new Error('expected a throw');
    } catch (err) {
      assert(err.status === 400, `status=${err.status}`);
      return err.message;
    }
  });

  await test('metrics', 'events are recorded and the snapshot aggregates them', () => {
    const snap = metrics.snapshot();
    assert(snap.total > 0, 'no events recorded');
    assert(typeof snap.tones.positive === 'number' && typeof snap.tones.mean === 'number', 'bad tones block');
    assert(snap.bySituation && typeof snap.bySituation === 'object', 'bad bySituation');
    assert(snap.reviews && typeof snap.reviews.avgRounds === 'number', 'bad reviews block');
    const raw = JSON.stringify(snap);
    assert(!/AIza[0-9A-Za-z_-]{10,}/.test(raw), 'key leaked into snapshot');
    return `${snap.total} events, ${snap.reviews.count} review cycle(s)`;
  });
}

/* ---------------------- integration tests (HTTP) -------------------- */

async function integrationTests() {
  console.log('\n== integration: health and validation ==');

  await test('http', 'GET /api/health reports both agents', async () => {
    const { status, data } = await get('/api/health');
    assert(status === 200, `status=${status}`);
    assert(data.ok === true, 'ok!=true');
    assert(Array.isArray(data.agents) && data.agents.includes('rival'), `agents=${JSON.stringify(data.agents)}`);
    assert(typeof data.hasKey === 'boolean', 'hasKey missing');
    return `${data.model}, key=${data.hasKey ? 'set' : 'missing'}, faults=${data.faultInjection}`;
  });

  await test('http', 'empty coach message returns 400', async () => {
    const { status, data } = await post('/api/agent', { message: '   ' });
    assert(status === 400, `status=${status}`);
    return data.error;
  });

  await test('http', 'oversized coach message returns 413', async () => {
    const { status } = await post('/api/agent', { message: 'x'.repeat(8001) });
    assert(status === 413, `status=${status}`);
    return '8001 chars rejected';
  });

  await test('http', 'GET on a POST route returns 405', async () => {
    const res = await fetch(`${BASE}/api/agent`);
    assert(res.status === 405, `status=${res.status}`);
    return '405';
  });

  await test('http', 'malformed JSON returns 400, not 500', async () => {
    const { status } = await post('/api/agent', null, '{"message": ');
    assert(status === 400, `status=${status}`);
    return '400';
  });

  await test('http', 'unknown /api route returns JSON 404', async () => {
    const res = await fetch(`${BASE}/api/nope`);
    assert(res.status === 404, `status=${res.status}`);
    return '404';
  });

  await test('http', 'empty rival message returns 400', async () => {
    const { status, data } = await post('/api/rival', { message: '' });
    assert(status === 400, `status=${status}`);
    return data.error;
  });

  await test('http', 'invalid artefact for review returns 400', async () => {
    const { status, data } = await post('/api/rival', { artefact: { kind: 'quiz', data: { questions: [] } } });
    assert(status === 400, `status=${status}`);
    return data.error;
  });

  console.log('\n== integration: API / tool failures and loop termination ==');

  await test('fault', 'coach API failure -> friendly 502, no key material', async () => {
    const { status, data } = await post('/api/agent', { message: 'hello', __fault: 'gemini' });
    assert(status === 502, `status=${status}`);
    assert(/unreachable|AI service/i.test(data.error || ''), `error=${data.error}`);
    assert(!/AIza/.test(JSON.stringify(data)), 'key leaked');
    return data.error.slice(0, 60);
  });

  await test('fault', 'rival API failure -> 200 with recovery template in tone', async () => {
    const { status, data } = await post('/api/rival', { message: 'hello there', __fault: 'gemini' });
    assert(status === 200, `status=${status}`);
    assert(data.fallback === true, 'fallback not set');
    assert(data.stopReason === 'recovery_template', `stopReason=${data.stopReason}`);
    assert(isValidTone(data.tone), `tone=${data.tone}`);
    assert(data.tone === 'positive', `recovery rule should force positive, got ${data.tone}`);
    return `tone=${data.tone}, template returned`;
  });

  await test('fault', 'coach loop terminates at the step limit', async () => {
    const { status, data } = await post('/api/agent', { message: 'loop me', __fault: 'loop' });
    assert(status === 200, `status=${status}`);
    assert(data.stopReason === 'max_steps', `stopReason=${data.stopReason}`);
    assert(data.trace.length <= agent.MAX_STEPS, `trace=${data.trace.length}`);
    return `${data.trace.length} steps then stopped`;
  });

  await test('fault', 'rival loop terminates at the step limit', async () => {
    const { status, data } = await post('/api/rival', { message: 'loop me too', __fault: 'loop' });
    assert(status === 200, `status=${status}`);
    assert(data.stopReason === 'max_steps', `stopReason=${data.stopReason}`);
    const ownSteps = data.trace.filter((t) => t.agent === 'rival').length;
    const handoffs = data.trace.filter((t) => t.tool === 'askCoach').length;
    const coachSteps = data.trace.filter((t) => t.agent === 'coach').length;
    assert(ownSteps <= 3, `rival steps=${ownSteps}`);
    assert(handoffs === ownSteps, 'every rival step should be a handoff');
    // each nested coach run must stop inside its own step budget
    assert(coachSteps <= handoffs * agent.MAX_STEPS, `nested coach steps=${coachSteps}`);
    return `${ownSteps} handoffs -> ${coachSteps} nested coach steps (budget ${
      handoffs * agent.MAX_STEPS
    }), all stopped`;
  });

  console.log('\n== integration: metrics ==');

  await test('metrics', 'GET /api/metrics returns an aggregated, sanitised snapshot', async () => {
    const { status, data } = await get('/api/metrics');
    assert(status === 200, `status=${status}`);
    assert(data.ok === true, 'ok!=true');
    assert(data.total > 0, 'server recorded no events');
    assert(typeof data.tones.positive === 'number', 'tones block missing');
    assert(data.bySituation && data.reviews, 'matrix/loop blocks missing');
    assert(!/AIza[0-9A-Za-z_-]{10,}/.test(JSON.stringify(data)), 'key leaked');
    return `${data.total} events, tones P${data.tones.positive}/N${data.tones.neutral}/M${data.tones.mean}`;
  });

  /* ---- the only live-model cases (kept deliberately small) ---- */

  if (!SKIP_LIVE) {
    console.log('\n== integration: live model calls ==');

    await test('live', 'coach generates a valid quiz from a real model run', async () => {
      const { status, data } = await post('/api/agent', {
        message: 'Quiz me 3 easy questions on the water cycle.',
      });
      assert(status === 200, `status=${status} ${data?.error || ''}`);
      assert(data.stopReason, 'stopReason missing');
      const quiz = data.results?.generateQuiz;
      assert(quiz, `no quiz in results: ${JSON.stringify(Object.keys(data.results || {}))}`);
      assert(quiz.questions.length >= 3, `questions=${quiz.questions.length}`);
      for (const q of quiz.questions) {
        assert(q.options.length === 4, `options=${q.options.length}`);
        assert(Number.isInteger(q.answer) && q.answer >= 0 && q.answer < q.options.length, 'bad answer index');
      }
      assert(data.trace.some((t) => t.tool === 'generateQuiz'), 'tool not traced');
      return `${quiz.questions.length} questions, stopReason=${data.stopReason}, ${data.latencyMs}ms`;
    });

    await test('live', 'rival replies in tone with policy metadata', async () => {
      const { status, data } = await post('/api/rival', { message: 'hello there' });
      assert(status === 200, `status=${status} ${data?.error || ''}`);
      assert(isValidTone(data.tone), `tone=${data.tone}`);
      assert(isValidSituation(data.situation), `situation=${data.situation}`);
      assert(data.rule && data.reasons?.length, 'missing rule/reasons');
      assert(data.stopReason, 'stopReason missing');
      assert(typeof data.latencyMs === 'number', 'latency missing');
      return `tone=${data.tone}, situation=${data.situation}, rule=${data.rule}, ${data.latencyMs}ms`;
    });

    await test('live', 'mood selector forces the rival tone (user-preference rule)', async () => {
      const { status, data } = await post('/api/rival', { message: 'say something', preference: 'sassy' });
      assert(status === 200, `status=${status} ${data?.error || ''}`);
      assert(data.tone === 'mean', `tone=${data.tone}`);
      assert(data.rule === 'user-preference', `rule=${data.rule}`);
      assert(data.signals?.preference === 'sassy', `preference=${data.signals?.preference}`);
      return 'sassy preference -> mean tone';
    });
  } else {
    console.log('\n(live model cases skipped with --live)');
  }
}

/* --------------------------- server control ------------------------- */

async function startServer() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      ALLOW_TEST_FAULTS: '1',
      METRICS_LOG: path.join(RESULTS, `server-metrics-${RUN_ID}.jsonl`),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => serverLog.push(String(d)));
  child.stderr.on('data', (d) => serverLog.push(String(d)));

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return child;
    } catch (_) {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  child.kill();
  throw new Error('server did not become healthy within 20s');
}

/* ------------------------------ reporting --------------------------- */

/** Redact anything key-shaped before writing to disk. */
function sanitise(text) {
  return String(text)
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/(x-goog-api-key["':\s]+)[^\s",}]+/gi, '$1[REDACTED]')
    .replace(/(GEMINI_API_KEY\s*[=:]\s*)\S+/gi, '$1[REDACTED]');
}

function writeReport(serverStopped) {
  const failed = cases.filter((c) => !c.ok);
  const payload = {
    runId: RUN_ID,
    startedAt: RUN_ID,
    node: process.version,
    model: agent.MODEL,
    total: cases.length,
    passed: cases.length - failed.length,
    failed: failed.length,
    serverStopped,
    cases,
  };

  const jsonPath = path.join(RESULTS, `run-${RUN_ID}.json`);
  writeFileSync(jsonPath, sanitise(JSON.stringify(payload, null, 2)), 'utf8');

  const lines = [
    `StudyBuddy test run ${RUN_ID}`,
    `node ${process.version} | model ${agent.MODEL} | faults enabled`,
    '',
    ...cases.map(
      (c) =>
        `${c.ok ? 'PASS' : 'FAIL'}  [${c.group}] ${c.name} (${c.ms}ms)${c.detail ? ' - ' + sanitise(c.detail) : ''}`
    ),
    '',
    `${cases.length - failed.length}/${cases.length} passed`,
  ];
  const logPath = path.join(RESULTS, `run-${RUN_ID}.log`);
  writeFileSync(logPath, sanitise(lines.join('\n')), 'utf8');

  if (serverLog.length) {
    writeFileSync(
      path.join(RESULTS, `server-${RUN_ID}.log`),
      sanitise(serverLog.join('')),
      'utf8'
    );
  }

  return { jsonPath, logPath, failed };
}

/* -------------------------------- main ------------------------------ */

let server = null;
try {
  await unitTests();

  if (!UNIT_ONLY) {
    console.log('\n== spawning test server (fault injection ON) ==');
    server = await startServer();
    console.log(`  server up on ${BASE}`);
    await integrationTests();
  }
} catch (err) {
  cases.push({ group: 'runner', name: 'suite aborted', ok: false, detail: err.message, ms: 0 });
  console.error(`\nSuite aborted: ${err.message}`);
} finally {
  if (server) server.kill();
}

const { failed } = writeReport(Boolean(server));
console.log(`\nResults written to ${path.relative(ROOT, path.join(RESULTS, `run-${RUN_ID}.json`))}`);
console.log(failed.length ? `${failed.length} test(s) FAILED` : 'All tests passed.');
process.exit(failed.length ? 1 : 0);
