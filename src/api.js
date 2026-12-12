'use strict';
/** HTTP 路由层：OpenAI / Anthropic / 管理接口 / 静态 UI。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { normalizeRegion } = require('./config');
const { truncate } = require('./service');
const { anthropicToChat, anthropicJsonResponse, AnthropicStreamBuilder, estimateTokens } = require('./anthropic');
const { UpstreamError, asInt } = require('./upstream');
const { isMaskedToken } = require('./crypto');
const { todayStr } = require('./service');

const nowSec = () => Math.floor(Date.now() / 1000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function mask(s) {
  return s ? String(s).slice(0, 7) + '••••••••' : '';
}

function clean(s, n) {
  return String(s === undefined || s === null ? '' : s).slice(0, n);
}

class App {
  constructor(cfg, store, service, webDir) {
    this.cfg = cfg;
    this.store = store;
    this.svc = service;
    this.webDir = webDir;
    this.routes = [];
    this.setup();
  }

  // ---------------- helpers ----------------
  route(method, pattern, handler) {
    const segs = pattern.split('/').filter((s) => s !== '');
    this.routes.push({ method, segs, handler });
  }

  match(method, pathname) {
    const parts = pathname.split('/').filter((s) => s !== '').map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
    for (const r of this.routes) {
      if (r.method !== method && r.method !== '*') continue;
      if (r.segs.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < r.segs.length; i += 1) {
        const s = r.segs[i];
        if (s.startsWith(':')) params[s.slice(1)] = parts[i];
        else if (s !== parts[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { handler: r.handler, params };
    }
    return null;
  }

  requireKey(req) {
    const key = this.cfg.effectiveKey();
    if (!key) return true;
    let provided = String(req.headers['x-api-key'] || '').trim();
    if (!provided) {
      const auth = String(req.headers.authorization || '').trim();
      if (auth.slice(0, 7).toLowerCase() === 'bearer ') provided = auth.slice(7).trim();
    }
    return provided === key;
  }

  accountView(a) {
    const t = nowSec();
    const invalid = isMaskedToken(a.access_token || '') || isMaskedToken(a.refresh_token || '');
    const exp = a.expires_at || 0;
    let tokenState;
    if (invalid || (exp && exp < t)) tokenState = 'expired';
    else if (exp > t + 86400) tokenState = 'valid';
    else if (exp > t) tokenState = 'expiring';
    else tokenState = 'valid';
    let credits = a.credits;
    if (credits === undefined || credits === null) credits = -1;
    const threshold = this.svc.autoSwitchCfg().threshold;
    let creditsState;
    if (normalizeRegion(a.region) === 'intl') creditsState = 'unsupported';
    else if (credits < 0) creditsState = 'unknown';
    else if (credits === 0) creditsState = 'exhausted';
    else if (credits <= threshold) creditsState = 'low';
    else creditsState = 'ok';
    let w = a.weight || 100;
    if (w <= 0) w = 100;
    return {
      uid: a.uid,
      region: a.region || 'cn',
      nickname: a.nickname || '',
      access_token: mask(a.access_token || ''),
      refresh_token: mask(a.refresh_token || ''),
      expires_at: exp,
      credits,
      credits_total: a.credits_total === undefined ? -1 : a.credits_total,
      enabled: !!a.enabled,
      active: !!a.active,
      status: a.status || 'idle',
      created_at: a.created_at || 0,
      weight: w,
      last_seen: a.last_seen || 0,
      token_state: tokenState,
      credits_state: creditsState,
    };
  }

  configView() {
    const rc = this.svc.routeConfig();
    const asc = this.svc.autoSwitchCfg();
    return {
      route: { strategy: rc.strategy, timeout_seconds: rc.timeout, retries: rc.retries },
      cors: {
        enabled: this.svc.settingBool('cors_enabled', true),
        origin: this.svc.settingStr('cors_origin', '*'),
      },
      checkin: {
        auto: this.svc.settingBool('checkin_auto'),
        minute: this.svc.settingInt('checkin_minute', 540),
        repeat: this.svc.settingStr('checkin_repeat', 'daily'),
        idle: this.svc.settingBool('checkin_idle'),
        after_switch: this.svc.settingBool('checkin_after_switch'),
      },
      gateway: {
        port: this.cfg.port,
        upstream_seconds: this.svc.settingInt('upstream_timeout_seconds', this.cfg.upstreamTimeout),
      },
      log_retention_days: this.svc.settingInt('log_retention_days', 7),
      autoswitch: { enabled: asc.enabled, threshold: Math.trunc(asc.threshold), interval_minutes: asc.interval },
      optimize: {
        tool_compress: this.svc.settingBool('optimize_tool_compress', false),
        tool_max_chars: this.svc.settingInt('optimize_tool_max_chars', 1200),
        ctx_max_tokens: this.svc.settingInt('optimize_ctx_max_tokens', 0),
        ctx_keep_recent: this.svc.settingInt('optimize_ctx_keep_recent', 8),
      },
      smart: {
        routing: this.svc.settingBool('smart_routing', true),
        threshold_tokens: this.svc.settingInt('smart_threshold_tokens', 8000),
        model_heavy: this.svc.settingStr('smart_model_heavy', 'DeepSeek-V4-Pro'),
        model_light: this.svc.settingStr('smart_model_light', 'glm-5.3-flash'),
      },
    };
  }

  // ---------------- setup ----------------
  setup() {
    const fail = (status, code, message) => json({ error: { code, message } }, status);
    const anthropicFail = (status, type, message) =>
      json({ type: 'error', error: { type, message } }, status);

    // health / system
    for (const p of ['/health', '/healthz', '/ready']) {
      this.route('GET', p, () => json({ status: 'ok', uptime_seconds: nowSec() - this.cfg.startedAt }));
    }

    this.route('GET', '/api/system/info', () => {
      const lan = lanAddress();
      return json({
        name: 'TraeWork2API · Node/Electron 版',
        version: '1.0.0',
        host: this.cfg.host,
        port: this.cfg.port,
        base_url: `http://127.0.0.1:${this.cfg.port}/v1`,
        api_key_configured: !!this.cfg.effectiveKey(),
        lan_urls: lan ? [`http://${lan}:${this.cfg.port}/v1`] : [],
        hostname: os.hostname(),
        started_at: this.cfg.startedAt,
        cors: {
          enabled: this.svc.settingBool('cors_enabled', true),
          origin: this.svc.settingStr('cors_origin', '*'),
        },
        route: {
          strategy: this.svc.routeConfig().strategy,
          timeout_seconds: this.svc.routeConfig().timeout,
          retries: this.svc.routeConfig().retries,
        },
      });
    });

    this.route('GET', '/api/system/key', (ctx) => {
      // 仅允许本机同源页面读取网关密钥。旧逻辑只检查非空 Origin，
      // 跨站请求若不带 Origin（如简单 fetch / 资源标签）即可绕过；这里补上
      // Sec-Fetch-Site 与 Host 两道校验，Host 必须是本机地址。
      const secFetchSite = String(ctx.req.headers['sec-fetch-site'] || '').toLowerCase();
      const host = String(ctx.req.headers.host || '').split(':')[0].replace(/^\[|\]$/g, '').toLowerCase();
      const localHosts = ['127.0.0.1', 'localhost', '::1', String(this.cfg.host || '').toLowerCase()];
      if (secFetchSite === 'cross-site' || !localHosts.includes(host)) {
        return json({ error: { code: 'forbidden', message: '跨站读取密钥被拒绝' } }, 403);
      }
      return json({ key: this.cfg.effectiveKey() });
    });

    // 网关面板：一次性返回访问地址 + Key（同样仅限本机同源）
    this.route('GET', '/api/system/gateway', (ctx) => {
      const secFetchSite = String(ctx.req.headers['sec-fetch-site'] || '').toLowerCase();
      const host = String(ctx.req.headers.host || '').split(':')[0].replace(/^\[|\]$/g, '').toLowerCase();
      const localHosts = ['127.0.0.1', 'localhost', '::1', String(this.cfg.host || '').toLowerCase()];
      if (secFetchSite === 'cross-site' || !localHosts.includes(host)) {
        return json({ error: { code: 'forbidden', message: '跨站读取网关信息被拒绝' } }, 403);
      }
      const lan = lanAddress();
      const port = this.cfg.port;
      return json({
        port,
        status: 'running',
        openai_base_url: `http://127.0.0.1:${port}/v1`,
        anthropic_base_url: `http://127.0.0.1:${port}`,
        lan_urls: lan ? [`http://${lan}:${port}/v1`] : [],
        key: this.cfg.effectiveKey(),
      });
    });

    this.route('GET', '/api/system/regions', () => json(this.cfg.regions));

    // OpenAI models
    for (const p of ['/v1/models', '/models']) {
      this.route('GET', p, (ctx) => {
        if (!this.requireKey(ctx.req)) return fail(401, 'unauthorized', '网关 API Key 无效');
        const seen = new Set();
        const out = [];
        for (const m of this.store.listModels()) {
          if (seen.has(m.id)) continue;
          seen.add(m.id);
          out.push(m);
        }
        for (const m of this.store.listMappings(true)) {
          if (seen.has(m.alias)) continue;
          seen.add(m.alias);
          out.push({ id: m.alias, object: 'model', created: 0, owned_by: 'trae2api' });
        }
        if (!seen.has('auto')) out.push({ id: 'auto', object: 'model', created: 0, owned_by: 'trae2api' });
        return json({ object: 'list', data: out });
      });
    }

    // OpenAI chat
    for (const p of ['/v1/chat/completions', '/chat/completions']) {
      this.route('POST', p, async (ctx) => {
        if (!this.requireKey(ctx.req)) return fail(401, 'unauthorized', '网关 API Key 无效');
        const body = await ctx.json();
        if (body === BAD_JSON) return fail(400, 'invalid_request', '请求体不是合法 JSON');
        if (!body || !body.model || !body.messages) return fail(400, 'invalid_request', 'model/messages 不能为空');
        if (body.stream) {
          ctx.stream('text/event-stream');
          try {
            for await (const chunk of this.svc.chatStream(body)) ctx.write(chunk);
          } catch (e) {
            const err = {
              error: {
                code: 'upstream_error',
                message: e && e.message ? e.message : String(e),
                type: 'upstream_error',
                param: null,
                code_int: e instanceof UpstreamError ? e.statusCode : undefined,
              },
            };
            ctx.write('data: ' + JSON.stringify(err) + '\n\n');
            ctx.write('data: [DONE]\n\n');
          }
          ctx.end();
          return null;
        }
        try {
          return json(await this.svc.chatJson(body));
        } catch (e) {
          return fail(502, 'upstream_error', e && e.message ? e.message : String(e));
        }
      });
    }

    // Anthropic
    for (const p of ['/v1/messages/count_tokens', '/messages/count_tokens']) {
      this.route('POST', p, async (ctx) => {
        if (!this.requireKey(ctx.req)) return anthropicFail(401, 'authentication_error', '网关 API Key 无效');
        const inp = await ctx.json();
        if (inp === BAD_JSON) return anthropicFail(400, 'invalid_request_error', '请求体不是合法 JSON');
        return json({ input_tokens: estimateTokens(inp || {}) });
      });
    }

    for (const p of ['/v1/messages', '/messages']) {
      this.route('POST', p, async (ctx) => {
        if (!this.requireKey(ctx.req)) return anthropicFail(401, 'authentication_error', '网关 API Key 无效');
        const inp = await ctx.json();
        if (inp === BAD_JSON) return anthropicFail(400, 'invalid_request_error', '请求体不是合法 JSON');
        if (!inp || !inp.model) return anthropicFail(400, 'invalid_request_error', 'model 不能为空');
        const req = anthropicToChat(inp);
        if (inp.stream) {
          ctx.stream('text/event-stream');
          const builder = new AnthropicStreamBuilder(inp.model);
          for (const s of builder.start()) ctx.write(s);
          try {
            for await (const line of this.svc.chatStream(req)) {
              const payload = line.startsWith('data: ') ? line.slice(6).trim() : '';
              if (!payload || payload === '[DONE]') continue;
              let chunk;
              try {
                chunk = JSON.parse(payload);
              } catch {
                continue;
              }
              for (const s of builder.feed(chunk)) ctx.write(s);
            }
          } catch (e) {
            for (const s of builder.error(e && e.message ? e.message : String(e))) ctx.write(s);
            ctx.end();
            return null;
          }
          for (const s of builder.end()) ctx.write(s);
          ctx.end();
          return null;
        }
        try {
          const out = await this.svc.chatJson(req);
          return json(anthropicJsonResponse(out, inp.model));
        } catch (e) {
          return anthropicFail(502, 'api_error', e && e.message ? e.message : String(e));
        }
      });
    }

    this.setupAdmin();
    this.setupStatic();
  }

  setupAdmin() {
    // accounts
    this.route('GET', '/api/accounts', () =>
      json({ accounts: this.store.listAccounts().map((a) => this.accountView(a)) }),
    );

    this.route('GET', '/api/accounts/stats', () => json(this.store.accountStats()));

    this.route('GET', '/api/accounts/export', () =>
      json({
        accounts: this.store.listAccounts().map((a) => this.accountView(a)),
        exported_at: nowSec(),
        masked: true,
      }),
    );

    this.route('POST', '/api/accounts/import', async (ctx) => {
      const b = (await ctx.json()) || {};
      let imported = 0;
      let skipped = 0;
      for (const item of b.accounts || []) {
        if (isMaskedToken(item.access_token || '') || isMaskedToken(item.refresh_token || '')) {
          skipped += 1;
          continue;
        }
        const uid = item.uid;
        if (!uid) {
          skipped += 1;
          continue;
        }
        const old = this.store.getAccount(uid);
        const a = { ...item };
        if (!a.region) a.region = 'cn';
        if (old && old.credits >= 0) a.credits = old.credits;
        this.store.upsertAccount(a);
        imported += 1;
      }
      return json({ ok: true, imported, skipped });
    });

    this.route('POST', '/api/accounts/batch', async (ctx) => {
      const b = (await ctx.json()) || {};
      const action = b.action;
      const results = [];
      for (const uid of b.uids || []) {
        try {
          if (action === 'delete') this.store.deleteAccount(uid);
          else if (action === 'enable') this.store.patchAccount(uid, { enabled: true });
          else if (action === 'disable') this.store.patchAccount(uid, { enabled: false });
          else if (action === 'activate') this.store.setActive(uid);
          else if (action === 'refresh' || action === 'scan') await this.svc.refreshAccount(uid);
          results.push({ uid, ok: true, message: '' });
        } catch (e) {
          results.push({ uid, ok: false, message: e && e.message ? e.message : String(e) });
        }
      }
      return json({ ok: true, results });
    });

    this.route('POST', '/api/accounts', async (ctx) => {
      const b = (await ctx.json()) || {};
      if (isMaskedToken(b.access_token || '') || isMaskedToken(b.refresh_token || '')) {
        return json({ error: { code: 'masked_credential', message: '不能导入掩码凭据' } }, 400);
      }
      if (!b.uid) return json({ error: { code: 'invalid_request', message: 'uid 不能为空' } }, 400);
      const a = {
        uid: b.uid,
        region: b.region || (String(b.uid).length === 16 ? 'cn' : 'intl'),
        nickname: b.nickname || '',
        access_token: b.access_token || '',
        refresh_token: b.refresh_token || '',
        expires_at: b.expires_at || 0,
        credits: b.credits === undefined ? -1 : b.credits,
        enabled: b.enabled === undefined ? true : b.enabled,
        status: 'idle',
      };
      this.store.upsertAccount(a);
      return json({ ok: true, uid: a.uid });
    });

    this.route('PATCH', '/api/accounts/:uid', async (ctx) => {
      const uid = ctx.params.uid;
      if (!this.store.getAccount(uid)) return json({ error: { code: 'not_found', message: '账号不存在' } }, 404);
      const b = (await ctx.json()) || {};
      const fields = {};
      if ('nickname' in b) {
        const n = String(b.nickname || '').replace(/[\r\n]/g, '').replace(/\t/g, ' ').trim();
        fields.nickname = n.slice(0, 32);
      }
      if ('enabled' in b) fields.enabled = b.enabled;
      if ('region' in b && b.region) fields.region = b.region;
      if ('weight' in b) fields.weight = b.weight;
      if ('credits' in b) fields.credits = b.credits;
      this.store.patchAccount(uid, fields);
      return json({ ok: true });
    });

    this.route('DELETE', '/api/accounts/:uid', (ctx) => {
      this.store.deleteAccount(ctx.params.uid);
      return json({ ok: true });
    });

    this.route('POST', '/api/accounts/:uid/activate', (ctx) => {
      this.store.setActive(ctx.params.uid);
      return json({ ok: true, uid: ctx.params.uid });
    });

    this.route('POST', '/api/accounts/:uid/switch', async (ctx) => {
      const [ok, message] = await this.svc.switchAccount(ctx.params.uid);
      return json({ ok, uid: ctx.params.uid, message });
    });

    this.route('POST', '/api/accounts/:uid/refresh', async (ctx) => {
      try {
        await this.svc.refreshAccount(ctx.params.uid);
        return json({ ok: true, uid: ctx.params.uid });
      } catch (e) {
        return json({ error: { code: 'upstream_error', message: e && e.message ? e.message : String(e) } }, 502);
      }
    });

    this.route('POST', '/api/accounts/:uid/test', async (ctx) => {
      try {
        const [f, t, elapsed] = await this.svc.probeCredits(ctx.params.uid);
        this.store.updateCreditsSnapshot(ctx.params.uid, f, t);
        return json({
          ok: true,
          credits: f,
          credits_total: t,
          latency_ms: Math.trunc(elapsed * 1000),
          message: '连接正常',
        });
      } catch (e) {
        return json({ ok: false, message: e && e.message ? e.message : String(e) });
      }
    });

    // models
    this.route('GET', '/api/models', () => json({ models: this.store.listModels() }));

    this.route('POST', '/api/models/refresh', async () => {
      try {
        const accs = this.store.listAccounts().filter((a) => a.enabled && normalizeRegion(a.region) === 'cn');
        const models = await this.svc.upstream.modelsWithAccount(accs[0] || null);
        if (!models.length) throw new Error('上游返回空模型列表');
        this.store.replaceModels(models);
        return json({ ok: true, count: models.length });
      } catch (e) {
        return json({ error: { code: 'upstream_error', message: e && e.message ? e.message : String(e) } }, 502);
      }
    });

    this.route('POST', '/api/models/test', async (ctx) => {
      const b = (await ctx.json()) || {};
      const msg = b.message || '你好，请回复一个字。';
      const req = { model: b.model || '', messages: [{ role: 'user', content: msg }], stream: false };
      const t0 = Date.now();
      try {
        const out = await this.svc.chatJson(req);
        const choice = out.choices[0];
        return json({
          ok: true,
          model_used: b.model,
          uid: '',
          region: '',
          latency_ms: Date.now() - t0,
          code: 200,
          preview: truncate((choice.message && choice.message.content) || '', 512),
        });
      } catch (e) {
        return json({ ok: false, error: e && e.message ? e.message : String(e) });
      }
    });

    // credits
    this.route('GET', '/api/credits', () => {
      const credits = {};
      for (const a of this.store.listAccounts()) credits[a.uid] = a.credits === undefined ? -1 : a.credits;
      return json({ credits });
    });

    this.route('POST', '/api/credits/scan', async () => json({ ok: true, results: await this.svc.scanCredits() }));

    // checkin
    this.route('GET', '/api/checkin/status', async () => {
      const a = this.store.activeAccount();
      if (!a) return json({ checked_in: false, reason: '无活跃账号' });
      try {
        return json(await this.svc.upstream.checkinStatus(a));
      } catch (e) {
        return json({ checked_in: false, message: e && e.message ? e.message : String(e) });
      }
    });

    this.route('POST', '/api/checkin/run', async () => json({ ok: true, results: await this.svc.checkinAll() }));

    this.route('GET', '/api/checkin/history', () => {
      const raw = this.store.checkinHistory(200);
      // 同一天每个账号各记一条，界面上要按「日」汇总成一行（合计积分 + 账号数），
      // 否则会出现多条「2026-12-12 +100 今日已签到」与顶部「今日获得 300」互相打脸。
      const byDate = new Map();
      for (const r of raw) {
        let e = byDate.get(r.date);
        if (!e) {
          e = { date: r.date, credits: 0, ok: 1, accounts: 0, ts: 0, messages: [] };
          byDate.set(r.date, e);
        }
        if (r.ts && r.ts > e.ts) e.ts = r.ts;
        if (r.ok) {
          e.credits += r.credits || 0;
          e.accounts += 1;
          const msg = (r.message || '').trim();
          if (msg && !e.messages.includes(msg)) e.messages.push(msg);
        } else {
          e.ok = 0;
        }
      }
      const records = [...byDate.values()]
        .sort((a, b) => (b.ts || 0) - (a.ts || 0))
        .map((e) => ({
          date: e.date,
          credits: e.credits,
          ok: e.ok,
          accounts: e.accounts,
          message: e.ok
            ? (e.accounts > 1
                ? `${e.accounts} 个账号 · ${e.messages[0] || '已签到'}`
                : e.messages[0] || '已签到')
            : '签到失败',
        }));

      const today = new Date();
      const todayIso = todayStr(today);
      const todayRec = records.find((r) => r.date === todayIso);
      const week = [];
      for (let i = 6; i >= 0; i -= 1) {
        const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
        const ds = todayStr(d);
        const rec = records.find((r) => r.date === ds);
        week.push({
          date: ds,
          checked: !!(rec && rec.ok),
          credits: (rec && rec.ok && rec.credits) || 0,
        });
      }
      const todayCredits = (todayRec && todayRec.ok && todayRec.credits) || 0;
      let streak = 0;
      for (let i = week.length - 1; i >= 0; i -= 1) {
        if (week[i].checked) streak += 1;
        else break;
      }
      return json({
        week,
        today_credits: todayCredits,
        today_accounts: (todayRec && todayRec.ok && todayRec.accounts) || 0,
        streak,
        auto: this.svc.settingBool('checkin_auto'),
        minute: this.svc.settingInt('checkin_minute', 540),
        records,
        raw,
      });
    });

    // usage
    const usageWhere = (f) => {
      const where = [];
      const args = [];
      for (const [k, col] of [
        ['from', 'ts>=?'],
        ['to', 'ts<?'],
        ['model', 'model=?'],
        ['uid', 'uid=?'],
        ['status', 'status=?'],
        ['code', 'code=?'],
      ]) {
        if (f[k]) {
          where.push(col);
          args.push(f[k]);
        }
      }
      return [where.length ? ' WHERE ' + where.join(' AND ') : '', args];
    };
    const usageFilter = (ctx) => {
      const q = ctx.query;
      const f = {};
      for (const k of ['from', 'to', 'model', 'uid', 'status', 'code', 'page', 'page_size']) {
        if (q.get(k)) f[k] = q.get(k);
      }
      return f;
    };

    this.route('GET', '/api/usage', (ctx) => {
      const f = usageFilter(ctx);
      const page = Math.max(1, Number.parseInt(f.page || '1', 10) || 1);
      let size = Number.parseInt(f.page_size || '', 10);
      if (Number.isNaN(size)) size = Object.keys(f).length === 0 ? 200 : 50;
      const [w, args] = usageWhere(f);
      const totalRow = this.store.get('SELECT COUNT(*) AS c FROM usage' + w, args) || {};
      const rows = this.store.all(
        'SELECT * FROM usage' + w + ' ORDER BY ts DESC,id DESC LIMIT ? OFFSET ?',
        [...args, size, (page - 1) * size],
      );
      return json({ records: rows, total: totalRow.c || 0, page, page_size: size });
    });

    this.route('GET', '/api/usage/stats', (ctx) => {
      const f = usageFilter(ctx);
      const [w, args] = usageWhere(f);
      const r =
        this.store.get(
          "SELECT COUNT(*) AS total, SUM(CASE WHEN status='ok' AND code>=200 AND code<300 THEN 1 ELSE 0 END) AS success," +
            ' COALESCE(SUM(prompt_tokens),0) AS prompt, COALESCE(SUM(completion_tokens),0) AS completion,' +
            ' COALESCE(SUM(total_tokens),0) AS tokens, COALESCE(AVG(CASE WHEN status=\'ok\' THEN latency_ms END),0) AS avg_ok' +
            ' FROM usage' + w,
          args,
        ) || {};
      const total = Number(r.total || 0);
      const success = Number(r.success || 0);
      const rate = total ? Math.round((success / total) * 1000) / 10 : 0;
      const base = w
        ? "SELECT latency_ms FROM usage" + w + " AND status='ok' AND code>=200 AND code<300"
        : "SELECT latency_ms FROM usage WHERE status='ok' AND code>=200 AND code<300";
      const lats = this.store.all(base, args).map((row) => Number(row.latency_ms || 0));
      lats.sort((a, b) => a - b);
      let p50 = 0;
      if (lats.length) {
        const n = lats.length;
        p50 = n % 2 ? lats[Math.floor(n / 2)] : Math.round((lats[n / 2 - 1] + lats[n / 2]) / 2);
      }
      return json({
        total,
        success,
        prompt_tokens: Number(r.prompt || 0),
        completion_tokens: Number(r.completion || 0),
        total_tokens: Number(r.tokens || 0),
        avg_latency_ms: Math.trunc(Number(r.avg_ok || 0)),
        success_rate: rate,
        p50_latency_ms: p50,
      });
    });

    this.route('GET', '/api/usage/export', (ctx) => {
      const rows = this.store.listUsage(100000);
      const fmt = ctx.query.get('format') || 'csv';
      if (fmt === 'json') {
        return new Reply(JSON.stringify(rows), 200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename=usage.json',
        });
      }
      const cols = [
        'ts', 'uid', 'model', 'status', 'code',
        'prompt_tokens', 'completion_tokens', 'total_tokens', 'latency_ms',
      ];
      const esc = (v) => {
        const s = v === undefined || v === null ? '' : String(v);
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      };
      const lines = [cols.join(',')];
      for (const r of rows) lines.push(cols.map((k) => esc(r[k])).join(','));
      return new Reply('\ufeff' + lines.join('\r\n') + '\r\n', 200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename=usage.csv',
      });
    });

    // settings / config
    this.route('GET', '/api/settings', () => json({ settings: this.store.listSettings() }));

    this.route('POST', '/api/settings/:key', async (ctx) => {
      const b = (await ctx.json()) || {};
      this.store.setSetting(ctx.params.key, String(b.value === undefined ? '' : b.value));
      return json({ ok: true, key: ctx.params.key });
    });

    this.route('GET', '/api/config', () => json(this.configView()));

    this.route('PUT', '/api/config', async (ctx) => {
      const b = (await ctx.json()) || {};
      const bad = (m) => json({ error: { code: 'invalid_request', message: m } }, 400);
      if (b.route) {
        const r = b.route;
        if (r.strategy && !['weighted', 'active'].includes(r.strategy)) return bad('strategy 只能是 weighted 或 active');
        if (r.timeout_seconds !== undefined && r.timeout_seconds !== null) {
          if (!(r.timeout_seconds >= 1 && r.timeout_seconds <= 300)) return bad('timeout 必须在 1-300');
          this.store.setSetting('route_timeout_seconds', String(r.timeout_seconds));
        }
        if (r.retries !== undefined && r.retries !== null) {
          if (!(r.retries >= 0 && r.retries <= 5)) return bad('retries 必须在 0-5');
          this.store.setSetting('route_retries', String(r.retries));
        }
        if (r.strategy) this.store.setSetting('route_strategy', r.strategy);
      }
      if (b.cors) {
        const c = b.cors;
        if (c.enabled !== undefined && c.enabled !== null) this.store.setSetting('cors_enabled', c.enabled ? '1' : '0');
        if (c.origin) this.store.setSetting('cors_origin', c.origin);
      }
      if (b.checkin) {
        const c = b.checkin;
        for (const k of ['auto', 'idle', 'after_switch']) {
          if (c[k] !== undefined && c[k] !== null) this.store.setSetting('checkin_' + k, c[k] ? '1' : '0');
        }
        if (c.minute !== undefined && c.minute !== null) {
          if (!(c.minute >= 0 && c.minute <= 1439)) return bad('minute 必须在 0-1439');
          this.store.setSetting('checkin_minute', String(c.minute));
        }
        if (c.repeat && ['daily', 'weekdays', 'weekly'].includes(c.repeat)) {
          this.store.setSetting('checkin_repeat', c.repeat);
        }
      }
      if (b.gateway && b.gateway.upstream_seconds !== undefined && b.gateway.upstream_seconds !== null) {
        const v = b.gateway.upstream_seconds;
        if (!(v >= 1 && v <= 600)) return bad('upstream 必须在 1-600');
        this.store.setSetting('upstream_timeout_seconds', String(v));
      }
      if (b.log_retention_days !== undefined && b.log_retention_days !== null) {
        const v = b.log_retention_days;
        if (!(v >= 1 && v <= 365)) return bad('days 必须在 1-365');
        this.store.setSetting('log_retention_days', String(v));
      }
      if (b.autoswitch) {
        const a = b.autoswitch;
        if (a.threshold !== undefined && a.threshold !== null && a.threshold >= 0) {
          this.store.setSetting('autoswitch_threshold', String(a.threshold));
        }
        if (a.interval_minutes !== undefined && a.interval_minutes !== null) {
          const v = a.interval_minutes;
          if (v !== 0 && !(v >= 5 && v <= 60)) return bad('interval 只能是 0 或 5-60');
          this.store.setSetting('autoswitch_interval_minutes', String(v));
        }
        if (a.enabled !== undefined && a.enabled !== null) {
          this.store.setSetting('auto_switch_enabled', a.enabled ? '1' : '0');
        }
      }
      if (b.optimize) {
        const o = b.optimize;
        if (o.tool_compress !== undefined && o.tool_compress !== null) {
          this.store.setSetting('optimize_tool_compress', o.tool_compress ? '1' : '0');
        }
        if (o.tool_max_chars !== undefined && o.tool_max_chars !== null) {
          const v = o.tool_max_chars;
          if (!(v >= 200 && v <= 100000)) return bad('tool_max_chars 必须在 200-100000');
          this.store.setSetting('optimize_tool_max_chars', String(Math.trunc(v)));
        }
        if (o.ctx_max_tokens !== undefined && o.ctx_max_tokens !== null) {
          const v = o.ctx_max_tokens;
          if (!(v >= 0 && v <= 1000000)) return bad('ctx_max_tokens 必须在 0-1000000');
          this.store.setSetting('optimize_ctx_max_tokens', String(Math.trunc(v)));
        }
        if (o.ctx_keep_recent !== undefined && o.ctx_keep_recent !== null) {
          const v = o.ctx_keep_recent;
          if (!(v >= 1 && v <= 100)) return bad('ctx_keep_recent 必须在 1-100');
          this.store.setSetting('optimize_ctx_keep_recent', String(Math.trunc(v)));
        }
      }
      if (b.smart) {
        const s = b.smart;
        if (s.routing !== undefined && s.routing !== null) this.store.setSetting('smart_routing', s.routing ? '1' : '0');
        if (s.threshold_tokens !== undefined && s.threshold_tokens !== null) {
          const v = s.threshold_tokens;
          if (!(v >= 500 && v <= 200000)) return bad('threshold_tokens 必须在 500-200000');
          this.store.setSetting('smart_threshold_tokens', String(Math.trunc(v)));
        }
        for (const [field, key] of [
          ['model_heavy', 'smart_model_heavy'],
          ['model_light', 'smart_model_light'],
        ]) {
          if (s[field]) this.store.setSetting(key, String(s[field]));
        }
      }
      return json({ ok: true, config: this.configView() });
    });

    // dashboard
    this.route('GET', '/api/dashboard', () => {
      const accounts = this.store.listAccounts();
      const st = this.store.stats();
      const threshold = this.svc.autoSwitchCfg().threshold;
      const alerts = [];
      for (const a of accounts) {
        let c = a.credits;
        if (c === undefined || c === null) c = -1;
        if (normalizeRegion(a.region) === 'intl') continue;
        const name = a.nickname || a.uid;
        if (c < 0) alerts.push({ level: 'warning', message: `账号 ${name} 积分未查询到` });
        else if (c === 0) alerts.push({ level: 'error', message: `账号 ${name} 积分已耗尽` });
        else if (c <= threshold) alerts.push({ level: 'warning', message: `账号 ${name} 积分偏低（${c.toFixed(2)}）` });
      }
      const active = accounts.find((a) => a.active);
      const cards = {
        enabled_models: this.store.listModels().length,
        total_accounts: accounts.length,
        online_accounts: accounts.filter((a) => a.status === 'online').length,
        today_requests: st.today_requests,
        today_tokens: st.today_tokens,
        total_credits: st.total_credits,
        current_account: active ? active.nickname || active.uid : '-',
      };
      // 近 24 小时按「本地小时」分桶；hour 必须是真实钟点（此前是 0..23 的桶序号，
      // 前端把它当 00~24 点标签用，整条横轴会整体错位）。
      const hour0 = nowSec() - (nowSec() % 3600) - 23 * 3600;
      const pad2 = (n) => String(n).padStart(2, '0');
      const trend = Array.from({ length: 24 }, (_, h) => {
        const t = hour0 + h * 3600;
        const d = new Date(t * 1000);
        return {
          hour: pad2(d.getHours()),
          label: `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:00`,
          ts: t,
          requests: 0,
          ok: 0,
        };
      });
      const trendRows = this.store.all(
        'SELECT ((ts - ?) / 3600) AS bucket, COUNT(*) AS n, SUM(CASE WHEN status=\'ok\' THEN 1 ELSE 0 END) AS okn ' +
          'FROM usage WHERE ts >= ? GROUP BY bucket',
        [hour0, hour0],
      );
      for (const r of trendRows) {
        const b = Math.trunc(Number(r.bucket));
        if (b >= 0 && b < 24) {
          trend[b].requests = Number(r.n || 0);
          trend[b].ok = Number(r.okn || 0);
        }
      }
      const week0 = nowSec() - 7 * 86400;
      const distRows = this.store.all(
        'SELECT model, COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS tokens ' +
          'FROM usage WHERE ts >= ? GROUP BY model ORDER BY requests DESC LIMIT 6',
        [week0],
      );
      const totalReq = distRows.reduce((a, r) => a + Number(r.requests || 0), 0);
      const distribution = distRows.map((r) => ({
        model: r.model,
        requests: Number(r.requests || 0),
        tokens: Number(r.tokens || 0),
        percent: totalReq ? Math.round((Number(r.requests || 0) / totalReq) * 1000) / 10 : 0,
      }));
      return json({
        gateway: { port: this.cfg.port, status: 'ok' },
        cards,
        trend,
        distribution,
        alerts,
        recent: this.store.listUsage(10),
      });
    });

    // insights
    this.route('GET', '/api/usage/insights', (ctx) => {
      let days = Number.parseInt(ctx.query.get('days') || '7', 10);
      if (Number.isNaN(days)) days = 7;
      days = Math.max(1, Math.min(90, days));
      const t = nowSec();
      const start = t - days * 86400;
      const prevStart = start - days * 86400;
      const agg = (s, e) => {
        const row =
          this.store.get(
            'SELECT COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS tokens,' +
              ' COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,' +
              " SUM(CASE WHEN status!='ok' THEN 1 ELSE 0 END) AS errors," +
              " COALESCE(AVG(CASE WHEN status='ok' THEN latency_ms END),0) AS avg_latency_ms" +
              ' FROM usage WHERE ts >= ? AND ts < ?',
            [s, e],
          ) || {};
        return {
          requests: Number(row.requests || 0),
          tokens: Number(row.tokens || 0),
          prompt_tokens: Number(row.prompt_tokens || 0),
          completion_tokens: Number(row.completion_tokens || 0),
          errors: Number(row.errors || 0),
          avg_latency_ms: Math.round(Number(row.avg_latency_ms || 0)),
        };
      };
      const totals = agg(start, t + 1);
      const prev = agg(prevStart, start);
      const delta = (cur, old) => (old <= 0 ? null : Math.round(((cur - old) / old) * 1000) / 10);
      const byModel = this.store
        .all(
          'SELECT model, COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS tokens,' +
            " SUM(CASE WHEN status!='ok' THEN 1 ELSE 0 END) AS errors" +
            ' FROM usage WHERE ts >= ? AND ts < ? GROUP BY model ORDER BY tokens DESC LIMIT 20',
          [start, t + 1],
        )
        .map((r) => ({
          model: r.model || '-',
          requests: Number(r.requests || 0),
          tokens: Number(r.tokens || 0),
          errors: Number(r.errors || 0),
        }));
      const byAccount = this.store
        .all(
          "SELECT u.uid AS uid, COALESCE(a.nickname, '') AS nickname, COUNT(*) AS requests," +
            ' COALESCE(SUM(u.total_tokens),0) AS tokens,' +
            " SUM(CASE WHEN u.status!='ok' THEN 1 ELSE 0 END) AS errors" +
            ' FROM usage u LEFT JOIN accounts a ON a.uid = u.uid' +
            ' WHERE u.ts >= ? AND u.ts < ? GROUP BY u.uid ORDER BY tokens DESC LIMIT 20',
          [start, t + 1],
        )
        .map((r) => ({
          uid: r.uid || '-',
          nickname: r.nickname || r.uid || '-',
          requests: Number(r.requests || 0),
          tokens: Number(r.tokens || 0),
          errors: Number(r.errors || 0),
        }));
      const tzOff = -new Date().getTimezoneOffset() * 60;
      const hourBucket0 = Math.floor((t + tzOff) / 3600) * 3600 - 23 * 3600;
      const byHour = Array.from({ length: 24 }, (_, h) => ({
        hour: String(h).padStart(2, '0'),
        tokens: 0,
        requests: 0,
      }));
      const hourRows = this.store.all(
        'SELECT ((ts + ?) / 3600 - ?) AS bucket, COUNT(*) AS n, COALESCE(SUM(total_tokens),0) AS tokens ' +
          'FROM usage WHERE ts >= ? GROUP BY bucket',
        [tzOff, Math.floor(hourBucket0 / 3600), hourBucket0 - tzOff],
      );
      for (const r of hourRows) {
        const b = Math.trunc(Number(r.bucket));
        if (b >= 0 && b < 24) {
          byHour[b].tokens = Number(r.tokens || 0);
          byHour[b].requests = Number(r.n || 0);
        }
      }
      const deltas = {};
      for (const k of ['requests', 'tokens', 'prompt_tokens', 'completion_tokens', 'errors', 'avg_latency_ms']) {
        deltas[k] = delta(totals[k], prev[k]);
      }
      return json({
        days,
        generated_at: t,
        totals,
        delta: deltas,
        by_model: byModel,
        by_account: byAccount,
        by_hour: byHour,
      });
    });

    // mappings
    this.route('GET', '/api/mappings', () => json({ mappings: this.store.listMappings() }));

    this.route('POST', '/api/mappings', async (ctx) => {
      const b = (await ctx.json()) || {};
      const mid = this.store.createMapping(b);
      return json({ ok: true, id: mid });
    });

    this.route('PUT', '/api/mappings/:mid', async (ctx) => {
      const b = (await ctx.json()) || {};
      const fields = {};
      for (const k of ['alias', 'native_model', 'region', 'weight', 'streaming', 'enabled']) {
        if (k in b) fields[k] = b[k];
      }
      this.store.updateMapping(Number(ctx.params.mid), fields);
      return json({ ok: true });
    });

    this.route('DELETE', '/api/mappings/:mid', (ctx) => {
      this.store.deleteMapping(Number(ctx.params.mid));
      return json({ ok: true });
    });

    this.route('POST', '/api/mappings/batch', async (ctx) => {
      const b = (await ctx.json()) || {};
      const ids = b.ids || [];
      for (const mid of ids) this.store.updateMapping(Number(mid), { enabled: b.enabled ? 1 : 0 });
      return json({ ok: true, updated: ids.length });
    });

    // login
    this.route('POST', '/api/login', () => {
      const callback = `http://127.0.0.1:${this.cfg.port}/authorize`;
      const [url, pending] = this.svc.buildLoginUrl(callback);
      return json({ login_url: url, pending_id: pending, callback_url: callback });
    });

    this.route('POST', '/api/account/login/callback', async (ctx) => {
      const b = (await ctx.json()) || {};
      const url = b.callback_url || ctx.query.get('callback_url') || '';
      try {
        return json(await this.svc.saveLoginCallback(url));
      } catch (e) {
        return json({ error: { code: 'invalid_request', message: e && e.message ? e.message : String(e) } }, 400);
      }
    });

    this.route('GET', '/authorize', async (ctx) => {
      const url = `http://127.0.0.1:${this.cfg.port}${ctx.req.url}`;
      try {
        await this.svc.saveLoginCallback(url);
        return new Reply('', 303, { Location: '/accounts' });
      } catch (e) {
        return new Reply(
          `<h3>登录失败</h3><pre>${escapeHtml(e && e.message ? e.message : String(e))}</pre>`,
          400,
          { 'Content-Type': 'text/html; charset=utf-8' },
        );
      }
    });
  }

  setupStatic() {
    this.route('GET', '/insights', () => this.file('insights.html'));
    this.route('GET', '/accounts', () => this.file('accounts.html'));
    this.route('GET', '/models-page', () => this.file('models.html'));
    this.route('GET', '/gateway', () => this.file('gateway.html'));
    this.route('GET', '/', () => this.file('index.html'));
  }

  file(name) {
    const p = path.join(this.webDir, name);
    if (!fs.existsSync(p)) return new Reply('Not Found', 404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return new Reply(fs.readFileSync(p), 200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
  }

  serveStaticAsset(pathname) {
    const rel = pathname.slice('/static/'.length);
    const full = path.join(this.webDir, 'static', rel);
    const root = path.join(this.webDir, 'static');
    if (!full.startsWith(root)) return null;
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
    return new Reply(fs.readFileSync(full), 200, {
      'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
    });
  }

  // ---------------- 请求入口 ----------------
  async handle(req, res) {
    const started = Date.now();
    const corsEnabled = this.svc.settingBool('cors_enabled', true);
    const origin = this.svc.settingStr('cors_origin', '*');
    if (corsEnabled) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, X-Request-Id, x-api-key, anthropic-version, anthropic-beta',
      );
      res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    let pathname = '/';
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch {
      pathname = '/';
    }

    const ctx = this.makeContext(req, res, pathname, started);
    try {
      if (pathname.startsWith('/static/')) {
        const r = this.serveStaticAsset(pathname);
        if (r) return this.send(res, r);
      }
      const hit = this.match(req.method, pathname);
      if (hit) {
        ctx.params = hit.params;
        const out = await hit.handler(ctx);
        if (ctx.streaming) return;
        if (out) return this.send(res, out);
        return;
      }
      // SPA 兜底：静态资源 404，其余返回 index.html
      if (pathname.startsWith('/api/') || pathname.startsWith('/v1/')) {
        return this.send(res, json({ error: { code: 'not_found', message: '接口不存在' } }, 404));
      }
      return this.send(res, this.file('index.html'));
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      if (process.env.DEBUG_STACK) console.error('[handler error]', e && e.stack);
      if (ctx.streaming) {
        try {
          ctx.write('data: ' + JSON.stringify({ error: { message: msg, type: 'internal_error' } }) + '\n\n');
          ctx.end();
        } catch {
          /* ignore */
        }
        return;
      }
      if (!res.headersSent) {
        this.send(res, json({ error: { code: 'internal_error', message: msg } }, 500));
      } else {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
    }
  }

  makeContext(req, res, pathname, started) {
    const self = this;
    const url = new URL(req.url, 'http://127.0.0.1');
    const ctx = {
      req,
      res,
      params: {},
      query: url.searchParams,
      pathname,
      streaming: false,
      async json() {
        const raw = await readBody(req);
        if (!raw || !raw.length) return {};
        try {
          return JSON.parse(raw.toString('utf8'));
        } catch {
          return BAD_JSON;
        }
      },
      stream(contentType) {
        ctx.streaming = true;
        res.statusCode = 200;
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders && res.flushHeaders();
      },
      write(chunk) {
        if (!res.writableEnded) res.write(chunk);
      },
      end() {
        try {
          if (!res.writableEnded) res.end();
        } catch {
          /* ignore */
        }
      },
    };
    return ctx;
  }

  send(res, out) {
    let reply = out;
    if (!(out instanceof Reply)) {
      reply = json(out === undefined ? null : out, 200);
    }
    res.statusCode = reply.status;
    for (const [k, v] of Object.entries(reply.headers)) res.setHeader(k, v);
    if (reply.body === undefined || reply.body === null) {
      res.end();
      return;
    }
    res.end(reply.body);
  }
}

const BAD_JSON = Symbol('bad_json');

class Reply {
  constructor(body, status = 200, headers = {}) {
    // 兜底：任何漏写 JSON.stringify 的对象体都不会让 res.end 抛出 ERR_INVALID_ARG_TYPE
    if (body !== null && typeof body === 'object' && !Buffer.isBuffer(body)) {
      body = JSON.stringify(body);
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json; charset=utf-8';
    }
    this.body = body;
    this.status = status;
    this.headers = headers;
    if (typeof body === 'string' || Buffer.isBuffer(body)) {
      if (!this.headers['Content-Type']) this.headers['Content-Type'] = 'text/plain; charset=utf-8';
    }
  }
}

function json(data, status = 200) {
  return new Reply(JSON.stringify(data), status, { 'Content-Type': 'application/json; charset=utf-8' });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function lanAddress() {
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const ni of list || []) {
        if (ni.family === 'IPv4' && !ni.internal) return ni.address;
      }
    }
  } catch {
    /* ignore */
  }
  return '';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function createServer(app) {
  return http.createServer((req, res) => {
    app.handle(req, res);
  });
}

module.exports = { App, createServer, json, Reply };