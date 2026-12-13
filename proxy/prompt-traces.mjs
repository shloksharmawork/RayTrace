export function latestSessionRows(rows) {
  const sessions = rows.filter((row) => row.session_id && row.session_started_at);
  const latest = sessions.reduce((best, row) => !best || row.session_started_at > best.session_started_at ? row : best, null);
  return latest ? rows.filter((row) => row.session_id === latest.session_id) : [];
}

function textOf(item) {
  const content = item?.content ?? item?.text;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => typeof part?.text === 'string' ? part.text : '').filter(Boolean).join('\n');
  return '';
}

function isBackgroundPrompt(text) {
  return (text.startsWith('Generate a concise, single-line task title') && text.includes('User prompt:')) ||
    (text.startsWith('Write a brief catch-up for a user returning to this Codex task.') && text.includes('Recent conversation:'));
}

/** The user message Claude Code sends to carry on after a max_tokens cutoff (see promptInfo). */
const RESUME_AFTER_CUTOFF = /^Output token limit hit\. Resume directly\b/;

/** A prompt as its author wrote it: without the tags Claude Code wraps
 * pasted text in, which would otherwise be the first line every view shows. */
export function promptAsWritten(text) {
  if (typeof text !== 'string') return text;
  // Only shorten the display title. Keep the original prompt for capture and export.
  const reminder = /^<system-reminder>\r?\nAttribution for git commits and pull requests\b[\s\S]*?<\/system-reminder>/u.exec(text);
  const title = reminder ? text.slice(reminder[0].length).trim() || text : text;
  return title.replace(/<\/?pasted_content\b[^>\n]*>[ \t]*\n?/g, '').trim() || title;
}

/** The conversation prefix as a stable key. Claude Code resends the same
 * prompt in a different shape as its tool loop goes on (a text block carrying
 * a cache marker first, then a plain string), so each message is keyed by its
 * content, not its encoding. Otherwise the loop's later requests open a turn of
 * their own and strand the answer from the call it reports on.
 *
 * Only the provider's cache marker is dropped, and only where the API puts it:
 * on a message, on one of its content blocks, or on a block inside a tool
 * result. Tool arguments and every other payload are left as sent, so a
 * `cache_control` the user or a tool wrote is still part of the key. */
const withoutCacheMarker = (part) => {
  if (!part || typeof part !== 'object' || Array.isArray(part) || !('cache_control' in part)) return part;
  const { cache_control: _marker, ...rest } = part;
  return rest;
};

function stableItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const { content, ...rest } = withoutCacheMarker(item);
  if (typeof content === 'string' && typeof rest.role === 'string') return { ...rest, content: [{ type: 'text', text: content }] };
  if (!Array.isArray(content)) return content === undefined ? rest : { ...rest, content };
  return { ...rest, content: content.map((part) => {
    const block = withoutCacheMarker(part);
    return block?.type === 'tool_result' && Array.isArray(block.content) ? { ...block, content: block.content.map(withoutCacheMarker) } : block;
  }) };
}

const stablePrefix = (items) => JSON.stringify(items.map(stableItem));

/** What follows the prompt in a request that continues its turn: the agent's
 * own work, an assistant message, a call, a call's output or reasoning.
 * Context an agent appends after the prompt (Claude Code lists its system text
 * as a message there) is not work, so a session's first request is not taken
 * for the continuation of an earlier session that began with the same words. */
const isAgentWork = (item) => item?.role === 'assistant' || (typeof item?.type === 'string' && item.type !== 'message');

export function promptInfo(payload) {
  const input = payload?.input ?? payload?.messages;
  if (typeof input === 'string') return !input.trim() || isBackgroundPrompt(input.trim()) ? null : { title: input.trim(), prefix: input, continuation: false };
  if (!Array.isArray(input)) return null;
  for (let i = input.length - 1; i >= 0; i--) {
    if (input[i]?.role !== 'user') continue;
    const text = textOf(input[i]).trim();
    if (!text || /^<(environment_context|permissions instructions|INSTRUCTIONS)>/i.test(text) || /^# AGENTS\.md instructions/i.test(text)) continue;
    // After a max_tokens cutoff Claude Code asks the model to carry on with a user message of its own. It is the
    // agent resuming the answer, not a new prompt, so the turn stays the one the person started.
    if (RESUME_AFTER_CUTOFF.test(text)) continue;
    // Codex sends its background title-generation job as a user message too.
    if (isBackgroundPrompt(text)) return null;
    const title = text.replace(/<in-app-browser-context\b[^>]*>[\s\S]*?<\/in-app-browser-context>\s*/g, '').replace(/^## My request:\s*/, '').trim();
    if (!title) continue;
    return { title, prefix: stablePrefix(input.slice(0, i + 1)), continuation: input.slice(i + 1).some(isAgentWork) };
  }
  return null;
}
