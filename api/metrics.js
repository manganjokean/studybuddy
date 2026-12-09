/**
 * Vercel serverless function: GET /api/metrics
 *
 * Aggregated, sanitised rival-tone metrics (tone distribution, situation x
 * tone matrix, revision-loop statistics, recovery counters). No raw user
 * text is ever returned - see metrics.js for the field whitelist.
 *
 * Also mounted by the local Express server.
 */

const metrics = require('../metrics');

module.exports = function metricsHandler(req, res) {
  if (req.method && !['GET', 'HEAD'].includes(req.method)) {
    return res.status(405).json({ error: 'Method not allowed. Use GET.' });
  }
  return res.status(200).json({ ok: true, ...metrics.snapshot() });
};
