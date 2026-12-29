import { AccountServices } from './AccountServices';
import { SkillLibrary } from './SkillLibrary';
import { CapabilityLibrary } from './CapabilityLibrary';
import { ModeSettings } from './ModePicker';
import type { AgentMode } from '../mode-types';
import { displayName, providerLabel, readAliases } from './profile-labels';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { Action, Session, Settings } from '../shared';
import type { McpServerStatus } from '../../mcp/types';
import { agentFields } from '../agent-profiles';
import { AgentsSettings } from './AgentsSettings';
import { AssistantPluginsPanel } from './AssistantPluginsPanel';
import type { ToolOwner } from './assistant-tool-owner';
import { AssistantToolsStart, MacSearchEntry } from './MacSettingsEntry';
import { DoroMacSettings } from './DoroMacSettings';
import './assistant-settings.css';
import { BrowserSettings } from './BrowserSettings';
import { ExperimentsSettings } from './ExperimentsSettings';
import { AdvisorSettings } from './AdvisorSettings';
import { CaptureSettings } from './CaptureSettings';
import { StorageSettings } from './StorageSettings';
import { ArchivedSessions } from './ArchivedSessions';
import { ComposerKeySettings } from './ComposerKeySettings';
import { desktopPrefs, type DesktopPreferences } from '../preferences';
import { Icon, type IconName } from '../../renderer/Icons';
import './settings-panel.css';
import './settings-navigation.css';
import { macAnchor, macChoiceLabels, macSettings } from './mac-settings-search';
import { McpEditor } from './McpEditor';
import { ModelSettings } from './ModelSettings';
import { Appearance } from './Appearance';
import { Personalization } from './Personalization';
import { ShortcutSettings } from './ShortcutSettings';
import { bindingLabel, effectiveBindings, shortcutActions } from '../shortcuts';
import { commonLabels } from '../shortcut-conflicts';
import type { CompanionProps } from '../companion-contract';
import { CompanionSettings, QuickWakeShortcut, companionSettingsSections } from './CompanionSettings';
import { ApplicationBindings } from './WakeShortcut';
import { CompanionUnavailable } from './CompanionShell';
import { SuggestionSettings } from './SuggestionSettings';
import './settings-window.css';

type Props = {
  capabilities?: import('../capability-types').CapabilitySummary[];
  modes?: AgentMode[];
  defaultAgentMode?: string;
  settings: Settings;
  sessions: Session[];
  roleProjects?: string[];
  currentSession?: Session;
  onOpenSession: (id: string) => void;
  toolOwner?: ToolOwner;
  onOpenPersonal: () => void;
  onStartAgent: (id: string, workspace?: string) => void;
  onSkillDraft: (text: string) => Promise<void>;
  act: typeof window.friendPi.act;
  onClose: () => void;
  target?: SettingsTarget;
  companion?: CompanionProps;
  companionAvailable?: boolean;
  companionError?: string;
  onCompanionRetry?: () => void;
  modelRequest?: string;
};
export const sections = [
  ['偏好', '通用', 'settings'],
  ['偏好', '实验室', 'settings'],
  ['偏好', '顾问', 'plan'],
  ['偏好', '外观', 'appearance'],
  ['偏好', '个性化', 'single'],
  ['偏好', '输入与快捷键', 'keyboard'],
  ['偏好', '文件预览', 'file'],
  ['能力', 'Agents', 'agent'],
  ['能力', '技能', 'skills'],
  ['能力', 'MCP', 'swarm'],
  ['能力', '联网', 'globe'],
  ['能力', '浏览器', 'workbench'],
  ['能力', '助理工具', 'smart'],
  ['管理', '模型', 'context'],
  ['管理', '存储空间', 'folder'],
  ['归档', '已归档任务', 'archive'],
  ...companionSettingsSections,
] as const satisfies readonly (readonly [string, string, IconName])[];
type Section = (typeof sections)[number][1];
export type SettingsTarget = 'Skill' | 'model' | 'keys' | 'mcp' | { section: Section; anchor?: string };

type SearchResult = { section: Section; label: string; anchor?: string; terms?: string };
type SettingsVisit = { section: Section; anchor?: string; scroll: number };
type NavigationRow = { group: string; section: Section; label: string; icon: IconName; anchor?: string };
// Keep stored destinations and links independent of visible names. Additional desktop tools
// stay reachable after the four primary groups, including on installations without Personal.
const primaryNavigation: NavigationRow[] = [
  { group: '常用', section: '通用', label: '对话与输入', icon: 'chat' },
  { group: '常用', section: '外观', label: '外观', icon: 'appearance' },
  { group: '常用', section: '主动提醒', label: '提醒与免打扰', icon: 'schedule' },
  { group: '常用', section: '输入与快捷键', label: '快捷键', icon: 'keyboard' },
  { group: '个人助理', section: '主动工作', label: '主动工作', icon: 'smart' },
  { group: '个人助理', section: '应用与服务', label: '资料来源', icon: 'folder' },
  { group: '个人助理', section: '电脑感知', label: '电脑感知', icon: 'eye' },
  { group: '模型与工具', section: '模型', label: '模型设置', icon: 'smart' },
  { group: '模型与工具', section: '外部模型', label: '数据授权', icon: 'shield' },
  { group: '模型与工具', section: 'Agents', label: '协作角色', icon: 'agent' },
  { group: '模型与工具', section: 'MCP', label: 'MCP 工具', icon: 'swarm' },
  { group: '数据管理', section: '已归档任务', label: '归档会话', icon: 'archive' },
  { group: '数据管理', section: '存储空间', label: '存储空间', icon: 'workbench' },
  { group: '数据管理', section: '数据管理', label: '导出与迁移', icon: 'archive', anchor: '导出与迁移' },
  { group: '数据管理', section: '数据管理', label: '清除个人数据', icon: 'archive', anchor: '清除个人数据' },
];

export function settingsNavigation(available: readonly (typeof sections)[number][], accounts = false): NavigationRow[] {
  const primary = primaryNavigation.filter(row => available.some(([, section]) => section === row.section))
    .map(row=>accounts&&row.section==='模型'?{...row,label:'模型服务'}:row);
  return primary.concat(available.filter(([, name]) => !primary.some(row => row.section === name))
    .map(([, section, icon]) => ({ group: '更多设置', section, label: section, icon })));
}

function NavigationIcon({ item }: { item: NavigationRow }) {
  const paths: Partial<Record<string, string>> = {
    '提醒与免打扰': 'M5 16h14l-1.6-2.8V10a5.4 5.4 0 0 0-10.8 0v3.2L5 16ZM10 19a2.5 2.5 0 0 0 4 0M12 3v1',
    'MCP 工具': 'm8 11-2 2a4 4 0 0 0 5.7 5.7l2-2M10.3 7.3l2-2A4 4 0 0 1 18 11l-2 2M9 15l6-6',
    '清除个人数据': 'M4 6h16M9 6V3h6v3m-9 0 1 14h10l1-14M10 10v6m4-6v6',
    '导出与迁移': 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  };
  const path = paths[item.label];
  return path ? <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true"
    stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d={path} />
  </svg> : <Icon name={item.icon} size={17} />;
}

export function suggestionQuery(query: string) {
  return ['建议', '下一句', '下一步', '下一句建议', '下一步建议', '下一步卡片', '下一步建议卡片'].includes(query.trim());
}
// Window lifetime only; never retain user-entered queries or dynamic resource names.
let recentSettings: SearchResult[] = [];
const RECENT_LIMIT = 8;
// Back/forward stack is capped so a long settings session cannot grow it without bound.
const HISTORY_LIMIT = 60;

export const searchableFields: SearchResult[] = [
  { section: '主动工作', label: '每月总预算', terms: '主动服务 主动工作 模型 额度 百万 token 预算 已用 剩余 用量 重置' },
  { section: '主动提醒', label: '免打扰', terms: '通知 重要 紧急 已读' },
  { section: '应用与服务', label: '服务授权', terms: '飞书 本地文件 浏览器 系统日历 电子邮件 Work' },
  { section: '电脑感知', label: '应用与视觉权限', anchor: '主动感知', terms: '窗口 屏幕 允许 禁止 暂停 选区 主动感知 预览' },
  { section: '电脑感知', label: '感知记录', anchor: '感知记录', terms: '历史 来源' },
  { section: '外部模型', label: '模型与数据', anchor: '当前数据范围', terms: '使用范围 授权 对话与附件 记忆与画像 应用信息 电脑感知 视觉资料 五类数据' },
  { section: '数据管理', label: '导出与迁移', anchor: '导出与迁移', terms: '数据导出 备份 恢复 副本' },
  { section: '数据管理', label: '清除个人数据', anchor: '清除个人数据', terms: '定向删除 删除 清空 记忆 规则' },
  { section: '快捷键与后台', label: '全局唤起', anchor: '全局快捷键', terms: '悬浮窗 录入 全局快捷键' },
  { section: '快捷键与后台', label: '登录时自动启动', terms: '菜单栏 登录开机 自启动' },
  {
    section: '存储空间',
    label: '存储详情',
    terms: '占用 缓存 我的文件 对话记录 查看对话 归档 文件夹 磁盘 重新统计',
  },
  { section: '通用', label: '图片缓存', terms: '粘贴图片 历史截图 缓存 清理' },
  { section: '助理工具', label: '插件', terms: '个人助理 助理插件 添加技能 添加 MCP' },
  ...macSettings,
  { section: '浏览器', label: '允许应用操作内置浏览器', terms: 'Agent 访问网页 权限' },
  { section: '浏览器', label: '公共链接打开方式', terms: '默认浏览器 系统浏览器 网页 工作台' },
  {
    section: '浏览器',
    label: '清除浏览数据',
    anchor: '清除浏览数据',
    terms: '临时浏览数据 缓存 Cookie cookie cookies 清除 清理',
  },
  { section: '已归档任务', label: '搜索已归档任务', terms: '恢复会话 恢复任务 已归档会话' },
  { section: '通用', label: '模式', terms: '编程开发 日常工作 技术 细节' },
  { section: '通用', label: '开机自启动', terms: '登录 自动打开' },
  { section: '通用', label: '显示在菜单栏', terms: '托盘 后台 快速打开' },
  { section: '通用', label: '保持唤醒', terms: '电源 休眠 睡眠 定时' },
  { section: '通用', label: '启动时打开', terms: '上次会话 个人助理 新建任务 首页' },
  { section: '通用', label: '恢复工作台', terms: '启动 文件 标签页 目录' },
  { section: '模型', label: '压缩模型', terms: '模型设置 高级设置 跟随主模型 模型回退 compression' },
  { section: '模型', label: '自动压缩阈值', terms: '模型设置 高级设置 Auto 自定义 上下文压缩 提前自动压缩 compaction threshold' },
  { section: '模型', label: '手动压缩', terms: '模型设置 高级设置 上下文溢出保护' },
  {
    section: 'Agents',
    label: '会话模式',
    terms: '新任务默认 标准 聊天 极简 PTC 程序化工具 调用 自定义',
  },
  { section: '实验室', label: '生成式 UI', terms: 'generative UI interactive chart 交互 图表 界面' },
  { section: '实验室', label: '启用助理协作', terms: '个人助理 我的助理 Bunny 助理协作 后台整理 定时任务' },
  { section: '通用', label: '倒计时后自动代答', terms: '提问设置 手动回答 自动回答 等待时间 等待秒数' },
  { section: '通用', label: '下一步建议卡片', terms: '建议 推荐 下一步卡片' },
  { section: '通用', label: '下一句建议', terms: '建议 推荐' },
  { section: '通用', label: '关闭主窗口后继续在后台运行', terms: '关窗 关闭窗口 后台运行 退出 菜单栏' },
  { section: '顾问', label: '启用顾问', anchor: '顾问', terms: '顾问开关 Beta advisor 顾问与默认模型' },
  { section: '顾问', label: '默认顾问模型', terms: '顾问与默认模型 无 配置 连接不可用 缺失 新建普通对话' },
  {
    section: '顾问',
    label: '顾问介入方式',
    terms: '介入方式与超时 主模型按需调用 按步数定期审阅 按时间定期审阅',
  },
  { section: '顾问', label: '审阅间隔步数', terms: '按步数定期审阅 执行步数' },
  { section: '顾问', label: '审阅间隔秒数', terms: '按时间定期审阅 时间间隔 秒' },
  { section: '顾问', label: '单次咨询超时', terms: '介入方式与超时 等待时间 秒' },
  { section: '通用', label: '额度重置后自动继续', terms: 'quota reset auto resume 自动恢复 配额 限额' },
  { section: '通用', label: '默认展开执行过程', terms: '工具 调用' },
  { section: '通用', label: '子 Agent 并发上限', terms: '任务' },
  { section: '通用', label: '子 Agent 委派层数', terms: '子任务 递归 分工 深度 SubAgent' },
  { section: '通用', label: '共享任务板', terms: '团队 依赖 认领 协作 Team' },
  { section: '通用', label: '普通会话默认权限', terms: '审批 授权' },
  { section: '通用', label: '按任务分组' },
  { section: '通用', label: 'Friend', terms: '关于 版本' },
  { section: '外观', label: '主题', terms: '轻透蓝 松间 鸢尾 夜航 试用 还原' },
  { section: '外观', label: '正文字号', terms: '文字大小 阅读字号' },
  { section: '外观', label: '行高', terms: '行距 文字与行距' },
  { section: '外观', label: '主题模式', terms: '明暗 浅色 深色 系统' },
  { section: '外观', label: '配色风格', terms: '日间 夜间 纸白 石墨 燕麦 暖灰 薄荷 松绿 清透蓝 深海蓝 自定义 恢复推荐配色' },
  { section: '外观', label: 'UI 字号' },
  { section: '外观', label: 'UI 字体', terms: '正文字体 系统字体 Avenir Charter 衬线 跟随主题' },
  {
    section: '外观',
    label: '代码字体',
    terms: '等宽字体 终端 字体 Menlo Monaco Courier JetBrains Mono 跟随主题',
  },
  { section: '外观', label: '代码字号' },
  { section: '外观', label: '对话宽度' },
  { section: '外观', label: '强调色', terms: '配色' },
  { section: '外观', label: '前景色', terms: '正文 颜色 配色' },
  { section: '外观', label: '背景色', terms: '颜色 配色' },
  { section: '外观', label: '壁纸', terms: '高级设置 桌面 背景图片 构图 自定义 墙纸' },
  { section: '外观', label: '页面对比度', terms: '明暗 对比度 描边' },
  { section: '外观', label: '主题导入', terms: '导入主题' },
  { section: '外观', label: '主题复制', terms: '复制主题 导出' },
  { section: '外观', label: '恢复默认外观', terms: '重置主题 还原配色' },
  { section: '个性化', label: '自定义指令', terms: '风格' },
  { section: '个性化', label: '关于你', terms: '背景 关注偏好 重点关注 排除 停止推荐 不推荐' },
  { section: '个性化', label: '记忆', terms: '文字记忆 自动整理 偏好 查看 修改' },
  { section: '输入与快捷键', label: '搜索快捷键', terms: '录入 键盘 冲突 查键位 仅看自定义 仅看未绑定' },
  { section: '输入与快捷键', label: '输入偏好', anchor: '启用应用快捷键', terms: '输入框设置' },
  { section: '输入与快捷键', label: '发送快捷键', terms: 'Enter 发送消息' },
  { section: '输入与快捷键', label: '换行快捷键', terms: 'Shift Enter' },
  { section: '输入与快捷键', label: '临时切换跟进方式', terms: '反向发送 快捷键 Command Shift Enter' },
  { section: '输入与快捷键', label: '启用应用快捷键', terms: '启用 停用 关闭 键盘 快捷键' },
  { section: '输入与快捷键', label: '重置所有快捷键', terms: '恢复 默认 清除' },
  {
    section: '输入与快捷键',
    label: '清除所有快捷键',
    terms: '清空 解绑 移除 全部 键盘 快捷键 撤销 未绑定',
  },
  { section: '输入与快捷键', label: '跟进消息行为', terms: '纠偏 引导命令 排队命令 立即发送 Enter' },
  { section: '输入与快捷键', label: '输入框使用纯文本模式', terms: 'Markdown 排版 预览 消息 链接' },
  { section: '输入与快捷键', label: '转至新会话继续 (/handoff)', terms: 'handoff 转交 继续 新会话' },
  { section: '输入与快捷键', label: '显示上下文占用', terms: 'tokens' },
  { section: '输入与快捷键', label: '显示会话用量', terms: 'tokens' },
  { section: '文件预览', label: '在新标签页打开文件', terms: '固定 复用' },
  { section: '文件预览', label: '文件预览自动换行', terms: '源码' },
  { section: '文件预览', label: 'Markdown 默认排版阅读', terms: '源码' },
  { section: '技能', label: '创建新能力', terms: '在对话中创建 技能 我的能力' },
  { section: '技能', label: '安装本地技能', anchor: '安装 Skill', terms: '选择 SKILL.md 安装 Skill' },
  { section: 'Agents', label: '职责与范围', terms: '协作角色 智能体 适用项目 角色指令 添加角色' },
  { section: 'MCP', label: '本机服务', terms: '添加 MCP 工具 服务 配置本机 启动方式 命令 参数 本地 stdio' },
  { section: 'MCP', label: '远程服务', terms: '添加 MCP 工具 服务 配置远程 服务地址 HTTP' },
  { section: 'MCP', label: '导入配置', terms: '导入 MCP' },
  { section: 'MCP', label: '完整 MCP JSON 配置', terms: '高级设置 替换全局配置' },
  { section: '联网', label: '搜索服务', terms: 'DuckDuckGo Tavily Brave' },
  { section: '联网', label: 'API Key', anchor: '搜索服务', terms: '密钥' },
  { section: '联网', label: '学术检索', terms: '论文 academic_search arXiv Crossref 学术 检索' },
  {
    section: '模型',
    label: '模型供应商',
    terms: '模型设置 模型服务 检查连接 管理数据授权 核对权限 接口地址 推理 思考模式 密钥 恢复连接 API Key 测试连接 模型连通性 协议 上下文 tokens',
  },
];

export function shortcutFields(prefs: DesktopPreferences) {
  return shortcutActions
    .filter((action) => prefs.assistantEnabled || action.id !== 'assistant')
    .map(
      (action): SearchResult => ({
        section: '输入与快捷键',
        label: commonLabels[action.id] ?? action.label,
        anchor: action.label,
        terms: [
          action.label,
          action.hint,
          action.group,
          ...effectiveBindings(action.id, prefs.shortcuts).flatMap((binding) => [
            bindingLabel(binding),
            bindingLabel(binding).split('').join(' '),
            binding,
          ]),
        ].join(' '),
      }),
    );
}

function Field({ name, hint, children }: { name: string; hint?: string; children: ReactNode }) {
  return (
    <label className="pref-row" data-pref-anchor={name}>
      <span>
        {name}
        {hint && <small>{hint}</small>}
      </span>
      {children}
    </label>
  );
}
function Group({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="pref-block">
      <div className="pref-block-head">
        <h2>{title}</h2>
        {action}
      </div>
      <div className="pref-block-rows">{children}</div>
    </section>
  );
}
const providers: { id: string; name: string }[] = [
  { id: 'duckduckgo', name: 'DuckDuckGo（无需密钥）' },
  { id: 'tavily', name: 'Tavily' },
  { id: 'brave', name: 'Brave Search' },
];

export function SettingsPanel({
  modes,
  capabilities,
  defaultAgentMode,
  settings,
  act,
  onClose,
  target,
  sessions,
  roleProjects,
  currentSession,
  onOpenSession,
  toolOwner: owner,
  onOpenPersonal,
  onStartAgent,
  onSkillDraft,
  companion,
  companionAvailable,
  companionError,
  onCompanionRetry,
  modelRequest,
}: Props) {
  const [localTools, setLocalTools] = useState(
    typeof target === 'object' && target.section === '助理工具' && macAnchor(target.anchor),
  );
  const [macLabels, setMacLabels] = useState<Record<string, string>>({});
  const navItems = useRef<HTMLDivElement>(null);
  const macRevision = useRef(0);
  const [section, go] = useState<Section>(
    typeof target === 'object'
      ? target.section
      : target === 'Skill'
        ? '技能'
        : target === 'mcp'
          ? 'MCP'
          : target === 'model'
            ? '模型'
            : target === 'keys'
              ? '输入与快捷键'
              : '通用',
  );
  const companionSection = companionSettingsSections.find(([, name]) => name === section)?.[1];
  const navSections = companionAvailable ? sections : sections.filter(([, name]) =>
    !companionSettingsSections.some(([, companionName]) => name === companionName));
  const navigation = settingsNavigation(navSections,!!settings.modelAccounts);
  const [query, setQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [recentOpen, setRecentOpen] = useState(false);
  const [recent, setRecent] = useState<SearchResult[]>(() => recentSettings);
  const history = useRef<SettingsVisit[]>([
    { section, anchor: typeof target === 'object' ? target.anchor : undefined, scroll: 0 },
  ]);
  const historyIndex = useRef(0);
  // Render trigger only: the history buttons read the refs, so any state bump refreshes them.
  const [, refreshHistory] = useState(0);
  const main = useRef<HTMLDivElement>(null);
  const [savingPatch, setSavingPatch] = useState<Partial<DesktopPreferences>>({});
  const prefs = { ...desktopPrefs(settings), ...savingPatch };
  const search = useRef<HTMLInputElement>(null);
  // True while a pointer press started inside the nav, so the search blur keeps 最近访问 open.
  const navPointer = useRef(false);
  // True while the panel itself moves focus into the search box, so 最近访问 stays closed.
  const quietFocus = useRef(false);
  const resultsRef = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(0);
  const [destination, setDestination] = useState<{ anchor: string; serial: number } | undefined>(
    typeof target === 'object' && target.anchor ? { anchor: target.anchor, serial: 1 } : undefined,
  );
  const normalizedQuery = query.trim().toLowerCase();
  const directSuggestions = suggestionQuery(query);
  const listSearch = !!normalizedQuery && !directSuggestions;
  const displaySection = directSuggestions ? '通用' : section;
  const activeRow = navigation.find(row => row.section === displaySection && row.anchor === destination?.anchor)
    ?? navigation.find(row => row.section === displaySection);
  const [provider, setProvider] = useState(settings.webProvider);
  const [webKey, setWebKey] = useState('');
  const [mcpStatus, setMcpStatus] = useState<McpServerStatus[]>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [login, setLogin] = useState<Awaited<ReturnType<typeof window.friendPi.loginItem>>>();
  useEffect(() => {
    if (section !== '通用') return;
    let mounted = true;
    const read = () => {
      void window.friendPi
        .loginItem()
        .then((value) => {
          if (mounted) setLogin(value);
        })
        .catch(() => {
          if (mounted) setNotice({ text: '无法读取系统登录项。', error: true });
        });
    };
    read();
    window.addEventListener('focus', read);
    return () => {
      mounted = false;
      window.removeEventListener('focus', read);
    };
  }, [section]);

  async function toggleLogin(enabled: boolean) {
    setBusy(true);
    setNotice(undefined);
    try {
      setLogin(await window.friendPi.loginItem(enabled));
    } catch {
      setNotice({ text: '系统未能更改登录项，请在 macOS 的「登录项与扩展」中检查。', error: true });
    } finally {
      setBusy(false);
    }
  }
  function openSystem(section: 'login') {
    void window.friendPi
      .systemSettings(section)
      .catch(() => setNotice({ text: '请在 macOS 系统设置中查看此项。', error: true }));
  }

  useEffect(() => {
    setProvider(settings.webProvider);
    setWebKey('');
  }, [settings.webProvider]);

  async function perform(action: Action, complete?: (result: Awaited<ReturnType<typeof act>>) => void) {
    if (busy) return false;
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await act(action);
      if (result.message && action.type !== 'settings') setNotice({ text: result.message });
      complete?.(result);
      return true;
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
          : '设置操作失败，请重试';
      setNotice({ text: message, error: true });
      return false;
    } finally {
      setBusy(false);
    }
  }

  function saveWeb(event: FormEvent) {
    event.preventDefault();
    void perform({ type: 'web', provider, apiKey: webKey.trim() || undefined }, () => setWebKey(''));
  }

  const installedSkills = settings.skillLibrary?.map(skill => skill.name) ?? settings.resources?.skills ?? [];
  const mcpServers = settings.resources?.servers ?? [];

  const change = async (patch: Partial<DesktopPreferences>) => {
    if (busy) return false;
    setSavingPatch(patch);
    try {
      return await perform({ type: 'settings', patch: { desktop: patch } });
    } finally {
      setSavingPatch({});
    }
  };
  const switcher = (
    key:
      | 'expandTools'
      | 'autoResumeQuota'
      | 'restoreWorkbench'
      | 'keepAwake'
      | 'keepAlive'
      | 'menuBar'
      | 'showContext'
      | 'showUsage'
      | 'wrapFiles'
      | 'separateFiles'
      | 'markdownPreview'
      | 'teamEnabled'
      | 'groupChildren'
      | 'plainTextInput'
      | 'handoffEnabled'
      | 'academicSearch',
    name: string,
    hint: string,
  ) => (
    <Field name={name} hint={hint}>
      <input
        type="checkbox"
        role="switch"
        aria-label={name}
        className="pref-switch"
        checked={prefs[key]}
        disabled={busy}
        onChange={(e) => change({ [key]: e.target.checked })}
      />
    </Field>
  );
  function showVisit(visit: SettingsVisit, restore = false) {
    if (visit.section !== section) {
      main.current?.scrollTo(0, 0);
      setWebKey('');
      setNotice(undefined);
    }
    if (visit.section === '助理工具') setLocalTools(macAnchor(visit.anchor));
    go(visit.section);
    setDestination((previous) =>
      visit.anchor && (!restore || visit.section === '助理工具' || visit.section === '数据管理')
        ? { anchor: visit.anchor, serial: (previous?.serial ?? 0) + 1 }
        : undefined,
    );
    if ((restore && visit.section !== '数据管理') || !visit.anchor) {
      requestAnimationFrame(() => main.current?.scrollTo(0, restore ? visit.scroll : 0));
    }
  }

  function navigate(name: Section, anchor?: string) {
    setQuery('');
    setRecentOpen(false);
    // Navigating collapses 最近访问; focusing the search box again reopens it.
    setSearchFocused(false);
    const current = history.current[historyIndex.current];
    if (current) current.scroll = main.current?.scrollTop ?? 0;
    if (current?.section !== name || current?.anchor !== anchor) {
      const stack = [
        ...history.current.slice(0, historyIndex.current + 1),
        { section: name, anchor, scroll: 0 },
      ];
      history.current = stack.slice(-HISTORY_LIMIT);
      historyIndex.current = history.current.length - 1;
      refreshHistory((value) => value + 1);
    }
    showVisit({ section: name, anchor, scroll: 0 });
    // Dynamic anchors (models, skills, servers) never match, so they stay out of recents.
    const safeItem = anchor
      ? (searchableFields.find((item) => item.section === name && item.anchor === anchor) ??
        searchableFields.find((item) => item.section === name && !item.anchor && item.label === anchor))
      : undefined;
    const safeSection: SearchResult | undefined = !anchor ? { section: name, label: name } : undefined;
    const item = safeItem ?? safeSection;
    if (item) {
      const clean = { section: item.section, label: item.label, anchor: item.anchor };
      recentSettings = [
        clean,
        ...recentSettings.filter(
          (entry) =>
            entry.section !== clean.section || entry.label !== clean.label || entry.anchor !== clean.anchor,
        ),
      ].slice(0, RECENT_LIMIT);
      setRecent(recentSettings);
    }
  }

  function moveHistory(direction: -1 | 1) {
    setQuery('');
    setRecentOpen(false);
    const stack = history.current;
    const current = stack[historyIndex.current];
    const next = historyIndex.current + direction;
    if (!current || next < 0 || next >= stack.length) return;
    current.scroll = main.current?.scrollTop ?? 0;
    historyIndex.current = next;
    refreshHistory((value) => value + 1);
    showVisit(stack[next], true);
  }

  // Focus the box without popping 最近访问 open; only a click or an explicit refocus opens it.
  function focusSearchQuietly() {
    const field = search.current;
    if (!field || document.activeElement === field) return;
    quietFocus.current = true;
    field.focus();
  }

  function clearSearch() {
    setQuery('');
    setSelected(0);
    setSearchFocused(true);
    // Esc clears the query only: 最近访问 must stay closed so a second Esc leaves settings.
    setRecentOpen(false);
    focusSearchQuietly();
  }

  useEffect(() => {
    focusSearchQuietly();
  }, []);

  useEffect(() => {
    if (!destination) return;
    let observer: MutationObserver | undefined;
    let highlighted: HTMLElement | undefined;
    let cancelled = false;
    const locate = () => {
      const anchors = Array.from(main.current?.querySelectorAll<HTMLElement>('[data-pref-anchor]') ?? []);
      if (section === '外观') {
        const group = anchors.find(item => item.dataset.prefAnchor === destination.anchor)
          ?.closest<HTMLDetailsElement>('details.appearance-group');
        if (group) group.open = true;
      }
      const findAnchor = (anchor: string) =>
        anchors.find((element) => element.dataset.prefAnchor === anchor && element.getClientRects().length);
      return (
        findAnchor(destination.anchor) ??
        (section === '顾问' && ['审阅间隔步数', '审阅间隔秒数'].includes(destination.anchor)
          ? findAnchor('顾问介入方式')
          : undefined)
      );
    };
    const reveal = (item: HTMLElement) => {
      const mac = section === '助理工具' && macAnchor(destination.anchor);
      if (section === '数据管理' || (mac && ['电脑操作', '本机 Mac'].includes(destination.anchor))) {
        main.current?.scrollTo(0, 0);
        return;
      }
      item.scrollIntoView({ block: mac ? 'nearest' : 'center', behavior: mac || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
      item.classList.remove('pref-search-highlight');
      void item.offsetWidth;
      item.classList.add('pref-search-highlight');
      highlighted = item;
    };
    const frame = requestAnimationFrame(() => {
      const item = locate();
      if (item) {
        reveal(item);
        return;
      }
      const root = main.current;
      if (!root || cancelled) return;
      // Browser settings anchors mount after async data loads; stop on the first match.
      observer = new MutationObserver(() => {
        if (cancelled) return;
        const target = locate();
        if (!target) return;
        observer?.disconnect();
        observer = undefined;
        reveal(target);
      });
      observer.observe(root, { childList: true, subtree: true });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      highlighted?.classList.remove('pref-search-highlight');
    };
  }, [section, destination]);

  useEffect(() => {
    resultsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const aliases = readAliases();
  const itemResults: SearchResult[] = [
    ...searchableFields.filter((item) => login !== 'unsupported' || item.label !== '开机自启动'),
    ...shortcutFields(prefs),
    ...agentFields(settings),
    ...settings.profiles.map(
      (profile): SearchResult => ({
        section: '模型',
        label: displayName(profile, aliases),
        anchor: `model-${profile.id}`,
        terms: [
          profile.baseUrl,
          profile.provider,
          providerLabel(profile),
          profile.model,
          profile.active && '默认模型',
          profile.status === 'failed' && '检测失败',
        ]
          .filter(Boolean)
          .join(' '),
      }),
    ),
    ...installedSkills.map(
      (name): SearchResult => ({ section: '技能', label: name, anchor: `skill-${name}` }),
    ),
    ...mcpServers.map((name): SearchResult => ({ section: 'MCP', label: name, anchor: `mcp-${name}` })),
  ];
  const matches = (value: string) => value.toLowerCase().includes(normalizedQuery);
  const visibleSections = [...new Set(navigation.map(row => row.section))];
  const results: SearchResult[] = listSearch
    ? [
        ...itemResults.filter((item) => matches(item.label + ' ' + (item.terms ?? ''))),
        ...navigation.filter(row => (matches(row.section) || matches(row.label)) &&
          !itemResults.some(item => item.section === row.section && item.label === row.label))
          .map(({ section, label, anchor }) => ({ section, label, anchor })),
      ]
    : [];
  const showingRecent = !normalizedQuery && searchFocused && recentOpen && recent.length > 0;
  const orderedResults = listSearch
    ? visibleSections.flatMap(name => results.filter(result => result.section === name))
    : showingRecent
      ? recent.filter(item => visibleSections.includes(item.section))
      : [];

  function selectResult(result: SearchResult) {
    const page = navigation.find(row => row.section === result.section && row.label === result.label);
    navigate(result.section, result.anchor ?? (page || result.label === result.section ? undefined : result.label));
    if (!normalizedQuery) setRecentOpen(false);
  }

  function macSettingsPage(perceptionOnly: boolean) {
    if (!prefs.assistantEnabled || !owner) return null;
    return <DoroMacSettings key={owner.id} ownerId={owner.id} perceptionOnly={perceptionOnly}
      onOpenSources={() => navigate('应用与服务')}
      onOpenModel={companionAvailable ? () => navigate('外部模型', '当前数据范围') : undefined}
      onOpenSystem={() => navigate('助理工具', '系统权限')}
      searchAnchor={destination?.anchor} searchSerial={destination?.serial}
      onStateChange={(state) => {
        macRevision.current++;
        setMacLabels(macChoiceLabels(state));
      }} />;
  }

  const macOwner = prefs.assistantEnabled && orderedResults.some((item) =>
    item.section === '助理工具' && macAnchor(item.anchor),
  ) ? owner?.id : undefined;
  useEffect(() => {
    setMacLabels({});
    if (!macOwner) return;
    const revision = ++macRevision.current;
    // Search reads the settings snapshot only. It never installs or requests access.
    void window.friendPi.doroMac({ ownerId: macOwner, action: 'read' }).then((state) => {
      if (macRevision.current === revision) setMacLabels(macChoiceLabels(state));
    }).catch(() => {});
    return () => { macRevision.current++; };
  }, [macOwner]);

  useEffect(() => {
    const nav = navItems.current;
    if (!nav) return;
    const align = () => {
      const active = nav.querySelector<HTMLElement>('[aria-current=page]');
      if (!active || !nav.clientHeight) return;
      const top = nav.getBoundingClientRect().top;
      const rowTop = (row: HTMLElement) => Math.round(row.getBoundingClientRect().top - top + nav.scrollTop);
      const start = rowTop(active);
      const end = start + active.offsetHeight;
      let offset = Math.max(0, Math.min(start, Math.max(nav.scrollTop, end - nav.clientHeight)));
      const rows = Array.from(nav.querySelectorAll<HTMLElement>('.pref-group, button'));
      const clipped = rows.find((row) => rowTop(row) < offset && rowTop(row) + row.offsetHeight > offset);
      if (clipped) offset = rowTop(clipped) + clipped.offsetHeight;
      nav.scrollTop = offset;
    };
    const observer = new ResizeObserver(align);
    observer.observe(nav);
    align();
    return () => observer.disconnect();
  }, [section, normalizedQuery, showingRecent]);

  // Shared between 通用 and the dedicated pages so both render the same controls from one source.
  const inputBoxFields = (
    <>
      <ComposerKeySettings
        settings={settings}
        disabled={busy}
        save={composerKeys => void change({ composerKeys, sendKey: composerKeys.send === 'modEnter' ? 'modEnter' : 'enter' })}
        choose={defaultMode => void perform({ type: 'settings', patch: { defaultMode } })}
      />
      {switcher(
        'plainTextInput',
        '输入框使用纯文本模式',
        '开启后，你的草稿和已发送消息保留 Markdown 原文，普通网页链接仍可点击。',
      )}
      {switcher(
        'handoffEnabled',
        '转至新会话继续 (/handoff)',
        '允许通过 /handoff 将当前会话上下文转至一个新会话继续。',
      )}
      {switcher('showContext', '显示上下文占用', '外圈显示最近一次有效主请求占会话配置窗口的比例。环心显示当前分支同一主模型和服务的缓存命中率，按已报告的输入量加权。')}
      {switcher('showUsage', '显示会话用量', '显示轮次、步数、生成速度、累计 Token 与缓存命中率。')}
    </>
  );
  const filePreviewFields = (
    <>
      {switcher(
        'separateFiles',
        '在新标签页打开文件',
        '关闭后复用未固定的文件标签。右键点击文件标签可固定。',
      )}
      {switcher('wrapFiles', '文件预览自动换行', '关闭后可横向滚动查看源码。')}
      {switcher('markdownPreview', 'Markdown 默认排版阅读', '关闭后默认显示源码，仍可在预览中切换。')}
    </>
  );

  const resultList = listSearch || showingRecent ? (
    <div
      className="pref-items pref-results"
      role="listbox"
      aria-label={showingRecent ? '最近访问的设置' : '搜索结果'}
      id="pref-search-results"
      ref={resultsRef}
    >
      {showingRecent && <div className="pref-group">最近访问</div>}
      {!orderedResults.length && (
        <p className="pi-settings-hint" role="status">
          没有找到相关设置，试试「建议」「预算」或「压缩」。
        </p>
      )}
      {orderedResults.map((result, i) => (
        <div key={`${result.section}-${result.label}-${i}`}>
          {!showingRecent && (result.section !== orderedResults[i - 1]?.section ||
            (result.section === '助理工具' && macAnchor(result.anchor) !== macAnchor(orderedResults[i - 1]?.anchor))) && (
            <div className="pref-group">{navigation.find(row => row.section === result.section)?.label ?? result.section}{result.section === '助理工具' && macAnchor(result.anchor) && ' / 本机 Mac'}</div>
          )}
          <button
            id={`pref-search-result-${i}`}
            role="option"
            aria-selected={i === selected}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setSelected(i);
              selectResult(result);
              focusSearchQuietly();
            }}
            tabIndex={-1}
            className="pref-result"
            data-mac={result.section === '助理工具' && macAnchor(result.anchor) || undefined}
            data-located={section === '助理工具' && result.anchor === destination?.anchor && !!result.anchor || undefined}
            aria-label={result.section === '助理工具' ? result.label : undefined}
          >
            {result.section === '助理工具' && macAnchor(result.anchor) ? (
              <MacSearchEntry label={result.label} status={macLabels[result.label]} />
            ) : normalizedQuery && matches(result.label) ? (
              <span>
                {result.label.slice(0, result.label.toLowerCase().indexOf(normalizedQuery))}
                <mark>
                  {result.label.slice(
                    result.label.toLowerCase().indexOf(normalizedQuery),
                    result.label.toLowerCase().indexOf(normalizedQuery) + normalizedQuery.length,
                  )}
                </mark>
                {result.label.slice(
                  result.label.toLowerCase().indexOf(normalizedQuery) + normalizedQuery.length,
                )}
              </span>
            ) : (
              <span>
                {result.label}
                {showingRecent && result.label !== result.section && <small> · {navigation.find(row => row.section === result.section)?.label ?? result.section}{result.section === '助理工具' && macAnchor(result.anchor) && ' / 本机 Mac'}</small>}
              </span>
            )}
          </button>
        </div>
      ))}
    </div>
  ) : null;

  return (
    <ApplicationBindings.Provider value={prefs.shortcuts}>
    <div className="pref-modal-layer">
    <div
      className="pi-preferences" role="dialog" aria-modal="true" aria-label="设置"
      onKeyDown={(e) => {
        if (
          e.altKey &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.shiftKey &&
          (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
        ) {
          e.preventDefault();
          e.stopPropagation();
          moveHistory(e.key === 'ArrowLeft' ? -1 : 1);
        } else if (e.key === 'Escape' && showingRecent && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          setRecentOpen(false);
        } else if (e.key === 'Escape' && query && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          clearSearch();
        }
      }}
    >
      <nav
        className="pref-nav"
        aria-label="设置导航"
        onMouseDown={() => {
          navPointer.current = true;
        }}
      >
        <div className="pref-nav-heading">
        <h2>设置</h2>
        {history.current.length > 1 && <div className="pref-history" aria-label="设置页历史">
          <button
            type="button"
            aria-label="设置后退"
            title="设置后退（Alt + ←）"
            disabled={historyIndex.current === 0}
            onClick={() => moveHistory(-1)}
          >
            ←
          </button>
          <button
            type="button"
            aria-label="设置前进"
            title="设置前进（Alt + →）"
            disabled={historyIndex.current === history.current.length - 1}
            onClick={() => moveHistory(1)}
          >
            →
          </button>
        </div>}
        </div>
        <div className="pi-settings-search">
          <Icon name="search" size={16} />
          <input
            ref={search}
            type="search"
            placeholder="搜索设置"
            value={query}
            aria-label="搜索设置"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={listSearch || showingRecent}
            aria-controls={listSearch || showingRecent ? 'pref-search-results' : undefined}
            aria-activedescendant={orderedResults[selected] ? `pref-search-result-${selected}` : undefined}
            onFocus={() => {
              navPointer.current = false;
              setSearchFocused(true);
              // Auto-focus on open (and Esc clearing) stays quiet; an explicit refocus opens 最近访问.
              if (quietFocus.current) {
                quietFocus.current = false;
                return;
              }
              setRecentOpen(true);
            }}
            onClick={() => {
              // Clicking an already focused empty box is an explicit request for 最近访问.
              setSearchFocused(true);
              setRecentOpen(true);
            }}
            onBlur={(e) => {
              const fromNav = navPointer.current;
              navPointer.current = false;
              const next = e.relatedTarget as Element | null;
              // 点在导航区时先保留最近访问，否则列表收起会推走目标、吞掉这一次点击。
              if (fromNav || next?.closest('.pref-nav')) return;
              setSearchFocused(false);
            }}
            onChange={(e) => {
              setRecentOpen(true);
              setQuery(e.target.value);
              setSelected(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229 || !orderedResults.length) return;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const direction = e.key === 'ArrowDown' ? 1 : -1;
                setSelected(
                  (current) => (current + direction + orderedResults.length) % orderedResults.length,
                );
              } else if (e.key === 'Enter') {
                e.preventDefault();
                const result = orderedResults[selected] ?? orderedResults[0];
                selectResult(result);
              }
            }}
          />
          {query && (
            <button className="pref-search-clear" aria-label="清除搜索" onClick={clearSearch}>
              ×
            </button>
          )}
        </div>
        {showingRecent && resultList}
        <div className="pref-items settings-navigation-rows" ref={navItems}>
          {navigation.map((row, i) => (
            <div key={row.label}>
              {row.group !== navigation[i - 1]?.group && <div className={'pref-group' + (row.group === '更多设置' ? ' pref-more' : '')}>{row.group}</div>}
              <button aria-current={row === activeRow ? 'page' : undefined}
                onClick={() => navigate(row.section, row.anchor)}>
                <NavigationIcon item={row} />
                {row.label}
              </button>
            </div>
          ))}
        </div>
      </nav>
      <main className="pi-settings-panel" aria-label="设置" data-section={displaySection}>
        <header className="pref-top">
          <h1>{listSearch ? '搜索结果' : activeRow?.label ?? displaySection}</h1>
          <button type="button" className="pref-back" onClick={onClose} aria-label="关闭设置" title="返回会话">×</button>
        </header>
        {listSearch && <div className="pref-scroll">{resultList}</div>}
        {directSuggestions && <div className="pref-scroll">
          {notice?.error && <p className="pi-settings-notice is-error" role="alert">{notice.text}</p>}
          <SuggestionSettings prefs={prefs} busy={busy} change={change} onlySuggestions />
        </div>}
        <div className="pref-scroll" ref={main} hidden={!!normalizedQuery}>
          <div className="pref-center">
            {companionSection === '电脑感知' && macSettingsPage(true)}
            {companionSection && (companion ? <>
              <CompanionSettings {...companion} embedded section={companionSection}
                modelRequest={destination?.anchor.startsWith('grant-') ? destination.anchor.slice(6) : modelRequest}
                openScope={navigate} searchAnchor={destination?.anchor} />
              {companionSection === '电脑感知' && owner && <div className="companion-legacy-settings">
                <button type="button" className="pi-button" onClick={() => navigate('助理工具', '本机 Mac')}>本机 Mac 代办设置</button>
              </div>}
            </> : <CompanionUnavailable error={companionError} retry={() => onCompanionRetry?.()} />)}
            {notice && (
              <p
                role={notice.error ? 'alert' : 'status'}
                className={'pi-settings-notice' + (notice.error ? ' is-error' : '')}
              >
                {notice.text}
              </p>
            )}
            {section === '实验室' && (
              <ExperimentsSettings prefs={prefs} profiles={settings.profiles} busy={busy} change={change} />
            )}
            {section === '顾问' && (
              <AdvisorSettings prefs={prefs} profiles={settings.profiles} busy={busy} change={change} />
            )}
            {section === '浏览器' && <BrowserSettings />}
            {section === '助理工具' && (
              prefs.assistantEnabled && owner ? (
                <section className="pia-assistant-settings pref-assistant-tools" aria-label="个人助理工具">
                  <nav aria-label="助理工具分类" data-pref-anchor="本机 Mac">
                    <button type="button" aria-pressed={!localTools} onClick={() => navigate('助理工具', '插件')}>插件</button>
                    <button type="button" aria-pressed={localTools} onClick={() => navigate('助理工具', '本机 Mac')}>本机 Mac</button>
                  </nav>
                  {localTools ? (
                    macSettingsPage(false)
                  ) : (
                    <AssistantPluginsPanel
                      snapshot={{ settings, sessions }}
                      owner={owner}
                      act={act}
                      manage={(target) => navigate(target === 'mcp' ? 'MCP' : '技能')}
                    />
                  )}
                </section>
              ) : (
                <AssistantToolsStart enabled={prefs.assistantEnabled} open={onOpenPersonal}
                  configure={() => navigate('实验室', '启用助理协作')} />
              )
            )}
            {section === '存储空间' && (
              <StorageSettings
                sessions={sessions}
                onOpenSession={onOpenSession}
                archiveSession={window.friendPi.storageArchive}
                openStorageFolder={window.friendPi.openStorageFolder}
                getStorage={window.friendPi.storage}
                onExport={companionAvailable ? () => navigate('数据管理', '导出与迁移') : undefined}
              />
            )}
            {section === '已归档任务' && (
              <ArchivedSessions sessions={sessions} open={onOpenSession} act={act} />
            )}
            {section === 'Agents' && (
              <AgentsSettings
                settings={settings}
                act={act}
                projects={roleProjects}
                onStartAgent={onStartAgent}
                onSources={companionAvailable ? () => navigate('应用与服务') : undefined}
                sessions={sessions}
                onOpenSession={onOpenSession}
                searchAnchor={destination?.anchor}
                searchSerial={destination?.serial}
              />
            )}
            {section === 'Agents' && modes && (
              <div className="pref-block" data-pref-anchor="会话模式">
                <ModeSettings
                  modes={modes}
                  defaultId={defaultAgentMode ?? 'ptc'}
                  onDefault={async (mode) => {
                    await act({ type: 'agentMode', op: 'default', mode });
                  }}
                  onRemove={async (mode) => {
                    await act({ type: 'agentMode', op: 'remove', mode });
                  }}
                />
              </div>
            )}
            {section === '模型' && (
              settings.modelAccounts ? <AccountServices key={destination?.serial}
                settings={settings} showAdvanced={!!destination?.anchor&&/压缩|代理|高级/.test(destination.anchor)}
                permissions={companionAvailable ? id => navigate('外部模型', id ? 'grant-' + id : undefined) : undefined}
                usage={switcher('showContext','显示上下文用量和缓存命中率','按当前会话和模型统计，缺少回执时保留未知状态。')}
                advanced={<ModelSettings settings={settings} currentSession={currentSession} access={companion?.view}
                  reviewAccess={companionAvailable ? id => navigate('外部模型', id ? 'grant-' + id : undefined) : undefined}
                  act={act} searchAnchor={destination?.anchor} searchSerial={destination?.serial}/>}
              /> :
              <ModelSettings
                currentSession={currentSession}
                access={companion?.view}
                reviewAccess={companionAvailable ? id => navigate('外部模型', id ? 'grant-' + id : undefined) : undefined}
                settings={settings}
                act={act}
                searchAnchor={destination?.anchor}
                searchSerial={destination?.serial}
              />
            )}
            {section === '通用' && (
              <>
                <SuggestionSettings prefs={prefs} busy={busy} change={change} />
                <Group title="关闭窗口">
                  {switcher('keepAlive', '关闭主窗口后继续在后台运行', '可从菜单栏重新打开 Friend 或完全退出。')}
                </Group>
                <div data-pref-anchor="模式" className="pref-block">
                  <h2>模式</h2>
                  <div className="pref-modes" role="group" aria-label="显示模式">
                    {(
                      [
                        ['development', '编程开发', '显示工具名称、用量和文件变更', 'source'],
                        ['daily', '日常工作', '收起技术细节，优先展示交付资料', 'chat'],
                      ] as const
                    ).map(([value, label, help, icon]) => (
                      <button
                        key={value}
                        aria-label={label}
                        aria-pressed={prefs.displayMode === value}
                        disabled={busy}
                        onClick={() => change({ displayMode: value })}
                      >
                        <span>
                          <Icon name={icon} size={19} />
                        </span>
                        <strong>{label}</strong>
                        <small>{help}</small>
                      </button>
                    ))}
                  </div>
                </div>
                <Group title="应用">
                  {switcher('menuBar', '显示在菜单栏', '快速打开会话、助理和设置，查看运行和待处理任务数。')}
                  {login !== 'unsupported' && (
                    <Field
                      name="开机自启动"
                      hint={
                        login === 'approval'
                          ? '等待 macOS 确认，请检查登录项。'
                          : '登录 Mac 时自动打开 Friend。'
                      }
                    >
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label="开机自启动"
                        className="pref-switch"
                        checked={login === 'on' || login === 'approval'}
                        disabled={!login || busy}
                        onChange={(e) => void toggleLogin(e.target.checked)}
                      />
                    </Field>
                  )}
                  {login === 'approval' && (
                    <div className="pref-row">
                      <span>登录项与扩展</span>
                      <button className="pi-button" onClick={() => openSystem('login')}>
                        打开系统设置
                      </button>
                    </div>
                  )}
                  {switcher(
                    'keepAwake',
                    '保持唤醒',
                    '接通电源且有运行中的任务或启用的日程时，阻止自动睡眠。仍可熄屏，合盖或手动睡眠会暂停任务。',
                  )}
                  <Field name="启动时打开">
                    <select
                      aria-label="启动时打开"
                      disabled={busy}
                      value={prefs.startupView}
                      onChange={(e) =>
                        change({ startupView: e.target.value as DesktopPreferences['startupView'] })
                      }
                    >
                      <option value="last">上次会话</option>
                      <option value="assistant" disabled={!prefs.assistantEnabled}>
                        个人助理
                      </option>
                      <option value="new">新建任务</option>
                    </select>
                  </Field>
                  {switcher(
                    'restoreWorkbench',
                    '恢复工作台',
                    '重启后保留普通会话的标签、文件树和阅读方式。网页不会自动加载。',
                  )}
                </Group>
                <Group title="Agent 对话">
                  {switcher(
                    'autoResumeQuota',
                    '额度重置后自动继续',
                    '模型返回恢复时间后，到时按顺序继续一次。取消或发送新消息会停止等待。重启时有多个会话等待，会先请你确认。',
                  )}
                  {switcher('expandTools', '默认展开执行过程', '显示工具调用和执行记录，可逐轮收起。')}
                  <Field
                    name="子 Agent 并发上限"
                    hint="同一根会话的所有层级共享并发名额。降低上限会保留正在执行的任务。"
                  >
                    <select
                      aria-label="子 Agent 并发上限"
                      value={prefs.childLimit}
                      disabled={busy}
                      onChange={(e) =>
                        change({ childLimit: Number(e.target.value) as DesktopPreferences['childLimit'] })
                      }
                    >
                      {[0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 16].map((x) => (
                        <option key={x} value={x}>
                          {x || '不限制'}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field
                    name="子 Agent 委派层数"
                    hint="默认只允许根会话派发。选择 2 或 3 层后，子 Agent 可继续派发。"
                  >
                    <select
                      aria-label="子 Agent 委派层数"
                      value={prefs.childDepth}
                      disabled={busy}
                      onChange={(e) =>
                        change({ childDepth: Number(e.target.value) as DesktopPreferences['childDepth'] })
                      }
                    >
                      {[1, 2, 3].map((x) => (
                        <option key={x} value={x}>
                          {x} 层
                        </option>
                      ))}
                    </select>
                  </Field>
                  {switcher(
                    'teamEnabled',
                    '共享任务板',
                    '为各根会话独立开启任务板。仅同一委派树内可认领和更新任务，在工作台的进度中查看。',
                  )}
                  <Field name="普通会话默认权限" hint="仅作用于新建的普通会话。助理仍自动处理已启用的工具。">
                    <select
                      aria-label="普通会话默认权限"
                      disabled={busy}
                      value={settings.permission}
                      onChange={(e) =>
                        void perform({
                          type: 'settings',
                          patch: { permission: e.target.value as Settings['permission'] },
                        })
                      }
                    >
                      <option value="ask">逐项审批</option>
                      <option value="auto">智能审批</option>
                      <option value="allPermissions">完全授权</option>
                    </select>
                  </Field>
                  {switcher('groupChildren', '按任务分组', '在侧栏把委派的会话收进所属事项或主会话。')}
                </Group>
                <Group
                  title="输入框"
                  action={
                    <button
                      type="button"
                      className="pref-block-action"
                      onClick={() => navigate('输入与快捷键', '启用应用快捷键')}
                    >
                      管理快捷键
                    </button>
                  }
                >
                  {inputBoxFields}
                </Group>
                <Group title="文件预览">{filePreviewFields}</Group>
                <CaptureSettings />
                <Group title="关于">
                  <div className="pref-row" data-pref-anchor="Friend">
                    <span className="pi-about-brand">
                      <img src="./friend.svg" alt="" width={26} height={26} draggable={false} /> Friend
                    </span>
                    <span className="pi-settings-hint">
                      v{__FRIEND_VERSION__} · Pi {__PI_VERSION__}
                    </span>
                  </div>
                </Group>
              </>
            )}
            {section === '外观' && <Appearance prefs={prefs} change={change} disabled={busy} />}
            <div hidden={section !== '个性化'}>
              <Personalization settings={settings} act={act} />
            </div>
            {section === '输入与快捷键' && (
              <>
                <ShortcutSettings
                  wakeKey={companion?.view.prefs.shortcut}
                  wakeControl={companion && <QuickWakeShortcut key={companion.view.owner} {...companion} />}
                  inputFields={inputBoxFields}
                  prefs={prefs}
                  change={change}
                  disabled={busy}
                  searchSerial={destination?.serial}
                  searchAnchor={destination?.anchor}
                />
              </>
            )}
            {section === '文件预览' && <Group title="预览行为">{filePreviewFields}</Group>}
            {section === '联网' && (
              <section className="pi-settings-section" aria-label="联网">
                <div className="pi-settings-section-heading">
                  <div>
                    <h2>联网</h2>
                    <p>选择搜索服务，供会话与助理检索公开信息。</p>
                  </div>
                </div>
                <form className="pi-settings-form is-plain" onSubmit={saveWeb}>
                  <label data-pref-anchor="搜索服务">
                    搜索服务
                    <select
                      value={provider}
                      disabled={busy}
                      onChange={(event) => {
                        setProvider(event.target.value);
                        setWebKey('');
                      }}
                    >
                      {providers.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {provider !== 'duckduckgo' && (
                    <label>
                      API Key
                      <input
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        value={webKey}
                        maxLength={512}
                        disabled={busy}
                        required={provider !== settings.webProvider || !settings.webConfigured}
                        placeholder={
                          provider === settings.webProvider && settings.webConfigured
                            ? '已保存，留空以保留密钥'
                            : '输入服务密钥'
                        }
                        onChange={(event) => setWebKey(event.target.value)}
                      />
                    </label>
                  )}
                  <div className="pi-settings-form-actions">
                    <button type="submit" className="pi-button pi-primary" disabled={busy}>
                      保存联网设置
                    </button>
                  </div>
                </form>
                <div className="pref-block-rows">
                  {switcher(
                    'academicSearch',
                    '学术检索',
                    '允许会话调用专用学术检索工具查询 arXiv、Crossref 等公开论文索引。关闭后普通网页搜索与网页读取仍可使用。',
                  )}
                </div>
              </section>
            )}
            {section === '技能' && (
              <section className="pi-settings-section" aria-label="Skill">
                <SkillLibrary installed={settings.skillLibrary ?? []} act={act} onDraft={onSkillDraft} />
                <CapabilityLibrary
                  items={capabilities ?? []}
                  inspect={window.friendPi.inspectCapability}
                  manage={window.friendPi.manageCapability}
                  run={window.friendPi.runCapability}
                />
              </section>
            )}
            {section === 'MCP' && (
              <section className="pi-settings-section" aria-label="MCP">
                <div className="pi-settings-section-heading">
                  <div>
                    <p className="pref-intro">通过 MCP 连接外部工具，让 Friend 按需查询资料或执行操作。</p>
                  </div>
                  {mcpServers.length > 0 && (
                    <button
                      className="pi-button"
                      type="button"
                      aria-label="测试 MCP 连接"
                      disabled={busy}
                      onClick={() => {
                        setMcpStatus(undefined);
                        void perform({ type: 'resource', op: 'testMcp' }, (result) =>
                          setMcpStatus([...(result.mcp ?? [])]),
                        );
                      }}
                    >
                      测试连接
                    </button>
                  )}
                </div>
                {mcpServers.length > 0 && (
                  <ul className="pi-settings-resources">
                    {mcpServers.map((name) => {
                      const status = mcpStatus?.find((item) => item.name === name);
                      return (
                        <li key={name} data-pref-anchor={`mcp-${name}`}>
                          <strong>{name}</strong>
                          <span className="pi-settings-hint">
                            {!status
                              ? '已配置'
                              : status.status === 'connected'
                                ? `已连接 · ${status.toolCount} 个工具`
                                : `连接失败${status.error ? '：' + status.error : ''}`}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <McpEditor
                  busy={busy}
                  empty={!mcpServers.length}
                  perform={perform}
                  saved={() => setMcpStatus(undefined)}
                  anchor={destination?.anchor}
                  serial={destination?.serial}
                />
              </section>
            )}
          </div>
        </div>
      </main>
    </div>
    </div>
    </ApplicationBindings.Provider>
  );
}
declare const __FRIEND_VERSION__: string;
declare const __PI_VERSION__: string;
