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

const groups: ComposerCommand['group'][] = ['添加文件', '命令', '技能'];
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

export function slashCommandQuery(draft: string) {
  return /^\/[^\s/]*$/.test(draft) ? draft.slice(1).toLowerCase() : undefined;
}

export function matchCommands(commands: ComposerCommand[], query: string) {
  return commands.filter((command) =>
    [command.key, command.label, ...(command.aliases ?? [])].some((name) =>
      name.toLowerCase().includes(query),
    ),
  );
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
      const input = element.parentElement?.getBoundingClientRect();
      const chat = element.closest('.pi-chat-area')?.getBoundingClientRect();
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
  runOptions,
}: {
  commands: ComposerCommand[];
  slash?: boolean;
  selected?: ComposerCommand;
  onSelect: (command: ComposerCommand) => void;
  skillQuery?: string;
  onSkillQuery?: (query: string) => void;
  runOptions?: ReactNode;
}) {
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (slash) active.current?.scrollIntoView({ block: 'nearest' });
  }, [slash, selected?.key, selected?.group]);
  const row = (command: ComposerCommand) => (
    <button
      key={command.key}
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
      <Icon name={command.icon} size={16} />
      <span>
        {command.label}
        {slash && command.key === 'reload-instructions' && command.description && (
          <span aria-hidden="true" className="pi-command-note">{command.description}</span>
        )}
        {slash && command.key !== 'reload-instructions' && command.group === '命令' && help[command.key] && (
          <span aria-hidden="true" className="pi-command-note">{help[command.key]}</span>
        )}
      </span>
      {command.checked ? <Icon name="check" size={14} /> : <small aria-hidden="true">/{command.key}</small>}
    </button>
  );
  const commandItems = commands.filter(item => item.group === '命令' && !item.slashOnly);
  const modes = commandItems.filter(item => ['plan', 'goal'].includes(item.key));
  const common = commandItems.filter(item => ['side', 'new', 'compact', 'delegate'].includes(item.key));
  const rest = commandItems.filter(item => !common.includes(item) && !modes.includes(item)
    && !['normal', 'mcp', 'agents'].includes(item.key));
  return (
    <MenuFrame slash={slash} label={slash ? '命令选择' : '添加附件与工作模式'}>
      {groups.map(group => {
        const items = commands.filter(command => command.group === group);
        if (!items.length) return null;
        if (!slash && group === '命令') return (
          <div key={group} className="pi-command-sections">
            {runOptions}
            {modes.length > 0 && <>
              <div className="pi-picker-title">工作方式</div>
              <div className="pi-menu-pair">{modes.map(row)}</div>
            </>}
            {(common.length > 0 || rest.length > 0) && <div className="pi-picker-title">常用命令</div>}
            {[...common, ...rest].map(row)}
          </div>
        );
        return (
          <div key={group} role={slash ? 'group' : undefined} aria-label={group}>
            <div className="pi-picker-title">{group}</div>
            {group === '技能' && !slash && (
              <input
                className="pi-skill-filter"
                value={skillQuery}
                type="search"
                placeholder="搜索已安装的技能"
                aria-label="搜索已安装的技能"
                onChange={event => onSkillQuery?.(event.target.value)}
              />
            )}
            {group === '添加文件' && !slash
              ? <div className="pi-menu-pair">{items.map(row)}</div>
              : items.filter(command => group !== '技能' || slash ||
                  matchCommands([command], skillQuery?.trim().toLowerCase() ?? '').length).map(row)}
          </div>
        );
      })}
      {!commands.length && <span className="pi-picker-empty">没有匹配的命令</span>}
    </MenuFrame>
  );
}
