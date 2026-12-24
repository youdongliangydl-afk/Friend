// This function is serialized into a static, opaque-origin sandbox document.
// Do not close over any Electron, Node, or application state. The parent transfers
// a single per-frame port. The only outbound messages are bounded view data.
export function bootCard() {
  window.addEventListener('message', function init(event) {
    if (event.source !== parent || !event.ports[0] || typeof event.data?.html !== 'string') return;
    window.removeEventListener('message', init);
    const port = event.ports[0];
    const send = port.postMessage.bind(port);
    const { html, saved } = event.data;
    if (event.data.preview) {
      // Only Chromium's script-removing HTML sanitizer can populate a preview.
      // A runtime without it displays the progress title alone.
      const target = document.body as HTMLElement & { setHTML?(source: string): void };
      target.inert = true;
      const draw = (markup: string) => {
        if (!target.setHTML || !markup) return;
        target.setHTML(markup);
        send({ height: target.offsetHeight });
      };
      port.onmessage = (event) => draw(event.data);
      draw(html);
      return;
    }
    let timer = 0;
    let failed = false;
    function fail(event?: Event) {
      const kind =
        event instanceof ErrorEvent && event.error instanceof ReferenceError
          ? 'reference'
          : event instanceof ErrorEvent && event.error instanceof SyntaxError
            ? 'syntax'
            : 'runtime';
      if (!failed) send({ type: 'error', kind });
      failed = true;
    }
    window.addEventListener('error', fail);
    window.addEventListener('unhandledrejection', fail);
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.isTrusted && e.key === 'Escape') send({ type: 'escape' });
      },
      true,
    );
    // CSP handles resource loads. Also disable peer connections, file pickers
    // and active user prompts which don't require a resource fetch.
    for (const key of [
      'RTCPeerConnection',
      'webkitRTCPeerConnection',
      'WebTransport',
      'showOpenFilePicker',
      'showSaveFilePicker',
      'showDirectoryPicker',
      'PaymentRequest',
      'alert',
      'prompt',
      'confirm',
      'print',
      'open',
    ]) {
      Object.defineProperty(window, key, { value: undefined, configurable: false, writable: false });
    }
    window.addEventListener(
      'click',
      (e) => {
        if (e.composedPath().some((n) => n instanceof Element && n.matches('a,area,input[type=file]')))
          e.preventDefault();
      },
      true,
    );
    window.addEventListener('drop', (e) => e.preventDefault(), true);
    window.addEventListener('submit', (e) => e.preventDefault(), true);

    type Field = HTMLInputElement | HTMLSelectElement;
    function fields() {
      return Array.from(
        document.querySelectorAll<Field>(
          'input[type=range],input[type=number],input[type=radio],input[type=checkbox],select',
        ),
      ).slice(0, 40);
    }
    function checkable(field: Field): field is HTMLInputElement {
      return field.type === 'checkbox' || field.type === 'radio';
    }
    function fieldKey(field: Field, index: number) {
      return field.type + ':' + (field.id || field.name || index) + (checkable(field) ? ':' + field.value : '');
    }
    function report() {
      if (failed) return;
      const values: [string, string][] = [];
      const choices: string[] = [];
      fields().forEach((field, i) => {
        const key = fieldKey(field, i);
        const check = checkable(field);
        const value = check ? String(field.checked) : field.value;
        if (key.length > 96 || value.length > 96) return;
        values.push([key, value]);
        if (check && !field.checked) return;
        const label = (
          field.getAttribute('aria-label') ||
          (field.type === 'radio' ? field.name : '') ||
          field.labels?.[0]?.textContent ||
          field.name ||
          field.id ||
          '参数 ' + (i + 1)
        )
          .trim()
          .replace(/\s+/g, ' ')
          .slice(0, 60);
        choices.push(
          label +
            ' ' +
            (field instanceof HTMLSelectElement
              ? field.selectedOptions[0]?.textContent?.slice(0, 80)
              : field.value),
        );
      });
      send({
        type: 'view',
        height: Math.ceil(document.body.getBoundingClientRect().height),
        selection: choices.join('，').slice(0, 1000),
        values,
      });
    }
    function update() {
      if (timer) return;
      timer = window.setTimeout(() => {
        timer = 0;
        report();
      }, 70);
    }
    // Model markup is parsed only here. Scripts are installed after all elements
    // are present. No source URLs, permissions or host callbacks are inherited.
    try {
      const template = document.createElement('template');
      template.innerHTML = html;
      const fragment = template.content;
      fragment
        .querySelectorAll(
          'meta,link,base,object,embed,iframe,frame,webview,input[type=file],input[type=password]',
        )
        .forEach((n) => n.remove());
      const scripts = Array.from(
        fragment.querySelectorAll(
          'script:not([type]),script[type="text/javascript"],script[type="application/javascript"]',
        ),
      );
      scripts.forEach((s) => s.remove());
      document.body.replaceChildren(fragment);
      // Opaque frames can follow the OS even when the app explicitly forces the
      // other appearance. Match the host's choice without rebuilding controls.
      const queries = Array.from(document.styleSheets).flatMap((sheet) =>
        Array.from(sheet.cssRules)
          .filter((r): r is CSSMediaRule => r instanceof CSSMediaRule)
          .map((rule) => ({ rule, source: rule.media.mediaText })),
      );
      function theme(mode: unknown) {
        if (mode !== 'light' && mode !== 'dark') return;
        document.documentElement.style.colorScheme = mode;
        for (const { rule, source } of queries) {
          if (!source.includes('prefers-color-scheme')) continue;
          rule.media.mediaText = source.replace(/\(prefers-color-scheme:\s*(light|dark)\)/g, (_, choice) =>
            choice === mode ? '(min-width: 0px)' : '(max-width: 0px)',
          );
        }
      }
      theme(event.data.theme);
      port.onmessage = (event) => theme(event.data?.theme);
      for (const source of scripts) {
        const script = document.createElement('script');
        script.textContent = source.textContent;
        document.body.append(script);
      }
      document.dispatchEvent(new Event('DOMContentLoaded'));
      window.dispatchEvent(new Event('load'));
      const inputs = new Map<string, string>(saved);
      fields().forEach((field, i) => {
        const value = inputs.get(fieldKey(field, i));
        if (value === undefined) return;
        if (checkable(field)) {
          field.checked = value === 'true';
          if (field.type === 'radio' && !field.checked) return;
        } else field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
      });
      // Test only a throwaway instance. Never touch controls on the user's card.
      // Reject disconnected sliders in otherwise static SVG / text answers.
      const probe =
        event.data.check && document.querySelector<HTMLInputElement>('input[type=range]:not(:disabled)');
      if (
        probe &&
        !document.querySelector('canvas,form,video,audio,button[type=submit]') &&
        probe.step !== 'any'
      ) {
        const before = probe.value;
        let changed = false;
        const watcher = new MutationObserver(() => {
          changed = true;
        });
        watcher.observe(document.body, {
          attributes: true,
          characterData: true,
          childList: true,
          subtree: true,
        });
        probe.stepUp();
        if (probe.value === before) probe.stepDown();
        probe.dispatchEvent(new Event('input', { bubbles: true }));
        probe.dispatchEvent(new Event('change', { bubbles: true }));
        setTimeout(() => {
          watcher.disconnect();
          if (!changed && before !== probe.value && !failed) send({ type: 'error', kind: 'inert' });
          else report();
        }, 320);
        return;
      }
      window.addEventListener('input', update, true);
      window.addEventListener('change', update, true);
      new ResizeObserver(update).observe(document.body);
      report();
    } catch {
      fail();
    }
  });
}
