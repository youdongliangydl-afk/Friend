type Dict = Record<string, unknown>;

function invalid(): never {
  throw new Error("消息数据无效。");
}

function record(v: unknown): Dict {
  if (v === null || typeof v !== "object" || Array.isArray(v)) invalid();
  const proto: unknown = Object.getPrototypeOf(v);
  if (proto !== null && proto !== Object.prototype) invalid();
  return v as Dict;
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : invalid();
}

function string(v: unknown): string {
  return typeof v === "string" ? v : invalid();
}

function nonblank(v: unknown): string {
  const s = string(v);
  return s.trim().length > 0 ? s : invalid();
}

function count(v: unknown): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? v
    : invalid();
}

function identifier(v: unknown, limit: number): string {
  const s = string(v);
  if (!s.length || s.length > limit || /[^A-Za-z0-9_-]/u.test(s)) invalid();
  return s;
}

function jsonCopy(v: unknown, ancestors = new Set<object>()): unknown {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : invalid();
  if (typeof v !== "object" || ancestors.has(v)) invalid();

  ancestors.add(v);
  let copy: unknown;
  if (Array.isArray(v)) {
    copy = Array.from(list(v), item => jsonCopy(item, ancestors));
  } else {
    const out = Object.create(null) as Dict;
    for (const [key, item] of Object.entries(record(v))) {
      out[key] = jsonCopy(item, ancestors);
    }
    copy = out;
  }
  ancestors.delete(v);
  return copy;
}

function toolArgument(v: Dict): string {
  const s = JSON.stringify(v);
  const limit = 80 * 1024;
  if (s.length > limit || new TextEncoder().encode(s).length > limit) invalid();
  return s;
}

function textBlock(v: unknown): { type: "text"; text: string } {
  const b = record(v);
  if (b.type !== "text") invalid();
  return { type: "text", text: string(b.text) };
}

function toolUse(b: Dict, seen: Set<string>) {
  const id = identifier(b.id, 128);
  const name = identifier(b.name, 64);
  if (seen.has(id)) invalid();
  seen.add(id);
  const input = record(b.input);
  const json = toolArgument(input);
  return { block: { type: "tool_use", id, name, input }, json };
}

export function mmxInput(
  body: unknown,
  model: string,
): { messages: unknown[]; tools: string[]; maxTokens: number } {
  try {
    const b = record(jsonCopy(body));
    if (b.model !== nonblank(model)) invalid();
    const maxTokens = count(b.max_tokens);
    if (maxTokens === 0) invalid();

    const names = new Set<string>();
    const tools = Array.from(b.tools === undefined ? [] : list(b.tools), item => {
      const t = record(item);
      if (t.type !== undefined && t.type !== "custom") invalid();
      const name = identifier(t.name, 64);
      if (names.has(name)) invalid();
      names.add(name);

      const schema = record(t.input_schema);
      if (schema.type !== "object") invalid();
      if (schema.properties !== undefined) record(schema.properties);
      if (schema.required !== undefined) {
        const keys = list(schema.required).map(string);
        if (new Set(keys).size !== keys.length) invalid();
      }
      const decl: Dict = { name, input_schema: schema };
      if (t.description !== undefined) decl.description = string(t.description);
      return toolArgument(decl);
    });

    const messages: unknown[] = [];
    if (b.system !== undefined) {
      const text = typeof b.system === "string"
        ? b.system
        : list(b.system).map(item => textBlock(item).text).join("\n\n");
      if (text.length) messages.push({ role: "system", content: text });
    }

    const history = list(b.messages);
    if (!history.length) invalid();
    const seen = new Set<string>();
    const pending = new Set<string>();

    for (const item of history) {
      const m = record(item);
      const role = m.role;
      if (role !== "user" && role !== "assistant") invalid();
      if (pending.size && role !== "user") invalid();

      if (typeof m.content === "string") {
        if (pending.size) invalid();
        messages.push({ role, content: nonblank(m.content) });
        continue;
      }

      const content: unknown[] = [];
      let meaningful = false;
      let sawText = false;
      for (const value of list(m.content)) {
        const block = record(value);
        if (block.type === "text") {
          const text = textBlock(block);
          sawText = true;
          meaningful ||= text.text.trim().length > 0;
          content.push(text);
        } else if (block.type === "tool_use" && role === "assistant") {
          const use = toolUse(block, seen).block;
          pending.add(use.id);
          meaningful = true;
          content.push(use);
        } else if (block.type === "tool_result" && role === "user") {
          const id = identifier(block.tool_use_id, 128);
          if (sawText || !pending.delete(id)) invalid();
          const result: Dict = { type: "tool_result", tool_use_id: id };
          if (block.content !== undefined) {
            result.content = typeof block.content === "string"
              ? block.content
              : list(block.content).map(textBlock);
          }
          if (block.is_error !== undefined) {
            if (typeof block.is_error !== "boolean") invalid();
            result.is_error = block.is_error;
          }
          meaningful = true;
          content.push(result);
        } else {
          invalid();
        }
      }
      if (!meaningful || (role === "user" && pending.size)) invalid();
      messages.push({ role, content });
    }
    if (pending.size) invalid();
    return { messages, tools, maxTokens };
  } catch {
    return invalid();
  }
}

export function mmxResponse(value: unknown, model: string): Response {
  try {
    const m = record(jsonCopy(value));
    if (
      m.type !== "message" || m.role !== "assistant" || m.model !== nonblank(model) ||
      m.error != null || m.is_error === true || m.truncated === true
    ) invalid();

    const id = nonblank(m.id);
    const reason = string(m.stop_reason);
    if (!["end_turn", "stop_sequence", "tool_use", "pause_turn", "refusal"].includes(reason)) {
      invalid();
    }
    const delta: Dict = { stop_reason: reason };
    if (m.stop_sequence !== undefined) {
      if (reason === "stop_sequence" ? typeof m.stop_sequence !== "string" : m.stop_sequence !== null) {
        invalid();
      }
      delta.stop_sequence = m.stop_sequence;
    }

    const usage: Dict = m.usage == null ? {} : record(m.usage);
    const startUsage: Dict = {};
    const endUsage: Dict = {};
    for (const key of ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
      const n = usage[key];
      if (n !== undefined) startUsage[key] = n === null && key !== "input_tokens" ? null : count(n);
    }
    // Preserve independent consistency checks. The TTL split describes the
    // same writes, and a reported total must agree with the components.
    if (usage.cache_creation != null) {
      const split = record(usage.cache_creation);
      const ttl: Dict = {};
      for (const key of ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"]) {
        if (split[key] != null) ttl[key] = count(split[key]);
      }
      startUsage.cache_creation = ttl;
    }
    if (usage.total_tokens != null) endUsage.total_tokens = count(usage.total_tokens);
    if (usage.output_tokens != null) endUsage.output_tokens = count(usage.output_tokens);

    const events: string[] = [];
    const emit = (type: string, fields: Dict = {}): void => {
      events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    };
    emit("message_start", {
      message: {
        id, type: "message", role: "assistant", model, content: [],
        stop_reason: null, stop_sequence: null, usage: startUsage,
      },
    });

    const seen = new Set<string>();
    let hasText = false;
    let index = 0;
    for (const item of list(m.content)) {
      const b = record(item);
      if (b.type === "thinking") {
        string(b.thinking);
        continue;
      }
      if (b.type === "text") {
        const { text } = textBlock(b);
        hasText ||= text.trim().length > 0;
        emit("content_block_start", { index, content_block: { type: "text", text: "" } });
        emit("content_block_delta", { index, delta: { type: "text_delta", text } });
      } else if (b.type === "tool_use") {
        const { block, json } = toolUse(b, seen);
        emit("content_block_start", { index, content_block: { ...block, input: {} } });
        emit("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: json } });
      } else {
        invalid();
      }
      emit("content_block_stop", { index });
      index++;
    }

    if ((!hasText && !seen.size) || (reason === "tool_use") !== (seen.size > 0)) invalid();
    emit("message_delta", { delta, usage: endUsage });
    emit("message_stop");
    return new Response(events.join(""), {
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" },
    });
  } catch {
    return invalid();
  }
}
