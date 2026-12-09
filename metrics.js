/**
 * metrics.js - event log + aggregation for the rival tone metrics.
 *
 * Every rival turn and every revision cycle records ONE sanitised event:
 *   { ts, type, tone, situation, rule, reasons, preference, ... }
 *
 * Sanitisation rule: raw user text is NEVER stored - only the extracted
 * signals (situation, tone, rule, lengths, stop reasons). Events go to
 *   1. an in-memory ring buffer  -> GET /api/metrics + the in-app panel
 *   2. a JSONL file             -> retained logs for the report/tests
 *   3. stdout as "[metric] ..." -> Vercel function logs
 *
 * On Vercel the filesystem is read-only, so the file falls back to /tmp;
 * in-memory data is per-instance and resets on cold start (documented
 * limitation in the report).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_EVENTS = 1000;
const events = [];

/** Fields allowed in a stored event - everything else is dropped. */
const WHITELIST = [
  'ts',
  'type', // 'rival' | 'review'
  'tone',
  'situation',
  'rule',
  'reasons',
  'preference',
  'sentiment',
  'requestedTone',
  'chars',
  'ok',
  'fallback',
  'stopReason',
  'latencyMs',
  'rounds',
  'findings',
  'severity',
  'revised',
  'source', // 'chat' | 'review'
];

function sanitise(payload) {
  const out = {};
  for (const key of WHITELIST) {
    if (payload[key] !== undefined) out[key] = payload[key];
  }
  out.ts = out.ts || new Date().toISOString();
  return out;
}

function logFile() {
  if (process.env.METRICS_LOG) return process.env.METRICS_LOG;
  if (process.env.VERCEL) return path.join(os.tmpdir(), 'studybuddy-metrics.jsonl');
  return path.join(__dirname, 'logs', 'metrics.jsonl');
}

function appendLine(line) {
  try {
    const file = logFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${line}\n`, 'utf8');
  } catch (_) {
    // Read-only filesystem (Vercel) or disk error: the in-memory buffer
    // still works, so metrics are never lost from the API's point of view.
  }
}

/** Record one sanitised event. Returns the stored event. */
function record(payload) {
  const event = sanitise(payload);
  events.push(event);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  const line = JSON.stringify(event);
  appendLine(line);
  console.log(`[metric] ${line}`);
  return event;
}

function countBy(list, keyFn) {
  const map = {};
  for (const item of list) {
    const k = keyFn(item);
    if (k == null) continue;
    map[k] = (map[k] || 0) + 1;
  }
  return map;
}

/** Aggregated view used by GET /api/metrics and the in-app panel. */
function snapshot() {
  const rivals = events.filter((e) => e.type === 'rival');
  const reviews = events.filter((e) => e.type === 'review');

  const tones = countBy(rivals, (e) => e.tone);
  const totalTones = Object.values(tones).reduce((a, b) => a + b, 0);

  const bySituation = {};
  for (const e of rivals) {
    const s = e.situation || 'unknown';
    bySituation[s] = bySituation[s] || { positive: 0, neutral: 0, mean: 0, total: 0 };
    if (bySituation[s][e.tone] !== undefined) bySituation[s][e.tone] += 1;
    bySituation[s].total += 1;
  }

  const stopReasons = countBy(events, (e) => e.stopReason);
  const rules = countBy(rivals, (e) => e.rule);
  const preferences = countBy(rivals, (e) => e.preference);

  const reviewRounds = reviews.reduce((a, e) => a + (e.rounds || 0), 0);
  const revisions = reviews.reduce((a, e) => a + (e.revised || 0), 0);

  return {
    generatedAt: new Date().toISOString(),
    total: events.length,
    tones: {
      positive: tones.positive || 0,
      neutral: tones.neutral || 0,
      mean: tones.mean || 0,
      total: totalTones,
    },
    percentages: {
      positive: pct(tones.positive || 0, totalTones),
      neutral: pct(tones.neutral || 0, totalTones),
      mean: pct(tones.mean || 0, totalTones),
    },
    bySituation,
    rules,
    preferences,
    recovery: {
      fallbacks: events.filter((e) => e.fallback).length,
      failures: events.filter((e) => e.ok === false).length,
    },
    reviews: {
      count: reviews.length,
      rounds: reviewRounds,
      revisions,
      stopReasons: countBy(reviews, (e) => e.stopReason),
      avgRounds: reviews.length ? Number((reviewRounds / reviews.length).toFixed(2)) : 0,
    },
    stopReasons,
    recent: events.slice(-25),
  };
}

function pct(part, total) {
  if (!total) return 0;
  return Math.round((part / total) * 1000) / 10;
}

function reset() {
  events.length = 0;
}

module.exports = { record, snapshot, reset, logFile, MAX_EVENTS };
