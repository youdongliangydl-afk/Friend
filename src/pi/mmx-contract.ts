/** Public M Plan candidates, never a claim that a particular account can use them. */
export const mmxModels = ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'DeepSeek-Flash'] as const;
export type MmxRegion = 'cn' | 'global';
export type MmxStatus = 'ready' | 'missing' | 'legacy' | 'inactive' | 'unknown' | 'mismatch' | 'timeout' | 'cancelled' | 'expired' | 'limited' | 'denied' | 'offline';
export interface MmxPlan {
  region: MmxRegion;
  hints: string[];
  unavailable: string[];
  exhausted: Record<string,string>;
  general: boolean;
}
// The shared quota pool is not a model ID or proof of an individual entitlement.
export function mmxSuggested(plan:MmxPlan|undefined,model:string){
  return !!plan&&mmxModels.some(id=>id===model)&&(plan.general||plan.hints.includes(model))&&
    !plan.unavailable.includes(model);
}
export function mmxInitialModel(plan:MmxPlan|undefined,chosen:{model:string}[],firstInstall:boolean){
  return firstInstall?chosen.find(row=>mmxSuggested(plan,row.model))?.model??'':'';
}
export function mmxSource(plan:MmxPlan|undefined,model:string){
  return plan?.hints.includes(model)?'官方工具提示':plan?.general?'套餐目录':'公开目录候选';
}
export const mmxPurpose = '仅用于你主动发起的文本对话。后台和定时任务不会使用这份套餐，不会自动切换到按量付费。';
export const mmxNotice: Record<MmxStatus,string> = {
  ready:'官方工具已就绪。',
  missing:'未找到 MiniMax 官方工具 mmx。安装后请重新检测，或主动选择标准 API。',
  legacy:'官方工具版本不兼容。请更新后重新检测。',
  inactive:'未检测到有效套餐。请在 MiniMax 核对所选地区和套餐。',
  unknown:'暂时无法确认套餐状态。请稍后重新核对，原连接保持不变。',
  mismatch:'授权地区与选择不一致。请核对地区后重新授权。',
  timeout:'等待超时。请检查网络，重新发起授权或请求。',
  cancelled:'本次授权已取消，原连接保持不变。',
  expired:'MiniMax 授权已失效，请重新登录。',
  limited:'MiniMax 套餐额度不足或已限流，请核对额度后再试。',
  denied:'当前套餐未允许该型号，请核对型号或选择其他已启用的模型。',
  offline:'暂时无法连接 MiniMax 官方工具，请检查网络后重试。',
};
