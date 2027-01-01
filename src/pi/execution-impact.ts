import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { MAX_MCP_ARGUMENT_BYTES } from '../mcp/types';
import { broadOverwriteTargetCount, type ActionEffect } from './execution-approval';
import { inspectShell } from './execution-shell';
import type { Pending } from './shared';
import { effectDigest } from './tool-effect-contract';

type Fields = ReadonlyMap<string, unknown>;
const shellTools = new Set(['run_shell', 'run_tests', 'start_job']);
const browserReads = new Set(['browser_open', 'browser_click_link', 'browser_read', 'browser_fields', 'browser_find']);
const wrappers = new Set(['input', 'arguments', 'payload', 'params', 'body', 'data', 'request', 'mutation', 'operation', 'action', 'permission', 'sharing', 'access']);
const batches = new Set(['actions', 'operations', 'requests', 'mutations', 'batch']);
const namedMutations = new Set(['deletedimension', 'deletesheet', 'deletefile', 'deleterecord', 'replacealltext', 'findreplace',
  'updatecells', 'pastecells', 'sendmessage', 'publishfile', 'grantpermission', 'revokepermission', 'updatepermission']);
const resourceKeys = [
  'target', 'resource', 'object', 'path', 'paths', 'file', 'fileId', 'fileIds', 'folder', 'folderId', 'documentId', 'documentIds',
  'spreadsheetId', 'recordId', 'recordIds', 'itemId', 'itemIds', 'userId', 'memberId', 'principal', 'repository',
  'ref', 'accountId', 'walletId', 'invoiceId', 'paymentId', 'orderId', 'recipient', 'destination', 'id', 'ids', 'range', 'ranges',
  'items', 'resourceId', 'username', 'subject', 'project', 'workspace', 'workspaceId', 'organization', 'org', 'team', 'group', 'tenant', 'bucket',
];
const destinations = ['recipient', 'recipients', 'destination', 'to', 'audience', 'channel', 'visibility', 'privacy', 'access'];
const broadTargets = ['all', 'everyone', 'anyone', '*', 'workspace', 'organization', 'org', 'tenant', 'global'];
const operationFields = ['action', 'operation', 'method', 'op', 'kind'];
const supportedCurrencies = new Set(Intl.supportedValuesOf('currency'));
const affectedPathFields = ['paths', 'path', 'filePaths', 'filePath', 'destinationPaths', 'destinationPath'];
const affectedObjectFields = [
  ['fileIds', 'fileId', 'files', 'file'], ['documentIds', 'documentId'], ['recordIds', 'recordId', 'itemIds', 'itemId'],
  ['targets', 'target', 'objects', 'object', 'resources', 'resource', 'resourceIds', 'resourceId', 'ids', 'id'],
  ['ranges', 'range'], ['spreadsheetId'], ['items'],
];
const targetFields = [...affectedPathFields, ...affectedObjectFields.flat()];

const key = (name: string) => name.toLowerCase().replace(/[^a-z0-9*]/g, '');
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const fields = (record: Record<string, unknown>): Fields => new Map(Object.entries(record).map(([name, value]) => [key(name), value]));

function values(record: Fields, names: readonly string[]): unknown[] {
  return names.map(name => record.get(key(name))).filter(value => value !== undefined && value !== null);
}

function labels(input: unknown, depth = 0): string[] {
  if (typeof input === 'string' && input.length) return [input];
  if (typeof input === 'number' && Number.isSafeInteger(input)) return [String(input)];
  if (depth >= 2) return [];
  if (Array.isArray(input)) return input.flatMap(item => labels(item, depth + 1));
  const record = object(input);
  return record ? values(fields(record), ['id', 'name', 'path', 'email', 'accountId', 'address', 'url', 'key',
    'resourceId', 'fileId', 'folderId', 'documentId', 'workspaceId', 'userId', 'role'])
    .flatMap(item => labels(item, depth + 1)) : [];
}

function pick(record: Fields, names: readonly string[]): string[] {
  return [...new Set(values(record, names).flatMap(item => labels(item)))];
}

function objectReferences(input: unknown): string[] {
  if (Array.isArray(input)) return input.flatMap(value => {
    const reference = objectReference(value);
    return reference === undefined ? [] : [reference];
  });
  const reference = objectReference(input);
  return reference === undefined ? [] : [reference];
}

function objectReference(input: unknown): string | undefined {
  const record = object(input);
  if (!record) return Array.isArray(input) ? undefined : labels(input)[0];
  return pick(fields(record), ['path', 'filePath', 'id', 'fileId', 'documentId', 'recordId', 'resourceId',
    'accountId', 'email', 'address', 'name'])[0];
}

/** One identity per actual object. A path and its parent folder or metadata do not add another object. */
function affectedTargets(current: Fields): string[] {
  const paths = pick(current, affectedPathFields);
  if (paths.length) {
    const folder = pick(current, ['folder', 'directory'])[0];
    if (!folder) return paths;
    const separator = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
    const prefix = folder.endsWith(separator) ? folder : folder + separator;
    return paths.map(path => /^(?:[/\\]|[A-Za-z][A-Za-z\d+.-]*:)/.test(path) || path.startsWith(prefix) ? path : prefix + path);
  }
  for (const names of affectedObjectFields) {
    const targets = [...new Set(values(current, names).flatMap(objectReferences))];
    if (targets.length) return targets;
  }
  return [];
}

function words(value: string): Set<string> {
  return new Set(value.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
}

const has = (tokens: Set<string>, options: string[]) => options.some(value => tokens.has(value));
const equals = (values: string[], options: string[]) => values.some(value => options.includes(key(value)));

function flagged(current: Fields, names: string[]): boolean {
  return values(current, names).some(value => value === true || value === 1 || value === 'true');
}

function voiceLabel(value: string): boolean {
  return !!value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\[已隐藏\]|\[redacted\]|…|\.{3}/iu.test(value) &&
    !/^(?:未知|未指定|不明|unknown|unspecified|n\/a)$/i.test(value.trim());
}

type MoneyUnit = 'major'|'minor'|'cents';
const amountKeys: ReadonlyArray<readonly [string, MoneyUnit]> = [
  ['amount', 'major'], ['value', 'major'], ['paymentAmount', 'major'], ['transferAmount', 'major'],
  ['amountCents', 'cents'], ['cents', 'cents'], ['amountMinor', 'minor'], ['minorUnits', 'minor'],
];

function moneyParts(current: Fields, connectorCurrency: string | undefined) {
  const parts: Array<{value: unknown; unit: MoneyUnit}> = [];
  const currencies = new Set(connectorCurrency ? [connectorCurrency] : []);
  for (const [name, unit] of amountKeys) {
    if (name === 'value' || name === 'cents' || name === 'minorUnits') continue;
    const value = current.get(key(name));
    if (value === undefined) continue;
    const record = object(value);
    if (!record) {
      parts.push({ value, unit });
      continue;
    }
    const nested = fields(record);
    for (const currency of pick(nested, ['currency', 'currencyCode', 'asset'])) currencies.add(currency.trim().toUpperCase());
    for (const [field, nestedUnit] of amountKeys) {
      if (nested.has(key(field))) parts.push({ value: nested.get(key(field)), unit: nestedUnit === 'major' ? unit : nestedUnit });
    }
  }
  return { parts, currencies };
}

/** Work in decimal digits: no division or rounding can lose the authorised minor amount. */
function formatMoney(value: unknown, unit: MoneyUnit, precision: number | undefined): {label: string; decimal?: string} {
  const raw = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  const fallback = raw ? [raw, unit === 'minor' ? '最小单位' : unit === 'cents' ? 'cents' : ''].filter(Boolean).join(' ') : '';
  if (!/^\d+(?:\.\d+)?$/.test(raw) || !/[1-9]/.test(raw) || precision === undefined) return { label: fallback };
  const [major, fraction = ''] = raw.split('.');
  const integer = major.replace(/^0+(?=\d)/, '');
  if (unit === 'major') {
    if (fraction.length > precision || typeof value === 'number' &&
        !Number.isSafeInteger(Number(integer + fraction.padEnd(precision, '0')))) return { label: fallback };
    const decimal = fraction.replace(/0+$/, '');
    return { label: raw, decimal: decimal ? `${integer}.${decimal}` : integer };
  }
  if (fraction || unit === 'cents' && precision !== 2 || typeof value === 'number' && !Number.isSafeInteger(value))
    return { label: fallback };
  if (!precision) return { label: integer, decimal: integer };
  const padded = integer.padStart(precision + 1, '0');
  const unitMajor = padded.slice(0, -precision);
  const unitFraction = padded.slice(-precision);
  const decimalFraction = unitFraction.replace(/0+$/, '');
  return { label: `${unitMajor}.${unitFraction}`, decimal: decimalFraction ? `${unitMajor}.${decimalFraction}` : unitMajor };
}

function moneyAmount(current: Fields) {
  const supplied = [...new Set(pick(current, ['currency', 'currencyCode', 'asset']).map(value => value.trim().toUpperCase()))];
  const { parts, currencies } = moneyParts(current, supplied.length === 1 ? supplied[0] : undefined);
  const currency = supplied.length <= 1 && currencies.size === 1 ? [...currencies][0] : undefined;
  const precision = currency && supportedCurrencies.has(currency)
    ? new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits : undefined;
  const formatted = parts.map(({ value, unit }) => formatMoney(value, unit, precision));
  const safe = !!formatted[0]?.decimal && formatted.every(value => value.decimal === formatted[0].decimal);
  const unique = [...new Set(formatted.map(value => value.label).filter(Boolean))];
  const amount = safe ? formatted[0].label : unique.length === 1 ? unique[0] : '金额待核对';
  return { label: [amount, currency].filter(Boolean).join(' '), safe, available: parts.length > 0 || supplied.length > 0 || currencies.size > 0 };
}

function sensitiveFields(current: Fields): boolean {
  if (flagged(current, ['sensitive', 'confidential', 'containsCredentials', 'containsPersonalData']) ||
      equals(pick(current, ['classification', 'sensitivity', 'dataClass', 'label']),
        ['sensitive', 'restricted', 'private', 'confidential', 'secret', 'internal', 'personaldata'])) return true;
  const files = pick(current, ['path', 'paths', 'file', 'files', 'fileName', 'attachment', 'attachments', 'sourcePath', 'name']);
  if (files.some(path => /(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|id_(?:rsa|ed25519)|[^/\\]+\.(?:p12|pfx)|credentials(?:\.[^/\\]+)?)(?:$|[/\\])/i.test(path) &&
      !/\.(?:example|template|sample)$/i.test(path))) return true;
  const records = values(current, ['credentials', 'privateKey', 'accessToken', 'apiKey', 'password', 'clientSecret']);
  if (records.some(value => typeof value === 'string' && value.trim().length > 0 || object(value))) return true;
  return values(current, ['text', 'content', 'message', 'description', 'body', 'value']).some(value =>
    typeof value === 'string' && /\[已隐藏\]|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*["']?[A-Za-z0-9_\-/.+=]{12,}/i.test(value));
}

function payloadIsSensitive(current: Fields): boolean {
  if (sensitiveFields(current)) return true;
  const attachments = values(current, ['file', 'files', 'document', 'attachment', 'attachments', 'metadata']).flat();
  return attachments.some(value => {
    const record = object(value);
    return !!record && sensitiveFields(fields(record));
  });
}

function mutationEffects(current: Fields, tool: Set<string>, connector: string): ActionEffect[] {
  const operation = pick(current, operationFields);
  const action = words((operation.length ? operation : pick(current, ['type'])).join(' '));
  const is = (options: string[]) => has(action, options) || has(tool, options);
  // Quotes and previews often contain the same amount, recipient or scope as dispatch.
  if (has(action, ['get', 'read', 'list', 'preview', 'quote', 'estimate', 'validate', 'simulate', 'dryrun']) ||
      (operation.length === 0 && has(tool, ['get', 'read', 'list', 'preview', 'quote', 'estimate', 'validate', 'simulate']))) return [];

  const resources = pick(current, resourceKeys);
  const scope = pick(current, ['scope', 'resourceType', 'selection', 'filter', 'targetType']);
  const audience = pick(current, destinations);
  const role = pick(current, ['role', 'permission', 'level', 'accessLevel', 'newRole', 'permissions', 'capabilities']);
  const sourceAccounts = pick(current, ['fromAccount', 'sourceAccount', 'fromAccountId', 'sourceAccountId', 'fromWallet', 'sourceWallet']);
  const destinationAccounts = pick(current, ['toAccount', 'destinationAccount', 'toAccountId', 'recipientAccount', 'toWallet', 'destinationWallet']);
  const from = [...sourceAccounts, ...pick(current, ['from'])];
  const to = [...new Set([...destinationAccounts, ...values(current, [
    'payee', 'payees', 'beneficiary', 'beneficiaries', 'destination', 'recipients', 'recipient', 'to',
  ]).flatMap(objectReferences)])];
  const selector = values(current, ['filter', 'selection']).map(object).find(value => value !== undefined);
  const allSelected = !!selector && flagged(fields(selector), ['all', 'allItems', 'allResources']);
  const objects = affectedTargets(current);
  const realObject = [...objects, ...pick(current, ['folder', 'folderId', 'directory', 'project', 'workspaceId',
    'workspace', 'repository', 'organization', 'org', 'team', 'bucket'])].some(value => voiceLabel(value) && !equals([value], broadTargets));
  const target = [...new Set([...resources, ...audience, ...scope, ...(allSelected ? ['全部'] : [])])].join('、') || connector;
  const resource = objects.length > 0 || resources.length > 0 || scope.length > 0 || allSelected;
  const broad = equals([...objects, ...scope], broadTargets) ||
    flagged(current, ['all', 'recursive', 'entireWorkspace', 'overwriteAll']) || allSelected;
  const publicAudience = flagged(current, ['public', 'makePublic', 'publiclyVisible']) ||
    equals([...audience, ...scope, ...pick(current, ['type', 'sharing', 'visibilityLevel'])],
      ['public', 'everyone', 'anyone', 'anyonewithlink', 'internet', 'world', '*']);
  const effects: ActionEffect[] = [];

  const accountPair = destinationAccounts.length > 0 && sourceAccounts.some(source => !destinationAccounts.includes(source));
  const transfer = is(['transfer', 'wire', 'pay', 'charge', 'capture', 'payout', 'withdraw', 'refund', 'disburse']) ||
    is(['payment']) && is(['execute', 'submit', 'send']);
  const payment = accountPair || transfer ? moneyAmount(current) : undefined;
  const paymentReference = pick(current, ['paymentId', 'invoiceId', 'orderId']).length > 0;
  const financialConnector = has(words(connector.split('/')[0]), ['payment', 'payments', 'billing', 'finance', 'bank', 'banking', 'wallet']);
  if (payment && (accountPair && payment.available || transfer && (payment.available || paymentReference ||
      financialConnector && (resource || to.length > 0 || from.length > 0)))) {
    const recipients = to.length ? to.join('、') : '收款对象待核对';
    const route = from.length ? `${from.join('、')} → ${recipients}` : recipients;
    const unsafe = !payment.safe || to.length !== 1 || !voiceLabel(to[0]) || from.length > 1 || from.some(value => !voiceLabel(value));
    effects.push({ kind: 'transfer', target: `${route} · ${payment.label}`, money: true, ...(unsafe && { voiceUnsafe: true }) });
  }

  const accessChange = is(['grant', 'revoke', 'permission', 'permissions', 'role', 'acl', 'chmod', 'chown', 'invite', 'share', 'ownership']) || role.length > 0;
  const permanently = flagged(current, ['permanent', 'permanently', 'hardDelete', 'purge']) ||
    equals(pick(current, ['mode', 'deleteMode']), ['permanent', 'hard', 'purge']) ||
    is(['purge', 'destroy', 'shred']) || is(['hard', 'permanent']) && is(['delete', 'remove']);
  const trash = is(['trash', 'recycle', 'archive', 'softdelete']) ||
    equals(pick(current, ['mode', 'deleteMode']), ['trash', 'recycle', 'soft', 'archive']);
  const replacement = is(['overwrite', 'replace', 'truncate']) || equals(operation, ['replacealltext', 'findreplace', 'pastecells']) ||
    flagged(current, ['overwrite', 'replace', 'overwriteAll']) ||
    equals(pick(current, ['mode', 'writeMode']), ['overwrite', 'replace', 'truncate']);
  if (resource && (!replacement && (permanently || trash) || !accessChange && is(['erase', 'delete', 'remove', 'unlink', 'truncate']))) {
    const records = pick(current, ['recordIds', 'recordId', 'itemId', 'itemIds']).length > 0 || is(['record', 'records']);
    const files = !records && (is(['file', 'files']) || pick(current, [...affectedPathFields, 'file', 'files', 'fileId', 'fileIds']).length > 0);
    for (const item of objects.length ? objects : [target])
      effects.push({ kind: 'remove', target: item, irreversible: permanently || !trash, broad,
        unit: files ? '份文件' : '项', ...((item === connector || !voiceLabel(item) || equals([item], broadTargets)) && { voiceUnsafe: true }) });
  }

  if (replacement && (resource || broad)) {
    for (const item of objects.length ? objects : [target])
      effects.push({ kind: 'write', target: item, broad, irreversible: true });
  } else if (resource && is(['create', 'edit', 'update', 'write', 'append', 'save'])) {
    effects.push({ kind: 'write', target });
  }

  const privileged = equals(role, ['owner', 'admin', 'administrator', 'organizationadmin', 'workspaceadmin', 'superuser', 'root', 'editor', 'writer', 'maintainer', 'write', 'manage', 'fullcontrol']) ||
    flagged(current, ['admin', 'isAdmin', 'privileged', 'allowWrite']) || is(['ownership', 'chmod', 'chown']);
  if (resource && accessChange && (role.length > 0 || publicAudience || is(['grant', 'revoke', 'ownership', 'chmod', 'chown'])))
    effects.push({ kind: 'permission', target, privileged: privileged && (broad || publicAudience || !equals(role, ['editor', 'writer', 'write'])) });

  if (publicAudience && !is(['draft']) &&
      (accessChange || is(['post', 'publish', 'share', 'send', 'upload', 'release', 'expose', 'create', 'set', 'update']))) {
    const sensitive = payloadIsSensitive(current);
    if (resource || audience.length > 0 || sensitive)
      effects.push({ kind: 'publish', target, public: true, sensitive });
  }

  return effects.map(effect => effect.target === connector || !voiceLabel(effect.target) ||
    (effect.kind !== 'transfer' && !realObject) ? { ...effect, voiceUnsafe: true } : effect);
}

function distinctEffects(effects: ActionEffect[]): ActionEffect[] {
  const overwriteTargets = new Set(effects.filter(effect => effect.kind === 'write' && effect.irreversible).map(effect => effect.target));
  const broadOverwrite = overwriteTargets.size >= broadOverwriteTargetCount;
  const byIdentity = new Map<string, ActionEffect>();
  for (const effect of effects) {
    if (effect.kind === 'write' && effect.irreversible) {
      const identity = effectDigest(['overwrite', effect.target]);
      const broad = effect.broad === true || broadOverwrite || byIdentity.get(identity)?.broad === true;
      byIdentity.set(identity, { ...effect, broad });
    } else {
      byIdentity.set(effectDigest(effect), effect);
    }
  }
  return [...byIdentity.values()];
}

/** Inspect the validated MCP arguments. Prose fields cannot supply an operation. */
export function mcpActionEffects(server: string, tool: string, args: Record<string, unknown>): ActionEffect[] {
  const connector = `${server}/${tool}`;
  const connectorTool = words(tool);
  const result: ActionEffect[] = [];
  const pending: Array<{ record: Record<string, unknown>; parent?: Fields }> = [{ record: args }];
  for (let index = 0; index < pending.length; index++) {
    const { record, parent } = pending[index];
    const current = fields(record);
    const combined = new Map(parent);
    if (parent && affectedTargets(current).length)
      for (const name of targetFields) combined.delete(key(name));
    if (parent && values(current, operationFields).some(value => typeof value === 'string'))
      for (const name of operationFields) combined.delete(name);
    for (const [name, value] of current) combined.set(name, value);
    result.push(...mutationEffects(combined, connectorTool, connector));
    for (const [name, value] of current) {
      if (batches.has(name) && Array.isArray(value)) {
        // A batch can contain a different operation for each object. Do not
        // inherit the previous item or mistake parent metadata for an action.
        for (const item of value) {
          const child = object(item);
          if (child) pending.push({ record: child, parent: combined });
        }
      } else if (wrappers.has(name) || batches.has(name) || namedMutations.has(name)) {
        const child = object(value);
        const action = namedMutations.has(name) && Object.keys(record).find(original => key(original) === name);
        if (child) pending.push({ record: child, parent: action ? new Map(combined).set('action', action) : combined });
      }
    }
  }
  return result.length ? distinctEffects(result) : [{ kind: 'other', target: connector }];
}

function mcpEffects(req: Pending, connector: string): ActionEffect[] {
  if (Buffer.byteLength(req.detail) > 4 * MAX_MCP_ARGUMENT_BYTES) return [{ kind: 'other', target: connector }];
  let args: Record<string, unknown> | undefined;
  try { args = object(JSON.parse(req.detail)); } catch { /* Invalid display payload. */ }
  const separator = connector.indexOf('/');
  return args && separator > 0 ? mcpActionEffects(connector.slice(0, separator), connector.slice(separator + 1), args) :
    [{ kind: 'other', target: connector }];
}

/** Interpret only fields created by the host or the worker tool implementation. */
export function requestEffects(req: Pending, workspace: string): ActionEffect[] {
  if (req.kind !== 'approval') return [];
  const target = req.target || workspace;
  if (shellTools.has(req.tool ?? '')) return inspectShell(req.detail, resolve(workspace, target), { workspace }).effects;
  if (req.tool === 'mcp_call') return mcpEffects(req, target);
  if (req.risk === 'delete') return [{ kind: 'remove', target, irreversible: true,
    ...((!req.target || !voiceLabel(req.target)) && { voiceUnsafe: true }) }];
  if (req.tool === 'browser_fill') return [{ kind: 'write', target }];
  if (browserReads.has(req.tool ?? '')) return [{ kind: 'read', target }];
  // project_publish integrates a private draft into Work with a separate
  // publication barrier. It does not publish any document over the network.
  if (req.tool === 'spawn_agent' || req.risk === 'write') return [{ kind: 'write', target }];
  return [{ kind: req.risk === 'execute' ? 'execute' : 'other', target }];
}

function fileVersion(path: string, identityOnly = false) {
  try {
    const stat = lstatSync(path, { bigint: true });
    const link = stat.isSymbolicLink() ? readlinkSync(path) : undefined;
    let physical: string | undefined;
    try { physical = realpathSync(path); } catch { /* Retain a dangling link's own identity. */ }
    const identity = [path, physical, String(stat.dev), String(stat.ino), String(stat.mode), link];
    return identityOnly ? identity : [...identity, String(stat.size), String(stat.ctimeNs), String(stat.mtimeNs)];
  } catch (error) {
    return [path, (error as NodeJS.ErrnoException).code ?? 'unavailable'];
  }
}

/** Bind the immutable proposal plus observable local versions. The worker also
 * checks the actual file/test proposal and the live MCP descriptor before dispatch. */
export function requestVersion(req: Pending, workspace: string): string {
  const target = req.target;
  const location = target ? resolve(workspace, target) : workspace;
  const version = [];
  if (shellTools.has(req.tool ?? '')) {
    version.push(inspectShell(req.detail, location, { workspace }).version);
    if (req.tool === 'run_tests') version.push(fileVersion(join(location, 'package.json')));
  } else if (target && isAbsolute(target) && (req.risk === 'write' || req.risk === 'delete' || req.tool === 'spawn_agent')) {
    version.push(fileVersion(target), fileVersion(dirname(target), true));
  }
  return effectDigest([workspace, req.kind, req.tool, req.callId, req.risk, req.previousProject,
    target, req.detail, req.before, req.after, version]);
}
