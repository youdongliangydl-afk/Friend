import {
  createEventBus,
  createExtensionRuntime,
  type EventBus,
  type Extension,
  type ExtensionFactory,
  type ExtensionRuntime,
  type LoadExtensionsResult,
} from '@earendil-works/pi-coding-agent';

type LoadFactory = (
  factory: ExtensionFactory,
  cwd: string,
  eventBus: EventBus,
  runtime: ExtensionRuntime,
  extensionPath: string,
) => Promise<Extension>;

// Pi 1.11.0 exports no standalone factory loader. Even with noSkills and
// noExtensions, DefaultResourceLoader resolves ~/.agents/skills first.
// Keep this one private import local until Pi exposes a discovery-free entry.
async function inlineFactoryLoader(): Promise<LoadFactory> {
  const entry = import.meta.resolve('@earendil-works/pi-coding-agent');
  const loader = await import(new URL('./core/extensions/loader.js', entry).href);
  if (typeof loader.loadExtensionFromFactory !== 'function')
    throw new Error('Pi 无法独立加载内置扩展，已停止创建会话');
  return loader.loadExtensionFromFactory;
}

export async function loadInlineExtensions(
  factories: ExtensionFactory[],
  cwd: string,
): Promise<LoadExtensionsResult> {
  const runtime = createExtensionRuntime();
  const extensions: Extension[] = [];
  if (!factories.length) return { extensions, errors: [], runtime };

  const load = await inlineFactoryLoader();
  const eventBus = createEventBus();
  try {
    for (const [index, factory] of factories.entries()) {
      const path = `<inline:${index + 1}>`;
      const extension = await load(factory, cwd, eventBus, runtime, path);
      if (extension?.path !== path || !(extension.handlers instanceof Map) || !(extension.tools instanceof Map))
        throw new Error('Pi 内置扩展接口不匹配，已停止创建会话');
      extensions.push(extension);
    }
    return { extensions, errors: [], runtime };
  } catch (error) {
    // A later factory failed. Retire earlier registrations and their listeners too.
    runtime.invalidate();
    throw error;
  }
}
