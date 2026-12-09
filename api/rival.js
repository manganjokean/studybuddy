/**
 * Vercel serverless function: POST /api/rival
 *
 * Same handler the local Express server mounts (see server.js).
 *
 * Body:
 *   { message, history?, preference? }              -> rival chat turn
 *   { artefact, message?, preference? }             -> review/revision cycle
 *   { __fault: 'gemini'|'tool'|'loop' }             -> test-only failure
 *     injection, honoured only when ALLOW_TEST_FAULTS=1
 */

require('dotenv').config();

const { runRival, runReview } = require('../rival');
const { KEY_PRESENT } = require('../agent');
const { PREFERENCES } = require('../tone');

function safeBody(req) {
  try {
    return req.body;
  } catch (_) {
    return undefined;
  }
}

module.exports = async function rivalHandler(req, res) {
  if (req.method && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  const body = safeBody(req) || {};
  const { message, history, artefact } = body;

  const preference = PREFERENCES.includes(body.preference) ? body.preference : 'auto';
  const fault = typeof body.__fault === 'string' ? body.__fault.slice(0, 20) : undefined;

  if (!KEY_PRESENT) {
    return res.status(500).json({
      error:
        'The server is missing its GEMINI_API_KEY. Set it in your host environment (Vercel: Project -> Settings -> Environment Variables).',
    });
  }

  try {
    /* ---------------- review / revision cycle ---------------- */
    if (artefact !== undefined && artefact !== null) {
      const result = await runReview({ artefact, message, preference, fault });
      return res.status(200).json(result);
    }

    /* ---------------------- rival chat turn -------------------- */
    if (typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'Please provide a message.' });
    }
    if (message.length > 8000) {
      return res.status(413).json({ error: 'That input is too long (max 8000 characters).' });
    }

    const result = await runRival(message.trim(), Array.isArray(history) ? history : [], {
      preference,
      fault,
    });    return res.status(200).json(result);
  } catch (err) {
    console.error('[rival error]', err.message);
    return res
      .status(err.status || 500)
      .json({ error: err.message || 'The rival agent failed. Please retry.' });
  }
};
