import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Icon, type IconName } from '../../renderer/Icons';
import './composer-commands.css';
import './composer-menu.css';

export type DesktopCommand = 'side' | 'new' | 'mcp' | 'fork' | 'handoff' | 'agents';
export type ComposerCommand = {
  key: string;
  group: '添加文件' | '命令' | '技能';
  label: string;
  icon: IconName;
  aliases?: string[];
  description?: string;
  checked?: boolean;
  disabled?: boolean;
  slashOnly?: boolean;
  execute: (text: string) => void;
};

const help: Record<string, string> = {
  side: '在右侧独立追问',
  new: '开始空白对话',
  compact: '总结上下文，继续本次会话',
  fork: '保留上下文，在副本中继续',
  handoff: '提炼交接草稿，交给新会话',
  goal: '持续执行并核对目标',
  plan: '执行前先确认方案',
  adopt: '由助理持续跟进当前会话',
  'new-project': '选择最近项目或打开其他文件夹',
  'delegate-options': '查看本轮重开后只读汇总选项，需单独确认',
  'reload-instructions': '重新读取项目说明',
};

export function slashCommandQuery(draft: string, position = draft.length) {
  const match = /(?:^|[\s\u3400-\u9fff，。；：、])\/([^\s/@]*)$/u.exec(draft.slice(0, position));
  return match ? { start: position - match[1].length - 1, query: match[1].toLowerCase() } : undefined;
}

export const commandId = (command: ComposerCommand) => command.group + ':' + command.key;

// The order on screen and the keyboard cursor share the very same list.
// A skill and a command with identical names remain distinct.
export function matchCommands(commands: ComposerCommand[], query: string, recent: readonly string[] = []) {
  const rows = commands.filter(command =>
    [command.key, command.label, ...(command.aliases ?? []), command.description ?? '', (command.group === '技能' ? '' : help[command.key] ?? '')]
      .some(name => name.toLowerCase().includes(query)));
  const skills = rows.filter(command => command.group === '技能');
  const tools = rows.filter(command => command.group !== '技能');
  const mixed: ComposerCommand[] = [];
  for (let i = 0; i < Math.max(skills.length, tools.length); i++) {
    if (tools[i]) mixed.push(tools[i]);
    if (skills[i]) mixed.push(skills[i]);
  }
  const rank = (row: ComposerCommand) => {
    const index = recent.indexOf(commandId(row));
    return index < 0 ? recent.length : index;
  };
  return mixed.sort((a,b) => rank(a) - rank(b));
}

export function stagedCommand(draft: string, selected: string | undefined, commands: ComposerCommand[], at = 0) {
  if (!selected) return;
  const command = commands.find(command => commandId(command) === selected);
  if (!command || command.group === '技能') return;
  const token = '/' + command.key + ' ';
  if (draft.startsWith(token, at)) return { command, rest: draft.slice(0, at) + draft.slice(at + token.length) };
}

export function commandMenuBounds(
  anchor: Pick<DOMRect, 'top' | 'bottom' | 'left'>,
  chat: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'> | undefined,
  width: number,
  height: number,
) {
  const gutter = 10;
  const above = anchor.top - Math.max(0, chat?.top ?? 0) - 22;
  const below = Math.min(height, chat?.bottom ?? height) - anchor.bottom - 2 * gutter;
  const downward = below > above && above < 420;
  const start = Math.max(0, chat?.left ?? 0) + gutter;
  const end = Math.min(width, chat?.right ?? width) - gutter;
  const menuWidth = Math.max(0, Math.min(356, end - start));
  return {
    side: downward ? 'below' : 'above',
    height: Math.max(0, Math.min(520, downward ? below : above)),
    width: menuWidth,
    left: Math.max(start, Math.min(anchor.left, end - menuWidth)) - anchor.left,
  };
}

export function menuKeyIndex(key: string, current: number, count: number) {
  if (!count) return;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowDown') return (current + 1) % count;
  if (key === 'ArrowUp') return current <= 0 ? count - 1 : current - 1;
}

function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
      event.altKey || event.shiftKey || event.metaKey || event.ctrlKey) return;
  if (event.target instanceof HTMLInputElement && !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
  const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input:enabled'));
  const next = menuKeyIndex(event.key, controls.indexOf(event.target as HTMLElement), controls.length);
  if (next === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  controls[next].focus({ preventScroll: true });
  controls[next].scrollIntoView({ block: 'nearest' });
}

function MenuFrame({ slash, label, children }: { slash?: boolean; label: string; children: ReactNode }) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!menu.current) return;
    const element = menu.current;
    function fitMenu() {
      const expanded = element.closest('.pi-composer[data-expanded]');
      const input = (slash && expanded ? expanded.querySelector('.pi-composer-bar') : element.parentElement)?.getBoundingClientRect();
      const chat = expanded?.getBoundingClientRect() ?? element.closest('.pi-chat-area')?.getBoundingClientRect();
      if (!input) return;
      const bounds = commandMenuBounds(input, chat, innerWidth, innerHeight);
      element.dataset.side = bounds.side;
      element.style.maxHeight = bounds.height + 'px';
      element.style.width = bounds.width + 'px';
      element.style.left = bounds.left + 'px';
    }
    fitMenu();
    if (!slash) element.querySelector<HTMLElement>('button:enabled, input:enabled')?.focus({ preventScroll: true });
    window.addEventListener('resize', fitMenu);
    const observer = new ResizeObserver(fitMenu);
    const shell = element.closest('.pi-compose-wrap');
    if (shell) observer.observe(shell);
    const chat = element.closest('.pi-chat-area');
    if (chat) observer.observe(chat);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', fitMenu);
    };
  }, [slash]);
  return (
    <div
      ref={menu}
      className={'pi-popover pi-command-menu ' + (slash ? 'pi-slash-menu' : 'pi-compose-popover pi-add-menu')}
      role={slash ? 'listbox' : 'group'}
      aria-label={label}
      onKeyDown={slash ? undefined : moveFocus}
    >
      {children}
    </div>
  );
}

export function ComposerOptions({ label, children }: { label: string; children: ReactNode }) {
  return (
    <MenuFrame label={label}>
      <div className="pi-picker-title">{label}</div>
      {children}
    </MenuFrame>
  );
}

export function ComposerCommands({
  commands,
  slash = false,
  selected,
  onSelect,
  skillQuery,
  onSkillQuery,
  usage,
  hasRecent,
}: {
  commands: ComposerCommand[];
  slash?: boolean;
  selected?: ComposerCommand;
  onSelect: (command: ComposerCommand) => void;
  skillQuery?: string;
  onSkillQuery?: (query: string) => void;
  usage?: ReactNode;
  hasRecent?: boolean;
}) {
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (slash) active.current?.scrollIntoView({ block: 'nearest' });
  }, [slash, selected?.key, selected?.group]);
  const row = (command: ComposerCommand) => (
    <button
      key={commandId(command)}
      ref={selected === command ? active : undefined}
      type="button"
      role={slash ? 'option' : undefined}
      aria-selected={slash ? selected === command : undefined}
      aria-pressed={!slash && command.checked !== undefined ? command.checked : undefined}
      aria-description={command.description}
      title={command.description ?? (command.group === '命令' ? help[command.key] : undefined)}
      disabled={command.disabled}
      onMouseDown={event => event.preventDefault()}
      onClick={() => onSelect(command)}
    >
      {command.group === '添加文件' && command.key !== 'project' ? (
        <svg width={slash ? 16 : 20} height={slash ? 16 : 20} viewBox="0 0 24 24" fill="none"
          stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {command.key === 'file' ?
            <path d="m20 11-8.5 8.5a6 6 0 0 1-8.5-8.5l8.5-8.5a4 4 0 0 1 5.7 5.7l-8.5 8.5a2 2 0 0 1-2.8-2.8l8-8" /> :
            <path d="M10 13.5a4.5 4.5 0 0 0 6.4 0l4-4a4.5 4.5 0 0 0-6.4-6.4l-2.2 2.2M14 10.5a4.5 4.5 0 0 0-6.4 0l-4 4A4.5 4.5 0 0 0 10 21l2.2-2.2" />}
        </svg>
      ) : <Icon name={command.icon} size={!slash && command.group === '添加文件' ? 20 : 16} />}
      <span>
        {command.label}
        {slash && (command.description || (command.group !== '技能' && help[command.key])) && (
          <span aria-hidden="true" className="pi-command-note">{command.description ?? help[command.key]}</span>
        )}
      </span>
      {!slash && command.checked ? <Icon name="check" size={14} /> :
        <small aria-hidden="true">{command.group === '技能' ? '技能' : '/' + command.key}</small>}
    </button>
  );
  if (slash) return (
    <MenuFrame slash label="命令选择">
      <div className="pi-picker-title">{hasRecent ? '最近使用与其他命令' : '命令与技能'}</div>
      {commands.map(row)}
      {!commands.length && <span className="pi-picker-empty">没有匹配项，换个关键词试试</span>}
      <div className="pi-command-help">↑ ↓ 选择　回车填入　Esc 关闭</div>
    </MenuFrame>
  );
  const files = commands.filter(c => c.group === '添加文件');
  const common = commands.filter(c => c.group === '命令' && !c.slashOnly &&
    !['normal', 'mcp', 'agents'].includes(c.key));
  const ways = common.filter(c => ['plan', 'side', 'personal-goal'].includes(c.key));
  const list = [...common.filter(c => !ways.includes(c)), ...commands.filter(c => c.group === '技能')];
  const filtered = matchCommands(list, skillQuery?.trim().toLowerCase() ?? '');
  return (
    <MenuFrame label="添加附件与工作模式">
      <div className="pi-command-files" role="group" aria-label="文件与引用">{files.map(row)}</div>
      {ways.length > 0 && <div className="pi-command-ways">
        <span>工作方式</span>
        {ways.map(row)}
      </div>}
      {!!list.length && <>
        <div className="pi-picker-title">命令与技能</div>
        {list.some(c => c.group === '技能') && (
          <input className="pi-skill-filter" type="search" value={skillQuery ?? ''}
            placeholder="搜索命令与技能" aria-label="搜索命令与技能"
            onChange={event => onSkillQuery?.(event.target.value)} />
        )}
        {filtered.map(row)}
        {!filtered.length && <span className="pi-picker-empty">没有匹配项，换个关键词试试</span>}
      </>}
      {usage}
    </MenuFrame>
  );
}
