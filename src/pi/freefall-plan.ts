import { desktopFields } from './freefall-fields';
import { arithmeticButton, desktopCalculation, type DesktopCalculation } from './freefall-arithmetic';
export { desktopCalculation, type DesktopCalculation } from './freefall-arithmetic';

/** One bounded plan derived exclusively from a consumed Personal utterance.
 * Captions and executable constraints must be derived from the same values. */
type Step = {
  kind: string;
  action: string;
  input?: string;
  key?: string;
  direction?: number;
  page?: boolean;
  count?: number;
  point?: number[];
  field?: true;
  save?: true;
};
export type DesktopPlan = {
  steps: Step[];
  launch: boolean;
  calculation?: DesktopCalculation;
  note?: NoteTarget;
};
export type ActionPreview = { action: string; input?: string };

const ambiguous = () => new Error('请明确这次要操作的应用、窗口和具体动作。没有读取窗口内容或开始操作。');
const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase();

// A save request must name an open plain-text document and quote the exact
// suffix. The host still binds the app, window and native file receipt.
export function desktopSavedAppend(input: string) {
  const request = input.replace(/^【语音转写】/u, '').trim();
  if (request.length > 8000) return;
  const target = /^(?:(?:请|帮我)\s*)?在\s*(?:文本编辑|TextEdit|com\.apple\.TextEdit)\s*的\s*([^\/\\「」“”『"\r\n]{1,100}\.(?:txt|md|csv|tsv))(?:文稿|窗口)?(?:中|里|内)\s*追加\s*(.+)$/iu.exec(request);
  if (!target) return;
  const quoted = /^(「[^」]+」|“[^”]+”|『[^』]+』|"[^"]+")[，,]\s*(?:然后|再|并)保存[。！!]?$/u.exec(target[2]);
  const spoken = /^一句(?:话)?[:：]?\s*([^，,。！？]+?)[，,]?\s*(?:然后|再|并)保存[。！!]?$/u.exec(target[2]);
  const body = quoted ?? spoken;
  if (body) return { title: target[1].trim(), text: literal(body[1]) };
}

function literal(raw: string) {
  const value = raw.trim().replace(/^(?:[:：]\s*)/u, '');
  const quoted = /^(?:「([^」]+)」|“([^”]+)”|『([^』]+)』|"([^"]+)")$/u.exec(value);
  const result = quoted ? quoted.slice(1).find(v => v !== undefined)! : value;
  if (!result.trim() || result.length > 4000 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(result) ||
      (!quoted && /[「」“”『』"]|^(?:内容|一行|文字|这里|那个|这个|一些|点东西|以下|一段文字|什么|一下|了)$/u.test(result))) throw ambiguous();
  return result;
}

function parseStep(text: string): Step {
  const type = /(?:输入|键入|写入|填入|填写|追加|\btype\s+|\bappend\s+)(?:一句(?:草稿)?(?=\s*[:：「“『"])|一行|文字[:：]|内容[:：])?\s*(.+)$/iu.exec(text);
  if (type) {
    const input = literal(type[1]);
    if (/^(?:了|过|时|法|的|是否|怎么|什么|可以|如果)/u.test(type[1]) ||
        /(?:再|然后|接着|随后)(?:点击|按|输入|保存|打开|发送|删除|键入)/u.test(input)) throw ambiguous();
    const append = /^(?:追加|append)/iu.test(type[0]);
    return { kind: append ? 'append' : 'type', action: append ? '追加原文' : '输入一行', input };
  }
  const press = /(双击|右击|右键点击|点击|点按|点一下|点(?=\s*(?:数字|[\d零〇一二两三四五六七八九]))|选择|选中|勾选|按下|double[ -]?click|right[ -]?click|click|press)\s*(.+)$/iu.exec(text);
  if (press) {
    const raw = literal(press[2].replace(/^(?:数字|按钮|按键)\s*/u, '').replace(/(?:按钮|键)$/u, ''));
    const button = /^[零〇一二两三四五六七八九０-９]$/u.test(raw) ? arithmeticButton(raw) ?? raw : raw;
    const key = new Map([['制表', 'tab'], ['退出', 'escape'], ['上箭头', 'up'], ['下箭头', 'down'],
      ['左箭头', 'left'], ['右箭头', 'right'], ['向上翻页', 'pageUp'], ['向下翻页', 'pageDown']]).get(button) ?? button;
    if (/^(?:按下|press)$/iu.test(press[1]) && /^(?:tab|escape|up|down|left|right|home|end|pageUp|pageDown|cmd\+(?:a|f|z|shift\+z))$/iu.test(key))
      return { kind: key.includes('+') ? 'shortcut' : 'key', key, action: '按键', input: button };
    if (button.length > 140 || /^(?:这里|这个|任意|某个|它|[一下])$/u.test(button)) throw ambiguous();
    if (/双击|double/iu.test(press[1])) return { kind: 'doubleClick', action: '双击', input: button };
    if (/右|right/iu.test(press[1])) return { kind: 'rightClick', action: '右击', input: button };
    return { kind: 'click', action: '点击', input: button };
  }
  const scroll = /(?:(?:向|往)(上|下)(?:滚动|翻|滑动|滚)|(?:滚动|滑动)(?:到|向)(上|下)|scroll\s+(up|down))\s*(一页|1页|一下|一点|一屏|\d{1,4}(?:像素|px)?)?$/iu.exec(text);
  if (scroll) {
    const direction = /上|up/iu.test(scroll[1] || scroll[2] || scroll[3]) ? -1 : 1;
    const page = /^(?:一页|1页|一屏)$/u.test(scroll[4] ?? '');
    const count = !page && /^\d/u.test(scroll[4] ?? '') ? parseInt(scroll[4], 10) : undefined;
    if (count !== undefined && (count <= 0 || count > 1200)) throw ambiguous();
    return { kind: 'scroll', direction, page, count, action: (direction < 0 ? '向上' : '向下') + '滚动' +
      (page ? '一页' : count !== undefined ? count + ' 像素' : '一次') };
  }
  const pointer = /(?:移动鼠标到|鼠标移到|移到|move\s+|拖动|drag\s+)\s*[(（]?(\d+)\s*[,，]\s*(\d+)[)）]?(?:\s*(?:到|to)\s*[(（]?(\d+)\s*[,，]\s*(\d+)[)）]?)?$/iu.exec(text);
  if (pointer) {
    const drag = /拖动|drag/iu.test(pointer[0]);
    if (drag !== !!pointer[3]) throw ambiguous();
    const point = pointer.slice(1).filter(Boolean).map(Number);
    return { kind: drag ? 'drag' : 'move', point, action: drag ? '拖动' : '移动鼠标', input: point.join('，') };
  }
  if (/截图|截取.{0,12}(?:图|窗口)|screenshot/iu.test(text)) return { kind: 'capture', action: '截取目标窗口' };
  if (/查看|读取|看看|检查|核对|观察|查找|屏幕|报价|看图|看一下|\b(?:inspect|read)\b/iu.test(text)) return { kind: 'read', action: '查看窗口' };
  if (/打开|启动|切换到|切到|\b(?:open|launch)\b/iu.test(text)) return { kind: 'open', action: '打开应用窗口' };
  throw ambiguous();
}

// A program name in a quoted payload, a button label or a later step is not
// a target. Use the same boundary when checking the application and its title.
// Only a fresh explicit target introducer starts a different application.
// Never split quoted content into commands.
function clauses(text: string) {
  if (/[「“『"]/u.test(text)) return [text];
  return text.split(/[，,、；;]\s*(?:然后|接着|再|随后)\s*(?=在|用|到|打开|启动|切换到|切到)/u);
}

function subject(text: string) {
  const boundary = text.search(/输入|键入|填写|填入|写入|追加|右键点击|点击|双击|右击|点按|点一下|点(?=\s*(?:数字|[\d零〇一二两三四五六七八九]))|(?:向|往)?[上下]?滚动|移动鼠标|拖动|按下|\b(?:type|append|click|press|scroll|drag)\b/iu);
  return text.slice(0, boundary < 0 ? text.length : boundary);
}

export function desktopSubject(text: string) {
  return desktopFields(text)?.app ?? clauses(text).map(subject).join('，');
}

/** Use only after the Host has bound the exact note and checked the payload
 * against the request or a verified result. A note never grants generic input. */
type NoteTarget = { action: 'append' | 'check'; bundleId: string; account?: string; folder?: string; title: string };
export function desktopNotePlan(note: NoteTarget & {text: string}): DesktopPlan {
  const { account, folder, title, text } = note;
  if (!title?.trim() || !text?.trim() || text.length > 4000 || /[\p{Cc}\p{Cf}]/u.test(text.replaceAll('\n', '')) ||
      [account, folder, title].some(item => item !== undefined && (!item.trim() || /[\p{Cc}\p{Cf}]/u.test(item)))) throw ambiguous();
  const notes = note.bundleId === 'com.apple.Notes';
  if (!note.bundleId || (!notes && (account || folder))) throw ambiguous();
  const path = notes ? [account ?? '待核对账户', folder ?? '待核对文件夹', title].join(' → ') : title;
  const lookup = notes && (!account || !folder);
  const append = !lookup && note.action === 'append';
  const action = append ? '末尾追加一次并核对' : lookup ? '仅查找笔记' : '仅核对末尾';
  const target: NoteTarget = { action: append ? 'append' : 'check', bundleId: note.bundleId, account, folder, title };
  return { launch: false, note: target, steps: [{ kind: append ? 'append' : 'read', action: action + ' · ' + path, input: text }] };
}

export function desktopPlan(text: string, app: string, title?: string, expectedDisplay?: string, diskAppend = false): DesktopPlan {
  const request = text.replace(/^【语音转写】/u, '').trim().replace(/[。！!]\s*$/u, '');
  if (!request || request.length > 8000 || /[\r\n]/u.test(request)) throw ambiguous();
  const saved = diskAppend ? desktopSavedAppend(text) : undefined;
  if (saved) {
    if (!title || normalize(title) !== normalize(saved.title)) throw ambiguous();
    return { launch: false, steps: [{ kind: 'append', action: '追加并保存', input: saved.text, save: true }] };
  }
  const form = desktopFields(request);
  if (form) {
    if (!normalize(form.app).includes(normalize(app))) throw ambiguous();
    return { launch: false, steps: form.fields.flatMap(({ label, text }) => [
      { kind: 'click', field: true, input: label, action: '聚焦字段' },
      { kind: 'type', field: true, input: text, action: '填写并核对' },
    ]) };
  }
  const targets = clauses(request);
  const applicable = targets.filter(part => normalize(subject(part)).includes(normalize(app)));
  if (targets.length > 1 && applicable.length !== 1) throw ambiguous();
  const body = targets.length === 1 ? request : applicable[0];
  const parts = body.split(/[，,、；;]\s*(?:然后|接着|再|随后)\s*/u);
  if (parts.length > 12) throw ambiguous();
  const prefix = desktopSubject(body);
  const name = normalize(app);
  const scoped = normalize(prefix);
  const at = scoped.indexOf(name);
  const qualifier = at < 0 ? undefined : scoped.slice(at + name.length)
    .match(/^\s*的\s*([^,。]{1,100}?)(?:窗口[里中内上]?|里|中|内|上)\s*,?\s*$/u)?.[1];
  const matches = (value: string) => !!title && normalize(title).split(/\s+[-–—·|]\s+/u).includes(normalize(value));
  if (qualifier && !matches(qualifier.replace(/[“”「」"《》]/gu, ''))) throw ambiguous();
  const file = prefix.match(/(?:^|[《“「"\s]|里的|的)([^《》“”「」"\s/]+\.(?:txt|md|csv|pdf|tsv|docx?|xlsx?|pptx?))(?=$|[》”」"\s中内里上，,])/iu);
  if (file && !matches(file[1])) throw ambiguous();
  const launch = /(?:打开|启动|运行|\b(?:open|launch)\b)/iu.test(prefix);
  const calculation = desktopCalculation(body);
  if (calculation && at !== -1 && parts.length === 1 && !/输入|键入|追加|写入|点击|按下|拖动|截图|滚动|按键/u.test(body)) {
    return calculationPlan(calculation, launch, expectedDisplay);
  }
  return { steps: parts.map(parseStep), launch };
}

export function calculationPlan(calculation: DesktopCalculation, launch: boolean, expectedDisplay?: string): DesktopPlan {
  const { left, operator, right, groups } = calculation;
  // For a split, continue from the exact last verified total. For a
  // correction, enter the original total again, not the previous share.
  const reuse = expectedDisplay !== undefined && Number(expectedDisplay.replaceAll(',', '')) === left;
  const sequence = (reuse ? '' : String(left)) + operator + right + '=' + (groups ? '÷' + groups + '=' : '');
  const steps = Array.from(sequence, input => ({ kind: 'click', action: '点击', input }));
  return { steps, launch, calculation };
}

export function actionPreview(plan: DesktopPlan, cursor = 0): ActionPreview {
  if (plan.calculation && !cursor) {
    const { left, operator, right, groups } = plan.calculation;
    return { action: '运算按键和读数', input: left + ' ' + operator + ' ' + right + (groups ? ' ÷ ' + groups : '') };
  }
  const items = plan.steps.slice(cursor);
  if (items.length === 1) return { action: items[0].action, input: items[0].input };
  return { action: '依次操作', input: items.map(i => [i.action, i.input].filter(Boolean).join(' ')).join('，再') };
}

export function matchesDesktopStep(plan: DesktopPlan, index: number, name: string,
                                   args: Record<string, unknown>, label?: string, height?: number, pinned = false) {
  if (plan.note) return index === 0 && name === 'mac_note' &&
    args.text === plan.steps[0].input && Object.entries(plan.note).every(([key, value]) => args[key] === value);
  if (name === 'mac_inspect') return true;
  if (name === 'mac_focus') return index === 0 && (plan.launch || pinned);
  const step = plan.steps[index];
  if (!step) return false;
  const kind = name === 'mac_press' ? 'click' : name === 'mac_insert' ? 'append' :
    name === 'mac_screenshot' ? 'capture' : args.action;
  if (kind === 'bringToFront') return step.kind !== 'read' && step.kind !== 'capture';
  if (kind !== step.kind) return false;
  if (kind === 'type' || kind === 'append')
    return args.text === step.input && (args.save === true) === (step.save === true);
  if (kind === 'scroll') {
    const delta = args.dy;
    return typeof delta === 'number' && Number.isSafeInteger(delta) && Math.sign(delta) === step.direction &&
      (step.count !== undefined ? Math.abs(delta) === step.count : Math.abs(delta) <= (step.page ? Math.ceil(height ?? 0) : 1200));
  }
  if (kind === 'key' || kind === 'shortcut') return args.key === step.key;
  if (kind === 'move' || kind === 'drag') return step.point?.every((n, i) => args[['x', 'y', 'toX', 'toY'][i]] === n);
  if (kind === 'capture') return true;
  if (!label || !step.input) return false;
  if (plan.calculation || /^\d$/u.test(step.input)) return arithmeticButton(label) === step.input;
  return normalize(label) === normalize(step.input);
}
