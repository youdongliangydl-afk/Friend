import type { Pending, Settings } from './shared';

export type QuestionMode = 'ask' | 'auto';
export const defaultQuestionWaitSeconds = 10;

export function validQuestionWait(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3600;
}

export function questionMode(settings: Settings['desktop']): QuestionMode {
  return settings?.questionMode === 'auto' ? 'auto' : 'ask';
}

// The tool's flag is necessary but cannot on its own turn a request for
// permission, facts or a commitment into a reversible presentation preference.
const presentation = /排序|顺序|怎么排|如何排|按什么排|排版|排列|格式|样式|风格|体裁|语气|配色|颜色|字号|字体|版式|布局|分组|展示方式|如何展示|呈现|详略|篇幅|措辞|\b(?:format|style|layout|tone|colou?r|font|sort|order|grouping|presentation|wording|length)\b/iu;
const requiresOwner = [
  /权限|授权|同意|批准|审批|允许|确认|拍板|决定|必须|缺少|缺失|缺了|尚缺|未知|补齐|补充|事实|真实|实际|准确|原本|是否为|是什么/u,
  /口令|令牌|密码|密钥|验证码|隐私|敏感|账号|账户|身份证|合同|金额|价格|付款|支付|转账|购买|下单|签署/u,
  /提交|上传|外发|发送|发出|发给|转发|投递|收件|邮件|发布|公开|共享|分享|邀请|通知|预约|日程|取消|https?:\/\//iu,
  /删除|移除|清空|覆盖|替换|修改|变更|保存|写入|执行|运行|部署|安装|同步|不可逆|风险/u,
  /\b(?:permission|authori[sz]\w*|allow|approv\w*|consent|confirm\w*|decide|must|missing|unknown|fact|password|secret|token|private|sensitive)\b/iu,
  /\b(?:pay\w*|buy|purchase|sign|submit|upload|send|forward|recipient|e?mail|publish|share|invite|schedule|cancel|delete|remove|overwrite|replace|modify|save|write|execute|run|deploy|install|irreversible)\b/iu,
];

export function safeRecommendation(title: string, options?: string[], recommendation?: string): recommendation is string {
  if (!recommendation?.trim() || !options || options.length < 2 || options.length > 6 ||
      !options.includes(recommendation) || options.some(option => !option.trim()) ||
      new Set(options.map(option => option.trim().normalize('NFKC'))).size !== options.length) return false;
  const text = [title, ...options].join(' ').normalize('NFKC').replace(/\p{Cf}/gu, '');
  const compact = text.replace(/\s+/gu, '');
  return presentation.test(title) && !requiresOwner.some(pattern => pattern.test(text) || pattern.test(compact));
}

export function questionPolicy(request: Pending, mode: QuestionMode, eligible: boolean, waitSeconds = defaultQuestionWaitSeconds) {
  const recommendation = request.recommendedOption;
  if (
    mode !== 'auto' ||
    !eligible ||
    request.automaticAnswerAllowed !== true ||
    request.kind !== 'question' ||
    request.tool !== 'ask_user' ||
    request.risk !== undefined ||
    request.target !== undefined || request.before !== undefined || request.after !== undefined ||
    request.previousProject || request.planDocument || request.detail.trim() ||
    !validQuestionWait(waitSeconds) ||
    !safeRecommendation(request.title, request.options, recommendation)
  )
    return;
  return { mode: 'auto' as const, waitMs: waitSeconds * 1000, recommendation };
}
