import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../../renderer/Icons';
import { choices, defaults, sections, type Section, type SidebarView } from './sidebar-view';

const titles: Record<Section, string> = {
  display: '展示方式',
  sort: '项目排序',
  type: '类型',
  status: '状态',
  time: '时间',
  agent: 'Agents',
};
const label = '筛选、展示方式与排序';

export function SidebarMenu({
  view,
  change,
  projects,
  filtered,
}: {
  view: SidebarView;
  change: (view: SidebarView) => void;
  projects: string[];
  filtered: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null),
    root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false),
    [section, setSection] = useState<Section>();
  const focusChild = useRef(false);
  const main = useRef<HTMLDivElement>(null),
    sub = useRef<HTMLDivElement>(null);
  const dismiss = (restore = true) => {
    setOpen(false);
    setSection(undefined);
    focusChild.current = false;
    if (restore) trigger.current?.focus();
  };
  useLayoutEffect(() => {
    if (!open) return;
    const button = trigger.current!,
      panel = root.current!,
      list = main.current!;
    const rect = button.getBoundingClientRect();
    panel.style.left = Math.max(8, Math.min(rect.left - 12, innerWidth - 425)) + 'px';
    panel.style.top = Math.max(8, Math.min(rect.bottom + 4, innerHeight - list.offsetHeight - 10)) + 'px';
    list.querySelector('button')?.focus({ preventScroll: true });
    const close = () => dismiss(false);
    const outside = (event: Event) => {
      if (event.target instanceof Node && !panel.contains(event.target) && !button.contains(event.target))
        close();
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('focusin', outside, true);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', outside, true);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('focusin', outside, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', outside, true);
      window.removeEventListener('blur', close);
    };
  }, [open]);
  useLayoutEffect(() => {
    const submenu = sub.current;
    if (!submenu || !section) return;
    const row = main.current?.querySelector<HTMLElement>('[data-section="' + section + '"]');
    const top = Math.min(
      (row?.offsetTop ?? 5) - 5,
      innerHeight - root.current!.getBoundingClientRect().top - submenu.offsetHeight - 10,
    );
    submenu.style.top = top + 'px';
    if (focusChild.current) {
      submenu.querySelector('button')?.focus({ preventScroll: true });
      focusChild.current = false;
    }
  }, [section]);
  function expand(key: Section) {
    if (section === key) sub.current?.querySelector('button')?.focus({ preventScroll: true });
    else {
      focusChild.current = true;
      setSection(key);
    }
  }
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    const current = event.target as HTMLButtonElement;
    const child = !!sub.current?.contains(current);
    const list = child ? sub.current : main.current;
    const items = Array.from(list!.querySelectorAll('button'));
    const key = event.key;
    if (key === 'Escape' || key === 'ArrowLeft') {
      if (child) {
        main.current?.querySelector<HTMLElement>('[data-section="' + section + '"]')?.focus();
        setSection(undefined);
      } else dismiss();
    } else if (key === 'ArrowRight' && current.dataset.section) expand(current.dataset.section as Section);
    else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) {
      const index =
        key === 'Home'
          ? 0
          : key === 'End'
            ? items.length - 1
            : (items.indexOf(current) + (key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      if (!child) setSection(undefined);
      items[index]?.focus({ preventScroll: true });
    } else if (key === 'Tab') {
      dismiss();
      return;
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }
  const select = (section: Section, value: string) => {
    const next = { ...view, [section]: value };
    if (section === 'sort' && value === 'manual' && !next.order.length) next.order = projects;
    change(next);
    dismiss();
  };
  return (
    <>
      <button
        type="button"
        ref={trigger}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        className={'pi-filter-trigger' + (filtered ? ' is-filtered' : '')}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
          }
        }}
        onClick={() => (open ? dismiss() : setOpen(true))}
      >
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
        >
          <path d="M3 6h18M6 12h12M9 18h6" />
        </svg>
      </button>
      {open && (
        <div className="pi-filter-flyout" ref={root} onKeyDown={keyDown}>
          <div role="menu" aria-label={label} className="pi-filter-list" ref={main}>
            {sections
              .filter((key) => key !== 'sort' || view.display === 'project')
              .map((key) => {
                const value = (choices[key] as Record<string, string>)[view[key]];
                return (
                  <button
                    role="menuitem"
                    key={key}
                    aria-label={titles[key] + ' ' + value}
                    data-section={key}
                    aria-haspopup="menu"
                    aria-expanded={section === key}
                    onPointerEnter={() => setSection(key)}
                    onClick={() => expand(key)}
                  >
                    {titles[key]}
                    <span>{value}</span>
                    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                      <path
                        d="m4.5 2.5 3.5 3.5-3.5 3.5"
                        stroke="currentColor"
                        fill="none"
                        strokeWidth="1.25"
                      />
                    </svg>
                  </button>
                );
              })}
            <button
              role="menuitem"
              onPointerEnter={() => setSection(undefined)}
              onClick={() => {
                change(defaults);
                dismiss();
              }}
            >
              重置侧栏设置
            </button>
          </div>
          {section && (
            <div
              className="pi-filter-list pi-filter-options"
              ref={sub}
              role="menu"
              aria-label={titles[section]}
              key={section}
            >
              {Object.entries(choices[section]).map(([value, title]) => (
                <button
                  role="menuitemradio"
                  key={value}
                  aria-checked={view[section] === value}
                  onClick={() => select(section, value)}
                >
                  {title}
                  {view[section] === value && <Icon name="check" size={16} />}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}
