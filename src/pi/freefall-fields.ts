import type { DesktopPlan } from './freefall-plan';

type Fields = Record<string, unknown>;
type Pair = { label: string; text: string };
export type FieldWrite = Pair & { id: string; role: string; x: number; y: number };

const changed = '目标字段、焦点或内容已变化。请核实已有内容，未核实前不要再填写。';
const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase();
export const protectedField = /密码|口令|验证码|密钥|信用卡|银行卡|支付|转账|登录|授权|提交|发送|删除|password|passcode|card number|token|send|submit/iu;

/** A bounded list of named fields. The host can resolve references to
 * verified values before this step. Never infer a field from screen text. */
export function desktopFields(raw: string) {
  if (!raw || raw.length > 8000 || /[\r\n]/u.test(raw)) return;
  const text = raw.replace(/^【语音转写】/u, '').trim().replace(/[。！!]$/u, '')
    .replace(/[,，;；]\s*(?:先|暂时)?(?:别|不|不要)提交$/u, '');
  const start = /^(?:(?:请|帮我|麻烦|你|先|只)\s*)*(?:在|用|到|打开)([^,，;；「」“”『』"]{2,80}?)(?:[里中内]\s*[,，]?\s*(?:把|将)?|\s*(?:把|将))\s*/u.exec(text);
  if (!start || /停止|别|取消|假设|请勿|如果|不必|不许|不要|引用|转述|[他她]说|点击|输入|[?？]/u.test(start[0])) return;
  const entry = /(?:再|接着|然后)?\s*(?:把|将)?([^「」“”『』",，、;；:：]{1,80}?)\s*(?:填(?:为|成|入)|填写(?:为|成)?|输入|设为)\s*[:：]?\s*(?:「([^」]+)」|“([^”]+)”|『([^』]+)』|"([^"]+)"|([^,，、;；「」“”『』"]+))\s*(?:[,，、;；]\s*(?=.)|$)/uy;
  const fields: Pair[] = [];
  let cursor = start[0].length;
  while (cursor < text.length) {
    entry.lastIndex = cursor;
    const match = entry.exec(text);
    if (!match || fields.length >= 6) return;
    const label = match[1].trim();
    const value = match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6].trim();
    if (!label || /怎么|能否|是否|不许|不必|请勿|不要|别|点击|[?？]/u.test(label) || protectedField.test(label) ||
        !value.trim() || value.length > 4000 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ||
        (match[6] && /再|然后|提交|别|[?？]/u.test(value)) ||
        fields.some(field => normalize(field.label) === normalize(label))) return;
    fields.push({ label, text: value });
    cursor = entry.lastIndex;
  }
  if (fields.length) return { app: start[1].trim(), fields };
}

function field(snapshot: Fields, label: string, focused: boolean): Omit<FieldWrite, 'text'> & { value: string; focused: boolean } {
  if (!Array.isArray(snapshot.elements)) throw Error(changed);
  const found = snapshot.elements.filter(item => item && typeof item.label === 'string' &&
    normalize(item.label) === normalize(label) && /^(?:AXTextField|AXTextArea|AXSearchField)$/u.test(item.role));
  const item = found[0];
  if (found.length !== 1 || item.editable !== true || item.canPress !== true || (focused && item.focused !== true) ||
      typeof item.value !== 'string' || typeof item.id !== 'string' || !item.id ||
      !Number.isSafeInteger(item.x) || !Number.isSafeInteger(item.y) || item.x < 0 || item.y < 0)
    throw Error(changed);
  return { label, id: item.id, role: item.role, x: item.x, y: item.y, value: item.value, focused: item.focused === true };
}

export function focusField(plan: DesktopPlan, snapshot: Fields, args: Fields) {
  if (!plan.steps.some(step => step.field) || args.action !== 'click') return;
  const hits = plan.steps.filter(step => step.field && step.kind === 'click').map(step => field(snapshot, step.input!, false))
    .filter(item => item.x === args.x && item.y === args.y);
  if (hits.length !== 1 || hits[0].value !== '') throw Error(changed);
}

export function typedField(plan: DesktopPlan, snapshot: Fields, args: Fields): FieldWrite | undefined {
  if (!plan.steps.some(step => step.field) || args.action !== 'type') return;
  const writes = plan.steps.flatMap((step, index) => {
    if (!step.field || step.kind !== 'type' || !step.input || step.input !== args.text) return [];
    const label = plan.steps[index - 1]?.input;
    if (!label) throw Error(changed);
    const item = field(snapshot, label, false);
    if (!item.focused) return [];
    if (item.value !== '') throw Error(changed);
    return [{ id: item.id, label, text: step.input, role: item.role, x: item.x, y: item.y }];
  });
  if (writes.length !== 1) throw Error(changed);
  return writes[0];
}

export function verifiedField(write: FieldWrite, snapshot: Fields) {
  // AX element IDs include the value and therefore change as text is entered.
  const after = field(snapshot, write.label, true);
  if (after.role !== write.role || after.x !== write.x || after.y !== write.y || after.value !== write.text)
    throw Error('未能核实原字段的写入结果。请本人核对，不要重复填写。');
}
