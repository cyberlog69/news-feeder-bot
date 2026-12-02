// src/db.js
// Native SQLite database persistence layer using Node.js built-in node:sqlite.
// Manages deduplication history and AI summary cache with auto-migration from legacy JSON files.

const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const { DATA_DIR } = require('./paths');

const DB_PATH = path.join(DATA_DIR, 'newsbot.sqlite');

let db = null;

/** Demo/sample data is only allowed when explicitly requested. */
function isDemoMode() {
  return String(process.env.DEMO_MODE || '').toLowerCase() === 'true';
}

function initDb() {
  if (db) return db;

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(DB_PATH);

    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 5000;');

    // Create tables
    db.exec(`
      CREATE TABLE IF NOT EXISTS seen_articles (
        url TEXT PRIMARY KEY,
        title TEXT,
        source TEXT,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_seen_sent_at ON seen_articles(sent_at);

      CREATE TABLE IF NOT EXISTS summary_cache (
        url TEXT PRIMARY KEY,
        summary TEXT,
        created_at TEXT
      );

      CREATE TABLE IF NOT EXISTS threat_intel_cache (
        cve_id TEXT PRIMARY KEY,
        cvss REAL,
        severity TEXT,
        epss REAL,
        percentile REAL,
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS translation_cache (
        text_hash TEXT,
        target_lang TEXT,
        translation TEXT,
        created_at TEXT,
        PRIMARY KEY (text_hash, target_lang)
      );

      CREATE TABLE IF NOT EXISTS article_vectors (
        url TEXT PRIMARY KEY,
        title TEXT,
        summary TEXT,
        source TEXT,
        published_at TEXT,
        vector_json TEXT,
        created_at TEXT
      );

      CREATE TABLE IF NOT EXISTS cisa_kev_cache (
        cve_id TEXT PRIMARY KEY,
        vendor_project TEXT,
        product TEXT,
        vulnerability_name TEXT,
        date_added TEXT,
        required_action TEXT,
        due_date TEXT,
        known_ransomware_use INTEGER,
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS ransomware_victims (
        victim_id TEXT PRIMARY KEY,
        group_name TEXT,
        victim_name TEXT,
        country TEXT,
        sector TEXT,
        discovered_at TEXT,
        created_at TEXT
      );

      CREATE TABLE IF NOT EXISTS subscriptions (
        target_id TEXT,
        platform TEXT,
        topics TEXT,
        created_at TEXT,
        updated_at TEXT,
        PRIMARY KEY (target_id, platform)
      );

      CREATE TABLE IF NOT EXISTS detection_rules_cache (
        cve_id TEXT PRIMARY KEY,
        sigma_yaml TEXT,
        yara_rule TEXT,
        created_at TEXT
      );

      CREATE TABLE IF NOT EXISTS cve_pocs (
        cve_id TEXT PRIMARY KEY,
        poc_url TEXT,
        source TEXT,
        discovered_at TEXT
      );

      CREATE TABLE IF NOT EXISTS tech_watchlist (
        keyword TEXT PRIMARY KEY,
        category TEXT,
        added_by TEXT,
        created_at TEXT
      );

      CREATE TABLE IF NOT EXISTS runtime_state (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        email TEXT NOT NULL COLLATE NOCASE UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'analyst',
        active INTEGER NOT NULL DEFAULT 1,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until TEXT,
        created_at TEXT,
        updated_at TEXT,
        last_login_at TEXT
      );

      CREATE TABLE IF NOT EXISTS podcast_episodes (
        episode_id TEXT PRIMARY KEY,
        title TEXT,
        audio_url TEXT,
        script TEXT,
        duration TEXT,
        created_at TEXT
      );

      CREATE TABLE IF NOT EXISTS exposed_ips (
        ip TEXT PRIMARY KEY,
        source TEXT,
        country TEXT,
        country_code TEXT,
        city TEXT,
        org TEXT,
        timezone TEXT,
        ports_json TEXT,
        services_json TEXT,
        cves_json TEXT,
        tags_json TEXT,
        hostnames_json TEXT,
        vulns_json TEXT,
        is_noise INTEGER DEFAULT 0,
        is_riot INTEGER DEFAULT 0,
        gn_class TEXT,
        gn_name TEXT,
        risk_score REAL DEFAULT 0,
        first_seen TEXT,
        last_seen TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_exposed_ips_country ON exposed_ips(country_code);
      CREATE INDEX IF NOT EXISTS idx_exposed_ips_risk ON exposed_ips(risk_score DESC);
      CREATE INDEX IF NOT EXISTS idx_exposed_ips_last_seen ON exposed_ips(last_seen DESC);

      CREATE TABLE IF NOT EXISTS exposed_ips_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ip TEXT NOT NULL,
        source TEXT,
        country_code TEXT,
        risk_score REAL,
        services_json TEXT,
        discovered_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_exposed_ips_log_date ON exposed_ips_log(discovered_at DESC);
    `);

    // Migrate legacy JSON files if they exist
    migrateLegacyJson(db);

    // Demo data is opt-in only. Auto-seeding realistic-looking IPs into a
    // production database would present fabricated intelligence as real.
    if (isDemoMode()) {
      try {
        seedSampleExposedIps(db);
      } catch {
        // Non-fatal if module loading during migration
      }
    }

    logger.info(`SQLite database initialized at: ${DB_PATH}`);
    return db;
  } catch (err) {
    logger.error(`SQLite database init failed: ${err.message}`);
    throw err;
  }
}

function migrateLegacyJson(database) {
  const seenJsonPath = path.join(DATA_DIR, 'seen_articles.json');
  const cacheJsonPath = path.join(DATA_DIR, 'summary_cache.json');

  // 1. Migrate seen_articles.json
  if (fs.existsSync(seenJsonPath)) {
    try {
      const raw = fs.readFileSync(seenJsonPath, 'utf-8');
      const data = JSON.parse(raw);
      const articles = Array.isArray(data.articles) ? data.articles : [];

      if (articles.length > 0) {
        const stmt = database.prepare(`
          INSERT OR IGNORE INTO seen_articles (url, title, source, sent_at)
          VALUES (?, ?, ?, ?)
        `);

        let count = 0;
        for (const a of articles) {
          if (a.url) {
            stmt.run(a.url, a.title || '', a.source || '', a.sentAt || new Date().toISOString());
            count++;
          }
        }
        logger.success(`Migrated ${count} articles from seen_articles.json into SQLite`);
      }
      fs.renameSync(seenJsonPath, `${seenJsonPath}.migrated`);
    } catch (err) {
      logger.warn(`Could not migrate seen_articles.json: ${err.message}`);
    }
  }

  // 2. Migrate summary_cache.json
  if (fs.existsSync(cacheJsonPath)) {
    try {
      const raw = fs.readFileSync(cacheJsonPath, 'utf-8');
      const data = JSON.parse(raw);

      if (data && typeof data === 'object') {
        const stmt = database.prepare(`
          INSERT OR IGNORE INTO summary_cache (url, summary, created_at)
          VALUES (?, ?, ?)
        `);

        let count = 0;
        const now = new Date().toISOString();
        for (const [url, summary] of Object.entries(data)) {
          if (url && summary) {
            stmt.run(url, summary, now);
            count++;
          }
        }
        logger.success(`Migrated ${count} cached summaries from summary_cache.json into SQLite`);
      }
      fs.renameSync(cacheJsonPath, `${cacheJsonPath}.migrated`);
    } catch (err) {
      logger.warn(`Could not migrate summary_cache.json: ${err.message}`);
    }
  }
}

// ── Seen Articles API ─────────────────────────────────────────────────────────

function isUrlSeen(url) {
  const database = initDb();
  const stmt = database.prepare('SELECT 1 FROM seen_articles WHERE url = ? LIMIT 1');
  const row = stmt.get(url);
  return Boolean(row);
}

function markUrlSeen(url, title = '', source = '') {
  const database = initDb();
  const stmt = database.prepare(`
    INSERT OR REPLACE INTO seen_articles (url, title, source, sent_at)
    VALUES (?, ?, ?, ?)
  `);
  stmt.run(url, title, source, new Date().toISOString());
}

function getSeenArticles(limit = 50) {
  const database = initDb();
  const stmt = database.prepare(`
    SELECT url, title, source, sent_at as sentAt
    FROM seen_articles
    ORDER BY sent_at DESC
    LIMIT ?
  `);
  return stmt.all(limit);
}

function searchSeenArticles(keyword, limit = 10) {
  const database = initDb();
  const stmt = database.prepare(`
    SELECT url, title, source, sent_at as sentAt
    FROM seen_articles
    WHERE title LIKE ? OR source LIKE ?
    ORDER BY sent_at DESC
    LIMIT ?
  `);
  const pattern = `%${keyword}%`;
  return stmt.all(pattern, pattern, limit);
}

function getTotalSeenCount() {
  const database = initDb();
  const stmt = database.prepare('SELECT COUNT(*) as count FROM seen_articles');
  const row = stmt.get();
  return row ? row.count : 0;
}

// ── Article Archive API ─────────────────────────────────────────────────────────

/**
 * Paginated article archive for the dashboard's History tab.
 * @param {number} [limit=50]
 * @param {number} [offset=0]
 * @returns {Array<object>}
 */
function getArticleArchive(limit = 50, offset = 0) {
  const database = initDb();
  const stmt = database.prepare(`
    SELECT url, title, source, sent_at as sentAt
    FROM seen_articles
    ORDER BY sent_at DESC
    LIMIT ? OFFSET ?
  `);
  return stmt.all(limit, offset);
}

/**
 * Search the article archive by keyword (title/source) with pagination.
 * @param {string} keyword
 * @param {number} [limit=20]
 * @param {number} [offset=0]
 * @returns {{ results: Array<object>, total: number }}
 */
function searchArticleArchive(keyword, limit = 20, offset = 0) {
  const database = initDb();
  const pattern = `%${keyword}%`;

  const total = database.prepare(
    'SELECT COUNT(*) as count FROM seen_articles WHERE title LIKE ? OR source LIKE ?'
  ).get(pattern, pattern).count;

  const results = database.prepare(`
    SELECT url, title, source, sent_at as sentAt
    FROM seen_articles
    WHERE title LIKE ? OR source LIKE ?
    ORDER BY sent_at DESC
    LIMIT ? OFFSET ?
  `).all(pattern, pattern, limit, offset);

  return { results, total };
}

/**
 * Trend analytics for the dashboard's Analytics tab.
 * @param {number} [days=14] - Window in days
 * @returns {object} { total, bySource: [{source, count}], byDay: [{date, count}] }
 */
function getArticleTrends(days = 14) {
  const database = initDb();
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  const totalRow = database.prepare('SELECT COUNT(*) as count FROM seen_articles').get();

  const bySource = database.prepare(`
    SELECT source, COUNT(*) as count
    FROM seen_articles
    WHERE sent_at >= ?
    GROUP BY source
    ORDER BY count DESC
  `).all(cutoff);

  // Fill every day in the window so charts have contiguous points
  const byDayRows = database.prepare(`
    SELECT substr(sent_at, 1, 10) as date, COUNT(*) as count
    FROM seen_articles
    WHERE sent_at >= ?
    GROUP BY substr(sent_at, 1, 10)
    ORDER BY date ASC
  `).all(cutoff);

  const byDayMap = new Map(byDayRows.map((r) => [r.date, r.count]));
  const byDay = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 24 * 60 * 60 * 1000);
    const key = d.toISOString().slice(0, 10);
    byDay.push({ date: key, count: byDayMap.get(key) || 0 });
  }

  return { total: totalRow.count, days, bySource, byDay };
}

// ── Summary Cache API ─────────────────────────────────────────────────────────

function getCachedSummary(url) {
  if (!url) return null;
  const database = initDb();
  const stmt = database.prepare('SELECT summary FROM summary_cache WHERE url = ? LIMIT 1');
  const row = stmt.get(url);
  return row ? row.summary : null;
}

function setCachedSummary(url, summary) {
  if (!url || !summary) return;
  const database = initDb();
  const stmt = database.prepare(`
    INSERT OR REPLACE INTO summary_cache (url, summary, created_at)
    VALUES (?, ?, ?)
  `);
  stmt.run(url, summary, new Date().toISOString());
}

// ── Threat Intel Cache API ────────────────────────────────────────────────────

function getCveCache(cveId) {
  if (!cveId) return null;
  const database = initDb();
  const stmt = database.prepare('SELECT cve_id as cveId, cvss, severity, epss, percentile FROM threat_intel_cache WHERE cve_id = ? LIMIT 1');
  return stmt.get(cveId) || null;
}

function setCveCache(cveId, data) {
  if (!cveId || !data) return;
  const database = initDb();
  const stmt = database.prepare(`
    INSERT OR REPLACE INTO threat_intel_cache (cve_id, cvss, severity, epss, percentile, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  stmt.run(cveId, data.cvss || null, data.severity || null, data.epss || null, data.percentile || null, new Date().toISOString());
}

// ── Translation Cache API ────────────────────────────────────────────────────

const crypto = require('crypto');

function hashText(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

function getCachedTranslation(text, targetLang) {
  if (!text || !targetLang) return null;
  const database = initDb();
  const h = hashText(text);
  const stmt = database.prepare('SELECT translation FROM translation_cache WHERE text_hash = ? AND target_lang = ? LIMIT 1');
  const row = stmt.get(h, String(targetLang).toLowerCase().trim());
  return row ? row.translation : null;
}

function setCachedTranslation(text, targetLang, translation) {
  if (!text || !targetLang || !translation) return;
  const database = initDb();
  const h = hashText(text);
  const stmt = database.prepare(`
    INSERT OR REPLACE INTO translation_cache (text_hash, target_lang, translation, created_at)
    VALUES (?, ?, ?, ?)
  `);
  stmt.run(h, String(targetLang).toLowerCase().trim(), translation, new Date().toISOString());
}

// ── Vector RAG Storage API ───────────────────────────────────────────────────

function saveArticleVector(url, title, summary, source, publishedAt, vectorJson) {
  if (!url || !title) return;
  const database = initDb();
  const stmt = database.prepare(`
    INSERT OR REPLACE INTO article_vectors (url, title, summary, source, published_at, vector_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(url, title, summary || '', source || '', publishedAt || new Date().toISOString(), vectorJson || '{}', new Date().toISOString());
}

function getAllArticleVectors(limit = 100) {
  const database = initDb();
  const stmt = database.prepare(`
    SELECT url, title, summary, source, published_at as publishedAt, vector_json as vectorJson
    FROM article_vectors
    ORDER BY created_at DESC
    LIMIT ?
  `);
  return stmt.all(limit);
}

// ── CISA KEV & Ransomware Storage API ─────────────────────────────────────────

function getCisaKev(cveId) {
  if (!cveId) return null;
  const database = initDb();
  const stmt = database.prepare(`
    SELECT cve_id as cveId, vendor_project as vendorProject, product,
           vulnerability_name as vulnerabilityName, date_added as dateAdded,
           required_action as requiredAction, due_date as dueDate,
           known_ransomware_use as knownRansomwareUse
    FROM cisa_kev_cache
    WHERE cve_id = ?
  `);
  const row = stmt.get(cveId.toUpperCase().trim());
  if (!row) return null;
  return {
    ...row,
    knownRansomwareUse: Boolean(row.knownRansomwareUse)
  };
}

function setCisaKev(cveId, kevData) {
  if (!cveId || !kevData) return;
  const database = initDb();
  const stmt = database.prepare(`
    INSERT OR REPLACE INTO cisa_kev_cache (
      cve_id, vendor_project, product, vulnerability_name,
      date_added, required_action, due_date, known_ransomware_use, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    cveId.toUpperCase().trim(),
    kevData.vendorProject || '',
    kevData.product || '',
    kevData.vulnerabilityName || '',
    kevData.dateAdded || '',
    kevData.requiredAction || '',
    kevData.dueDate || '',
    kevData.knownRansomwareUse ? 1 : 0,
    new Date().toISOString()
  );
}

function isRansomwareVictimSeen(victimId) {
  if (!victimId) return false;
  const database = initDb();
  const stmt = database.prepare(`SELECT 1 FROM ransomware_victims WHERE victim_id = ?`);
  return Boolean(stmt.get(victimId));
}

function markRansomwareVictimSeen(victimId, groupName, victimName, country, sector, discoveredAt) {
  if (!victimId || !groupName) return;
  const database = initDb();
  const stmt = database.prepare(`
    INSERT OR REPLACE INTO ransomware_victims (
      victim_id, group_name, victim_name, country, sector, discovered_at, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    victimId,
    groupName,
    victimName || '',
    country || '',
    sector || '',
    discoveredAt || new Date().toISOString(),
    new Date().toISOString()
  );
}

// ── Subscriptions Storage API ─────────────────────────────────────────────────

function saveSubscription(targetId, platform, topics) {
  if (!targetId || !platform) return;
  const database = initDb();
  const stmt = database.prepare(`
    INSERT OR REPLACE INTO subscriptions (target_id, platform, topics, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const now = new Date().toISOString();
  stmt.run(String(targetId).trim(), String(platform).toLowerCase().trim(), String(topics || 'all').trim(), now, now);
}

function getSubscription(targetId, platform) {
  if (!targetId || !platform) return null;
  const database = initDb();
  const stmt = database.prepare(`
    SELECT target_id as targetId, platform, topics, created_at as createdAt, updated_at as updatedAt
    FROM subscriptions
    WHERE target_id = ? AND platform = ?
  `);
  const row = stmt.get(String(targetId).trim(), String(platform).toLowerCase().trim());
  return row || null;
}

function getAllSubscriptions() {
  const database = initDb();
  const stmt = database.prepare(`
    SELECT target_id as targetId, platform, topics, created_at as createdAt, updated_at as updatedAt
    FROM subscriptions
    ORDER BY updated_at DESC
  `);
  return stmt.all();
}

function deleteSubscription(targetId, platform) {
  if (!targetId || !platform) return;
  const database = initDb();
  const stmt = database.prepare(`
    DELETE FROM subscriptions WHERE target_id = ? AND platform = ?
  `);
  stmt.run(String(targetId).trim(), String(platform).toLowerCase().trim());
}

// ── Detection Rules Storage API ───────────────────────────────────────────────

function getCachedDetectionRule(cveId) {
  if (!cveId) return null;
  const database = initDb();
  const stmt = database.prepare(`
    SELECT cve_id as cveId, sigma_yaml as sigmaYaml, yara_rule as yaraRule, created_at as createdAt
    FROM detection_rules_cache
    WHERE cve_id = ?
  `);
  const row = stmt.get(String(cveId).toUpperCase().trim());
  return row || null;
}

function setCachedDetectionRule(cveId, sigmaYaml, yaraRule) {
  if (!cveId) return;
  const database = initDb();
  const stmt = database.prepare(`
    INSERT OR REPLACE INTO detection_rules_cache (cve_id, sigma_yaml, yara_rule, created_at)
    VALUES (?, ?, ?, ?)
  `);
  stmt.run(String(cveId).toUpperCase().trim(), sigmaYaml || '', yaraRule || '', new Date().toISOString());
}

function getAllDetectionRules(limit = 50) {
  const database = initDb();
  const stmt = database.prepare(`
    SELECT cve_id as cveId, sigma_yaml as sigmaYaml, yara_rule as yaraRule, created_at as createdAt
    FROM detection_rules_cache
    ORDER BY created_at DESC
    LIMIT ?
  `);
  return stmt.all(limit);
}

// ── CVE Exploit PoC Storage API ───────────────────────────────────────────────

function getCvePoc(cveId) {
  if (!cveId) return null;
  const database = initDb();
  const stmt = database.prepare(`
    SELECT cve_id as cveId, poc_url as pocUrl, source, discovered_at as discoveredAt
    FROM cve_pocs
    WHERE cve_id = ?
  `);
  const row = stmt.get(String(cveId).toUpperCase().trim());
  return row || null;
}

function setCvePoc(cveId, pocUrl, source = 'GitHub') {
  if (!cveId || !pocUrl) return;
  const database = initDb();
  const stmt = database.prepare(`
    INSERT OR REPLACE INTO cve_pocs (cve_id, poc_url, source, discovered_at)
    VALUES (?, ?, ?, ?)
  `);
  stmt.run(String(cveId).toUpperCase().trim(), String(pocUrl).trim(), String(source).trim(), new Date().toISOString());
}

function getAllCvePocs(limit = 50) {
  const database = initDb();
  const stmt = database.prepare(`
    SELECT cve_id as cveId, poc_url as pocUrl, source, discovered_at as discoveredAt
    FROM cve_pocs
    ORDER BY discovered_at DESC
    LIMIT ?
  `);
  return stmt.all(limit);
}

// ── Technology Watchlist Storage API ──────────────────────────────────────────

function getWatchlist() {
  const database = initDb();
  const stmt = database.prepare(`
    SELECT keyword, category, added_by as addedBy, created_at as createdAt
    FROM tech_watchlist
    ORDER BY created_at DESC
  `);
  return stmt.all();
}

function addWatchlistKeyword(keyword, category = 'General', addedBy = 'admin') {
  if (!keyword) return;
  const database = initDb();
  const stmt = database.prepare(`
    INSERT OR REPLACE INTO tech_watchlist (keyword, category, added_by, created_at)
    VALUES (?, ?, ?, ?)
  `);
  stmt.run(String(keyword).toLowerCase().trim(), String(category).trim(), String(addedBy).trim(), new Date().toISOString());
}

function removeWatchlistKeyword(keyword) {
  if (!keyword) return;
  const database = initDb();
  const stmt = database.prepare(`
    DELETE FROM tech_watchlist WHERE keyword = ?
  `);
  stmt.run(String(keyword).toLowerCase().trim());
}

// ── User Accounts ─────────────────────────────────────────────────────────────

function hasUsers() {
  const database = initDb();
  return Number(database.prepare('SELECT COUNT(*) as c FROM users').get()?.c || 0) > 0;
}

function getUserByIdentifier(identifier) {
  const key = String(identifier || '').trim();
  if (!key) return null;
  const database = initDb();
  return database.prepare(
    'SELECT * FROM users WHERE username = ? OR email = ? LIMIT 1'
  ).get(key, key) || null;
}

function getUserById(id) {
  const database = initDb();
  const row = database.prepare(
    `SELECT id, username, email, role, active, failed_attempts as failedAttempts,
            locked_until as lockedUntil, created_at as createdAt,
            updated_at as updatedAt, last_login_at as lastLoginAt
     FROM users WHERE id = ?`
  ).get(Number(id));
  return row || null;
}

function listUsers() {
  const database = initDb();
  return database.prepare(
    `SELECT id, username, email, role, active, failed_attempts as failedAttempts,
            locked_until as lockedUntil, created_at as createdAt,
            updated_at as updatedAt, last_login_at as lastLoginAt
     FROM users ORDER BY created_at ASC`
  ).all();
}

function createUserRecord({ username, email, passwordHash, role = 'analyst' }) {
  const database = initDb();
  const now = new Date().toISOString();
  const result = database.prepare(
    `INSERT INTO users (username, email, password_hash, role, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`
  ).run(
    String(username).trim(),
    String(email).trim(),
    String(passwordHash),
    String(role),
    now,
    now
  );
  return Number(result.lastInsertRowid);
}

function updateUserRole(id, role) {
  const database = initDb();
  return database.prepare(
    'UPDATE users SET role = ?, updated_at = ? WHERE id = ?'
  ).run(String(role), new Date().toISOString(), Number(id)).changes;
}

function setUserActive(id, active) {
  const database = initDb();
  return database.prepare(
    'UPDATE users SET active = ?, updated_at = ? WHERE id = ?'
  ).run(active ? 1 : 0, new Date().toISOString(), Number(id)).changes;
}

function setUserPasswordHash(id, passwordHash) {
  const database = initDb();
  return database.prepare(
    'UPDATE users SET password_hash = ?, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?'
  ).run(String(passwordHash), new Date().toISOString(), Number(id)).changes;
}

function deleteUserRecord(id) {
  const database = initDb();
  return database.prepare('DELETE FROM users WHERE id = ?').run(Number(id)).changes;
}

function recordLoginSuccess(id) {
  const database = initDb();
  const now = new Date().toISOString();
  database.prepare(
    `UPDATE users
     SET failed_attempts = 0, locked_until = NULL, last_login_at = ?, updated_at = ?
     WHERE id = ?`
  ).run(now, now, Number(id));
}

function recordLoginFailure(id, failedAttempts, lockedUntil = null) {
  const database = initDb();
  database.prepare(
    `UPDATE users
     SET failed_attempts = ?, locked_until = ?, updated_at = ?
     WHERE id = ?`
  ).run(Number(failedAttempts), lockedUntil, new Date().toISOString(), Number(id));
}

function countActiveAdmins() {
  const database = initDb();
  return Number(database.prepare(
    "SELECT COUNT(*) as c FROM users WHERE role = 'admin' AND active = 1"
  ).get()?.c || 0);
}

// ── Runtime State (survives restarts) ─────────────────────────────────────────

function getRuntimeState(key) {
  if (!key) return null;
  const database = initDb();
  const row = database.prepare('SELECT value FROM runtime_state WHERE key = ?').get(String(key));
  return row ? row.value : null;
}

function setRuntimeState(key, value) {
  if (!key) return;
  const database = initDb();
  database.prepare(`
    INSERT OR REPLACE INTO runtime_state (key, value, updated_at)
    VALUES (?, ?, ?)
  `).run(String(key), String(value ?? ''), new Date().toISOString());
}

function deleteRuntimeState(key) {
  if (!key) return;
  const database = initDb();
  database.prepare('DELETE FROM runtime_state WHERE key = ?').run(String(key));
}

// ── Podcast Episodes Storage API ──────────────────────────────────────────────

function savePodcastEpisode(episodeId, title, audioUrl, script, duration = '2m') {
  if (!episodeId || !title) return;
  const database = initDb();
  const stmt = database.prepare(`
    INSERT OR REPLACE INTO podcast_episodes (episode_id, title, audio_url, script, duration, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  stmt.run(String(episodeId).trim(), String(title).trim(), audioUrl || '', script || '', duration || '2m', new Date().toISOString());
}

function getLatestPodcastEpisode() {
  const database = initDb();
  const stmt = database.prepare(`
    SELECT episode_id as episodeId, title, audio_url as audioUrl, script, duration, created_at as createdAt
    FROM podcast_episodes
    ORDER BY created_at DESC
    LIMIT 1
  `);
  return stmt.get() || null;
}

function getAllPodcastEpisodes(limit = 20) {
  const database = initDb();
  const stmt = database.prepare(`
    SELECT episode_id as episodeId, title, audio_url as audioUrl, script, duration, created_at as createdAt
    FROM podcast_episodes
    ORDER BY created_at DESC
    LIMIT ?
  `);
  return stmt.all(limit);
}

// ── Exposed IPs Storage API ───────────────────────────────────────────────────

/**
 * Deserialise JSON columns on an exposed_ips row into proper arrays.
 * @param {object} row - raw SQLite row
 * @returns {object}
 */
function parseExposedIpRow(row) {
  if (!row) return null;
  return {
    ip:          row.ip,
    source:      row.source      || '',
    country:     row.country     || '',
    countryCode: row.country_code || '',
    city:        row.city        || '',
    org:         row.org         || '',
    timezone:    row.timezone    || '',
    ports:       JSON.parse(row.ports_json    || '[]'),
    services:    JSON.parse(row.services_json || '[]'),
    cves:        JSON.parse(row.cves_json     || '[]'),
    tags:        JSON.parse(row.tags_json     || '[]'),
    hostnames:   JSON.parse(row.hostnames_json || '[]'),
    vulns:       JSON.parse(row.vulns_json    || '[]'),
    isNoise:     Boolean(row.is_noise),
    isRiot:      Boolean(row.is_riot),
    gnClass:     row.gn_class   || 'unknown',
    gnName:      row.gn_name    || '',
    riskScore:   row.risk_score || 0,
    firstSeen:   row.first_seen || '',
    lastSeen:    row.last_seen  || ''
  };
}

/**
 * Seed sample exposed IPs into SQLite if table is empty, or forced.
 * @param {object} [database] - database instance
 * @returns {number} count of seeded records
 */
function seedSampleExposedIps(database = null) {
  if (!isDemoMode()) return 0;

  const db = database || initDb();
  try {
    const count = db.prepare('SELECT COUNT(*) as c FROM exposed_ips').get()?.c || 0;
    if (count > 0) return 0;

    const { SAMPLE_EXPOSED_IPS } = require('./exposed-ip-scanner');
    if (!SAMPLE_EXPOSED_IPS || !SAMPLE_EXPOSED_IPS.length) return 0;

    const insert = db.prepare(`
      INSERT OR REPLACE INTO exposed_ips (
        ip, source, country, country_code, city, org, timezone,
        ports_json, services_json, cves_json, tags_json, hostnames_json, vulns_json,
        is_noise, is_riot, gn_class, gn_name, risk_score, first_seen, last_seen
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);

    let inserted = 0;
    const logInsert = db.prepare(`
      INSERT INTO exposed_ips_log (ip, source, country_code, risk_score, services_json, discovered_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    for (const record of SAMPLE_EXPOSED_IPS) {
      insert.run(
        record.ip,
        record.source || 'Seed',
        record.country || '',
        record.countryCode || '',
        record.city || '',
        record.org || '',
        record.timezone || '',
        JSON.stringify(record.ports    || []),
        JSON.stringify(record.services || []),
        JSON.stringify(record.cves     || []),
        JSON.stringify(record.tags     || []),
        JSON.stringify(record.hostnames || []),
        JSON.stringify(record.vulns    || []),
        record.isNoise  ? 1 : 0,
        record.isRiot   ? 1 : 0,
        record.gnClass  || 'unknown',
        record.gnName   || '',
        record.riskScore || 0,
        record.firstSeen || new Date().toISOString(),
        record.lastSeen  || new Date().toISOString()
      );

      try {
        logInsert.run(
          record.ip,
          record.source || 'Seed',
          record.countryCode || '',
          record.riskScore || 0,
          JSON.stringify(record.services || []),
          record.firstSeen || new Date().toISOString()
        );
      } catch { /* optional audit log */ }

      inserted++;
    }
    return inserted;
  } catch (err) {
    logger.warn(`[ExposedIP] Sample seed failed: ${err.message}`);
    return 0;
  }
}

/**
 * Retrieve exposed IPs, with optional monthly filtering, country scoping, and sorting.
 * @param {number} [limit=100]
 * @param {string|object} [filterOptions=null] - ISO-2 string (e.g. 'IN') OR { countryCode, month, sortBy }
 * @returns {object[]}
 */
function getExposedIps(limit = 100, filterOptions = null, _retried = false) {
  const database = initDb();
  const opts = typeof filterOptions === 'string'
    ? { countryCode: filterOptions }
    : (filterOptions || {});

  const countryCode = (opts.countryCode || opts.country || '').toUpperCase().trim() || null;
  const month = (opts.month || '').trim() || null;
  const sortBy = opts.sortBy || opts.sort || 'risk_desc';

  const whereParts = [];
  const params = [];

  if (countryCode) {
    whereParts.push('country_code = ?');
    params.push(countryCode);
  }

  if (month) {
    whereParts.push('(substr(first_seen, 1, 7) = ? OR substr(last_seen, 1, 7) = ?)');
    params.push(month, month);
  }

  const whereSql = whereParts.length ? `WHERE ${whereParts.join(' AND ')}` : '';

  let orderSql = 'ORDER BY risk_score DESC, last_seen DESC';
  switch (sortBy) {
    case 'risk_asc':
      orderSql = 'ORDER BY risk_score ASC, last_seen DESC';
      break;
    case 'date_desc':
      orderSql = 'ORDER BY last_seen DESC, first_seen DESC';
      break;
    case 'date_asc':
      orderSql = 'ORDER BY first_seen ASC, last_seen ASC';
      break;
    case 'ip_asc':
      orderSql = 'ORDER BY ip ASC';
      break;
    case 'country_asc':
      orderSql = 'ORDER BY country ASC, ip ASC';
      break;
    case 'risk_desc':
    default:
      orderSql = 'ORDER BY risk_score DESC, last_seen DESC';
      break;
  }

  let rows = database.prepare(
    `SELECT * FROM exposed_ips ${whereSql} ${orderSql} LIMIT ?`
  ).all(...params, limit);

  // If the table is completely empty and demo mode is on, seed once and retry.
  // The retry flag prevents unbounded recursion if seeding fails.
  if (!rows || rows.length === 0) {
    const total = database.prepare('SELECT COUNT(*) as c FROM exposed_ips').get()?.c || 0;
    if (total === 0 && !_retried && isDemoMode()) {
      seedSampleExposedIps(database);
      return getExposedIps(limit, filterOptions, true);
    }
  }

  return (rows || []).map(parseExposedIpRow);
}

/**
 * Return summary counts and available filter months for the dashboard cards and selectors.
 * @param {string} [month] - optional month filter (e.g. '2026-10')
 * @returns {{ total: number, malicious: number, noisy: number, highRisk: number, byCountry: object[], availableMonths: string[], allTimeGenerated: number }}
 */
function getExposedIpStats(month = null) {
  const database = initDb();
  const whereSql = month ? 'WHERE (substr(first_seen, 1, 7) = ? OR substr(last_seen, 1, 7) = ?)' : '';
  const params = month ? [month, month] : [];

  const total     = database.prepare(`SELECT COUNT(*) as c FROM exposed_ips ${whereSql}`).get(...params).c;
  const malicious = database.prepare(`SELECT COUNT(*) as c FROM exposed_ips ${whereSql ? whereSql + ' AND' : 'WHERE'} gn_class = 'malicious'`).get(...params).c;
  const noisy     = database.prepare(`SELECT COUNT(*) as c FROM exposed_ips ${whereSql ? whereSql + ' AND' : 'WHERE'} is_noise = 1`).get(...params).c;
  const highRisk  = database.prepare(`SELECT COUNT(*) as c FROM exposed_ips ${whereSql ? whereSql + ' AND' : 'WHERE'} risk_score >= 7`).get(...params).c;
  const byCountry = database.prepare(
    `SELECT country, country_code, COUNT(*) as count FROM exposed_ips ${whereSql ? whereSql + ' AND' : 'WHERE'} country_code != '' GROUP BY country_code ORDER BY count DESC LIMIT 10`
  ).all(...params);
  const lastUpdated = database.prepare('SELECT MAX(last_seen) as ts FROM exposed_ips').get().ts || null;

  // Retrieve all distinct months for the monthly dropdown filter
  const monthRows = database.prepare(`
    SELECT DISTINCT substr(first_seen, 1, 7) as m FROM exposed_ips WHERE first_seen != ''
    UNION
    SELECT DISTINCT substr(last_seen, 1, 7) as m FROM exposed_ips WHERE last_seen != ''
    ORDER BY m DESC
  `).all();
  const availableMonths = monthRows.map((r) => r.m).filter(Boolean);

  let allTimeGenerated = total;
  try {
    const logCount = database.prepare('SELECT COUNT(*) as c FROM exposed_ips_log').get()?.c || 0;
    if (logCount > allTimeGenerated) allTimeGenerated = logCount;
  } catch { /* optional */ }

  return { total, malicious, noisy, highRisk, byCountry, lastUpdated, availableMonths, allTimeGenerated };
}

/**
 * Delete exposed IP records older than `days` days.
 * @param {number} [days=7]
 * @returns {number} deleted count
 */
function pruneExposedIps(days = 7) {
  const database = initDb();
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  const result = database.prepare(
    'DELETE FROM exposed_ips WHERE last_seen < ?'
  ).run(cutoff);
  return result.changes;
}

module.exports = {
  initDb,
  isUrlSeen,
  markUrlSeen,
  getSeenArticles,
  searchSeenArticles,
  getTotalSeenCount,
  getArticleArchive,
  searchArticleArchive,
  getArticleTrends,
  getCachedSummary,
  setCachedSummary,
  getCveCache,
  setCveCache,
  getCachedTranslation,
  setCachedTranslation,
  saveArticleVector,
  getAllArticleVectors,
  getCisaKev,
  setCisaKev,
  isRansomwareVictimSeen,
  markRansomwareVictimSeen,
  saveSubscription,
  getSubscription,
  getAllSubscriptions,
  deleteSubscription,
  getCachedDetectionRule,
  setCachedDetectionRule,
  getAllDetectionRules,
  getCvePoc,
  setCvePoc,
  getAllCvePocs,
  getWatchlist,
  addWatchlistKeyword,
  removeWatchlistKeyword,
  savePodcastEpisode,
  getLatestPodcastEpisode,
  getAllPodcastEpisodes,
  getExposedIps,
  getExposedIpStats,
  seedSampleExposedIps,
  pruneExposedIps,
  isDemoMode,
  getRuntimeState,
  setRuntimeState,
  deleteRuntimeState,
  hasUsers,
  getUserByIdentifier,
  getUserById,
  listUsers,
  createUserRecord,
  updateUserRole,
  setUserActive,
  setUserPasswordHash,
  deleteUserRecord,
  recordLoginSuccess,
  recordLoginFailure,
  countActiveAdmins
};
