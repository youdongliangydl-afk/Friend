import { useEffect, useRef, useState } from 'react';
import type { Action } from '../shared';
import { MCP_NAME_PATTERN, type McpReview } from '../../mcp/types';
import { Icon } from '../../renderer/Icons';
import './mcp-editor.css';

type Panel = '添加一个服务' | '导入配置' | '完整 MCP JSON 配置';
type Result = Awaited<ReturnType<typeof window.friendPi.act>>;
type Props = {
  empty: boolean;
  busy: boolean;
  anchor?: string;
  serial?: number;
  perform: (action: Action, complete: (result: Result) => void) => Promise<boolean>;
  saved: () => void;
};
const actionLabel = { add: '添加', keep: '保留', replace: '替换', remove: '移除' };

export function McpEditor({ empty, busy, anchor, serial, perform, saved }: Props) {
  const [panel, setPanel] = useState<Panel>();
  const [name, setName] = useState('');
  const [http, setHttp] = useState(false);
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [json, setJson] = useState('');
  const [review, setReview] = useState<McpReview>();
  const [confirm, setConfirm] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(true);
  const imported = useRef<string | undefined>(undefined);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const disabled = busy || reading;
  const replace = panel === '完整 MCP JSON 配置';
  const draft =
    panel === '添加一个服务'
      ? JSON.stringify({
          mcpServers: {
            [name.trim()]: http
              ? { url: command.trim() }
              : {
                  command: command.trim(),
                  args: args.split(/\r?\n/).filter(Boolean),
                },
          },
        })
      : json;

  function open(next?: Panel, remote = false) {
    imported.current = undefined;
    setPanel(next);
    setReview(undefined);
    setConfirm(false);
    setError('');
    setJson('');
    setArgs('');
    setCommand('');
    setName('');
    setHttp(remote);
  }
  useEffect(() => {
    if (panel) return;
    if (anchor === '本机服务' || anchor === '远程服务') open('添加一个服务', anchor === '远程服务');
    else if (anchor === '完整 MCP JSON 配置' || anchor === '添加一个服务' || anchor === '导入配置') open(anchor);
  }, [anchor, serial]);

  function preview(value: string) {
    setError('');
    void perform({ type: 'resource', op: 'previewMcp', value, replace }, (result) =>
      setReview(result.review),
    );
  }
  async function importFile(file: File) {
    if (file.size > 65536) {
      setError('请选择不超过 64 KiB 的 JSON 配置。');
      return;
    }
    setReading(true);
    try {
      const value = await file.text();
      if (!active.current) return;
      // An imported file may contain credentials. It never populates a visible text area.
      imported.current = value;
      preview(value);
    } catch {
      setError('无法读取文件，请重新选择。');
    } finally {
      setReading(false);
    }
  }
  function back() {
    imported.current = undefined;
    setReview(undefined);
    setConfirm(false);
  }
  async function save() {
    if (!review || disabled || (replace && !confirm)) return;
    const ok = await perform(
      {
        type: 'resource',
        op: 'applyMcp',
        reviewId: review.id,
        value: imported.current ?? draft,
        confirmReplace: confirm,
      },
      () => {
        saved();
        open();
      },
    );
    if (!ok) back();
  }

  return (
    <section className="mcp-editor" aria-label="管理 MCP 服务">
      {!panel && <>
      <div className="mcp-paths" data-pref-anchor="添加一个服务">
        <h2>{empty ? '选择连接方式' : '添加一个服务'}</h2>
        <div className="mcp-tiles">
          <button type="button" disabled={disabled} data-pref-anchor="本机服务"
            onClick={() => open('添加一个服务')}>
            <Icon name="terminal" size={24} />
            <strong>本机服务</strong>
            <small>需要启动命令和参数。</small>
            <span>配置本机 ›</span>
          </button>
          <button type="button" disabled={disabled} data-pref-anchor="远程服务"
            onClick={() => open('添加一个服务', true)}>
            <Icon name="globe" size={24} />
            <strong>远程服务</strong>
            <small>需要服务地址和授权。</small>
            <span>配置远程 ›</span>
          </button>
        </div>
      </div>
      <div className="mcp-start">
        <button
          type="button"
          className="pref-block-action"
          disabled={disabled}
          data-pref-anchor="导入配置"
          onClick={() => open('导入配置')}
        >
          从已有配置导入 ›
        </button>
      </div>
      <button
        type="button"
        data-pref-anchor="完整 MCP JSON 配置"
        className="mcp-advanced"
        aria-expanded={replace}
        disabled={disabled}
        onClick={() => open('完整 MCP JSON 配置')}
      >
        <strong>高级设置</strong>
        <span>编辑完整 JSON</span>
        <span>替换全局配置需单独确认</span>
      </button>
      </>}
      {panel && !review && (
        <form
          className="pi-settings-form is-plain"
          aria-label={panel}
          data-pref-anchor={panel === '添加一个服务' ? http ? '远程服务' : '本机服务' : panel}
          onSubmit={(event) => {
            event.preventDefault();
            if (!disabled) {
              imported.current = undefined;
              preview(draft);
            }
          }}
        >
          <h3>{panel === '添加一个服务' ? http ? '远程服务' : '本机服务' : panel}</h3>
          <p className="pi-settings-hint">预览不会运行命令或连接服务。请先核对配置和来源，再授权。</p>
          {panel === '添加一个服务' ? (
            <>
              <label>
                服务名称
                <input
                  value={name}
                  required
                  maxLength={32}
                  pattern={MCP_NAME_PATTERN.replace('_-', '_\\-')}
                  placeholder="小写字母或数字开头，可用下划线和连字符"
                  disabled={disabled}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label>
                连接方式
                <select
                  value={http ? 'http' : 'stdio'}
                  disabled={disabled}
                  onChange={(event) => {
                    setHttp(event.target.value === 'http');
                    setCommand('');
                    setArgs('');
                  }}
                >
                  <option value="stdio">本地命令</option>
                  <option value="http">HTTP 服务</option>
                </select>
              </label>
              <label>
                {http ? '服务地址' : '启动命令'}
                <input
                  value={command}
                  type={http ? 'url' : 'text'}
                  required
                  maxLength={http ? 2048 : 512}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={disabled}
                  placeholder={http ? 'https://example.com/mcp' : '仅填写可执行文件名或路径'}
                  onChange={(event) => setCommand(event.target.value)}
                />
              </label>
              {!http && (
                <label>
                  启动参数（每行一个，可选）
                  <textarea
                    rows={3}
                    maxLength={65536}
                    value={args}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={disabled}
                    onChange={(event) => setArgs(event.target.value)}
                  />
                </label>
              )}
            </>
          ) : (
            <>
              {!replace && (
                <label>
                  选择 JSON 文件
                  <input
                    type="file"
                    accept=".json,application/json"
                    disabled={disabled}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = '';
                      if (file) void importFile(file);
                    }}
                  />
                </label>
              )}
              <label>
                {replace ? panel : '或粘贴 MCP JSON 配置'}
                <textarea
                  required
                  rows={6}
                  value={json}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={65536}
                  disabled={disabled}
                  placeholder={'{"mcpServers":{"service":{"command":"...","args":[]}}}'}
                  onChange={(event) => setJson(event.target.value)}
                />
              </label>
              <p className="pi-settings-hint">
                {replace
                  ? '未列出的服务将被移除。已保存的私密参数不会回显。清空时填写 {"mcpServers":{}}。'
                  : '只添加新服务，保留已有配置。同名服务不会覆盖。'}
              </p>
            </>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="pi-settings-form-actions">
            <button type="button" className="pi-button" disabled={disabled} onClick={() => open()}>
              取消
            </button>
            <button className="pi-button pi-primary" disabled={disabled}>
              预览变更
            </button>
          </div>
        </form>
      )}
      {review && (
        <section className="mcp-review" aria-live="polite">
          <h3>{replace ? '替换全部全局服务' : '添加到全局服务'} · 变更预览</h3>
          <ul>
            {review.services.map((service) => (
              <li key={service.name}>
                <strong>
                  {actionLabel[service.change]} · {service.name}
                </strong>
                <span>{service.launch}</span>
              </li>
            ))}
          </ul>
          <p>保存后会话可启动命令或连接服务。仅授权你信任的来源。参数和密钥不在摘要中显示。</p>
          {confirm && (
            <p className="pi-settings-danger" role="alert">
              确认替换全局配置？所有未列出的服务及其配置都将被移除。
            </p>
          )}
          <div className="pi-settings-form-actions">
            <button type="button" className="pi-button" disabled={disabled} onClick={() => open()}>
              取消
            </button>
            <button type="button" className="pi-button" disabled={disabled} onClick={back}>
              {imported.current ? '重新导入' : '返回修改'}
            </button>
            {replace && !confirm ? (
              <button
                key="ask-replace"
                type="button"
                className="pi-button"
                disabled={disabled}
                onClick={() => setConfirm(true)}
              >
                继续替换
              </button>
            ) : (
              <button
                key="apply"
                type="button"
                className="pi-button pi-primary"
                disabled={disabled}
                onClick={() => void save()}
              >
                {replace ? '确认替换并授权' : '保存并授权'}
              </button>
            )}
          </div>
        </section>
      )}
    </section>
  );
}
