// Aggregates token usage for one session from OpenCode's own API and event stream.
// No DOM, no host: the server in ./main.js hands it an `apiGet` function.
import { ratesOf } from '../../shared/chart.js';
import { isPeakAt, tariffTiers, timeTariff } from '../../shared/pricing.js';
import { computeApiValue, resolvePrice } from '../../shared/price-resolve.js';

const HISTORY_PAGES = 20;
const HISTORY_PAGE_SIZE = 100;
const MAX_STEPS = 1000;
const SERIES_POINTS = 240;
// The coarse ring behind the live one: one bucket per second, five minutes of
// it, so the panel can zoom the chart out from 60 s to 5 min.
const LONG_POINTS = 300;
// Below a minute of buckets the live series already covers the window, and the
// coarse one would only repeat it.
const LONG_MIN_POINTS = 61;
const SERIES_INTERVAL_MS = 250;
const LONG_BUCKET_MS = 1000;
const LIVE_WINDOW_MS = 3_000;
const DEFAULT_CHARS_PER_TOKEN = 0.28;
// A tool's argument JSON follows a schema, not a thought: past this many
// characters per call it stops saying anything about generation speed.
const TOOL_CHARS_MAX = 200;
// Which subagent states still count as working, best first for the list.
const SUBAGENT_RANK = { streaming: 0, tool: 1, 'waiting-permission': 2, 'waiting-question': 2 };
// How many tree members the roster carries. The list is drawn, not scrolled to
// the end, and a delegating turn can name dozens.
const ROSTER_CAP = 200;
// A subagent is worth listing for an hour after it last moved. Past that the
// roster is a museum, and every entry is a read the tree does not need.
const ROSTER_TTL_MS = 60 * 60_000;
// The chart's own hour: ten-second buckets, 360 of them. A second-granular hour
// would be 3,600 numbers on every poll; this is 2 KB.
const WIDE_POINTS = 360;
const WIDE_BUCKET_MS = 10_000;

export const LIVE_TYPES = new Set([
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.step.started',
  'session.step.streamed',
  'session.step.ended',
  'session.step.failed',
  'session.text.started',
  'session.text.delta',
  'session.text.ended',
  'session.reasoning.started',
  'session.reasoning.delta',
  'session.reasoning.ended',
  'session.tool.input.started',
  'session.tool.input.delta',
  'session.tool.input.ended',
  'session.tool.called',
  'session.tool.success',
  'session.tool.failed',
  'session.usage.updated',
  'session.usage.recorded',
  'permission.asked',
  'permission.replied',
  'form.created',
  'form.replied',
  'form.cancelled',
]);

const emptyTotals = () => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  steps: 0,
});

export function createCollector(id) {
  return {
    id,
    // A subagent's session names its parent; the service fills this in when it
    // learns the lineage. A watched parent's numbers are the sum of its tree.
    parentId: null,
    // The session's own title, for the rail panel's subagent list.
    title: null,
    watched: false,
    watchedAt: 0,
    lineageAt: 0,
    lineageTriedAt: 0,
    lineageLoading: false,
    // The model the session is running, for the recovered cost rates, and the
    // provider that bills it, for a time-of-day tariff when it has one.
    model: null,
    provider: null,
    status: 'idle',
    // How many tool calls are running right now. A turn can run two at once,
    // and the first to finish must not hand the status back while the other
    // is still running.
    pendingTools: 0,
    error: null,
    totals: emptyTotals(),
    totalsFrom: 'history',
    steps: [],
    stepsSeq: 0,
    // The full history count, even when steps is capped at 1000.
    knownSteps: 0,
    series: [],
    // One bucket per second: { t: start of that second, sum, n }. The average
    // is worked out when the snapshot is built, so a bucket stays one object.
    seriesLong: [],
    // One bucket per ten seconds: { t, sum, n }, an hour at most.
    seriesWide: [],
    chars: [],
    charsPerToken: DEFAULT_CHARS_PER_TOKEN,
    stream: null, // { started, streamed, messageID, chars, firstOutputAt, startedAt, toolChars, deltaParts }
    turnActive: false,
    // When the current or last user turn began, for the last-turn cost. The
    // service fills it from the last user message when it opens mid-turn.
    turnStartedAt: 0,
    turnStartTriedAt: 0,
    turnStartLoading: false,
    ttftMs: null,
    lastTtftMs: null,
    lastStep: null,
    historyAt: 0,
    historyPartial: false,
    // True when the first-load deadline cut the history short. The service then
    // retries it once the turn is quiet, instead of leaving it wrong for the
    // five minutes until the reconcile.
    historyCut: false,
    historyTriedAt: 0,
    loading: null,
    // The merged, sorted step list and what snapshot() derives from it; built
    // again only when a member's step list changes.
    derived: null,
    touchedAt: Date.now(),
  };
}

export function wantsEvent(type) {
  return LIVE_TYPES.has(type);
}

/** The part a text, reasoning or tool-input event belongs to. */
function partKey(type, data) {
  const kind = type.includes('reasoning') ? 'reasoning' : type.includes('tool.input') ? 'tool' : 'text';
  return `${kind}:${data.assistantMessageID ?? ''}:${data.ordinal ?? data.id ?? ''}`;
}

function addChars(collector, type, data, at) {
  const delta = type.endsWith('.delta');
  const n = delta
    ? typeof data.delta === 'string'
      ? data.delta.length
      : 0
    : typeof data.text === 'string'
      ? data.text.length
      : 0;
  if (!n) return;
  // A part that streamed its deltas already counted them; its ended event then
  // repeats the whole text (measured: 215 delta chars, 215 ended chars). Add
  // only parts that arrive whole, as some providers send them.
  if (collector.stream) {
    collector.stream.deltaParts ??= new Set();
    const key = partKey(type, data);
    if (!delta && collector.stream.deltaParts.has(key)) return;
    if (delta) collector.stream.deltaParts.add(key);
  }
  const isTool = type === 'session.tool.input.delta' || type === 'session.tool.input.ended';
  if (isTool) {
    if (!collector.stream) return;
    const key = typeof data.id === 'string' ? data.id : 'tool';
    const used = collector.stream.toolChars.get(key) ?? 0;
    const capped = Math.min(n, Math.max(0, TOOL_CHARS_MAX - used));
    if (!capped) return;
    collector.stream.toolChars.set(key, used + capped);
    addWindowChars(collector, data, capped, at);
    return;
  }
  addWindowChars(collector, data, n, at);
}

function addWindowChars(collector, data, n, at) {
  if (collector.stream && typeof data.assistantMessageID === 'string') {
    if (!collector.stream.messageID) collector.stream.messageID = data.assistantMessageID;
    if (collector.stream.messageID === data.assistantMessageID) {
      collector.stream.chars += n;
    }
  }
  // The window scan breaks at the first old bucket, so the array has to stay
  // sorted even if a re-delivered event carries an earlier timestamp.
  const previous = collector.chars[collector.chars.length - 1];
  const t = previous && previous.t > at ? previous.t : at;
  collector.chars.push({ t, n });
  const floor = t - LIVE_WINDOW_MS * 2;
  while (collector.chars.length && collector.chars[0].t < floor) collector.chars.shift();
}

function noteFirstOutput(collector, type, at) {
  if (!collector.stream) return;
  const isOutput =
    type === 'session.text.started' ||
    type === 'session.text.delta' ||
    type === 'session.reasoning.started' ||
    type === 'session.reasoning.delta' ||
    type === 'session.tool.input.started' ||
    type === 'session.tool.input.delta';
  if (!isOutput) return;
  if (collector.stream.firstOutputAt) return;
  collector.stream.firstOutputAt = at;
  const startedAt = collector.stream.started;
  collector.ttftMs = startedAt ? Math.max(0, at - startedAt) : null;
}

function charsInWindow(collector, now) {
  let sum = 0;
  for (let i = collector.chars.length - 1; i >= 0; i -= 1) {
    const bucket = collector.chars[i];
    if (now - bucket.t > LIVE_WINDOW_MS) break;
    sum += bucket.n;
  }
  return sum;
}

function sameShape(tokens) {
  return {
    input: tokens?.input ?? 0,
    output: tokens?.output ?? 0,
    reasoning: tokens?.reasoning ?? 0,
    cacheRead: tokens?.cache?.read ?? 0,
    cacheWrite: tokens?.cache?.write ?? 0,
  };
}

function calibrate(collector, chars, tokens) {
  if (!chars || !tokens) return;
  // tokens per character, so chars/s × this = tokens/s.
  // Above 1 is real: a provider can encrypt reasoning, so its stream carries
  // many tokens for each visible character.
  const ratio = tokens / chars;
  if (!Number.isFinite(ratio) || ratio <= 0) return;
  const clamped = Math.min(6, Math.max(0.02, ratio));
  collector.charsPerToken = collector.charsPerToken * 0.7 + clamped * 0.3;
}

/**
 * A cumulative reading raises a counter and never lowers it: OpenCode's usage
 * record and the live event stream differ by a rounding step, and a running
 * meter may not fall back on that. `cost` and `steps` join when given.
 */
function raisedTotals(current, shape, cost = null, steps = null) {
  return {
    input: Math.max(current.input, shape.input),
    output: Math.max(current.output, shape.output),
    reasoning: Math.max(current.reasoning, shape.reasoning),
    cacheRead: Math.max(current.cacheRead, shape.cacheRead),
    cacheWrite: Math.max(current.cacheWrite, shape.cacheWrite),
    cost: Math.max(current.cost, typeof cost === 'number' ? cost : current.cost),
    steps: typeof steps === 'number' ? Math.max(current.steps, steps) : current.steps,
  };
}

/**
 * Seed a session from OpenCode's own record (the shape `/api/session` and
 * `/api/session/{id}` answer): its `tokens` and `cost` are cumulative and hold
 * that session's own work only. A child's record therefore carries everything
 * a subagent did before the meter was pointed at its parent, and summing the
 * records of a tree does not count a step twice.
 */
export function applyRecord(collector, record) {
  if (!record) return;
  // OpenCode's own "last touched" for this session. The scanner's own timestamp
  // says when it last looked, which never ages, so it cannot decide this.
  const updated = record.time?.updated ?? record.time?.created;
  if (typeof updated === 'number' && updated > (collector.recordUpdatedAt ?? 0)) {
    collector.recordUpdatedAt = updated;
  }
  if (typeof record.title === 'string' && record.title) collector.title = record.title;
  if (typeof record.model?.id === 'string') collector.model = record.model.id;
  if (typeof record.model?.providerID === 'string') collector.provider = record.model.providerID;
  const busy = record.time?.busy;
  const idle = record.time?.idle;
  const working = Boolean(busy && (!idle || busy > idle));
  if (working) {
    // A session is working when it went busy after it last went idle. It may be
    // streaming or running a tool; the next event says which, and until then a
    // live rate of zero with a breathing dot is the honest reading.
    if (collector.status === 'idle') collector.status = 'streaming';
    collector.turnActive = true;
  } else if (collector.status !== 'failed') {
    // The record says the session is not running. A missed event (a reconnect
    // or the 55 s stream cut) must not leave the dot breathing or a tool glow
    // forever. An in-flight step is left alone unless the record went idle
    // after that step started, which makes the step stale too.
    const staleStream = Boolean(collector.stream && idle && collector.stream.startedAt && idle > collector.stream.startedAt);
    if (!collector.stream || staleStream) {
      collector.status = 'idle';
      collector.turnActive = false;
      collector.stream = null;
      collector.pendingTools = 0;
    }
  }
  const tokens = record.tokens;
  if (!tokens) return;
  collector.totals = raisedTotals(collector.totals, sameShape(tokens), record.cost);
  collector.totalsFrom = 'usage';
}

function pushStep(collector, step) {
  // A step that generated nothing (input only) still carries cost and tokens;
  // history keeps it, so the live path must too. Only a truly empty step skips.
  if (!(step.total > 0)) return;
  collector.stepsSeq += 1;
  collector.steps.push(step);
  if (collector.steps.length > MAX_STEPS) collector.steps.splice(0, collector.steps.length - MAX_STEPS);
}

/**
 * The span a step actually generated in: its text and reasoning parts, from the
 * first one's start to the last one's end.
 *
 * `time.streamed - time.created` looks like the same thing and is not: created
 * is when the request went out, so the difference swallows the wait for the
 * first token (17 s in one measured step here) and, on a tool call, the tool's
 * own run. Using it reported 25 tok/s for a turn the app measured at 155.
 */
function partSpan(message) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  let start = 0;
  let end = 0;
  let tool = false;
  for (const part of parts) {
    const time = part?.time ?? {};
    if (part?.type === 'text' || part?.type === 'reasoning') {
      if (typeof time.created === 'number' && (!start || time.created < start)) start = time.created;
      if (typeof time.completed === 'number' && time.completed > end) end = time.completed;
    } else if (part?.type === 'tool') {
      // A tool call is generated before it runs. Its input stream is the step's
      // output, but `ran` and `completed` are the tool's own run; using them
      // counted the run against the model. Measure to the end of the model's
      // stream instead, as the live path does.
      tool = true;
      if (typeof time.created === 'number' && (!start || time.created < start)) start = time.created;
    }
  }
  if (tool && !end && typeof message?.time?.streamed === 'number') end = message.time.streamed;
  return start && end && end > start ? { start, end } : null;
}

function stepFromMessage(message) {
  const tokens = message?.tokens;
  const created = message?.time?.created;
  const streamed = message?.time?.streamed;
  if (!tokens || typeof created !== 'number') return null;
  const output = (tokens.output ?? 0) + (tokens.reasoning ?? 0);
  const span = partSpan(message);
  const ms = span ? span.end - span.start : typeof streamed === 'number' ? Math.max(0, streamed - created) : 0;
  return {
    id: message.id,
    at: typeof streamed === 'number' ? streamed : created,
    model: typeof message.model?.id === 'string' ? message.model.id : null,
    provider: typeof message.model?.providerID === 'string' ? message.model.providerID : null,
    tokens: output,
    // The split behind `tokens`: the per-model rows show output and thinking
    // apart, as the overview cells do.
    output: tokens.output ?? 0,
    reasoning: tokens.reasoning ?? 0,
    total: (tokens.input ?? 0) + output,
    cost: typeof message.cost === 'number' ? message.cost : 0,
    cacheRead: tokens.cache?.read ?? 0,
    cacheWrite: tokens.cache?.write ?? 0,
    ms,
    tps: ms > 150 ? Math.round((output / ms) * 1000 * 10) / 10 : null,
    ttftMs: span ? Math.max(0, span.start - created) : null,
    // A step the user stopped keeps its tokens in the totals, but its span
    // includes the time after the stop, so it cannot say anything about speed.
    aborted: Boolean(message.error),
    measured: true,
  };
}

/**
 * Rebuild a collector from its history.
 *
 * `stepsOnly` is for a subagent collector: its totals come from OpenCode's
 * cumulative usage record, which is exact, while its history is read for the
 * per-step chart. The pages carry at most `HISTORY_PAGES × HISTORY_PAGE_SIZE`
 * steps, so a very long subagent's history must not replace the exact record
 * with a partial sum.
 */
export async function loadHistory(collector, apiGet, deadline = 0, { stepsOnly = false } = {}) {
  if (collector.loading) return collector.loading;
  collector.historyTriedAt = Date.now();
  const run = (async () => {
    const messages = [];
    let cursor = null;
    let complete = true;
    // The deadline is the only cut the service retries on its own.
    let cutByDeadline = false;
    for (let page = 0; page < HISTORY_PAGES; page += 1) {
      // The first request must answer before the host's 20 s timeout, so a long
      // session loads what fits and reconciles the rest on a later poll.
      if (deadline && Date.now() > deadline) {
        complete = false;
        cutByDeadline = true;
        break;
      }
      // A cursor already carries the order: OpenCode answers 400 when both are sent.
      const query = new URLSearchParams({ type: 'assistant', limit: String(HISTORY_PAGE_SIZE) });
      if (cursor) query.set('cursor', cursor);
      else query.set('order', 'desc');
      const answer = await apiGet(`/api/session/${encodeURIComponent(collector.id)}/message?${query.toString()}`);
      const data = Array.isArray(answer?.data) ? answer.data : [];
      messages.push(...data);
      cursor = answer?.cursor?.next ?? null;
      if (!cursor || data.length === 0) break;
    }
    // The page cap or the first-load deadline leaves a cursor behind: the
    // totals and step count are a lower bound until the next reconcile.
    if (cursor) complete = false;
    messages.sort((a, b) => (a?.time?.created ?? 0) - (b?.time?.created ?? 0));

    const totals = emptyTotals();
    const steps = [];
    let chars = 0;
    let tokens = 0;
    for (const message of messages) {
      if (message?.type !== 'assistant' || !message.tokens) continue;
      const shape = sameShape(message.tokens);
      totals.input += shape.input;
      totals.output += shape.output;
      totals.reasoning += shape.reasoning;
      totals.cacheRead += shape.cacheRead;
      totals.cacheWrite += shape.cacheWrite;
      totals.cost += typeof message.cost === 'number' ? message.cost : 0;
      totals.steps += 1;
      const step = stepFromMessage(message);
      if (step) steps.push(step);
      chars += textChars(message);
      tokens += shape.output + shape.reasoning;
    }
    collector.knownSteps = Math.max(collector.knownSteps, totals.steps);
    if (!stepsOnly) {
      // History fills what the live events missed. It covers at most
      // HISTORY_PAGES × HISTORY_PAGE_SIZE steps, so it must not pull a counter
      // back from a record or an event.
      const cumulative = collector.totalsFrom === 'usage';
      collector.totals = raisedTotals(collector.totals, totals, totals.cost, totals.steps);
      // A cumulative reading stays cumulative: the next step may not be added on
      // top of it, or it would be counted twice.
      if (!cumulative) collector.totalsFrom = 'history';
    }
    // A step that ended a moment ago may not be in the history yet. Keep the
    // live steps the collector already has, matched by message id, for a
    // satellite and for the watched session alike: a first read during a turn
    // must not erase the bar it just drew.
    const seen = new Set(steps.map((step) => step.id));
    for (const step of collector.steps) {
      if (step.id && !seen.has(step.id)) steps.push(step);
    }
    steps.sort((a, b) => a.at - b.at);
    collector.steps = steps.slice(-MAX_STEPS);
    collector.model = steps.at(-1)?.model ?? collector.model;
    collector.provider = steps.at(-1)?.provider ?? collector.provider;
    collector.stepsSeq += 1;
    collector.lastStep = [...collector.steps].reverse().find((step) => step.tps) ?? null;
    collector.lastTtftMs = [...collector.steps].reverse().find((step) => step.ttftMs > 0)?.ttftMs ?? null;
    if (tokens > 0 && chars > 0) calibrate(collector, chars, tokens);
    collector.historyPartial = !complete;
    collector.historyCut = cutByDeadline;
    collector.historyAt = Date.now();
    collector.error = null;
    return complete;
  })()
    .catch((error) => {
      collector.error = error?.message ?? String(error);
      collector.historyPartial = true;
      collector.historyCut = false;
      return false;
    })
    .finally(() => {
      collector.loading = null;
    });
  collector.loading = run;
  return run;
}

function textChars(message) {
  if (!Array.isArray(message.content)) return 0;
  let sum = 0;
  for (const part of message.content) {
    if (typeof part?.text === 'string') sum += part.text.length;
    else if (typeof part?.content === 'string') sum += part.content.length;
    else if (part?.state?.input !== undefined) sum += JSON.stringify(part.state.input).length;
  }
  return sum;
}

export function applyEvent(collector, event) {
  const type = event?.type;
  if (!wantsEvent(type)) return;
  const data = event.data ?? {};
  if (data.sessionID && data.sessionID !== collector.id) return;
  if (!data.sessionID && type === 'form.created' && data.form?.sessionID !== collector.id) return;
  const at = typeof event.created === 'number' ? event.created : Date.now();

  switch (type) {
    case 'session.execution.started':
      collector.turnActive = true;
      collector.status = 'streaming';
      collector.error = null;
      // The last-turn cost starts here. `started` is the request's own time;
      // the event's created time is the fallback.
      collector.turnStartedAt = typeof data.started === 'number' ? data.started : at;
      return;
    case 'session.tool.called':
      collector.pendingTools += 1;
      collector.status = 'tool';
      return;
    case 'session.tool.success':
    case 'session.tool.failed':
      collector.pendingTools = Math.max(0, collector.pendingTools - 1);
      // The turn goes on after a tool: a second tool may still run, and even the
      // last one hands back to the step that kept streaming behind it.
      if (collector.pendingTools === 0 && collector.status === 'tool') {
        collector.status = collector.stream || collector.turnActive ? 'streaming' : 'idle';
      }
      return;
    case 'session.execution.succeeded':
    case 'session.execution.interrupted':
      collector.turnActive = false;
      collector.status = 'idle';
      collector.stream = null;
      collector.pendingTools = 0;
      return;
    case 'session.execution.failed':
      collector.turnActive = false;
      collector.status = 'failed';
      collector.stream = null;
      collector.pendingTools = 0;
      return;
    case 'permission.asked':
      collector.status = 'waiting-permission';
      return;
    case 'permission.replied':
      if (collector.status === 'waiting-permission') collector.status = collector.turnActive ? 'streaming' : 'idle';
      return;
    case 'form.created':
      collector.status = 'waiting-question';
      return;
    case 'form.replied':
    case 'form.cancelled':
      // Answering a form does not end the turn: it streams on as a permission
      // reply does.
      if (collector.status === 'waiting-question') collector.status = collector.turnActive ? 'streaming' : 'idle';
      return;
    case 'session.step.started':
      collector.pendingTools = 0;
      if (typeof data.model?.id === 'string') collector.model = data.model.id;
      if (typeof data.model?.providerID === 'string') collector.provider = data.model.providerID;
      collector.stream = {
        started: typeof data.started === 'number' ? data.started : at,
        startedAt: at,
        streamedAt: null,
        model: collector.model,
        provider: collector.provider,
        messageID: data.assistantMessageID ?? null,
        chars: 0,
        firstOutputAt: null,
        toolChars: new Map(),
      };
      collector.ttftMs = null;
      collector.status = 'streaming';
      return;
    case 'session.step.streamed':
      if (collector.stream && (!data.assistantMessageID || collector.stream.messageID === data.assistantMessageID)) {
        collector.stream.streamedAt = at;
      }
      return;
    case 'session.step.ended':
    case 'session.step.failed': {
      const tokens = data.tokens ? sameShape(data.tokens) : null;
      const stream = collector.stream;
      if (tokens) {
        const output = tokens.output + tokens.reasoning;
        // From the first streamed token to the end of the stream: the wait for
        // the first token and any tool run stay out of the rate.
        const startedAt = stream?.firstOutputAt ?? stream?.started ?? at;
        const endAt = stream?.streamedAt ?? at;
        const ms = Math.max(0, endAt - startedAt);
        const step = {
          id: data.assistantMessageID ?? null,
          at: endAt,
          model: stream?.model ?? collector.model,
          provider: stream?.provider ?? collector.provider,
          tokens: output,
          output: tokens.output,
          reasoning: tokens.reasoning,
          total: tokens.input + output,
          cost: typeof data.cost === 'number' ? data.cost : 0,
          cacheRead: tokens.cacheRead,
          cacheWrite: tokens.cacheWrite,
          ms,
          tps: ms > 150 ? Math.round((output / ms) * 1000 * 10) / 10 : null,
          ttftMs: stream?.firstOutputAt && stream?.started ? Math.max(0, stream.firstOutputAt - stream.started) : null,
          aborted: data.error?.type === 'aborted',
          measured: true,
        };
        const known = step.id && collector.steps.some((item) => item.id === step.id);
        if (!known) {
          pushStep(collector, step);
          // A cumulative source (a usage event or a session record) already
          // counts every finished step. Adding this one would count it twice;
          // its own usage event lands right behind it and keeps the total moving.
          if (collector.totalsFrom !== 'usage') {
            collector.totals = {
              input: collector.totals.input + tokens.input,
              output: collector.totals.output + tokens.output,
              reasoning: collector.totals.reasoning + tokens.reasoning,
              cacheRead: collector.totals.cacheRead + tokens.cacheRead,
              cacheWrite: collector.totals.cacheWrite + tokens.cacheWrite,
              cost: collector.totals.cost + (typeof data.cost === 'number' ? data.cost : 0),
              steps: collector.totals.steps + 1,
            };
            collector.totalsFrom = 'events';
          } else {
            collector.totals = { ...collector.totals, steps: collector.totals.steps + 1 };
          }
        }
        if (stream?.chars) calibrate(collector, stream.chars, output);
        collector.lastStep = step;
        if (step.ttftMs > 0) collector.lastTtftMs = step.ttftMs;
      }
      collector.stream = null;
      collector.status = collector.pendingTools > 0 ? 'tool' : 'idle';
      return;
    }
    case 'session.usage.updated':
    case 'session.usage.recorded': {
      if (!data.tokens) return;
      // OpenCode's per-session usage and the sum of its own per-message tokens
      // differ by a rounding step (measured: 0.02% of input, 0.5% of cost). A
      // running meter may not fall back on a rounding difference, so each
      // counter keeps the larger of the two readings.
      collector.totals = raisedTotals(collector.totals, sameShape(data.tokens), data.cost, collector.steps.length);
      collector.totalsFrom = 'usage';
      return;
    }
    default:
      noteFirstOutput(collector, type, at);
      addChars(collector, type, data, at);
  }
}

/**
 * One session's share of the live rate: the characters it streamed in the last
 * three seconds, times its own learned ratio. Each collector keeps its own
 * line, because a subagent may run a different model from its parent.
 */
function memberRate(collector, now) {
  if (collector.status !== 'streaming') return 0;
  return (charsInWindow(collector, now) / (LIVE_WINDOW_MS / 1000)) * collector.charsPerToken;
}

/**
 * Add one live sample to the coarse ring. The bucket is the second the sample
 * fell in, and its value is the average of the samples that landed there: a
 * faster or slower tick cadence changes how many samples a bucket holds, never
 * how long the ring covers.
 */
function addWideBucket(collector, now, value) {
  const t = now - (now % WIDE_BUCKET_MS);
  const last = collector.seriesWide[collector.seriesWide.length - 1];
  if (last && last.t > t) return;
  if (last && last.t === t) {
    last.sum += value;
    last.n += 1;
    return;
  }
  collector.seriesWide.push({ t, sum: value, n: 1 });
  if (collector.seriesWide.length > WIDE_POINTS) {
    collector.seriesWide.splice(0, collector.seriesWide.length - WIDE_POINTS);
  }
}

function addLongBucket(collector, now, value) {
  const t = now - (now % LONG_BUCKET_MS);
  const last = collector.seriesLong[collector.seriesLong.length - 1];
  // A backwards clock step must not append a second bucket with the same t: the
  // curve's tangents divide by dx, so one duplicate erases the whole path.
  if (last && last.t > t) return;
  if (last && last.t === t) {
    last.sum += value;
    last.n += 1;
    return;
  }
  collector.seriesLong.push({ t, sum: value, n: 1 });
  if (collector.seriesLong.length > LONG_POINTS) {
    collector.seriesLong.splice(0, collector.seriesLong.length - LONG_POINTS);
  }
}

/**
 * `tree` is the session itself followed by every known descendant. A parent's
 * headline follows what its subagents stream, so a turn spent delegating does
 * not read as zero; hold it to one session by passing nothing.
 */
function sample(collector, now, tree, force) {
  const streaming = tree.some((member) => member.status === 'streaming');
  const rate = streaming ? tree.reduce((sum, member) => sum + memberRate(member, now), 0) : 0;
  const last = collector.series[collector.series.length - 1];
  // A forced sample is the settling point of a finished turn: it must land even
  // when the last tick is younger than the cadence, or the saved curve freezes
  // at whatever rate the turn happened to end on.
  if (!last || now - last.t >= SERIES_INTERVAL_MS || (force && now > last.t)) {
    const value = Math.round(rate * 10) / 10;
    collector.series.push({ t: now, v: value });
    if (collector.series.length > SERIES_POINTS) collector.series.splice(0, collector.series.length - SERIES_POINTS);
    addLongBucket(collector, now, value);
    addWideBucket(collector, now, value);
  }
  return rate;
}

export function tick(collector, now = Date.now(), tree = [collector]) {
  return sample(collector, now, tree, false);
}

/** One sample regardless of the cadence gate, used to settle a finished turn. */
export function tickFinal(collector, now = Date.now(), tree = [collector]) {
  return sample(collector, now, tree, true);
}

/**
 * What the whole tree did, and where the headline came from. A parent whose
 * subagent is generating is generating: the dot breathes, and the panel says
 * so instead of claiming the turn is idle.
 */
function treeStatus(collector, tree) {
  const streaming = tree.some((member) => member.status === 'streaming');
  if (streaming && collector.status !== 'streaming') return { status: 'streaming', subagent: true };
  if (collector.status !== 'idle') return { status: collector.status, subagent: false };
  // A subagent must not leave its parent reading "idle" while it waits on the
  // user: the section can say that the turn is paused on a permission or a
  // question, wherever in the tree it waits.
  const waiting = tree.find((member) => member.status === 'waiting-permission' || member.status === 'waiting-question');
  if (waiting) return { status: waiting.status, subagent: true };
  if (tree.some((member) => member.status === 'tool')) return { status: 'tool', subagent: true };
  return { status: collector.status, subagent: false };
}

/**
 * What a model charges per million tokens, recovered from OpenCode's own step
 * costs. Every finished step gives one equation:
 *
 *   cost × 1e6 = input·a + (output + thinking)·b + cacheRead·c
 *
 * Three unknowns, many steps, so a least-squares solve recovers a, b and c.
 * It is the provider's real linear price, not a table we carry; a provider with
 * tiers or a cache-write charge leaves a residual, and the rates are withheld
 * instead of guessed. Costs are exact in OpenCode's records (measured: the
 * recovered rates matched the model card to the cent).
 */
function modelRates(steps, model, provider = null) {
  if (!model) return null;
  const rows = [];
  for (const step of steps) {
    if (step.model !== model || !(step.cost > 0)) continue;
    // Two providers can run the same model id at different prices, so the fit
    // belongs to one provider. A step that recorded no provider came from the
    // collector it is read under, so it counts.
    if (provider && step.provider && step.provider !== provider) continue;
    const input = step.total - step.tokens;
    if (!(input >= 0) || !(step.cacheRead >= 0)) continue;
    rows.push([input, step.tokens, step.cacheRead, step.cost * 1e6]);
  }
  if (rows.length < 8 || !rows.some((row) => row[2] > 0)) return null;
  const n = 3;
  // Scale each token column to unit RMS so a small output column is not lost
  // in the conditioning of a large cache column.
  const scale = Array.from({ length: n }, (_, column) =>
    Math.sqrt(rows.reduce((sum, row) => sum + row[column] * row[column], 0) / rows.length),
  );
  if (scale.some((value) => !(value > 0))) return null;
  const a = Array.from({ length: n }, () => Array(n).fill(0));
  const b = Array(n).fill(0);
  for (const row of rows) {
    for (let i = 0; i < n; i += 1) {
      const left = row[i] / scale[i];
      b[i] += left * row[3];
      for (let j = 0; j < n; j += 1) a[i][j] += left * (row[j] / scale[j]);
    }
  }
  const maxPivot = Math.max(...a.map((row, i) => Math.abs(row[i])));
  for (let column = 0; column < n; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < n; row += 1) {
      if (Math.abs(a[row][column]) > Math.abs(a[pivot][column])) pivot = row;
    }
    if (Math.abs(a[pivot][column]) < maxPivot * 1e-10) return null;
    [a[column], a[pivot]] = [a[pivot], a[column]];
    [b[column], b[pivot]] = [b[pivot], b[column]];
    for (let row = 0; row < n; row += 1) {
      if (row === column) continue;
      const factor = a[row][column] / a[column][column];
      for (let k = column; k < n; k += 1) a[row][k] -= factor * a[column][k];
      b[row] -= factor * b[column];
    }
  }
  const x = b.map((value, i) => value / a[i][i] / scale[i]);
  if (x.some((value) => !Number.isFinite(value) || value < -1e-6)) return null;
  let error = 0;
  let scaleY = 0;
  for (const row of rows) {
    const predicted = row[0] * x[0] + row[1] * x[1] + row[2] * x[2];
    error += (row[3] - predicted) ** 2;
    scaleY += row[3] ** 2;
  }
  if (scaleY <= 0) return null;
  const relative = Math.sqrt(error / rows.length) / Math.sqrt(scaleY / rows.length);
  if (relative > 1e-4) return null;
  const round = (value) => Math.round(value * 1e6) / 1e6;
  return { model, input: round(x[0]), output: round(x[1]), cacheRead: round(x[2]) };
}

export function snapshot(collector, now = Date.now(), tree = [collector], priceBook = null, overrides = null) {
  const members = tree.length ? tree : [collector];
  const totals = emptyTotals();
  for (const member of members) {
    totals.input += member.totals.input;
    totals.output += member.totals.output;
    totals.reasoning += member.totals.reasoning;
    totals.cacheRead += member.totals.cacheRead;
    totals.cacheWrite += member.totals.cacheWrite;
    totals.cost += member.totals.cost;
    totals.steps += member.totals.steps;
  }
  // The merged list, the subagent set, the rates and the wire rows change only
  // when a member's step list does, and this runs up to six times a second:
  // build them once per key and keep them on the collector. The model can change
  // while the steps do not, so its recovered rates are cached per model.
  const stepsKey = members.map((member) => `${member.id}:${member.seqEpoch ?? 0}:${member.stepsSeq}:${member.steps.length}`).join('|');
  let derived = collector.derived;
  if (derived?.key !== stepsKey) {
    const steps = [];
    // Which member owns each child step, not just whether it is one: the panel
    // filters the chart by member, so the id has to travel.
    const subOwner = new Map();
    for (const member of members) {
      for (const step of member.steps) {
        steps.push(step);
        if (member !== collector) subOwner.set(step, member.id);
      }
    }
    steps.sort((a, b) => a.at - b.at);
    const shownSteps = steps.slice(-MAX_STEPS);
    // The main session's own steps, without any subagent's. A tree's average
    // and peak can be moved by a child, so the panel can draw the main pair
    // beside them; `main` travels only when the two actually differ.
    const mainSteps = steps.filter((step) => !subOwner.has(step));
    const rates = ratesOf(steps);
    const mainRates = mainSteps.length < steps.length ? ratesOf(mainSteps) : null;
    derived = {
      key: stepsKey,
      steps,
      subOwner,
      shownSteps,
      rates,
      mainRates,
      // The chart draws every step the meter keeps (1000 at most), and only when
      // its sequence is stale. It reads seven fields: tokens, in, ms, tps,
      // aborted, at and cost, plus `sub` on a subagent's step. Nothing else
      // travels: the wire carried eleven fields for four the frame reads, which
      // was two thirds of a 34 KB answer.
      //
      // `tokens` is what the step generated (output + reasoning), `total` its
      // whole bill; `in` is the fresh input it read, `total - tokens`.
      //
      // This array is shared between answers, so a caller may drop the property
      // from its own answer object but never sort or cut the array itself.
      wire: shownSteps.map((step) => ({
        tokens: step.tokens,
        in: Math.max(0, (step.total ?? step.tokens) - step.tokens),
        ms: step.ms,
        tps: step.tps,
        aborted: step.aborted,
        at: step.at,
        cost: Math.round((step.cost ?? 0) * 1e6) / 1e6,
        ...(subOwner.has(step) ? { sub: subOwner.get(step) } : {}),
      })),
      ratesByModel: new Map(),
    };
    collector.derived = derived;
  }
  const { steps, subOwner, shownSteps, rates, mainRates, wire } = derived;
  // The main pair travels one line at a time. A field is left out when the
  // panel's whole-t/s label would print the same number as the tree's: a
  // subagent that only moved the peak must not put a second `avg 148` line on
  // the chart. The comparison is at display precision, which is what a reader
  // sees; the wire keeps its tenths.
  let mainWire = null;
  if (mainRates && mainRates.peak > 0) {
    // Compare what the panel will print: the wire rounds to tenths and the
    // label rounds those to whole t/s, so compare the same two-step result.
    const round10 = (value) => Math.round(value * 10) / 10;
    const mainAvgWire = round10(mainRates.avg);
    const mainPeakWire = round10(mainRates.peak);
    const avgDiffers = Math.round(mainAvgWire) !== Math.round(round10(rates.avg));
    const peakDiffers = Math.round(mainPeakWire) !== Math.round(round10(rates.peak));
    if (avgDiffers || peakDiffers) {
      mainWire = {
        ...(avgDiffers ? { avg: mainAvgWire } : {}),
        ...(peakDiffers ? { peak: mainPeakWire } : {}),
        ...(peakDiffers && mainRates.peakAt ? { peakAt: mainRates.peakAt } : {}),
      };
    }
  }
  const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
  const generated = totals.output + totals.reasoning;
  const consumed = prompt + generated;
  const totalCost = Math.round(totals.cost * 1e6) / 1e6;
  // The session's own count, tree-wide: the history count, the kept list, or
  // the full history a subagent read before its list was capped, whichever is
  // largest.
  const stepsKnown = members.reduce(
    (sum, member) => sum + Math.max(member.totals.steps, member.steps.length, member.knownSteps),
    0,
  );
  // The turn that is running, or the last one that ran. A step ended before the
  // turn began belongs to an earlier turn; the root's start bounds the tree.
  let lastTurnCost = 0;
  let turnTokens = 0;
  let turnSteps = 0;
  let turnPeak = null;
  // The turn's whole bill, the way `totals.consumed` reads the session's:
  // prompt, generated, and both cache directions.
  let turnConsumed = 0;
  if (collector.turnStartedAt) {
    for (const step of steps) {
      if (step.at >= collector.turnStartedAt) {
        lastTurnCost += step.cost ?? 0;
        turnTokens += step.tokens ?? 0;
        turnConsumed += (step.total ?? 0) + (step.cacheRead ?? 0) + (step.cacheWrite ?? 0);
        turnSteps += 1;
        if (!step.aborted && step.tps > (turnPeak?.tps ?? 0)) turnPeak = step;
      }
    }
  }
  lastTurnCost = Math.round(lastTurnCost * 1e6) / 1e6;
  const live = collector.series[collector.series.length - 1]?.v ?? 0;
  const streamer = members.find((member) => member.status === 'streaming' && member.ttftMs != null);
  // The owner travels with the step. Looking it up in the step list missed a
  // subagent's step the list never held: one with no output (not charted) or a
  // re-delivered end event, whose object is a copy. Both read as the main
  // session's.
  let lastStepRaw = null;
  let lastStepOwner = null;
  for (const member of members) {
    if (member.lastStep && (!lastStepRaw || member.lastStep.at > lastStepRaw.at)) {
      lastStepRaw = member.lastStep;
      lastStepOwner = member;
    }
  }
  const model = collector.model ?? lastStepRaw?.model ?? null;
  // A least-squares solve over every step is the most expensive thing here, and
  // its inputs are the steps plus the model name, both already keyed above.
  // The key carries the provider too: the same model id can be priced by two
  // providers, and one provider's steps must not price the other's.
  const modelKey = `${collector.provider ?? ''}|${model ?? ''}`;
  let modelCostRates;
  if (derived.ratesByModel.has(modelKey)) {
    modelCostRates = derived.ratesByModel.get(modelKey);
  } else {
    modelCostRates = modelRates(steps, model, collector.provider ?? null);
    derived.ratesByModel.set(modelKey, modelCostRates);
  }
  // A model with a published time-of-day tariff gets both sides drawn, with
  // the side that is active at `now` marked. A flat model has no tariff and
  // keeps the one recovered rate line. When the fit fails on a provider with
  // no schedule, say whether it ran out of steps or saw more than one price.
  const tariff = timeTariff(collector.provider, model);
  const tiers = tariff ? tariffTiers(tariff, modelCostRates) : null;
  const pricedSteps = steps.filter((step) => step.model === model && step.cost > 0);
  const ratesNote = modelCostRates
    ? null
    : pricedSteps.length < 8
      ? 'fewSteps'
      : pricedSteps.some((step) => step.cacheRead > 0)
        ? 'nonLinear'
        : 'noCache';
  // API value: what these tokens would cost at list rates. Cached with the step
  // list, because it depends on the steps, the book and the recovered fit, and
  // never on the clock: the six-per-second snapshot only filters the turn.
  let api = null;
  let ratesCard = null;
  if (priceBook) {
    const apiKey = `${collector.provider ?? ''}|${model ?? ''}|${overrides ? 'override' : ''}`;
    // The book itself is part of the key: a different snapshot must re-price,
    // even when the steps, the model and the overrides are unchanged. So must a
    // different override map, for the same reason.
    if (
      !derived.api ||
      derived.apiKey !== apiKey ||
      derived.apiBook !== priceBook ||
      derived.apiOverrides !== overrides
    ) {
      const recovered = modelCostRates
        ? { model, provider: collector.provider ?? null, rates: modelCostRates }
        : null;
      derived.api = computeApiValue(priceBook, steps, {
        model,
        overrides,
        provider: collector.provider ?? null,
        recovered,
      });
      derived.apiBook = priceBook;
      derived.apiKey = apiKey;
      derived.apiOverrides = overrides;
    }
    api = derived.api;
    // The rates line is the current model's card, resolved at the prompt the
    // last step carried so an active context tier shows what it really is.
    const lastOfModel = [...steps].reverse().find((item) => item.model === model) ?? null;
    const promptTokens = lastOfModel
      ? Math.max(0, (lastOfModel.total ?? 0) - (lastOfModel.tokens ?? 0)) +
        (lastOfModel.cacheRead ?? 0) +
        (lastOfModel.cacheWrite ?? 0)
      : 0;
    ratesCard = resolvePrice(priceBook, {
      at: now,
      model,
      overrides,
      promptTokens,
      provider: lastOfModel?.provider ?? collector.provider ?? null,
    });
    // No published card: the rates recovered from this provider's own recorded
    // costs are the honest answer, and they say so.
    if (!ratesCard && modelCostRates) {
      ratesCard = {
        checkedAt: null,
        match: 'recovered',
        model,
        name: null,
        provider: collector.provider ?? null,
        rates: {
          cacheRead: modelCostRates.cacheRead ?? 0,
          cacheWrite: modelCostRates.cacheWrite ?? 0,
          input: modelCostRates.input,
          output: modelCostRates.output,
        },
        source: 'billed rates',
        tier: null,
        timeTier: null,
      };
    }
  }
  // The turn is a filter over the cached timeline, never a second pass.
  let apiTurn = 0;
  let billedTurn = 0;
  if (api && collector.turnStartedAt) {
    const turn = api.turnTotals(collector.turnStartedAt);
    apiTurn = turn.api;
    billedTurn = turn.billed;
  }
  const round6 = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : null);
  const tariffWire = tariff
    ? {
        provider: collector.provider,
        model,
        peak: isPeakAt(now, tariff.schedule),
        multiplier: tariff.peakMultiplier,
        window: tariff.schedule.label,
        holidayYear: tariff.schedule.holidayYear ?? null,
        holidayStale: tariff.schedule.holidayYear
          ? new Date(now).getUTCFullYear() > tariff.schedule.holidayYear
          : false,
        source: tiers.source,
        tiers: { offPeak: tiers.offPeak, peak: tiers.peak },
      }
    : null;
  const status = treeStatus(collector, members);
  // Every subagent still working, with its own rate: the headline adds them up,
  // the list says what makes it. Eight is enough to draw; `running` keeps the
  // true count for the "+N more" row.
  const active = [];
  for (const member of members) {
    if (member === collector) continue;
    const rank = SUBAGENT_RANK[member.status];
    if (rank === undefined) continue;
    active.push({
      rank,
      item: {
        id: member.id,
        title: member.title ?? null,
        status: member.status,
        tps: Math.round(memberRate(member, now) * 10) / 10,
      },
    });
  }
  active.sort((a, b) => a.rank - b.rank || b.item.tps - a.item.tps);
  // The roster: every member of the tree, not only the ones still working, so
  // the panel can list a child that has finished. Newest activity first; a
  // member with no step at all goes last, and the id breaks a tie so the list
  // never reshuffles between two snapshots of the same tree.
  const roster = [];
  for (const member of members) {
    if (member === collector) continue;
    let lastAt = null;
    for (const step of member.steps) {
      if (typeof step.at === 'number' && (lastAt === null || step.at > lastAt)) lastAt = step.at;
    }
    // Nothing that has been quiet for an hour: a finished child keeps its place
    // while it is recent, then leaves the tree alone. A member with no known
    // time is kept — an unknown age is not evidence of an old one.
    const touched = Math.max(lastAt ?? 0, member.recordUpdatedAt ?? 0);
    if (touched > 0 && now - touched > ROSTER_TTL_MS) continue;
    const memberRates = ratesOf(member.steps);
    roster.push({
      id: member.id,
      title: member.title ?? null,
      status: member.status,
      tps: Math.round(memberRate(member, now) * 10) / 10,
      cost: round6(member.totals.cost),
      consumed:
        member.totals.input +
        member.totals.output +
        member.totals.reasoning +
        member.totals.cacheRead +
        member.totals.cacheWrite,
      avgTps: Math.round(memberRates.avg * 10) / 10,
      peakTps: Math.round(memberRates.peak * 10) / 10,
      lastAt,
      steps: Math.max(member.totals.steps, member.steps.length, member.knownSteps ?? 0),
    });
  }
  roster.sort((a, b) => {
    if (a.lastAt !== b.lastAt) {
      if (a.lastAt === null) return 1;
      if (b.lastAt === null) return -1;
      return b.lastAt - a.lastAt;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const subagents = {
    count: members.length - 1,
    running: active.length,
    // A child seeded from a record has totals but not its step history yet;
    // the count, last turn and chart are still partial until it loads.
    loading: members.filter((member) => member !== collector && member.historyAt === 0).length,
    partial: members.filter((member) => member !== collector && member.historyPartial).length,
    streaming: members.filter((member) => member !== collector && member.status === 'streaming').length,
    tool: members.filter((member) => member !== collector && member.status === 'tool').length,
    active: active.slice(0, 8).map((entry) => entry.item),
    members: roster.slice(0, ROSTER_CAP),
  };
  // The series travels as values plus each sample's own offset from t0. The
  // service's ticker and the frame's poll both sample, and a poll resets the
  // ticker's 250 ms clock, so the spacing is never the nominal cadence for
  // long. Values on a nominal grid end the curve before "now" by the whole
  // drift, and squeeze that much extra history into the window.
  const series = collector.series.slice(-SERIES_POINTS);
  const seriesT0 = series.length ? series[0].t : now;
  // The coarse series travels as values plus its own offsets: the ticker stops
  // for a quiet collector, so the buckets are not a contiguous grid. Under a
  // minute it would only repeat the live series, so it is left out.
  const longSeries = collector.seriesLong.length >= LONG_MIN_POINTS ? collector.seriesLong : null;
  const wideSeries = collector.seriesWide.length >= LONG_MIN_POINTS ? collector.seriesWide : null;
  return {
    ok: true,
    session: collector.id,
    status: status.status,
    error: collector.error,
    historyPartial: Boolean(collector.historyPartial),
    totals: {
      input: totals.input,
      output: totals.output,
      reasoning: totals.reasoning,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      cost: totalCost,
      steps: totals.steps,
      prompt,
      generated,
      consumed,
      cacheHitRate: prompt > 0 ? totals.cacheRead / prompt : 0,
      source: collector.totalsFrom,
    },
    cost: priceBook
      ? {
          // Which number the headline is. The panel must not paint a billed
          // total as API value, and only the service knows which it sent.
          mode: 'api',
          // Headline: the API value. What these tokens would cost at the
          // model's own published list rates, never what was billed.
          total: round6(api.total),
          // No known turn boundary is "unknown", not a real zero bill.
          lastTurn: api.total === null || !collector.turnStartedAt ? null : round6(apiTurn),
          perMillion: round6(api.perMillion),
          // Secondary: what OpenCode recorded as charged. Zero on a plan.
          billed: {
            lastTurn: round6(collector.turnStartedAt ? billedTurn : 0),
            perMillion: round6(api.billed.perMillion),
            total: round6(api.billed.total),
          },
          // The current model's card, for the rates line.
          rates: ratesCard
            ? {
                provider: ratesCard.provider,
                model: ratesCard.model,
                name: ratesCard.name,
                input: ratesCard.rates.input,
                output: ratesCard.rates.output,
                cacheRead: ratesCard.rates.cacheRead,
                cacheWrite: ratesCard.rates.cacheWrite,
                source: ratesCard.source,
                match: ratesCard.match,
                checkedAt: ratesCard.checkedAt,
                tier: ratesCard.tier,
                timeTier: ratesCard.timeTier,
              }
            : null,
          ratesNote,
          priceNote: api.priceNote,
          drift: api.drift,
          coverage: Math.round(api.coverage * 1e6) / 1e6,
          lowerBound: api.lowerBound,
          // Which models dragged the total below complete: the panel names them
          // in the total's title, so `≥` is never unattributed.
          ...(api.unpriced.length
            ? {
                unpriced: api.unpriced.map((entry) => ({
                  consumed: entry.consumed,
                  model: entry.model ?? null,
                  provider: entry.provider ?? null,
                })),
              }
            : {}),
          // One model needs no list: `rates` above already is its card.
          ...(api.models.length > 1
            ? {
                models: api.models.map((entry) => ({
                  apiValue: round6(entry.apiValue),
                  billed: round6(entry.billed),
                  consumed: entry.consumed,
                  coverage: Math.round(entry.coverage * 1e6) / 1e6,
                  drift: entry.drift,
                  match: entry.match,
                  model: entry.model,
                  name: entry.name,
                  provider: entry.provider,
                  rates: entry.rates,
                  source: entry.source,
                  steps: entry.steps,
                  tier: entry.tier,
                  timeTier: entry.timeTier,
                  // The per-model split the detail rows draw: the token
                  // breakdown the overview cells use, the measured rate pair
                  // and the mean first-token wait. Additive; an older frame
                  // ignores them. `unpriced` marks a model with no card (a
                  // local endpoint): its tokens and steps still count, the
                  // Cost block keeps pricing only what it can price.
                  tokens: entry.tokens,
                  unpriced: entry.unpriced === true,
                  avgTps: Math.round((entry.avgTps ?? 0) * 10) / 10,
                  peakTps: Math.round((entry.peakTps ?? 0) * 10) / 10,
                  ttftMs: entry.ttftMs ?? null,
                })),
              }
            : {}),
          tariff: tariffWire,
        }
      : {
          // No book: the recorded cost is the total, exactly as before. The
          // shape stays for anything that still asks for it.
          mode: 'billed',
          total: totalCost,
          lastTurn: collector.turnStartedAt ? lastTurnCost : null,
          // Effective, not list price: every token and cache read in the cost.
          perMillion: consumed > 0 ? Math.round((totalCost / consumed) * 1e6 * 1e4) / 1e4 : null,
          billed: {
            lastTurn: collector.turnStartedAt ? lastTurnCost : null,
            perMillion: consumed > 0 ? Math.round((totalCost / consumed) * 1e6 * 1e4) / 1e4 : null,
            total: totalCost,
          },
          // The model's own rates, recovered from its step costs; null when the
          // steps cannot pin them down. `ratesNote` says why when they are null.
          rates: modelCostRates,
          ratesNote,
          priceNote: null,
          drift: null,
          coverage: 1,
          lowerBound: false,
          // Both sides of a published time-of-day tariff, and which one is active
          // now. Null for the flat-priced models, which keep `rates` alone.
          tariff: tariffWire,
        },
    // What the running turn has used so far, counted from the same list the
    // chart draws: the frames say "this turn" without a second read.
    turn: {
      active: Boolean(collector.turnActive),
      startedAt: collector.turnStartedAt || null,
      tokens: turnTokens,
      consumed: turnConsumed,
      steps: turnSteps,
      // Unlike chart rows, the turn peak uses every retained member step.
      peakStep: turnPeak ? {
        at: turnPeak.at,
        tps: turnPeak.tps,
        tokens: turnPeak.tokens,
        ms: turnPeak.ms,
        ...(subOwner.has(turnPeak) ? { sub: subOwner.get(turnPeak) } : {}),
      } : null,
    },
    live: {
      tps: live,
      // What each member that is still generating streamed in the last three
      // seconds: an idle parent's final burst must not colour its subagent's
      // rate.
      charsPerSecond: Math.round(
        members.reduce(
          (sum, member) => sum + (member.status === 'streaming' ? charsInWindow(member, now) : 0),
          0,
        ) / (LIVE_WINDOW_MS / 1000),
      ),
      charsPerToken: Math.round(collector.charsPerToken * 1000) / 1000,
      // A streaming member's own wait wins, wherever in the tree it streams;
      // between steps the cell holds the last measured first-token wait instead
      // of blinking to a dash.
      ttftMs: streamer?.ttftMs ?? collector.ttftMs ?? collector.lastTtftMs ?? lastStepRaw?.ttftMs ?? null,
      lastStep: lastStepRaw
        ? { ...lastStepRaw, sub: lastStepOwner && lastStepOwner !== collector ? lastStepOwner.id : undefined }
        : null,
      subagent: status.subagent,
      estimated: true,
    },
    subagents,
    series: {
      t0: seriesT0,
      step: SERIES_INTERVAL_MS,
      d: series.map((point) => point.t - seriesT0),
      v: series.map((point) => point.v),
    },
    // The same curve an octave down: one average per second, five minutes at
    // most, with the offsets its own gaps need. Present once there is more
    // history than the live series holds.
    ...(longSeries
      ? {
          seriesLong: {
            t0: longSeries[0].t,
            step: LONG_BUCKET_MS,
            // Offsets, not a nominal grid: the ticker stops for a quiet
            // collector, so two neighbouring buckets can be a minute apart and
            // a grid would draw them at the wrong time.
            d: longSeries.map((bucket) => bucket.t - longSeries[0].t),
            v: longSeries.map((bucket) => Math.round((bucket.sum / bucket.n) * 10) / 10),
          },
        }
      : {}),
    ...(wideSeries
      ? {
          seriesWide: {
            t0: wideSeries[0].t,
            step: WIDE_BUCKET_MS,
            d: wideSeries.map((bucket) => bucket.t - wideSeries[0].t),
            v: wideSeries.map((bucket) => Math.round((bucket.sum / bucket.n) * 10) / 10),
          },
        }
      : {}),
    // Every member's counter only grows, so their sum changes as soon as a
    // step arrives anywhere in the tree and the client knows to fetch the list.
    // The epoch keeps this token monotonic across a collector that is evicted
    // and recreated; a bare per-collector sum could repeat with new content and
    // the frame would keep its old list.
    stepsSeq: members.reduce((sum, member) => sum + (member.seqEpoch ?? 0) + member.stepsSeq, 0),
    // The cached wire rows; `steps=…` in the request drops this property from
    // its own answer, never from the cache.
    steps: wire,
    // The time of the leftmost bar, for the chart's own start label.
    stepsFrom: shownSteps[0]?.at ?? null,
    // Every step the session and its subagents ran, not only the 1000 drawn.
    stepsKnown,
    // Worked out over every step, so the drawn average stays the session's.
    rates: {
      avg: Math.round(rates.avg * 10) / 10,
      peak: Math.round(rates.peak * 10) / 10,
      // When the best step ran. The chart pins its scale to that number, so the
      // frame can say how old it is.
      ...(rates.peakAt ? { peakAt: rates.peakAt } : {}),
      // The main session alone, one line at a time: see `mainWire`. Absent when
      // no main number differs at the precision the panel prints.
      ...(mainWire ? { main: mainWire } : {}),
    },
    generatedAt: now,
  };
}
