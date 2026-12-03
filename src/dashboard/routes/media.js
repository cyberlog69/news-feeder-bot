// src/dashboard/routes/media.js
// Extracted route group for the dashboard dispatcher.

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('../../paths');

const CARD_DIR = path.join(DATA_DIR, 'cards');

/**
 * @param {object} ctx - { req, res, url, secureHeaders }
 * @returns {Promise<boolean>} true when a route was handled
 */
async function handleMediaRoutes({ req, res, url, secureHeaders }) {
    // ── Generated SVG alert cards ──────────────────────────────────────
    if (url.startsWith('/cards/')) {
      const name = url.slice('/cards/'.length);
      if (!/^card_[a-f0-9]{16}\.svg$/.test(name)) {
        res.writeHead(404, { 'Content-Type': 'text/plain', ...secureHeaders() });
        res.end('Not found');
        return true;
      }
      const cardPath = path.join(CARD_DIR, name);
      if (!fs.existsSync(cardPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain', ...secureHeaders() });
        res.end('Not found');
        return true;
      }
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
        ...secureHeaders({ 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" })
      });
      res.end(fs.readFileSync(cardPath));
      return true;
    }


  return false;
}

module.exports = { handleMediaRoutes };
