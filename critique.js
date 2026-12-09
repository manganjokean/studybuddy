/**
 * critique.js - deterministic artefact critique (pure, no API calls).
 *
 * The rival agent reviews the coach's output with a fixed checklist.
 * Because the checks are code, not model opinion:
 *   - the same artefact always produces the same findings (testable),
 *   - every revision cycle has a measurable, loggable stopping rule,
 *   - no API call is needed to decide WHETHER a revision is required
 *     (the model is only used to phrase the critique and to perform the
 *     revision itself).
 *
 * Finding severities:
 *   major - the artefact is broken or misleading; must be revised
 *   minor - quality issue; worth fixing but usable
 * clean  - no findings -> the revision loop may stop immediately
 */

/* ----------------------------- validators --------------------------- */

const isStr = (v) => typeof v === 'string' && v.trim().length > 0;
const wordCount = (s) => String(s).trim().split(/\s+/).filter(Boolean).length;

/** Clamp a question count the same way the generator does. */
function clampCount(n, min, max, fallback) {
  const v = Number.parseInt(n, 10);
  if (Number.isNaN(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

/**
 * Normalise an artefact payload coming from the client.
 * Returns { ok:true, artefact } or { ok:false, error }.
 * Accepts: { kind:'quiz'|'flashcards'|'explain', data } or a raw tool result.
 */
function normaliseArtefact(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: 'No artefact was supplied.' };
  }

  // Client sends { kind, data }; tolerate a bare tool result as well.
  const kind = payload.kind || inferKind(payload);
  const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;

  if (kind === 'quiz') {
    const questions = Array.isArray(data.questions) ? data.questions : [];
    if (!questions.length) return { ok: false, error: 'The quiz has no questions.' };
    return {
      ok: true,
      artefact: {
        kind: 'quiz',
        data: {
          topic: isStr(data.topic) ? data.topic : 'Quiz',
          difficulty: ['easy', 'medium', 'hard'].includes(data.difficulty) ? data.difficulty : undefined,
          questions: questions.slice(0, 20),
        },
      },
    };
  }

  if (kind === 'flashcards') {
    const cards = Array.isArray(data.cards) ? data.cards : [];
    if (!cards.length) return { ok: false, error: 'The deck has no cards.' };
    return {
      ok: true,
      artefact: {
        kind: 'flashcards',
        data: {
          topic: isStr(data.topic) ? data.topic : 'Flashcards',
          cards: cards.slice(0, 30),
        },
      },
    };
  }

  if (kind === 'explain') {
    const explanation =
      typeof data === 'string' ? data : isStr(data.explanation) ? data.explanation : '';
    if (!explanation.trim()) return { ok: false, error: 'The explanation is empty.' };
    return {
      ok: true,
      artefact: { kind: 'explain', data: { concept: data.concept || 'Concept', level: data.level || 'beginner', explanation } },
    };
  }

  return { ok: false, error: 'Unknown artefact type.' };
}

function inferKind(data) {
  if (Array.isArray(data.questions)) return 'quiz';
  if (Array.isArray(data.cards)) return 'flashcards';
  if (isStr(data.explanation)) return 'explain';
  return null;
}

/* ------------------------------ critique ---------------------------- */

function critiqueQuiz(data) {
  const findings = [];
  const questions = Array.isArray(data.questions) ? data.questions : [];

  if (!isStr(data.topic)) {
    findings.push({ id: 'no-topic', severity: 'minor', where: 'topic', message: 'The quiz has no title.' });
  }
  if (questions.length < 3) {
    findings.push({
      id: 'too-few',
      severity: 'minor',
      where: 'quiz',
      message: `Only ${questions.length} question(s) — a usable quiz needs at least 3.`,
    });
  }

  questions.forEach((q, i) => {
    const where = `q${i + 1}`;
    const opts = Array.isArray(q.options) ? q.options : [];

    if (!isStr(q.question)) {
      findings.push({ id: 'no-question-text', severity: 'major', where, message: `Question ${i + 1} has no text.` });
      return;
    }
    if (opts.length !== 4) {
      findings.push({
        id: 'option-count',
        severity: 'major',
        where,
        message: `Question ${i + 1} has ${opts.length} options instead of 4.`,
      });
    }
    if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer >= opts.length) {
      findings.push({
        id: 'bad-answer',
        severity: 'major',
        where,
        message: `Question ${i + 1} points at an option that does not exist.`,
      });
    }
    if (new Set(opts.map((o) => String(o).trim().toLowerCase())).size !== opts.length) {
      findings.push({ id: 'duplicate-options', severity: 'minor', where, message: `Question ${i + 1} repeats an option.` });
    }
    if (!isStr(q.explanation)) {
      findings.push({
        id: 'no-explanation',
        severity: 'minor',
        where,
        message: `Question ${i + 1} has no explanation for the correct answer.`,
      });
    }
  });

  return findings;
}

function critiqueFlashcards(data) {
  const findings = [];
  const cards = Array.isArray(data.cards) ? data.cards : [];

  if (!isStr(data.topic)) {
    findings.push({ id: 'no-topic', severity: 'minor', where: 'deck', message: 'The deck has no title.' });
  }
  if (cards.length < 3) {
    findings.push({ id: 'too-few', severity: 'minor', where: 'deck', message: `Only ${cards.length} card(s) — make at least 3.` });
  }

  const seen = new Set();
  cards.forEach((c, i) => {
    const where = `c${i + 1}`;
    if (!isStr(c.front)) {
      findings.push({ id: 'empty-front', severity: 'major', where, message: `Card ${i + 1} has an empty front.` });
    }
    if (!isStr(c.back)) {
      findings.push({ id: 'empty-back', severity: 'major', where, message: `Card ${i + 1} has an empty back.` });
    }
    const key = String(c.front || '').trim().toLowerCase();
    if (key && seen.has(key)) {
      findings.push({ id: 'duplicate-front', severity: 'minor', where, message: `Card ${i + 1} duplicates an earlier front.` });
    }
    seen.add(key);
    if (isStr(c.back) && wordCount(c.back) > 40) {
      findings.push({
        id: 'back-too-long',
        severity: 'minor',
        where,
        message: `Card ${i + 1} back is ${wordCount(c.back)} words (limit 40).`,
      });
    }
  });

  return findings;
}

function critiqueExplanation(data) {
  const findings = [];
  const text = typeof data === 'string' ? data : String(data.explanation || '');

  if (!text.trim()) {
    findings.push({ id: 'empty', severity: 'major', where: 'explanation', message: 'The explanation is empty.' });
    return findings;
  }

  const headings = (text.match(/^##\s+.+$/gm) || []).length;
  if (headings < 3) {
    findings.push({
      id: 'few-sections',
      severity: 'minor',
      where: 'explanation',
      message: `Only ${headings} "##" section(s) — the renderer expects at least 3.`,
    });
  }
  if (wordCount(text) > 400) {
    findings.push({
      id: 'too-long',
      severity: 'minor',
      where: 'explanation',
      message: `The explanation is ${wordCount(text)} words (limit 400).`,
    });
  }
  return findings;
}

/**
 * @param {{kind: string, data: object}} artefact normalised artefact
 * @returns {{findings: Array, severity: 'clean'|'minor'|'major', checked: number}}
 */
function critiqueArtefact(artefact) {
  const { kind, data } = artefact || {};
  const findings =
    kind === 'quiz'
      ? critiqueQuiz(data || {})
      : kind === 'flashcards'
        ? critiqueFlashcards(data || {})
        : kind === 'explain'
          ? critiqueExplanation(data || {})
          : [{ id: 'unknown', severity: 'major', where: 'artefact', message: 'Unknown artefact type.' }];

  const severity = findings.some((f) => f.severity === 'major')
    ? 'major'
    : findings.length
      ? 'minor'
      : 'clean';

  return { findings, severity, checked: CHECKLIST[kind] ? CHECKLIST[kind].length : 0 };
}

/** Human-readable checklist, shown in the report and the UI. */
const CHECKLIST = {
  quiz: [
    'title present',
    '>= 3 questions',
    'every question has text',
    'exactly 4 options per question',
    'answer index exists',
    'no duplicate options',
    'explanation present',
  ],
  flashcards: ['title present', '>= 3 cards', 'fronts non-empty', 'backs non-empty', 'no duplicate fronts', 'back <= 40 words'],
  explain: ['non-empty text', '>= 3 "##" sections', '<= 400 words'],
};

module.exports = { normaliseArtefact, critiqueArtefact, CHECKLIST, clampCount };
