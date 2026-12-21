// Provider adapters supply request/response events and metadata updates. No
// session identifiers or free-form descriptions belong in anomaly reports.
const WINDOW = 20;
// Version 2 replaces raw route credentials and per-record tool counts.
const CHECKPOINT_VERSION = 2;
function push(values, value, limit = WINDOW) {
  values.push(value);
  if (values.length > limit) values.shift();
}
function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}
function zeroRate(values) { return values.filter(value => value === 0).length / values.length; }

export function initialState() {
  return { version: CHECKPOINT_VERSION, offset: 0, reqs: 0, parallel: 0, samples: 0, zero: 0, streak: 0,
    api_ts: [], pending: [], tt_vals: [], tps_vals: [], warm_ttft: [], warmBase: [],
    opening: [], openingSpeed: [], warned: [] };
}

// The checkpoint is input too. A corrupt or edited list must never supply
// arbitrary text to the wrapper through a deferred notification.
export const warningKeys = Object.freeze(['cache_wipe', 'ttft_cliff', 'thinking_tps_shift', 'thinking_collapse',
  ...['arm', 'route', 'betas', 'model', 'requested', 'signature', 'epoch', 'speed', 'tier', 'geo', 'fallback']
    .map(field => 'metadata_drift.' + field)]);
const validWarnings = new Set(warningKeys);
export function validCheckpoint(state) {
  return state?.version === CHECKPOINT_VERSION && Number.isSafeInteger(state.offset) && state.offset >= 0 &&
    Number.isSafeInteger(state.reqs) && state.reqs >= 0 && state.reqs <= 10_000_000 &&
    Array.isArray(state.warned) && state.warned.length <= validWarnings.size &&
    state.warned.every(key => validWarnings.has(key)) &&
    (state.unsent === undefined || (Number.isInteger(state.unsent) && state.unsent >= 0 && state.unsent <= state.warned.length));
}

// Each warning key is a fixed enum, never a value supplied by a transcript.
function warn(state, key) {
  if (validWarnings.has(key) && !state.warned.includes(key)) state.warned.push(key);
}
function track(state, key, value) {
  if (value === undefined) return;
  if (state[key] !== undefined && state[key] !== value) warn(state, 'metadata_drift.' + key);
  state[key] = value;
}
function metadata(state, e) {
  track(state, 'model', e.model);
  if (e.requested && e.model !== e.requested) warn(state, 'metadata_drift.requested');
  if (e.speed && e.speed !== 'standard') warn(state, 'metadata_drift.speed');
  if (e.tier && e.tier !== 'standard') warn(state, 'metadata_drift.tier');
  if (e.geo && e.geo !== 'global') warn(state, 'metadata_drift.geo');
  if (e.fallback) warn(state, 'metadata_drift.fallback');
  const header = e.signature;
  if (header) {
    track(state, 'epoch', header.epoch);
    track(state, 'signature', JSON.stringify([header.field3, header.field7, header.kind]));
  }
}

function cache(state, e, firstMs) {
  const context = e.read + e.create + e.input;
  const gap = e.time - state.previousTime;
  const explained = state.compact || ['compaction', 'cache_expired', 'expired'].includes(e.miss);
  if (!explained && state.context >= 50_000 && e.read === 0 && e.create >= 0.8 * state.context &&
      gap >= 0 && gap < 50 * 60_000) warn(state, 'cache_wipe');
  state.context = context;
  state.previousTime = e.time;
  state.compact = false;

  if (!(e.read >= 20_000 && e.create < 20_000 && firstMs >= 50 && firstMs <= 600_000)) {
    state.streak = 0;
    return;
  }
  const baseline = median(state.warmBase);
  const relative = baseline !== null && firstMs >= 2.5 * baseline && firstMs >= baseline + 1500;
  const elevated = relative || (context >= 500_000 && firstMs >= 2800);
  state.streak = elevated ? Math.min(4, state.streak + 1) : 0;
  if (state.streak === 4) warn(state, 'ttft_cliff');
  if (context < 500_000 && !elevated) push(state.warmBase, firstMs);
  push(state.warm_ttft, firstMs);
}

function depth(state, tokens) {
  state.samples++;
  if (tokens === 0) state.zero++;
  if (state.opening.length < WINDOW) state.opening.push(tokens);
  push(state.tt_vals, tokens);
  if (state.samples < 2 * WINDOW) return;
  const current = median(state.tt_vals), base = median(state.opening);
  const skips = zeroRate(state.tt_vals) - zeroRate(state.opening);
  if (skips >= 0.5 || (base >= 32 && current <= base / 5) || (base > 0 && current === 0 && skips >= 0.25)) {
    warn(state, 'thinking_collapse');
  }
}
function speed(state, tokens, duration) {
  if (!(tokens > 0 && duration >= 50)) return;
  const rate = Math.round(tokens * 100_000 / duration) / 100;
  if (state.openingSpeed.length < WINDOW) state.openingSpeed.push(rate);
  push(state.tps_vals, rate);
  if (state.tps_vals.length < WINDOW) return;
  const current = median(state.tps_vals), base = median(state.openingSpeed);
  if (current < 1 || current > 2000 || current <= base / 2 || current >= base * 2) warn(state, 'thinking_tps_shift');
}

function recordUsage(state, item, e) {
  if (e.thinking) {
    item.thinkingTime ??= e.time;
    item.duration ??= e.duration;
  }
  if (!item.counted && e.read !== undefined && e.create !== undefined) {
    const start = state.api_ts.find(r => r.id === e.id);
    const firstMs = item.thinkingTime !== undefined && start ? item.thinkingTime - start.time - (item.duration ?? 0) : undefined;
    cache(state, e, firstMs);
    state.reqs++;
    item.counted = true;
  }
}

// A response may span several JSONL records and even several hook calls.
// Count only requests with usage in both sides of the parallel percentage.
function response(state, e) {
  metadata(state, e);
  let item = state.pending.find(p => p.id === e.id);
  if (!item) {
    item = { id: e.id, toolIds: [] };
    push(state.pending, item, 64);
  }
  recordUsage(state, item, e);
  if (!item.parallel) {
    item.toolIds = [...new Set([...item.toolIds, ...e.toolIds])].slice(0, 2);
    if (item.counted && item.toolIds.length === 2) {
      state.parallel++;
      item.parallel = true;
    }
  }
  if (item.tokens === undefined && e.tokens !== undefined) {
    depth(state, e.tokens);
    item.tokens = e.tokens;
  }
  if (!item.measured && item.duration !== undefined && item.tokens !== undefined) {
    speed(state, item.tokens, item.duration);
    item.measured = true;
  }
}

export function observe(state, event) {
  if (!event) return;
  if (event.effort) state.effort = event.effort;
  switch (event.type) {
    case 'route': track(state, 'route', event.route); break;
    case 'arm': track(state, 'arm', event.arm); break;
    case 'compact': state.compact = true; break;
    case 'request':
      track(state, 'betas', event.betas);
      push(state.api_ts, { id: event.id, time: event.time }, 64);
      break;
    case 'response': response(state, event); break;
  }
}

export function summary(state) {
  return { model: state.model ?? null, effort: state.effort ?? null, reqs: state.reqs,
    atis: state.arm ?? null, zero_think_pct: state.samples ? Math.round(100 * state.zero / state.samples) : null,
    med_tt: median(state.tt_vals), tps: median(state.tps_vals), warm_ttft: median(state.warm_ttft),
    parallel_pct: state.reqs ? Math.round(100 * state.parallel / state.reqs) : null, anomalies: state.warned };
}
