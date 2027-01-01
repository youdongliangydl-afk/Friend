import { useEffect, useId, useRef, useState, type PointerEvent } from 'react';
import { answerVisualFps, maxVisualAnchorPoints, visualFrameTimeMs, visualSceneFrames, type AnswerVisual, type VisualAnchor } from '../answer-visual-contract';
import './answer-visual-media.css';

const width = 640;
const rowHeight = 132;
const cardHeight = 104;
const cardWidth = 272;
const startY = 68;

type Point = VisualAnchor['points'][number];
type Card = AnswerVisual['nodes'][number] & { x: number; y: number; order: number };
type Drawing = { pointer: number; frame: number; points: Point[] };

function cardsFor(visual: AnswerVisual): Card[] {
  return visual.nodes.map((node, order) => {
    const row = Math.floor(order / 2);
    const reverse = visual.layout === 'flow' && row % 2 === 1;
    const right = (order % 2 === 1) !== reverse;
    const centered = visual.nodes.length % 2 === 1 && order === visual.nodes.length - 1;
    return { ...node, order, x: centered ? 184 : right ? 344 : 24, y: startY + row * rowHeight };
  });
}

function textLines(text: string, lineWidth: number, max: number): string[] {
  const lines: string[] = [];
  let line = '';
  let size = 0;
  const measure = (word: string) => [...word].reduce((result, letter) => result + (letter.codePointAt(0)! > 255 ? 1 : .57), 0);
  const segments = text.match(/[A-Za-z\d]+(?:[._/-][A-Za-z\d]+)*|[^A-Za-z\d]/gu) ?? [];
  for (const segment of segments) {
    const pieces = measure(segment) > lineWidth ? [...segment] : [segment];
    for (const piece of pieces) {
      const pieceSize = measure(piece);
      if (piece === '\n' || size + pieceSize > lineWidth) {
        lines.push(line.trim());
        if (lines.length === max) {
          lines[max - 1] = lines[max - 1].replace(/[，、。\s]$/u, '') + '…';
          return lines;
        }
        line = '';
        size = 0;
        if (piece === '\n') continue;
      }
      if (!line && !piece.trim()) continue;
      line += piece;
      size += pieceSize;
    }
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

function edgePath(from: Card, to: Card) {
  if (from.y === to.y) {
    const leftToRight = from.x < to.x;
    const x1 = from.x + (leftToRight ? cardWidth : 0);
    const x2 = to.x + (leftToRight ? -7 : cardWidth + 7);
    const y = from.y + cardHeight / 2;
    return { path: `M ${x1} ${y} H ${x2}`, x: (x1 + x2) / 2, y: y - 7, across: true };
  }
  const down = from.y < to.y;
  const x1 = from.x + cardWidth / 2;
  const x2 = to.x + cardWidth / 2;
  const y1 = from.y + (down ? cardHeight : 0);
  const y2 = to.y + (down ? -7 : cardHeight + 7);
  if (Math.abs(from.y - to.y) > rowHeight) {
    const outer = from.x < width / 2 - cardWidth / 2 ? 13 : width - 13;
    const nearStart = y1 + (down ? 10 : -10);
    const nearEnd = y2 + (down ? -6 : 6);
    return { path: `M ${x1} ${y1} V ${nearStart} H ${outer} V ${nearEnd} H ${x2} V ${y2}`, x: x2, y: nearEnd - 4, across: false };
  }
  const y = (y1 + y2) / 2;
  return { path: `M ${x1} ${y1} V ${y} H ${x2} V ${y2}`, x: (x1 + x2) / 2, y: y + 11, across: false };
}

function intersectsCard(card: Card, points: readonly Point[], height: number): boolean {
  const left = (card.x - 5) / width;
  const right = (card.x + cardWidth + 5) / width;
  const top = (card.y - 5) / height;
  // A stroke just under the card still refers to it.
  const bottom = (card.y + cardHeight + 9) / height;
  return points.some((point, index) => {
    if (point.x >= left && point.x <= right && point.y >= top && point.y <= bottom) return true;
    const prior = points[index - 1];
    if (!prior) return false;
    const dx = point.x - prior.x;
    const dy = point.y - prior.y;
    return [left, right].some(side => {
      const t = (side - prior.x) / dx;
      const y = prior.y + t * dy;
      return t >= 0 && t <= 1 && y >= top && y <= bottom;
    }) || [top, bottom].some(side => {
      const t = (side - prior.y) / dy;
      const x = prior.x + t * dx;
      return t >= 0 && t <= 1 && x >= left && x <= right;
    });
  });
}

function timestamp(milliseconds: number) {
  const minutes = Math.floor(milliseconds / 60_000);
  const seconds = Math.floor(milliseconds / 1_000) % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}.${String(milliseconds % 1_000).padStart(3, '0')}`;
}

export function AnswerVisualMedia({ visual, anchor, onMark }: {
  visual: AnswerVisual;
  anchor?: VisualAnchor;
  onMark: (anchor: VisualAnchor) => void;
}) {
  const arrowId = useId();
  const video = visual.kind === 'video';
  const cards = cardsFor(visual);
  const graphHeight = startY + (Math.ceil(cards.length / 2) - 1) * rowHeight + cardHeight;
  const height = graphHeight + (video ? 106 : 24);
  const firstFrames = [0];
  for (const scene of visual.scenes) firstFrames.push(firstFrames.at(-1)! + visualSceneFrames(scene.seconds));
  const totalFrames = video ? Math.max(1, firstFrames.at(-1)!) : 1;
  const [frame, setFrame] = useState(() => anchor?.frame ?? 0);
  const [playing, setPlaying] = useState(false);
  const [stroke, setStroke] = useState<readonly Point[]>([]);
  const drag = useRef<Drawing | null>(null);
  const frameRef = useRef(frame);
  const epoch = useRef(0);
  const safeFrame = Math.max(0, Math.min(frame, totalFrames - 1));
  const sceneIndex = Math.max(0, firstFrames.findIndex(start => safeFrame < start) - 1);
  const scene = video ? visual.scenes[sceneIndex] : undefined;
  const focus = new Set(scene?.focus);
  const completed = new Set(visual.scenes.slice(0, video ? sceneIndex : 0).flatMap(previous => previous.focus));
  const phase = scene ? Math.min(1, (safeFrame - firstFrames[sceneIndex] + 1) / Math.min(22, firstFrames[sceneIndex + 1] - firstFrames[sceneIndex])) : 1;
  const shownStroke = stroke.length ? stroke : anchor?.frame === safeFrame ? anchor.points : [];

  function seek(next: number) {
    epoch.current++;
    setPlaying(false);
    frameRef.current = next;
    setFrame(next);
  }

  useEffect(() => {
    epoch.current++;
    const next = Math.max(0, Math.min(anchor?.frame ?? 0, totalFrames - 1));
    frameRef.current = next;
    setFrame(next);
    setPlaying(false);
    drag.current = null;
    setStroke([]);
  }, [visual.version, anchor, totalFrames]);

  useEffect(() => {
    if (!playing) return;
    const generation = epoch.current;
    const first = frameRef.current;
    const start = performance.now();
    let request = requestAnimationFrame(function tick(now) {
      if (epoch.current !== generation) return;
      const next = Math.min(totalFrames - 1, first + Math.floor((now - start) * answerVisualFps / 1000));
      frameRef.current = next;
      setFrame(next);
      if (next === totalFrames - 1) setPlaying(false);
      else request = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(request);
  }, [playing, totalFrames]);

  function relative(event: PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const clamp = (value: number) => Math.round(Math.max(0, Math.min(1, value)) * 100_000) / 100_000;
    return { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
  }

  function startMark(event: PointerEvent<SVGSVGElement>) {
    if (event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    seek(safeFrame);
    const points = [relative(event)];
    drag.current = { pointer: event.pointerId, frame: safeFrame, points };
    setStroke(points);
  }

  function collect(event: PointerEvent<SVGSVGElement>, force = false) {
    const drawing = drag.current;
    if (!drawing || drawing.pointer !== event.pointerId) return;
    event.stopPropagation();
    const point = relative(event);
    const last = drawing.points.at(-1)!;
    if (force || Math.hypot((last.x - point.x) * width, (last.y - point.y) * height) >= 2) {
      if (drawing.points.length >= maxVisualAnchorPoints) drawing.points = drawing.points.filter((_, index) => index % 2 === 0);
      drawing.points.push(point);
    }
    setStroke([...drawing.points]);
  }

  function finishMark(event: PointerEvent<SVGSVGElement>) {
    const drawing = drag.current;
    if (!drawing || drawing.pointer !== event.pointerId) return;
    collect(event, true);
    drag.current = null;
    if (drawing.points.some(point => Math.hypot((point.x - drawing.points[0].x) * width, (point.y - drawing.points[0].y) * height) >= 6)) {
      const nodeIds = cards.filter(card => intersectsCard(card, drawing.points, height)).map(card => card.id);
      onMark({ frame: drawing.frame, timeMs: visualFrameTimeMs(drawing.frame), points: drawing.points, nodeIds });
    }
    setStroke([]);
  }

  function cancelMark(event: PointerEvent<SVGSVGElement>) {
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = null;
    setStroke([]);
  }

  function togglePlayback() {
    if (playing) return seek(safeFrame);
    if (safeFrame === totalFrames - 1) {
      frameRef.current = 0;
      setFrame(0);
    }
    setPlaying(true);
  }

  return <section className="answer-visual-media" aria-label={video ? '回复视频' : '回复图稿'}
    data-visual-version={visual.version} data-visual-frame={safeFrame} data-visual-time-ms={visualFrameTimeMs(safeFrame)}>
    <svg className="answer-visual-stage" role="img" aria-label={visual.title} width={width} height={height} viewBox={`0 0 ${width} ${height}`}
      onPointerDown={startMark} onPointerMove={event => collect(event)} onPointerUp={finishMark} onPointerCancel={cancelMark}
      onLostPointerCapture={cancelMark}>
      <desc>{[visual.title, scene?.caption, ...cards.map(card => `${card.label}，${card.detail}`)].filter(Boolean).join('。')}</desc>
      <defs>
        <marker id={arrowId} markerWidth="7" markerHeight="7" refX="5.5" refY="3.5" orient="auto" markerUnits="userSpaceOnUse">
          <path d="M 1 1 L 6 3.5 L 1 6" fill="none" stroke="context-stroke" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
        </marker>
      </defs>
      <rect width={width} height={height} className="answer-visual-backdrop" />
      <text x={24} y={37} className="answer-visual-title">
        <title>{visual.title}</title>{textLines(visual.title, 27, 1)[0]}
      </text>
      {visual.edges.map((edge, index) => {
        const from = cards.find(card => card.id === edge.from);
        const to = cards.find(card => card.id === edge.to);
        if (!from || !to || from === to) return null;
        const { path, x, y, across } = edgePath(from, to);
        const active = focus.has(to.id) || focus.has(from.id);
        return <g key={index} className="answer-visual-edge" data-active={active}>
          <path d={path} markerEnd={`url(#${arrowId})`}/>
          {active && <path d={path} pathLength={1} strokeDasharray="1 1" strokeDashoffset={1 - phase} className="answer-visual-edge-trace" />}
          {edge.label && <text x={x} y={y} textAnchor="middle"><title>{edge.label}</title>{textLines(edge.label, across ? 4 : 12, 1)[0]}</text>}
        </g>;
      })}
      {cards.map(card => {
        const active = focus.has(card.id);
        return <g className="answer-visual-node" key={card.id} transform={`translate(${card.x} ${card.y})`}
          data-active={active} data-complete={!active && completed.has(card.id)}>
          <title>{card.label + ' · ' + card.detail}</title>
          <rect className="answer-visual-card" x="0.5" y="0.5" width={cardWidth - 1} height={cardHeight - 1} rx="11" />
          {active && <rect className="answer-visual-card-progress" x="12" y={cardHeight - 5} width={(cardWidth - 24) * phase} height="2" rx="1" />}
          {visual.layout === 'flow' && <>
            <circle cx="24" cy="25" r="12" className="answer-visual-step" />
            <text x="24" y="29" textAnchor="middle" className="answer-visual-step-number">{card.order + 1}</text>
          </>}
          <text x={visual.layout === 'flow' ? 44 : 13} y="30" className="answer-visual-node-label">{textLines(card.label, visual.layout === 'flow' ? 12 : 14, 1)[0]}</text>
          <text x="13" y="51" className="answer-visual-node-detail">{textLines(card.detail, 17.5, 3).map((line, index) =>
            <tspan key={index} x="13" dy={index ? 17 : 0}>{line}</tspan>)}</text>
        </g>;
      })}
      {scene && <>
        <rect className="answer-visual-caption-panel" x="24" y={graphHeight + 16} width={width - 48} height="70" rx="10" />
        <text className="answer-visual-caption-count" x="39" y={graphHeight + 40}>{sceneIndex + 1} / {visual.scenes.length}</text>
        <text className="answer-visual-caption" x="88" y={graphHeight + 40}>
          <title>{scene.caption}</title>
          {textLines(scene.caption, 32, 3).map((line, index) =>
            <tspan key={index} x="88" dy={index ? 18 : 0}>{line}</tspan>)}
        </text>
      </>}
      {shownStroke.length >= 2 && <polyline className="answer-visual-stroke"
        points={shownStroke.map(point => `${point.x * width},${point.y * height}`).join(' ')} />}
    </svg>
    {video && scene && <div className="answer-visual-controls">
      <button type="button" onClick={togglePlayback} aria-label={playing ? '暂停视频' : '播放视频'}>
        <svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor" aria-hidden="true">
          {playing ? <path d="M5 4h3v12H5zm7 0h3v12h-3z"/> : <path d="M6 4v12l10-6z"/>}
        </svg>
        {playing ? '暂停' : '播放'}
      </button>
      <input type="range" aria-label="视频进度" aria-valuetext={`${timestamp(visualFrameTimeMs(safeFrame))}，第 ${safeFrame + 1} 帧`}
        min={0} max={totalFrames - 1} step={1} value={safeFrame} onChange={event => seek(event.currentTarget.valueAsNumber)} />
      <span className="answer-visual-time">{timestamp(visualFrameTimeMs(safeFrame))} / {timestamp(visualFrameTimeMs(totalFrames))}</span>
    </div>}
  </section>;
}
