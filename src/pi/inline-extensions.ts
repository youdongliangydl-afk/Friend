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

export async function loadInlineExtensions(
  factories: ExtensionFactory[],
  cwd: string,
): Promise<LoadExtensionsResult> {
  const runtime = createExtensionRuntime();
  const extensions: Extension[] = [];
  if (factories.length) {
    // Pi 1.11.0's package exports do not expose its inline factory loader.
    // DefaultResourceLoader resolves disk resources before loading factories.
    // Use the installed SDK's native factory loader to keep resource discovery
    // disabled. Resolving relative to the SDK entry also works in the packaged worker.
    const entry = import.meta.resolve('@earendil-works/pi-coding-agent');
    const { loadExtensionFromFactory } = (await import(
      new URL('./core/extensions/loader.js', entry).href
    )) as { loadExtensionFromFactory: LoadFactory };
    const eventBus = createEventBus();
    for (const [index, factory] of factories.entries()) {
      extensions.push(
        await loadExtensionFromFactory(factory, cwd, eventBus, runtime, `<inline:${index + 1}>`),
      );
    }
  }
  return { extensions, errors: [], runtime };
}
