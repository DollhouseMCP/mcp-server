// Select JSON paths at the byte level. In particular never decode a user message,
// tool input, thinking text, assistant prose, or the body of a signature.
import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 16);
const usage = {
  input_tokens: true, cache_creation_input_tokens: true, cache_read_input_tokens: true,
  output_tokens_details: { thinking_tokens: true }, speed: true, service_tier: true,
  inference_geo: true, fallback_credit: true, diagnostics: { cache_miss_reason: { type: true } },
};
const fields = {
  type: true, subtype: true, timestamp: true, requestRef: true, requestId: true, id: true,
  requestedModel: true, effort: true, atis: true, provider: true, credential: true, route: true,
  params: { model: true, betas: [true], output_config: { effort: true } },
  thinkingDurationMs: true, diagnostics: usage.diagnostics,
  message: { model: true, id: true, usage, thinkingDurationMs: true, diagnostics: usage.diagnostics,
    content: [{ type: true, id: true, signature: 'header' }] },
};

function stringEnd(bytes, start) {
  let end = start;
  for (;;) {
    end = bytes.indexOf(34, end + 1);
    if (end < 0) throw new SyntaxError('Unterminated JSON string');
    let i = end;
    while (bytes[i - 1] === 92) i--;
    if ((end - i) % 2 === 0) return end + 1;
  }
}

function project(bytes, selection = fields) {
  let pos = 0;
  function peek() {
    while (bytes[pos] <= 32) pos++;
    return bytes[pos];
  }
  function quoted(limit) {
    const start = pos;
    pos = stringEnd(bytes, pos);
    return pos - start <= limit + 2 ? JSON.parse(bytes.toString('utf8', start, pos)) : undefined;
  }
  function scalar(schema) {
    const start = pos;
    if (bytes[pos] === 34) {
      if (schema === 'sessionId') return quoted(256);
      if (schema === true) return quoted(160);
      pos = stringEnd(bytes, pos);
      if (schema === 'header') return signatureHeader(bytes.toString('ascii', start + 1, Math.min(pos - 1, start + 161)));
      return undefined;
    }
    while (bytes[pos] > 32 && ![44, 93, 125].includes(bytes[pos])) pos++;
    if (pos === start) throw new SyntaxError('Missing JSON value');
    return schema === true && pos - start <= 24 ? JSON.parse(bytes.toString('ascii', start, pos)) : undefined;
  }
  function value(schema, depth) {
    if (depth > 48) throw new SyntaxError('JSON nesting limit exceeded');
    const ch = peek();
    if (ch !== 123 && ch !== 91) return scalar(schema);
    pos++;
    const array = ch === 91;
    const select = schema && typeof schema === 'object' && Array.isArray(schema) === array;
    let out;
    if (select) out = array ? [] : Object.create(null);
    const end = array ? 93 : 125;
    if (peek() !== end) children(array, select && schema, out, depth);
    if (bytes[pos++] !== end) throw new SyntaxError('Missing closing JSON delimiter');
    return out;
  }
  function children(array, schema, out, depth) {
    for (;;) {
      if (array) {
        const include = schema && out.length < 64;
        const item = value(include && schema[0], depth + 1);
        if (include && item !== undefined) out.push(item);
      } else member(schema, out, depth);
      if (peek() !== 44) return;
      pos++;
    }
  }
  function member(schema, out, depth) {
    if (peek() !== 34) throw new SyntaxError('Expected a quoted JSON key');
    let key;
    if (schema) key = quoted(40);
    else pos = stringEnd(bytes, pos);
    if (peek() !== 58) throw new SyntaxError('Missing colon after JSON key');
    pos++;
    const include = schema && Object.hasOwn(schema, key);
    const item = value(include && schema[key], depth + 1);
    if (include && item !== undefined) out[key] = item;
  }
  const result = value(selection, 0);
  if (peek() !== undefined) throw new SyntaxError('Trailing data after JSON value');
  return result;
}

// A compaction summary may quote older markers. Only a top-level system
// record identifies a committed boundary. Never decode message contents.
export function compactBoundary(bytes, sessionId) {
  const row = project(bytes, { type: true, subtype: true, uuid: true, sessionId: 'sessionId', isSidechain: true });
  if (row?.type !== 'system' || row.subtype !== 'compact_boundary') return undefined;
  if (row.sessionId !== sessionId || row.isSidechain || typeof row.uuid !== 'string' || !row.uuid.trim()) {
    throw new Error('Unverified compaction boundary');
  }
  return row.uuid;
}

function varint(cursor) {
  let n = 0;
  for (let shift = 0; shift <= 49; shift += 7) {
    const b = cursor.bytes[cursor.pos++];
    if (b === undefined) throw new RangeError('Truncated protobuf varint');
    n += (b & 127) * 2 ** shift;
    if (b < 128 && Number.isSafeInteger(n)) return n;
  }
  throw new RangeError('Protobuf varint exceeds safe integer range');
}

function readHeaderField(cursor, result) {
  const tag = varint(cursor), field = Math.floor(tag / 8);
  if (!field) throw new RangeError('Invalid protobuf field number');
  switch (tag % 8) {
    case 0: {
      const n = varint(cursor);
      if ([1, 3, 7, 8].includes(field)) result[field] = n;
      break;
    }
    case 1: cursor.pos += 8; break;
    case 2: {
      const size = varint(cursor), start = cursor.pos;
      if (size > cursor.bytes.length - start) throw new RangeError('Truncated protobuf field');
      cursor.pos += size;
      if (field === 8) {
        result[8] = cursor.bytes.subarray(start, cursor.pos).equals(Buffer.from('thinking')) ? 'thinking' : 'other';
      }
      break;
    }
    case 5: cursor.pos += 4; break;
    default: throw new RangeError('Unsupported protobuf wire type');
  }
}

function headerFields(bytes) {
  const cursor = { bytes, pos: 0 };
  const result = {};
  while (cursor.pos < bytes.length) readHeaderField(cursor, result);
  if (cursor.pos !== bytes.length || result[1] === undefined) return undefined;
  return { epoch: result[1], field3: result[3], field7: result[7], kind: result[8] };
}

export function signatureHeader(prefix) {
  try {
    const bytes = Buffer.from(prefix.slice(0, 160), 'base64');
    const c = { bytes, pos: 0 };
    // A bare header starts with the epoch (tag 8). Once we see envelope
    // field 2 (tag 18), follow only its field 1, never fall back on bad lengths.
    const tag = varint(c);
    if (tag === 8) {
      varint(c);
      if (c.pos === bytes.length || varint(c) !== 18) return headerFields(bytes);
    } else if (tag !== 18) return undefined;
    const outer = varint(c);
    const start = c.pos;
    if (varint(c) !== 10) return undefined;
    const length = varint(c);
    if (length + c.pos > Math.min(bytes.length, start + outer)) return undefined;
    return headerFields(bytes.subarray(c.pos, c.pos + length));
  } catch { return undefined; }
}

const metric = n => Number.isSafeInteger(n) && n >= 0 && n <= 100_000_000 ? n : undefined;
const token = s => typeof s === 'string' && /^[a-zA-Z0-9_.:-]{1,96}$/u.test(s) ? s : undefined;
const effort = s => ['low', 'medium', 'high', 'xhigh', 'max', 'auto'].includes(s) ? s : undefined;
function arm(value) {
  if (value === '') return 'empty';
  if (typeof value === 'string' && /^[a-fA-F0-9]{16}$/u.test(value)) return '16hex:' + value.slice(0, 6) + '..';
  return undefined;
}

// Only two distinct IDs are needed to establish parallelism. Keep raw tool
// identifiers out of both events and checkpoints.
function toolIds(blocks) {
  const ids = new Set();
  for (const block of blocks) {
    if (block.type !== 'tool_use' || typeof block.id !== 'string' || !block.id) continue;
    ids.add(hash(block.id));
    if (ids.size === 2) break;
  }
  return [...ids];
}

function assistant(row, time) {
  const msg = row.message;
  if (!token(msg?.model)) return undefined;
  const key = row.requestRef ?? row.requestId ?? msg.id;
  if (typeof key !== 'string' || !key) return undefined;
  const u = msg.usage;
  const blocks = msg.content ?? [];
  const thinking = blocks.find(block => block.type === 'thinking');
  const diagnostics = msg.diagnostics ?? u?.diagnostics ?? row.diagnostics;
  return {
    type: 'response', id: hash(key), time, model: msg.model, requested: token(row.requestedModel),
    effort: effort(row.effort), signature: thinking?.signature, thinking: Boolean(thinking),
    toolIds: toolIds(blocks),
    duration: metric(msg.thinkingDurationMs ?? row.thinkingDurationMs),
    tokens: metric(u?.output_tokens_details?.thinking_tokens),
    read: metric(u?.cache_read_input_tokens), create: metric(u?.cache_creation_input_tokens),
    input: metric(u?.input_tokens) ?? 0, miss: token(diagnostics?.cache_miss_reason?.type),
    speed: token(u?.speed), tier: token(u?.service_tier), geo: token(u?.inference_geo),
    fallback: Boolean(u?.fallback_credit),
  };
}

export function claudeEvent(line) {
  const row = project(line);
  if (!row) return undefined;
  const time = Date.parse(row.timestamp);
  switch (row.type) {
    case 'atis-latch': return { type: 'arm', arm: arm(row.atis) };
    case 'api-request-route': {
      const credential = token(row.credential);
      return { type: 'route', route: [token(row.route), token(row.provider), credential && hash(credential)].join('/') };
    }
    case 'api-request': {
      if (typeof row.id !== 'string' || !Number.isFinite(time)) return undefined;
      const betas = row.params?.betas;
      return { type: 'request', time, id: hash(row.id), effort: effort(row.params?.output_config?.effort),
        betas: betas && hash(JSON.stringify(betas.filter(token).sort())) };
    }
    case 'assistant': return Number.isFinite(time) ? assistant(row, time) : undefined;
    case 'system': return row.subtype === 'compact_boundary' ? { type: 'compact' } : undefined;
    default: return undefined;
  }
}
