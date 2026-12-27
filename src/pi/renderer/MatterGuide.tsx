import { useEffect, useRef } from 'react';

export function MatterGuide({ owner, reference }: { owner: string; reference?: string }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const groupRef = useRef<SVGGElement>(null);
  const pathRef = useRef<SVGPathElement>(null);

  useEffect(() => {
    const svg = svgRef.current;
    const group = groupRef.current;
    const path = pathRef.current;
    const layout = svg?.closest('.pi-main-layout');
    if (!reference || !svg || !group || !path || !layout) return;

    const source = layout.querySelector('.pa-rail .pa-quote');
    const target = layout.querySelector('.pi-manager-chat .pi-task-reference[data-following]');
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const animations: Animation[] = [];
    let metrics = '';
    const rail = layout.querySelector('.pa-rail');

    const body = layout.querySelector('.pa-rail__body');
    const stop = () => {
      observer.disconnect();
      body?.removeEventListener('scroll', stop);
      window.removeEventListener('resize', stop);
      window.removeEventListener('keydown', cancel);
      window.visualViewport?.removeEventListener('resize', stop);
      document.removeEventListener('visibilitychange', stop);
      motion.removeEventListener('change', stop);
      animations.splice(0).forEach(animation => animation.cancel());
      svg.style.visibility = 'hidden';
    };
    const measure = () => [layout, source, target].map(element => {
      const rect = element?.getBoundingClientRect();
      return rect ? [rect.x, rect.y, rect.width, rect.height].join(',') : 'missing';
    }).join(';');
    const observer = new ResizeObserver(() => {
      if (metrics && measure() !== metrics) stop();
    });
    const cancel = (event: KeyboardEvent) => {
      if (event.key === 'Escape') stop();
    };

    if (source && target && !motion.matches && !document.hidden) {
      const box = layout.getBoundingClientRect();
      const from = source.getBoundingClientRect();
      const to = target.getBoundingClientRect();
      if (box.width && box.height && from.width && to.width) {
        const x = from.left - box.left - 5;
        const y = from.top - box.top + from.height / 2;
        const tx = to.right - box.left + 5;
        const ty = to.top - box.top + to.height / 2;
        const edge = (rail?.getBoundingClientRect().left ?? from.left) - box.left;
        const radius = Math.max(0, Math.min(14, x-edge, edge-tx, (ty-y)/2));
        if (!radius || from.top < box.top || to.bottom > box.bottom || from.bottom > box.bottom) return;
        svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
        path.setAttribute('d', `M${x} ${y} H${edge+radius} Q${edge} ${y} ${edge} ${y+radius} V${ty-radius} Q${edge} ${ty} ${edge-radius} ${ty} H${tx}`);
        group.querySelector('circle')?.setAttribute('cx', String(tx));
        group.querySelector('circle')?.setAttribute('cy', String(ty));
        metrics = measure();
        svg.style.visibility = 'visible';

        animations.push(
          path.animate(
            [{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }],
            { duration: 850, easing: 'cubic-bezier(.2,.7,.2,1)', fill: 'forwards' }
          ),
          group.animate(
            [{ opacity: 0 }, { opacity: 1, offset: 0.08 }, { opacity: 1, offset: 0.78 }, { opacity: 0 }],
            { duration: 1300, fill: 'forwards' }
          )
        );
        animations[1].onfinish = stop;
        animations.push(group.querySelector('circle')!.animate([{ opacity: 0 }, { opacity: 1 }], {duration:160, delay:470, fill:'backwards'}));
      }
    }

    if (!animations.length) return;
    body?.addEventListener('scroll', stop);
    [layout, source, target].forEach(element => element && observer.observe(element));
    window.addEventListener('resize', stop);
    window.addEventListener('keydown', cancel);
    window.visualViewport?.addEventListener('resize', stop);
    document.addEventListener('visibilitychange', stop);
    motion.addEventListener('change', stop);

    return stop;
  }, [owner, reference]);

  return (
    <svg className="pa-guide" ref={svgRef} aria-hidden="true" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', visibility: 'hidden', pointerEvents: 'none', overflow: 'visible', zIndex: 4 }}>
      <g ref={groupRef} color="var(--matter-guide-color, #4f92e8)">
        <path ref={pathRef} pathLength={1} fill="none" stroke="currentColor" strokeWidth={1.25} strokeDasharray={1} strokeDashoffset={1} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        <circle r={3} fill="currentColor" />
      </g>
    </svg>
  );
}
