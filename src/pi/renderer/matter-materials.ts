import type { MatterRecord, Task } from '../shared';
import { taskDeliveries, type TaskFile } from './assistant-desk';

interface MaterialBase {
  key: string;
  /** The matter that owns this row; row keys and actions must never cross matters. */
  matterId: string;
  /** Distinguishing matter label shown by the cross-matter library. */
  sourceLabel?: string;
  groupKey: string;
  groupLabel: string;
  name: string;
  type: string;
  at?: number;
  path: string;
}
export interface LibraryMaterialSource {
  record: MatterRecord;
  tasks: Task[];
  label: string;
}
export type MatterMaterialRow = MaterialBase &
  (
    | { kind: 'reference'; index: number; bytes: number }
    | { kind: 'delivery'; task: Task; file: TaskFile; ordinal: number; latest: boolean }
  );
export type MaterialView = 'task' | 'time';
export interface MaterialGroup {
  key: string;
  label: string;
  rows: MatterMaterialRow[];
}

export type MaterialCategory = 'document' | 'sheet' | 'slide' | 'image' | 'code' | 'media' | 'other';
export const materialCategoryOrder: MaterialCategory[] = [
  'document',
  'sheet',
  'slide',
  'image',
  'code',
  'media',
  'other',
];
export const materialCategoryLabels: Record<MaterialCategory, string> = {
  document: '文档',
  sheet: '表格',
  slide: '演示',
  image: '图片',
  code: '代码',
  media: '音视频',
  other: '其他',
};
const materialCategoryExtensions: Record<MaterialCategory, string[]> = {
  document: 'md markdown mdx txt text pdf doc docx rtf odt pages'.split(' '),
  sheet: 'csv tsv xls xlsx xlsm xlsb ods numbers'.split(' '),
  slide: 'ppt pptx pptm key odp'.split(' '),
  image: 'png jpg jpeg gif webp svg bmp ico tif tiff heic heif avif psd'.split(' '),
  code: 'js jsx ts tsx mjs cjs json jsonc html htm css scss sass less py rb go rs java kt kts c cc cpp cxx h hpp cs php sh bash zsh fish yml yaml toml xml sql swift m mm vue svelte dart lua r scala pl ex exs erl hs clj ipynb'.split(
    ' ',
  ),
  media: 'mp3 wav flac aac ogg m4a wma opus amr mp4 mov mkv avi webm m4v flv wmv mpg mpeg 3gp ogv'.split(' '),
  other: [],
};
const categoryByExtension = new Map<string, MaterialCategory>();
for (const category of materialCategoryOrder)
  for (const extension of materialCategoryExtensions[category]) categoryByExtension.set(extension, category);

const baseName = (path: string) => path.replace(/\/$/, '').split(/[\\/]/).filter(Boolean).pop() || path;
export function materialType(name: string) {
  const suffix = name.match(/\.([^.\/\\]+)$/)?.[1];
  return suffix ? suffix.toUpperCase() : '文件';
}

export function materialCategory(name: string): MaterialCategory {
  const suffix = baseName(name)
    .match(/\.([^.\/\\]+)$/)?.[1]
    ?.toLocaleLowerCase();
  return (suffix && categoryByExtension.get(suffix)) || 'other';
}

export function materialCategoryLabel(category: MaterialCategory) {
  return materialCategoryLabels[category];
}

export function materialCategories(rows: MatterMaterialRow[]): MaterialCategory[] {
  const present = new Set(rows.map((row) => materialCategory(row.name)));
  return materialCategoryOrder.filter((category) => present.has(category));
}

export function materialCategoryCounts(rows: MatterMaterialRow[]): Record<MaterialCategory, number> {
  const counts = Object.fromEntries(materialCategoryOrder.map((category) => [category, 0])) as Record<
    MaterialCategory,
    number
  >;
  for (const row of rows) counts[materialCategory(row.name)] += 1;
  return counts;
}

function matterSourceRows(
  record: MatterRecord,
  tasks: Task[],
  showAll: boolean,
  sourceLabel?: string,
): MatterMaterialRow[] {
  const library = sourceLabel !== undefined;
  const label = sourceLabel ?? '';
  const rows: MatterMaterialRow[] = tasks.flatMap((task) =>
    taskDeliveries(task).flatMap((versions) =>
      (showAll ? versions : versions.slice(0, 1)).map((file, index) => ({
        kind: 'delivery',
        key: JSON.stringify([
          record.id,
          'delivery',
          task.id,
          file.sessionId,
          file.path,
          file.version ?? file.at,
        ]),
        matterId: record.id,
        ...(library ? { sourceLabel: label } : {}),
        groupKey: library ? JSON.stringify(['task', record.id, task.id]) : JSON.stringify(['task', task.id]),
        groupLabel: task.title,
        name: baseName(file.path),
        path: file.path,
        at: file.at,
        type: materialType(file.path),
        task,
        file,
        ordinal: versions.length - index,
        latest: index === 0,
      })),
    ),
  );
  rows.push(
    ...record.references.map(
      (file, index): MatterMaterialRow => ({
        kind: 'reference',
        key: JSON.stringify([record.id, 'reference', index, file.name]),
        matterId: record.id,
        ...(library ? { sourceLabel: label } : {}),
        groupKey: library ? JSON.stringify(['reference', record.id]) : 'reference',
        groupLabel: '参考资料',
        name: file.name,
        path: file.name,
        type: materialType(file.name),
        at: file.at,
        index,
        bytes: file.bytes,
      }),
    ),
  );
  return rows;
}

export function matterMaterialRows(
  record: MatterRecord,
  tasks: Task[],
  showAll: boolean,
): MatterMaterialRow[] {
  return matterSourceRows(record, tasks, showAll);
}

/** Rows for every source matter; references keep their owning matter and original index. */
export function libraryMaterialRows(sources: LibraryMaterialSource[], showAll: boolean): MatterMaterialRow[] {
  return sources.flatMap((source) =>
    matterSourceRows(source.record, source.tasks, showAll, source.label.trim() || source.record.title),
  );
}

export function materialTypes(rows: MatterMaterialRow[]) {
  return [...new Set(rows.map((row) => row.type))].sort();
}

export function filterMaterials(
  rows: MatterMaterialRow[],
  query: string,
  type: string,
  starredOnly: boolean,
  stars: Set<string>,
) {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter(
    (row) =>
      (!type || row.type === type) &&
      (!starredOnly || stars.has(row.key)) &&
      terms.every((term) =>
        `${row.path}\n${row.groupLabel}\n${row.type}\n${row.sourceLabel ?? ''}`
          .toLocaleLowerCase()
          .includes(term),
      ),
  );
}

function dateGroup(at: number | undefined, now: Date) {
  if (!at || !Number.isFinite(at)) return { key: 'unknown', label: '时间未记录' };
  const date = new Date(at);
  if (date.toDateString() === now.toDateString()) return { key: 'today', label: '今天' };
  const week = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  if (date >= week && date <= now) return { key: 'week', label: '本周' };
  const month = new Date(now.getFullYear(), now.getMonth(), 1);
  if (date >= month && date <= now) return { key: 'month', label: '本月' };
  return {
    key: `${date.getFullYear()}-${date.getMonth() + 1}`,
    label: `${date.getFullYear()}年${date.getMonth() + 1}月`,
  };
}
export function groupMaterials(
  rows: MatterMaterialRow[],
  view: MaterialView,
  now = new Date(),
): MaterialGroup[] {
  const groups = new Map<string, MaterialGroup>();
  const sorted = [...rows].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  for (const row of view === 'time' ? sorted : rows) {
    const { key, label } =
      view === 'time' ? dateGroup(row.at, now) : { key: row.groupKey, label: row.groupLabel };
    // A library may contain equal task or reference names from different matters.
    const groupLabel = view === 'task' && row.sourceLabel ? `${row.sourceLabel} · ${label}` : label;
    if (!groups.has(key)) groups.set(key, { key, label: groupLabel, rows: [] });
    groups.get(key)!.rows.push(row);
  }
  if (view === 'task')
    for (const group of groups.values()) group.rows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return [...groups.values()];
}

export const materialStarsKey = 'friend.pi.matter-material-stars.v1';
type StarStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export function clearMaterialStars(storage: StarStorage) {
  try {
    storage.removeItem(materialStarsKey);
  } catch {
    /* Storage may be unavailable. */
  }
}
export function loadMaterialStars(storage: StarStorage, owner?: string): Set<string> {
  try {
    const data = JSON.parse(storage.getItem(materialStarsKey) || 'null');
    if (
      owner &&
      data?.owner === owner &&
      Array.isArray(data.keys) &&
      data.keys.every((key: unknown) => typeof key === 'string')
    ) {
      return new Set(data.keys);
    }
  } catch {
    /* Invalid preferences are discarded. */
  }
  clearMaterialStars(storage);
  return new Set();
}
export function saveMaterialStars(storage: StarStorage, owner: string, keys: Set<string>) {
  try {
    storage.setItem(materialStarsKey, JSON.stringify({ owner, keys: [...keys] }));
  } catch {
    /* Stars remain usable in this window. */
  }
}
