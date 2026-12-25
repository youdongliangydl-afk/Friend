// This function is serialized into a static, opaque-origin sandbox document.
// Do not close over any Electron, Node, or application state. The parent transfers
// a single per-frame port. The only outbound messages are bounded view data.
import type { captureWidget } from './widget-snapshot';

import type { inspectWidgetLayout } from './widget-layout';
export function bootCard(snapshot: typeof captureWidget, inspect: typeof inspectWidgetLayout) {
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
    const checking = event.data.check === true;
    function fail(event?: Event) {
      // An error in a disposable probe is reported via the port and rejects
      // the generated card. Leave errors from any delivered card visible.
      if (checking && event?.cancelable) event.preventDefault();
      const kind =
        event instanceof ErrorEvent && event.error instanceof ReferenceError
          ? 'reference'
          : event instanceof ErrorEvent && event.error instanceof SyntaxError
            ? 'syntax'
            : 'runtime';
      // Send a bounded diagnostic without reading a URL, stack or page content.
      const detail = checking && event instanceof ErrorEvent
        ? event.message.slice(0, 120).replace(/[\r\n]/g, ' ') : '';
      if (!failed) send({ type: 'error', kind, detail });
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
    function report(request?: string) {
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
        request,
        hasSVG: [...document.querySelectorAll('svg')].some(
          (svg) => !svg.ownerSVGElement && svg.checkVisibility() && svg.clientWidth && svg.clientHeight,
        ),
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
    const started = event.data.check ? performance.now() : 0;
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
      port.onmessage = ({ data }) => {
        if (typeof data?.request !== 'string') return theme(data?.theme);
        // Reply only on the initiating port. Reading the current controls here
        // avoids racing the debounced view update after a slider change.
        const { request, format } = data;
        if (format === 'controls') return report(request);
        snapshot(format === 'svg')
          .then((image) => send({ type: 'image', request, image }))
          .catch((error) => send({ type: 'image', request, tooLarge: error?.message === 'size' }));
      };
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
      // Exercise only this throwaway checking instance. Ordinary cards and previews
      // keep their normal reporting behavior and never run these probes.
      if (event.data.check) {
        const samples: { control: string; text: string }[] = [];
        const radioGroups = new Set<string>();
        // Offscreen documents may not have a layout immediately after script installation.
        // Query candidates after the initial paint, when geometry is available.
        const candidates: Field[] = [];
        function candidatesAfterLayout() {
          return fields()
          .filter((field) => {
            if (
              field.matches(':disabled') ||
              field.closest('[hidden],[inert]') ||
              !field.getClientRects().length
            )
              return false;
            if (field instanceof HTMLInputElement && field.type === 'radio') {
              if (field.checked) return false;
              if (field.name && radioGroups.has(field.name)) return false;
              if (field.name) radioGroups.add(field.name);
            }
            return true;
          })
          .sort((a, b) => Number(b.type === 'range') - Number(a.type === 'range'));
        }
        let index = 0;

        function visibleText() {
          return document.body.innerText
            .trim()
            .replace(/[\t ]+/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .slice(0, 1300);
        }
        function controlLabel(field: Field) {
          const suffix =
            field instanceof HTMLInputElement && field.type === 'radio' ? ' [' + field.value + ']' : '';
          return (
            (
              field.getAttribute('aria-label') ||
              (field.type === 'radio' ? field.name : '') ||
              field.labels?.[0]?.textContent ||
              field.name ||
              field.id ||
              '参数 ' + (index + 1)
            )
              .trim()
              .replace(/\s+/g, ' ')
              .slice(0, 70) + suffix
          );
        }
        function move(field: Field) {
          try {
            if (field instanceof HTMLSelectElement) {
              const options = Array.from(field.options);
              const next = options.findIndex(
                (option, i) =>
                  i !== field.selectedIndex && !option.disabled && !option.closest('optgroup:disabled'),
              );
              if (next < 0) return false;
              field.selectedIndex = next;
            } else if (field.type === 'radio' || field.type === 'checkbox') {
              field.checked = !field.checked;
            } else {
              const before = field.value;
              try {
                const stride =
                  field.type === 'range' && field.max && field.step !== 'any'
                    ? Math.max(
                        1,
                        Math.round((Number(field.max) - Number(field.min || 0)) / Number(field.step || 1) / 4),
                      )
                    : 1;
                field.stepUp(stride);
              } catch {
                // A step of "any" needs an explicit native value assignment.
              }
              if (field.value === before) {
                try {
                  field.stepDown();
                } catch {
                  // Try the other direction below for ranges without a step.
                }
              }
              if (field.value === before) {
                const value = Number(before);
                field.value = String(value + 1);
                if (field.value === before || !field.value) field.value = String(value - 1);
              }
            }
          } catch {
            return false;
          }
          return true;
        }
        function rangeReadout(field: Field) {
          if (!(field instanceof HTMLInputElement) || field.type !== 'range' || !field.id) return '';
          const outputs = Array.from(document.querySelectorAll<HTMLOutputElement>('output[for]')).filter(
            (output) => output.htmlFor.contains(field.id) && output.getClientRects().length,
          );
          return outputs.length === 1 ? outputs[0].innerText.trim().slice(0, 600) : '';
        }
        function displayedNumber(text: string) {
          const match = text.replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
          return match ? Number(match[0]) : NaN;
        }
        function wait(callback: () => void, delay: number) {
          setTimeout(callback, Math.min(delay, Math.max(0, 1250 - (performance.now() - started))));
        }
        const views: unknown[] = [];
        // Compare rendered contours at one viewport width. Keep coordinates
        // inside the probe. A label changing on a static drawing is not motion.
        let previousShape: string | undefined;
        function contours(svg: SVGSVGElement) {
          const nodes = svg.querySelectorAll('path,line,polyline,polygon,circle,ellipse,rect');
          if (!nodes.length || nodes.length > 80) return;
          const points: number[] = [];
          for (const node of nodes) {
            if (!(node instanceof SVGGeometryElement) || node.closest('defs,marker,mask,clipPath,pattern,symbol')) continue;
            const matrix = node.getScreenCTM();
            const style = getComputedStyle(node);
            if (!matrix || !node.getClientRects().length || style.visibility !== 'visible' || style.opacity === '0') continue;
            const length = node.getTotalLength();
            if (!length) continue;
            for (let step = 0; step <= 4; step++) {
              const p = node.getPointAtLength((length * step) / 4).matrixTransform(matrix);
              points.push(Math.round(p.x * 2), Math.round(p.y * 2));
            }
          }
          if (points.length) return points.join(',');
        }
        // Only an unambiguous auto-oriented end marker supplies a measured
        // direction. Ignore jointed paths, double-headed and decorative lines.
        function lineVectors(svg: SVGSVGElement, references = false) {
          const vectors: { id: string; stroke: string; dx: number; dy: number }[] = [];
          const lines = svg.querySelectorAll<SVGLineElement>(references ? 'line[id]:not([marker-end])' : 'line[marker-end]');
          if (lines.length > 48) return vectors;
          for (const line of lines) {
            if (line.closest('defs,marker,mask,clipPath,pattern,symbol') || !line.getClientRects().length) continue;
            const ref = /^url\(\s*["']?#([\w-]+)["']?\s*\)$/.exec(line.getAttribute('marker-end') ?? '');
            const end = ref && document.getElementById(ref[1]);
            const matrix = line.getScreenCTM();
            if (!matrix) continue;
            if (!references && (!(end instanceof SVGMarkerElement) || !['auto','auto-start-reverse'].includes(end.getAttribute('orient') ?? ''))) continue;
            const style = getComputedStyle(line);
            if (style.markerStart !== 'none' || (style.markerEnd === 'none') !== references ||
                style.stroke === 'none' || style.strokeOpacity === '0' || style.visibility !== 'visible' || style.opacity === '0') continue;
            const a = line.getPointAtLength(0).matrixTransform(matrix);
            const b = line.getPointAtLength(line.getTotalLength()).matrixTransform(matrix);
            const dx = Math.round(b.x-a.x), dy = Math.round(b.y-a.y);
            if (Math.hypot(dx,dy) < 6) continue;
            vectors.push({id: line.id.slice(0,40),stroke:style.stroke.slice(0,40),dx,dy});
            if (vectors.length >= 8) break;
          }
          return vectors;
        }
        function labelledCorner(svg: SVGSVGElement) {
          const texts = svg.querySelectorAll('text');
          const polygons = svg.querySelectorAll('polygon');
          if (texts.length > 80 || polygons.length > 48) return;
          const marks = Array.from(texts).filter(el =>
            /^\s*(?:[θΘαβγ∠]\s*[=:＝]?\s*)?\d{1,2}(?:\.\d+)?\s*°\s*$/.test(el.textContent ?? '') &&
            el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
          if (marks.length !== 1) return;
          const mark = marks[0].getBoundingClientRect();
          if (!mark.width || !mark.height) return;
          const x = mark.x + mark.width / 2, y = mark.y + mark.height / 2;
          const shown = Number(marks[0].textContent!.match(/\d+(?:\.\d+)?/)![0]);
          const measured = [];
          for (const [i, polygon] of Array.from(polygons).entries()) {
            if (polygon.points.length !== 3 || polygon.closest('defs,marker,clipPath,mask,symbol') ||
                getComputedStyle(polygon).visibility !== 'visible') continue;
            const bounds = polygon.getBoundingClientRect();
            if (bounds.width < 44 || bounds.height < 24) continue;
            const matrix = polygon.getScreenCTM();
            if (!matrix) continue;
            // Unequal axis scales (e.g. a plotted graph) distort screen angles.
            const sx = Math.hypot(matrix.a, matrix.b), sy = Math.hypot(matrix.c, matrix.d);
            if (!sx || !sy || Math.abs(sx/sy-1) > .01 ||
                Math.abs(matrix.a*matrix.c + matrix.b*matrix.d) > .01*sx*sy) continue;
            const points = Array.from(polygon.points, p => p.matrixTransform(matrix));
            const [a,b,c] = points;
            const det = (b.y-c.y)*(a.x-c.x) + (c.x-b.x)*(a.y-c.y);
            if (Math.abs(det) < 800) continue;
            // Barycentric weights identify an interior label close to just one vertex.
            const wa = ((b.y-c.y)*(x-c.x) + (c.x-b.x)*(y-c.y)) / det;
            const wb = ((c.y-a.y)*(x-c.x) + (a.x-c.x)*(y-c.y)) / det;
            const weights = [wa, wb, 1-wa-wb];
            if (Math.min(...weights) < -0.015 || Math.max(...weights) < 0.68) continue;
            const vertex = weights.indexOf(Math.max(...weights));
            const angles = points.map((p, j) => {
              const q = points[(j+1)%3], r = points[(j+2)%3];
              const qx = q.x-p.x, qy = q.y-p.y, rx = r.x-p.x, ry = r.y-p.y;
              return Math.atan2(Math.abs(qx*ry-qy*rx), qx*rx+qy*ry) * 180 / Math.PI;
            });
            if (angles[vertex] >= 89 || !angles.some(angle => Math.abs(angle-90) < 1)) continue;
            measured.push({ corner: 3*i+vertex, shown, drawn: Number(angles[vertex].toFixed(2)) });
          }
          return measured.length === 1 ? measured[0] : undefined;
        }
        async function observe(withImage: boolean) {
          try {
            const layout = inspect();
            const view: Record<string,unknown> = {...layout};
            views.push(view);
            // Include geometry at each sampled setting, not just the first frame.
            const roots = document.querySelectorAll('svg');
            if(roots.length===1 && roots[0].hasAttribute('viewBox')){
              const svg=roots[0], box=svg.viewBox.baseVal, bounds=svg.getBBox();
              view.drawing=[box.x,box.y,box.width,box.height,bounds.x,bounds.y,bounds.width,bounds.height];
              view.angle = labelledCorner(svg);
              if (withImage) {
                try {
                  view.vectors = lineVectors(svg);
                  if ((view.vectors as unknown[]).length) view.references = lineVectors(svg, true);
                } catch { /* Vector evidence is optional. */ }
              }
              if (!withImage || views.length === 1) {
                try {
                  const shape = contours(svg);
                  if (shape && previousShape) view.shapeChanged = shape !== previousShape;
                  previousShape = shape;
                } catch { previousShape = undefined; }
              }
            }
            if (withImage) {
              const marker = String(1000 + crypto.getRandomValues(new Uint16Array(1))[0] % 9000);
              view.image = await Promise.race([snapshot(false, marker), new Promise<void>(resolve=>setTimeout(resolve,850))]);
            }
          } catch { /* Report partial coverage if rendering or measurement was unavailable. */ }
        }
        function finish() {
          if (failed) return;
          // Reflow the same isolated card at the last tested input value.
          port.onmessage = ({data}) => {
            if (data?.narrow !== true) return;
            port.onmessage = null;
            setTimeout(async () => {
              await observe(true);
              if (failed) return;
              window.removeEventListener('error', fail);
              window.removeEventListener('unhandledrejection', fail);
              send({ type: 'checked', samples: samples.slice(0, 4), views });
            }, 120);
          };
          send({type:'narrow'});
        }
        function probeChoice() {
          // Sample one alternative from a choice group in the disposable copy.
          // An unrelated action button (play, reset, export) is not a choice.
          const selected = document.querySelectorAll<HTMLElement>(
            'button[aria-pressed=true],[role=radio][aria-checked=true],[role=tab][aria-selected=true],button.on,button.active,button.selected',
          );
          for (const active of selected) {
            const previous = (active.getAttribute('aria-label') || active.innerText).trim();
            if (!previous || !active.getClientRects().length || active.closest('[hidden],[inert]')) continue;
            const family = previous.replace(/\d+(?:\.\d+)?/g, '#');
            const role = active.getAttribute('role');
            const choices = Array.from(active.parentElement?.children ?? []).filter((el): el is HTMLElement => {
              if (!(el instanceof HTMLElement) || el === active || el.matches(':disabled,[aria-disabled=true]') ||
                  el.closest('[hidden],[inert]') || !el.getClientRects().length) return false;
              if (role === 'radio' || role === 'tab') return el.getAttribute('role') === role;
              if (active.tagName !== 'BUTTON' || el.tagName !== 'BUTTON') return false;
              if (active.hasAttribute('aria-pressed') && el.getAttribute('aria-pressed') === 'false') return true;
              const name = (el.getAttribute('aria-label') || el.innerText).trim();
              return family.includes('#') && name.replace(/\d+(?:\.\d+)?/g, '#') === family;
            });
            const next = choices.at(-1);
            const name = (next?.getAttribute('aria-label') || next?.innerText || '').trim();
            if (!next || !name || name === previous) continue;
            next.click();
            wait(async () => {
              if (failed) return;
              samples.push({ control: `点击选项 ${previous.slice(0, 48)} → ${name.slice(0, 48)}`, text: visibleText() });
              await observe(false);
              finish();
            }, 260);
            return true;
          }
          return false;
        }
        function probeNext() {
          if (failed) return;
          const field = candidates[index++];
          if (!field || samples.length >= 4) {
            if (samples.length < 4 && probeChoice()) return;
            wait(finish, 160);
            return;
          }
          const beforeReadout = rangeReadout(field);
          const before = checkable(field) ? String(field.checked) : field.value;
          if (!move(field)) {
            probeNext();
            return;
          }
          const after = checkable(field) ? String(field.checked) : field.value;
          if (before === after) {
            probeNext();
            return;
          }
          field.dispatchEvent(new Event('input', { bubbles: true }));
          field.dispatchEvent(new Event('change', { bubbles: true }));
          wait(() => {
            if (failed) return;
            const afterText = visibleText();
            const afterReadout = rangeReadout(field);
            // Only a directly linked, integral range readout is conclusive. A static
            // canvas/SVG, rounded display or manual calculation remains for the host
            // to judge rather than being rejected because unrelated DOM was idle.
            if (
              field instanceof HTMLInputElement &&
              field.type === 'range' &&
              !document.querySelector('button,input[type=submit],form') &&
              beforeReadout &&
              beforeReadout === afterReadout &&
              Number.isInteger(Number(before)) &&
              Number.isInteger(Number(after)) &&
              displayedNumber(beforeReadout) === Number(before) &&
              displayedNumber(afterReadout) !== Number(after)
            ) {
              failed = true;
              send({ type: 'error', kind: 'inert' });
              return;
            }
            samples.push({
              control: (controlLabel(field) + ': ' + before.slice(0, 50) + ' → ' + after.slice(0, 50)).slice(
                0,
                180,
              ),
              text: afterText,
            });
            void observe(false);
            probeNext();
          }, 260);
        }
        wait(async () => {
          if (failed) return;
          if (!document.body.getBoundingClientRect().height) return fail();
          // Provide input settings, not calculated output, for the independent estimate.
          const initial = fields()
            .filter(
              (f) =>
                !f.matches(':disabled') &&
                !f.closest('[hidden]') &&
                (f.type !== 'radio' || (f as HTMLInputElement).checked),
            )
            .slice(0, 5)
            .map((f) => {
              const label = f.getAttribute('aria-label') || f.name || f.id || f.type;
              const value = f.type === 'checkbox' ? String((f as HTMLInputElement).checked) :
                f instanceof HTMLSelectElement ? f.selectedOptions[0]?.textContent?.trim() || f.value : f.value;
              return label.slice(0, 28) + '=' + value.slice(0, 28);
            });
          // A segmented choice can be a pressed button rather than a form field.
          for (const choice of document.querySelectorAll(
            'button[aria-pressed="true"],[role="tab"][aria-selected="true"],[role="radio"][aria-checked="true"]',
          )) {
            if (!choice.getClientRects().length) continue;
            const label = choice.getAttribute('aria-label') || choice.textContent?.trim();
            if (label) initial.push('选中 ' + label.slice(0, 32));
            if (initial.length >= 7) break;
          }
          samples.push({ control: ('初始画面 ' + initial.join('，')).slice(0, 120), text: visibleText() });
          candidates.push(...candidatesAfterLayout());
          await observe(true);
          probeNext();
        }, 80);
        return;
      }
      window.addEventListener('input', update, true);
      window.addEventListener('change', update, true);
      window.addEventListener('click', update, true);
      new ResizeObserver(update).observe(document.body);
      report();
    } catch {
      fail();
    }
  });
}
