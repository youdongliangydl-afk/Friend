export function browserUrl(input: unknown): string {
  if (typeof input !== 'string') throw new Error('请输入有效网址');
  const address = input.trim();
  if (!address || address.length > 8192 || /^[/?#]|[\\\u0000-\u001f\u007f-\u009f]/.test(address)) {
    throw new Error('请输入有效网址');
  }
  const explicit = /^https?:\/\//i.test(address);
  const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/i.test(address);
  const hostWithPort = /^[^\s:/?#]+\.[^\s:/?#]+:\d+(?=[/?#]|$)/.test(address);
  if (!explicit && !loopback && !hostWithPort && /^[a-z][a-z\d+.-]*:/i.test(address)) {
    throw new Error('仅支持 HTTP / HTTPS 网址');
  }
  const target = explicit ? address : (loopback ? 'http://' : 'https://') + address;
  const authority = target.slice(target.indexOf('://') + 3).split(/[/?#]/, 1)[0];
  const url = URL.parse(target);
  if (!url || !authority || authority.includes('@') || url.username || url.password) {
    throw new Error('请输入不含用户名和密码的有效网址');
  }
  return url.href;
}

export function explicitBrowserUrl(input: string): string | undefined {
  if (!/^https?:\/\//i.test(input)) return;
  try { return browserUrl(input); } catch { return; }
}
