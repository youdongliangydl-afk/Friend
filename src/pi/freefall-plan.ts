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
};
export type DesktopPlan = { steps: Step[]; launch: boolean };
export type ActionPreview = { action: string; input?: string };

const ambiguous = () => new Error('请明确这次要操作的应用、窗口和具体动作。没有读取窗口内容或开始操作。');
const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase();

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
  const press = /(双击|右击|右键点击|点击|点按|点一下|点(?=\d)|选择|选中|勾选|按下|double[ -]?click|right[ -]?click|click|press)\s*(.+)$/iu.exec(text);
  if (press) {
    const button = literal(press[2].replace(/^(?:数字|按钮|按键)(?=\S)/u, '').replace(/(?:按钮|键)$/u, ''));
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
  if (/查看|读取|看看|检查|核对|观察|查找|\b(?:inspect|read)\b/iu.test(text)) return { kind: 'read', action: '查看窗口' };
  if (/打开|启动|切换到|切到|\b(?:open|launch)\b/iu.test(text)) return { kind: 'open', action: '打开应用窗口' };
  throw ambiguous();
}

// A program name in a quoted payload, a button label or a later step is not
// a target. Use the same boundary when checking the application and its title.
export function desktopSubject(text: string) {
  const boundary = text.search(/输入|键入|填写|填入|写入|追加|右键点击|点击|双击|右击|点按|点一下|点(?=\d)|(?:向|往)?[上下]?滚动|移动鼠标|拖动|按下|\b(?:type|append|click|press|scroll|drag)\b/iu);
  return text.slice(0, boundary < 0 ? text.length : boundary);
}

export function desktopPlan(text: string, app: string, title?: string): DesktopPlan {
  const body = text.replace(/^【语音转写】/u, '').trim().replace(/[。！!]\s*$/u, '');
  if (!body || body.length > 8000 || /[\r\n]/u.test(body)) throw ambiguous();
  const parts = body.split(/[，,、；;]\s*(?:然后|接着|再|随后)\s*/u);
  if (parts.length > 12) throw ambiguous();
  const steps = parts.map(parseStep);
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
  return { steps, launch };
}

export function actionPreview(plan: DesktopPlan, cursor = 0): ActionPreview {
  const items = plan.steps.slice(cursor);
  if (items.length === 1) return { action: items[0].action, input: items[0].input };
  return { action: '依次操作', input: items.map(i => [i.action, i.input].filter(Boolean).join(' ')).join('，再') };
}

export function matchesDesktopStep(plan: DesktopPlan, index: number, name: string,
                                   args: Record<string, unknown>, label?: string, height?: number, pinned = false) {
  if (name === 'mac_inspect') return true;
  if (name === 'mac_focus') return index === 0 && (plan.launch || pinned);
  const step = plan.steps[index];
  if (!step) return false;
  const kind = name === 'mac_press' ? 'click' : name === 'mac_insert' ? 'append' :
    name === 'mac_screenshot' ? 'capture' : args.action;
  if (kind === 'bringToFront') return step.kind !== 'read' && step.kind !== 'capture';
  if (kind !== step.kind) return false;
  if (kind === 'type' || kind === 'append') return args.text === step.input && !args.save;
  if (kind === 'scroll') {
    const delta = args.dy;
    return typeof delta === 'number' && Number.isSafeInteger(delta) && Math.sign(delta) === step.direction &&
      (step.count !== undefined ? Math.abs(delta) === step.count : Math.abs(delta) <= (step.page ? Math.ceil(height ?? 0) : 1200));
  }
  if (kind === 'key' || kind === 'shortcut') return args.key === step.key;
  if (kind === 'move' || kind === 'drag') return step.point?.every((n, i) => args[['x', 'y', 'toX', 'toY'][i]] === n);
  if (kind === 'capture') return true;
  return !!label && !!step.input && normalize(label) === normalize(step.input);
}
