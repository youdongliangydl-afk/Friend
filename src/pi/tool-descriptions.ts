import { requestHelp } from './request-help';
import { editDeclaration } from './edit-series';
import type { SystemMessage, Tool } from '@earendil-works/pi-ai';

// Keep Pi registrations and historical tool deltas stable. The shorter wording
// is used only on a model request with the exact same built-in declaration.
export const toolDescriptions = {
  read: {
    registered: 'Read one UTF-8 file or extract DOCX/XLSX/PPTX/PDF text (2 MiB limit, no OCR or visual verification). documentText identifies extracted content. size and sha256 always refer to original bytes. For truncated reads continue with nextOffset and sha256 as expectedHash. For grep hits use 1-based inclusive startLine/endLine.',
    request: 'Read one workspace-relative UTF-8 file or extract DOCX/XLSX/PPTX/PDF text (documentText). 2 MiB, no OCR or visual checks. size/sha256 refer to original bytes. On truncation set offset=nextOffset, expectedHash=sha256. For grep use 1-based inclusive startLine/endLine.',
  },
  list: {
    registered: 'List files and directories inside the workspace. Results can be truncated.',
    request: 'List workspace files and folders. May truncate.',
  },
  grep: {
    registered: 'Find literal text in one relative file or a directory tree (path defaults to "."). Returns paths and 1-based line numbers for read.',
    request: 'Literal search in a relative file or tree (default "."). Returns paths and 1-based lines for read.',
  },
  write: {
    registered: 'Create a new UTF-8 workspace file under host approval policy. Use edit for existing files.',
    request: 'Under host approval policy create a new UTF-8 file. Use relative paths. Edit existing files via edit.',
  },
  edit: {
    registered: 'Replace an exact unique text span in an existing workspace file under host approval policy.',
    request: 'Replace one exact unique span under host approval policy. Existing files, relative paths only.',
  },
  run_shell: {
    registered: 'Run one shell command under host approval policy in a workspace-relative working directory. Shell commands can execute arbitrary host code. Optional timeoutMs (1000 to 86400000) sets the time limit; the default is 30000.',
    request: 'Run one shell command under host approval policy. Workspace-relative cwd. Can run arbitrary host code. timeoutMs defaults to 30000.',
  },
  run_tests: {
    registered: 'Run the current project package.json scripts.test after host approval of the exact script. No arguments.',
    request: 'Run project package.json scripts.test after host approval of the exact script. No arguments.',
  },
  read_image: {
    registered: 'Read a workspace raster image (PNG, JPEG, GIF or WebP) and return it as an image for visual inspection. Use this instead of read when you need to see a screenshot, design, or test snapshot. Returns path, size and sha256 as text plus one image block.',
    request: 'Inspect a workspace PNG/JPEG/GIF/WebP. Use instead of read for screenshots, designs or test snapshots. Returns an image block plus path, size, sha256 as text.',
  },
  show_image: {
    registered: 'Show an existing workspace raster image in its preview card, with an optional caption.',
    request: 'Preview an existing workspace raster image card with optional caption.',
  },
  verify_deliverable: {
    registered: 'Verify an actual workspace deliverable file. For PDF, inspect each page’s drawing instructions and extracted text with PDF.js, reporting page count, short previews and blank or unreadable pages. Pass pdf.pageCount for an exact count and pdf.footers as [{page,text?}] for bottom-of-page text inside the crop box (1-based pages). Each requiredText must occur on an individual page. Verify visual appearance separately. Also supports Office text, JSON, CSV and UTF-8 content, optional expectedSize and expectedSha256. Failures and unverified checks never count as success. Use a relative workspace path.',
    request: 'Verify a workspace-relative file (Office text, JSON, CSV, UTF-8, PDF). Optional expectedSize/expectedSha256. PDF.js checks drawing commands and extracted text per page, reports count, previews, blank or unreadable pages. Use pdf.pageCount for exact count, pdf.footers [{page,text?}] for crop-box bottom text (1-based). Each requiredText must occur on one page. Check visuals separately. Failed or unverified checks never pass.',
  },
  update_plan: {
    registered: 'Persist task progress as ordered plan steps. This updates progress only, and does not grant execution permission.',
    request: 'Save ordered progress steps. Grants no execution permission.',
  },
  confirm_plan: {
    registered: 'Submit one detailed Markdown plan for user approval. Provide a short title and summary, scope, publication (whether publishing or sending is planned), approach, pending steps, verification criteria and risks. Do not write the plan to the project. File and command permissions remain separate.',
    request: 'Request user approval for one detailed Markdown plan with short title and summary, scope, publication or sending intent, approach, pending steps, verification criteria and risks. Keep the plan out of project files. File and command permissions stay separate.',
  },
  show_chart: {
    registered: 'Display a JSON ECharts option as a chart card. No JavaScript functions or external effects.',
    request: 'Show an ECharts JSON card. No JS functions or external effects.',
  },
} as const;

export function requestDescriptions(builtins: readonly Tool[], remote: readonly { name: string }[] = []) {
  const matches = new Map<string, { registered: string; request: string; schema: string }>();
  for (const tool of builtins) {
    if (!Object.hasOwn(toolDescriptions, tool.name) || remote.some(t => t.name === tool.name)) continue;
    const text = toolDescriptions[tool.name as keyof typeof toolDescriptions];
    // Customized variants such as a managed local shell have extra restrictions.
    if (text.registered !== tool.description || tool.constrainedSampling !== undefined) continue;
    matches.set(tool.name, { ...text, schema: JSON.stringify(tool.parameters) });
  }
  return (message: SystemMessage, directWork = false): SystemMessage => {
    const tools = message.toolsAdded;
    if (!tools?.length || !matches.size) return message;
    let copy: Tool[] | undefined;
    for (const [i, tool] of tools.entries()) {
      const help = matches.get(tool.name);
      if (!help || tool.description !== help.registered || tool.constrainedSampling !== undefined ||
          JSON.stringify(tool.parameters) !== help.schema) continue;
      const updated = { ...tool, description: help.request };
      (copy ??= tools.slice())[i] = !directWork ? updated :
        tool.name === 'edit' ? editDeclaration(updated) : requestHelp(updated);
    }
    return copy ? { ...message, toolsAdded: copy } : message;
  };
}
