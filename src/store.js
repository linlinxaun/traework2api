'use strict';
/** SQLite 持久化层。表结构与 Python/Go 版一致，可复用已有 data/ 数据库。 */
const fs = require('node:fs');
const path = require('node:path');
const { Database } = require('node-sqlite3-wasm');
const { Codec } = require('./crypto');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  uid TEXT PRIMARY KEY, region TEXT NOT NULL DEFAULT 'cn', nickname TEXT NOT NULL DEFAULT '',
  access_token TEXT NOT NULL DEFAULT '', refresh_token TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL DEFAULT 0, credits REAL NOT NULL DEFAULT -1,
  credits_total REAL NOT NULL DEFAULT -1,
  credits_at INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'idle', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS models (
  id TEXT PRIMARY KEY, object TEXT NOT NULL DEFAULT 'model',
  created INTEGER NOT NULL DEFAULT 0, owned_by TEXT NOT NULL DEFAULT 'trae'
);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, uid TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '', prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'ok'
);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage(ts);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS model_mappings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, alias TEXT NOT NULL, native_model TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT '', weight INT DEFAULT 100, streaming INT DEFAULT 1,
  enabled INT DEFAULT 1, created_at INT DEFAULT 0, updated_at INT DEFAULT 0
);
CREATE TABLE IF NOT EXISTS checkin_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, date TEXT, credits INT DEFAULT 0,
  ok INT DEFAULT 1, message TEXT DEFAULT '', ts INT, UNIQUE(uid,date)
);
CREATE INDEX IF NOT EXISTS idx_checkin_date ON checkin_history(date);
`;

const ACCOUNT_COLS =
  'uid, region, nickname, access_token, refresh_token, expires_at, credits, ' +
  'credits_total, credits_at, enabled, active, status, created_at, weight, last_seen';

const EXTRA_COLS = {
  usage: {
    code: 'INTEGER NOT NULL DEFAULT 0',
    request_id: "TEXT NOT NULL DEFAULT ''",
    preview: "TEXT NOT NULL DEFAULT ''",
  },
  accounts: {
    weight: 'INTEGER NOT NULL DEFAULT 100',
    last_seen: 'INTEGER NOT NULL DEFAULT 0',
    credits_at: 'INTEGER NOT NULL DEFAULT 0',
    credits_total: 'REAL NOT NULL DEFAULT -1',
  },
};

const now = () => Math.floor(Date.now() / 1000);

class Store {
  constructor(dbPath, secret) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.codec = new Codec(secret);
    this.db = null;
    const lockFile = `${dbPath}.lock`;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        this.db = new Database(dbPath);
        this.migrate();
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        const msg = String(e && e.message ? e.message : e);
        // 上次进程被强杀/崩溃会遗留 .lock，导致 database is locked：清掉残留锁后重试
        if (!/lock|busy/i.test(msg) || attempt >= 2) break;
        try {
          if (this.db) this.db.close();
        } catch {
          /* ignore */
        }
        this.db = null;
        try {
          if (fs.existsSync(lockFile)) fs.rmSync(lockFile, { force: true });
        } catch {
          /* ignore */
        }
        const until = Date.now() + 250;
        while (Date.now() < until) {
          /* 短暂等待，让上一个句柄释放 */
        }
      }
    }
    if (lastErr) throw lastErr;
  }

  migrate() {
    this.db.exec(SCHEMA);
    for (const [table, cols] of Object.entries(EXTRA_COLS)) {
      const existing = new Set(this.all(`PRAGMA table_info(${table})`).map((r) => r.name));
      for (const [col, decl] of Object.entries(cols)) {
        if (!existing.has(col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
      }
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_usage_model_ts ON usage(model,ts)');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_usage_uid_ts ON usage(uid,ts)');
  }

  // ---------- 低层封装（node-sqlite3-wasm） ----------
  all(sql, params = []) {
    return this.db.all(sql, params);
  }

  get(sql, params = []) {
    return this.db.get(sql, params);
  }

  run(sql, params = []) {
    return this.db.run(sql, params);
  }

  close() {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
    // 退出时清理锁文件，避免下次启动被判为 database is locked
    try {
      const lockFile = `${this.dbPath}.lock`;
      if (fs.existsSync(lockFile)) fs.rmSync(lockFile, { force: true });
    } catch {
      /* ignore */
    }
  }

  // ---------------- accounts ----------------
  rowToAccount(row) {
    if (!row) return null;
    const d = { ...row };
    d.access_token = this.codec.decrypt(d.access_token || '');
    d.refresh_token = this.codec.decrypt(d.refresh_token || '');
    d.enabled = !!d.enabled;
    d.active = !!d.active;
    return d;
  }

  listAccounts() {
    return this.all(`SELECT ${ACCOUNT_COLS} FROM accounts ORDER BY created_at, uid`).map((r) => this.rowToAccount(r));
  }

  getAccount(uid) {
    return this.rowToAccount(this.get(`SELECT ${ACCOUNT_COLS} FROM accounts WHERE uid=?`, [uid]));
  }

  upsertAccount(input) {
    const a = { ...input };
    if (!a.uid) throw new Error('uid required');
    if (!a.region) a.region = 'cn';
    if (!a.created_at) a.created_at = now();
    if (!a.status) a.status = 'idle';
    if (!a.weight || a.weight <= 0) a.weight = 100;
    if (a.credits === undefined || a.credits === null) a.credits = -1;
    if (a.credits_total === undefined || a.credits_total === null) a.credits_total = -1;
    if (!a.credits_at) a.credits_at = 0;
    const access = this.codec.encrypt(a.access_token || '');
    const refresh = this.codec.encrypt(a.refresh_token || '');
    this.run(
      `INSERT INTO accounts (${ACCOUNT_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(uid) DO UPDATE SET region=excluded.region,nickname=excluded.nickname,
       access_token=excluded.access_token,refresh_token=excluded.refresh_token,
       expires_at=excluded.expires_at,credits=excluded.credits,credits_total=excluded.credits_total,
       credits_at=excluded.credits_at,enabled=excluded.enabled,status=excluded.status,
       weight=excluded.weight,last_seen=excluded.last_seen`,
      [
        a.uid,
        a.region,
        a.nickname || '',
        access,
        refresh,
        a.expires_at || 0,
        a.credits,
        a.credits_total,
        a.credits_at,
        a.enabled === undefined ? 1 : Number(!!a.enabled),
        Number(!!a.active),
        a.status,
        a.created_at,
        a.weight,
        a.last_seen || 0,
      ],
    );
  }

  deleteAccount(uid) {
    this.run('DELETE FROM accounts WHERE uid=?', [uid]);
  }

  setActive(uid) {
    this.run('UPDATE accounts SET active=0', []);
    this.run('UPDATE accounts SET active=1 WHERE uid=?', [uid]);
  }

  activeAccount() {
    return this.rowToAccount(
      this.get(`SELECT ${ACCOUNT_COLS} FROM accounts WHERE active=1 AND enabled=1 LIMIT 1`),
    );
  }

  healthyAccount() {
    return this.rowToAccount(
      this.get(
        `SELECT ${ACCOUNT_COLS} FROM accounts WHERE enabled=1 AND credits>0 AND status<>'exhausted' ` +
          'ORDER BY active DESC, credits DESC LIMIT 1',
      ),
    );
  }

  updateCredits(uid, credits) {
    if (credits < 0) {
      this.run('UPDATE accounts SET credits=? WHERE uid=?', [credits, uid]);
    } else {
      this.run('UPDATE accounts SET credits=?, credits_at=? WHERE uid=?', [credits, now(), uid]);
    }
  }

  updateCreditsSnapshot(uid, remaining, total) {
    if (remaining < 0) {
      this.updateCredits(uid, remaining);
      return;
    }
    if (total < 0) {
      this.run('UPDATE accounts SET credits=?, credits_at=? WHERE uid=?', [remaining, now(), uid]);
      return;
    }
    this.run('UPDATE accounts SET credits=?, credits_total=?, credits_at=? WHERE uid=?', [
      remaining,
      total,
      now(),
      uid,
    ]);
  }

  patchAccount(uid, fields = {}) {
    const allowed = new Set(['nickname', 'enabled', 'region', 'weight', 'credits', 'credits_total']);
    const sets = [];
    const args = [];
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null || !allowed.has(k)) continue;
      sets.push(`${k}=?`);
      args.push(k === 'enabled' ? Number(!!v) : v);
    }
    if (sets.length) {
      args.push(uid);
      this.run(`UPDATE accounts SET ${sets.join(',')} WHERE uid=?`, args);
    }
  }

  markOnline(uid) {
    this.run("UPDATE accounts SET status='online', last_seen=? WHERE uid=?", [now(), uid]);
  }

  touchLastSeen(uid, ts) {
    this.run('UPDATE accounts SET last_seen=? WHERE uid=?', [ts, uid]);
  }

  updateTokens(uid, access, refresh, expires) {
    const a = this.getAccount(uid);
    if (!a) return;
    a.access_token = access;
    a.refresh_token = refresh;
    a.expires_at = expires;
    this.upsertAccount(a);
  }

  accountStats() {
    const row = this.get(
      'SELECT COUNT(*) AS total, SUM(active=1 AND enabled=1) AS active, SUM(enabled=1) AS online, ' +
        'SUM(enabled=0) AS abnormal FROM accounts',
    ) || {};
    return {
      total: row.total || 0,
      active: row.active || 0,
      online: row.online || 0,
      abnormal: row.abnormal || 0,
    };
  }

  // ---------------- models ----------------
  listModels() {
    return this.all('SELECT id,object,created,owned_by FROM models ORDER BY id');
  }

  modelCount() {
    const r = this.get('SELECT COUNT(*) AS c FROM models');
    return r ? Number(Object.values(r)[0]) : 0;
  }

  replaceModels(models) {
    this.run('DELETE FROM models', []);
    for (const m of models) {
      this.run('INSERT INTO models(id,object,created,owned_by) VALUES(?,?,?,?)', [
        m.id,
        m.object || 'model',
        m.created || 0,
        m.owned_by || 'trae',
      ]);
    }
  }

  // ---------------- settings ----------------
  getSetting(key) {
    const r = this.get('SELECT value FROM settings WHERE key=?', [key]);
    return r ? String(r.value ?? '') : '';
  }

  setSetting(key, value) {
    this.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [
      key,
      String(value ?? ''),
    ]);
  }

  listSettings() {
    const out = {};
    for (const r of this.all('SELECT key,value FROM settings')) out[r.key] = r.value;
    return out;
  }

  // ---------------- usage ----------------
  addUsage(r = {}) {
    this.run(
      `INSERT INTO usage(ts,uid,model,prompt_tokens,completion_tokens,total_tokens,latency_ms,status,code,request_id,preview)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      [
        r.ts || now(),
        r.uid || '',
        r.model || '',
        r.prompt_tokens || 0,
        r.completion_tokens || 0,
        r.total_tokens || 0,
        r.latency_ms || 0,
        r.status || 'ok',
        r.code || 0,
        r.request_id || '',
        r.preview || '',
      ],
    );
  }

  listUsage(limit = 100) {
    return this.all(
      'SELECT id,ts,uid,model,prompt_tokens,completion_tokens,total_tokens,latency_ms,status,code,request_id,preview ' +
        'FROM usage ORDER BY ts DESC,id DESC LIMIT ?',
      [limit],
    );
  }

  stats() {
    const t = now();
    const day = t - (t % 86400);
    const q = this.get(
      `SELECT COUNT(*) AS accounts, COALESCE(SUM(credits),0) AS total_credits,
       (SELECT COUNT(*) FROM usage WHERE ts>=?) AS today_requests,
       (SELECT COUNT(*) FROM usage) AS total_requests,
       (SELECT COALESCE(SUM(total_tokens),0) FROM usage WHERE ts>=?) AS today_tokens,
       (SELECT COALESCE(SUM(total_tokens),0) FROM usage) AS total_tokens FROM accounts`,
      [day, day],
    ) || {};
    return {
      accounts: q.accounts || 0,
      total_credits: q.total_credits || 0,
      today_requests: q.today_requests || 0,
      total_requests: q.total_requests || 0,
      today_tokens: q.today_tokens || 0,
      total_tokens: q.total_tokens || 0,
    };
  }

  // ---------------- mappings ----------------
  listMappings(enabledOnly = false) {
    return this.all(
      'SELECT * FROM model_mappings' + (enabledOnly ? ' WHERE enabled=1' : '') + ' ORDER BY id',
    );
  }

  createMapping(m) {
    const r = this.run(
      'INSERT INTO model_mappings(alias,native_model,region,weight,streaming,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      [
        m.alias,
        m.native_model,
        m.region || '',
        m.weight === undefined ? 100 : m.weight,
        m.streaming === undefined ? 1 : Number(m.streaming),
        m.enabled === undefined ? 1 : Number(m.enabled),
        now(),
        now(),
      ],
    );
    return Number(r.lastInsertRowid);
  }

  updateMapping(mid, fields = {}) {
    const allowed = new Set(['alias', 'native_model', 'region', 'weight', 'streaming', 'enabled']);
    const sets = [];
    const args = [];
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null || !allowed.has(k)) continue;
      sets.push(`${k}=?`);
      args.push(v);
    }
    if (sets.length) {
      sets.push('updated_at=?');
      args.push(now(), mid);
      this.run(`UPDATE model_mappings SET ${sets.join(',')} WHERE id=?`, args);
    }
  }

  deleteMapping(mid) {
    this.run('DELETE FROM model_mappings WHERE id=?', [mid]);
  }

  // ---------------- checkin ----------------
  recordCheckin(uid, date, credits, ok, message) {
    this.run(
      `INSERT INTO checkin_history(uid,date,credits,ok,message,ts) VALUES(?,?,?,?,?,?)
       ON CONFLICT(uid,date) DO UPDATE SET credits=excluded.credits,ok=excluded.ok,message=excluded.message,ts=excluded.ts`,
      [uid, date, credits, Number(!!ok), message, now()],
    );
  }

  checkinHistory(limit = 50) {
    return this.all(
      'SELECT date,credits,ok,message,ts FROM checkin_history ORDER BY ts DESC,id DESC LIMIT ?',
      [limit],
    );
  }
}

module.exports = { Store };