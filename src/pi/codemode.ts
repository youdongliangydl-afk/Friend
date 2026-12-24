import { ptcRecoveryHint } from './ptc-diagnostics';
import { isAbsolute, relative, sep } from 'node:path';
import {
  createCodemodeExtension,
  type ExtensionFactory,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';

export const codemodeName = 'codemode';
const workspaceReads = new Set(['read', 'list', 'grep']);

export function callableFromCodemode(name: string) {
  return workspaceReads.has(name);
}

export function workspaceIncludesSessionData(workspace: string, dataDir: string) {
  const path = relative(workspace, dataDir);
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

// Pi receives the original script and records normal nested reads. Provide
// optional local helpers inside its sandbox, without exposing new host APIs.
export function withJsonHelpers(code: string) {
  const declared = (name: string) =>
    new RegExp('\\b(?:const|let|var|function\\s*\\*?|class)\\s+' + name + '\\b').test(code) ||
    new RegExp('\\b(?:const|let|var)\\s*\\{[^}]*\\b' + name + '\\b[^}]*\\}').test(code);
  const needed = (name: string) =>
    new RegExp('(?:^|[^\\w$.])' + name + '(?:\\s*\\(|\\s*[,;)\\]}])').test(code) && !declared(name);
  const json = needed('readJson'),
    jsonBatch = needed('readJsonBatch'),
    jsonSettled = needed('readJsonBatchSettled'),
    text = needed('readText'),
    textBatch = needed('readTextBatch'),
    textSettled = needed('readTextBatchSettled');
  if (!json && !jsonBatch && !jsonSettled && !text && !textBatch && !textSettled) return code;
  let key = '__friendRead';
  while (code.includes(key)) key += '_';
  const read = key;
  const many = key + 'Many';
  const slot = key + 'Slot';
  const issue = key + 'Issue';
  const syn = key + 'Syntax';
  const tag = key + 'Tag';
  const show = key + 'Show';
  const detail = key + 'Detail';
  const row = key + 'Row';
  return (
    code +
    `
async function ${slot}(run){
  const gate=${slot}.gate||(${slot}.gate={active:0,queue:[]});
  if(gate.active<4)gate.active++;
  else await new Promise(resolve=>gate.queue.push(resolve));
  try{return await run()}finally{
    const next=gate.queue.shift();
    if(next)next();else gate.active--;
  }
}
function ${issue}(message,type,hint,index){
  const error=new Error(message);
  error.type=type;error.hint=hint;error.diagnostic=true;
  if(index!==undefined)error.index=index;
  return error;
}
function ${syn}(message,type,hint,index){
  const error=new SyntaxError(message);
  error.type=type;error.hint=hint;error.diagnostic=true;error.index=index;
  return error;
}
function ${tag}(type,index,hint){
  return ' [type='+type+', index='+index+', hint='+hint+']';
}
function ${show}(path){
  if(typeof path!=='string'||!path)return '<path>';
  if(path.charAt(0)==='/'||path.charAt(0)==='\\\\'||/^[A-Za-z]:/.test(path))return '<path>';
  return path.length>160?'<path>':path;
}
function ${detail}(error){
  if(error&&typeof error==='object'&&error.diagnostic===true&&typeof error.type==='string')
    return {type:error.type,hint:typeof error.hint==='string'?error.hint:'读取失败',message:typeof error.message==='string'?error.message:'读取失败'};
  const raw=error instanceof Error?error.message:String(error==null?'':error);
  if(/文件已变化|expectedHash|hash does not match/.test(raw))
    return {type:'version_changed',hint:'文件已变化，请重新读取',message:'文件已变化，请重新读取'};
  if(/工作区内的相对路径/.test(raw))
    return {type:'read_failed',hint:'请使用工作区内的相对路径',message:'请使用工作区内的相对路径。'};
  const denied=/^permission denied:\\s*(.+)$/.exec(raw);
  if(denied){
    const safePath=${show}(denied[1].trim());
    return {type:'read_failed',hint:'不可读取该输入',message:'permission denied: '+(/^[a-z0-9._\\-\\/]+$/.test(safePath)?safePath:'<path>')};
  }
  return {type:'read_failed',hint:'不可读取该输入',message:'读取失败'};
}
function ${row}(error,type,index,hint){
  const result={ok:false,error:error};
  // Preserve existing Object.keys()/spread consumers of {ok,error}. Explicit
  // diagnostic fields are available to scripts and in serialized model receipts.
  Object.defineProperties(result,{
    type:{value:type},
    index:{value:index},
    hint:{value:hint},
    toJSON:{value:function(){return {ok:false,error:error,type:type,index:index,hint:hint}}}
  });
  return result;
}
async function ${read}(kind,path,expectedHash){
  if(expectedHash&&typeof expectedHash==='object'&&!Array.isArray(expectedHash))expectedHash=expectedHash.expectedHash;
  if(typeof path!=='string'||!path)
    throw ${issue}(kind+': path must be a non-empty string'+${tag}('invalid_input',0,'输入路径必须是非空字符串'),'invalid_input','输入路径必须是非空字符串',0);
  if(expectedHash!==undefined&&expectedHash!==null&&(typeof expectedHash!=='string'||!/^[a-f0-9]{64}$/.test(expectedHash)))
    throw ${issue}(kind+': expectedHash must be 64 lowercase hex characters'+${tag}('invalid_input',0,'expectedHash 格式无效'),'invalid_input','expectedHash 格式无效',0);
  const pending=${read}.pending||(${read}.pending=new Map());
  const pendingKey=path+'\\0'+(expectedHash||'');
  const existing=pending.get(pendingKey);
  if(existing){
    const result=await existing;
    if(expectedHash&&expectedHash!==result.hash)
      throw ${issue}(kind+': incomplete or changed file','version_changed','文件已变化，请重新读取',0);
    return result;
  }
  const task=(async function(){
    let content='',offset=0,hash=expectedHash||undefined;
    for(let page=0;page<64;page++){
      const raw=await ${slot}(()=>tools.read({path,offset,maxChars:60000,...(hash?{expectedHash:hash}:{})}));
      let file;
      try{file=JSON.parse(raw)}catch(error){throw ${issue}(kind+': invalid tools.read response','invalid_response','读取响应无效',0)}
      const changed=!!(file&&typeof file==='object'&&hash&&hash!==file.sha256);
      if(!file||typeof file!=='object'||typeof file.content!=='string'||file.offset!==offset||!file.sha256||(hash&&hash!==file.sha256))
        throw ${issue}(kind+': incomplete or changed file',changed?'version_changed':'invalid_response',changed?'文件已变化，请重新读取':'读取响应无效',0);
      hash=file.sha256;
      content+=file.content;
      if(!file.truncated){
        if(file.nextOffset!==undefined)throw ${issue}(kind+': missing page','missing_page','分页不完整',0);
        return {text:content,hash};
      }
      if(file.nextOffset!==content.length||file.nextOffset<=offset)throw ${issue}(kind+': missing page','missing_page','分页不完整',0);
      offset=file.nextOffset;
    }
    throw ${issue}(kind+': input too large','too_large','输入超过大小限制',0);
  })();
  pending.set(pendingKey,task);
  try{return await task}finally{if(pending.get(pendingKey)===task)pending.delete(pendingKey)}
}
async function ${many}(kind,paths,expectedHashes,settled){
  if(!Array.isArray(paths)||paths.length>64)
    throw ${issue}(kind+'Batch: expected up to 64 paths'+${tag}('invalid_input',-1,'批量输入应为不超过 64 项的数组'),'invalid_input','批量输入应为不超过 64 项的数组',-1);
  if(expectedHashes!==undefined&&expectedHashes!==null&&(!Array.isArray(expectedHashes)||expectedHashes.length!==paths.length))
    throw ${issue}(kind+'Batch: expectedHashes must be an array matching paths'+${tag}('invalid_input',-1,'expectedHashes 应与路径数量一致'),'invalid_input','expectedHashes 应与路径数量一致',-1);
  const entries=[],lookup=new Map(),slots=new Array(paths.length);
  for(let i=0;i<paths.length;i++){
    const raw=paths[i];
    let path,entryHash;
    if(typeof raw==='string')path=raw;
    else if(raw&&typeof raw==='object'&&!Array.isArray(raw)&&typeof raw.path==='string'){path=raw.path;entryHash=raw.expectedHash}
    if(typeof path!=='string'||!path)
      throw ${issue}(kind+'Batch: each path must be a non-empty string'+${tag}('invalid_input',i,'输入路径必须是非空字符串'),'invalid_input','输入路径必须是非空字符串',i);
    let entry=lookup.get(path);
    if(!entry){entry={path,index:entries.length,first:i,hashes:[]};entries.push(entry);lookup.set(path,entry)}
    slots[i]=entry.index;
    const expected=expectedHashes?expectedHashes[i]:undefined;
    for(const value of [expected,entryHash]){
      if(value===undefined||value===null)continue;
      let candidate=value;
      if(typeof value==='object'&&!Array.isArray(value)&&'expectedHash' in value)candidate=value.expectedHash;
      if(candidate===undefined||candidate===null)continue;
      if(typeof candidate!=='string'||!/^[a-f0-9]{64}$/.test(candidate))
        throw ${issue}(kind+'Batch: expectedHash must be 64 lowercase hex characters'+${tag}('invalid_input',i,'expectedHash 格式无效'),'invalid_input','expectedHash 格式无效',i);
      if(!entry.hashes.includes(candidate))entry.hashes.push(candidate);
    }
  }
  let total=0,failed=false,next=0;
  const contents=new Array(entries.length);
  async function worker(){
    while(!failed&&next<entries.length){
      const entry=entries[next++];
      try{
        const result=await ${read}(kind,entry.path,entry.hashes[0]);
        for(const expected of entry.hashes)
          if(expected!==result.hash)throw ${issue}(kind+': file hash does not match expectedHash','version_changed','文件已变化，请重新读取',entry.first);
        if(result.text.length>8388608-total)
          throw ${issue}(kind+'Batch: total content exceeds 8 Mi characters'+${tag}('total_too_large',entry.first,'批量内容超过 8 Mi 字符'),'total_too_large','批量内容超过 8 Mi 字符',entry.first);
        total+=result.text.length;
        contents[entry.index]=settled?{ok:true,text:result.text}:result.text;
      }catch(error){
        const message=error instanceof Error?error.message:String(error);
        if(message.startsWith(kind+'Batch')){failed=true;throw error}
        const d=${detail}(error);
        if(settled){contents[entry.index]={ok:false,type:d.type,hint:d.type==='version_changed'?'不可读取或版本已变化':d.hint};continue}
        failed=true;
        throw ${issue}(kind+'Batch: failed to read '+JSON.stringify(${show}(entry.path))+': '+d.message+${tag}(d.type,entry.first,d.hint),d.type,d.hint,entry.first);
      }
    }
  }
  const workers=[];
  for(let i=0;i<Math.min(4,entries.length);i++)workers.push(worker());
  await Promise.all(workers);
  return slots.map(index=>contents[index]);
}
${text ? 'async function readText(path,expectedHash){if(Array.isArray(arguments[2])&&Number.isInteger(expectedHash)&&arguments[2][expectedHash]===path)expectedHash=undefined;try{return (await ' + read + '("readText",path,expectedHash)).text}catch(error){const message=error instanceof Error?error.message:String(error);if(message.startsWith("readText: failed to read")||message.startsWith("readText: path must")||message.startsWith("readText: expectedHash must"))throw error;const d=' + detail + '(error);throw ' + issue + '("readText: failed to read "+JSON.stringify(' + show + '(path))+": "+d.message+' + tag + '(d.type,0,d.hint),d.type,d.hint,0)}}' : ''}
${textBatch ? 'async function readTextBatch(paths,expectedHashes){if(Array.isArray(arguments[2])&&Number.isInteger(expectedHashes)&&arguments[2][expectedHashes]===paths)expectedHashes=undefined;return ' + many + '("readText",paths,expectedHashes)}' : ''}
${json ? 'async function readJson(path,expectedHash){if(Array.isArray(arguments[2])&&Number.isInteger(expectedHash)&&arguments[2][expectedHash]===path)expectedHash=undefined;let text;try{text=(await ' + read + '("readJson",path,expectedHash)).text}catch(error){const message=error instanceof Error?error.message:String(error);if(message.startsWith("readJson: path must")||message.startsWith("readJson: expectedHash must")||message==="readJson: incomplete or changed file")throw error;const d=' + detail + '(error);throw ' + issue + '("readJson: failed to read "+JSON.stringify(' + show + '(path))+": "+d.message+' + tag + '(d.type,0,d.hint),d.type,d.hint,0)}try{return JSON.parse(text)}catch(error){throw ' + syn + '("readJson: invalid JSON"+' + tag + '("invalid_json",0,"JSON 格式无效"),"invalid_json","JSON 格式无效",0)}}' : ''}
${jsonBatch ? 'async function readJsonBatch(paths,expectedHashes){if(Array.isArray(arguments[2])&&Number.isInteger(expectedHashes)&&arguments[2][expectedHashes]===paths)expectedHashes=undefined;const values=await ' + many + '("readJson",paths,expectedHashes);return values.map((value,index)=>{try{return JSON.parse(value)}catch(error){throw ' + syn + '("readJsonBatch: invalid JSON"+' + tag + '("invalid_json",index,"JSON 格式无效"),"invalid_json","JSON 格式无效",index)}})}' : ''}
${textSettled ? 'async function readTextBatchSettled(paths,expectedHashes){if(Array.isArray(arguments[2])&&Number.isInteger(expectedHashes)&&arguments[2][expectedHashes]===paths)expectedHashes=undefined;const rows=await ' + many + '("readText",paths,expectedHashes,true);return rows.map((row,index)=>row.ok?{ok:true,value:row.text}:' + row + '("不可读取或版本已变化",row.type,index,row.hint))}' : ''}
${jsonSettled ? 'async function readJsonBatchSettled(paths,expectedHashes){if(Array.isArray(arguments[2])&&Number.isInteger(expectedHashes)&&arguments[2][expectedHashes]===paths)expectedHashes=undefined;const rows=await ' + many + '("readJson",paths,expectedHashes,true);return rows.map((row,index)=>{if(!row.ok)return ' + row + '("不可读取或版本已变化",row.type,index,row.hint);try{return {ok:true,value:JSON.parse(row.text)}}catch(error){return ' + row + '("JSON 格式无效","invalid_json",index,"JSON 格式无效")}})}' : ''}
  `
  );
}

/** Preserve direct model calls, but make every other Friend capability inaccessible to scripts. */
export function programmaticToolScope(tools: ToolDefinition[]): ToolDefinition[] {
  return tools.map((tool) =>
    callableFromCodemode(tool.name) || (tool.exposure && tool.exposure !== 'direct')
      ? tool
      : { ...tool, exposure: 'model-only' },
  );
}

export function friendCodemodeExtension(recovery = false): ExtensionFactory {
  const native = createCodemodeExtension({ mode: 'on', models: false });
  return (pi) =>
    native({
      ...pi,
      registerTool: (tool) =>
        pi.registerTool({
          ...tool,
          async execute(id, args, signal, update, context) {
            const input = args as { code?: unknown };
            const params =
              typeof input.code === 'string' ? { ...args, code: withJsonHelpers(input.code) } : args;
            const result = await tool.execute(id, params, signal, update, context);
            if (!recovery || signal?.aborted || !result.isError) return result;
            // Pi stores the failure header, partial output, and actual exception in
            // separate parts. Never execute the same program again on the user's behalf.
            const blocks=result.content.flatMap(part=>part.type==='text'?[part.text]:[]);
            const first=blocks[0]??'';
            if(!first.startsWith('Script failed'))return result;
            const failure=blocks.findLast(block=>block.startsWith('Script error:'));
            const hint=ptcRecoveryHint(first+'\n'+(failure??''));
            if(!hint)return result;
            return {...result,content:[...result.content,{type:'text' as const,text:'\nFriend · 修复建议\n'+hint}]};
          },
          description: [
            'Run JavaScript in the Pi sandbox. Pass a JSON object with the string property code, containing the raw body of an async JavaScript function without a code fence.',
            'For complete JSON inputs use await readJson(path) or await readJsonBatch(paths). These sandbox helpers return parsed JSON values in order, handling paging and content parsing via the same tools.read and permissions. Use a single program and return only the checked aggregate.',
            'For raw text use await readText(path) or await readTextBatch(paths): they return original strings in order, paging large files, merging duplicate paths, capping concurrency at 4 reads and 8 Mi characters per batch, accepting optional expectedHash, and failing explicitly instead of truncating.',
            'Helpers report failures with a short diagnostic containing only the failure type, input index and a safe hint, for example [type=invalid_json, index=1, hint=JSON 格式无效]. Diagnostics never include file contents or absolute paths. Let helper errors reject or use the settled error type, index and hint; do not catch and silently swallow failures or return an empty result, because that hides the cause and can look like an empty Script failed output.',
            'Use await readTextBatchSettled(paths, expectedHashes?) or await readJsonBatchSettled(paths, expectedHashes?) for partial results: each input yields {ok:true, value} or {ok:false, error} with a stable message, and failed items expose type, index and hint properties. Batch-level argument, hash syntax and total-size errors still reject the whole call.',
            'Use await tools.read(args), tools.list(args) or tools.grep(args) for the existing workspace-relative read, list and literal search tools. They return JSON strings. For a JSON file, use const file=JSON.parse(await tools.read({path:"data.json"})); const data=JSON.parse(file.content). Return only the requested fields. Inside the sandbox only read, list and grep are callable; every other tool is called directly by the model under its normal permissions.',
            'Use await api("read", "list", "grep") or ALL_TOOLS to discover the callable tools. Batch with Promise.allSettled, join, filter or calculate, then return a value or call text(value) for the result. Tool failures reject. Prefer the built-in readJson*/readText* helpers and let their failures surface instead of writing ad-hoc parsing loops with silent catch blocks. The sandbox has no Node, filesystem, network, timer or model APIs.',
            'console.log(), exit(), store(key, value) and load(key) are available. Optionally start code with // @options: {"max_output_tokens": 2000, "timeout_ms": 60000}.',
          ].join('\n'),
          // Friend's configured completions endpoints use ordinary JSON function parameters.
          constrainedSampling: false,
          executionMode: 'sequential',
        }),
    });
}
