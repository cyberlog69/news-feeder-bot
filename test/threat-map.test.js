require('./setup');

process.env.DEMO_MODE = 'false';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startDashboard } = require('../src/web-dashboard');

test('Threat map - returns no fabricated nodes when DEMO_MODE is off', async () => {
  const mockPipeline = {
    getStats: () => ({ totalSent: 0 }),
    getRecentArticles: () => [],
    config: { sources: [] },
    isRunning: false
  };

  const server = startDashboard(mockPipeline, 0);
  await new Promise((resolve) => server.on('listening', resolve));
  const port = server.address().port;

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/threat-map`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.nodes, []);

    // Public GET must not generate a podcast (TTS/paid provider side effect).
    const podcast = await fetch(`http://127.0.0.1:${port}/api/podcast/latest`);
    assert.equal(podcast.status, 404);
  } finally {
    server.close();
  }
});
