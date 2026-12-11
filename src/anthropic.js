'use strict';
/** Anthropic Messages 协议适配（与 Python/Go 版一致）。 */

function anthropicToChat(inp) {
  const out = {
    model: inp.model || '',
    messages: [],
    stream: !!inp.stream,
    tools: [],
    tool_choice: null,
  };
  if (inp.max_tokens !== undefined && inp.max_tokens !== null) out.max_tokens = inp.max_tokens;
  if (inp.temperature !== undefined && inp.temperature !== null) out.temperature = inp.temperature;
  const system = inp.system;
  if (system) {
    let text = '';
    if (typeof system === 'string') text = system;
    else if (Array.isArray(system)) {
      for (const item of system) {
        if (item && typeof item === 'object' && typeof item.text === 'string') text += item.text;
      }
    }
    if (text) out.messages.push({ role: 'system', content: text });
  }
  for (const m of inp.messages || []) {
    let role = m.role || 'user';
    if (!['user', 'assistant'].includes(role)) role = 'user';
    const content = m.content;
    if (typeof content === 'string') {
      out.messages.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) {
      out.messages.push({ role, content: '' });
      continue;
    }
    let buf = '';
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const t = block.type;
      if (t === 'text') {
        if (typeof block.text === 'string') buf += block.text;
      } else if (t === 'image') {
        const src = block.source || {};
        const data = src.data === undefined ? '' : src.data;
        buf += '[image:' + String(data).slice(0, 32) + '...]';
      } else if (t === 'tool_use') {
        if (buf) {
          out.messages.push({ role, content: buf });
          buf = '';
        }
        out.messages.push({
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: block.id || '',
              type: 'function',
              function: { name: block.name || '', arguments: JSON.stringify(block.input || {}) },
            },
          ],
        });
      } else if (t === 'tool_result') {
        if (buf) {
          out.messages.push({ role, content: buf });
          buf = '';
        }
        const c = block.content;
        let text = '';
        if (typeof c === 'string') text = c;
        else if (Array.isArray(c)) {
          for (const x of c) if (x && typeof x === 'object' && typeof x.text === 'string') text += x.text;
        }
        out.messages.push({ role: 'tool', tool_call_id: block.tool_use_id || '', content: text });
      }
    }
    if (buf) out.messages.push({ role, content: buf });
  }
  for (const t of inp.tools || []) {
    out.tools.push({
      type: 'function',
      function: {
        name: t.name || '',
        description: t.description || '',
        parameters: t.input_schema || {},
      },
    });
  }
  const tc = inp.tool_choice;
  if (tc && typeof tc === 'object') {
    const typ = tc.type;
    if (typ === 'auto') out.tool_choice = 'auto';
    else if (typ === 'any') out.tool_choice = 'required';
    else if (typ === 'tool') out.tool_choice = { type: 'function', function: { name: tc.name || '' } };
  }
  out.stream_options = { include_usage: true };
  return out;
}

function anthropicJsonResponse(openai, model) {
  const choice = (openai.choices || [{}])[0] || {};
  const msg = choice.message || {};
  const blocks = [];
  if (msg.content) blocks.push({ type: 'text', text: msg.content });
  for (const tc of msg.tool_calls || []) {
    const fn = tc.function || {};
    let input;
    try {
      input = JSON.parse(fn.arguments || '{}');
    } catch {
      input = {};
    }
    blocks.push({ type: 'tool_use', id: tc.id || '', name: fn.name || '', input });
  }
  const finish = choice.finish_reason;
  const stop = finish === 'tool_calls' ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn';
  let uid = openai.id || '';
  if (uid.startsWith('chatcmpl-')) uid = uid.slice('chatcmpl-'.length);
  const usage = openai.usage || {};
  return {
    id: 'msg_' + uid,
    type: 'message',
    role: 'assistant',
    content: blocks,
    model,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 },
  };
}

function countText(obj) {
  if (typeof obj === 'string') return obj.length;
  if (Array.isArray(obj)) return obj.reduce((a, x) => a + countText(x), 0);
  if (obj && typeof obj === 'object') {
    let total = 0;
    for (const [k, v] of Object.entries(obj)) {
      if (['text', 'content', 'description', 'name', 'system', 'messages', 'tools'].includes(k)) total += countText(v);
      else if (['input_schema', 'input', 'parameters'].includes(k)) total += JSON.stringify(v).length;
    }
    return total;
  }
  return 0;
}

/** Anthropic count_tokens 的近似实现（按字符数 / 4 估算）。 */
function estimateTokens(inp) {
  let chars = countText(inp.system) + countText(inp.messages);
  for (const t of inp.tools || []) chars += JSON.stringify(t).length;
  return Math.max(1, Math.floor(chars / 4));
}

function fmt(event, data) {
  return 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
}

class AnthropicStreamBuilder {
  constructor(model) {
    this.model = model;
    this.msgId = 'msg_' + String(Date.now() * 1000000);
    this.nextBlock = 0;
    this.textIdx = -1;
    this.textOpen = false;
    this.toolBlocks = new Map();
    this.toolMeta = new Map();
    this.stopReason = 'end_turn';
    this.usage = { input_tokens: 0, output_tokens: 0 };
  }

  start() {
    const event = {
      type: 'message_start',
      message: {
        id: this.msgId,
        type: 'message',
        role: 'assistant',
        content: [],
        model: this.model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    };
    return [fmt('message_start', event), fmt('ping', { type: 'ping' })];
  }

  error(message) {
    return [fmt('error', { type: 'error', error: { type: 'api_error', message } })];
  }

  feed(chunk) {
    const out = [];
    const choices = chunk.choices || [];
    if (!choices.length) {
      if (chunk.usage) {
        const u = chunk.usage;
        this.usage = { input_tokens: u.prompt_tokens || 0, output_tokens: u.completion_tokens || 0 };
      }
      return out;
    }
    const c0 = choices[0] || {};
    const delta = c0.delta || {};
    const content = delta.content;
    if (typeof content === 'string' && content) {
      if (!this.textOpen) {
        this.textIdx = this.nextBlock;
        this.nextBlock += 1;
        out.push(
          fmt('content_block_start', {
            type: 'content_block_start',
            index: this.textIdx,
            content_block: { type: 'text', text: '' },
          }),
        );
        this.textOpen = true;
      }
      out.push(
        fmt('content_block_delta', {
          type: 'content_block_delta',
          index: this.textIdx,
          delta: { type: 'text_delta', text: content },
        }),
      );
    }
    for (const tc of delta.tool_calls || []) {
      if (!tc || typeof tc !== 'object') continue;
      const idx = typeof tc.index === 'number' ? Math.trunc(tc.index) : 0;
      const fn = tc.function || {};
      if (!this.toolBlocks.has(idx)) {
        this.toolBlocks.set(idx, this.nextBlock);
        this.nextBlock += 1;
        if (this.textOpen) {
          out.push(fmt('content_block_stop', { type: 'content_block_stop', index: this.textIdx }));
          this.textOpen = false;
        }
        this.toolMeta.set(idx, { id: '', name: '', started: false });
      }
      const meta = this.toolMeta.get(idx);
      if (typeof tc.id === 'string' && tc.id && !meta.id) meta.id = tc.id;
      if (fn && typeof fn === 'object' && typeof fn.name === 'string' && fn.name && !meta.name) meta.name = fn.name;
      if (!meta.started) {
        meta.started = true;
        out.push(
          fmt('content_block_start', {
            type: 'content_block_start',
            index: this.toolBlocks.get(idx),
            content_block: { type: 'tool_use', id: meta.id, name: meta.name, input: {} },
          }),
        );
      }
      if (fn && typeof fn === 'object' && typeof fn.arguments === 'string' && fn.arguments) {
        out.push(
          fmt('content_block_delta', {
            type: 'content_block_delta',
            index: this.toolBlocks.get(idx),
            delta: { type: 'input_json_delta', partial_json: fn.arguments },
          }),
        );
      }
    }
    const finish = c0.finish_reason;
    if (finish) {
      this.stopReason = finish === 'tool_calls' ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn';
    }
    if (chunk.usage) {
      const u = chunk.usage;
      this.usage = { input_tokens: u.prompt_tokens || 0, output_tokens: u.completion_tokens || 0 };
    }
    return out;
  }

  end() {
    const out = [];
    if (this.textOpen) {
      out.push(fmt('content_block_stop', { type: 'content_block_stop', index: this.textIdx }));
    }
    for (const idx of this.toolBlocks.values()) {
      out.push(fmt('content_block_stop', { type: 'content_block_stop', index: idx }));
    }
    out.push(
      fmt('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: this.stopReason, stop_sequence: null },
        usage: this.usage,
      }),
    );
    out.push(fmt('message_stop', { type: 'message_stop' }));
    return out;
  }
}

module.exports = { anthropicToChat, anthropicJsonResponse, estimateTokens, AnthropicStreamBuilder };