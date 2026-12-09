/**
 * scripts/bench.mjs - model latency benchmark
 *
 * Times the model candidates used in the report's evaluation section:
 * one plain chat call and one JSON-schema call per model. Keeps the run
 * small (a handful of API calls) - do not loop this with an expensive key.
 *
 *   node scripts/bench.mjs
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadEnv() {
  try {
    const text = readFileSync(path.join(ROOT, '.env'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
    }
  } catch (_) {
    /* rely on the real environment */
  }
}
loadEnv();

const KEY = process.env.GEMINI_API_KEY;
if (!KEY || /^your_/i.test(KEY)) {
  console.error('No GEMINI_API_KEY configured - add it to .env first.');
  process.exit(1);
}

const MODELS = (process.argv[2] || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.8-flash').split(',');

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    topic: { type: 'STRING' },
    questions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          question: { type: 'STRING' },
          options: { type: 'ARRAY', items: { type: 'STRING' } },
          answer: { type: 'INTEGER' },
          explanation: { type: 'STRING' },
        },
        required: ['question', 'options', 'answer', 'explanation'],
      },
    },
  },
  required: ['topic', 'questions'],
};

async function timeCall(model, body) {
  const started = Date.now();
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
        body: JSON.stringify(body),
      }
    );
    const json = await res.json();
    const ms = Date.now() - started;
    if (!res.ok) return { ms, ok: false, note: `HTTP ${res.status}` };
    const text = (json.candidates?.[0]?.content?.parts || []).map((p) => p.text).join('');
    return { ms, ok: true, note: text.slice(0, 40) };
  } catch (err) {
    return { ms: Date.now() - started, ok: false, note: err.message };
  }
}

const rows = [];
for (const model of MODELS) {
  const chat = await timeCall(model, {
    contents: [{ role: 'user', parts: [{ text: 'Reply with one short sentence.' }] }],
  });
  const json = await timeCall(model, {
    contents: [{ role: 'user', parts: [{ text: 'Create a 3-question easy quiz on the water cycle.' }] }],
    generationConfig: {
      temperature: 0.7,
      responseMimeType: 'application/json',
      responseSchema: SCHEMA,
    },
  });
  rows.push({ model, chatMs: chat.ms, chatOk: chat.ok, jsonMs: json.ms, jsonOk: json.ok });
  console.log(
    `${model.padEnd(28)} chat ${String(chat.ms).padStart(6)} ms (${chat.ok ? 'ok' : chat.note})  ` +
      `json ${String(json.ms).padStart(6)} ms (${json.ok ? 'ok' : json.note})`
  );
}

console.log(`\nRun at ${new Date().toISOString()}`);
