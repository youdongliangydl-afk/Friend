export function decodeUtf8Text(bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (text.includes('\u0000')) throw new Error('内容包含 NUL 字节，不是可读文本');
  return text;
}

/** Validate RFC 4180-style CSV syntax and a stable column count. Blank lines are ignored. */
export function validateCsv(text: string): { rows: number; columns: number } {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rowCounts: number[] = [];
  let fields = 1;
  let inQuotes = false;
  let atFieldStart = true;
  let afterQuote = false;
  let rowStarted = false;
  let endedWithNewline = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') index++;
        else {
          inQuotes = false;
          afterQuote = true;
        }
      }
      continue;
    }
    if (afterQuote) {
      if (char === ',') {
        fields++;
        atFieldStart = true;
        afterQuote = false;
        endedWithNewline = false;
        continue;
      }
      if (char === '\r' || char === '\n') {
        if (char === '\r' && source[index + 1] === '\n') index++;
        rowCounts.push(fields);
        fields = 1;
        atFieldStart = true;
        afterQuote = false;
        rowStarted = false;
        endedWithNewline = true;
        continue;
      }
      throw new Error('CSV 引号字段后存在非法字符');
    }
    if (char === '"') {
      if (!atFieldStart) throw new Error('CSV 未加引号的字段中出现引号');
      inQuotes = true;
      atFieldStart = false;
      rowStarted = true;
      endedWithNewline = false;
      continue;
    }
    if (char === ',') {
      fields++;
      atFieldStart = true;
      rowStarted = true;
      endedWithNewline = false;
      continue;
    }
    if (char === '\r' || char === '\n') {
      if (char === '\r' && source[index + 1] === '\n') index++;
      if (rowStarted) rowCounts.push(fields);
      fields = 1;
      atFieldStart = true;
      rowStarted = false;
      endedWithNewline = true;
      continue;
    }
    atFieldStart = false;
    rowStarted = true;
    endedWithNewline = false;
  }
  if (inQuotes) throw new Error('CSV 引号未闭合');
  if (rowStarted || (!endedWithNewline && source.length > 0)) rowCounts.push(fields);
  if (!rowCounts.length) throw new Error('CSV 为空');
  const columns = rowCounts[0];
  const mismatch = rowCounts.findIndex((count) => count !== columns);
  if (mismatch >= 0)
    throw new Error(`CSV 第 ${mismatch + 1} 行列数 ${rowCounts[mismatch]} 与表头 ${columns} 列不一致`);
  return { rows: rowCounts.length, columns };
}

export type JsonShape = {
  path: string;
  keys: string[];
  types: Record<string,'string'|'number'|'boolean'>;
};

function count(word:string) {
  return Number(word) || '零一二三四五六七八九十'.indexOf(word);
}
function declaredType(word:string) {
  if (/^(?:字符串|string)$/iu.test(word)) return 'string' as const;
  if (/^(?:数字|数值|number)$/iu.test(word)) return 'number' as const;
  return 'boolean' as const;
}

/** Accept only an explicit flat object with a closed, literal list of keys
 * for one named output. Examples, alternative layouts and nested schemas
 * remain a matter for review rather than inferred execution constraints. */
export function declaredJsonShape(input:string, paths?:readonly string[]):JsonShape|undefined {
  if (!paths || paths.length!==1 || !paths[0].toLowerCase().endsWith('.json') || input.length>4000 ||
      /(?:例如|举例|假设|如果|也可|或者|可选|大致|原话|允许嵌套|[？?]|```|^\s*>)/mu.test(input)) return;
  const path=paths[0];
  const at=input.normalize('NFC').indexOf(path);
  if (at<0) return;
  const after=input.normalize('NFC').slice(at+path.length,at+path.length+400)
    .split(/(?:第二个项目|下一份|另一个文件|\.json\b)/iu)[0];
  const root=/(?:根节点|最外层|顶层|根元素|根结构)\s*(?:必须|应当|要求|需要)?\s*(?:为|是)\s*(?:一个)?\s*(?:JSON\s*)?对象/iu.exec(after);
  if (!root || /(?:不|无需|不要)[^。，,；\n]{0,8}$/u.test(after.slice(0,root.index))) return;
  const body=after.slice(root.index+root[0].length);
  const fields=/(?:^|[，,。；;\n])\s*(?:顶层|根节点)?(?:只能|仅能|只|仅)(?:保留|包含|允许|有)\s*([^。，；;\n]{2,240})/u.exec(body);
  if (!fields || /(?:每个|各项|子对象|数组中的|嵌套对象)/u.test(body.slice(0,fields.index))) return;
  const list=fields[1].trim().match(/^([a-z_][\w-]*(?:\s*(?:、|,|和|与|及)\s*[a-z_][\w-]*){1,15})(?:\s*([一二三四五六七八九十]|\d{1,2})\s*(?:个?字段|个?键|项))?$/iu);
  if (!list) return;
  const keys=list[1].split(/\s*(?:、|,|和|与|及)\s*/u);
  if (new Set(keys).size!==keys.length || (list[2] && count(list[2])!==keys.length) ||
      keys.some(k=>k.length>48 || ['__proto__','constructor','prototype'].includes(k))) return;
  const types:JsonShape['types']={};
  const more=body.slice(fields.index+fields[0].length).split(/[。；;\n]/u)[0];
  for(const token of more.split(/[,，]/u)) {
    const match=/^\s*(?:前([一二三四五六七八九十]|\d{1,2})(?:项|个字段)|([a-z_][\w-]*))\s*(?:用|为|是|使用)\s*(字符串|数字|数值|布尔值|number|string|boolean)\s*$/iu.exec(token);
    if(!match) continue;
    if(match[1] && count(match[1])>keys.length) return;
    const set=match[1]?keys.slice(0,count(match[1])):[match[2]];
    const type=declaredType(match[3]);
    for(const key of set) {
      if (!keys.includes(key) || (Object.hasOwn(types,key) && types[key]!==type)) return;
      types[key]=type;
    }
  }
  return {path,keys,types};
}

export function documentProblem(path:string, bytes:Uint8Array, shape?:JsonShape) {
  const extension=path.toLowerCase().split('.').at(-1);
  if (!extension || !['md','markdown','txt','text','json','jsonl','csv','tsv'].includes(extension)) return;
  let text:string;
  try { text=decodeUtf8Text(bytes); } catch { return '交付内容无法作为 UTF-8 文本读取。'; }
  try {
    if (extension==='csv') validateCsv(text);
    if (extension==='jsonl') for (const line of text.split(/\r?\n/u)) { if (line.trim()) JSON.parse(line); }
    if (extension==='json') {
      const value=JSON.parse(text);
      if (shape && shape.path===path.normalize('NFC').replace(/^\.\//u,'')) {
        if (!value || typeof value!=='object' || Array.isArray(value) ||
            Object.keys(value).length!==shape.keys.length || shape.keys.some(k=>!Object.hasOwn(value,k)))
          return '根对象应直接包含且只包含 '+shape.keys.join('、')+'，不能另套数组或包装字段。';
        for(const [key,type] of Object.entries(shape.types))
          if (typeof value[key]!==type || (type==='number' && !Number.isFinite(value[key])))
            return '根对象字段 '+key+' 的值必须是 '+type+' 类型。';
      }
    }
  } catch { return '实际文件不符合 '+extension.toUpperCase()+' 格式。'; }
}
