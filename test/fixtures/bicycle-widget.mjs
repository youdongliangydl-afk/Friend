export const bicycle = {
  title: '自行车传动实验室',
  html: `<section class="bike-card" aria-label="自行车传动交互演示">
  <style>
    .bike-card {
      --ink: #172d46;
      --muted: #708094;
      --blue: #1769aa;
      --blue-deep: #0a477b;
      --line: #e3eaf0;
      --paper: #ffffff;
      --soft: #f5f8fb;
      --gold: #b88a36;
      box-sizing: border-box;
      width: 100%;
      padding: 16px 18px 15px;
      color: var(--ink);
      background: var(--paper);
      border: 1px solid var(--line);
      border-radius: 18px;
      font: inherit;
      overflow: hidden;
    }
    .bike-card *, .bike-card *::before, .bike-card *::after { box-sizing: border-box; }
    .bike-heading { display: flex; align-items: baseline; gap: 12px; margin-bottom: 3px; }
    .bike-heading h2 { margin: 0; font-size: 20px; line-height: 1.35; font-weight: 650; letter-spacing: .02em; }
    .bike-kicker { color: var(--blue); font-size: 9px; font-weight: 700; letter-spacing: .15em; white-space: nowrap; }
    .ride-panel { position: relative; min-width: 0; }
    .bike-art { display: block; width: 100%; height: clamp(196px, 34vw, 270px); overflow: visible; }
    .bike-readings {
      display: grid;
      grid-template-columns: 1fr 1.2fr 1fr;
      align-items: center;
      gap: 12px;
      width: min(100%, 550px);
      margin: -3px auto 10px;
      padding: 8px 18px;
      border: 1px solid var(--line);
      border-radius: 12px;
      background: var(--soft);
    }
    .reading { min-width: 0; text-align: center; }
    .reading + .reading { border-left: 1px solid var(--line); }
    .reading-label { display: block; margin-bottom: 1px; color: var(--muted); font-size: 10px; letter-spacing: .06em; }
    .reading-value { color: var(--ink); font-size: 19px; line-height: 1.3; font-weight: 650; font-variant-numeric: tabular-nums; }
    .reading-value.primary { color: var(--blue); font-size: 27px; letter-spacing: -.02em; }
    .reading-unit { margin-left: 5px; color: var(--muted); font-size: 10px; font-weight: 450; letter-spacing: 0; }
    .bike-controls { display: grid; grid-template-columns: auto minmax(145px, 1fr); align-items: center; gap: 10px 18px; }
    .ride-actions { display: flex; align-items: center; gap: 7px; }
    .ride-button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      min-height: 32px;
      padding: 5px 11px;
      color: var(--blue-deep);
      background: var(--paper);
      border: 1px solid var(--line);
      border-radius: 9px;
      font: inherit;
      font-size: 11px;
      cursor: pointer;
      transition: background .16s ease, border-color .16s ease;
    }
    .ride-button:hover { background: var(--soft); border-color: #b9ccdc; }
    .ride-button.primary { color: #fff; background: var(--blue); border-color: var(--blue); }
    .ride-button.primary:hover { background: var(--blue-deep); }
    .ride-button:focus-visible, .gear-option input:focus-visible + span, .cadence-control input:focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
    .play-icon { width: 0; height: 0; margin-left: 2px; border-top: 5px solid transparent; border-bottom: 5px solid transparent; border-left: 8px solid currentColor; }
    .is-running .play-icon { width: 8px; height: 10px; margin-left: 0; border: 0; border-left: 3px solid currentColor; border-right: 3px solid currentColor; }
    .lap-icon { font-size: 16px; line-height: 1; }
    .cadence-control { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 10px; color: var(--muted); font-size: 11px; }
    .cadence-control output { min-width: 57px; color: var(--ink); text-align: right; font-size: 11px; font-variant-numeric: tabular-nums; }
    .cadence-control input { width: 100%; min-width: 0; height: 18px; margin: 0; accent-color: var(--blue); cursor: pointer; }
    .gear-picker { grid-column: 1 / -1; display: grid; grid-template-columns: auto 1fr; align-items: center; gap: 12px; }
    .gear-title { color: var(--muted); font-size: 11px; white-space: nowrap; }
    .gear-options { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 5px; }
    .gear-option { position: relative; display: block; min-width: 0; cursor: pointer; }
    .gear-option input { position: absolute; width: 1px; height: 1px; margin: 0; opacity: 0; pointer-events: none; }
    .gear-option span {
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 29px;
      color: var(--muted);
      background: var(--soft);
      border: 1px solid transparent;
      border-radius: 7px;
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      transition: color .16s ease, background .16s ease;
    }
    .gear-option span small { margin-left: 3px; font-size: 8px; opacity: .7; }
    .gear-option input:checked + span { color: #fff; background: var(--blue); box-shadow: 0 2px 5px rgba(23,105,170,.18); }
    .gear-option:hover span { border-color: #c3d5e4; }
    @media (max-width: 480px) {
      .bike-card { padding: 13px 12px; border-radius: 14px; }
      .bike-heading { display: block; margin-bottom: 0; }
      .bike-kicker { display: block; margin-bottom: 3px; }
      .bike-heading h2 { font-size: 18px; }
      .bike-art { height: 184px; }
      .bike-art .art-note { display: none; }
      .bike-readings { margin-top: 0; margin-bottom: 11px; padding: 7px 5px; gap: 5px; }
      .reading-value.primary { font-size: 24px; }
      .reading-value { font-size: 17px; }
      .reading-unit { margin-left: 3px; font-size: 9px; }
      .bike-controls { grid-template-columns: 1fr; gap: 9px; }
      .ride-actions { justify-content: center; }
      .cadence-control { grid-row: 1; }
      .ride-actions { grid-row: 2; }
      .gear-picker { gap: 8px; }
      .gear-options { gap: 3px; }
      .gear-option span { min-height: 30px; }
      .gear-option span small { display: none; }
    }
    @media (prefers-color-scheme: dark) {
      .bike-card {
        --ink: #e4edf5;
        --muted: #91a3b5;
        --blue: #67aee8;
        --blue-deep: #9bcdf3;
        --line: #2a3b4a;
        --paper: #17232e;
        --soft: #1d2c39;
        --gold: #d4ac59;
      }
      .ride-button.primary { color: #102337; }
      .ride-button.primary:hover { color: #fff; background: #397ead; }
      .gear-option input:checked + span { color: #102337; box-shadow: none; }
      .gear-option:hover span { border-color: #527088; }
      .ride-button:hover { border-color: #527088; }
      .gear-option input:focus-visible + span { outline-color: #9bcdf3; }
    }
    @media (prefers-reduced-motion: reduce) {
      .bike-card * { transition: none !important; }
    }
  </style>

  <header class="bike-heading">
    <span class="bike-kicker">THE DRIVETRAIN</span>
    <h2>把踩踏，变成前进</h2>
  </header>

  <div class="ride-panel">
    <svg class="bike-art" viewBox="0 0 720 255" role="img" aria-labelledby="bike-svg-title bike-svg-desc" xmlns="http://www.w3.org/2000/svg">
      <title id="bike-svg-title">蓝色公路自行车传动示意图</title>
      <desc id="bike-svg-desc">踏板带动四十二齿牙盘，经金色链条驱动后轮飞轮；车轮、牙盘和踏板随踏频转动。</desc>
      <defs>
        <linearGradient id="tube-blue" x1="0" y1="0" x2="0.8" y2="1">
          <stop offset="0" stop-color="#3b91cf"/>
          <stop offset=".52" stop-color="#1769aa"/>
          <stop offset="1" stop-color="#0b4b80"/>
        </linearGradient>
        <linearGradient id="metal" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#f4f7f9"/>
          <stop offset=".45" stop-color="#8fa1ad"/>
          <stop offset="1" stop-color="#dce4e9"/>
        </linearGradient>
        <radialGradient id="ground-shadow">
          <stop offset="0" stop-color="#527087" stop-opacity=".16"/>
          <stop offset="1" stop-color="#527087" stop-opacity="0"/>
        </radialGradient>
      </defs>

      <ellipse cx="356" cy="239" rx="316" ry="10" fill="url(#ground-shadow)"/>
      <path d="M51 246H650" fill="none" stroke="var(--line)" stroke-width="1" stroke-linecap="round"/>

      <!-- Two equal 700C wheels with separately rotating spokes. -->
      <g fill="none">
        <circle cx="148" cy="166" r="76" stroke="#263746" stroke-width="6"/>
        <circle cx="561" cy="166" r="76" stroke="#263746" stroke-width="6"/>
        <circle cx="148" cy="166" r="71" stroke="#bdcbd4" stroke-width="2.2"/>
        <circle cx="561" cy="166" r="71" stroke="#bdcbd4" stroke-width="2.2"/>
        <circle cx="148" cy="166" r="68.5" stroke="#eef2f5" stroke-width="1"/>
        <circle cx="561" cy="166" r="68.5" stroke="#eef2f5" stroke-width="1"/>
      </g>
      <g id="rear-spokes" fill="none" stroke="#a8b8c4" stroke-width=".75" opacity=".85">
        <path d="M148 166L148 96M148 166L183 105M148 166L209 131M148 166L218 166M148 166L209 201M148 166L183 227M148 166L148 236M148 166L113 227M148 166L87 201M148 166L78 166M148 166L87 131M148 166L113 105M148 166L183 105M148 166L78 166M148 166L113 227M148 166L209 201"/>
        <circle cx="148" cy="166" r="6" fill="url(#metal)" stroke="#718692"/>
      </g>
      <g id="front-spokes" fill="none" stroke="#a8b8c4" stroke-width=".75" opacity=".85">
        <path d="M561 166L561 96M561 166L596 105M561 166L622 131M561 166L631 166M561 166L622 201M561 166L596 227M561 166L561 236M561 166L526 227M561 166L500 201M561 166L491 166M561 166L500 131M561 166L526 105M561 166L596 105M561 166L491 166M561 166L526 227M561 166L622 201"/>
        <circle cx="561" cy="166" r="6" fill="url(#metal)" stroke="#718692"/>
      </g>

      <!-- Rear triangle, front triangle and tapered fork. -->
      <g fill="none" stroke-linecap="round" stroke-linejoin="round">
        <path d="M148 166L267 70L320 176L148 166L284 106" stroke="#0b3558" stroke-width="8" opacity=".14" transform="translate(0 2)"/>
        <path d="M148 166L320 176L267 70Z" stroke="url(#tube-blue)" stroke-width="7"/>
        <path d="M267 70L479 73L494 119L320 176L267 70" stroke="url(#tube-blue)" stroke-width="9"/>
        <path d="M271 74L475 77M324 170L488 116" stroke="#76b9e5" stroke-width="1.5" opacity=".65"/>
        <path d="M494 119L561 166" stroke="#0a477b" stroke-width="10"/>
        <path d="M490 119L555 166" stroke="url(#tube-blue)" stroke-width="8"/>
        <path d="M479 73L494 119" stroke="#0b4b80" stroke-width="12"/>
        <path d="M479 76L492 116" stroke="#3387c3" stroke-width="7"/>
        <path d="M263 68L253 40" stroke="url(#metal)" stroke-width="6"/>
        <path d="M251 40L279 39" stroke="#263746" stroke-width="8"/>
        <path d="M254 38L277 37" stroke="#72828d" stroke-width="1.3"/>
        <path d="M479 73L470 47L451 42" stroke="url(#metal)" stroke-width="5"/>
        <path d="M451 42L438 43L434 57Q434 65 443 64L452 62" stroke="#263746" stroke-width="6"/>
        <path d="M452 44L473 45" stroke="#263746" stroke-width="6"/>
        <path d="M443 51C468 63 469 92 491 98" stroke="#465a68" stroke-width="1.3"/>
        <path d="M275 96L295 97" stroke="#d8e2e9" stroke-width="7"/>
        <path d="M308 144L328 138" stroke="#d8e2e9" stroke-width="7"/>
      </g>
      <g transform="rotate(42 286 95)">
        <path d="M284 80L289 111" stroke="#1a5d8f" stroke-width="11" stroke-linecap="round"/>
        <path d="M285 82L288 91" stroke="#e6edf2" stroke-width="7" stroke-linecap="round"/>
      </g>

      <!-- Chain runs behind the cassette and chainring. -->
      <path id="chain" d="M148 154L319 134A42 42 0 0 1 322 217L148 178A12 12 0 0 1 148 154Z" fill="none" stroke="#9d742e" stroke-width="4.5" stroke-linejoin="round"/>
      <path id="chain-links" d="M148 154L319 134A42 42 0 0 1 322 217L148 178A12 12 0 0 1 148 154Z" fill="none" stroke="#e2bc68" stroke-width="2.5" stroke-dasharray="2.2 3.3" stroke-linecap="round"/>
      <g id="rear-cog" fill="none" stroke="#71838e">
        <circle cx="148" cy="166" r="13" fill="var(--paper)" stroke-width="2.5"/>
        <circle cx="148" cy="166" r="8" stroke-width="1.5"/>
        <path d="M148 154V178M136 166H160M140 158L156 174M156 158L140 174" stroke-width="1.4"/>
        <circle cx="148" cy="166" r="3" fill="#647986" stroke="none"/>
      </g>
      <g id="chainring">
        <circle cx="320" cy="176" r="42" fill="var(--paper)" stroke="#718795" stroke-width="2.5"/>
        <circle cx="320" cy="176" r="37.5" fill="none" stroke="#aab9c2" stroke-width="1"/>
        <g fill="none" stroke="#8ba0ad" stroke-width="5" stroke-linecap="round">
          <path d="M320 176L320 141M320 176L353 165M320 176L341 204M320 176L299 204M320 176L287 165"/>
        </g>
        <circle cx="320" cy="176" r="15" fill="url(#metal)" stroke="#8296a3" stroke-width="1.5"/>
        <circle cx="320" cy="141" r="3" fill="var(--blue)"/>
      </g>
      <circle cx="320" cy="176" r="7" fill="#324b5d" stroke="#d3dde3" stroke-width="2"/>
      <g id="crank" fill="none" stroke-linecap="round">
        <path d="M289 176H351" stroke="#566f80" stroke-width="6"/>
        <path d="M289 176L274 179M351 176L366 173" stroke="#243c4e" stroke-width="4"/>
        <path d="M265 179H282M358 173H375" stroke="#263746" stroke-width="6"/>
        <path d="M267 177H280M360 171H373" stroke="#b88a36" stroke-width="1.5"/>
      </g>

      <!-- Calipers, axle hardware and restrained technical annotations. -->
      <g fill="none" stroke="#526976" stroke-width="1.6">
        <path d="M241 79Q250 70 260 78M250 76L253 87M537 89Q548 81 557 91M547 87L550 97"/>
        <circle cx="320" cy="176" r="3" fill="#dce4e9"/>
      </g>
      <g class="art-note" fill="#708094" font-family="inherit" font-size="9" letter-spacing=".06em">
        <path d="M365 142L389 121H417" fill="none" stroke="#b9c8d3" stroke-width="1"/>
        <text x="393" y="115">42T 牙盘</text>
        <path d="M136 188L111 211H82" fill="none" stroke="#b9c8d3" stroke-width="1"/>
        <text x="36" y="215">7 速飞轮</text>
        <text x="510" y="29" fill="#1769aa" letter-spacing=".12em">700C · 2.1 m</text>
      </g>
    </svg>

    <div class="bike-readings" aria-label="实时传动数据">
      <div class="reading">
        <span class="reading-label">齿比</span>
        <span class="reading-value"><output id="ratio">1.50</output><span class="reading-unit">: 1</span></span>
      </div>
      <div class="reading">
        <span class="reading-label">车速</span>
        <span class="reading-value primary"><output id="speed">11.34</output><span class="reading-unit">km/h</span></span>
      </div>
      <div class="reading">
        <span class="reading-label">轮速</span>
        <span class="reading-value"><output id="wheel-speed">90.0</output><span class="reading-unit">rpm</span></span>
      </div>
    </div>
  </div>

  <div class="bike-controls">
    <div class="ride-actions">
      <button class="ride-button primary" id="play" type="button" aria-label="播放演示" aria-pressed="false"><span class="play-icon" aria-hidden="true"></span><span id="play-label">播放</span></button>
      <button class="ride-button" id="lap" type="button" aria-label="慢放一圈"><span class="lap-icon" aria-hidden="true">↻</span>慢放一圈</button>
    </div>
    <label class="cadence-control" for="cadence">
      <span>踏频</span>
      <input id="cadence" type="range" min="30" max="120" step="1" value="60" aria-label="踏频">
      <output id="cadence-value" for="cadence">60 rpm</output>
    </label>
    <div class="gear-picker">
      <span class="gear-title" id="gear-label">后飞轮档位</span>
      <div class="gear-options" role="radiogroup" aria-labelledby="gear-label">
        <label class="gear-option" id="gear1"><input type="radio" name="gear" value="1" checked><span>1<small>28T</small></span></label>
        <label class="gear-option" id="gear2"><input type="radio" name="gear" value="2"><span>2<small>24T</small></span></label>
        <label class="gear-option" id="gear3"><input type="radio" name="gear" value="3"><span>3<small>22T</small></span></label>
        <label class="gear-option" id="gear4"><input type="radio" name="gear" value="4"><span>4<small>20T</small></span></label>
        <label class="gear-option" id="gear5"><input type="radio" name="gear" value="5"><span>5<small>18T</small></span></label>
        <label class="gear-option" id="gear6"><input type="radio" name="gear" value="6"><span>6<small>16T</small></span></label>
        <label class="gear-option" id="gear7"><input type="radio" name="gear" value="7"><span>7<small>14T</small></span></label>
      </div>
    </div>
  </div>

  <script>
    (() => {
      'use strict';
      const teeth = [28, 24, 22, 20, 18, 16, 14];
      const byId = (id) => document.getElementById(id);
      const cadence = byId('cadence');
      const gears = Array.from(document.querySelectorAll('input[name="gear"]'));
      const play = byId('play');
      const crank = byId('crank');
      const chainring = byId('chainring');
      const rearSpokes = byId('rear-spokes');
      const frontSpokes = byId('front-spokes');
      const rearCog = byId('rear-cog');
      const chainLinks = byId('chain-links');
      let selectedTeeth = teeth[0];
      let running = false;
      let oneLap = false;
      let angle = 0;
      let previousTime = 0;
      let animationFrame = 0;

      function updateReadings() {
        const rpm = Number(cadence.value);
        selectedTeeth = teeth[Number(document.querySelector('input[name="gear"]:checked').value) - 1];
        const ratio = 42 / selectedTeeth;
        const wheelRpm = rpm * ratio;
        byId('ratio').value = ratio.toFixed(2);
        byId('speed').value = (rpm * ratio * 2.1 * 60 / 1000).toFixed(2);
        byId('wheel-speed').value = wheelRpm.toFixed(1);
        byId('cadence-value').value = rpm + ' rpm';
        draw();
      }

      function draw() {
        const wheelAngle = angle * 42 / selectedTeeth;
        crank.setAttribute('transform', 'rotate(' + angle + ' 320 176)');
        chainring.setAttribute('transform', 'rotate(' + angle + ' 320 176)');
        rearSpokes.setAttribute('transform', 'rotate(' + wheelAngle + ' 148 166)');
        frontSpokes.setAttribute('transform', 'rotate(' + wheelAngle + ' 561 166)');
        rearCog.setAttribute('transform', 'rotate(' + wheelAngle + ' 148 166)');
        chainLinks.setAttribute('stroke-dashoffset', String(-angle * .115));
      }

      function updatePlayButton() {
        play.classList.toggle('is-running', running);
        play.setAttribute('aria-pressed', String(running));
        play.setAttribute('aria-label', running ? '暂停演示' : '播放演示');
        byId('play-label').textContent = running ? '暂停' : '播放';
      }

      function animate(now) {
        if (!running) return;
        const elapsed = Math.min((now - previousTime) / 1000, .06);
        previousTime = now;
        const rate = oneLap ? .14 : 1;
        angle += Number(cadence.value) * 6 * elapsed * rate;
        if (oneLap && angle >= 360) {
          angle = 0;
          running = false;
          oneLap = false;
          updatePlayButton();
        }
        draw();
        if (running) animationFrame = window.requestAnimationFrame(animate);
      }

      function start(slow) {
        window.cancelAnimationFrame(animationFrame);
        running = true;
        oneLap = slow;
        if (slow) angle = 0;
        previousTime = performance.now();
        updatePlayButton();
        animationFrame = window.requestAnimationFrame(animate);
      }

      play.addEventListener('click', () => {
        if (running) {
          running = false;
          oneLap = false;
          window.cancelAnimationFrame(animationFrame);
          updatePlayButton();
        } else {
          start(false);
        }
      });
      byId('lap').addEventListener('click', () => start(true));
      cadence.addEventListener('input', updateReadings);
      cadence.addEventListener('change', updateReadings);
      gears.forEach((gear) => {
        gear.addEventListener('input', updateReadings);
        gear.addEventListener('change', updateReadings);
      });
      updateReadings();
      updatePlayButton();
    })();
  </script>
</section>`,
};
