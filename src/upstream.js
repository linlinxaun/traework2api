'use strict';
/** Trae 上游协议：SOLO/UG 头族、ExchangeToken、积分、模型目录、Chat。 */
const { normalizeRegion } = require('./config');
const {
  deviceIdFor,
  sessionIdFor,
  marketUserIdFor,
  uuid4,
  randomHex,
  isMaskedToken,
  expireAtFromExchange,
} = require('./crypto');

/** 与 Go math.Round(v*100)/100 一致（half away from zero）。 */
function round2(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const sign = n < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(n) * 100 + 1e-9)) / 100;
}

function asFloat(v) {
  if (v === null || v === undefined || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function asInt(v) {
  const f = asFloat(v);
  return f === null ? 0 : Math.trunc(f);
}

function dig(m, ...keys) {
  let cur = m;
  for (const k of keys) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

class UpstreamError extends Error {
  constructor(statusCode, body) {
    const text = String(body || '');
    super(`上游返回 ${statusCode}: ${text.slice(0, 4096)}`);
    this.statusCode = statusCode;
    this.body = text;
  }
}

const HIDDEN_MODELS = new Set([
  'computer_use_subagent',
  'browser_use_subagent',
  'aquila',
  'explore_sub_agent_v2',
  'file_search_agent',
  'work',
  'summary',
  'sagitta',
]);

/** 流式响应包装：逐行产出 SSE 文本行。 */
class StreamResponse {
  constructor(resp) {
    this.resp = resp;
    this.reader = resp.body ? resp.body.getReader() : null;
    this.decoder = new TextDecoder('utf-8');
    this.buffer = '';
    this.done = false;
  }

  async *lines() {
    if (!this.reader) return;
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.buffer += this.decoder.decode(value, { stream: true });
        let idx = this.buffer.indexOf('\n');
        while (idx >= 0) {
          let line = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          yield line;
          idx = this.buffer.indexOf('\n');
        }
      }
      this.buffer += this.decoder.decode();
      if (this.buffer) {
        const rest = this.buffer.endsWith('\r') ? this.buffer.slice(0, -1) : this.buffer;
        this.buffer = '';
        if (rest) yield rest;
      }
    } finally {
      this.done = true;
    }
  }

  async text() {
    if (!this.reader) return '';
    const chunks = [];
    for (;;) {
      const { value, done } = await this.reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  close() {
    // 注意：getReader() 会锁定 body，再调用 body.cancel() 会抛
    // ERR_INVALID_STATE(ReadableStream is locked)。而且 cancel() 返回 Promise，
    // try/catch 抓不到 rejection —— 之前正是这里未捕获导致服务子进程崩溃、界面黑屏卡死。
    // 只取消 reader（它持有锁）；没有 reader 时才回退到直接取消 body，且都吞掉 Promise 错误。
    try {
      if (this.reader) {
        Promise.resolve(this.reader.cancel()).catch(() => {});
      } else if (this.resp.body) {
        Promise.resolve(this.resp.body.cancel()).catch(() => {});
      }
    } catch {
      /* ignore */
    }
  }
}

class Upstream {
  constructor(cfg) {
    this.cfg = cfg;
  }

  close() {
    /* fetch 无需常驻连接池 */
  }

  // ---------------- hosts ----------------
  ugHostFor(a) {
    if (normalizeRegion(a.region) === 'intl') {
      const r = this.cfg.regions.intl || {};
      if (r.ug_host) return r.ug_host;
    }
    return this.cfg.cnUgHost;
  }

  oauthHost(a) {
    const rid = a.region || 'cn';
    const r = this.cfg.regions[rid] || this.cfg.regions[normalizeRegion(rid)];
    return r ? r.oauth_host : this.cfg.intlHost;
  }

  regionClientId(a) {
    const rid = a.region || 'cn';
    const r = this.cfg.regions[rid] || this.cfg.regions[normalizeRegion(rid)];
    return r ? r.client_id : this.cfg.regions.cn.client_id;
  }

  // ---------------- UG headers ----------------
  ugHeaders(a) {
    const uid = a.uid || '';
    const r = this.cfg.lookupRegion(a.region);
    const userRegion = r && r.user_region ? r.user_region : 'CN';
    return {
      Authorization: 'Cloud-IDE-JWT ' + (a.access_token || ''),
      Accept: '*/*',
      'Content-Type': 'application/json',
      'User-Agent': 'VSCode 1.107.1 (TRAE SOLO CN)',
      'X-Market-Client-Id': 'VSCode 1.107.1',
      'X-Market-User-Id': marketUserIdFor(uid),
      'X-Device-Id': deviceIdFor(uid),
      'Vscode-Sessionid': sessionIdFor(uid),
      'X-Lgw-Req-Sdk-Type': '3',
      'Package-Type': 'stable_cn',
      'X-Lscbd-Aid': '787976',
      'X-Lscbd-Platform': 'windows',
      'App-Version': '0.1.45',
      'X-Tt-Trace-Id': '00-' + randomHex(8) + '-01',
      'X-Request-Id': uuid4(),
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-Mode': 'no-cors',
      'Sec-Fetch-Site': 'none',
      'X-User-Region': userRegion,
    };
  }

  async ugRequest(url, a, body) {
    const payload = JSON.stringify(body === undefined || body === null ? {} : body);
    let resp;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: this.ugHeaders(a),
        body: payload,
        signal: AbortSignal.timeout(60000),
      });
    } catch (e) {
      throw new UpstreamError(502, String(e && e.message ? e.message : e));
    }
    const text = await resp.text();
    if (resp.status >= 400) throw new UpstreamError(resp.status, text.slice(0, 4096));
    try {
      return JSON.parse(text);
    } catch {
      throw new UpstreamError(502, '上游返回非 JSON: ' + text.slice(0, 512));
    }
  }

  // ---------------- Refresh / ExchangeToken ----------------
  async refresh(a) {
    const refreshToken = a.refresh_token || '';
    if (!refreshToken) throw new Error(`账号 ${a.uid || ''} 缺少 refresh_token，请重新登录`);
    if (isMaskedToken(refreshToken) || isMaskedToken(a.access_token || '')) {
      throw new Error(`账号 ${a.uid || ''} 的凭据是掩码占位符，请重新登录`);
    }
    const body = {
      ClientID: this.regionClientId(a),
      RefreshToken: refreshToken,
      ClientSecret: '-',
      UserID: '',
    };
    let resp;
    try {
      resp = await fetch(this.oauthHost(a) + '/cloudide/api/v3/trae/oauth/ExchangeToken', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Trae/0.1.43' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
    } catch (e) {
      throw new UpstreamError(502, String(e && e.message ? e.message : e));
    }
    const text = await resp.text();
    if (resp.status >= 400) throw new UpstreamError(resp.status, text.slice(0, 4096));
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new UpstreamError(502, 'ExchangeToken 返回非 JSON');
    }
    const res = dig(parsed, 'Result');
    if (!res || typeof res !== 'object') throw new Error('ExchangeToken 响应缺少 Result 节点');
    const access = res.Token;
    if (!access) throw new Error('ExchangeToken 未返回 Token');
    let newRefresh = res.RefreshToken;
    if (!newRefresh || isMaskedToken(newRefresh)) newRefresh = refreshToken;
    let expires = expireAtFromExchange(asInt(res.TokenExpireAt), asInt(res.TokenExpireDuration));
    if (expires <= 0) expires = Math.floor(Date.now() / 1000) + 3600;
    return [access, newRefresh, expires];
  }

  // ---------------- Credits ----------------
  packInactive(status) {
    return ['expired', 'terminated', 'inactive', '4', '5'].includes(String(status || '').toLowerCase());
  }

  parseCreditsSnapshot(data) {
    const packs = data.user_entitlement_pack_list;
    if (Array.isArray(packs) && packs.length) {
      let found = false;
      let unlimited = false;
      let totalLimit = 0;
      let used = 0;
      for (const pack of packs) {
        if (!pack || typeof pack !== 'object' || this.packInactive(pack.status)) continue;
        const bi = pack.entitlement_base_info || {};
        let quota = bi.quota;
        if (!quota) quota = dig(bi, 'product_extra', 'subscription_extra', 'quota');
        const limit = asFloat(dig(quota, 'credits_limit'));
        if (limit === null) continue;
        found = true;
        const u = asFloat(dig(pack, 'usage', 'credits_amount'));
        if (u !== null && u > 0) used += u;
        if (limit === -1) unlimited = true;
        else if (limit >= 0) totalLimit += limit;
      }
      if (found) {
        if (unlimited) return [-1, -1];
        return [round2(Math.max(0, totalLimit - used)), round2(totalLimit)];
      }
    }
    for (const p of [['usage_summary'], ['data', 'usage_summary']]) {
      const s = dig(data, ...p);
      if (s && typeof s === 'object') {
        const total = asFloat(s.total_amount);
        if (total !== null) {
          const consumed = asFloat(s.consumed_amount) || 0;
          return [round2(Math.max(0, total - consumed)), round2(total)];
        }
      }
    }
    if (Array.isArray(data.balance_summary)) {
      const v = asFloat(dig(data, 'balance_summary', 0, 'total_balance'));
      if (v !== null && v >= 0) return [round2(v), -1];
    }
    const v = asFloat(data.total_balance);
    if (v !== null && v >= 0) return [round2(v), -1];
    throw new Error('积分响应缺少 usage_summary 节点');
  }

  async creditsSnapshot(a) {
    if (normalizeRegion(a.region) === 'intl') return [-1, -1];
    const data = await this.ugRequest(this.ugHostFor(a) + '/trae/api/v2/pay/ide_user_ent_usage', a, {
      require_usage: true,
      req_source: 1,
    });
    return this.parseCreditsSnapshot(data);
  }

  async checkinStatus(a) {
    return this.ugRequest(this.ugHostFor(a) + '/trae/api/v2/ug/checkin_credits/status', a);
  }

  async checkinClaim(a) {
    return this.ugRequest(this.ugHostFor(a) + '/trae/api/v2/ug/checkin_credits/claim', a);
  }

  // ---------------- Models ----------------
  isChatConfig(obj) {
    if (!obj || typeof obj !== 'object') return false;
    const usage = String(obj.usage || '').trim().toLowerCase();
    if (usage && usage !== 'chat_completion') return false;
    if (obj.custom_models) return false;
    const name = String(obj.config_name || obj.name || '').trim();
    if (!name || HIDDEN_MODELS.has(name)) return false;
    if (name.toLowerCase().startsWith('custom_model')) return false;
    if (name.toLowerCase().includes('agent')) return false;
    return true;
  }

  async models() {
    return this.modelsWithAccount(null);
  }

  async modelsWithAccount(account) {
    const body = {
      function: 'solo_work_remote',
      config_names: null,
      need_prompt: false,
      current_config_info: null,
      poly_prompt: true,
      mode_type: null,
      agent_type: null,
    };
    let resp;
    try {
      resp = await fetch(this.cfg.cnAgentHost + '/api/ide/v1/get_detail_param', {
        method: 'POST',
        headers: this.soloHeaders(account || {}, false),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
    } catch (e) {
      throw new UpstreamError(502, String(e && e.message ? e.message : e));
    }
    const text = await resp.text();
    if (resp.status >= 400) throw new UpstreamError(resp.status, text.slice(0, 4096));
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new UpstreamError(502, '模型列表返回非 JSON');
    }
    const items = dig(data, 'config_info_list') || dig(data, 'data', 'config_info_list');
    if (!Array.isArray(items)) throw new Error('模型列表格式异常');
    const out = [];
    const seen = new Set();
    for (const item of items) {
      if (!this.isChatConfig(item)) continue;
      const mid = String(item.config_name || item.name || '').trim();
      if (mid && !seen.has(mid)) {
        seen.add(mid);
        out.push({ id: mid, object: 'model', created: 0, owned_by: 'trae' });
      }
    }
    return out;
  }

  // ---------------- SOLO headers & Chat ----------------
  soloHeaders(a, stream = true) {
    const token = a.access_token || '';
    const uid = a.uid || '';
    const reqId = uuid4();
    const trace = reqId.replace(/-/g, '').slice(0, 32);
    const device = uid ? deviceIdFor(uid) : randomHex(8);
    const machine = uid ? sessionIdFor(uid).slice(0, 32) : randomHex(16);
    const h = {
      Accept: stream ? 'text/event-stream' : 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'Trae/0.1.43',
      Authorization: 'Cloud-IDE-JWT ' + token,
      'X-Cloudide-Token': token,
      'X-Ide-Token': token,
      'X-App-Id': this.cfg.cnAppId,
      'X-App-Version': '0.1.43',
      'X-Ide-Version': '0.1.43',
      'X-Ide-Version-Code': '20260716',
      'X-App-Version-Code': '20260716',
      'X-Ide-Version-Type': 'stable',
      'X-Device-Type': 'windows',
      'X-OS-Version': 'Windows 11 Pro',
      'X-Device-Brand': '83DG',
      'Request-Traffic-Type': 'prod',
      'X-Plugin-Channel': 'icube-ai',
      'X-Device-Id': device,
      'X-Machine-Id': machine,
      'X-Request-Id': reqId,
      'X-Trae-Request-Id': reqId,
      'X-Custom-Trace-Id': trace,
      'X-Flow-Traceparent': `04-${trace}-${trace.slice(0, 16)}-01`,
    };
    if (uid) h['X-Uid'] = uid;
    return h;
  }

  normalizeMessages(messages) {
    const out = [];
    for (const m of messages || []) {
      if (!m || typeof m !== 'object') continue;
      let role = m.role || 'user';
      if (role === 'developer') role = 'system';
      const content = m.content;
      let norm;
      if (typeof content === 'string') {
        norm = [{ type: 'text', text: content }];
      } else if (Array.isArray(content)) {
        norm = [];
        for (let item of content) {
          if (typeof item === 'string') norm.push({ type: 'text', text: item });
          else if (item && typeof item === 'object') {
            if (!('type' in item)) item = { type: 'text', text: item.text || '' };
            norm.push(item);
          }
        }
      } else {
        norm = [{ type: 'text', text: '' }];
      }
      const msg = { role, content: norm };
      const tcs = m.tool_calls;
      if (Array.isArray(tcs) && tcs.length) {
        const normTcs = [];
        for (const tc of tcs) {
          if (!tc || typeof tc !== 'object') {
            normTcs.push(tc);
            continue;
          }
          const tc2 = { ...tc };
          if ('function' in tc2) {
            tc2.function_call = tc2.function;
            delete tc2.function;
          }
          normTcs.push(tc2);
        }
        msg.tool_calls = normTcs;
      }
      if (m.tool_call_id) msg.tool_call_id = m.tool_call_id;
      if (m.name) msg.name = m.name;
      out.push(msg);
    }
    return out;
  }

  normalizeTools(tools) {
    if (!Array.isArray(tools)) return tools;
    return tools.map((tool) => {
      if (!tool || typeof tool !== 'object') return tool;
      const t = { ...tool };
      const fn = t.function;
      if (fn && typeof fn === 'object') {
        const fn2 = { ...fn };
        const params = fn2.parameters;
        if (params !== undefined && params !== null && typeof params !== 'string') {
          fn2.parameters = JSON.stringify(params);
        }
        t.function = fn2;
      }
      return t;
    });
  }

  async chat(a, model, messages, extra, firstByteTimeout = 60) {
    const sid = uuid4();
    const payload = {
      messages: this.normalizeMessages(messages),
      model,
      config_name: model,
      function: 'solo_work_remote',
      stream: true,
      request_id: sid,
      session_id: sid,
    };
    const allowed = [
      'temperature',
      'max_tokens',
      'max_completion_tokens',
      'top_p',
      'stop',
      'response_format',
      'parallel_tool_calls',
      'tools',
      'tool_choice',
    ];
    for (const k of allowed) {
      let v = (extra || {})[k];
      if (v === undefined || v === null) continue;
      if (k === 'tools') v = this.normalizeTools(v);
      else if (k === 'tool_choice' && typeof v !== 'string') v = JSON.stringify(v);
      payload[k] = v;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, firstByteTimeout) * 1000);
    let resp;
    try {
      resp = await fetch(this.cfg.cnAgentHost + '/api/agent/v3/llm_utils_chat', {
        method: 'POST',
        headers: this.soloHeaders(a, true),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      throw new UpstreamError(502, String(e && e.message ? e.message : e));
    }
    clearTimeout(timer);
    if (resp.status >= 400) {
      const body = await resp.text().catch(() => '');
      throw new UpstreamError(resp.status, body.slice(0, 4096));
    }
    return new StreamResponse(resp);
  }
}

module.exports = { Upstream, UpstreamError, round2, asFloat, asInt, dig, StreamResponse };