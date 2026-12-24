import { fetchWebPage } from '../web/fetch';
import type { BrowserSettingsStore } from './browser-settings';

/** Read-only public web preview; no remote scripts run in the application. */
export function createPiBrowser(
  _settings?: BrowserSettingsStore,
  fetchPage: typeof fetchWebPage = fetchWebPage,
) {
  return {
    async open(_id: string, url: string) {
      return fetchPage(url, 50_000);
    },
    close() {},
  };
}
