import type { ModelApi, ModelOptions } from './shared';
import type { CatalogItem } from './model-catalog';

export type AccountMode = 'personal' | 'work';
export type AccountState = 'active' | 'expired' | 'revoked' | 'offline' | 'limited' | 'off' | 'locked';
export interface AccountModel extends Omit<ModelOptions,'headers'|'api'> {
  model: string;
  name?: string;
  source?: 'catalog' | 'manual';
  denied?: boolean;
}
export type ModelRoute = { provider: string; baseUrl: string; api: ModelApi; label: string; region: string };
export interface AccountInfo extends ModelRoute {
  company: string;
  accountId: string;
  method: 'key' | 'chatgpt' | 'mmx';
  plan?:import('./mmx-contract').MmxPlan;
  identity: string;
  state: AccountState;
  profiles: Array<AccountModel & { id: string; verified?: boolean }>;
  catalog?: CatalogItem[];
}
export type AccountSnapshot = {
  services: AccountInfo[];
  archived?: AccountInfo[];
  defaults: Partial<Record<AccountMode,string|null>>;
  loading?: boolean;
  locked?: boolean;
};
export type ModelAccountAction =
  | { type:'account'; op:'balance'; accountId:string }
  | { type:'account'; op:'mmx-check' }
  | { type:'account'; op:'mmx-progress'; attempt:string }
  | { type:'account'; op:'begin'; attempt:string; route:ModelRoute; apiKey?:string; headers?:Record<string,string>;
      method:'key'|'chatgpt'|'mmx'; replace?:string; reauthorize?:boolean }
  | { type:'account'; op:'manage'; attempt:string; accountId:string }
  | { type:'account'; op:'catalog'|'cancel'; attempt:string }
  | { type:'account'; op:'probe'; attempt:string; model:AccountModel; confirmed:true }
  | { type:'account'; op:'save'; attempt:string; models:AccountModel[]; personal?:string|null; work?:string|null }
  | { type:'account'; op:'default'; mode:AccountMode; profileId:string|null }
  | { type:'account'; op:'disconnect'|'revoke'|'stop'; accountId:string; confirmed:true }
  ;
export type AccountReply = {
  balance?:import('./subscription').Balance;
  mmx?:import('./mmx-contract').MmxStatus;
  challenge?:string;
  account?:AccountInfo;
  catalog?:CatalogItem[];
  message?:string;
  state?:'identity'|'verified'|'denied'|'busy'|'cancelled'|'offline'|'limited'|'expired'|'empty';
};
