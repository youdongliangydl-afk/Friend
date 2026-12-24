export const REVEAL_FILTERED_STEP = 'pi:reveal-filtered-step';

// A failures-only ToolTrace hides successful tool calls; ask that trace to show this one.
export function revealFilteredStep(target: Element) {
  const card = target.closest('.pi-tool-card[hidden]');
  if (!card) return false;
  card.dispatchEvent(new CustomEvent(REVEAL_FILTERED_STEP, { bubbles: true }));
  return true;
}

// The code element may grow with its content while its surrounding pane scrolls.
// Reveal inline clipping first, then center the result within the actual viewport.
export function fileViewport(element: HTMLElement) {
  return element.closest<HTMLElement>('.pwb-document, .pia-body') ?? element;
}

export function scrollToRange(scroll: HTMLElement, range: Range) {
  const firstRect = () => [...range.getClientRects()].find((rect) => rect.width && rect.height);
  let rect = firstRect();
  if (!rect) return false;
  // Reveal horizontal/vertical clipping inside code blocks and tables, too.
  for (
    let element = range.startContainer.parentElement;
    element && element !== scroll;
    element = element.parentElement
  ) {
    const xClipped = element.scrollWidth > element.clientWidth;
    const yClipped = element.scrollHeight > element.clientHeight;
    if (!xClipped && !yClipped) continue;
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    if (xClipped && /auto|scroll/.test(style.overflowX) && (rect.left < box.left || rect.right > box.right)) {
      element.scrollLeft += rect.left - box.left - 12;
    }
    if (yClipped && /auto|scroll/.test(style.overflowY) && (rect.top < box.top || rect.bottom > box.bottom)) {
      element.scrollTop += rect.top - box.top - 12;
    }
    rect = firstRect();
    if (!rect) return false;
  }
  const outer = scroll.getBoundingClientRect();
  scroll.scrollTop += rect.top + rect.height / 2 - outer.top - scroll.clientHeight / 2;
  if (rect.left < outer.left || rect.right > outer.right) scroll.scrollLeft += rect.left - outer.left - 12;
  return true;
}
