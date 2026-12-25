// Serialized into the isolated widget iframe. All measurement is read-only.
export function inspectWidgetLayout(): {
  width: number;
  height: number;
  issues: string[];
  warnings: string[];
} {
  const width = document.documentElement.clientWidth || window.innerWidth;
  const height = Math.ceil(document.body?.getBoundingClientRect().height || 0);
  const issues: string[] = [];
  const warnings: string[] = [];
  if (!document.body || !width) return { width, height, issues, warnings };

  const nodes: Element[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node && nodes.length < 900; node = walker.nextNode()) {
    nodes.push(node as Element);
  }
  const reported = new Set<string>();
  const controls: { element: Element; rect: DOMRect }[] = [];
  const svgRoots: SVGSVGElement[] = [];

  function tag(element: Element) {
    const id = element.id ? '#' + element.id : '';
    const cls = (element.getAttribute('class') || '').trim().split(/\s+/)[0];
    return element.localName + id + (cls && !id ? '.' + cls : '');
  }

  function description(element: Element) {
    const text = (element.getAttribute('aria-label') || element.textContent || '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 32);
    return tag(element) + (text ? '「' + text + '」' : '');
  }

  function report(target: string[], key: string, message: string) {
    if (reported.has(key) || target.length >= 3) return;
    reported.add(key);
    target.push(message.slice(0, 120));
  }

  function hidden(element: Element) {
    if (!element.getClientRects().length) return true;
    let current: Element | null = element;
    for (let depth = 0; current && depth < 24; depth++, current = current.parentElement) {
      if (
        current.hasAttribute('hidden') ||
        current.hasAttribute('inert') ||
        current.getAttribute('aria-hidden') === 'true' ||
        current.getAttribute('role') === 'presentation'
      )
        return true;
      const style = getComputedStyle(current);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        Number(style.opacity) === 0
      )
        return true;
    }
    return false;
  }

  function exceptionalRegion(element: Element) {
    return !!element.closest(
      '[aria-roledescription="carousel"],[aria-roledescription="slide"],[data-carousel],.carousel,.swiper,.splide',
    );
  }

  function canScrollX(element: Element) {
    let current: Element | null = element;
    for (let depth = 0; current && depth < 24; depth++, current = current.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(current).overflowX)) return true;
    }
    return false;
  }

  function clipping(element: Element, rect: DOMRect) {
    let current: Element | null = element;
    for (let depth = 0; current && depth < 24; depth++, current = current.parentElement) {
      const style = getComputedStyle(current);
      const box = current.getBoundingClientRect();
      const x = /^(hidden|clip|auto|scroll)$/.test(style.overflowX);
      const y = /^(hidden|clip|auto|scroll)$/.test(style.overflowY);
      const dx = Math.max(box.left - rect.left, rect.right - box.right);
      const dy = Math.max(box.top - rect.top, rect.bottom - box.bottom);
      if (x && dx > 2 && !/(auto|scroll)/.test(style.overflowX)) {
        return { axis: '横向', amount: dx, by: current };
      }
      // A vertically scrollable card is allowed to extend below its visible box.
      if (y && dy > 3 && !/(auto|scroll)/.test(style.overflowY)) {
        return { axis: '纵向', amount: dy, by: current };
      }
    }
    return null;
  }

  function outsideX(rect: DOMRect) {
    return Math.max(-rect.left, rect.right - width);
  }

  for (const element of nodes) {
    if (controls.length >= 180 && svgRoots.length >= 24) break;
    if (hidden(element)) continue;
    if (element instanceof SVGSVGElement && !element.ownerSVGElement && svgRoots.length < 24) {
      svgRoots.push(element);
    }
    if (
      controls.length < 180 &&
      element.matches(
        'button,input:not([type="hidden"]),select,textarea,a[href],summary,[role="button"],[role="tab"],[role="radio"]',
      ) &&
      !element.closest('button a,button button')
    ) {
      const rect = element.getBoundingClientRect();
      if (rect.width > 1 && rect.height > 1) controls.push({ element, rect });
    }
  }

  let textCount = 0;
  for (const element of nodes) {
    if (textCount >= 220 || issues.length + warnings.length >= 30) break;
    if (!(element instanceof HTMLElement) || hidden(element)) continue;
    let ownText = '';
    for (let i = 0; i < element.childNodes.length && i < 40; i++) {
      const child = element.childNodes[i];
      if (child.nodeType === Node.TEXT_NODE) ownText += child.nodeValue || '';
    }
    ownText = ownText.trim().replace(/\s+/g, ' ');
    if (!ownText) continue;
    const range = document.createRange();
    range.selectNodeContents(element);
    const rect = range.getBoundingClientRect();
    range.detach();
    if (!rect.width || !rect.height) continue;
    textCount++;
    if (exceptionalRegion(element)) continue;
    const clip = clipping(element, rect);
    const key = element.localName + ':' + nodes.indexOf(element);
    if (clip) {
      const message =
        description(element) + '文字被' + tag(clip.by) + clip.axis + '裁切约' + Math.ceil(clip.amount) + 'px。';
      report(clip.amount > 6 ? issues : warnings, 'clip:' + key, message);
    } else if (!canScrollX(element)) {
      const amount = outsideX(rect);
      if (amount > 2) {
        const message = description(element) + '文字横向超出可视区约' + Math.ceil(amount) + 'px。';
        report(amount > 8 ? issues : warnings, 'outside:' + key, message);
      }
    }
  }

  for (let i = 0; i < controls.length; i++) {
    const { element, rect } = controls[i];
    const key = 'control:' + i;
    if (!exceptionalRegion(element)) {
      const clip = clipping(element, rect);
      if (clip) {
        const message =
          description(element) +
          '控件被' +
          tag(clip.by) +
          clip.axis +
          '裁切约' +
          Math.ceil(clip.amount) +
          'px。';
        report(clip.amount > 8 ? issues : warnings, 'clip:' + key, message);
      } else if (!canScrollX(element)) {
        const amount = outsideX(rect);
        if (amount > 2) {
          const message = description(element) + '控件横向超出可视区约' + Math.ceil(amount) + 'px。';
          report(amount > 6 ? issues : warnings, 'outside:' + key, message);
        }
      }
    }
    if (i >= 100 || !element.matches('button,[role="button"]')) continue;
    for (let j = 0; j < i; j++) {
      const other = controls[j];
      if (!other.element.matches('button,[role="button"]')) continue;
      if (element.contains(other.element) || other.element.contains(element)) continue;
      const overlapX = Math.min(rect.right, other.rect.right) - Math.max(rect.left, other.rect.left);
      const overlapY = Math.min(rect.bottom, other.rect.bottom) - Math.max(rect.top, other.rect.top);
      if (overlapX <= 2 || overlapY <= 2) continue;
      const area = overlapX * overlapY;
      const ratio = area / Math.min(rect.width * rect.height, other.rect.width * other.rect.height);
      const message =
        tag(element) +
        '与' +
        tag(other.element) +
        '按钮互相覆盖' +
        Math.ceil(overlapX) +
        '×' +
        Math.ceil(overlapY) +
        'px。';
      report(ratio > 0.2 ? issues : warnings, 'overlap:' + j + ':' + i, message);
    }
  }

  let remainingProbes = 3600;
  for (let s = 0; s < svgRoots.length; s++) {
    const svg = svgRoots[s];
    const svgRect = svg.getBoundingClientRect();
    if (!svgRect.width || !svgRect.height) continue;
    const labels: { element: SVGTextElement; rect: DOMRect }[] = [];
    const texts = svg.querySelectorAll('text');
    for (let t = 0; t < texts.length && t < 100; t++) {
      const element = texts[t];
      if (!(element instanceof SVGTextElement) || hidden(element)) continue;
      const style = getComputedStyle(element);
      if (style.fill === 'none' || Number(style.fillOpacity) === 0 || !element.textContent?.trim()) continue;
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      labels.push({ element, rect });
      const amount = Math.max(
        svgRect.left - rect.left,
        rect.right - svgRect.right,
        svgRect.top - rect.top,
        rect.bottom - svgRect.bottom,
      );
      if (amount > 2 && /^(hidden|clip|auto|scroll)$/.test(getComputedStyle(svg).overflow)) {
        const message = description(element) + '在' + tag(svg) + '内被裁切约' + Math.ceil(amount) + 'px。';
        report(amount > 5 ? issues : warnings, 'svgclip:' + s + ':' + t, message);
      }
    }
    // Text bounds alone miss cut-off wheels and objects painted over labels.
    // Query the actual filled geometry (including rotated ancestors), not its
    // bounding box. Skip masks, transparent overlays and deliberate backgrounds.
    const shapes = svg.querySelectorAll('circle,ellipse,rect,polygon');
    const clips = /^(hidden|clip|auto|scroll)$/.test(getComputedStyle(svg).overflow);
    for (let n = 0; n < Math.min(shapes.length, 140); n++) {
      const shape = shapes[n];
      if (
        !(shape instanceof SVGGeometryElement) ||
        shape.ownerSVGElement !== svg ||
        shape.closest('defs,clipPath,mask,marker,symbol,pattern') ||
        hidden(shape)
      )
        continue;
      const r = shape.getBoundingClientRect();
      if (
        r.width < 4 ||
        r.height < 4 ||
        r.right <= svgRect.left ||
        r.bottom <= svgRect.top ||
        r.left >= svgRect.right ||
        r.top >= svgRect.bottom
      )
        continue;
      let visible = true;
      for (let p: Element | null = shape; p && p !== svg; p = p.parentElement) {
        const css = getComputedStyle(p);
        if (Number(css.opacity) < 0.95 || css.maskImage !== 'none' || css.clipPath !== 'none') {
          visible = false;
          break;
        }
      }
      if (!visible) continue;
      const style = getComputedStyle(shape);
      const solid = /^rgb\(/.test(style.fill) && Number(style.fillOpacity) >= 0.95;
      if (
        clips &&
        (solid || style.stroke !== 'none') &&
        shape.matches('circle,ellipse') &&
        r.width <= svgRect.width * 1.2 &&
        r.height <= svgRect.height * 1.2
      ) {
        const overflow = Math.max(
          svgRect.left - r.left,
          r.right - svgRect.right,
          svgRect.top - r.top,
          r.bottom - svgRect.bottom,
        );
        if (overflow > 3)
          report(
            overflow > 5 ? issues : warnings,
            'round:' + s + ':' + n,
            description(shape) +
              '在绘图区边缘被裁切约' +
              Math.ceil(overflow) +
              'px，请调整位置或扩大 viewBox。',
          );
      }
      if (!solid || remainingProbes < 15) continue;
      for (const label of labels) {
        const box = label.rect;
        if (
          box.right <= r.left ||
          box.left >= r.right ||
          box.top >= r.bottom ||
          box.bottom <= r.top ||
          !(label.element.compareDocumentPosition(shape) & Node.DOCUMENT_POSITION_FOLLOWING)
        )
          continue;
        if (remainingProbes < 15) break;
        remainingProbes -= 15;
        const inverse = shape.getScreenCTM()?.inverse();
        if (!inverse || !Number.isFinite(inverse.a)) continue;
        let covered = 0;
        for (const y of [0.26, 0.5, 0.74])
          for (const x of [0.1, 0.3, 0.5, 0.7, 0.9]) {
            const pt = new DOMPoint(box.left + x * box.width, box.top + y * box.height);
            if (shape.isPointInFill(pt.matrixTransform(inverse))) covered++;
          }
        if (covered >= 2)
          report(
            covered >= 4 ? issues : warnings,
            'covered:' + s + ':' + n,
            description(label.element) + '被后绘制的' + tag(shape) + '遮挡，请移开标注或将文字置于上层。',
          );
      }
    }
    // Pairwise work is capped even for label-heavy generated charts.
    for (let i = 0; i < labels.length; i++) {
      for (let j = 0; j < i; j++) {
        const a = labels[i];
        const b = labels[j];
        // Outlined SVG labels often use a second text layer at the same coordinates.
        if (
          a.element.textContent === b.element.textContent &&
          Math.abs(a.rect.x - b.rect.x) <= 1 &&
          Math.abs(a.rect.y - b.rect.y) <= 1
        )
          continue;
        const overlapX = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
        const overlapY = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
        if (overlapX <= 3 || overlapY <= 3) continue;
        const ratio =
          (overlapX * overlapY) / Math.min(a.rect.width * a.rect.height, b.rect.width * b.rect.height);
        const message = description(a.element) + '与' + description(b.element) + '文字重叠。';
        report(ratio > 0.25 ? issues : warnings, 'svgtext:' + s + ':' + j + ':' + i, message);
      }
    }
  }

  return { width, height, issues: issues.slice(0, 3), warnings: warnings.slice(0, 3) };
}
