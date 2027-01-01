import { isAnswerVisualSurface, type AnswerVisualSurface } from './answer-visual-contract';

export interface AnswerVisualPolicy {
  diagram: boolean;
  video: boolean;
  manual: boolean;
}

const structure = /架构|拓扑|模块|组件|层级|分层|关系|依赖|链路|分支|映射|矩阵|维度|分类|分布|\b(?:architecture|topology|components?|layers?|relationship|dependenc\w*|hierarchy|branches|mapping|matrix|dimensions?)\b/i;
const comparison = /对比|比较|差异|权衡|优缺点|方案.{0,8}选择|\b(?:compar\w+|versus|trade[ -]?offs?|alternatives|pros and cons)\b/i;
const data = /\d+(?:\.\d+)?\s*(?:[%％]|毫秒|分钟|万元|万次|亿元|万份|倍|个请求|\b(?:ms|seconds?|minutes?|requests?|users?|GB|MB|TB)\b)/i;
const timeMarker = /(?:第\s*[0-9一二三四五六七八九十]+\s*(?:天|步|阶段|轮|周)|[dD]\s*[1-9]\d*\b|\b(?:day|week|step|stage|phase)\s*[1-9]\d*\b)/gi;
const transition = /首先|然后|接着|随后|最后|起初|继而|下一步|切换|演变|变化|回退|回滚|恢复|逐步|生效|流程|时序|\b(?:first|then|next|finally|transition\w*|rollback|roll back|workflow|sequence|switches|recovers)\b/i;
const action = /点击|选择|输入|打开|关闭|执行|启动|发布|部署|验证|复核|观察|等待|标记|启用|停用|切换|运行|保存|\b(?:click|select|enter|open|close|execute|run|start|publish|deploy|verify|review|wait|enable|disable|save|switch)\b/i;
const causality = /因此|所以|由于|导致|触发|一旦|只要|就会|从而|因果|\b(?:because|therefore|triggers?|causes?|results? in|leads? to|consequently)\b/i;
const outcome = /方案|决策|结论|定稿|评审|交付|验收|里程碑|发布计划|实施计划|结果|\b(?:plan|proposal|decision|outcome|deliverabl\w*|milestone|recommendation|findings)\b/i;
const statusOnly = /^(?:收到|已收到|好的|好嘞|明白|了解|可以|没问题|谢谢|已完成|已送达|已提交|同意|在看|正在处理|处理中|稍后回复|我来看看|我来处理|我会跟进|ok(?:ay)?|sure|thanks|thank you|got it|understood|done|working on it|acknowledged)[\s。！!，,、；;？?~～.]*$/i;
const languageEdit = /^(?:以下(?:是|为)?\s*)?(?:译文|翻译(?:结果|如下|版本)|润色(?:后|结果|版本|如下)|改写(?:后|版本|如下)|translation(?:\s+into\s+[^:：]+)?|translated text|polished version|rewritten version)\s*(?:[：:]|$)/i;
const citationHeading = /^(?:来源|参考资料|参考文献|引用来源|sources?|references?|citations?)\s*[:：]?$/i;
const separator = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/;
const listMarker = /^(?:[-*+]|\d+[.)、．]|[一二三四五六七八九十]+[、．])\s*/;
const orderedMarker = /^(?:\d+[.)、．]\s*|[一二三四五六七八九十]+[、．])/;

function plainLine(line: string): string {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)|\[\^[^\]]+\]/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<?https?:\/\/[^\s>]+>?/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/[*_`]/g, '')
    .trim();
}

function substantial(line: string): boolean {
  const han = line.match(/\p{Script=Han}/gu)?.length ?? 0;
  const words = line.match(/[\p{Alphabetic}\p{Number}]+/gu)?.length ?? 0;
  return han >= 7 || words >= 5;
}

// Only existing message text enters this policy. Callers decide when a reply is complete.
export function chooseAnswerVisuals(text: string, surface: AnswerVisualSurface): AnswerVisualPolicy {
  if (!isAnswerVisualSurface(surface)) return { diagram: false, video: false, manual: false };
  const source = text.normalize('NFKC').replace(/<!--[^]*?(?:-->|$)/g, '');
  const lines = source.split(/\r?\n/);
  let fence: string | undefined;
  const content: string[] = [];
  let orderedActions = 0;
  let tableRows = 0;
  const stages = new Set<string>();
  let headings = 0;

  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (/^\s*>|^\s*\[[^\]]+\]:\s*\S/.test(line)) continue;
    const raw = line.trim();
    const plain = plainLine(raw).replace(listMarker, '');
    if (citationHeading.test(plain)) break;
    if (!plain || separator.test(plain) || plain.split(/[，,。.!！；;]+/).every(clause => !clause.trim() || statusOnly.test(clause.trim()))) continue;
    if (/^#{1,6}\s/.test(raw) && !/^#{1,6}\s*$/.test(raw)) headings += 1;
    if (plain.split('|').filter(cell => /[\p{L}\p{N}]/u.test(cell)).length >= 2) tableRows += 1;
    for (const marker of plain.match(timeMarker) ?? []) stages.add(marker.toLowerCase().replace(/\s/g, ''));
    if (orderedMarker.test(raw) && action.test(plain) && substantial(plain)) orderedActions += 1;
    content.push(plain);
  }

  const body = content.join('\n');
  const units = content.flatMap(line => line.split(/[。！？!?；;]+|\.\s+(?=[A-Z])/)).filter(substantial);
  const manual = substantial(body) || tableRows >= 2;
  if (!manual || languageEdit.test(content[0] ?? '')) return { diagram: false, video: false, manual };

  const structureRows = units.filter(unit => structure.test(unit)).length;
  const comparisonRows = units.filter(unit => comparison.test(unit)).length;
  const dataRows = content.filter(line => data.test(line)).length;
  const actionRows = units.filter(unit => action.test(unit)).length;
  const transitionRows = units.filter(unit => transition.test(unit)).length;
  const causalRows = units.filter(unit => causality.test(unit)).length;

  const diagramEvidence = [
    tableRows >= 4 ? 4 : tableRows === 3 ? 3 : 0,
    structureRows >= 2 ? 3 : structure.test(body) ? 1 : 0,
    comparisonRows >= 2 ? 3 : comparison.test(body) ? 1 : 0,
    dataRows >= 2 ? 3 : dataRows === 1 ? 1 : 0,
    headings >= 3 ? 1 : 0,
    stages.size >= 3 && (headings >= 2 || outcome.test(body)) ? 1 : 0,
  ];
  const videoEvidence = [
    stages.size >= 3 ? 4 : stages.size === 2 ? 2 : 0,
    orderedActions >= 3 ? 4 : orderedActions === 2 ? 2 : 0,
    transitionRows >= 3 ? 2 : transitionRows === 2 ? 1 : 0,
    actionRows >= 3 ? 1 : 0,
    causalRows >= 2 ? 3 : 0,
  ];

  const minEvidence = surface === 'personal' ? 4 : 3;
  return {
    diagram: diagramEvidence.reduce((sum, item) => sum + item, 0) >= minEvidence,
    video: videoEvidence.reduce((sum, item) => sum + item, 0) >= minEvidence,
    manual,
  };
}
