/** Validate and normalize a model-only HTTP(S) proxy URL. Empty means direct. */
export function normalizeModelProxy(value: unknown): string {
  if (typeof value !== 'string') throw Error('代理地址无效');
  const text = value.trim();
  if (!text) return '';
  if (text.length > 2048 || /[\s\u0000-\u001f\u007f]/u.test(text)) throw Error('代理地址无效');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw Error('请输入有效的代理地址');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw Error('代理地址需要以 http:// 或 https:// 开头');
  if (!url.hostname || url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw Error('代理地址不能包含用户信息、路径、查询参数或片段');
  return url.href.replace(/\/+$/, '');
}
