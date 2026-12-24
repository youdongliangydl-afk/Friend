// Recovery guidance for failed native Pi codemode receipts. Only stable receipt
// markers and diagnostic kinds are inspected; the returned text is always static
// so script source, paths and file data can never be echoed back to the model.
const hints = {
  timeout: '脚本执行超时。请减少读取数量或计算量，必要时拆分任务，修改脚本后再运行；不要原样重试。',
  limit: '脚本输出或处理量超过限制。请减少返回字段、缩小批量或分批处理，修改脚本后再运行；不要原样重试。',
  version: '文件版本已变化。请重新读取最新内容，移除或更新 expectedHash，修改脚本后再运行；不要原样重试。',
  json: 'JSON 格式无效。请检查目标内容是否为完整 JSON，或改用 readText 读取原文并修正解析，修改脚本后再运行；不要原样重试。',
  unavailable:
    '脚本引用了沙箱中不可用的工具或能力。仅 tools.read、tools.list、tools.grep 可在脚本内调用，其余工具请直接调用，且无 Node、网络等能力；修改脚本后再运行，不要原样重试。',
  argument:
    '调用参数或类型不正确。请按工具与助手函数要求传入正确的字符串、数组或对象参数，修改脚本后再运行；不要原样重试。',
  read: '读取失败或工具响应异常。请确认目标在工作区内且可读，必要时减少读取范围，修改脚本后再运行；不要原样重试。',
  empty:
    '脚本失败但没有错误详情，可能失败被静默吞掉或返回为空。请让失败显式抛出并保留错误信息，修改脚本后再运行；不要原样重试。',
  failed: '脚本执行失败。请先根据错误信息定位原因并修改脚本，再运行修改后的脚本；不要原样重试同一脚本。',
} as const;

function diagnosticTypes(text: string): string[] {
  return [...text.matchAll(/\btype\s*[=:]\s*["']?([a-z_]+)/gi)].map((match) =>
    (match[1] ?? '').toLowerCase(),
  );
}

function hasType(types: readonly string[], names: readonly string[]): boolean {
  return names.some((name) => types.includes(name));
}

function isFailureReceipt(text: string): boolean {
  return (
    /\bScript (?:failed|timed out|aborted|error)\b/i.test(text) ||
    /\bScript execution (?:failed|error|timed out|aborted)\b/i.test(text) ||
    /\btimed out\b/i.test(text) ||
    /^[ \t]*(?:Error|TypeError|SyntaxError|ReferenceError|RangeError|EvalError|URIError)\b/m.test(text)
  );
}

function callsUnavailableTool(text: string): boolean {
  for (const match of text.matchAll(/\btools\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*['"]([^'"]+)['"]\s*\])/g)) {
    const name = (match[1] ?? match[2] ?? '').toLowerCase();
    if (name && !['read', 'list', 'grep'].includes(name)) return true;
  }
  return (
    /\b[A-Za-z_$][\w$]*\s+is not (?:a function|defined|callable)\b/i.test(text) ||
    /\b(?:Unknown|unsupported) tool\b/i.test(text) ||
    /\bnot callable\b/i.test(text) ||
    /\btool[^\n]{0,60}(?:not available|unavailable|not allowed)\b/i.test(text) ||
    /\b(?:process|require|fetch|setTimeout|setInterval|Buffer|fs|models)\b[^\n]{0,40}\bnot defined\b/i.test(
      text,
    ) ||
    /沙箱[^\n]{0,40}(?:不可用|不允许|只允许)|不可调用|仅[^\n]{0,40}(?:tools\.)?read/i.test(text)
  );
}

function hasEmptyError(text: string): boolean {
  const empty = (value: string) =>
    /^(?:undefined|null|\[object Object\])?$/i.test(value) || /^Error$/i.test(value);
  const sections = [
    ...text.matchAll(/\bError\s*:([\s\S]*?)(?=\n\s*(?:Error|Output|Stdout|Stderr|Stack)\s*:|$)/gi),
  ].map((match) => (match[1] ?? '').trim());
  if (sections.length) return sections.every(empty);
  const failed = /\bScript failed\b/i.exec(text);
  if (!failed) return false;
  const rest = text
    .slice(failed.index + (failed[0]?.length ?? 0))
    .replace(/\bWall time\b[^\n]*/gi, '')
    .replace(/\b(?:Error|Output|Stdout|Stderr|Stack)\s*:?/gi, '')
    .trim();
  return empty(rest);
}

export function ptcRecoveryHint(output: string): string | undefined {
  if (typeof output !== 'string' || !output.trim()) return undefined;
  const text = output.replace(/\u001b\[[0-9;]*m/g, '').replace(/\r\n?/g, '\n');
  if (/^Script completed\b/.test(text.trimStart())) return undefined;
  if (!isFailureReceipt(text)) return undefined;
  const types = diagnosticTypes(text);

  if (
    hasType(types, ['timeout', 'timed_out', 'timeout_exceeded']) ||
    /\btimed out\b|\btimeout\b|\btime limit\b|超时/i.test(text)
  )
    return hints.timeout;
  if (
    hasType(types, ['too_large', 'total_too_large', 'output_too_large', 'limit_exceeded']) ||
    /\bmax_output_tokens\b|\btoo[_ ]large\b|output[^\n]{0,40}(?:limit|exceeded|truncated)|(?:exceeded|exceeds)[^\n]{0,40}(?:limit|maximum|max|characters?|bytes?|size)|(?:size|length|output|characters?|bytes?)\s+limit|maximum output|超过[^\n]{0,12}(?:大小|长度|数量|上限|限制)|输出[^\n]{0,12}(?:过长|超出)/i.test(
      text,
    )
  )
    return hints.limit;
  if (
    hasType(types, ['version_changed']) ||
    /\bversion_changed\b|incomplete or changed file|file (?:has )?changed|hash does not match|expectedHash[^\n]{0,80}(?:mismatch|does not match|changed)|文件已变化|版本已变化|重新读取/i.test(
      text,
    )
  )
    return hints.version;
  if (
    hasType(types, ['invalid_json', 'json_invalid']) ||
    /\binvalid[_ ]json\b|\bJSON\.parse\b|Unexpected end of JSON|is not valid JSON|JSON at position|in JSON\b|JSON 格式无效|JSON 解析|readJson(?:Batch)?\s*:\s*invalid JSON/i.test(
      text,
    )
  )
    return hints.json;
  if (callsUnavailableTool(text)) return hints.unavailable;
  if (
    hasType(types, ['invalid_input', 'invalid_argument', 'invalid_type']) ||
    /\bTypeError\b|must be (?:a |an )?(?:non-empty |nonempty |valid )?(?:string|number|boolean|integer|array|object|function)|expected (?:up to )?\d+\s*(?:paths|entries|arguments)|expectedHashes?\s+must|invalid (?:input|argument|arguments|parameter|parameters|type)|cannot read propert|is not iterable|cannot destructure|(?:of|to) (?:undefined|null)\b|参数(?:类型|格式|无效|错误)|类型错误/i.test(
      text,
    )
  )
    return hints.argument;
  if (
    hasType(types, ['read_failed', 'missing_page', 'invalid_response']) ||
    /\bpermission denied\b|\bfailed to read\b|\bmissing page\b|invalid tools\.\w+ response|incomplete pages?|not a regular file|outside (?:the )?workspace|工作区|无法读取|不可读取|读取失败|响应无效|分页不完整/i.test(
      text,
    )
  )
    return hints.read;
  if (hasEmptyError(text)) return hints.empty;
  return hints.failed;
}
