// Shared by tool reviews and local producers. Keep this independent of server
// configuration so importing a host adapter leaves its environment unchanged.

/**
 * Deny-list keywords for field NAMES. Substring match against a
 * normalized form (lower-case, separator-stripped) so `accessToken`,
 * `client-id`, `Private_Key`, and `clientsecret` all match without
 * needing a complex alternation regex.
 */
const SECRET_KEY_KEYWORDS = [
  'password', 'token', 'secret', 'apikey', 'auth', 'credential',
  'cookie', 'bearer', 'signature', 'sig', 'nonce', 'privatekey',
  'clientid', 'clientsecret',
];

export function isSecretKeyName(name: string): boolean {
  const normalized = name.toLowerCase().replaceAll(/[_-]/g, '');
  return SECRET_KEY_KEYWORDS.some(keyword => normalized.includes(keyword));
}

/**
 * Specific-format secret detectors. Ordered most-specific to least.
 * Add new detectors here as concrete prefix-anchored formats, never as
 * length-only heuristics — those produce too many false positives on
 * identifiers, hashes, and content-addressed names.
 */
export const PEM_HEADER_PATTERN = /-----BEGIN [A-Z ]+-----/;
const SECRET_VALUE_PATTERNS = [
  /dhh1_[A-Za-z0-9_-]{43}/,                         // Local permission-hook token
  /dhk_[a-f0-9-]{36}\.[a-z0-9_-]{43}/i,             // Hosted permission-hook token
  // Cloud providers
  /AKIA[0-9A-Z]{16}/,                              // AWS access key id
  /\bASIA[0-9A-Z]{16}\b/,                          // AWS temporary access key id
  /AIza[\w-]{35}/,                                 // Google API key
  // Version-control hosts
  /ghp_[A-Za-z0-9]{36}/,                           // GitHub classic PAT
  /\bgh[ousr]_[A-Za-z0-9]{36}\b/,                  // GitHub OAuth and app tokens
  /github_pat_\w{82}/,                             // GitHub fine-grained PAT
  /glpat-[\w-]{20}/,                               // GitLab PAT
  // AI providers
  /sk-ant-[\w-]{20,}/,                             // Anthropic API key (must precede generic sk-)
  /sk-[A-Za-z0-9]{32,}/,                           // OpenAI API key
  // Payments / chat / package managers
  /sk_(?:live|test)_[A-Za-z0-9]{24,}/,             // Stripe secret key
  /xox[abprs]-[\w-]{10,}/,                         // Slack tokens (bot / user / app / refresh / etc.)
  /npm_[A-Za-z0-9]{36,}/,                          // npm automation token
  /discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/i, // Discord webhook URL
  // Standard formats
  /eyJ[\w-]+\.[\w-]+\.[\w-]+/,                     // JWT (base64url header.payload.signature)
  /Bearer\s+[\w.+/=-]{20,}/i,                      // Bearer-prefixed token
  PEM_HEADER_PATTERN,                             // PEM block header (private keys, certs)
  /\b[a-f0-9]{32,}\b/i,                            // Long hex (last-resort)
];
export const REVIEW_SECRET_PATTERNS = SECRET_VALUE_PATTERNS
  .filter(pattern => pattern !== PEM_HEADER_PATTERN)
  .map(pattern => new RegExp(pattern, `${pattern.flags}g`));
const REVIEW_SECRET_KEYS = SECRET_KEY_KEYWORDS.filter(keyword => keyword !== 'sig' && keyword !== 'auth');

export const INLINE_ASSIGNMENT = /\b([\w-]{1,128})['"]?[ \t]*[:=][ \t]*/gu;
export const COMMAND_OPTION = /(--[\w-]{1,128})[ \t]+/gu;

export function isReviewSecretKey(key: string): boolean {
  const name = key.toLowerCase().replaceAll('-', '').replaceAll('_', '');
  return name === 'auth' || name === 'sig' || name.includes('authorization') || name.includes('passwd') ||
    REVIEW_SECRET_KEYS.some(keyword => name.includes(keyword));
}

export function containsSecretValue(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some(pattern => pattern.test(value));
}
