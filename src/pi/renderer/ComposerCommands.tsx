import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Icon, type IconName } from '../../renderer/Icons';
import './composer-commands.css';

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
}: {
  commands: ComposerCommand[];
  slash?: boolean;
  selected?: ComposerCommand;
  onSelect: (command: ComposerCommand) => void;
  skillQuery?: string;
  onSkillQuery?: (query: string) => void;
  turnOptions?: ReactNode;
}) {
  const active = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!slash || !menu.current) return;
    const element = menu.current;
    function fitAboveInput() {
      const input = element.parentElement?.getBoundingClientRect();
      const chat = element.closest('.pi-chat-area')?.getBoundingClientRect();
      if (input)
        element.style.maxHeight = `min(52vh, 460px, ${Math.max(0, input.top - (chat?.top ?? 0) - 22)}px)`;
    }
    fitAboveInput();
    window.addEventListener('resize', fitAboveInput);
    return () => window.removeEventListener('resize', fitAboveInput);
  }, [slash]);
  useEffect(() => {
    if (slash) active.current?.scrollIntoView({ block: 'nearest' });
  }, [slash, selected?.key, selected?.group]);
  return (
    <div
      ref={menu}
      className={
        'pi-popover pi-command-menu ' + (slash ? 'pi-slash-menu' : 'pi-compose-popover pi-workmode-popover')
      }
      role={slash ? 'listbox' : undefined}
      aria-label={slash ? '命令选择' : '添加附件与工作模式'}
    >
      {groups.map((group) => {
        const items = commands.filter((command) => command.group === group);
        if (!items.length) return null;
        // Group the explicit per-turn choice with delegation in the + menu only.
        if (!slash && turnOptions && group === '命令') {
          const delegate = items.findIndex((item) => item.key === 'delegate');
          if (delegate > 0) items.unshift(...items.splice(delegate, 1));
        }
        return (
          <div key={group} role={slash ? 'group' : undefined} aria-label={group}>
            <div className="pi-picker-title">{group}</div>
            {!slash && group === '命令' && turnOptions}
            {group === '技能' && !slash && (
              <input
                className="pi-skill-filter"
                value={skillQuery}
                type="search"
                placeholder="搜索已安装的技能"
                aria-label="搜索已安装的技能"
                onChange={(event) => onSkillQuery?.(event.target.value)}
              />
            )}
            {items
              .filter(
                (command) =>
                  group !== '技能' ||
                  slash ||
                  matchCommands([command], skillQuery?.trim().toLowerCase() ?? '').length,
              )
              .map((command) => (
                <button
                  key={command.key}
                  ref={selected === command ? active : undefined}
                  type="button"
                  role={slash ? 'option' : undefined}
                  aria-selected={slash ? selected === command : undefined}
                  title={command.description ?? (command.group === '命令' ? help[command.key] : undefined)}
                  disabled={command.disabled}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onSelect(command)}
                >
                  <Icon name={command.icon} size={16} />
                  <span>
                    {command.label}
                    {command.key === 'reload-instructions' && command.description && (
                      <span aria-hidden="true" className="pi-command-note">
                        {command.description}
                      </span>
                    )}
                    {slash && command.group === '命令' && help[command.key] && (
                      <span aria-hidden="true" className="pi-command-note">
                        {help[command.key]}
                      </span>
                    )}
                  </span>
                  {command.checked ? (
                    <Icon name="check" size={14} />
                  ) : (
                    <small aria-hidden="true">/{command.key}</small>
                  )}
                </button>
              ))}
          </div>
        );
      })}
      {!commands.length && <span className="pi-picker-empty">没有匹配的命令</span>}
    </div>
  );
}
