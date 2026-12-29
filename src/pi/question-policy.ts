import type { Pending, Settings } from './shared';

export type QuestionMode = 'ask' | 'auto';
export const defaultQuestionWaitSeconds = 10;

export function validQuestionWait(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3600;
}

export function questionMode(settings: Settings['desktop']): QuestionMode {
  return settings?.questionMode === 'auto' ? 'auto' : 'ask';
}

// A model flag is not evidence of safety. Both the complete question and
// every option must describe the same bounded presentation choice. Unknown
// wording, combined actions and opaque option labels always remain manual.
const displayChoices = [
  {
    prompt: /^(?:(?:文档|文件|输出|展示|显示|导出|交付)?格式|(?:file |document |report |output |display )?format)$/u,
    option: /^(?:pdf|docx?|word|xlsx?|excel|pptx?|csv|tsv|json|html|markdown|md|txt|纯文本|plain text|png|jpe?g|webp|列表|表格|清单|table|list)$/u,
  },
  {
    prompt: /^(?:(?:按)?(?:哪种|哪个|什么)?顺序(?:展示|显示|排|排列|排序|呈现)?|(?:展示|显示|排列|排序|分组)(?:方式|顺序)?|(?:怎么|如何)(?:排序|排列|排|分组)|(?:sort |display |grouping )?order|sorting|grouping)$/u,
    option: /^(?:按(?:时间|日期|姓名|名字|名称|标题|环节|部门|负责人|项目|类别|优先级|字母|编号)(?:排序|分组|升序|降序)?|升序|降序|时间顺序|字母顺序|(?:by )?(?:time|date|name|title|owner|priority|category|department|project)|ascending|descending|alphabetical|chronological)$/u,
  },
  {
    prompt: /^(?:排版|布局|版式|列数|对齐方式|layout|alignment|columns)$/u,
    option: /^(?:(?:单|一|双|两|二|三|[123])(?:列|栏)|横版|竖版|横向|纵向|左对齐|右对齐|居中|(?:single|one|two|three|[123])[- ]columns?|portrait|landscape|left|right|cent(?:er|re))$/u,
  },
  {
    prompt: /^(?:语气|语调|文风|tone)$/u,
    option: /^(?:正式|自然|友好|轻松|简洁|专业|中性|formal|casual|neutral|friendly|professional|concise)$/u,
  },
];

function displayPrompt(title: string) {
  // Consume only optional question framing. Never discard arbitrary prefixes,
  // suffixes, parentheticals or text following punctuation.
  const text = title.replace(/[?.。]$/u, '').trim();
  if (/[a-z]/u.test(text)) {
    return text
      .replace(/^(?:please )?(?:choose|select|which|what) (?:a |the )?/u, '')
      .replace(/ (?:do you prefer|would you prefer|should (?:i|we) use)$/u, '');
  }
  return text
    .replace(/^请/u, '')
    .replace(/^(?:选择|选|采用|使用|用)?(?:哪种|哪个|什么)?/u, '')
    .replace(/^(?:本页|这份|这张|本文)?(?:报告|报表|文档|文件|表格|列表|清单|流程表|日程表|议程|结果)?(?:的)?/u, '')
    .replace(/^(?:选择|选|采用|使用|用)?(?:哪种|哪个|什么)?/u, '')
    .replace(/(?:选择|选|采用|使用|用)(?:哪种|哪个|什么)$/u, '');
}

export function safeRecommendation(title: string, options?: string[], recommendation?: string): recommendation is string {
  if (!recommendation?.trim() || !Array.isArray(options) || options.length < 2 || options.length > 6 ||
      !options.includes(recommendation) || typeof title !== 'string' || title.length > 500 ||
      [title, ...options].some(value => typeof value !== 'string' || /[\p{C}\p{Zl}\p{Zp}]/u.test(value))) return false;
  const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();
  const question = displayPrompt(normalize(title));
  const choices = options.map(normalize);
  return new Set(choices).size === choices.length &&
    displayChoices.some(({ prompt, option }) => prompt.test(question) && choices.every(value => option.test(value)));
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
