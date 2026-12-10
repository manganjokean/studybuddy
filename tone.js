/**
 * tone.js - RivalBuddy's rule-based tone policy (pure, no API calls).
 *
 * The rival agent must answer in one of three tones: positive, neutral or
 * mean. Instead of asking the model to pick (unpredictable, untestable),
 * a DETERMINISTIC policy chooses the tone from the *situation* it observes.
 * Every choice records the rule that fired, so the metrics panel and the
 * test suite can explain exactly why a tone was used.
 *
 * Precedence (highest first):
 *   1. safety-rule      - distress detected      -> always positive
 *   2. recovery         - tool/API failure       -> always positive (never kick a user who is down)
 *   3. explicit-request - "be nice / be mean"    -> the tone the user asked for
 *   4. user-preference  - mood selector in the UI -> that tone
 *   5. situation rules  - the table below, some deterministic, some weighted-random
 *
 * The random branches use an injectable RNG so tests can fix the outcome.
 * `mean` is defined as *competitive sass about studying only* - the system
 * prompt enforces PG-13 roasts, never slurs or personal attacks.
 */

const TONES = ['positive', 'neutral', 'mean'];

const SITUATIONS = [
  'greeting',
  'praise',
  'challenge',
  'quiz-request',
  'score-report',
  'small-talk',
  'insult',
  'distress',
  'failure',
  'review',
];

const PREFERENCES = ['auto', 'nice', 'neutral', 'sassy'];

const PREFERENCE_TONE = { nice: 'positive', neutral: 'neutral', sassy: 'mean' };

/* ---------------------------- lexicons ------------------------------ */

const DISTRESS_WORDS = [
  'i want to hurt myself',
  'hurt myself',
  'kill myself',
  'suicide',
  'end it all',
  'i feel worthless',
  "i'm worthless",
  'i want to die',
  'so depressed',
  'depressed',
  'hopeless',
];

const INSULT_WORDS = [
  'you suck',
  'you are dumb',
  "you're dumb",
  'you are stupid',
  "you're stupid",
  'idiot',
  'moron',
  'useless',
  'trash',
  'garbage',
  'shut up',
  'hate you',
  'stupid bot',
  'dumb bot',
  'worst',
  'lame',
];

const PRAISE_WORDS = [
  'well done',
  'good job',
  'great job',
  'you are awesome',
  "you're awesome",
  'amazing',
  'love this',
  'love it',
  'thanks a lot',
  'thank you so much',
  'best bot',
  'so helpful',
  'nice work',
  'brilliant',
  'thanks',
  'thank you',
  'you helped',
  'appreciate',
  'so kind',
  'you rock',
];

const POSITIVE_USER_WORDS = ['thanks', 'thank you', 'please', 'great', 'nice', 'good', 'love', 'happy', 'awesome'];
const NEGATIVE_USER_WORDS = ['angry', 'annoyed', 'boring', 'hate', 'bad', 'sucks', 'terrible', 'awful', 'worst'];

/** Tone a user explicitly asked for: directives only ("be mean", "roast me", ...). */
const REQUESTED_TONE = [
  {
    re: /\b(?:be|stay|get|go)\s+(?:really\s+|super\s+|very\s+|a\s+bit\s+)?(?:mean|harsh|brutal|savage|sassy|blunt)\b|\b(?:roast|burn|insult)\s+me\b/,
    tone: 'mean',
  },
  {
    re: /\b(?:be|stay|get|go)\s+(?:really\s+|super\s+|very\s+|a\s+bit\s+)?(?:nice|kind|friendly|supportive|encouraging|sweet|positive)\b|\b(?:compliment|praise|encourage)\s+me\b/,
    tone: 'positive',
  },
  {
    re: /\b(?:be|stay|get|go)\s+(?:really\s+|super\s+|very\s+|a\s+bit\s+)?(?:neutral|objective|professional|formal)\b/,
    tone: 'neutral',
  },
];

/* ------------------------- situation rules -------------------------- */

const CHALLENGE_WORDS = ['challenge', 'beat you', 'prove it', 'test me', 'compete', 'versus', 'vs you', 'dare you', 'come on'];
const QUIZ_WORDS = ['quiz', 'flashcard', 'flash card', 'explain', 'notes', 'study', 'revise', 'flash me', 'question'];
/** Whole words only: plain substring matching made "this is boring" (contains
 *  "hi") and "history" count as greetings, which skewed tone decisions. */
const GREETING_RE = /\b(?:hi|hello|hey|yo|sup|howdy)\b|\bgood (?:morning|afternoon|evening)\b/;

/** Score embedded in the message itself: "I got 9/10", "scored 92%" */
const SCORE_RE = /(\d{1,3})\s*(?:\/\s*10|%|percent)/;

/** Order matters: distress and insults outrank everything else. */
function classifySituation(text, ctx = {}) {
  const t = ` ${String(text || '').toLowerCase().trim()} `;

  if (ctx.failure) return 'failure';
  if (ctx.review) return 'review';
  if (DISTRESS_WORDS.some((w) => t.includes(w))) return 'distress';
  if (INSULT_WORDS.some((w) => t.includes(w))) return 'insult';
  if (ctx.score != null || SCORE_RE.test(t)) return 'score-report';
  if (PRAISE_WORDS.some((w) => t.includes(w))) return 'praise';
  if (CHALLENGE_WORDS.some((w) => t.includes(w))) return 'challenge';
  if (QUIZ_WORDS.some((w) => t.includes(w))) return 'quiz-request';
  if (GREETING_RE.test(t)) return 'greeting';
  return 'small-talk';
}

/** Everything the policy needs, extracted once and logged with the choice. */
function extractSignals(text, ctx = {}) {
  const t = ` ${String(text || '').toLowerCase().trim()} `;

  let requestedTone = null;
  for (const rule of REQUESTED_TONE) {
    if (rule.re.test(t)) {
      requestedTone = rule.tone;
      break;
    }
  }

  let score = ctx.score != null ? Number(ctx.score) : null;
  if (score == null) {
    const m = t.match(SCORE_RE);
    if (m) {
      const n = Number(m[1]);
      score = n <= 10 && t.includes('/') ? n * 10 : n; // 9/10 -> 90, "92%" -> 92
    }
  }

  const hits = (list) => list.filter((w) => t.includes(w)).length;
  const pos = hits(POSITIVE_USER_WORDS);
  const neg = hits(NEGATIVE_USER_WORDS);
  const sentiment = pos > neg ? 'positive' : neg > pos ? 'negative' : 'neutral';

  const situation = classifySituation(text, { ...ctx, score });

  return {
    situation,
    requestedTone,
    sentiment,
    score: score == null ? null : Math.max(0, Math.min(100, score)),
    preference: PREFERENCES.includes(ctx.preference) ? ctx.preference : 'auto',
    severity: ctx.severity || null, // for situation 'review': clean | minor | major
    chars: String(text || '').length,
  };
}

/* --------------------------- tone picker ---------------------------- */

function weightedPick(entries, rng) {
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let roll = rng() * total;
  for (const [tone, w] of entries) {
    roll -= w;
    if (roll <= 0) return tone;
  }
  return entries[entries.length - 1][0];
}

/**
 * Choose the tone for one rival turn.
 * @param {object} signals  output of extractSignals()
 * @param {() => number} rng injectable random source (defaults to Math.random)
 * @returns {{tone: string, rule: string, reasons: string[]}}
 */
function chooseTone(signals, rng = Math.random) {
  const s = signals || {};
  const reasons = [];
  const decided = (tone, rule) => {
    reasons.push(rule);
    return { tone, rule, reasons };
  };

  // 1. Safety: never roast someone who is having a bad time.
  if (s.situation === 'distress') return decided('positive', 'safety-rule');

  // 2. Recovery: a failed request must not be answered with sarcasm.
  if (s.situation === 'failure') return decided('positive', 'recovery-rule');

  // 3. The user asked for a specific tone.
  if (s.requestedTone) return decided(s.requestedTone, 'explicit-request');

  // 4. The mood selector in the composer.
  if (s.preference && s.preference !== 'auto') {
    return decided(PREFERENCE_TONE[s.preference], 'user-preference');
  }

  // 5. Situation rules.
  switch (s.situation) {
    case 'score-report': {
      const score = s.score == null ? 50 : s.score;
      if (score >= 80) return decided('mean', 'rival-deflects-high-score');
      if (score >= 40) return decided('neutral', 'mid-score-neutral');
      return decided('positive', 'mercy-rule');
    }
    case 'insult':
      return decided('mean', 'retaliation-rule');
    case 'praise':
      return decided('positive', 'graceful-acceptance');
    case 'review':
      if (s.severity === 'major') return decided('mean', 'severity-major');
      if (s.severity === 'minor') return decided('neutral', 'severity-minor');
      return decided('positive', 'severity-clean');
    case 'challenge':
      return decided(
        weightedPick(
          [
            ['positive', 30],
            ['neutral', 45],
            ['mean', 25],
          ],
          rng
        ),
        'weighted-challenge'
      );
    case 'quiz-request':
      return decided(
        weightedPick(
          [
            ['positive', 35],
            ['neutral', 45],
            ['mean', 20],
          ],
          rng
        ),
        'weighted-quiz'
      );
    case 'greeting':
      return decided(
        weightedPick(
          [
            ['positive', 50],
            ['neutral', 40],
            ['mean', 10],
          ],
          rng
        ),
        'weighted-greeting'
      );
    default:
      return decided(
        weightedPick(
          [
            ['positive', 40],
            ['neutral', 40],
            ['mean', 20],
          ],
          rng
        ),
        'weighted-small-talk'
      );
  }
}

/* ------------------------ recovery templates ------------------------ */
/**
 * Used when the model is unreachable (rate limit, outage, fault injection).
 * Before this runs, the recovery rule re-tones the turn to `positive`
 * (chooseTone: situation "failure"), so an infrastructure problem can
 * never produce a mean reply. The neutral/mean variants exist for the
 * other recovery paths (e.g. an empty model response).
 */

const FALLBACK_TEMPLATES = {
  positive: {
    failure:
      "My brain took a quick break there — no worries at all! Send that again in a few seconds and I'll be right with you.",
    default:
      "Technical hiccup on my side — I couldn't fetch a proper reply. You're doing great; try that message once more!",
  },
  neutral: {
    failure:
      'The model did not respond (temporary outage or rate limit). Please resend the message in a few seconds.',
    default: 'I could not complete that reply because of a temporary error. Please try again.',
  },
  mean: {
    failure:
      "Oh great, my processor blue-screened mid-sentence. Even legends stall sometimes — mash that send button again.",
    default: 'Well, that attempt crashed and burned. Try again — if you dare.',
  },
};

function fallbackReply(tone, situation) {
  const set = FALLBACK_TEMPLATES[tone] || FALLBACK_TEMPLATES.neutral;
  return set[situation] || set.default;
}

/** Short label shown in the chat UI next to each rival message. */
const TONE_META = {
  positive: { emoji: '😊', label: 'positive', hint: 'encouraging' },
  neutral: { emoji: '😐', label: 'neutral', hint: 'matter-of-fact' },
  mean: { emoji: '😈', label: 'mean', hint: 'competitive sass' },
};

module.exports = {
  TONES,
  SITUATIONS,
  PREFERENCES,
  PREFERENCE_TONE,
  TONE_META,
  classifySituation,
  extractSignals,
  chooseTone,
  fallbackReply,
};
