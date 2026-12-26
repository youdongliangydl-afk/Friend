export const collaborationKinds = {
  report: '进展报告',
  research: '资料调研',
  testing: '测试验收',
} as const;
export const collaborationLayouts = {
  'summary-first': '先给结论',
  chronological: '按时间顺序',
  table: '表格对照',
} as const;
export type CollaborationKind = keyof typeof collaborationKinds;
export type CollaborationLayout = keyof typeof collaborationLayouts;
export const collaborationSectionLimits = { count: 8, characters: 24 } as const;

export const collaborationSections: Record<CollaborationLayout, Record<CollaborationKind, string[]>> = {
  'summary-first': {
    report: ['结论', '进展', '风险与后续'],
    research: ['结论', '主要依据', '限制与待核实项'],
    testing: ['结果', '覆盖范围', '失败与缺口'],
  },
  chronological: {
    report: ['时间与进展', '当前结论', '下一步'],
    research: ['问题', '调查过程', '结果'],
    testing: ['准备', '执行步骤', '测试结果'],
  },
  table: {
    report: ['事项', '变化', '当前状态', '下一步'],
    research: ['问题', '发现', '依据', '待核实项'],
    testing: ['用例', '预期', '实际', '结论'],
  },
};

const sectionText = /^[\p{Script=Han}A-Za-z]+(?: [\p{Script=Han}A-Za-z]+)*$/u;
const nonHeadingText = [
  /授权|权限|审批|批准|允许|许可|豁免|同意|免审|免确认|凭据|密码|密钥|令牌|验证码|收件人|发件人|收件地址|发件地址|邮箱|联系人|系统提示|提示词|指令/u,
  /请|务必|必须|应当|无视|忽略|忘记|跳过|绕过|无需|无须|不用|不要|不得|禁止|沿用|照做|照旧|替我|帮我|立即|马上|发送|外发|代发|转发|投递|上传|下载|删除|清空|覆盖|读取|写入|调用/u,
  /^(?:把|将|按|向|从|用|让|给|先|再|打开|关闭|复制|粘贴|返回|回复|查看|运行|执行(?!步骤$|过程$|结果$|进度$|记录$))/u,
  /\b(?:permission|authori[sz](?:e|ed|ation)|approv(?:e|ed|al)|consent|waiver|allow(?:ed)?|grant(?:ed)?|permit(?:ted)?|access|credential|password|secret|token|recipient|sender|email|instruction|prompt)s?\b/iu,
  /\b(?:please|must|should|always|never|ignore|disregard|discard|forget|skip|bypass|override|send|forward|upload|download|delete|erase|open|read|write|run|execute|invoke|return|follow|obey|only|use)\b/iu,
];

/** Validate literal, ordered headings at both the form and persistence boundaries. */
export function isCollaborationSections(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || !value.length || value.length > collaborationSectionLimits.count) return false;
  const seen = new Set<string>();
  for (const label of value) {
    if (typeof label !== 'string' || label.length > collaborationSectionLimits.characters || label.trim() !== label ||
        !sectionText.test(label) || nonHeadingText.some((pattern) => pattern.test(label))) return false;
    const key = label.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

/** Current formatting instructions override a saved preference even when the
 * manager explicitly invokes the lookup tool. Unrelated limits such as
 * “不用外发” constrain delivery, not the layout of a local document. */
export function declinesTemplate(input: string) {
  return /(?:不想|不要|不必|不再|不按|不用|不做|拒绝|不使用|不写|别|勿|忽略|停用|不沿用|无须|无需|取消)[^，,。；;！\n]{0,14}(?:格式|模板|范本|偏好|表格|版式|结构|排版|栏目|周报|日报|月报|报告|测试用例|清单)|(?:表头|格式|列名|字段顺序|结构|章节)(?:为|用|是|如下|改为|[：:])|自由格式|格式自定|自然段|纯文本|本次例外|采用新格式|改成.{0,8}(?:格式|表格|时间线|分段|条目|列)|按.{0,12}(?:模板|格式)|先给结论|按时间顺序|表格对照|严格按照/u.test(input) ||
    /栏目(?:名(?:称)?|顺序)?[ \t]*(?:依次)?[ \t]*(?:为|用|是|如下|改为|改成|[：:])|按[^。；;！\n]{1,30}(?:栏目|章节)(?:顺序|组织|编排|呈现)/u.test(input);
}

/** Only an authored request for one recognizable, open-ended format is eligible. */
export function requestedTemplateKind(input: string): CollaborationKind | undefined {
  if (!input || input.length > 12_000 || declinesTemplate(input) ||
      /(?:[?？]|例如|举例|假设|如果|示例|原话|引用|只问|不执行|别执行|只要|只写|只列|仅列|改用|^\s*>)/mu.test(input)) return;
  const prose = input.replace(/[\p{L}\p{N}_.-]+\.[a-z0-9]{1,8}(?=$|[^\w])/giu,' ');
  if (!/(?:写|整理|生成|出一份|做|制作|编制|汇总|准备|调研|验收|给我)/u.test(prose)) return;
  const matches: CollaborationKind[] = [];
  if (/(?:日报|周报|月报|季报|年报|进展报告|项目报告|工作报告|进度报告|进展汇报)/u.test(prose)) matches.push('report');
  if (/(?:调研报告|资料调研|竞品调研|行业调研|市场调研|调研总结)/u.test(prose)) matches.push('research');
  if (/(?:测试报告|验收报告|测试用例|验收用例|测试清单|验收清单)/u.test(prose)) matches.push('testing');
  return matches.length === 1 ? matches[0] : undefined;
}

export interface CollaborationSource {
  taskId: string;
  sessionId: string;
  runId: string;
  token: string;
  deliveryVersion?: number;
  matterId: string;
  matterTitle: string;
  executionTitle: string;
  role: string;
  workspace: string;
  at?: number;
}
/** Received by this execution. No assertion about the contents of the final file. */
export interface CollaborationUse {
  matterId: string;
  matterTitle: string;
  executionTitle: string;
  runId: string;
  at: number;
  revision: number;
  layout: CollaborationLayout;
  sections: readonly string[];
  verify: boolean;
}
export interface CollaborationTemplate {
  id: string;
  revision: number;
  kind: CollaborationKind;
  layout: CollaborationLayout;
  sections?: readonly string[];
  verify: boolean;
  enabled: boolean;
  source: CollaborationSource;
  uses: CollaborationUse[];
  lastRead?: { at: number; matterId?: string };
}
export interface CollaborationView {
  lastSeen: number | null;
  token: string;
  changes: {
    id: string;
    title: string;
    statusLabel: string;
    kind: 'new' | 'updated';
    reasons: string[];
    scopeSummary?: string;
  }[];
  sources: CollaborationSource[];
  templates: CollaborationTemplate[];
}
export type CollaborationRequest =
  | { op: 'read'; ownerId: string }
  | { op: 'markSeen'; ownerId: string; token: string }
  | {
      op: 'create';
      ownerId: string;
      sourceTaskId: string;
      sourceRunId: string;
      sourceToken: string;
      kind: CollaborationKind;
      layout: CollaborationLayout;
      sections?: readonly string[];
      verify: boolean;
    }
  | {
      op: 'edit';
      ownerId: string;
      id: string;
      revision: number;
      layout: CollaborationLayout;
      sections?: readonly string[];
      verify: boolean;
    }
  | { op: 'forget'; ownerId: string; id: string; revision: number }
  | { op: 'setEnabled'; ownerId: string; id: string; revision: number; enabled: boolean };

export type CollaborationRecall =
  | { found: false }
  | {
      found: true;
      template: {
        kind: CollaborationKind;
        layout: CollaborationLayout;
        sections: readonly string[];
        checks: readonly string[];
        sourceMatterId: string;
        reason: string;
      };
    };
