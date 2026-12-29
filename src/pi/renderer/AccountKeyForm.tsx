import { useRef, useState } from 'react';
import type { ModelRoute } from '../account-contract';
import { services, serviceCompany } from '../model-services';

type Props = {
  route: ModelRoute;
  onChange: (next: ModelRoute) => void;
  onConnect: (key: string, headers?: Record<string, string>) => void;
  busy: boolean;
};

type Service = (typeof services)[number];
type ModelApi = ModelRoute['api'];
type HeaderRow = { id: number; name: string; value: string };

const formats: ReadonlyArray<readonly [ModelApi, string]> = [
  ['openai-completions', 'OpenAI Chat Completions'],
  ['openai-responses', 'OpenAI Responses'],
  ['anthropic-messages', 'Anthropic Messages'],
  ['google-generative-ai', 'Google Generative AI'],
];

const plans: Partial<Record<Service['id'], string>> = {
  minimax: 'MiniMax 订阅',
  glm: 'GLM Coding Plan',
  kimi: 'Kimi Code',
};

function readEndpoint(address: string): URL | undefined {
  try {
    const url = new URL(address);
    const local=url.protocol==='http:' && (url.hostname==='localhost'||url.hostname==='[::1]'||/^127\./.test(url.hostname));
    if ((url.protocol === 'https:'||local) && !url.username && !url.password && !url.hash && !url.search) {
      return url;
    }
  } catch {
    // 编辑中的地址可能还不完整。
  }
}

export function AccountKeyForm({ route, onChange, onConnect, busy }: Props) {
  const custom = route.provider === 'custom';
  const service = custom
    ? undefined
    : services.find((item) => item.routes.some((r) => r.provider === route.provider));
  const preset = service?.routes.find((r) => r.provider === route.provider);
  const endpoint = custom ? readEndpoint(route.baseUrl) : undefined;
  const operator = custom
    ? endpoint && services.find((item) => item.id === serviceCompany(undefined, endpoint.href))
    : service;

  const routeReady = custom
    ? !!endpoint
    : !!preset && preset.baseUrl === route.baseUrl && preset.api === route.api;

  function selectService(id: string) {
    if (id === 'custom') {
      onChange({
        provider: 'custom',
        label: '',
        region: '',
        baseUrl: '',
        api: 'openai-completions',
      });
      return;
    }
    const next = services.find((item) => item.id === id);
    const first = next?.routes[0];
    if (next && first) onChange({ ...first, label: next.name });
  }

  return (
    <fieldset className="ma-stack" disabled={busy}>


      <div className="ma-pair">
        <label>
          <span>服务商</span>
          <select
            value={custom ? 'custom' : service?.id ?? ''}
            onChange={(e) => selectService(e.currentTarget.value)}
          >
            {!custom && !service && <option value="" disabled>请选择服务</option>}
            {services.map((item) => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}
            <option value="custom">自定义服务</option>
          </select>
        </label>

        {custom ? (
          <label>
            <span>显示名称</span>
            <input
              value={route.label}
              onChange={(e) => onChange({ ...route, label: e.currentTarget.value })}
            />
          </label>
        ) : (
          <label>
            <span>地区</span>
            <select
              value={preset?.provider ?? ''}
              disabled={!service || service.routes.length < 2}
              onChange={(e) => {
                const next = service?.routes.find((r) => r.provider === e.currentTarget.value);
                if (service && next) onChange({ ...next, label: service.name });
              }}
            >
              {!preset && <option value="">尚未选择服务</option>}
              {service?.routes.map((r) => (
                <option key={r.provider} value={r.provider}>{r.region}</option>
              ))}
            </select>
          </label>
        )}
      </div>

      <div className="ma-pair">
        <label>
          <span>服务地址</span>
          <input
            type="url"
            value={route.baseUrl}
            readOnly={!custom}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => onChange({ ...route, baseUrl: e.currentTarget.value })}
          />
        </label>
        <label>
          <span>API 格式</span>
          <select
            value={route.api}
            disabled={!custom}
            onChange={(e) => {
              const format = formats.find(([api]) => api === e.currentTarget.value);
              if (format) onChange({ ...route, api: format[0] });
            }}
          >
            {formats.map(([api, name]) => (
              <option key={api} value={api}>{name}</option>
            ))}
          </select>
        </label>
      </div>

      {custom && (
        <p className={endpoint && !operator ? 'ma-warn' : 'ma-note'}>
          {!endpoint
            ? '请填写 HTTPS 地址，本机回环可使用 HTTP。地址中不能带有密钥或查询参数。'
            : operator
              ? `此地址的直接提供方是 ${operator.name}。`
              : `无法识别 ${endpoint.origin} 的直接提供方。请先核对地址归属，再提交凭据。`}
        </p>
      )}
      {!custom && service && !routeReady && (
        <p className="ma-warn">当前连接与平台配置不一致，请重新选择服务。</p>
      )}

      <ConnectionFields
        key={JSON.stringify([route.provider, route.baseUrl, route.api, route.region])}
        custom={custom}
        plan={operator ? plans[operator.id] : undefined}
        unknownOrigin={custom && endpoint && !operator ? endpoint.origin : undefined}
        routeReady={routeReady}
        busy={busy}
        onConnect={onConnect}
      />
    </fieldset>
  );
}

function ConnectionFields({
  custom, plan, unknownOrigin, routeReady, busy, onConnect,
}: {
  custom: boolean;
  plan: string | undefined;
  unknownOrigin: string | undefined;
  routeReady: boolean;
} & Pick<Props, 'busy' | 'onConnect'>) {
  const [dedicated, setDedicated] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [key, setKey] = useState('');
  const [rows, setRows] = useState<HeaderRow[]>([]);
  const nextId = useRef(0);

  const entries = rows.map(({ name, value }) => [name.trim(), value.trim()] as const);
  const names = entries.map(([name]) => name.toLowerCase());
  const invalidName = names.some((name) => name !== '' && !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name));
  const duplicate = names.some((name, i) => name !== '' && names.indexOf(name) !== i);
  const canConnect =
    !busy && !dedicated && routeReady && !!key.trim() && (!unknownOrigin || confirmed) &&
    !invalidName && !duplicate && entries.every(([name, value]) => name && value && !/[\0\r\n]/.test(value));

  function editHeader(id: number, patch: Partial<Pick<HeaderRow, 'name' | 'value'>>) {
    setRows((current) => current.map((row) => row.id === id ? { ...row, ...patch } : row));
  }

  return (
    <form
      className="ma-stack"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canConnect) return;
        if (custom && entries.length) onConnect(key.trim(), Object.fromEntries(entries));
        else onConnect(key.trim());
      }}
    >
      {plan && (
        <label>
          <span>服务类型</span>
          <select
            value={dedicated ? 'plan' : 'standard'}
            onChange={(e) => {
              setDedicated(e.currentTarget.value === 'plan');
              setKey('');
              setRows([]);
              setConfirmed(false);
            }}
          >
            <option value="standard">标准 API</option>
            <option value="plan">{plan}（专用计划）</option>
          </select>
        </label>
      )}

      {dedicated ? (
        <p className="ma-warn">
          {plan} 尚未向 Friend 通用任务开放。请选择“标准 API”，并使用标准 API 的密钥继续。
        </p>
      ) : (
        <>
          {unknownOrigin && (
            <label className="ma-line">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.currentTarget.checked)}
              />
              <span>我已核对地址，同意将 API Key 和所填请求头发送到 {unknownOrigin}。</span>
            </label>
          )}

          <label>
            <span>API Key</span>
            <input
              type="password"
              value={key}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => setKey(e.currentTarget.value)}
            />
          </label>

          {custom && (
            <div className="ma-stack">
              <div className="ma-line">
                <span>自定义请求头（可选）</span>
                <button
                  type="button"
                  onClick={() => {
                    const id = nextId.current++;
                    setRows((current) => [...current, { id, name: '', value: '' }]);
                  }}
                >
                  添加请求头
                </button>
              </div>

              {rows.map((row, i) => (
                <div className="ma-line" key={row.id}>
                  <div className="ma-pair">
                    <label>
                      <span>请求头名称</span>
                      <input
                        value={row.name}
                        autoCapitalize="none"
                        spellCheck={false}
                        onChange={(e) => editHeader(row.id, { name: e.currentTarget.value })}
                      />
                    </label>
                    <label>
                      <span>请求头值</span>
                      <input
                        type="password"
                        value={row.value}
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        onChange={(e) => editHeader(row.id, { value: e.currentTarget.value })}
                      />
                    </label>
                  </div>
                  <button
                    type="button"
                    aria-label={`删除第 ${i + 1} 个请求头`}
                    onClick={() => setRows((current) => current.filter((r) => r.id !== row.id))}
                  >
                    删除
                  </button>
                </div>
              ))}
              {(invalidName || duplicate) && (
                <p className="ma-warn">
                  {invalidName ? '请求头名称包含无效字符。' : '请求头名称不能重复，大小写不作区分。'}
                </p>
              )}
            </div>
          )}
        </>
      )}

      <div className="ma-bar">
        <button type="submit" className="ma-primary" disabled={!canConnect}>获取模型</button>
      </div>
    </form>
  );
}
