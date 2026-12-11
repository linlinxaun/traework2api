'use strict';
/** 业务层：聊天主流程（重试、SSE 转换）、账号/积分/签到/自动换号、登录。 */
const { normalizeRegion } = require('./config');
const { randomHex, uuid4, regionFromUid, expireAtFromExchange, isMaskedToken } = require('./crypto');
const { Upstream, UpstreamError, asInt, dig } = require('./upstream');
const { compressToolOutputs, estimateRequestTokens, looksHeavy, slimMessages } = require('./optimize');

const STATIC_MODELS = [
  'glm-5.2', 'glm-5.3', 'glm-5', 'glm-5.4', 'glm-5.3-flash',
  'deepseek-v4.1-flash', 'DeepSeek-V4-Pro', 'kimi-k3', 'kimi-k3.1-pro',
  'qwen4-max', 'minimax-m4', 'Doubao-Seed-2.1-Pro',
];

const nowSec = () => Math.floor(Date.now() / 1000);

function truncate(s, n) {
  return String(s === undefined || s === null ? '' : s).slice(0, n);
}

function openaiChunk(chunkId, model, delta, finishReason) {
  return {
    id: chunkId,
    object: 'chat.completion.chunk',
    created: nowSec(),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

/** 把上游私有 SSE 事件转成标准 OpenAI chunk。state 持有 has_tools / usage。 */
function convertUpstreamEvent(eventType, payload, chunkId, model, state) {
  let data;
  try {
    data = JSON.parse(payload);
  } catch {
    return [null, false, ''];
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [null, false, ''];
  if (eventType === 'output') {
    const delta = {};
    let text = '';
    const r = data.response;
    if (typeof r === 'string' && r) {
      delta.content = r;
      text = r;
    }
    const rc = data.reasoning_content;
    if (typeof rc === 'string' && rc) {
      delta.reasoning_content = rc;
      if (!text) text = rc;
    }
    const tcs = data.tool_calls;
    if (Array.isArray(tcs) && tcs.length) {
      const norm = [];
      for (const item of tcs) {
        if (!item || typeof item !== 'object') {
          norm.push(item);
          continue;
        }
        const tc = { ...item };
        if ('function_call' in tc) {
          tc.function = tc.function_call;
          delete tc.function_call;
        }
        norm.push(tc);
      }
      delta.tool_calls = norm;
      state.has_tools = true;
    }
    if (!Object.keys(delta).length) return [null, false, ''];
    return [openaiChunk(chunkId, model, delta, null), true, text];
  }
  if (eventType === 'done') {
    let reason = data.finish_reason || 'stop';
    if (state.has_tools) reason = 'tool_calls';
    return [openaiChunk(chunkId, model, {}, reason), true, ''];
  }
  if (eventType === 'token_usage') {
    state.usage = {
      prompt_tokens: asInt(data.prompt_tokens),
      completion_tokens: asInt(data.completion_tokens),
      total_tokens: asInt(data.total_tokens),
    };
    return [null, false, ''];
  }
  if (eventType === 'error') {
    const msg = data.message || data.error || '上游错误';
    const code = asInt(data.code);
    const errChunk = {
      id: chunkId,
      object: 'chat.completion.chunk',
      created: nowSec(),
      model,
      choices: [],
      error: { message: `上游返回 ${code}: ${msg}`, type: 'upstream_error', code },
    };
    return [errChunk, true, ''];
  }
  return [null, false, ''];
}

class UpstreamEventError extends Error {
  constructor(code, message) {
    super(`上游返回 ${code}: ${message}`);
    this.code = code;
    this.message = message;
  }
}

/** 从非流式上游响应（实为 SSE）收集 content / reasoning / tool_calls。 */
function collectUpstreamMessage(raw) {
  const content = [];
  const reasoning = [];
  const aggs = new Map();
  const order = [];
  let eventType = '';
  for (const rawLine of String(raw).split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('event:')) {
      eventType = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    if (eventType === 'error') {
      let code = 0;
      let msg = payload.slice(0, 500);
      try {
        const err = JSON.parse(payload);
        code = asInt(err.code);
        msg = String(err.message || err.error || '上游错误');
      } catch {
        /* ignore */
      }
      throw new UpstreamEventError(code, msg);
    }
    if (eventType !== 'output') continue;
    let data;
    try {
      data = JSON.parse(payload);
    } catch {
      continue;
    }
    if (!data || typeof data !== 'object') continue;
    if (typeof data.response === 'string') content.push(data.response);
    if (typeof data.reasoning_content === 'string') reasoning.push(data.reasoning_content);
    const tcs = data.tool_calls;
    if (Array.isArray(tcs)) {
      for (const item of tcs) {
        if (!item || typeof item !== 'object') continue;
        const ident = item.id || '';
        const fn = item.function_call || item.function || {};
        const name = fn && typeof fn === 'object' ? fn.name || '' : '';
        const idxOk = item.index !== undefined && item.index !== null && asInt(item.index) >= 0;
        const key = idxOk ? 'idx:' + asInt(item.index) : 'id:' + ident + '|' + name;
        if (!aggs.has(key)) {
          aggs.set(key, { id: [], name: [], args: [] });
          order.push(key);
        }
        const agg = aggs.get(key);
        if (ident) agg.id.push(ident);
        if (fn && typeof fn === 'object') {
          if (fn.name) agg.name.push(fn.name);
          if (typeof fn.arguments === 'string') agg.args.push(fn.arguments);
        }
      }
    }
  }
  const toolCalls = order.map((key, i) => {
    const a = aggs.get(key);
    return {
      id: a.id.join(''),
      type: 'function',
      index: i,
      function: { name: a.name.join(''), arguments: a.args.join('') },
    };
  });
  const c = content.join('');
  const r = reasoning.join('');
  if (c || r || toolCalls.length) return [c, r, toolCalls];
  try {
    const obj = JSON.parse(String(raw));
    const msg = dig(obj, 'choices', 0, 'message');
    if (msg && typeof msg === 'object') {
      return [msg.content || '', msg.reasoning_content || '', msg.tool_calls || []];
    }
  } catch {
    /* ignore */
  }
  return ['', '', []];
}

const nullLogger = {
  info() {},
  warning() {},
  error() {},
  debug() {},
};

class Service {
  constructor(cfg, store, log) {
    this.cfg = cfg;
    this.store = store;
    this.upstream = new Upstream(cfg);
    this.log = log || nullLogger;
    this.refreshLock = Promise.resolve();
    this.switchLock = Promise.resolve();
    this.lastSwitchAt = 0;
    this.manualSwitchUntil = 0;
    this.rrCounter = 0;
    this.mapCounter = 0;
    this.ensureModels();
  }

  // ---------------- config helpers ----------------
  settingBool(key, def = false) {
    const v = this.store.getSetting(key).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'off'].includes(v)) return false;
    return def;
  }

  settingInt(key, def) {
    const raw = this.store.getSetting(key).trim();
    if (!raw) return def;
    const n = Number.parseInt(raw, 10);
    return Number.isNaN(n) ? def : n;
  }

  settingStr(key, def) {
    return this.store.getSetting(key).trim() || def;
  }

  routeConfig() {
    let strategy = this.settingStr('route_strategy', 'weighted');
    if (!['weighted', 'active'].includes(strategy)) strategy = 'weighted';
    let timeout = this.settingInt('route_timeout_seconds', 30);
    if (timeout < 1) timeout = 30;
    let retries = this.settingInt('route_retries', 2);
    if (retries < 0) retries = 2;
    let upstreamTimeout = this.settingInt('upstream_timeout_seconds', this.cfg.upstreamTimeout);
    if (upstreamTimeout < 1) upstreamTimeout = this.cfg.upstreamTimeout;
    return { strategy, timeout, retries, upstream: upstreamTimeout };
  }

  autoSwitchCfg() {
    let enabled = this.cfg.autoSwitchEnabled;
    const v = this.store.getSetting('auto_switch_enabled').trim().toLowerCase();
    if (v === '0' || v === 'false') enabled = false;
    else if (v === '1' || v === 'true') enabled = true;
    return {
      enabled,
      threshold: Number(this.settingInt('autoswitch_threshold', this.cfg.autoSwitchThreshold)),
      interval: this.settingInt('autoswitch_interval_minutes', 10),
    };
  }

  ensureModels() {
    if (this.store.modelCount() === 0) {
      this.store.replaceModels(
        STATIC_MODELS.map((m) => ({ id: m, object: 'model', created: 0, owned_by: 'trae' })),
      );
    }
  }

  // ---------------- model mapping ----------------
  defaultModel() {
    const v = this.settingStr('default_model', '');
    if (v) return v;
    const ids = this.store.listModels().map((m) => m.id);
    if (ids.includes('deepseek-v4.1-flash')) return 'deepseek-v4.1-flash';
    return ids.length ? ids[0] : '';
  }

  resolveModel(alias) {
    const ms = this.store.listMappings(true).filter((m) => m.alias === alias);
    if (!ms.length) {
      if (this.store.listModels().some((m) => m.id === alias)) return [alias, null];
      const fallback = this.defaultModel();
      if (fallback && fallback !== alias) return [fallback, null];
      return [alias, null];
    }
    if (ms.length === 1) return [ms[0].native_model, ms[0]];
    const total = ms.reduce((a, m) => a + (m.weight || 100), 0);
    if (total <= 0) return [ms[0].native_model, ms[0]];
    this.mapCounter += 1;
    let n = (this.mapCounter - 1) % total;
    for (const m of ms) {
      n -= m.weight || 100;
      if (n < 0) return [m.native_model, m];
    }
    const last = ms[ms.length - 1];
    return [last.native_model, last];
  }

  // ---------------- candidates / pick ----------------
  candidates(region = '') {
    const cfg = this.autoSwitchCfg();
    const minCredits = cfg.enabled ? cfg.threshold : 0;
    const out = [];
    for (const a of this.store.listAccounts()) {
      if (!a.enabled || a.status === 'exhausted') continue;
      const credits = a.credits || 0;
      if (credits < 0 || credits <= minCredits) continue;
      if ((a.weight || 0) <= 0) continue;
      if (region && a.region !== region) continue;
      out.push(a);
    }
    return out;
  }

  pick(region = '', tried) {
    const used = tried || new Set();
    const active = this.store.activeAccount();
    if (
      active &&
      !used.has(active.uid) &&
      active.enabled &&
      active.status !== 'exhausted' &&
      (active.weight || 0) > 0 &&
      (active.credits || 0) > 0 &&
      (!region || active.region === region)
    ) {
      return active;
    }
    const cands = this.candidates(region).filter((c) => !used.has(c.uid));
    if (!cands.length) throw new Error('没有可用账号');
    if (this.routeConfig().strategy === 'active') return cands[0];
    const total = cands.reduce((a, c) => a + (c.weight || 100), 0);
    this.rrCounter += 1;
    let n = (this.rrCounter - 1) % total;
    for (const c of cands) {
      n -= c.weight || 100;
      if (n < 0) return c;
    }
    return cands[cands.length - 1];
  }

  // ---------------- token freshness ----------------
  canRefresh(a) {
    return (
      !!a.refresh_token &&
      !isMaskedToken(a.refresh_token) &&
      !isMaskedToken(a.access_token || '')
    );
  }

  async refreshAccount(uid) {
    const run = async () => {
      const a = this.store.getAccount(uid);
      if (!a) return;
      const [access, refresh, expires] = await this.upstream.refresh(a);
      this.store.updateTokens(uid, access, refresh, expires);
    };
    const p = this.refreshLock.then(run, run);
    this.refreshLock = p.catch(() => {});
    return p;
  }

  async ensureFreshToken(a) {
    if (!this.canRefresh(a) || (a.expires_at || 0) > nowSec() + 3600) return a;
    try {
      await this.refreshAccount(a.uid);
      return this.store.getAccount(a.uid) || a;
    } catch (e) {
      this.log.warning(`token 续期失败，沿用现有凭据 uid=${a.uid} err=${e && e.message ? e.message : e}`);
      return a;
    }
  }

  // ---------------- 请求优化 ----------------
  pickAutoModel(messages, tools) {
    const ids = new Set(this.store.listModels().map((m) => m.id));
    let heavy = this.settingStr('smart_model_heavy', 'DeepSeek-V4-Pro');
    let light = this.settingStr('smart_model_light', 'glm-5.3-flash');
    if (!ids.has(heavy)) heavy = this.defaultModel();
    if (!ids.has(light)) light = this.defaultModel();
    let tokens = 0;
    try {
      tokens = estimateRequestTokens(messages, tools);
    } catch {
      tokens = 0;
    }
    if (tokens >= this.settingInt('smart_threshold_tokens', 8000)) return heavy;
    let lastUser = '';
    for (let i = (messages || []).length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m && typeof m === 'object' && m.role === 'user') {
        const c = m.content;
        if (typeof c === 'string') lastUser = c;
        else if (c !== undefined && c !== null) {
          try {
            lastUser = JSON.stringify(c);
          } catch {
            lastUser = String(c);
          }
        }
        break;
      }
    }
    return looksHeavy(lastUser) ? heavy : light;
  }

  optimizeRequest(req) {
    let model = req.model || '';
    let messages = req.messages || [];
    if (model === 'auto' || model === 'smart') {
      model = this.settingBool('smart_routing', true)
        ? this.pickAutoModel(messages, req.tools)
        : this.defaultModel();
    }
    if (this.settingBool('optimize_tool_compress', false)) {
      messages = compressToolOutputs(messages, this.settingInt('optimize_tool_max_chars', 1200));
    }
    const ctxMax = this.settingInt('optimize_ctx_max_tokens', 0);
    if (ctxMax > 0) {
      [messages] = slimMessages(messages, ctxMax, this.settingInt('optimize_ctx_keep_recent', 8));
    }
    req.model = model;
    req.messages = messages;
    return [model, messages];
  }

  extraOf(req) {
    const extra = {};
    for (const k of [
      'temperature', 'max_tokens', 'max_completion_tokens', 'top_p',
      'stop', 'response_format', 'parallel_tool_calls', 'tools', 'tool_choice',
    ]) {
      if (req[k] !== undefined && req[k] !== null) extra[k] = req[k];
    }
    return extra;
  }

  // ---------------- Chat (async SSE) ----------------
  async *chatStream(req) {
    const t0 = Date.now();
    const [model, messages] = this.optimizeRequest(req);
    let promptTokens = 0;
    try {
      promptTokens = estimateRequestTokens(messages, req.tools);
    } catch {
      promptTokens = 0;
    }
    if (this.autoSwitchCfg().enabled) {
      try {
        this.autoSwitch();
      } catch {
        /* ignore */
      }
    }
    const [native, mapping] = this.resolveModel(model);
    const region = mapping ? mapping.region || '' : '';
    let stream = !!req.stream;
    if (mapping && !mapping.streaming) stream = false;
    const rc = this.routeConfig();
    const timeout = Math.max(rc.timeout, rc.upstream, this.cfg.upstreamTimeout);
    const extra = this.extraOf(req);
    let usable = rc.retries + 1;
    const candCount = this.candidates(region).length;
    if (candCount > 0 && candCount < usable) usable = candCount + 1;
    const tried = new Set();
    let resp = null;
    let chosen = {};
    let lastErr = null;
    for (let i = 0; i < usable; i += 1) {
      try {
        const last = i === usable - 1;
        let a;
        if (last) {
          a = this.store.healthyAccount();
          if (!a) throw new Error('没有可用账号');
        } else {
          a = this.pick(region, tried);
          let guard = 0;
          while (a && tried.has(a.uid) && guard < 50) {
            a = this.pick(region, tried);
            guard += 1;
          }
        }
        if (!a) throw new Error('没有可用账号');
        tried.add(a.uid);
        chosen = a;
        a = await this.ensureFreshToken(a);
        try {
          resp = await this.upstream.chat(a, native, messages, extra, timeout);
        } catch (e) {
          if (e instanceof UpstreamError && e.statusCode === 401 && this.canRefresh(a)) {
            await this.refreshAccount(a.uid);
            const fresh = this.store.getAccount(a.uid);
            if (fresh) resp = await this.upstream.chat(fresh, native, messages, extra, timeout);
            else throw e;
          } else {
            throw e;
          }
        }
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!resp) {
      const code = lastErr instanceof UpstreamError ? lastErr.statusCode : 502;
      this.store.addUsage({
        uid: chosen.uid || '',
        model,
        status: 'error',
        code,
        latency_ms: Date.now() - t0,
        prompt_tokens: promptTokens,
        preview: truncate(lastErr ? String(lastErr.message || lastErr) : '', 2048),
      });
      throw lastErr || new Error('上游请求失败');
    }

    const chunkId = 'chatcmpl-' + randomHex(8);
    const state = { has_tools: false, usage: null };
    yield 'data: ' + JSON.stringify(openaiChunk(chunkId, model, { role: 'assistant', content: '' }, null)) + '\n\n';
    const reasoningBuf = [];
    let hasRealContent = false;
    let totalText = 0;
    let preview = '';
    let eventType = '';
    let finishSent = false;
    try {
      for await (const rawLine of resp.lines()) {
        const line = rawLine;
        if (line.startsWith('event:')) {
          eventType = line.slice(6).trim();
          continue;
        }
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        const [chunk, ok, text] = convertUpstreamEvent(eventType, payload, chunkId, model, state);
        if (ok && chunk) {
          if (eventType === 'error') {
            const errMsg = (chunk.error || {}).message || '上游错误';
            this.store.addUsage({
              uid: chosen.uid || '',
              model,
              status: 'error',
              code: 502,
              latency_ms: Date.now() - t0,
              prompt_tokens: promptTokens,
              preview: truncate(errMsg, 2048),
            });
            yield 'data: ' + JSON.stringify(chunk) + '\n\n';
            yield 'data: [DONE]\n\n';
            return;
          }
          const choices = chunk.choices || [];
          if (choices.length && choices[0].finish_reason) {
            if (finishSent) continue;
            finishSent = true;
          }
          const delta = (choices.length ? choices[0].delta : {}) || {};
          if (typeof delta.content === 'string' && delta.content) hasRealContent = true;
          if (typeof delta.reasoning_content === 'string') reasoningBuf.push(delta.reasoning_content);
          totalText += text.length;
          if (!preview && text) preview = truncate(text, 2048);
          yield 'data: ' + JSON.stringify(chunk) + '\n\n';
        }
      }
    } finally {
      resp.close();
    }
    if (!hasRealContent && reasoningBuf.length) {
      const text = reasoningBuf.join('');
      yield 'data: ' + JSON.stringify(openaiChunk(chunkId, model, { content: text }, null)) + '\n\n';
      if (!preview) preview = truncate(text, 2048);
    }
    const finish = state.has_tools ? 'tool_calls' : 'stop';
    if (!finishSent) {
      yield 'data: ' + JSON.stringify(openaiChunk(chunkId, model, {}, finish)) + '\n\n';
    }
    if (req.stream_options && req.stream_options.include_usage && state.usage) {
      const usageChunk = {
        id: chunkId,
        object: 'chat.completion.chunk',
        created: nowSec(),
        model,
        choices: [],
        usage: state.usage,
      };
      yield 'data: ' + JSON.stringify(usageChunk) + '\n\n';
    }
    yield 'data: [DONE]\n\n';
    const completion = Math.max(1, Math.floor(totalText / 4));
    this.store.addUsage({
      uid: chosen.uid || '',
      model,
      status: 'ok',
      code: 200,
      latency_ms: Date.now() - t0,
      prompt_tokens: promptTokens,
      completion_tokens: completion,
      total_tokens: completion + promptTokens,
      preview,
    });
    if (chosen.uid) this.store.touchLastSeen(chosen.uid, nowSec());
    this.refreshCreditsAsync(chosen.uid || '');
  }

  async chatJson(req) {
    const t0 = Date.now();
    const [model, messages] = this.optimizeRequest(req);
    let promptTokens = 0;
    try {
      promptTokens = estimateRequestTokens(messages, req.tools);
    } catch {
      promptTokens = 0;
    }
    const [native] = this.resolveModel(model);
    const rc = this.routeConfig();
    const timeout = Math.max(rc.timeout, rc.upstream, this.cfg.upstreamTimeout);
    const extra = this.extraOf(req);
    let raw = '';
    let chosen = {};
    let lastErr = null;
    for (let i = 0; i < rc.retries + 1; i += 1) {
      try {
        let a = i === rc.retries ? this.store.healthyAccount() : this.pick();
        if (!a) throw new Error('没有可用账号');
        chosen = a;
        a = await this.ensureFreshToken(a);
        const resp = await this.upstream.chat(a, native, messages, extra, timeout);
        try {
          raw = await resp.text();
        } finally {
          resp.close();
        }
        let eventType = '';
        let sseErr = null;
        for (const rl of raw.split('\n')) {
          const line = rl.trim();
          if (line.startsWith('event:')) eventType = line.slice(6).trim();
          else if (eventType === 'error' && line.startsWith('data:')) {
            try {
              const obj = JSON.parse(line.slice(5).trim());
              sseErr = [asInt(obj.code), String(obj.message || obj.error || '上游错误')];
            } catch {
              sseErr = [0, line.slice(5).trim().slice(0, 500)];
            }
            break;
          }
        }
        if (sseErr) {
          throw new Error(`上游返回 ${sseErr[0]}: ${sseErr[1]}`);
        }
        break;
      } catch (e) {
        if (e instanceof UpstreamEventError) throw new Error(e.message);
        if (e && e.message === '没有可用账号') throw e;
        // 上游 SSE 内 error 事件（限流等）：直接上抛，换号重试只会加重限流。
        if (e && /^上游返回 \d+:/.test(String(e.message || ''))) throw e;
        lastErr = e;
      }
    }
    if (!raw) throw new Error(lastErr ? `上游请求失败：${lastErr.message || lastErr}` : '上游请求失败');
    let [content, reasoning, tcs] = collectUpstreamMessage(raw);
    if (!content && reasoning) content = reasoning;
    if (!content && (!tcs || !tcs.length)) {
      throw new Error('上游返回空内容（未产出文本或工具调用，请稍后重试）');
    }
    const message = { role: 'assistant', content };
    if (reasoning) message.reasoning_content = reasoning;
    const finish = tcs && tcs.length ? 'tool_calls' : 'stop';
    if (tcs && tcs.length) message.tool_calls = tcs;
    const result = {
      id: 'chatcmpl-' + randomHex(8),
      object: 'chat.completion',
      created: nowSec(),
      model,
      choices: [{ index: 0, message, finish_reason: finish }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    let eventType = '';
    for (const rl of raw.split('\n')) {
      const line = rl.trim();
      if (line.startsWith('event:')) eventType = line.slice(6).trim();
      else if (line.startsWith('data:') && eventType === 'token_usage') {
        try {
          const u = JSON.parse(line.slice(5).trim());
          const total =
            asInt(u.total_tokens) || asInt(u.prompt_tokens) + asInt(u.completion_tokens);
          result.usage = {
            prompt_tokens: asInt(u.prompt_tokens),
            completion_tokens: asInt(u.completion_tokens),
            total_tokens: total,
          };
        } catch {
          /* ignore */
        }
      }
    }
    const completion = Math.max(1, Math.floor(content.length / 4));
    this.store.addUsage({
      uid: chosen.uid || '',
      model,
      status: 'ok',
      code: 200,
      latency_ms: Date.now() - t0,
      prompt_tokens: promptTokens,
      completion_tokens: completion,
      total_tokens: completion + promptTokens,
      preview: truncate(content, 2048),
    });
    if (chosen.uid) this.store.touchLastSeen(chosen.uid, nowSec());
    this.refreshCreditsAsync(chosen.uid || '');
    return result;
  }

  // ---------------- credits ----------------
  async creditsSnapshotWithRefresh(a) {
    a = await this.ensureFreshToken(a);
    try {
      return await this.upstream.creditsSnapshot(a);
    } catch (e) {
      if (e instanceof UpstreamError && this.canRefresh(a)) {
        try {
          await this.refreshAccount(a.uid);
          const fresh = this.store.getAccount(a.uid);
          if (fresh) return await this.upstream.creditsSnapshot(fresh);
        } catch {
          /* ignore */
        }
      }
      return [-1, -1];
    }
  }

  async scanCredits() {
    const results = {};
    for (const a of this.store.listAccounts()) {
      const uid = a.uid;
      if (normalizeRegion(a.region) === 'intl') {
        results[uid] = -1;
        this.store.updateCredits(uid, -1);
        continue;
      }
      try {
        const [remaining, total] = await this.creditsSnapshotWithRefresh(a);
        if (remaining < 0) throw new Error('查询失败');
        this.store.markOnline(uid);
        this.store.updateCreditsSnapshot(uid, remaining, total);
        results[uid] = remaining;
      } catch (e) {
        this.log.warning(`积分扫描失败 uid=${uid} err=${e && e.message ? e.message : e}`);
        results[uid] = -1;
        this.store.updateCredits(uid, -1);
      }
    }
    if (this.autoSwitchCfg().enabled) {
      try {
        this.autoSwitch();
      } catch {
        /* ignore */
      }
    }
    return results;
  }

  async probeCredits(uid) {
    const a = this.store.getAccount(uid);
    if (!a) throw new Error('账号不存在');
    const t0 = Date.now();
    const [remaining, total] = await this.creditsSnapshotWithRefresh(a);
    return [remaining, total, (Date.now() - t0) / 1000];
  }

  refreshCreditsAsync(uid) {
    if (!uid) return;
    setImmediate(async () => {
      try {
        const a = this.store.getAccount(uid);
        if (!a || normalizeRegion(a.region) === 'intl') return;
        const [f, t] = await this.creditsSnapshotWithRefresh(a);
        if (f >= 0) this.store.updateCreditsSnapshot(uid, f, t);
      } catch {
        /* ignore */
      }
    });
  }

  // ---------------- auto switch ----------------
  autoSwitch() {
    const cfg = this.autoSwitchCfg();
    if (!cfg.enabled) return;
    const t = nowSec();
    if (t < this.manualSwitchUntil || t - this.lastSwitchAt < 600) return;
    const active = this.store.activeAccount();
    if (!active) return;
    const ac = active.credits === undefined || active.credits === null ? -1 : active.credits;
    if (ac < 0 || !active.credits_at) return;
    if (ac >= cfg.threshold) return;
    let best = null;
    for (const a of this.store.listAccounts()) {
      if (a.uid === active.uid || !a.enabled || a.status === 'exhausted') continue;
      const c = a.credits === undefined || a.credits === null ? -1 : a.credits;
      if (c < 0 || !a.credits_at) continue;
      if (normalizeRegion(a.region) === 'intl') continue;
      const minGain = Math.max(10, ac * 0.2);
      if (c < ac + minGain) continue;
      if (!best || c > best.credits) best = a;
    }
    if (best) {
      this.store.setActive(best.uid);
      this.lastSwitchAt = t;
      this.log.info(
        `自动换号 frm=${active.uid} from_credits=${ac} to=${best.uid} to_credits=${best.credits} threshold=${cfg.threshold}`,
      );
    }
  }

  async switchAccount(uid) {
    const a = this.store.getAccount(uid);
    if (!a) return [false, '账号不存在'];
    if (!a.enabled) return [false, '账号已停用'];
    this.store.setActive(uid);
    this.lastSwitchAt = nowSec();
    this.manualSwitchUntil = nowSec() + 1800;
    let message = '';
    if (this.settingBool('checkin_after_switch')) {
      const r = await this.checkinAccount(a);
      message = r.message || '';
    }
    this.refreshCreditsAsync(uid);
    return [true, message];
  }

  // ---------------- checkin ----------------
  async checkinAccount(a) {
    const uid = a.uid;
    const res = { uid, status: 'fail', credits: -1, message: '' };
    if (normalizeRegion(a.region) === 'intl') {
      res.status = 'unsupported';
      res.message = '国际服不支持签到';
      return res;
    }
    try {
      const before = await this.ensureFreshToken(a);
      const status = await this.upstream.checkinStatus(before);
      const checked = !!(dig(status, 'data', 'checked_in') || status.checked_in || status.checkedIn);
      if (checked) {
        const credits = asInt(dig(status, 'data', 'credits') || status.credits);
        this.store.recordCheckin(uid, todayStr(), credits, true, '今日已签到');
        res.status = 'already';
        res.message = '今日已签到';
        res.credits = credits;
        return res;
      }
      if (!(dig(status, 'data', 'enable') || status.enable)) {
        res.status = 'disabled';
        res.message = '签到未开放';
        return res;
      }
      const claim = await this.upstream.checkinClaim(before);
      const code = asInt(claim.code);
      const after = await this.upstream.checkinStatus(before);
      const afterChecked = !!(dig(after, 'data', 'checked_in') || after.checked_in || after.checkedIn);
      const credits = asInt(dig(after, 'data', 'credits') || after.credits);
      if (code === 0 && afterChecked && !checked) {
        res.status = 'ok';
        res.credits = credits;
        res.message = '签到成功';
        this.store.recordCheckin(uid, todayStr(), credits, true, '签到成功');
        try {
          const [f, t] = await this.upstream.creditsSnapshot(before);
          this.store.updateCreditsSnapshot(uid, f, t);
        } catch {
          /* ignore */
        }
      } else if (afterChecked) {
        res.status = 'already';
        res.credits = credits;
        res.message = '今日已签到';
      } else if (code === 9074) {
        res.message = '操作太过频繁';
      } else {
        res.message = claim.message || '签到失败';
      }
    } catch (e) {
      res.message = e && e.message ? e.message : String(e);
    }
    return res;
  }

  async checkinAll() {
    const out = [];
    for (const a of this.store.listAccounts()) {
      if (a.enabled) out.push(await this.checkinAccount(a));
    }
    return out;
  }

  // ---------------- auto checkin scheduler ----------------
  startScheduler() {
    if (this.schedulerStarted) return;
    this.schedulerStarted = true;
    setTimeout(() => {
      this.schedulerTimer = setInterval(() => {
        this.runDueCheckin().catch((e) => {
          this.log.warning(`自动签到调度异常 err=${e && e.message ? e.message : e}`);
        });
      }, 30000);
      if (this.schedulerTimer.unref) this.schedulerTimer.unref();
    }, 5000);
  }

  async runDueCheckin() {
    if (!this.settingBool('checkin_auto')) return null;
    let minute = this.settingInt('checkin_minute', 540);
    if (minute < 0 || minute > 1439) minute = 540;
    const repeat = this.settingStr('checkin_repeat', 'daily');
    const d = new Date();
    const weekday = d.getDay(); // 0=周日
    if (repeat === 'weekdays' && (weekday === 0 || weekday === 6)) return null;
    if (repeat === 'weekly' && weekday !== 1) return null;
    if (d.getHours() * 60 + d.getMinutes() < minute) return null;
    const date = todayStr();
    const key = `${date}|${repeat}|${minute}`;
    if (this.store.getSetting('checkin_last_run') === key) return null;
    this.store.setSetting('checkin_last_run', key);
    const results = await this.checkinAll();
    this.log.info(`自动签到执行 date=${date} results=${JSON.stringify(results)}`);
    return { date, results };
  }

  // ---------------- login ----------------
  buildLoginUrl(callbackUrl) {
    const q = (s) => encodeURIComponent(String(s));
    const machine = randomHex(16);
    const device = randomHex(16);
    const region = this.cfg.regions.cn;
    const params = [
      ['login_version', '1'],
      ['auth_from', 'solo'],
      ['login_channel', 'native_ide'],
      ['plugin_version', '2.3.24254'],
      ['auth_type', 'local'],
      ['client_id', q(region.client_id)],
      ['redirect', '0'],
      ['login_trace_id', q(randomHex(8))],
      ['auth_callback_url', q(callbackUrl)],
      ['machine_id', q(machine)],
      ['device_id', q(device)],
      ['x_device_id', q(device)],
      ['x_machine_id', q(machine)],
      ['x_device_brand', 'PC'],
      ['x_device_type', 'PC'],
      ['x_os_version', '1.0'],
      ['x_env', ''],
      ['x_app_version', '0.1.7'],
      ['x_app_type', 'stable'],
      ['hide_saas_login', 'true'],
    ];
    const url = region.console_host + '/authorization?' + params.map(([k, v]) => `${k}=${v}`).join('&');
    return [url, machine + '|' + device];
  }

  async saveLoginCallback(callbackUrl) {
    const u = new URL(callbackUrl);
    const qs = u.searchParams;
    const one = (k) => qs.get(k) || '';
    const parseJsonParam = (raw) => {
      if (!raw) return {};
      for (const candidate of [raw, (() => {
        try {
          return decodeURIComponent(raw);
        } catch {
          return raw;
        }
      })()]) {
        try {
          const v = JSON.parse(candidate);
          if (v && typeof v === 'object' && !Array.isArray(v)) return v;
        } catch {
          /* ignore */
        }
      }
      return {};
    };
    const info = parseJsonParam(one('userInfo'));
    const jwt = parseJsonParam(one('userJwt'));
    let refresh = one('refreshToken') || jwt.RefreshToken || '';
    let access = '';
    let expires = 0;
    if (refresh) {
      [access, refresh, expires] = await this.upstream.refresh({
        refresh_token: refresh,
        region: regionFromUid(info.UserID || ''),
      });
    } else {
      access = jwt.Token || '';
      expires = expireAtFromExchange(asInt(jwt.TokenExpireAt), asInt(jwt.TokenExpireDuration));
    }
    if (!access) throw new Error('回调缺少 access/refresh token');
    const uid = String(info.UserID || '');
    if (!uid) throw new Error('回调缺少 UID');
    const region = regionFromUid(uid);
    const a = {
      uid,
      region,
      nickname: info.ScreenName || '',
      access_token: access,
      refresh_token: refresh,
      expires_at: expires,
      enabled: true,
      status: 'idle',
      created_at: nowSec(),
      credits: -1,
    };
    const old = this.store.getAccount(uid);
    if (old && old.credits >= 0) a.credits = old.credits;
    this.store.upsertAccount(a);
    this.store.setActive(uid);
    try {
      const [f, t] = await this.upstream.creditsSnapshot(a);
      this.store.updateCreditsSnapshot(uid, f, t);
    } catch {
      /* ignore */
    }
    this.manualSwitchUntil = nowSec() + 1800;
    setImmediate(() => {
      this.checkinAccount(a).catch(() => {});
    });
    return { ok: true, uid, nickname: a.nickname, region };
  }
}

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

module.exports = {
  Service,
  STATIC_MODELS,
  truncate,
  openaiChunk,
  convertUpstreamEvent,
  collectUpstreamMessage,
  UpstreamEventError,
  todayStr,
  uuid4,
};