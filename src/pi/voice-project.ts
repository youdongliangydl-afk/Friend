import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import { safeReadTargetPath } from './shared';
import { voicePrefix } from './personal-voice-contract';
import type { JsonShape } from './document-format';
import type { ProjectCandidate } from './project-target';
import type { VoiceDispatch } from './voice-intent';

const opt = Type.Optional;
const yes = opt(Type.Literal(true));
const literal = Type.String({minLength:1,maxLength:512});
const list = Type.Array(literal,{minItems:1,maxItems:8,uniqueItems:true});
const labels = Type.Array(Type.String({minLength:1,maxLength:48}),{minItems:1,maxItems:12,uniqueItems:true});
const choice = <const T extends string[]>(...values:T) => Type.Unsafe<T[number]>({type:'string',enum:values});
const base = {
  names:opt(list), current:yes, localFiles:yes, mode:opt(choice('reply','files')),
  edit:opt(Type.String({minLength:1,maxLength:512,description:'仅明确点名且要原位修改的本地相对文件路径，含扩展名，不填指令或移动、清理对象'})),
  inputs:opt(Type.Array(literal,{minItems:1,maxItems:8,uniqueItems:true,
    description:'只列明示的本地输入文件相对路径，须带扩展名。目录、类别或外部资料源不能作路径。'})), rootOnly:yes, template:opt(choice('report','research','testing','none')), panel:yes,
  development:opt(Type.Array(labels.items,{minItems:1,maxItems:12,description:'仅开发与独立验收，分列每个交付项'})),
  tests:opt(Type.Boolean()),
  revision:opt(Type.Enum(['scope','priority','rework'],{type:'string',
    description:'仅已有事项：scope 改交付范围，priority 调顺序，rework 改内容或版式。'})),
  jsonKeys:opt(Type.Array(literal,{minItems:2,maxItems:16,uniqueItems:true})),
  jsonTypes:opt(Type.Record(Type.String(),choice('string','number','boolean'))),
};
const standalone = Type.Object(base,{additionalProperties:false});
const referenced = Type.Object({
  ...base, index:opt(Type.Integer({minimum:1})), resume:yes, followup:opt(choice('once','recurring','conditional')),
  handoff:opt(Type.Object({source:list,destination:list},{additionalProperties:false,description:'明确在两个项目之间交接，按顺序列出产物'})),
  change:opt(Type.Object({kind:choice('scope','priority','rework'), items:opt(labels)},
    {additionalProperties:false,description:'仅原开发交付的范围、优先、返工。仅整版返工可不填条目'})),
},{additionalProperties:false});

export const voiceProjectSchema = (linked:boolean) => linked ? referenced : standalone;
type Plan = Static<typeof referenced>;

function invalid(): never { throw Error('请核对本次语音交办的项目和范围。'); }

// A model can describe the owner's constraint, never supply a resolved workspace,
// grant, task id or delivery version. All directory and session checks remain in Manager.
export function voiceProject(dispatch:VoiceDispatch|undefined, authored?:string) {
  if (!dispatch || !authored) return invalid();
  const query = dispatch.kind==='query';
  const agent = !query && dispatch.route==='agent';
  const raw = agent ? dispatch.args?.project : undefined;
  if (raw!==undefined && !Check(referenced,raw)) return invalid();
  const p:Plan = raw ?? {};
  const original = (authored.startsWith(voicePrefix) ? authored.slice(voicePrefix.length) : authored).normalize('NFC');
  const text = dispatch.text?.normalize('NFC') ?? original;
  if (!text.trim() || !original.includes(text)) return invalid();
  // A revision of ordinary work and a change to a paired development
  // delivery use different version ledgers. One turn must not update both.
  if (p.revision && p.change) return invalid();
  const quote = (name:string) => {
    const value=name.normalize('NFC');
    if (value!==value.trim() || !value || /[\p{Cc}\p{Cf}]/u.test(value) || !text.includes(value)) return invalid();
    return value;
  };
  const path = (name:string) => {
    const value = quote(name);
    if (!safeReadTargetPath(value) || value.includes('\\') ||
        value.split('/').some(part=>!part || part.startsWith('.') || part.toLowerCase()==='node_modules')) return invalid();
    // Never accept a basename or suffix cut out of a different path.
    if (!literalPath(text,value)) return invalid();
    return value;
  };
  const names = p.names?.map(quote) ?? [];
  const inputs = p.inputs?.map(path) ?? [];
  if (inputs.some(name=>!/^(?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,78}\/){0,6}[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,118}\.(?:csv|tsv|json|jsonl|xlsx|md|txt|docx|pdf)$/iu.test(name))) return invalid();
  const edit = p.edit && path(p.edit);
  if (edit && (p.mode!=='files' || !/\.(?:txt|text|md|markdown|csv|tsv|json|jsonl|xlsx|pdf)$/iu.test(edit))) return invalid();
  if (p.mode==='reply' && (p.development || p.handoff || p.change)) return invalid();
  const pair = p.handoff && {source:p.handoff.source.map(path),destination:p.handoff.destination.map(path)};
  if (pair && (p.index || p.current || names.length || pair.source.some(s=>pair.destination.includes(s)) ||
      [...pair.source,...pair.destination].some(s=>!/^(?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,95}\/){0,6}[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,95}\.(?:json|md|txt|csv|tsv)$/iu.test(s)))) return invalid();
  const handoff = pair && pair.source.length===1 && pair.destination.length===1 ?
    {source:pair.source[0],destination:pair.destination[0]} : undefined;
  if (p.change && !p.change.items && p.change.kind!=='rework') return invalid();
  p.change?.items?.forEach(quote);
  p.development?.forEach(quote);
  const keys = p.jsonKeys?.map(quote);
  if (keys?.some(key=>!/^[a-z_][\w-]{0,47}$/iu.test(key) || ['__proto__','constructor','prototype'].includes(key)) ||
      Object.keys(p.jsonTypes??{}).some(key=>!keys?.includes(key))) return invalid();

  return {
    ...p, names, query, edit, handoff, indexed:handoff ? undefined : pair,
    mode:query ? 'reply' as const : p.mode,
    localFiles:!!(p.localFiles || edit || inputs.length),
    quoteWork:!query && ((dispatch.route==='desktop' && dispatch.args?.operation==='quoteWork') ||
      (dispatch.route==='workDesk' && dispatch.args?.op==='quote')),
    selectors(candidates:ProjectCandidate[], projects?:string[]) {
      if (pair && projects?.length!==2) return;
      const targets = [...names];
      if (p.current || p.index) {
        const selected = p.index ? projects?.[p.index-1] : projects===undefined ?
          candidates.find(c=>c.source==='default')?.path : projects.length===1 ? projects[0] : undefined;
        if (!selected || (p.index && p.current) || !candidates.some(c=>c.path===selected)) return;
        targets.push(selected);
      }
      return targets;
    },
    sources(goal:string,outputs:readonly string[] = []) {
      const command = goal.normalize('NFC');
      return inputs.filter(name=>!outputs.includes(name) && literalPath(command,name)).sort();
    },
    jsonShape(paths:string[]):JsonShape|undefined {
      if (keys && paths.length===1 && paths[0].toLowerCase().endsWith('.json'))
        return {path:paths[0],keys,types:{...p.jsonTypes}};
    },
  };
}

// Structural token boundaries only. Adjacent Han characters are common in ASR.
function literalPath(source:string,name:string) {
  for (let i=source.indexOf(name); i>=0; i=source.indexOf(name,i+1)) {
    if ((!i || !/[\w.\/-]/u.test(source[i-1])) && !/^[\w.\/-]/u.test(source.slice(i+name.length))) return true;
  }
  return false;
}
