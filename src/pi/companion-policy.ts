import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  dataClasses,
  sources,
  type CompanionPrefs,
  type DataClass,
  type Grant,
  type LarkSource,
  type PreferenceOrigin,
  type Priority,
  type ProfileOption,
  type SenseRule,
  type SourceKind,
} from './companion-contract';
import { sourceObjects, validWatchSelection, watchedObjects } from './companion-source-access';
import { preferenceDirective } from './companion-opportunities';
import { validateSourceScope } from './companion-sources-scope';
import { companionShortcut, normalizeCompanionShortcut } from './companion-window-contract';
import type { PiHost } from './host';
import { defaultProvider, modelApi, nativeBaseUrl, type OpenAIConfig } from './model-config';
import { modelProxyBypasses } from './model-proxy';
import { normalizeModelProxy } from './model-proxy-url';
import type { Profile } from './shared';

type Settings = Omit<CompanionPrefs, 'grants' | 'modelGrants' | 'preferenceOrigins'>;
type Scene = keyof NonNullable<CompanionPrefs['sceneReminders']>;
type ModelDestination = Pick<OpenAIConfig, 'modelProfileId' | 'provider' | 'api' | 'model' | 'baseUrl' | 'modelProxy'>;

const invalidSetting = '个人助理设置无效。';
const invalidModelGrant = '模型的数据授权无效，请重新选择。';
const modelKey = /^[a-f0-9]{64}$/;
const control = /\p{Cc}/u;
const quietError = '请设置两个不同的免打扰起止时间。';

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return value as Record<string, unknown>;
}

function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  const obj = record(value);
  if (!obj || Reflect.ownKeys(obj).some((key) => {
    if (typeof key !== 'string' || !allowed.includes(key)) return true;
    const property = Object.getOwnPropertyDescriptor(obj, key);
    return !property?.enumerable || !('value' in property);
  })) throw Error(invalidSetting);
  return obj;
}

function flag(value: unknown) {
  if (typeof value !== 'boolean') throw Error(invalidSetting);
  return value;
}

function text(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > limit || control.test(value)) throw Error(invalidSetting);
  return value.trim();
}

function choice<const T extends string>(value: unknown, choices: readonly T[]): T {
  const selected = choices.find((option) => option === value);
  if (selected === undefined) throw Error(invalidSetting);
  return selected;
}

function numberSetting(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw Error(invalidSetting);
  return value;
}

function topics(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 128) throw Error(invalidSetting);
  return [...new Set(Array.from(value, (entry) => text(entry, 512)).filter(Boolean))];
}

function applications(value: unknown): SenseRule[] {
  if (!Array.isArray(value) || value.length > 256) throw Error(invalidSetting);
  const used = new Set<string>();
  return Array.from(value, (entry) => {
    const rule = fields(entry, ['bundle', 'name', 'level', 'vision']);
    const bundle = text(rule.bundle, 200);
    const key = bundle.toLowerCase();
    if (!/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(bundle) || used.has(key)) throw Error(invalidSetting);
    used.add(key);
    const name = text(rule.name, 180);
    if (!name) throw Error(invalidSetting);
    const level = choice(rule.level, ['deny', 'app', 'window', 'content']);
    const vision = flag(rule.vision);
    return { bundle, name, level, vision: level !== 'deny' && vision };
  });
}

function sceneReminders(value: unknown): Settings['sceneReminders'] {
  if (value === undefined) return;
  const obj = fields(value, ['work', 'life']);
  const reminders: NonNullable<Settings['sceneReminders']> = {};
  for (const scene of ['work', 'life'] as const) {
    if (obj[scene] !== undefined) reminders[scene] = choice(obj[scene], ['default', 'urgent', 'none']);
  }
  return reminders;
}

const validate: { [K in keyof Settings]-?: (value: unknown) => Settings[K] } = {
  welcome: (value) => choice(value, ['new', 'skipped', 'complete']),
  name: (value) => text(value, 160),
  role: (value) => text(value, 320),
  recentGoal: (value) => value === undefined ? undefined : text(value, 1024),
  focus: topics,
  exclude: topics,
  proactive: flag,
  proactiveConsent: (value) => value === undefined ? undefined : choice(value, ['declined', 'granted']),
  modelId: (value) => {
    const id = text(value, 80);
    if (id && !/^[A-Za-z0-9_-]+$/.test(id)) throw Error(invalidSetting);
    return id;
  },
  monthlyLimit: (value) => numberSetting(value, 0),
  important: flag,
  urgent: flag,
  quietStart: (value) => numberSetting(value, 0, 1439),
  quietEnd: (value) => numberSetting(value, 0, 1439),
  sceneReminders,
  sensing: flag,
  suspended: flag,
  suspendedUntil: (value) => numberSetting(value, 1),
  autoContext: flag,
  apps: applications,
  shortcut: (value) => normalizeCompanionShortcut(text(value, 80)),
  login: flag,
};

function settingsPatch(raw: unknown): Partial<Settings> {
  return Object.fromEntries(Object.entries(fields(raw, Object.keys(validate))).map(([key, value]) => [
    key,
    validate[key as keyof Settings](value),
  ]));
}

function checkQuiet({ quietStart, quietEnd }: Settings) {
  if ((quietStart === undefined) !== (quietEnd === undefined) ||
      (quietStart !== undefined && quietStart === quietEnd)) throw Error(quietError);
}

function defaults(): CompanionPrefs {
  return {
    welcome: 'new', name: '', role: '', focus: [], exclude: [],
    proactive: false, modelId: '',
    important: true, urgent: true,
    sensing: false, suspended: false, autoContext: true, apps: [],
    grants: Object.fromEntries(sources.map((kind) => [kind, { enabled: false, scope: '', updatedAt: 0 }])) as
      Record<SourceKind, Grant>,
    modelGrants: {},
    shortcut: companionShortcut, login: false,
  };
}

function checkedScope(kind: SourceKind, enabled: boolean, raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 4096) throw Error('读取范围无效，请重新选择。');
  return !enabled && !raw.trim() ? '' : validateSourceScope(kind, raw);
}

function classList(value: unknown): DataClass[] {
  if (!Array.isArray(value) || value.length > dataClasses.length) throw Error(invalidModelGrant);
  const seen = new Set(Array.from(value, (entry) => {
    const known = dataClasses.find((category) => category === entry);
    if (!known) throw Error(invalidModelGrant);
    return known;
  }));
  return dataClasses.filter((category) => seen.has(category));
}

// Keep provenance only for current rules. Never infer an original sentence or
// date for old entries. The renderer cannot author a chat quote via update.
function validOrigin(value: unknown, prefs: CompanionPrefs): value is PreferenceOrigin {
  const item = record(value);
  if (!item || (item.field !== 'focus' && item.field !== 'exclude') ||
    typeof item.index !== 'number' || !Number.isSafeInteger(item.index) || !prefs[item.field][item.index] ||
    typeof item.at !== 'number' || !Number.isSafeInteger(item.at) || item.at < 0 || item.at > 8.64e15) return false;
  if (item.quote === undefined) return true;
  if (typeof item.quote !== 'string' || item.quote.length > 160) return false;
  const direct = preferenceDirective(item.quote);
  return direct?.action === item.field && direct.topic === prefs[item.field][item.index];
}

function restore(data: string): CompanionPrefs {
  try {
    const obj = record(JSON.parse(data));
    if (!obj) return defaults();
    // Old limits were already in tokens. Preserve the absolute ceiling, never
    // multiply it by days or silently enable unlimited work. Persist on next edit.
    const { grants, modelGrants, preferenceOrigins, mode: _legacyMode, dailyLimit, ...saved } = obj;
    if (dailyLimit !== undefined && !Object.hasOwn(saved, 'monthlyLimit'))
      saved.monthlyLimit = dailyLimit;
    const next = { ...defaults(), ...settingsPatch(saved) };
    if (Array.isArray(preferenceOrigins)) {
      const origins = preferenceOrigins.slice(0, 256).filter(item => validOrigin(item, next));
      if (origins.length) next.preferenceOrigins = origins;
    }
    checkQuiet(next);
    if (next.proactiveConsent !== 'granted') next.proactive = false;

    const storedGrants = record(grants);
    for (const kind of sources) {
      const stored = record(storedGrants?.[kind]);
      if (!stored) continue;
      try {
        const enabled = flag(stored.enabled);
        const scope = checkedScope(kind, enabled, stored.scope);
        if (stored.scope !== scope) continue;
        const updatedAt = numberSetting(stored.updatedAt, 0);
        if (updatedAt === undefined) continue;
        const pause = kind === 'lark' && enabled ? stored.pausedLark : undefined;
        if (pause !== undefined && (!Array.isArray(pause) ||
            pause.some(value => value !== 'document' && value !== 'chat'))) continue;
        const only = stored.watchOnly;
        if (only !== undefined && (!enabled || !validWatchSelection(kind, scope, only))) continue;
        next.grants[kind] = {
          ...(only !== undefined && { watchOnly: only }),
          ...(Array.isArray(pause) && pause.length && { pausedLark: pause }),
          enabled, scope, updatedAt, ...(enabled && stored.watch === true && { watch: true }),
          ...(enabled && kind === 'work' && stored.workFiles === true && { workFiles: true }),
        };
      } catch {
        // Each malformed scope stays disabled independently.
      }
    }
    for (const [identity, allowed] of Object.entries(record(modelGrants) ?? {})) {
      if (!modelKey.test(identity)) continue;
      try {
        const allow = classList(allowed);
        if (allow.length) next.modelGrants[identity] = allow;
      } catch {
        // An invalid class list never authorizes a request.
      }
    }
    return next;
  } catch {
    return defaults();
  }
}

export class CompanionPolicy {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_companion_prefs (
      owner TEXT PRIMARY KEY, data TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0)
    ) STRICT`);
    // Only identities created by an explicit save can be enrolled. Never infer
    // consent from an absent grant: it can also represent a prior revocation.
    db.exec(`CREATE TABLE IF NOT EXISTS pi_model_enrollment (
      identity TEXT PRIMARY KEY, pending INTEGER NOT NULL CHECK(pending IN (0,1))
    ) STRICT`);
  }

  enrollNew(identities: string[]) {
    const add = this.db.prepare('INSERT OR IGNORE INTO pi_model_enrollment VALUES (?,1)');
    for (const id of identities) if (modelKey.test(id)) add.run(id);
  }

  applyEnrollment(owner: string, live: string[]) {
    const pending = this.db.prepare('SELECT pending FROM pi_model_enrollment WHERE identity=? AND pending=1');
    const ids = live.filter(id => modelKey.test(id) && pending.get(id));
    if (!ids.length) return;
    this.mutate(owner, prefs => {
      for (const id of ids) prefs.modelGrants[id] ??= [...dataClasses];
    });
    for (const id of ids) this.db.prepare('UPDATE pi_model_enrollment SET pending=0 WHERE identity=?').run(id);
  }

  private row(owner: string) {
    if (typeof owner !== 'string' || !owner || owner.length > 256 || /[\s\p{Cc}\p{Cf}]/u.test(owner))
      throw Error('个人助理身份无效。');
    return this.db.prepare('SELECT data, revision FROM pi_companion_prefs WHERE owner=?')
      .get(owner) as { data: string; revision: number } | undefined;
  }

  private write(owner: string, revision: number, data: string) {
    const changed = revision === 0
      ? this.db.prepare('INSERT INTO pi_companion_prefs (owner, data, revision) VALUES (?, ?, 1) ON CONFLICT DO NOTHING')
        .run(owner, data)
      : this.db.prepare('UPDATE pi_companion_prefs SET data=?, revision=revision+1 WHERE owner=? AND revision=?')
        .run(data, owner, revision);
    if (!changed.changes) throw Error('个人助理设置已经更新，请刷新后重试。');
  }

  private mutate(owner: string, apply: (prefs: CompanionPrefs) => void) {
    const row = this.row(owner);
    const prefs = row ? restore(row.data) : defaults();
    const before = JSON.stringify(prefs);
    apply(prefs);
    const after = JSON.stringify(prefs);
    if (after !== before) this.write(owner, row?.revision ?? 0, after);
  }

  get(owner: string): CompanionPrefs {
    const row = this.row(owner);
    const prefs = row ? restore(row.data) : defaults();
    if (prefs.suspendedUntil !== undefined) {
      if (prefs.suspendedUntil > this.now()) prefs.suspended = true;
      else delete prefs.suspendedUntil;
    }
    return prefs;
  }

  revision(owner: string): number {
    return this.row(owner)?.revision ?? 0;
  }

  update(owner: string, patch: unknown, directInput?: string): void {
    const next = settingsPatch(patch);
    if (next.proactive === true && next.proactiveConsent === 'declined') throw Error(invalidSetting);
    this.mutate(owner, (prefs) => {
      if (next.focus || next.exclude) {
        const quote = directInput?.trim();
        const direct = quote && quote.length <= 160 ? preferenceDirective(quote) : undefined;
        const origins: PreferenceOrigin[] = [];
        for (const field of ['focus', 'exclude'] as const) {
          (next[field] ?? prefs[field]).forEach((topic, index) => {
            const prior = prefs[field].indexOf(topic);
            const source = prefs.preferenceOrigins?.find(item => item.field === field && item.index === prior);
            if (direct?.action === field && direct.topic === topic)
              origins.push({ field, index, at: this.now(), quote });
            else if (prior < 0) origins.push({ field, index, at: this.now() });
            else if (source) origins.push({ ...source, index });
          });
        }
        if (origins.length) prefs.preferenceOrigins = origins;
        else delete prefs.preferenceOrigins;
      }
      Object.assign(prefs, next);
      if (next.proactive === true) prefs.proactiveConsent = 'granted';
      if (prefs.proactiveConsent !== 'granted') prefs.proactive = false;
      checkQuiet(prefs);
    });
  }

  source(owner: string, kind: SourceKind, enabled: boolean, scope: string, watch?: boolean, workFiles?: boolean, replaced = false): void {
    if (!sources.includes(kind) || typeof enabled !== 'boolean' ||
        (watch !== undefined && typeof watch !== 'boolean') || (!enabled && watch) ||
        (workFiles !== undefined && (kind !== 'work' || typeof workFiles !== 'boolean' || (!enabled && workFiles))))
      throw Error('读取授权无效。');
    const normalized = checkedScope(kind, enabled, scope);
    this.mutate(owner, (prefs) => {
      const prior = prefs.grants[kind];
      const samePath = prior.enabled === enabled && prior.scope === normalized;
      const files = enabled && kind === 'work' && (workFiles ?? (samePath && prior.workFiles === true));
      const sameScope = !replaced && samePath && files === (prior.workFiles === true);
      const watched = enabled && (watch ?? (sameScope && prior.watch === true));
      if (sameScope && watched === (prior.watch === true)) return;
      const pausedLark = enabled && kind === 'lark' && prior.pausedLark?.filter(target =>
        normalized.split('\n').some(item => item.startsWith('oc_') === (target === 'chat')));
      prefs.grants[kind] = {
        ...(sameScope && prior.watchOnly && { watchOnly: prior.watchOnly }),
        ...(pausedLark && pausedLark.length && { pausedLark }),
        enabled, scope: normalized, updatedAt: Math.max(this.now(), prior.updatedAt + 1), ...(watched && { watch: true }), ...(files && { workFiles: true }),
      };
    });
  }

  watchObjects(owner: string, kind: SourceKind, scope: string, objects: string[]): void {
    this.mutate(owner, prefs => {
      const grant = prefs.grants[kind];
      if (!sources.includes(kind) || !grant?.enabled || grant.scope !== scope || !validWatchSelection(kind, scope, objects))
        throw Error('请在已授权的读取范围内选择主动关注的对象。');
      const current = watchedObjects(kind, grant);
      if (objects.length === current.length && objects.every(item => current.includes(item))) return;
      delete grant.pausedLark;
      if (objects.length) {
        grant.watch = true;
        grant.watchOnly = sourceObjects(kind, scope).filter(item => objects.includes(item));
      } else {
        delete grant.watch;
        delete grant.watchOnly;
      }
      grant.updatedAt = Math.max(this.now(), grant.updatedAt + 1);
    });
  }

  larkWatch(owner: string, target: LarkSource, paused: boolean): void {
    this.mutate(owner, prefs => {
      const grant = prefs.grants.lark;
      if (!grant.enabled || !grant.watch || typeof paused !== 'boolean' ||
          (target !== 'document' && target !== 'chat') ||
          !grant.scope.split('\n').some(item => item.startsWith('oc_') === (target === 'chat')))
        throw Error('请先授权指定的飞书范围并开启主动关注。');
      const pausedKinds = new Set(grant.pausedLark);
      if (pausedKinds.has(target) === paused) return;
      if (paused) pausedKinds.add(target);
      else pausedKinds.delete(target);
      if (pausedKinds.size) grant.pausedLark = [...pausedKinds];
      else delete grant.pausedLark;
      grant.updatedAt = Math.max(this.now(), grant.updatedAt + 1);
    });
  }

  model(owner: string, identity: string, allow: DataClass[]): void {
    if (typeof identity !== 'string' || !modelKey.test(identity)) throw Error(invalidModelGrant);
    const allowed = classList(allow);
    this.db.prepare('INSERT OR REPLACE INTO pi_model_enrollment VALUES (?,0)').run(identity);
    this.mutate(owner, (prefs) => {
      if (allowed.length) prefs.modelGrants[identity] = allowed;
      else delete prefs.modelGrants[identity];
    });
  }

  invalidateForms(owner: string) {
    const row = this.row(owner);
    this.write(owner, row?.revision ?? 0, row?.data ?? '{}');
  }

  clear(owner: string): void {
    this.write(owner, this.revision(owner), '{}');
  }
}

/** Bind grants to the configured request destination without serializing credentials or headers. */
export function modelIdentityForConfig(config: ModelDestination): string {
  try {
    if (!config.model) return '';
    const target = nativeBaseUrl(config);
    const proxy = normalizeModelProxy(config.modelProxy ?? '');
    const route = modelProxyBypasses(new URL(target).hostname) ? '' : proxy;
    return createHash('sha256').update(JSON.stringify([
      config.modelProfileId ?? 'environment', config.provider ?? defaultProvider,
      modelApi(config), target, config.model, route,
    ])).digest('hex');
  } catch {
    return '';
  }
}

function profileOption(host: PiHost, profile: Profile): ProfileOption | undefined {
  if (profile.locked || profile.unlocking) return;
  try {
    const config = host.config.model(profile.id);
    const target = nativeBaseUrl(config);
    if ((config.modelProfileId !== undefined && config.modelProfileId !== profile.id) ||
        config.model !== profile.model || modelApi(config) !== modelApi(profile) ||
        (config.provider ?? defaultProvider) !== (profile.provider ?? defaultProvider) ||
        target !== nativeBaseUrl(profile)) return;
    const identity = modelIdentityForConfig({ ...config, modelProfileId: profile.id });
    if (identity) return {
      id: profile.id, label: `${profile.model} · ${new URL(target).host}`, identity, active: profile.active,
    };
  } catch {
    // Key restoration or a changed profile may make a configured option unavailable.
  }
}

export function profiles(host: PiHost): ProfileOption[] {
  return host.config.get().profiles.flatMap((profile) => {
    const option = profileOption(host, profile);
    return option ? [option] : [];
  });
}

export function selectProfile(host: PiHost, profileId?: string): ProfileOption | undefined {
  if (profileId !== undefined && typeof profileId !== 'string') return;
  const profile = host.config.get().profiles.find((item) => profileId ? item.id === profileId : item.active);
  return profile && profileOption(host, profile);
}

export function modelIdentity(host: PiHost, profileId?: string): string {
  return selectProfile(host, profileId)?.identity ?? '';
}

export function permits(prefs: CompanionPrefs, identity: string, classes: readonly DataClass[]): boolean {
  if (typeof identity !== 'string' || !modelKey.test(identity) || !Array.isArray(classes) ||
      !Object.hasOwn(prefs.modelGrants, identity)) return false;
  const allowed = prefs.modelGrants[identity];
  return Array.isArray(allowed) && !!allowed.length && Array.from(classes).every((category) => allowed.includes(category));
}

export function shouldNotify(prefs: CompanionPrefs, priority: Priority, at: number, scene?: Scene): boolean {
  if (!prefs.proactive || !(priority === 'important' ? prefs.important : priority === 'urgent' && prefs.urgent))
    return false;
  const setting = scene && prefs.sceneReminders?.[scene];
  if (setting === 'none' || (setting === 'urgent' && priority !== 'urgent')) return false;
  const date = new Date(at);
  const minute = date.getHours() * 60 + date.getMinutes();
  if (!Number.isFinite(minute)) return false;
  const { quietStart, quietEnd } = prefs;
  if (quietStart === undefined || quietEnd === undefined) return true;
  if (quietStart < quietEnd) return minute < quietStart || minute >= quietEnd;
  return minute < quietStart && minute >= quietEnd;
}
