// src/pi/model-catalog.ts
export interface CatalogItem {
  id: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsImages?: boolean;
  reasoningEffortLevels?: string[];
  denied?: boolean;
}

const efforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const idPattern = /^[\p{L}\p{N}_][\p{L}\p{N}._+@:-]*(?:\/[\p{L}\p{N}_][\p{L}\p{N}._+@:-]*)*$/u;
const namePattern = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._()+/-]*$/u;
const unsafeText = /\/\/|(?:^|[^\p{L}\p{N}])(?:sk[-_]|AIza|AKIA|gh[pousr]_|github_pat_|xox[baprs]-|eyJ[\w-]+\.|localhost\b|\d{1,3}(?:\.\d{1,3}){3}\b)|\.(?:com|net|org|io|local)(?:[/: ]|$)/iu;

function field(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return undefined;
  return Object.getOwnPropertyDescriptor(obj, key)?.value as unknown;
}
function list(v: unknown): v is readonly unknown[] { return Array.isArray(v); }
function text(v: unknown, pattern: RegExp, max: number): string | undefined {
  if (typeof v !== "string" || v.length > max) return undefined;
  const s = v.trim();
  return pattern.test(s) && !unsafeText.test(s) ? s : undefined;
}
function positive(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}
function agreed(values: readonly unknown[]): number | undefined {
  const ns = values.filter(positive);
  return ns.every(n => n === ns[0]) ? ns[0] : undefined;
}

export function parseModelCatalog(value: unknown): CatalogItem[] {
  const result = new Map<string, CatalogItem>();
  const models = field(value, "models");
  for (const rows of list(value) ? [value] : [field(value, "data"), models]) {
    if (!list(rows)) continue;
    for (const row of rows) {
      const get = (key: string): unknown => field(row, key);
      const slug = get("slug");
      if (slug && get("visibility") != null && get("visibility") !== "list") continue;
      const rawId = get("id") ?? slug, name = get("name");
      const resource = typeof name === "string" && name.startsWith("models/");
      const fallback = resource ? name.slice(7) : rows === models ? name : undefined;
      const id = text(rawId === undefined ? fallback : rawId, idPattern, 256);
      if (!id || /(?:^|\/)(?:__proto__|prototype|constructor)(?:\/|$)/.test(id)) continue;

      const access = get("access");
      const denied = get("denied") === true || get("access_denied") === true ||
        get("has_access") === false || access === "denied" || get("status") === "denied" ||
        field(access, "denied") === true || field(access, "status") === "denied" ||
        field(access, "allowed") === false;
      const prior = result.get(id);
      // 同 ID 保留首条规格，不拼接矛盾记录；后续明确拒绝仍生效。
      if (prior) { if (denied) prior.denied = true; continue; }
      if (result.size >= 1000) continue;
      const item: CatalogItem = { id };
      if (denied) item.denied = true;
      const label = text(get("displayName"), namePattern, 160) ??
        text(get("display_name"), namePattern, 160) ??
        (rawId !== undefined && !resource ? text(name, namePattern, 160) : undefined);
      if (label !== undefined) item.name = label;

      const windows = ["contextWindow", "context_window", "context_length"].map(get);
      const full = agreed(windows);
      const output = agreed(["maxOutputTokens", "max_output_tokens", "outputTokenLimit"].map(get));
      if (full === undefined || output === undefined || output <= full) {
        if (full !== undefined) item.contextWindow = full;
        if (output !== undefined) item.maxOutputTokens = output;
      }
      // max_input_tokens 单独不能证明总窗口。Google 的 inputTokenLimit 仅作保守预算，
      // 不与输出相加，也不覆盖显式窗口或用来裁决窗口冲突。
      const input = get("inputTokenLimit");
      if (!windows.some(positive) && positive(input) &&
          agreed([input, get("max_input_tokens")]) === input && (output === undefined || output <= input)) {
        item.contextWindow = input;
      }

      const caps = get("capabilities");
      const images = [get("supportsImages"), get("supports_images"), field(caps, "supports_images")];
      for (const mods of [get("input_modalities"), field(get("architecture"), "input_modalities")]) {
        if (list(mods) && mods.length > 0 && mods.length <= 32 &&
            mods.every(m => typeof m === "string" && /^(text|image|audio|video|file)$/i.test(m))) {
          images.push(mods.some(m => typeof m === "string" && /^image$/i.test(m)));
        }
      }
      if (images.includes(true) !== images.includes(false)) item.supportsImages = images.includes(true);
      for (const key of ["supported_reasoning_efforts", "reasoningEffortLevels", "reasoning_effort_levels"]) {
        const levels = get(key);
        if (!list(levels) || levels.length > 64) continue;
        const known = [...new Set(levels.map(entry => field(entry,'effort') ?? entry).filter((s): s is string => typeof s === "string" && efforts.has(s)))];
        if (known.length) { item.reasoningEffortLevels = known; break; }
      }
      result.set(id, item);
    }
  }
  return [...result.values()];
}
