import type { ModelApi } from './shared';

export type ServiceCompany = 'openai' | 'deepseek' | 'minimax' | 'glm' | 'kimi' | 'ark';
export interface ServiceRoute {
  provider: string;
  region: string;
  api: ModelApi;
  baseUrl: string;
}
export type Service = { id: ServiceCompany; name: string; detail: string; routes: ServiceRoute[] };
const chat: ModelApi = 'openai-completions';
const messages: ModelApi = 'anthropic-messages';
const route = (provider: string, region: string, baseUrl: string, api: ModelApi = chat): ServiceRoute =>
  ({provider, region, baseUrl, api});

/** The endpoint operator owns the account. Never infer it from a model id or a local display name. */
export const services: readonly Service[] = [
  { id:'openai',name:'OpenAI',detail:'ChatGPT 套餐或 API Key', routes:[
    route('openai','全球','https://api.openai.com/v1','openai-responses'),
  ]},
  { id:'deepseek',name:'DeepSeek',detail:'官方 API Key',routes:[
    route('deepseek','中国大陆','https://api.deepseek.com'),
  ]},
  { id:'minimax',name:'MiniMax',detail:'浏览器授权套餐或标准 API',routes:[
    route('minimax-cn','国内站','https://api.minimax.cn/anthropic',messages),
    route('minimax','国际站','https://api.minimax.io/anthropic',messages),
  ]},
  { id:'glm',name:'智谱 GLM',detail:'智谱开放平台或 Z.AI',routes:[
    route('zhipu','智谱 · 中国大陆','https://open.bigmodel.cn/api/paas/v4'),
    route('zai','Z.AI · 国际站','https://api.z.ai/api/paas/v4'),
  ]},
  { id:'kimi',name:'Kimi',detail:'月之暗面 · Moonshot',routes:[
    route('moonshot-cn','国内站','https://api.moonshot.cn/v1'),
    route('moonshot','国际站','https://api.moonshot.ai/v1'),
  ]},
  { id:'ark',name:'火山方舟',detail:'模型名称或接入点 ID',routes:[
    route('ark','北京','https://ark.cn-beijing.volces.com/api/v3'),
  ]},
];

const aliases = new Map<string,ServiceCompany>([
  ['kimi-code','kimi'],['kimi-coding','kimi'],['kimi code','kimi'],['月之暗面','kimi'],
  ['z.ai','glm'],['智谱','glm'],['智谱 glm','glm'],['chatgpt','openai'],['火山方舟','ark'],
]);
const operators = new Map<string,ServiceCompany>([
  ['api.kimi.com','kimi'], ['api.moonshot.ai','kimi'], ['api.minimaxi.com','minimax'],
]);
for (const service of services) {
  aliases.set(service.id,service.id);
  for (const r of service.routes) {
    aliases.set(r.provider,service.id);
    operators.set(new URL(r.baseUrl).hostname,service.id);
  }
}

export function serviceCompany(provider?: string, baseUrl?: string): ServiceCompany | undefined {
  if (baseUrl) {
    const endpoint = URL.parse(baseUrl);
    if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.port) return;
    const host = endpoint.hostname.toLowerCase();
    if (!host) return;
    if (/^ark\.[a-z0-9-]+\.volces\.com$/.test(host)) return 'ark';
    return operators.get(host);
  }
  return aliases.get(provider?.trim().toLowerCase() ?? '');
}

export function companyKey(provider: string | undefined, baseUrl: string) {
  const company = serviceCompany(provider,baseUrl);
  if (company) return company;
  const origin = URL.parse(baseUrl)?.origin;
  if (!origin || origin === 'null') throw Error('请核对模型服务地址。');
  return 'custom:' + origin;
}

export interface AccountBinding { company: string; accountId: string }
export function occupiedAccount(bindings: readonly AccountBinding[], company: string) {
  const accounts = new Set(bindings.filter(b=>b.company===company).map(b=>b.accountId));
  if (accounts.size>1 || accounts.has('')) throw Error('该服务存在冲突的账号绑定，请重新连接。');
  return accounts.values().next().value;
}

// The company slot does not grant access to each of its endpoints. Reuse
// requires the exact operator, account generation, route and protocol.
export interface AccountRoute extends AccountBinding { baseUrl: string; api: ModelApi; provider: string }
export function sameAccountRoute(a: AccountRoute, b: AccountRoute) {
  return !!a.accountId && a.accountId===b.accountId && a.company===b.company &&
    a.company===companyKey(a.provider,a.baseUrl) && a.provider===b.provider &&
    a.api===b.api && a.baseUrl===b.baseUrl;
}
