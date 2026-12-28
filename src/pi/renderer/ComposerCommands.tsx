import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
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

export function ComposerCommands({
  commands,
  slash = false,
  selected,
  onSelect,
  skillQuery,
  onSkillQuery,
  turnOptions,
  projectOptions,
  runOptions,
}: {
  commands: ComposerCommand[];
  slash?: boolean;
  selected?: ComposerCommand;
  onSelect: (command: ComposerCommand) => void;
  skillQuery?: string;
  onSkillQuery?: (query: string) => void;
  turnOptions?: ReactNode;
  projectOptions?: ReactNode;
  runOptions?: ReactNode;
}) {
  const active = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!menu.current) return;
    const element = menu.current;
    function fitAboveInput() {
      const input = element.parentElement?.getBoundingClientRect();
      const chat = element.closest('.pi-chat-area')?.getBoundingClientRect();
      if (!input) return;
      const gutter = 10;
      const above = input.top - (chat?.top ?? 0) - 22;
      const below = (chat?.bottom ?? innerHeight) - input.bottom - gutter * 2;
      const downward = below > above && above < 420;
      element.dataset.side = downward ? 'below' : 'above';
      element.style.maxHeight = Math.max(80, Math.min(520, downward ? below : above)) + 'px';
      const left = Math.max(gutter, Math.min(input.left, innerWidth - element.offsetWidth - gutter));
      element.style.left = left - input.left + 'px';
    }
    fitAboveInput();
    window.addEventListener('resize', fitAboveInput);
    const observer = new ResizeObserver(fitAboveInput);
    const shell = element.closest('.pi-compose-wrap');
    if (shell) observer.observe(shell);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', fitAboveInput);
    };
  }, [slash]);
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
      title={command.description ?? (command.group === '命令' ? help[command.key] : undefined)}
      disabled={command.disabled}
      onMouseDown={event => event.preventDefault()}
      onClick={() => onSelect(command)}
    >
      <Icon name={command.icon} size={16} />
      <span>
        {command.label}
        {command.key === 'reload-instructions' && command.description && (
          <span aria-hidden="true" className="pi-command-note">{command.description}</span>
        )}
        {slash && command.group === '命令' && help[command.key] && (
          <span aria-hidden="true" className="pi-command-note">{help[command.key]}</span>
        )}
      </span>
      {command.checked ? <Icon name="check" size={14} /> : <small aria-hidden="true">/{command.key}</small>}
    </button>
  );
  const commandItems = commands.filter(item => item.group === '命令');
  const modes = commandItems.filter(item => ['plan', 'goal'].includes(item.key));
  const common = commandItems.filter(item => ['side', 'new', 'compact'].includes(item.key));
  const more = commandItems.filter(item => !common.includes(item) && !modes.includes(item)
    && !['normal', 'mcp', 'agents', 'delegate'].includes(item.key));
  const delegate = commandItems.find(item => item.key === 'delegate');
  return (
    <div
      ref={menu}
      className={'pi-popover pi-command-menu ' + (slash ? 'pi-slash-menu' : 'pi-compose-popover pi-add-menu')}
      role={slash ? 'listbox' : undefined}
      aria-label={slash ? '命令选择' : '添加附件与工作模式'}
    >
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
            {common.length > 0 && <div className="pi-picker-title">常用命令</div>}
            {common.map(row)}
            {delegate && row(delegate)}
            {turnOptions}
            {more.length > 0 && (
              <details>
                <summary>更多命令</summary>
                {more.map(row)}
              </details>
            )}
            {projectOptions}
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
    </div>
  );
}
