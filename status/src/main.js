import { HostRequestError, connectHost } from '@openchamber/sdk';
import { applyHostReady, mountBanner } from '@openchamber/sdk/ui';
import { compact, percent, seconds } from '../../shared/summary.js';
import { compress, createCurveMotion, drawDue, easeToward, nextScale, seriesPoints, smoothPath } from '../../shared/chart.js';
import { dotState, mountCells, paintCells } from '../../shared/cells.js';
import { el } from '../../shared/dom.js';
import { speedTier } from '../../shared/speed-color.js';

const host = connectHost();
const root = document.querySelector('#root');
if (!root) throw new Error('Missing #root');

const POLL_MS = 500;
// An idle spark only slides sideways: at this width 200 ms is sub-pixel, so it
// redraws at 5 fps instead of at the display rate (issue #1).
const IDLE_DRAW_MS = 200;

let sessionId = null;
let timer = null;
let inflight = false;
let mounted = false;
let notice = null;
let banner = null;
let ui = null;
let current = null;
let cellNodes = new Map();
let failures = 0;
let pollGeneration = 0;
let lastHeight = 0;
let receivedAt = 0;
let sparkScale = 1;
let lastIdleDrawAt = -Infinity;
let sparkDrawAt = null;
let sparkNodes = null;
const animateCurve = createCurveMotion();
let lastStepsSeq = -1;
let targetTps = 0;
let shownTps = 0;
let lastRounded = -1;
let streamingNow = false;
let lastTier = '';
let modelsOpen = false;
let modelsKey = '';

// The same rule as the panel: a reader who asked for less motion reads the
// measured number, drawn without the easing travel.
const REDUCED_MOTION =
  typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Same easing as the panel: the value is measured, the movement is drawn. The
 * colour follows the number on screen, not the target, so the two never
 * disagree.
 */
function animateSpeed(dt) {
  if (!ui) return;
  shownTps = REDUCED_MOTION ? targetTps : easeToward(shownTps, targetTps, dt);
  const rounded = Math.round(shownTps);
  if (rounded !== lastRounded) {
    lastRounded = rounded;
    ui.tps.textContent = String(rounded);
  }
  paintTier();
}

/**
 * Colour the headline by its tier. This runs on every animation frame, so it
 * writes the attribute only when the tier changes. It classifies the rounded
 * number, the digits on screen, so colour and value turn together at 20/50/90/
 * 150. A quiet or idle rate carries no tier and keeps the neutral text colour:
 * a resting 0 is not a slow stream.
 */
function paintTier() {
  const tier = ui && streamingNow && lastRounded >= 0 ? speedTier(lastRounded) : '';
  if (tier === lastTier) return;
  lastTier = tier;
  if (tier) ui.tps.dataset.tier = tier;
  else delete ui.tps.dataset.tier;
}

/** The host's clock at the last answer, advanced by the time since it arrived. */
function projectedNow(data) {
  return (data.generatedAt || Date.now()) + Math.min(1500, performance.now() - receivedAt);
}

/**
 * The section is exactly as tall as its content, whatever the labels say today.
 * It measures #root, which carries no height of its own: measuring a root that
 * stretches to the frame would feed the frame's height back into the next
 * measurement and the section would creep taller on every render.
 */
function fitHeight() {
  const content = ui?.app ? ui.app.scrollHeight : 0;
  const noticeHeight = notice ? notice.scrollHeight : 0;
  const measured = Math.ceil(content + noticeHeight) + 6;
  const next = Math.min(320, Math.max(24, measured));
  if (next === lastHeight) return;
  lastHeight = next;
  void host.setHeight(next).catch((error) => {
    // An older host may not resize sections; say so once, never silently.
    if (lastHeight === next) lastHeight = 0;
    console.warn('token meter: setHeight was refused', error);
  });
}

function build() {
  notice = el('div', 'notice');
  root.append(notice);
  const app = el('div', 'mini');
  app.innerHTML = `
    <div class="line">
      <span class="dot"></span>
      <div class="speed">
        <span class="speed-value" title="the session and every streaming subagent, added together"><b class="tps">0</b><span class="unit">t/s</span></span>
        <span class="last"><span class="last-rate"></span><span class="last-rest"></span></span>
      </div>
      <svg class="spark" data-chart="spark" height="30" aria-hidden="true"></svg>
    </div>
    <div class="grid totals-grid"></div>
    <div class="models" hidden>
      <button class="models-toggle" type="button" aria-expanded="false" title="every model this session ran, with its own numbers · open"></button>
      <div class="models-detail" hidden></div>
    </div>
  `;
  root.append(app);
  return {
    app,
    dot: app.querySelector('.dot'),
    tps: app.querySelector('.tps'),
    lastRate: app.querySelector('.last-rate'),
    lastRest: app.querySelector('.last-rest'),
    spark: app.querySelector('[data-chart="spark"]'),
    grid: app.querySelector('.grid'),
    models: app.querySelector('.models'),
    modelsToggle: app.querySelector('.models-toggle'),
    modelsDetail: app.querySelector('.models-detail'),
  };
}

function drawSpark(data) {
  const svg = ui.spark;
  const width = Math.max(60, svg.clientWidth || 120);
  const height = 30;
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  // Keep the SVG tree: display-rate animation only changes path attributes.
  if (!sparkNodes) {
    svg.innerHTML = `<defs><linearGradient id="tm-spark-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(--oc-primary)" stop-opacity="0.4" /><stop offset="100%" stop-color="var(--oc-primary)" stop-opacity="0" /></linearGradient></defs>` +
      `<line data-role="spark-baseline" x1="0" y1="29" y2="29" stroke="var(--oc-primary)" stroke-width="1.2" opacity="0.4" />` +
      `<path data-role="spark-fill" fill="url(#tm-spark-fill)" />` +
      `<path data-role="spark-line" fill="none" stroke="var(--oc-primary)" stroke-width="1.3" stroke-linejoin="round" />`;
    sparkNodes = {
      baseline: svg.querySelector('[data-role="spark-baseline"]'),
      fill: svg.querySelector('[data-role="spark-fill"]'),
      line: svg.querySelector('[data-role="spark-line"]'),
    };
  }
  const series = Array.isArray(data.points) ? data.points : [];
  const now = projectedNow(data);
  const from = now - 60_000;
  const visible = series.filter((point) => point.t >= from && point.t <= now);
  // Retain this compact chart's typical-rate scale; the rail uses a peak axis.
  const ranked = visible.map((point) => point.v).sort((a, b) => a - b);
  const typical = ranked.length ? ranked[Math.min(ranked.length - 1, Math.floor(ranked.length * 0.92))] : 0;
  const at = performance.now();
  const dt = sparkDrawAt === null ? 100 : Math.min(200, Math.max(0, at - sparkDrawAt));
  sparkDrawAt = at;
  sparkScale = nextScale(sparkScale, [typical * 1.15, 1], dt);
  const max = Math.max(sparkScale, 1);
  let smoothed = 0;
  const plotted = animateCurve(visible.map((point, index) => {
    smoothed = index === 0 ? point.v : smoothed + (point.v - smoothed) * 0.3;
    return { t: point.t, v: compress(smoothed, max) };
  }), at, REDUCED_MOTION);
  if (visible.length < 2) {
    sparkNodes.baseline.setAttribute('x2', width);
    sparkNodes.baseline.setAttribute('visibility', 'visible');
    sparkNodes.line.removeAttribute('d');
    sparkNodes.fill.removeAttribute('d');
    return;
  }
  sparkNodes.baseline.setAttribute('visibility', 'hidden');
  const points = plotted.map((point) => {
    return {
      x: ((point.t - from) / 60_000) * width,
      y: height - 1 - point.v * (height - 3),
    };
  });
  // The same monotone curve as the panel: the spark shows the shape of a
  // measured rate, so it must not draw a number the service never reported. The
  // fill hangs from the curve down to the bottom edge.
  const line = smoothPath(points);
  const first = points[0];
  const last = points[points.length - 1];
  sparkNodes.fill.setAttribute('d', `${line} L ${last.x.toFixed(1)},${height} L ${first.x.toFixed(1)},${height} Z`);
  sparkNodes.line.setAttribute('d', line);
}

function clearNotice() {
  banner?.dispose();
  banner = null;
  if (notice) notice.textContent = '';
}

/**
 * The per-model split, in the strip's own shape: one chip, closed by default,
 * that opens a table with five rows — the ones that answer "which model did
 * the work" without turning a one-line section into a dashboard. Hidden for a
 * single-model session: the cells above already are that model. The rows are
 * the panel's own, read from the same slim `cost.models` the service sends.
 * The rows are kept tight (10 px, no cell padding) because the section caps
 * its own height: an open split must still fit under it.
 */
function closeModelsSplit() {
  modelsOpen = false;
  modelsKey = '';
  if (!ui) return;
  ui.modelsDetail.hidden = true;
  ui.modelsDetail.replaceChildren();
}

function paintModels(data) {
  const models = Array.isArray(data?.cost?.models) ? data.cost.models : [];
  if (models.length < 2) {
    closeModelsSplit();
    ui.models.hidden = true;
    return;
  }
  ui.models.hidden = false;
  ui.modelsToggle.textContent = `${models.length} models ${modelsOpen ? '▴' : '▾'}`;
  ui.modelsToggle.setAttribute('aria-expanded', modelsOpen ? 'true' : 'false');
  ui.modelsToggle.title = modelsOpen
    ? 'every model this session ran, with its own numbers · close'
    : 'every model this session ran, with its own numbers · open';
  if (!modelsOpen) {
    ui.modelsDetail.hidden = true;
    ui.modelsDetail.replaceChildren();
    modelsKey = '';
    return;
  }  ui.modelsDetail.hidden = false;
  const totalConsumed = Number(data?.totals?.consumed ?? 0);
  // Rebuilt only when the numbers move, not on every answer.
  const key =
    models
      .map((entry) => {
        const tokens = entry.tokens ?? {};
        return `${entry.provider}/${entry.model}|${entry.steps}|${entry.consumed}|${tokens.cacheRead}|${entry.avgTps}|${entry.peakTps}|${entry.ttftMs}`;
      })
      .join('~') + `|${totalConsumed}`;
  if (key === modelsKey) return;
  modelsKey = key;
  // A card carries its display name; a local-endpoint model has none, so the
  // column takes the last path segment and the tooltip keeps the full id.
  const labelOf = (entry) => entry.name || String(entry.model ?? '').split('/').pop() || 'model';
  const cell = (entry, read) => {
    const value = read(entry);
    return value === null ? el('td', 'models-dim', '—') : el('td', null, String(value));
  };
  const table = el('table', 'models-table');
  const headRow = el('tr');
  headRow.append(el('th'));
  for (const entry of models) {
    const th = el('th');
    const label = el('span', 'models-col', labelOf(entry));
    label.title = [entry.provider, entry.model].filter(Boolean).join('/');
    th.append(label);
    headRow.append(th);
  }
  const thead = el('thead');
  thead.append(headRow);
  table.append(thead);
  const tbody = el('tbody');
  const rows = [
    ['Steps', (entry) => Number(entry.steps ?? 0)],
    ['Share', (entry) => (totalConsumed > 0 ? percent(Number(entry.consumed ?? 0) / totalConsumed, 1) : null)],
    [
      'Cache hit',
      (entry) => {
        const consumed = Number(entry.consumed ?? 0);
        const read = Number((entry.tokens ?? {}).cacheRead ?? 0);
        return consumed > 0 ? percent(read / consumed, 1) : null;
      },
    ],
    ['avg t/s', (entry) => (Number(entry.avgTps ?? 0) > 0 ? Math.round(Number(entry.avgTps)) : null)],
    ['Consumed', (entry) => compact(entry.consumed ?? 0), true],
  ];
  for (const [label, read, total] of rows) {
    const tr = el('tr', total ? 'models-total' : '');
    tr.append(el('td', null, label));
    for (const entry of models) tr.append(cell(entry, read));
    tbody.append(tr);
  }
  table.append(tbody);
  ui.modelsDetail.replaceChildren(table);
}

function render(data) {
  if (data.ok === false) {
    // An error is not a moment to keep a detail table open: the split belongs
    // to a session the service is no longer answering for.
    closeModelsSplit();
    if (!banner) {
      banner = mountBanner(notice, {
        tone: 'warning',
        title: 'Token meter is not reading OpenCode',
        body: data.error || 'Allow the extension in Settings → Extensions.',
      });
    }
    // The banner is part of the section; without this the host keeps the old
    // height and clips the last row. Measure again after layout settles.
    fitHeight();
    requestAnimationFrame(fitHeight);
    return;
  }
  clearNotice();
  paintCells(cellNodes, data);
  paintModels(data);
  const streaming = data.status === 'streaming';
  ui.dot.dataset.state = dotState(data.status);
  const quiet = (data.live?.charsPerSecond ?? 0) < 5;
  targetTps = streaming ? (data.live?.tps ?? 0) : 0;
  if (lastRounded === -1) {
    shownTps = targetTps;
    lastRounded = Math.round(shownTps);
    ui.tps.textContent = String(lastRounded);
  }
  const quietRate = streaming && quiet;
  streamingNow = streaming && !quiet;
  ui.tps.classList.toggle('quiet', quietRate);
  paintTier();
  const lastStep = data.live?.lastStep;
  const lastSub = lastStep?.sub ? ' · sub' : '';
  if (data.status === 'tool') {
    ui.lastRate.textContent = '';
    delete ui.lastRate.dataset.tier;
    ui.lastRest.textContent = data.live?.subagent ? 'subagent tool' : 'running a tool';
  } else if (lastStep?.tps) {
    ui.lastRate.textContent = `last ${Math.round(lastStep.tps)} t/s`;
    // Classify the digits on screen, exactly like the headline, so a 19.6 t/s
    // step printed as "20" is not coloured as a slow rate.
    ui.lastRate.dataset.tier = speedTier(Math.round(lastStep.tps));
    ui.lastRest.textContent = lastSub;
  } else {
    ui.lastRate.textContent = '';
    delete ui.lastRate.dataset.tier;
    ui.lastRest.textContent = lastStep ? `last step ${seconds(lastStep.ms)} · too short to rate${lastSub}` : 'no finished step yet';
  }

  drawSpark(data);
  fitHeight();
}

async function poll() {
  if (!sessionId || inflight || document.hidden) return;
  const asked = sessionId;
  inflight = true;
  try {
    const result = await host.serviceRequest({
      method: 'GET',
      path: '/state',
      // The status surface needs counters and the fine series only; the
      // service leaves the step list and the zoomed-out series off the answer.
      query: { session: asked, steps: String(lastStepsSeq), surface: 'status' },
    });
    // The section may have moved to another session while this was in flight;
    // the answer is about the session that left and must not paint.
    if (asked !== sessionId) return;
    const data = JSON.parse(result.body);
    // This surface draws no steps: it keeps the sequence only, so the service
    // leaves the list off the answer.
    if (typeof data.stepsSeq === 'number') lastStepsSeq = data.stepsSeq;
    data.points = seriesPoints(data);
    current = data;
    receivedAt = performance.now();
    failures = 0;
    render(data);
  } catch (error) {
    if (asked !== sessionId) return;
    failures += 1;
    closeModelsSplit();
    const code = error instanceof HostRequestError ? error.code : '';
    if (!banner) {
      banner = mountBanner(notice, {
        tone: 'warning',
        title: 'Token meter is not running',
        body:
          code === 'SERVICE_FAILED'
            ? `The local service stopped: ${error instanceof Error ? error.message : String(error)}`
            : 'Open Settings → Extensions → Token Meter and allow the local service.',
      });
      fitHeight();
      requestAnimationFrame(fitHeight);
    }
  } finally {
    inflight = false;
  }
}

function stopPolling() {
  pollGeneration += 1;
  if (timer) clearTimeout(timer);
  timer = null;
}

function startPolling() {
  stopPolling();
  if (!sessionId) return;
  // A poll already in flight when the session changes must not schedule a
  // second chain: two chains meant two requests per tick.
  const generation = pollGeneration;
  const loop = async () => {
    if (generation !== pollGeneration) return;
    await poll();
    if (generation !== pollGeneration || !sessionId) return;
    const delay = failures > 0 ? Math.min(5_000, POLL_MS * 2 ** Math.min(4, failures)) : POLL_MS;
    timer = setTimeout(() => void loop(), delay);
  };
  void loop();
}

host.onReady((ctx) => {
  applyHostReady(ctx, document.documentElement);
  if (!mounted) {
    mounted = true;
    ui = build();
    cellNodes = mountCells(ui.grid);
    ui.modelsToggle.addEventListener('click', () => {
      modelsOpen = !modelsOpen;
      if (current) paintModels(current);
      // The chip opens a table below it: the section grows, so measure again.
      fitHeight();
      requestAnimationFrame(fitHeight);
    });
    const observer = new ResizeObserver(() => {
      if (current) drawSpark(current);
    });
    observer.observe(ui.spark);
    // Match the rail graph and the eased digits at the display's own cadence.
    let lastFrame = 0;
    const paint = (stamp) => {
      requestAnimationFrame(paint);
      const dt = lastFrame ? Math.min(200, stamp - lastFrame) : 16;
      lastFrame = stamp;
      // Same limit as the panel: Electron may not report an app-hidden window,
      // so an idle spark there is bounded by the idle clock, not stopped.
      if (!document.hidden) {
        animateSpeed(dt);
        // A working session follows the display clock; an idle spark only
        // scrolls sideways, so it draws on the idle clock (issue #1). A poll
        // answer still draws on arrival through render().
        const at = performance.now();
        if (current && !REDUCED_MOTION && drawDue(streamingNow, lastIdleDrawAt, at, IDLE_DRAW_MS)) {
          lastIdleDrawAt = at;
          drawSpark(current);
        }
      }
    };
    requestAnimationFrame(paint);
    fitHeight();
  }
  const nextSession = ctx.session?.id ?? null;
  if (nextSession === sessionId) return;
  // Same reset as the panel: no digits, tier, spark scale or last-step line
  // from the previous session may survive the switch.
  targetTps = 0;
  shownTps = 0;
  lastRounded = 0;
  streamingNow = false;
  lastTier = '';
  sparkScale = 1;
  sparkDrawAt = null;
  ui.tps.textContent = '0';
  delete ui.tps.dataset.tier;
  ui.lastRate.textContent = '';
  ui.lastRest.textContent = 'no finished step yet';
  delete ui.lastRate.dataset.tier;
  // A breathing dot belongs to the session that left until the first answer.
  ui.dot.dataset.state = dotState('idle');
  lastStepsSeq = -1;
  sessionId = nextSession;
  current = null;
  clearNotice();
  // The cells and the model split describe the session that left; painted
  // empty, they cannot sit under the new session's name until its first
  // answer lands.
  closeModelsSplit();
  if (ui.models) ui.models.hidden = true;
  paintCells(cellNodes, {});
  drawSpark({ points: [] });
  fitHeight();
  if (!sessionId) {
    stopPolling();
    ui.app.style.display = 'none';
    // The host still draws the section title, so say why the body is empty
    // instead of handing it a blank box.
    if (!banner) notice.replaceChildren(el('span', 'empty-note', 'Open a chat to read its usage.'));
    fitHeight();
    return;
  }
  ui.app.style.display = '';
  startPolling();
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void poll();
});
