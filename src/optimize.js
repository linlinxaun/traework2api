'use strict';
/** 请求优化工具箱：token 估算、工具输出压缩、上下文瘦身、重型请求识别。 */

const HEAVY_KEYWORDS = [
  '实现', '重构', '架构', '排查', '调试', '迁移', '算法', '并发', '多线程',
  'debug', 'refactor', 'architect', 'implement', 'migrate', 'optimize',
];

const SLIM_NOTICE =
  '[系统] 为控制上下文长度，已省略最早 {n} 条消息（约 {t} tokens）。如需早期细节请重新提供。';

/** 粗略估算：CJK 字符约 1 token/字，其余约 4 字符 1 token。 */
function estimateTextTokens(s) {
  if (!s) return 0;
  let wide = 0;
  for (const ch of String(s)) {
    const o = ch.codePointAt(0);
    if (
      (o >= 0x4e00 && o <= 0x9fff) ||
      (o >= 0x3400 && o <= 0x4dbf) ||
      (o >= 0x3040 && o <= 0x30ff) ||
      (o >= 0xac00 && o <= 0xd7af) ||
      (o >= 0xf900 && o <= 0xfaff)
    ) {
      wide += 1;
    }
  }
  const len = [...String(s)].length;
  return wide + Math.floor((len - wide + 3) / 4);
}

/** 单条消息 token 估算（含工具调用结构开销）。 */
function estimateMessageTokens(m) {
  if (!m || typeof m !== 'object') return estimateTextTokens(String(m)) + 4;
  let n = 4;
  const c = m.content;
  if (typeof c === 'string') {
    n += estimateTextTokens(c);
  } else if (Array.isArray(c)) {
    for (const b of c) {
      if (b && typeof b === 'object') {
        if (typeof b.text === 'string') n += estimateTextTokens(b.text);
        else if (b.type === 'image') n += 800;
      } else if (typeof b === 'string') {
        n += estimateTextTokens(b);
      }
    }
  }
  if (m.tool_calls) {
    try {
      n += estimateTextTokens(JSON.stringify(m.tool_calls));
    } catch {
      /* ignore */
    }
  }
  for (const k of ['name', 'tool_call_id']) {
    const v = m[k];
    if (typeof v === 'string' && v) n += estimateTextTokens(v);
  }
  return n;
}

/** 整次请求 token 估算（消息 + 工具 schema 半价折算 + 基础开销）。 */
function estimateRequestTokens(messages, tools = null) {
  let total = 12;
  for (const m of messages || []) total += estimateMessageTokens(m);
  for (const t of tools || []) {
    try {
      total += Math.floor(estimateTextTokens(JSON.stringify(t)) / 2);
    } catch {
      /* ignore */
    }
  }
  return total;
}

/** 若 s 是 JSON 对象，返回顶层键摘要（超 200 字符截断）。 */
function jsonTopKeys(s) {
  const t = String(s).replace(/^\s+/, '');
  if (!t || !['{', '['].includes(t[0]) || s.length > 200000) return '';
  let obj;
  try {
    obj = JSON.parse(s);
  } catch {
    return '';
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
  const keys = Object.keys(obj).map(String);
  if (!keys.length) return '';
  const out = keys.join(', ');
  return out.slice(0, 200) + (out.length > 200 ? '…' : '');
}

/** 超长文本压缩：保留头 60% + 尾 40%，中间插入省略标记；JSON 附顶层键摘要。 */
function compressText(s, maxChars) {
  if (maxChars <= 0 || s.length <= maxChars) return s;
  const headN = Math.max(Math.floor(maxChars * 0.6), 1);
  const tailN = Math.max(maxChars - headN, 0);
  const omitted = s.length - headN - tailN;
  const keys = jsonTopKeys(s);
  const marker = keys
    ? `\n\n[... 已省略中间 ${omitted} 字符（原文 ${s.length} 字符）；JSON 顶层键: ${keys}...]\n\n`
    : `\n\n[... 已省略中间 ${omitted} 字符（原文 ${s.length} 字符）...]\n\n`;
  const tail = tailN ? s.slice(s.length - tailN) : '';
  return s.slice(0, headN) + marker + tail;
}

/** 仅压缩 role=tool 的长字符串输出；无变化时原样返回。 */
function compressToolOutputs(messages, maxChars) {
  if (maxChars <= 0) return messages;
  const out = [];
  let changed = false;
  for (const m of messages) {
    if (m && typeof m === 'object' && m.role === 'tool' && typeof m.content === 'string') {
      const nc = compressText(m.content, maxChars);
      if (nc !== m.content) {
        changed = true;
        out.push({ ...m, content: nc });
        continue;
      }
    }
    out.push(m);
  }
  return changed ? out : messages;
}

/** token 超限时从安全切点裁掉早期消息，保留前置 system 与至少 keepRecent 条。 */
function slimMessages(messages, maxTokens, keepRecent = 8) {
  if (!Array.isArray(messages) || !messages.length || maxTokens <= 0 || messages.length <= Math.max(keepRecent, 1)) {
    return [messages, 0];
  }
  if (estimateRequestTokens(messages) <= maxTokens) return [messages, 0];
  let head = 0;
  while (head < messages.length && messages[head] && typeof messages[head] === 'object' && messages[head].role === 'system') {
    head += 1;
  }
  const j = messages.length - Math.max(keepRecent, 1);
  if (j <= head) return [messages, 0];
  let cut = null;
  for (let i = j; i > head; i -= 1) {
    const m = messages[i];
    if (!(m && typeof m === 'object' && m.role === 'tool')) {
      cut = i;
      break;
    }
  }
  if (cut === null) return [messages, 0];
  const dropped = messages.slice(head, cut);
  const droppedTokens = estimateRequestTokens(dropped);
  const notice = {
    role: 'system',
    content: SLIM_NOTICE.replace('{n}', String(dropped.length)).replace('{t}', String(droppedTokens)),
  };
  const out = [...messages.slice(0, head), notice, ...messages.slice(cut)];
  return [out, dropped.length];
}

/** 判断用户消息是否“重型”：含代码围栏或命中关键词。 */
function looksHeavy(text) {
  if (!text) return false;
  const s = String(text);
  if (s.includes('```')) return true;
  const t = s.toLowerCase();
  return HEAVY_KEYWORDS.some((k) => t.includes(k));
}

module.exports = {
  HEAVY_KEYWORDS,
  estimateTextTokens,
  estimateMessageTokens,
  estimateRequestTokens,
  compressText,
  compressToolOutputs,
  slimMessages,
  looksHeavy,
};