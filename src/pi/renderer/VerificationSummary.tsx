import type { Message } from '../shared';
import { parseVerification, type VerificationCheck } from '../verification-receipt';

const labels: Record<string, string> = {
  path: '文件路径', readable: '可读取', content: '内容格式',
  sha256: '文件指纹', size: '文件大小', requiredText: '必要文本',
};

function checkDetails(check: VerificationCheck) {
  return (
    <>
      {check.kind && <span>类型 {check.kind}</span>}
      {check.expected !== undefined && <span>期望 {String(check.expected)}</span>}
      {check.actual !== undefined && <span>实际 {String(check.actual)}</span>}
      {check.rows !== undefined && <span>行数 {check.rows}</span>}
      {check.columns !== undefined && <span>列数 {check.columns}</span>}
      {check.detail && <p>{check.detail}</p>}
      {check.error && <p>{check.error}</p>}
      {check.missing && check.missing.length > 0 && (
        <p>
          缺少
          {check.missing.map((item, index) => (
            <code key={`${index}:${item}`}>{item}</code>
          ))}
        </p>
      )}
    </>
  );
}

export function VerificationSummary({ message }: { message: Message }) {
  const result = parseVerification(message);
  if (!result) return null;
  const groups = [
    { status: 'failed' as const, label: '失败' },
    { status: 'unverified' as const, label: '未核实' },
    { status: 'passed' as const, label: '已验证' },
  ].map((group) => ({
    ...group,
    checks: result.checks.filter((check) => check.status === group.status),
  }));
  return (
    <details className="pi-verification-summary">
      <summary>
        <strong className={result.verified ? 'is-passed' : 'is-failed'}>
          {result.verified ? '核验通过' : '核验未通过'}
        </strong>
        <span>{result.checks.length} 项检查</span>
        <span>类型 {result.format}</span>
        <span>大小 {result.size === null ? '未知' : `${result.size} 字节`}</span>
      </summary>
      <div className="pi-verification-body">
        <p className="pi-verification-path">
          <span>文件</span>
          <code>{result.path}</code>
        </p>
        {groups.map(
          (group) =>
            group.checks.length > 0 && (
              <section key={group.status} className={`pi-verification-group is-${group.status}`}>
                <h3>
                  {group.label} {group.checks.length}
                </h3>
                <ol>
                  {group.checks.map((check) => (
                    <li key={check.name}>
                      <div className="pi-verification-item-heading">
                        <code>{labels[check.name]}</code>
                        <span>{group.status === 'passed' ? '已通过' : group.label}</span>
                      </div>
                      <div className="pi-verification-item-details">{checkDetails(check)}</div>
                    </li>
                  ))}
                </ol>
              </section>
            ),
        )}
      </div>
    </details>
  );
}
