const turn = 2 * Math.PI;
const start = -Math.PI / 2;
const radius = 16.5;
const { sin, cos, min, max } = Math;

type Frame = {
  t: number;
  fraction: number | undefined;
  dark: boolean;
  hot: number;
  working: boolean;
  pulse: number;
  reduced: boolean;
};

type Paint = string | CanvasGradient;

// The caller owns save/restore and the clock. Coordinates are centred CSS pixels.
export function drawContextAurora(c: CanvasRenderingContext2D, s: Frame): void {
  const { fraction, dark, hot, reduced } = s;
  const known = fraction !== undefined && Number.isFinite(fraction) && fraction >= 0;
  const span = known ? turn * min(1, fraction) : 0;
  const end = start + span;
  const t = reduced ? 0 : s.t;
  const pulse = !reduced && s.pulse > 0 && s.pulse < 1 ? s.pulse : 0;
  const flash = sin(Math.PI * pulse);
  const energy = 0.65 * hot + 0.35 * flash;

  function arc(r: number, width: number, paint: Paint, alpha = 1, to = end) {
    c.globalAlpha = alpha;
    c.strokeStyle = paint;
    c.lineWidth = width;
    c.beginPath();
    c.arc(0, 0, r, start, to);
    c.stroke();
  }

  c.lineCap = 'butt';
  if (!known) c.setLineDash([2.3, 2.2]);
  arc(radius, 3.15, dark ? '#30415b' : '#dfeaf2', 1, start + turn);
  arc(radius, 1.55, dark ? '#22364e' : '#eaf1f6', 0.64, start + turn);
  if (!span) {
    if (hot) arc(radius, 5, dark ? '#91a9c5' : '#89a0bd', 0.17 * hot, start + turn);
    return;
  }

  // Even the dust, bloom and compression ripple stay inside the measured sector.
  c.beginPath();
  c.arc(0, 0, 23.5, start, end);
  c.arc(0, 0, 13.4, end, start, true);
  c.closePath();
  c.clip();

  const phase = turn * t / 6;
  const tint = c.createConicGradient(start, 0, 0);
  const palette = dark
    ? ['#a37cff', '#6489ff', '#09cddc', '#49ffcd', '#12b7f0', '#7376ff', '#ba80ff', '#a37cff']
    : ['#9156f4', '#476bfa', '#009bd6', '#0ac8a1', '#009ce6', '#6354fc', '#b173ef', '#9156f4'];
  // On short arcs fit the violet-to-mint part of the spectrum into the available angle.
  const spread = min(1, 2 * span / turn);
  palette.forEach((color, i) => {
    const u = i / (palette.length - 1);
    const drift = 0.028 * sin(3 * phase + turn * u) * sin(Math.PI * u);
    tint.addColorStop((u + drift) * spread, color);
  });

  const glow = c.createRadialGradient(0, 0, 13.4, 0, 0, 23.5);
  glow.addColorStop(0, '#337dff00');
  glow.addColorStop(0.45, dark ? '#39cfff96' : '#3e91ff78');
  glow.addColorStop(1, '#466bff00');
  arc(18.45, 10.1, glow, 0.4 + 0.6 * energy);
  arc(radius, 2.95, tint, 0.94);
  ribbons(c, span, phase, energy, tint);
  if (pulse) {
    const front = 17.7 + 5.4 * pulse;
    arc(front, 3.4, tint, 0.25 * flash);
    arc(front, 1.05, dark ? '#83fff1' : '#3988ff', 0.87 * flash);
  }
  if (s.working && !reduced) comet(c, span, t, dark, hot);
}

function ribbons(c: CanvasRenderingContext2D, span: number, phase: number, energy: number, tint: CanvasGradient) {
  // Sample the three waves once and reuse them for the fabric, highlights and filaments.
  const steps = Math.ceil(12 * span) + 5;
  const points: { x: number; y: number; a: number; b: number; d: number;
    crest: number; trough: number; ridge: number; shine: number }[] = [];
  for (let i = 0; i <= steps; i++) {
    const angle = span * i / steps;
    const w = max(span, 1.2) * i / steps;
    const a = sin(3 * w - 2 * phase + 0.55 * cos(2 * w + phase));
    const b = sin(5 * w + 3 * phase - 0.7 * cos(w - 2 * phase));
    const d = cos(2 * w - 3 * phase + 0.45 * sin(4 * w + 3 * phase));
    const crest = 2.2 + (a * 0.71 + b * 0.53 + d * 0.3) * (1 + 0.62 * energy);
    const trough = -1.76 + 0.52 * d - 0.39 * b - 0.29 * a;
    const ridge = 0.84 * d + 0.54 * b - 0.4 * a + 1.36;
    const shine = 0.48 * a + 0.42 * b + 0.57 * d;
    points.push({ x: sin(angle), y: -cos(angle), a, b, d, crest, trough, ridge, shine });
  }
  type Edge = (p: typeof points[number]) => number;
  function ribbon(color: Paint, opacity: number, inner: Edge, outer: Edge) {
    c.beginPath();
    for (let i = 0; i <= steps; i++) {
      const p = points[i], r = radius + outer(p);
      c.lineTo(p.x * r, p.y * r);
    }
    for (let i = steps; i >= 0; i--) {
      const p = points[i], r = radius + inner(p);
      c.lineTo(p.x * r, p.y * r);
    }
    c.closePath();
    c.fillStyle = color;
    c.globalAlpha = opacity;
    c.fill();
  }
  ribbon(tint, 0.84, p => p.trough, p => p.crest);
  ribbon('#3af6e8', 0.49, p => 0.85 * p.a + 0.39 * p.b - 0.53 * p.d - 0.4, p => p.crest + 0.12);
  ribbon('#6753ed', 0.46, p => p.trough, p => 1.1 * p.b + 0.52 * p.a - 0.1 * p.d);
  ribbon('#cafbff', 0.72, p => p.shine - 0.13, p => p.shine + 0.1 * p.a + 0.18);
  ribbon('#ffffff', 0.7, p => p.crest - 0.29, p => p.crest);
  for (let i = 0; i < 4; i++) {
    const ridge: Edge = p => p.ridge + i * (0.41 + 0.16 * p.a + energy * 0.26);
    ribbon(tint, 0.75 - i * 0.132, p => ridge(p) - 0.19, ridge);
  }
  ribbon('#91fff0', 0.64, p => p.trough + 0.37, p => p.trough + 0.52);
}

function comet(c: CanvasRenderingContext2D, span: number, t: number, dark: boolean, hot: number) {
  const clock = (t / 2 + 0.39) % 1;
  const head = 1 - (1 - min(clock / 0.79, 1)) ** 1.46;
  const inset = min(span * 0.18, 0.095);
  const angle = start + inset + (span - inset * 2) * head;
  const visibility = min(1, clock * 16, (1 - clock) * 6);
  const tail = min(span * 0.72, 2.7);
  const burst = max(0, 1 - Math.abs(clock - 0.79) * 8);

  // Three nested, tapering trails follow the same head.
  for (let j = 0; j < 3; j++) {
    const width = (1 - j * 0.365) * (1.1 + 0.2 * hot);
    const length = tail * (1 - j * 0.26);
    const steps = Math.ceil(12 * length) + 2;
    c.globalAlpha = (0.59 + 0.18 * j) * visibility;
    c.fillStyle = ['#74deff', '#b1f4ff', '#ffffff'][j];
    c.beginPath();
    for (const side of [-1, 1]) {
      for (let i = 0; i <= steps; i++) {
        const v = side < 0 ? i / steps : 1 - i / steps;
        const a = angle - v * length;
        if (a < start) continue;
        const r = radius + side * width * (1 - v) ** 1.65 + sin(8 * a - turn * t) * v * 0.48;
        c.lineTo(r * cos(a), r * sin(a));
      }
    }
    c.closePath();
    c.fill();
  }

  const dust = dark ? '#78f4ff' : '#168ff6';
  for (let i = 0; i < 15 + hot * 5; i++) {
    const life = (clock * 4 + i * 0.618) % 1;
    const a = angle - tail * (life * 0.76 + 0.06 * sin(i * 7) + 0.09);
    if (a < start) continue;
    const r = radius + 1 + life * (3.5 + hot + 1.26 * cos(2 * i));
    c.globalAlpha = visibility * (1 - life);
    c.fillStyle = dust;
    c.beginPath();
    c.arc(r * cos(a), r * sin(a), 0.12 + (1 - life) * (i % 3 ? 0.27 : 0.46), 0, turn);
    c.fill();
  }

  const x = radius * cos(angle), y = radius * sin(angle);
  const size = 5.6 + hot;
  const halo = c.createRadialGradient(x, y, 0, x, y, size);
  halo.addColorStop(0, '#cbffff');
  halo.addColorStop(0.21, dark ? '#30e5ffed' : '#11bdffed');
  halo.addColorStop(0.51, dark ? '#008eff73' : '#0064ff85');
  halo.addColorStop(1, '#1464ff00');
  c.fillStyle = halo;
  c.globalAlpha = visibility;
  c.fillRect(x - size, y - size, 2 * size, 2 * size);
  star(c, x, y, (3.25 + burst + 0.75 * hot) * (1 + 0.14 * sin(3 * turn * t)), clock * turn * 0.75);
  star(c, x, y, 1.65, clock * turn * 0.75 + 0.78);

  const age = (clock - 0.765) / 0.235;
  if (age <= 0) return;
  const fade = sin(Math.PI * age);
  for (let i = 0; i < 9; i++) {
    const a = angle + sin(7.98 * i + 0.9) * 1.09;
    const distance = (5.55 + sin(4.8 * i) * 0.92) * age ** 0.69;
    const px = x + distance * cos(a), py = y + distance * sin(a);
    c.globalAlpha = 0.94 * fade;
    c.fillStyle = dust;
    c.beginPath();
    c.ellipse(px, py, (0.45 + 0.24 * hot) * fade + 0.12, 0.24, a, 0, turn);
    c.fill();
    if (i % 3 === 0) star(c, px, py, 0.91 * fade, a + age);
  }
}

function star(c: CanvasRenderingContext2D, x: number, y: number, r: number, angle: number) {
  c.save();
  c.translate(x, y);
  c.rotate(angle);
  c.fillStyle = '#fff';
  c.beginPath();
  c.moveTo(-r, 0);
  for (let i = 0; i < 4; i++) {
    c.quadraticCurveTo(-r * 0.13, -r * 0.13, 0, -r);
    c.rotate(Math.PI / 2);
  }
  c.fill();
  c.restore();
}
