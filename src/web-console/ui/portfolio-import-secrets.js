// Shared by the browser and the hosted import boundary. Report positions only.
const CREDENTIALS = [
  /\b(?:gh[pousr]_[a-z\d]{36,}|github_pat_[\w]{22,}|glpat-[\w-]{20,})(?![\w-])/iu,
  /\b(?:sk_(?:live|test)_[a-z\d]{16,}|sk-(?:proj-|ant-)?[\w-]{20,}|(?:AKIA|ASIA)[A-Z\d]{16}|AIza[\w-]{35}|xox[baprs]-[\w-]{10,})\b/u,
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/u,
  /\b(?:bearer[ \t]+)([\w.+/~=-]{16,})/iu,
  /\b(?:[\w-]{0,40}(?:token|secret|password|passwd|api[_-]?key|secret[_-]access[_-]key))[\x22\x27]?[ \t]*[:=][ \t]*[\x22\x27]?([\w.+/~=-]{8,})/iu,
  /\b[a-z][a-z\d+.-]{0,12}:\/\/[\w.-]{1,100}:([\w.%+~!=/-]{8,100})@/iu,
  /\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}\b/u,
];

const PLACEHOLDER = /^(?:process\.env\.|os\.environ\b|env\.|example(?:[-_]token)?$|placeholder$|redacted$|your[_-](?:token|secret|password|api[_-]?key)$|ghp_example_token$)/iu;

export function credentialSpan(text) {
  for (const pattern of CREDENTIALS) {
    for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags + 'g'))) {
      const value = match[1] ?? match[0];
      if (match[1] && PLACEHOLDER.test(value)) continue;
      const start = match.index + match[0].lastIndexOf(value);
      return { start, end: start + value.length };
    }
  }
  return null;
}

export function maskCredentialText(text) {
  if (typeof text !== 'string') return '';
  return credentialSpan(text.normalize('NFKC')) ? '[credential masked]' : text;
}

export function credentialInValue(value, field = 'item') {
  if (typeof value === 'string') {
    const match = credentialSpan(value.normalize('NFKC'));
    return match ? { field, line: value.slice(0, match.start).split(/\r\n|\n|\r/u).length } : null;
  }
  if (!value || typeof value !== 'object') return null;
  for (const [key, child] of Object.entries(value)) {
    const path = credentialField(field, key, Array.isArray(value));
    if (credentialSpan(key.normalize('NFKC'))) return { field, line: 1 };
    const found = credentialInValue(child, path);
    if (found) return found;
  }
  return null;
}

function credentialField(parent, key, array) {
  if (array) return `${parent}[${key}]`;
  if (!/^(?:metadata|description|entries|content|name|display_name|instructions|tags|goal|elements)$/u.test(key)) return parent;
  return parent === 'item' ? key : `${parent}.${key}`;
}

export function redactCredentialSource(text) {
  // A normalized-only match has no safe offset into the original file.
  if (text.normalize('NFKC') !== text && !credentialSpan(text)) return null;
  const match = credentialSpan(text);
  if (!match) return null;
  const redacted = text.slice(0, match.start) + 'REDACTED' + text.slice(match.end);
  return { text: redacted, line: text.slice(0, match.start).split(/\r\n|\n|\r/u).length };
}

export function redactCredentialValue(value, state = { changed: false }) {
  if (state.changed) return value;
  if (typeof value === 'string') {
    const redaction = redactCredentialSource(value);
    state.changed = Boolean(redaction);
    return redaction?.text ?? value;
  }
  if (Array.isArray(value)) return value.map(child => redactCredentialValue(child, state));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, redactCredentialValue(child, state)]));
}
