import {createHash} from 'node:crypto';
import {existsSync,lstatSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parse} from 'yaml';
import { validateModelConfig, type OpenAIConfig } from './model-config';

// Only the local preview opts into this link. Neither an endpoint nor a credential
// travels with the package. Rotating the key does not change the pinned identity.
export function previewArk(home:string, root:string, product:string, connect:boolean) {
  if (!/^Friend-Pi-work-preview-\d{4}-\d{4}$/.test(product)) return;
  const pin=join(root,'ark-flash.link');
  try {
    if (!connect && !existsSync(pin)) return;
    const file=join(home,'.minimax','config.yaml');
    const info=lstatSync(file);
    if(!info.isFile() || info.size>4*1024*1024 || info.uid!==process.getuid?.())return;
    const entry=parse(readFileSync(file,'utf8'),{maxAliasCount:0,logLevel:'silent'})?.custom_provider?.['ark-deepseek-v41-flash'];
    if(entry?.enabled!==true || entry.api!=='openai-completions' || entry.options?.authMode!=='api-key')return;
    const matches=Object.entries(entry.models??{}).filter(([,m])=>{
      const name=(m as {name?:string})?.name;
      return typeof name==='string' && /deepseek-v4\.1-flash/i.test(name) && /300\s*万\s*tpm/i.test(name);
    });
    if(matches.length!==1)return;
    const [model,metadata]=matches[0];
    const url=new URL(entry.options.baseURL);
    if(url.protocol!=='https:' || url.search || url.hash || url.username || url.password ||
       !/^\/api\/v3\/?$/.test(url.pathname) || !/^ep-[a-z0-9-]+$/i.test(model))return;
    const baseUrl=url.href.replace(/\/$/,'');
    const fingerprint=createHash('sha256').update(JSON.stringify([baseUrl,model,entry.api])).digest('hex');
    const linked=existsSync(pin);
    if(linked && (!lstatSync(pin).isFile() || readFileSync(pin,'utf8')!==fingerprint))return;
    const apiKey=entry.options.apiKey;
    if(typeof apiKey!=='string'|| !/^[!-~]+$/.test(apiKey) || apiKey.startsWith('${'))return;
    const config:OpenAIConfig={provider:'ark',api:'openai-completions',baseUrl,model,apiKey,
      thinkingMode:'reasoning-effort',reasoningEffort:'high',reasoningEffortLevels:['low','high','max'],
      contextWindow:1_000_000,maxOutputTokens:32_768,supportsImages:(metadata as {attachment?:boolean}).attachment===true};
    validateModelConfig(config);
    if(!linked)writeFileSync(pin,fingerprint,{mode:0o600,flag:'wx'});
    return {config,first:!linked};
  } catch { return; } // Never include a YAML parser diagnostic or config value in a log.
}
