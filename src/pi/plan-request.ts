// src/pi/plan-request.ts
const endpoint = "https://api.openai.com/v1/responses";
const omitted = [
  "background", "conversation", "max_output_tokens", "max_tool_calls",
  "metadata", "moderation", "multi_agent", "prompt", "prompt_cache_retention",
  "safety_identifier", "temperature", "top_logprobs", "top_p", "truncation",
  "user", "previous_response_id", "tools", "tool_choice",
] as const;

function invalid(): never {
  throw new TypeError("Invalid plan request");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 调用方选定套餐路由后，将返回值与原 input 一起传给 fetch。
export function planRequest(input: RequestInfo | URL, init: RequestInit = {}): RequestInit {
  const request = input instanceof Request ? input : undefined;
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : request?.url;
  const method = init.method ?? request?.method;

  if (url !== endpoint || method?.toUpperCase() !== "POST" || typeof init.body !== "string") {
    return invalid();
  }

  let body: unknown;
  let headers: Headers;
  try {
    body = JSON.parse(init.body);
    headers = new Headers(init.headers ?? request?.headers);
  } catch {
    return invalid();
  }

  if (!isRecord(body) || !Array.isArray(body.input)) return invalid();

  const items: unknown[] = body.input;
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (item.type === "additional_tools") return invalid();
    if (item.role === "system") item.role = "developer";
  }

  const tools = body.tools;
  if (tools !== undefined) {
    if (!Array.isArray(tools) || !tools.every((tool: unknown) =>
      isRecord(tool) && tool.type === "function" && typeof tool.name === "string" && tool.name !== ""
    )) return invalid();

    if (tools.length > 0) items.unshift({ type: "additional_tools", role: "developer", tools });
  }

  for (const key of omitted) delete body[key];
  body.stream = true;
  body.store = false;
  headers.delete("content-length");

  return {
    ...(request ? { signal: request.signal } : {}),
    ...init,
    method: "POST",
    headers,
    body: JSON.stringify(body),
  };
}
