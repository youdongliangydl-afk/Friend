import { createHash } from 'node:crypto';
import type { WebContents } from 'electron';

const MAX_FIELDS = 50;
const MAX_OPTIONS = 100;
const MAX_VALUE_LENGTH = 200;
const MAX_LABEL_LENGTH = 80;
const MAX_LABEL_SOURCE_LENGTH = 300;
const MAX_ATTR_LENGTH = 120;
const FALLBACK_VIEWPORT = { width: 1280, height: 800 };
const FIELD_ID_PATTERN = /^form_[0-9a-f]{24}$/;

interface SnapshotResponse {
  strings?: string[];
  documents?: {
    documentURL?: number;
    nodes?: {
      nodeName?: number[];
      nodeValue?: number[];
      nodeType?: number[];
      parentIndex?: number[];
      backendNodeId?: number[];
      attributes?: number[][];
    };
    layout?: {
      nodeIndex?: number[];
      text?: number[];
      styles?: number[][];
      bounds?: number[][];
    };
  }[];
}

interface ExtractedOption {
  value: string;
  label: string;
}

interface ExtractedField {
  id: string;
  label: string;
  kind: 'text' | 'search' | 'select';
  backendNodeId: number;
  name: string;
  idAttr: string;
  options?: ExtractedOption[];
  bounds?: [number, number, number, number];
}

export interface FormFieldOptions {
  /** Read-only inspection/locate mode also accepts same-origin script pages. */
  dynamic?: boolean;
}

export interface FormFieldSummary {
  id: string;
  label: string;
  kind: 'text' | 'search' | 'select';
  options?: string[];
}

export interface FormFillOptions {
  forceScroll?: boolean;
}

const SENSITIVE_TOKENS = new Set([
  'password',
  'passwd',
  'pwd',
  'passcode',
  'passphrase',
  'pass',
  'secret',
  'token',
  'apikey',
  'otp',
  'mfa',
  '2fa',
  'twofactor',
  'twofa',
  'verification',
  'verify',
  'auth',
  'oauth',
  'credential',
  'credentials',
  'login',
  'signin',
  'signup',
  'register',
  'email',
  'emails',
  'mail',
  'phone',
  'phones',
  'mobile',
  'tel',
  'telephone',
  'cell',
  'fax',
  'contact',
  'contacts',
  'name',
  'names',
  'firstname',
  'lastname',
  'fullname',
  'realname',
  'username',
  'nickname',
  'surname',
  'givenname',
  'familyname',
  'displayname',
  'legalname',
  'user',
  'users',
  'userid',
  'account',
  'accounts',
  'member',
  'customer',
  'profile',
  'identity',
  'id',
  'uid',
  'pid',
  'passport',
  'ssn',
  'socialsecurity',
  'nationalid',
  'idcard',
  'idnumber',
  'license',
  'driverlicense',
  'birth',
  'birthday',
  'birthdate',
  'dob',
  'age',
  'gender',
  'sex',
  'ethnicity',
  'race',
  'religion',
  'address',
  'addr',
  'street',
  'city',
  'town',
  'state',
  'province',
  'region',
  'country',
  'zip',
  'zipcode',
  'postal',
  'postcode',
  'location',
  'gps',
  'latitude',
  'longitude',
  'card',
  'cardnumber',
  'creditcard',
  'debitcard',
  'credit',
  'debit',
  'cvv',
  'cvc',
  'csc',
  'expiry',
  'expiration',
  'exp',
  'bank',
  'iban',
  'swift',
  'billing',
  'payment',
  'pay',
  'purchase',
  'order',
  'wallet',
  'cardholder',
  'salary',
  'income',
  'tax',
  'insurance',
  'medical',
  'health',
  'diagnosis',
  'prescription',
  'disability',
  'pin',
  'imei',
  'serial',
  'deviceid',
  'private',
  'privacy',
  'personal',
]);

const SENSITIVE_AFFIXES = [
  'password',
  'passwd',
  'passcode',
  'passphrase',
  'secret',
  'token',
  'email',
  'mail',
  'phone',
  'mobile',
  'telephone',
  'address',
  'postal',
  'zipcode',
  'creditcard',
  'cardnumber',
  'iban',
  'passport',
  'username',
  'userid',
  'account',
  'login',
  'signin',
  'contact',
  'fullname',
  'firstname',
  'lastname',
  'birthday',
  'idcard',
  'nationalid',
  'payment',
  'billing',
  'verification',
  'securitycode',
  'expiry',
  'cardholder',
  'socialsecurity',
  'taxid',
  'medical',
  'insurance',
  'identity',
  'gender',
  'nickname',
  'surname',
  'givenname',
  'familyname',
  'salary',
  'income',
  'credential',
  'user',
  'name',
];

const SENSITIVE_COMPACT = [
  'password',
  'passwd',
  'passcode',
  'passphrase',
  'secret',
  'token',
  'apikey',
  'email',
  'mail',
  'phone',
  'mobile',
  'telephone',
  'address',
  'postal',
  'zipcode',
  'creditcard',
  'cardnumber',
  'bankaccount',
  'iban',
  'passport',
  'username',
  'userid',
  'accountnumber',
  'login',
  'signin',
  'fullname',
  'firstname',
  'lastname',
  'givenname',
  'familyname',
  'birthday',
  'dateofbirth',
  'idcard',
  'idnumber',
  'nationalid',
  'payment',
  'billing',
  'socialsecurity',
  'taxid',
  'verification',
  'securitycode',
  'cardholder',
  'medical',
  'insurance',
  'identity',
  'nickname',
  'surname',
  'salary',
  'income',
  'driverlicense',
  'birthdate',
  'contact',
  'user',
  'personal',
  'private',
  'privacy',
  'credentials',
];

const SENSITIVE_ZH = [
  '密码',
  '口令',
  '验证码',
  '校验码',
  '动态码',
  '短信',
  '手机',
  '电话',
  '联系方式',
  '邮箱',
  '邮件',
  '姓名',
  '名字',
  '真实姓名',
  '用户名',
  '昵称',
  '账号',
  '帐号',
  '账户',
  '登录',
  '注册',
  '身份证',
  '证件',
  '护照',
  '生日',
  '出生日期',
  '年龄',
  '性别',
  '地址',
  '住址',
  '街道',
  '城市',
  '省份',
  '国家',
  '邮编',
  '邮政编码',
  '支付',
  '付款',
  '银行',
  '卡号',
  '信用卡',
  '借记卡',
  '安全码',
  '有效期',
  '账单',
  '订单',
  '保险',
  '医疗',
  '健康',
  '定位',
  '位置',
  '个人信息',
  '隐私',
  '收入',
  '身份证号',
  '护照号',
  '税号',
];

const POSITIVE_EXACT = new Set([
  'q',
  's',
  'kw',
  'query',
  'queries',
  'search',
  'keyword',
  'keywords',
  'term',
  'terms',
  'find',
  'filter',
  'topic',
  'subject',
  'title',
  'headline',
  'question',
  'message',
  'comment',
  'comments',
  'feedback',
  'note',
  'notes',
  'text',
  'content',
  'body',
  'description',
  'summary',
  'caption',
]);

const POSITIVE_PREFIXES = ['search', 'query', 'keyword', 'filter', 'find'];

const POSITIVE_ZH = [
  '搜索',
  '检索',
  '查询',
  '查找',
  '关键词',
  '关键字',
  '主题',
  '标题',
  '问题',
  '反馈',
  '意见',
  '评论',
  '留言',
  '内容',
  '正文',
  '描述',
  '摘要',
  '筛选',
];

const UNSAFE_TEXT =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;

function tokenize(raw: string): string[] {
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
  return spaced.split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean);
}

function containsSensitive(raw: string): boolean {
  const lower = raw.toLowerCase();
  const tokens = tokenize(raw);
  for (const token of tokens) {
    if (SENSITIVE_TOKENS.has(token)) return true;
    if (
      token.length >= 4 &&
      SENSITIVE_AFFIXES.some((term) => term.length >= 4 && (token.startsWith(term) || token.endsWith(term)))
    )
      return true;
  }
  const compact = lower.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
  if (SENSITIVE_COMPACT.some((term) => compact.includes(term))) return true;
  return SENSITIVE_ZH.some((term) => lower.includes(term));
}

function hasPositiveTerm(raw: string): boolean {
  const lower = raw.toLowerCase();
  for (const token of tokenize(raw)) {
    if (POSITIVE_EXACT.has(token)) return true;
    if (token.length >= 5 && POSITIVE_PREFIXES.some((prefix) => token.startsWith(prefix))) return true;
  }
  return POSITIVE_ZH.some((term) => lower.includes(term));
}

function cleanLabel(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLabel(raw: string): string {
  if (!raw || raw.length > MAX_LABEL_SOURCE_LENGTH || UNSAFE_TEXT.test(raw)) return '';
  const cleaned = cleanLabel(raw);
  if (!cleaned || containsSensitive(cleaned)) return '';
  return cleaned.slice(0, MAX_LABEL_LENGTH);
}

function isSafeAttrText(raw: string): boolean {
  if (!raw || raw.length > MAX_ATTR_LENGTH) return false;
  if (UNSAFE_TEXT.test(raw)) return false;
  return !/[\u0000-\u001F\u2028\u2029]/.test(raw);
}

function isPublicHttpsUrl(raw: string): boolean {
  if (!raw || /[\s\0]/.test(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host.startsWith('[') || host.includes(':')) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  )
    return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const parts = host.split('.').map(Number);
    if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (/^[\d.]+$/.test(host)) return false;
  if (!host.includes('.') || host.includes('..')) return false;
  if (!/^[a-z0-9.-]+$/.test(host)) return false;
  const labels = host.split('.');
  if (labels.some((label) => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-')))
    return false;
  return !/^\d+$/.test(labels[labels.length - 1]);
}

function samePageUrl(left: string, right: string): boolean {
  if (left === right) return true;
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return false;
  }
}

function isSameHttpsOrigin(left: string, right: string): boolean {
  if (!isPublicHttpsUrl(left) || !isPublicHttpsUrl(right)) return false;
  try {
    const a = new URL(left);
    const b = new URL(right);
    return a.origin !== 'null' && a.origin === b.origin;
  } catch {
    return false;
  }
}

function isFocused(contents: WebContents): boolean {
  return typeof contents.isFocused === 'function' && contents.isFocused();
}

interface PageCheckOptions {
  allowDynamic?: boolean;
}

function checkPage(
  contents: WebContents,
  url: string,
  guard?: () => void,
  options: PageCheckOptions = {},
): void {
  guard?.();
  if (!isPublicHttpsUrl(url)) throw new Error('只支持公开 HTTPS 网页');
  if (typeof contents.isDestroyed === 'function' && contents.isDestroyed()) throw new Error('页面已关闭');
  const prefs = (
    contents as WebContents & { getLastWebPreferences?: () => { javascript?: boolean } | null }
  ).getLastWebPreferences?.();
  const dynamic = options.allowDynamic === true && prefs?.javascript === true;
  if (!prefs) throw new Error('只支持无脚本的静态网页');
  if (!dynamic && prefs.javascript !== false) {
    throw new Error(
      '动态页面包含脚本，只支持无脚本的静态网页；请手动接管并在浏览器中填写、提交，不会自动写入、点击或上传',
    );
  }
  if (options.allowDynamic === true && typeof prefs.javascript !== 'boolean')
    throw new Error('只支持无脚本的静态网页');
  if (typeof contents.isLoading === 'function' && contents.isLoading())
    throw new Error('页面正在加载，请稍后重试');
  const current = contents.getURL();
  const frameUrl = contents.mainFrame?.url;
  if (dynamic) {
    if (!isSameHttpsOrigin(current, url)) throw new Error('页面已变化，请重新读取');
    if (typeof frameUrl === 'string' && !isSameHttpsOrigin(frameUrl, url))
      throw new Error('页面已变化，请重新读取');
  } else {
    if (current !== url) throw new Error('页面已变化，请重新读取');
    if (typeof frameUrl === 'string' && frameUrl !== url) throw new Error('页面已变化，请重新读取');
  }
  guard?.();
}

type DebuggerApi = WebContents['debugger'];

const issuedFields = new WeakMap<WebContents, { url: string; documentToken: number; ids: Set<string> }>();
const trackedContents = new WeakSet<WebContents>();

function rememberIssued(
  contents: WebContents,
  url: string,
  documentToken: number,
  fields: ExtractedField[],
): void {
  issuedFields.set(contents, {
    url,
    documentToken,
    ids: new Set(fields.map((field) => field.id)),
  });
  if (!trackedContents.has(contents) && typeof contents.on === 'function') {
    trackedContents.add(contents);
    const clear = () => {
      issuedFields.delete(contents);
    };
    contents.on('did-start-navigation', clear);
    contents.on('did-navigate', clear);
    contents.on('did-navigate-in-page', clear);
    contents.on('destroyed', clear);
  }
}

async function withDebugger<T>(
  contents: WebContents,
  url: string,
  guard: (() => void) | undefined,
  run: (dbg: DebuggerApi) => Promise<T>,
  options: PageCheckOptions = {},
): Promise<T> {
  checkPage(contents, url, guard, options);
  const dbg = contents.debugger;
  if (dbg.isAttached()) throw new Error('页面正在被其他调试会话使用');
  let owned = false;
  try {
    dbg.attach('1.3');
    owned = true;
    checkPage(contents, url, guard, options);
    return await run(dbg);
  } finally {
    if (owned) {
      try {
        if (dbg.isAttached()) dbg.detach();
      } catch {
        /* Debugger cleanup must not hide the result. */
      }
    }
  }
}

function send<T>(dbg: DebuggerApi, method: string, params?: Record<string, unknown>): Promise<T> {
  return dbg.sendCommand(method, params) as Promise<T>;
}

function captureSnapshot(dbg: DebuggerApi): Promise<SnapshotResponse> {
  return send<SnapshotResponse>(dbg, 'DOMSnapshot.captureSnapshot', {
    computedStyles: ['visibility', 'display', 'opacity'],
    includeDOMRects: true,
  });
}

function fieldId(
  url: string,
  documentToken: number,
  backendNodeId: number,
  kind: string,
  name: string,
  idAttr: string,
  label: string,
  optionsKey?: string,
): string {
  const parts = [url, documentToken, backendNodeId, kind, name, idAttr, label];
  if (optionsKey !== undefined) parts.push(optionsKey);
  const digest = createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 24);
  return `form_${digest}`;
}

function readFields(
  data: SnapshotResponse,
  url: string,
  options: { sameOrigin?: boolean } = {},
): { fields: ExtractedField[]; documentToken: number } {
  const strings = Array.isArray(data?.strings) ? data.strings : [];
  const str = (index: number | undefined): string =>
    index === undefined || index < 0 ? '' : (strings[index] ?? '');
  const doc = data?.documents?.[0];
  if (!doc) throw new Error('无法读取页面');
  const documentUrl = str(doc.documentURL);
  const urlMatches = options.sameOrigin
    ? documentUrl === '' || isSameHttpsOrigin(documentUrl, url)
    : documentUrl === '' || samePageUrl(documentUrl, url);
  if (!urlMatches) throw new Error('页面已变化，请重新读取');

  const nodes = doc.nodes ?? {};
  const nodeName = nodes.nodeName ?? [];
  const parentIndex = nodes.parentIndex ?? [];
  const nodeType = nodes.nodeType ?? [];
  const backendIds = nodes.backendNodeId ?? [];
  const rawAttributes = nodes.attributes ?? [];
  const layout = doc.layout ?? {};
  const layoutNodeIndex = layout.nodeIndex ?? [];
  const layoutText = layout.text ?? [];
  const layoutStyles = layout.styles ?? [];
  const layoutBounds = layout.bounds;
  const hasBounds = Array.isArray(layoutBounds);

  const attrCache = new Map<number, Map<string, string>>();
  const attrsOf = (node: number): Map<string, string> => {
    const cached = attrCache.get(node);
    if (cached) return cached;
    const map = new Map<string, string>();
    const pairs = rawAttributes[node] ?? [];
    for (let i = 0; i + 1 < pairs.length; i += 2) {
      const key = str(pairs[i]).toLowerCase();
      if (!key || key === 'value') continue;
      map.set(key, str(pairs[i + 1]));
    }
    attrCache.set(node, map);
    return map;
  };

  const layoutIndexByNode = new Map<number, number>();
  layoutNodeIndex.forEach((node, index) => {
    if (node >= 0 && !layoutIndexByNode.has(node)) layoutIndexByNode.set(node, index);
  });

  const layoutVisible = (layoutIndex: number): boolean => {
    const styles = layoutStyles[layoutIndex] ?? [];
    const visibility = str(styles[0]).toLowerCase();
    const display = str(styles[1]).toLowerCase();
    const opacityText = str(styles[2]);
    const opacity = opacityText === '' ? 1 : Number.parseFloat(opacityText);
    if (visibility === 'hidden' || visibility === 'collapse' || display === 'none') return false;
    if (!Number.isNaN(opacity) && opacity <= 0) return false;
    if (hasBounds) {
      const rect = layoutBounds![layoutIndex];
      if (!Array.isArray(rect) || rect.length < 4) return false;
      if (!(Number(rect[2]) > 0 && Number(rect[3]) > 0)) return false;
    }
    return true;
  };

  const isVisibleNode = (node: number): boolean => {
    if (node < 0 || node >= nodeName.length) return false;
    for (let cur = node, depth = 0; cur >= 0 && depth < 256; depth++, cur = parentIndex[cur] ?? -1) {
      const layoutIndex = layoutIndexByNode.get(cur);
      if (cur === node) {
        if (layoutIndex === undefined || !layoutVisible(layoutIndex)) return false;
        continue;
      }
      const attrs = attrsOf(cur);
      if (
        attrs.has('hidden') ||
        attrs.has('inert') ||
        attrs.get('aria-hidden')?.toLowerCase() === 'true' ||
        attrs.get('aria-disabled')?.toLowerCase() === 'true'
      )
        return false;
      if (str(nodeName[cur]).toLowerCase() === 'fieldset' && attrs.has('disabled')) return false;
      if (layoutIndex !== undefined && !layoutVisible(layoutIndex)) return false;
    }
    return true;
  };

  const labelTexts = new Map<number, string[]>();
  const layoutTextsByNode = new Map<number, string[]>();
  const children: number[][] = Array.from({ length: nodeName.length }, () => []);
  for (let node = 0; node < nodeName.length; node++) {
    const parent = parentIndex[node];
    if (typeof parent === 'number' && parent >= 0 && parent < nodeName.length) children[parent].push(node);
  }
  for (let i = 0; i < layoutNodeIndex.length; i++) {
    const node = layoutNodeIndex[i] ?? -1;
    const text = cleanLabel(str(layoutText[i]));
    if (!text || !layoutVisible(i) || !isVisibleNode(node)) continue;
    const nodeTexts = layoutTextsByNode.get(node) ?? [];
    nodeTexts.push(text);
    layoutTextsByNode.set(node, nodeTexts);
    for (let cur = node, depth = 0; cur >= 0 && depth < 256; depth++, cur = parentIndex[cur] ?? -1) {
      if (str(nodeName[cur]).toLowerCase() === 'label') {
        const parts = labelTexts.get(cur) ?? [];
        parts.push(text);
        labelTexts.set(cur, parts);
        break;
      }
    }
  }

  const rawValueOf = (node: number): string => {
    const pairs = rawAttributes[node] ?? [];
    for (let i = 0; i + 1 < pairs.length; i += 2) {
      if (str(pairs[i]).toLowerCase() === 'value') return str(pairs[i + 1]);
    }
    return '';
  };

  const subtreeText = (root: number): string => {
    const parts: string[] = [];
    const stack = [root];
    for (let visited = 0; stack.length && visited < 2000; visited++) {
      const node = stack.pop()!;
      const visible = layoutTextsByNode.get(node);
      if (visible?.length) parts.push(...visible);
      else if (nodeName[node] !== undefined && str(nodeName[node]) === '#text') {
        // Closed native option labels have no layout box in Chromium.
        const value = doc.nodes?.nodeValue?.[node];
        if (value !== undefined && value >= 0) parts.push(str(value));
      }
      const kids = children[node];
      if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
    }
    return cleanLabel(parts.join(' '));
  };

  const readOptions = (selectNode: number): ExtractedOption[] | null => {
    const found: ExtractedOption[] = [];
    const stack = [...(children[selectNode] ?? [])].reverse();
    for (let visited = 0; stack.length; ) {
      if (++visited > 2000) return null;
      const node = stack.pop()!;
      const tag = str(nodeName[node]).toLowerCase();
      if (tag === 'option') {
        const attrs = attrsOf(node);
        if (
          attrs.has('disabled') ||
          attrs.has('hidden') ||
          attrs.has('inert') ||
          attrs.get('aria-disabled')?.toLowerCase() === 'true'
        )
          continue;
        let blocked = false;
        for (
          let cur = parentIndex[node] ?? -1, depth = 0;
          cur >= 0 && cur !== selectNode && depth < 256;
          depth++, cur = parentIndex[cur] ?? -1
        ) {
          if (str(nodeName[cur]).toLowerCase() === 'optgroup' && attrsOf(cur).has('disabled')) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;
        const optionLayout = layoutIndexByNode.get(node);
        if (optionLayout !== undefined && !layoutVisible(optionLayout)) continue;
        const rawLabel = cleanLabel(attrs.get('label') || subtreeText(node) || rawValueOf(node) || '');
        const rawValue = rawValueOf(node) || rawLabel;
        if (!rawLabel || !rawValue) continue;
        if (!isSafeAttrText(rawValue)) continue;
        if (containsSensitive(rawLabel) || containsSensitive(rawValue)) continue;
        const label = normalizeLabel(rawLabel) || normalizeLabel(rawValue);
        if (!label) continue;
        found.push({ value: rawValue, label });
        if (found.length > MAX_OPTIONS) return null;
        continue;
      }
      if (tag === 'select') continue;
      const kids = children[node];
      if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
    }
    return found.length ? found : null;
  };

  const labelFor = new Map<string, string[]>();
  for (let node = 0; node < nodeName.length; node++) {
    if (str(nodeName[node]).toLowerCase() !== 'label') continue;
    const forId = attrsOf(node).get('for');
    if (!forId) continue;
    const text = cleanLabel((labelTexts.get(node) ?? []).join(' '));
    if (!text) continue;
    const parts = labelFor.get(forId) ?? [];
    parts.push(text);
    labelFor.set(forId, parts);
  }

  let documentToken = 0;
  for (let i = 0; i < backendIds.length; i++) {
    const backend = backendIds[i];
    if (nodeType[i] === 9 && typeof backend === 'number' && backend > 0) {
      documentToken = backend;
      break;
    }
  }
  if (!documentToken) {
    documentToken = backendIds.find((id) => id > 0) ?? 0;
  }

  const fields: ExtractedField[] = [];
  for (let node = 0; node < nodeName.length && fields.length < MAX_FIELDS; node++) {
    const tag = str(nodeName[node]).toLowerCase();
    if (tag !== 'input' && tag !== 'select') continue;
    const attrs = attrsOf(node);
    let kind: ExtractedField['kind'];
    let options: ExtractedOption[] | undefined;
    if (tag === 'select') {
      if (attrs.has('multiple')) continue;
      if (attrs.has('hidden') || attrs.has('disabled') || attrs.has('readonly') || attrs.has('inert'))
        continue;
      if (
        attrs.get('aria-hidden')?.toLowerCase() === 'true' ||
        attrs.get('aria-readonly')?.toLowerCase() === 'true' ||
        attrs.get('aria-disabled')?.toLowerCase() === 'true'
      )
        continue;
      const autocomplete = (attrs.get('autocomplete') || '').trim().toLowerCase();
      if (autocomplete && autocomplete !== 'off') continue;
      if (!isVisibleNode(node)) continue;
      const extracted = readOptions(node);
      if (!extracted) continue;
      kind = 'select';
      options = extracted;
    } else {
      const inputKind = (attrs.get('type') || 'text').trim().toLowerCase();
      if (inputKind !== 'text' && inputKind !== 'search') continue;
      if (attrs.has('hidden') || attrs.has('disabled') || attrs.has('readonly') || attrs.has('inert'))
        continue;
      if (
        attrs.get('aria-hidden')?.toLowerCase() === 'true' ||
        attrs.get('aria-readonly')?.toLowerCase() === 'true' ||
        attrs.get('aria-disabled')?.toLowerCase() === 'true'
      )
        continue;
      const inputMode = (attrs.get('inputmode') || '').trim().toLowerCase();
      if (inputMode && inputMode !== 'text' && inputMode !== 'search') continue;
      const autocomplete = (attrs.get('autocomplete') || '').trim().toLowerCase();
      if (autocomplete && autocomplete !== 'off') continue;
      if (!isVisibleNode(node)) continue;
      kind = inputKind;
    }

    const backendNodeId = backendIds[node];
    if (typeof backendNodeId !== 'number' || !Number.isInteger(backendNodeId) || backendNodeId <= 0) continue;
    const name = (attrs.get('name') || '').trim();
    const idAttr = (attrs.get('id') || '').trim();
    if (!name && !idAttr) continue;
    if ((name && !isSafeAttrText(name)) || (idAttr && !isSafeAttrText(idAttr))) continue;

    const ariaLabel = attrs.get('aria-label') || '';
    const placeholder = attrs.get('placeholder') || '';
    const title = attrs.get('title') || '';
    const associated: string[] = [];
    for (
      let cur = parentIndex[node] ?? -1, depth = 0;
      cur >= 0 && depth < 256;
      depth++, cur = parentIndex[cur] ?? -1
    ) {
      if (str(nodeName[cur]).toLowerCase() === 'label') {
        const text = cleanLabel((labelTexts.get(cur) ?? []).join(' '));
        if (text) {
          associated.push(text);
          break;
        }
      }
    }
    if (idAttr) associated.push(...(labelFor.get(idAttr) ?? []));

    const rawLabels = [ariaLabel, ...associated, placeholder, title];
    const labels = rawLabels.map(normalizeLabel).filter(Boolean);
    const label = labels[0];
    if (!label) continue;
    if (rawLabels.some((candidate) => candidate.trim() && !normalizeLabel(candidate))) continue;

    const optionContext = options?.map((option) => option.label).join(' ') ?? '';
    const labelContext = options
      ? `${name} ${idAttr} ${rawLabels.join(' ')} ${optionContext}`
      : `${name} ${idAttr} ${rawLabels.join(' ')}`;
    if (containsSensitive(labelContext)) continue;
    if (!hasPositiveTerm(labelContext)) continue;

    let bounds: ExtractedField['bounds'];
    const layoutIndex = layoutIndexByNode.get(node);
    if (hasBounds && layoutIndex !== undefined) {
      const rect = layoutBounds![layoutIndex];
      if (Array.isArray(rect) && rect.length >= 4) {
        const values = [Number(rect[0]), Number(rect[1]), Number(rect[2]), Number(rect[3])];
        if (values.every((value) => Number.isFinite(value)))
          bounds = values as [number, number, number, number];
      }
    }

    const optionsKey = options?.map((option) => `${option.value}\n${option.label}`).join('\n');
    fields.push({
      id: fieldId(url, documentToken, backendNodeId, kind, name, idAttr, label, optionsKey),
      label,
      kind,
      backendNodeId,
      name,
      idAttr,
      ...(options ? { options } : {}),
      ...(bounds ? { bounds } : {}),
    });
  }
  return { fields, documentToken };
}

function validateValue(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_VALUE_LENGTH)
    throw new Error('预填内容长度无效');
  if (/[\r\n\u0085\u2028\u2029]/.test(value)) throw new Error('预填内容不能包含换行');
  if (/[\u0000-\u001F\u007F-\u009F]/.test(value)) throw new Error('预填内容包含无效字符');
}

async function liveAttributes(
  dbg: DebuggerApi,
  nodeId: number,
  includeValue: boolean,
): Promise<Map<string, string>> {
  const result = await send<{ attributes?: string[] }>(dbg, 'DOM.getAttributes', { nodeId });
  const pairs = result?.attributes;
  if (!Array.isArray(pairs)) throw new Error('无法确认字段属性');
  const map = new Map<string, string>();
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const key = String(pairs[i]).toLowerCase();
    if (!includeValue && key === 'value') continue;
    map.set(key, String(pairs[i + 1]));
  }
  return map;
}

function liveAttributesSafe(attrs: Map<string, string>, kind: ExtractedField['kind']): boolean {
  if (attrs.has('hidden') || attrs.has('disabled') || attrs.has('readonly') || attrs.has('inert'))
    return false;
  if (
    attrs.get('aria-hidden')?.toLowerCase() === 'true' ||
    attrs.get('aria-readonly')?.toLowerCase() === 'true' ||
    attrs.get('aria-disabled')?.toLowerCase() === 'true'
  )
    return false;
  if (kind === 'select' && attrs.has('multiple')) return false;
  if (kind !== 'select') {
    const inputMode = (attrs.get('inputmode') || '').trim().toLowerCase();
    if (inputMode && inputMode !== 'text' && inputMode !== 'search') return false;
  }
  const autocomplete = (attrs.get('autocomplete') || '').trim().toLowerCase();
  return !autocomplete || autocomplete === 'off';
}

function sameField(attrs: Map<string, string>, field: ExtractedField): boolean {
  if (!liveAttributesSafe(attrs, field.kind)) return false;
  if ((attrs.get('name') || '').trim() !== field.name) return false;
  if ((attrs.get('id') || '').trim() !== field.idAttr) return false;
  if (field.kind === 'select') return true;
  return (attrs.get('type') || 'text').trim().toLowerCase() === field.kind;
}

function shouldScroll(field: ExtractedField, options: FormFillOptions): boolean {
  if (options.forceScroll === true || field.kind === 'select') return true;
  const bounds = field.bounds;
  if (!bounds) return false;
  const [x, y, width, height] = bounds;
  return x + width <= 0 || y + height <= 0 || x >= FALLBACK_VIEWPORT.width || y >= FALLBACK_VIEWPORT.height;
}

async function scrollIntoView(dbg: DebuggerApi, nodeId: number): Promise<void> {
  try {
    await send(dbg, 'DOM.scrollIntoViewIfNeeded', { nodeId });
  } catch {
    throw new Error('无法定位该字段');
  }
}

const SELECT_OPTION_FUNCTION = `function (raw) {
  try {
    const params = JSON.parse(String(raw));
    if (!params || typeof params.value !== 'string' || typeof params.label !== 'string')
      return { ok: false };
    if (this.tagName !== 'SELECT' || this.multiple || this.disabled)
      return { ok: false };
    const clean = (text) => String(text || '').replace(/[\\u0000-\\u001f\\u007f-\\u009f]/g, ' ').replace(/\\s+/g, ' ').trim().slice(0, 80);
    let index = -1;
    for (let i = 0; i < this.options.length; i++) {
      const option = this.options[i];
      if (!option || option.disabled) continue;
      if (option.value === params.value && clean(option.label || option.textContent) === params.label) {
        index = i;
        break;
      }
    }
    if (index < 0) return { ok: false };
    this.selectedIndex = index;
    const selected = this.options[this.selectedIndex];
    if (!selected) return { ok: false };
    return {
      ok: true,
      value: String(selected.value),
      label: clean(selected.label || selected.textContent),
    };
  } catch {
    return { ok: false };
  }
}`;

async function selectOptionIsolated(
  dbg: DebuggerApi,
  backendNodeId: number,
  url: string,
  target: ExtractedOption,
): Promise<{ ok: boolean; value: string; label: string }> {
  const tree = await send<{ frameTree?: { frame?: { id?: string; url?: string } } }>(
    dbg,
    'Page.getFrameTree',
  );
  const frame = tree?.frameTree?.frame;
  if (!frame?.id || typeof frame.id !== 'string') throw new Error('无法定位页面框架');
  if (typeof frame.url === 'string' && frame.url && !samePageUrl(frame.url, url))
    throw new Error('页面已变化，请重新读取');
  const world = await send<{ executionContextId?: number }>(dbg, 'Page.createIsolatedWorld', {
    frameId: frame.id,
    worldName: 'friend-form',
    grantUniveralAccess: false,
  });
  const contextId = world?.executionContextId;
  if (typeof contextId !== 'number' || !Number.isInteger(contextId) || contextId <= 0)
    throw new Error('无法创建隔离页面环境');
  const resolved = await send<{ object?: { objectId?: string } }>(dbg, 'DOM.resolveNode', {
    backendNodeId,
    executionContextId: contextId,
  });
  const objectId = resolved?.object?.objectId;
  if (typeof objectId !== 'string' || !objectId) throw new Error('字段已变化，请重新读取');
  // Parameters are JSON-encoded and parsed inside the isolated world, never concatenated into code.
  const payload = JSON.stringify({ value: target.value, label: target.label });
  const result = await send<{ result?: { value?: unknown } }>(dbg, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: SELECT_OPTION_FUNCTION,
    arguments: [{ value: payload }],
    returnByValue: true,
    awaitPromise: false,
  });
  const value = result?.result?.value;
  if (!value || typeof value !== 'object') throw new Error('无法确认选择结果');
  const readBack = value as { ok?: unknown; value?: unknown; label?: unknown };
  return {
    ok: readBack.ok === true,
    value: typeof readBack.value === 'string' ? readBack.value : '',
    label: typeof readBack.label === 'string' ? readBack.label : '',
  };
}

/** List safe, visible, plain fields on a script-disabled public HTTPS main frame. */
export async function listFormFields(
  contents: WebContents,
  url: string,
  options: FormFieldOptions = {},
): Promise<FormFieldSummary[]> {
  const dynamic = options.dynamic === true;
  const pageOptions: PageCheckOptions = { allowDynamic: dynamic };
  const pageCheck = () => checkPage(contents, url, undefined, pageOptions);
  return withDebugger(
    contents,
    url,
    undefined,
    async (dbg) => {
      const data = await captureSnapshot(dbg);
      pageCheck();
      const { fields, documentToken } = readFields(data, url, { sameOrigin: dynamic });
      pageCheck();
      rememberIssued(contents, url, documentToken, fields);
      return fields.map((field): FormFieldSummary => {
        if (field.kind === 'select')
          return {
            id: field.id,
            label: field.label,
            kind: field.kind,
            options: (field.options ?? []).map((option) => option.label),
          };
        return { id: field.id, label: field.label, kind: field.kind };
      });
    },
    pageOptions,
  );
}

/** Scroll one previously listed field into view without writing to the page. */
export async function scrollToFormField(
  contents: WebContents,
  url: string,
  id: string,
  guard: () => void,
  options: FormFieldOptions = {},
): Promise<{ id: string; located: boolean }> {
  guard?.();
  if (typeof id !== 'string' || !FIELD_ID_PATTERN.test(id)) throw new Error('字段不存在或不允许定位');
  const pageOptions: PageCheckOptions = { allowDynamic: options.dynamic === true };
  const pageCheck = () => checkPage(contents, url, guard, pageOptions);
  pageCheck();
  return withDebugger(
    contents,
    url,
    guard,
    async (dbg) => {
      guard?.();
      const data = await captureSnapshot(dbg);
      pageCheck();
      const snapshot = readFields(data, url, { sameOrigin: options.dynamic === true });
      const issued = issuedFields.get(contents);
      if (
        !issued ||
        issued.url !== url ||
        issued.documentToken !== snapshot.documentToken ||
        !issued.ids.has(id)
      )
        throw new Error('字段已变化或不允许定位');
      const field = snapshot.fields.find((candidate) => candidate.id === id);
      if (!field) throw new Error('字段已变化或不允许定位');
      pageCheck();
      guard?.();

      try {
        await send(dbg, 'DOM.enable');
        await send(dbg, 'DOM.getDocument', { depth: 0, pierce: false });
      } catch {
        throw new Error('无法读取页面结构');
      }
      guard?.();
      pageCheck();
      const pushed = await send<{ nodeIds?: number[] }>(dbg, 'DOM.pushNodesByBackendIdsToFrontend', {
        backendNodeIds: [field.backendNodeId],
      });
      const nodeId = pushed?.nodeIds?.[0];
      if (typeof nodeId !== 'number' || !Number.isInteger(nodeId) || nodeId <= 0)
        throw new Error('字段已变化，请重新读取');
      pageCheck();
      let before: Map<string, string>;
      try {
        before = await liveAttributes(dbg, nodeId, false);
      } catch {
        throw new Error('无法确认字段属性');
      }
      if (!sameField(before, field)) throw new Error('字段已变化或不允许定位');
      guard?.();
      pageCheck();
      await scrollIntoView(dbg, nodeId);
      guard?.();
      pageCheck();
      let after: Map<string, string>;
      try {
        after = await liveAttributes(dbg, nodeId, false);
      } catch {
        throw new Error('无法确认字段属性');
      }
      if (!sameField(after, field)) throw new Error('字段已变化或不允许定位');
      pageCheck();
      guard?.();
      return { id, located: true };
    },
    pageOptions,
  );
}

/** Prefill one previously listed field without reading its value or submitting the form. */
export async function fillFormField(
  contents: WebContents,
  url: string,
  id: string,
  value: string,
  guard: () => void,
  options: FormFillOptions = {},
): Promise<{ id: string; filled: boolean; selected?: string }> {
  guard?.();
  validateValue(value);
  if (typeof id !== 'string' || !FIELD_ID_PATTERN.test(id)) throw new Error('字段不存在或不允许预填');
  checkPage(contents, url, guard);

  return withDebugger(contents, url, guard, async (dbg) => {
    guard?.();
    const data = await captureSnapshot(dbg);
    checkPage(contents, url, guard);
    const snapshot = readFields(data, url);
    const issued = issuedFields.get(contents);
    if (
      !issued ||
      issued.url !== url ||
      issued.documentToken !== snapshot.documentToken ||
      !issued.ids.has(id)
    )
      throw new Error('字段已变化或不允许预填');
    const field = snapshot.fields.find((candidate) => candidate.id === id);
    if (!field) throw new Error('字段已变化或不允许预填');
    let targetOption: ExtractedOption | undefined;
    if (field.kind === 'select') {
      targetOption =
        field.options?.find((option) => option.value === value) ??
        field.options?.find((option) => option.label === value.trim());
      if (!targetOption) throw new Error('字段选项不存在或已变化');
    }
    checkPage(contents, url, guard);
    guard?.();

    try {
      // DOM agent must know the tree before snapshot backend ids can be pushed to node ids.
      await send(dbg, 'DOM.enable');
      await send(dbg, 'DOM.getDocument', { depth: 0, pierce: false });
    } catch {
      throw new Error('无法读取页面结构');
    }
    guard?.();
    checkPage(contents, url, guard);

    const pushed = await send<{ nodeIds?: number[] }>(dbg, 'DOM.pushNodesByBackendIdsToFrontend', {
      backendNodeIds: [field.backendNodeId],
    });
    const nodeId = pushed?.nodeIds?.[0];
    if (typeof nodeId !== 'number' || !Number.isInteger(nodeId) || nodeId <= 0)
      throw new Error('字段已变化，请重新读取');
    checkPage(contents, url, guard);

    if (shouldScroll(field, options)) {
      guard?.();
      await scrollIntoView(dbg, nodeId);
      guard?.();
      checkPage(contents, url, guard);
    }

    if (!isFocused(contents)) {
      if (typeof contents.focus === 'function') contents.focus();
      if (!isFocused(contents)) {
        guard?.();
        return { id, filled: false };
      }
    }
    guard?.();
    checkPage(contents, url, guard);
    try {
      await send(dbg, 'DOM.focus', { nodeId });
    } catch {
      guard?.();
      return { id, filled: false };
    }
    guard?.();
    if (!isFocused(contents)) return { id, filled: false };
    checkPage(contents, url, guard);
    guard?.();

    let before: Map<string, string>;
    try {
      before = await liveAttributes(dbg, nodeId, false);
    } catch {
      throw new Error('无法确认字段属性');
    }
    if (!sameField(before, field)) {
      guard?.();
      return { id, filled: false };
    }
    checkPage(contents, url, guard);
    guard?.();

    if (field.kind === 'select') {
      let readBack: { ok: boolean; value: string; label: string };
      try {
        readBack = await selectOptionIsolated(dbg, field.backendNodeId, url, targetOption!);
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message.includes('页面已变化') || error.message.includes('字段已变化'))
        )
          throw error;
        throw new Error('无法预填该字段');
      }
      guard?.();
      if (!isFocused(contents)) return { id, filled: false };
      checkPage(contents, url, guard);
      if (!readBack.ok || readBack.value !== targetOption!.value || readBack.label !== targetOption!.label) {
        guard?.();
        return { id, filled: false };
      }
      let after: Map<string, string>;
      try {
        after = await liveAttributes(dbg, nodeId, true);
      } catch {
        throw new Error('无法确认预填结果');
      }
      if (!sameField(after, field)) {
        guard?.();
        return { id, filled: false };
      }
      checkPage(contents, url, guard);
      guard?.();
      return { id, filled: true, selected: readBack.label };
    }

    try {
      await send(dbg, 'DOM.setAttributeValue', { nodeId, name: 'value', value });
    } catch {
      throw new Error('无法预填该字段');
    }

    guard?.();
    if (!isFocused(contents)) return { id, filled: false };
    checkPage(contents, url, guard);

    let after: Map<string, string>;
    try {
      after = await liveAttributes(dbg, nodeId, true);
    } catch {
      throw new Error('无法确认预填结果');
    }
    if (!sameField(after, field) || after.get('value') !== value) {
      guard?.();
      return { id, filled: false };
    }
    checkPage(contents, url, guard);
    guard?.();
    return { id, filled: true };
  });
}
