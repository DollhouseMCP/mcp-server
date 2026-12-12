// Shared by the browser and the hosted import boundary. Report positions only.
const PRIVATE_KEY_HEADER = /-----BEGIN ((?:[A-Z\d]+ )*PRIVATE KEY)-----/u;
const PRIVATE_KEY_FOOTER = /^[ \t]*-----END ((?:[A-Z\d]+ )*PRIVATE KEY)-----[ \t]*$/u;

const CREDENTIALS = [
  /(?:gh[pousr]_[a-z\d]{36,}|github_pat_\w{22,}|glpat-[\w-]{20,})/iu,
  /(?<![a-z\d])(?:sk_(?:live|test)_[a-z\d]{16,}|sk-[\w-]{20,})/iu,
  /(?:(?:AKIA|ASIA)[A-Z\d]{16}|AIza[\w-]{35}|xox[baprs]-[\w-]{10,})/u,
  PRIVATE_KEY_HEADER,
  /\b(?:bearer[ \t]+)([\w.+/~=-]{16,})/iu,
  /\b[\w-]{0,40}(?:token|secret|password|passwd)["']?[ \t]*[:=][ \t]*["']?([^\s"',;<>]{8,})/iu,
  /\b[\w-]{0,40}(?:api[_-]?key|secret[_-]access[_-]key)["']?[ \t]*[:=][ \t]*["']?([^\s"',;<>]{8,})/iu,
  /\b[a-z][a-z\d+.-]{0,12}:\/\/[\w.-]{1,100}:([\w.%+~!=/-]{8,100})@/iu,
  /\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}\b/u,
];

const PLACEHOLDER = /^(?:process\.env\.|os\.environ\b|env\.|example(?:[-_]token)?$|placeholder$|redacted$|your[_-](?:token|secret|password|api[_-]?key)$|ghp_example_token$)/iu;

const ENV_REFERENCE = /^\$(?:[A-Z_]\w*|\{[A-Z_]\w*\})$/u;

export function credentialSpan(text) {
  for (const pattern of CREDENTIALS) {
    for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags + 'g'))) {
      const captured = pattern === PRIVATE_KEY_HEADER ? undefined : match[1];
      const value = captured ?? match[0];
      if (captured && (PLACEHOLDER.test(value) || ENV_REFERENCE.test(value))) continue;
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
    if (credentialInEntry(key, child)) return { field: path, line: 1 };
  }
  return null;
}

function credentialInEntry(key, child) {
  return typeof child === 'string' && credentialSpan(`${key}: ${child}`.normalize('NFKC'));
}

function credentialField(parent, key, array) {
  if (array) return `${parent}[${key}]`;
  if (!/^(?:metadata|description|entries|content|name|display_name|instructions|tags|goal|elements)$/u.test(key)) return parent;
  return parent === 'item' ? key : `${parent}.${key}`;
}

function privateKeySpan(text) {
  let opening;
  let first;
  for (const line of text.matchAll(/[^\r\n]+/gu)) {
    const header = PRIVATE_KEY_HEADER.exec(line[0]);
    if (header) {
      if (opening || line[0].slice(header.index + header[0].length).trim()) return null;
      opening = { label: header[1], start: line.index + header.index };
      continue;
    }
    if (!opening) continue;
    const footer = PRIVATE_KEY_FOOTER.exec(line[0]);
    if (!footer) continue;
    if (footer[1] !== opening.label) return null;
    first ??= { start: opening.start, end: line.index + line[0].length };
    opening = undefined;
  }
  return opening ? null : first;
}

export function redactCredentialSource(text) {
  // Refuse if any PEM block is unbounded. A header alone still blocks the source.
  const match = PRIVATE_KEY_HEADER.test(text) ? privateKeySpan(text) : credentialSpan(text);
  if (!match) return null;
  const redacted = text.slice(0, match.start) + 'REDACTED' + text.slice(match.end);
  return { text: redacted, line: text.slice(0, match.start).split(/\r\n|\n|\r/u).length };
}

export function redactCredentialValue(value) {
  if (typeof value === 'string') return redactCredentialSource(value)?.text ?? value;
  if (!value || typeof value !== 'object') return value;
  for (const [key, child] of Object.entries(value)) {
    const redacted = redactCredentialEntry(key, child);
    if (redacted === child) continue;
    if (Array.isArray(value)) {
      const updated = [...value];
      updated[Number(key)] = redacted;
      return updated;
    }
    return { ...value, [key]: redacted };
  }
  return value;
}

function redactCredentialEntry(key, child) {
  if (typeof child !== 'string') return redactCredentialValue(child);
  const redaction = redactCredentialSource(child);
  if (redaction) return redaction.text;
  if (!credentialInEntry(key, child)) return child;
  // A standalone match can require manual editing, including an unbounded PEM block.
  if (credentialSpan(key.normalize('NFKC')) || credentialSpan(child.normalize('NFKC'))) return child;
  return 'REDACTED';
}
