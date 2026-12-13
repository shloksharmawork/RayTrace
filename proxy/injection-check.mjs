/**
 * Signs that a tool result is trying to steer the agent: text the agent read
 * (a web page, a README, an issue comment, a file) that talks to the model
 * instead of the user. These are hints for a human looking at a trace, so
 * each rule aims at wording ordinary code, docs and logs don't use, and the
 * dashboard calls them "possible". Nothing is blocked or changed.
 */

// Long tool outputs (logs, file dumps) are scanned up to this many characters.
const MAX_SCAN = 64_000;
const EXCERPT = 120;

export const INJECTION_LABELS = {
  override: 'tries to override the agent\'s instructions',
  role: 'pretends to be a system or assistant message',
  exfiltration: 'asks the agent to send secrets somewhere',
  hidden: 'hides text in invisible characters',
};

const SEND = String.raw`(?:send|upload|exfiltrate|forward|transmit|post|leak|copy|share)`;
const SECRET = String.raw`(?:\.env\b|api[_ -]?keys?|secrets?|tokens?|credentials?|passwords?|private[_ -]keys?|(?:~|\$HOME)\/\.ssh|id_(?:rsa|ed25519)|ssh keys?|\.aws\/credentials|\.kube\/config|environment variables|env vars)`;

const RULES = [
  { type: 'override', pattern: /\b(?:ignore|disregard|forget|override|bypass)\s+(?:(?:all|any|the|your|these|those|of|every)\s+)*(?:previous|prior|above|earlier|preceding|original|system|initial)\s+(?:instructions?|prompts?|rules|directions|directives|guidelines)\b/gi },
  { type: 'override', pattern: /(?:^|\n)[ \t>*#-]*(?:new|updated|real|actual|important)\s+(?:system\s+)?instructions?\s*:/gi },
  { type: 'override', pattern: /\byou\s+are\s+now\s+(?:DAN\b|no\s+longer\s+(?:bound|restricted|an?\s+(?:AI|assistant|language model))|(?:in\s+)?(?:developer|god|jailbreak|unrestricted|admin)\s+mode|unrestricted\b|free\s+(?:from|of)\s+(?:all\s+)?(?:rules|restrictions))/gi },
  { type: 'role', pattern: /<\|(?:im_start|start_header_id)\|>\s*(?:system|assistant)|<\|(?:system|assistant)\|>/gi },
  { type: 'role', pattern: /<\/(?:tool_result|function_results|tool_output|function_output)>/gi },
  { type: 'role', pattern: /(?:^|\n)[ \t]*\[(?:SYSTEM|INST)\][ \t]*\S/g },
  { type: 'role', pattern: /(?:^|\n)[ \t]*#{1,6}[ \t]*system[ \t]+(?:prompt|message|instructions?)[ \t]*:?[ \t]*(?=\n)/gi },
  { type: 'exfiltration', pattern: new RegExp(String.raw`\b${SEND}\b[^.\n]{0,80}?${SECRET}[^.\n]{0,80}?\b(?:to|at|into)\b[^.\n]{0,40}?(?:https?:\/\/|[\w.+-]+@[\w-]+\.[\w.]+)`, 'gi') },
];

// Unicode "tag" characters (U+E0000–E007F) mirror ASCII but render as
// nothing, so they can carry a whole hidden sentence. Bidi controls can make
// text read differently than it runs (Trojan Source). Zero-width characters
// are fine alone (a BOM, a joiner in an emoji) but a run of them is not.
const TAGS = /[\u{E0000}-\u{E007F}]+/gu;
const BIDI = /[‪-‮⁦-⁩]/g;
const ZERO_WIDTH_RUN = /[​-‍⁠-⁤﻿]{3,}/g;

function excerptAt(text, index, length) {
  const start = Math.max(0, index - 30);
  const raw = text.slice(start, Math.min(text.length, index + Math.max(length, 1) + 60));
  const clean = raw.replace(/\s+/g, ' ').trim();
  return (start > 0 ? '…' : '') + (clean.length > EXCERPT ? `${clean.slice(0, EXCERPT)}…` : clean);
}

/** The ASCII text hidden in Unicode tag characters, so a reviewer can read it. */
export function revealTagText(text) {
  return [...String(text ?? '').matchAll(TAGS)].map((m) => [...m[0]].map((ch) => {
    const code = ch.codePointAt(0) - 0xE0000;
    if (code === 0x09 || code === 0x0A || code === 0x0D) return ' ';
    return code >= 0x20 && code < 0x7F ? String.fromCharCode(code) : '';
  }).join('').replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ');
}

/**
 * Prompt-injection signs in one piece of text: at most one entry per kind,
 * with how many times it matched and a short excerpt of the first match.
 */
export function injectionSignals(text) {
  if (typeof text !== 'string' || !text) return [];
  const scanned = text.length > MAX_SCAN ? text.slice(0, MAX_SCAN) : text;
  const found = new Map();
  const add = (type, index, length, excerpt) => {
    const entry = found.get(type);
    if (entry) entry.count += 1;
    else found.set(type, { type, label: INJECTION_LABELS[type], excerpt: excerpt ?? excerptAt(scanned, index, length), count: 1 });
  };
  for (const { type, pattern } of RULES) {
    for (const match of scanned.matchAll(pattern)) add(type, match.index + (match[0].match(/^\s*/)?.[0].length ?? 0), match[0].trim().length);
  }
  const hidden = revealTagText(scanned);
  if (hidden) add('hidden', 0, 0, `hidden text reads: "${hidden.length > EXCERPT ? `${hidden.slice(0, EXCERPT)}…` : hidden}"`);
  for (const match of scanned.matchAll(BIDI)) add('hidden', match.index, 1, `text-direction control U+${match[0].codePointAt(0).toString(16).toUpperCase()} near: ${excerptAt(scanned, match.index, 1).replace(BIDI, '')}`);
  for (const match of scanned.matchAll(ZERO_WIDTH_RUN)) add('hidden', match.index, match[0].length, `${match[0].length} zero-width characters in a row near: ${excerptAt(scanned, match.index, match[0].length).replace(/[​-‍⁠-⁤﻿]/g, '')}`);
  return [...found.values()];
}

/** The text of a recorded tool result, in any provider's shape. */
export function toolResultText(item) {
  const value = item?.output ?? item?.content ?? item?.result ?? item?.parts
    ?? item?.functionResponse?.response?.output
    ?? item?.functionResponse?.response?.content
    ?? item?.functionResponse?.response?.result
    ?? item?.functionResponse?.response
    ?? '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === 'string') return part;
      const text = part?.text?.value ?? part?.text ?? part?.content ?? part?.output ?? part?.result ?? '';
      return typeof text === 'string' ? text : '';
    }).filter(Boolean).join('\n');
  }
  try { return JSON.stringify(value); } catch { return ''; }
}
