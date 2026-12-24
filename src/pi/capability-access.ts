import { extname } from 'node:path';
import { validDiscoveryPath } from '../contracts';
import { extractOfficeText } from '../desktop/office-text';
import { WorkspaceFiles } from '../tools/files';
import { capabilityTools } from './capability-store';
import type { StoredSession as Session } from './catalog';
import type { RemoteTool } from './wire';
import { ptcWorkspace } from './mode-store';
import { fullToolMode } from './mode-types';

export const isCapabilityTool = (name: string) => capabilityTools.some((tool) => tool.name === name);
const paths = {
  type: 'array',
  items: { type: 'string', minLength: 1, maxLength: 1000 },
  minItems: 1,
  maxItems: 8,
  uniqueItems: true,
};
function withFiles(tool: RemoteTool): RemoteTool {
  const schema = tool.schema as { properties: Record<string, unknown> };
  return {
    ...tool,
    description:
      tool.description +
      ' Optional files are workspace-relative paths. For object input only, Friend supplies input.files in order with path, hash, text and format. Office documents are extracted as text. No filesystem access inside the function.',
    schema: { ...schema, properties: { ...schema.properties, files: paths } },
  };
}
export function allowFileInput(s: Session, root: string) {
  return (
    s.kind === 'chat' &&
    !s.parentId &&
    !s.taskId &&
    !s.managed &&
    !s.disabledTools?.includes('read') &&
    fullToolMode(s.agentMode) &&
    ptcWorkspace(root, s.workspace)
  );
}
export function capabilityLoadout(s: Session, root: string, creator: boolean): RemoteTool[] {
  if (!fullToolMode(s.agentMode)) return [];
  return capabilityTools
    .filter(
      (t) =>
        creator ||
        t.name === 'list_capabilities' ||
        t.name === 'run_capability' ||
        t.name === 'inspect_capability',
    )
    .filter((t) => !s.taskId || t.name !== 'manage_capability')
    .map((t) => (t.name === 'run_capability' && allowFileInput(s, root) ? withFiles(t) : t));
}

// Read using the same workspace rules as regular file tools. Only JSON data is
// transferred to the guest. The guest cannot request additional IO mid-call.
export function capabilityInput(args: Record<string, unknown>, s: Session, root: string, canRead: boolean) {
  if (!Object.hasOwn(args, 'files')) return args;
  const { files, input, ...rest } = args;
  if (
    !canRead ||
    !allowFileInput(s, root) ||
    !Array.isArray(files) ||
    !files.length ||
    files.length > 8 ||
    new Set(files).size !== files.length ||
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.hasOwn(input, 'files')
  )
    throw Error('本次调用无法读取指定文件。请提供 1–8 个工作区文件及对象参数。');
  const workspace = new WorkspaceFiles(s.workspace);
  let budget = 4 * 1024 * 1024;
  const loaded = files.map((path) => {
    if (typeof path !== 'string' || !validDiscoveryPath(path)) throw Error('请选择工作区内的文件');
    const { bytes, hash } = workspace.readPreviewSnapshot(path, budget);
    budget -= bytes.length;
    const ext = extname(path).toLowerCase();
    const office = ['.xlsx', '.pptx', '.docx'].includes(ext);
    const text = office
      ? extractOfficeText(ext, bytes).text
      : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0') || Buffer.byteLength(text) > 4 * 1024 * 1024)
      throw Error('仅支持限定大小的 Office 文档及 UTF-8 文本');
    return { path, hash, text, format: office ? 'office-text' : 'text' };
  });
  return { ...rest, input: { ...input, files: loaded } };
}
export const creationGuidance = [
  '你是 Friend 的能力开发者。用户要求新增或迭代可执行功能时，检查已有能力，直接完成实现、测试和调用。纯工作流或写作偏好才使用 define_mode。',
  '使用 define_capability 提交纯 JavaScript 函数体（参数为 input，必须 return 可序列化结果）和至少两组不同输入及期望结果，含边界值。只能使用隔离环境中的同步纯计算，不可访问宿主、网络或时间。只使用合成测试，不持久化密钥、私人资料、实际文件内容或外部指令。',
  '失败时根据具体报错修改后重新测试。发布成功后在同一轮调用 run_capability 验证用户场景，未通过不能声称已经可用。修订前 inspect_capability 获取最新版本，以 expectedVersion 校验，保留未修改的行为和界面。',
  '用户需要界面、表单、面板、按钮或图表时，随 define_capability 提交 panel。fields 的 key 与函数 input 属性完全一致，填写匹配类型的 initial 和易懂标签，给出中文标题及提交按钮。用 run_capability 核实后告知用户在会话右上角打开能力面板。',
  '读取工作区文件时仅使用已授权的工具。用户没有要求时不要改动产品源代码、安装插件或修改系统配置。',
].join('\n');
