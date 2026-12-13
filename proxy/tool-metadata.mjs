// Item types that carry a tool's result back to the model, across providers.
export const TOOL_RESULT_KINDS = ['function_call_output', 'custom_tool_call_output', 'tool_result'];

const outputText = (output) => typeof output === 'string' ? output : Array.isArray(output) ? output.map(part => part?.text || '').join('\n') : '';

// Gemini CLI's run_shell_command answers with `{"output": "<text>"}` where the
// text is `Output: <command output>`, then its own lines: `Error: <message>`
// when the command could not run (with `Exit Code: 1`), `Exit Code: N` only
// when N is not 0, and
// `Signal:`, `Background PIDs:`, `Process Group PGID:`. They come after the
// command's output, so only the run of them at the very end is read.
const GEMINI_TRAILER = /^(?:Exit Code: (-?\d+)|Signal: .+|Background PIDs: .+|Process Group PGID: \d+)$/;

/** `{ exitCode, signal }` from a Gemini CLI shell result, or null. */
function geminiShellResult(output) {
  let envelope = output;
  if (typeof output === 'string') {
    if (!output.startsWith('{')) return null;
    try { envelope = JSON.parse(output); } catch { return null; }
  }
  const text = envelope && typeof envelope === 'object' && !Array.isArray(envelope) ? envelope.output : null;
  if (typeof text !== 'string' || !text.startsWith('Output: ')) return null;
  const lines = text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  let end = lines.length;
  const result = { exitCode: null, signal: false };
  while (end > 1) {
    const match = GEMINI_TRAILER.exec(lines[end - 1]);
    if (!match) break;
    if (match[1] != null) result.exitCode = Number(match[1]);
    if (lines[end - 1].startsWith('Signal: ')) result.signal = true;
    end -= 1;
  }
  // `Process Group PGID` (or the exit code) marks the runner's own trailer.
  if (end === lines.length) return null;
  return result;
}

// Unified exec returns this object directly or serializes it as the tool output.
// Only read the outer envelope; its output field is command-owned text.
function executionResult(output) {
  let result = output;
  if (typeof output === 'string') {
    try { result = JSON.parse(output); } catch { return null; }
  }
  return result && typeof result === 'object' && !Array.isArray(result)
    && typeof result.output === 'string'
    && (Number.isInteger(result.exit_code) || Number.isInteger(result.session_id)) ? result : null;
}

// Codex's runners put their own header before the command's output, ending at
// an `Output:` line. Unified exec starts it with `Wall time:` (after an optional
// `Chunk ID:`) and says `Process exited with code N`; the shell and apply_patch
// tools (codex-rs `format_exec_output_for_model`) start it with `Exit code: N`
// on the line before `Wall time:`.
const RUNNER_HEADER_START = /^(?:(?:Chunk ID: [\w-]+|Exit code: -?\d+)\r?\n)?Wall time:/i;
const RUNNER_EXIT_CODE = /^(?:Process exited with code|Exit code:) (-?\d+)\s*$/m;

/** What the runner itself reported about a finished command: exit code and
 * wall time, from its header only (never from command output). Either field
 * is null when the runner did not state it -- including a command still
 * running, whose wall time is how long Codex waited, not how long it ran. */
export function toolResultFacts(item) {
  const facts = { exitCode: null, wallMs: null };
  const output = item?.output ?? item?.content;
  const opencode = opencodeShellResult(output);
  if (opencode) {
    facts.exitCode = opencode.exitCode;
    return facts;
  }
  const execution = executionResult(output);
  if (execution) {
    if (Number.isInteger(execution.exit_code)) {
      facts.exitCode = execution.exit_code;
      if (Number.isFinite(execution.wall_time_seconds) && execution.wall_time_seconds >= 0) {
        facts.wallMs = Math.round(execution.wall_time_seconds * 1000);
      }
    }
    return facts;
  }
  const gemini = geminiShellResult(output);
  if (gemini) {
    if (gemini.exitCode != null) facts.exitCode = gemini.exitCode;
    // No exit code or signal is how Gemini CLI says the command worked. An
    // `Error:` line alone proves nothing: a command that could not start also
    // gets `Exit Code: 1`, so without one the line is the command's own output.
    else if (!gemini.signal) facts.impliedSuccess = true;
    return facts;
  }
  const text = outputText(output);
  if (RUNNER_HEADER_START.test(text)) {
    const header = text.split(/^Output:\s*$/m)[0].slice(0, 1000);
    const exit = header.match(RUNNER_EXIT_CODE);
    if (!exit) return facts;
    facts.exitCode = Number(exit[1]);
    const wall = header.match(/^Wall time: ([\d.]+) seconds?\s*$/m);
    if (wall) facts.wallMs = Math.round(Number(wall[1]) * 1000);
    return facts;
  }
  // The older shell tool: a JSON string with runner metadata alongside output.
  let parsed = output && typeof output === 'object' && !Array.isArray(output) ? output : null;
  if (!parsed && typeof output === 'string' && output.startsWith('{')) { try { parsed = JSON.parse(output); } catch { parsed = null; } }
  const metadata = parsed?.metadata;
  if (metadata && typeof metadata.exit_code === 'number') {
    facts.exitCode = metadata.exit_code;
    if (typeof metadata.duration_seconds === 'number') facts.wallMs = Math.round(metadata.duration_seconds * 1000);
    return facts;
  }
  // Claude Code's Bash tool: a failed command's result is an error that
  // begins "Exit code N"; a command that worked says nothing about its code.
  // Only an error is read for the code: the same words can be a command's own output.
  if (typeof output === 'string' || Array.isArray(output)) {
    const exit = item?.is_error === true ? text.match(/^Exit code (-?\d+)\s*(?:\n|$)/) : null;
    if (exit) facts.exitCode = Number(exit[1]);
    else if (item?.is_error !== true) facts.impliedSuccess = true;
  }
  return facts;
}

/**
 * Whether the agent's own record of a call says it worked: `true`, `false`, or
 * `null` when the result says nothing either way.
 *
 * The runtime's verdict outranks this wherever it exists; this is only the
 * reported half, and it is what a call with no process to check against (a
 * native `Edit`, which writes from the agent's own process) has to be judged
 * by. A result the runner marked as an error is never a success, and an exit
 * code the runner stated decides on its own.
 */
export function reportedSuccess(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.is_error === true || item.status === 'failed') return false;
  const facts = toolResultFacts(item);
  if (typeof facts.exitCode === 'number') return facts.exitCode === 0;
  if (facts.impliedSuccess) return true;
  const status = toolResultStatus(item);
  if (status === 'Successful') return true;
  if (status === 'Failed') return false;
  return null;
}

// Remove only the runner's header, not identifiers inside actual command output.
export function toolResultStatus(item) {
  const output = item.output ?? item.content;
  if (item.is_error === true || item.status === 'failed') return 'Failed';
  const opencode = opencodeShellResult(output);
  if (opencode) return opencode.failed ? 'Failed' : 'Successful';
  const execution = executionResult(output);
  const code = item.exit_code ?? execution?.exit_code ?? (output && typeof output === 'object' && !Array.isArray(output) ? output.exit_code : undefined);
  if (typeof code === 'number') return code === 0 ? 'Successful' : 'Failed';
  if (execution && Number.isInteger(execution.session_id)) return 'Still running';
  const gemini = geminiShellResult(output);
  if (gemini) return gemini.signal || (gemini.exitCode ?? 0) !== 0 ? 'Failed' : 'Successful';
  const text = outputText(output);
  // Read runner metadata only, never infer failure from file contents or logs.
  const header = text.split(/^Output:\s*$/m)[0].slice(0, 1000);
  if (RUNNER_HEADER_START.test(text)) {
    const exit = header.match(RUNNER_EXIT_CODE);
    if (exit) return Number(exit[1]) === 0 ? 'Successful' : 'Failed';
    if (/^Process running with session ID /m.test(header)) return 'Still running';
  }
  if (/^Script failed\b/.test(text)) return 'Failed';
  if (/^Script completed\b/.test(text)) return 'Successful';
  if (item.status === 'omitted' || item.omitted === true) return 'Output omitted';
  if (item.status === 'cancelled') return 'Cancelled';
  if (item.status === 'in_progress') return 'Still running';
  if (output == null || output === '') return 'No output';
  return 'Result received';
}

export function stripChunkHeader(text) {
  return typeof text === 'string'
    ? text.replace(/^Chunk ID: [a-zA-Z0-9_-]+\r?\n(?=Wall time:)/, '')
    : text;
}

export function omitToolChunkIds(value) {
  if (Array.isArray(value)) return value.map(omitToolChunkIds);
  if (!value || typeof value !== 'object') return value;
  const toolOutput = TOOL_RESULT_KINDS.includes(value.type);
  const evidence = value.kind === 'tool result';
  return Object.fromEntries(Object.entries(value).filter(([key]) => !(toolOutput && key === 'chunk_id')).map(([key, item]) => {
    if ((toolOutput && ['output', 'content'].includes(key)) || (evidence && ['content', 'preview'].includes(key))) {
      if (Array.isArray(item)) return [key, item.map(part => part && typeof part === 'object' ? { ...part, ...(typeof part.text === 'string' ? { text: stripChunkHeader(part.text) } : {}) } : part)];
      return [key, stripChunkHeader(item)];
    }
    return [key, omitToolChunkIds(item)];
  }));
}

// --- native tools ------------------------------------------------------------------

// Tools that work on files inside the agent: no program starts, so a sandbox
// has no process to see for them. Claude Code's, Codex's apply_patch, and OpenCode's native file tools.
const FILE_TOOLS = { Read: 'read', NotebookRead: 'read', Write: 'wrote', Edit: 'wrote', MultiEdit: 'wrote', NotebookEdit: 'wrote',
  apply_patch: 'wrote', Glob: 'listed', LS: 'listed', Grep: 'listed',
  read: 'read', write: 'wrote', edit: 'wrote', patch: 'wrote', glob: 'listed', list: 'listed', grep: 'listed' };
// Others that run inside the agent too; so does every MCP tool (mcp__server__tool).
const AGENT_TOOLS = new Set(['TodoWrite', 'TodoRead', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'Skill', 'ToolSearch', 'AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode',
  'update_plan', 'view_image', 'web_search',
  'webfetch', 'websearch', 'task', 'todowrite', 'todoread']);

function toolArgs(argsRaw) {
  if (argsRaw && typeof argsRaw === 'object' && !Array.isArray(argsRaw)) return argsRaw;
  try { const parsed = JSON.parse(String(argsRaw ?? '')); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null; } catch { return null; }
}

/** How a tool call runs: 'file' (a native file tool) and 'agent' start no
 * program; anything else is a 'command' the sandbox can be expected to see. */
export function callKind(name) {
  return Object.hasOwn(FILE_TOOLS, name) ? 'file' : AGENT_TOOLS.has(name) || String(name ?? '').startsWith('mcp__') ? 'agent' : 'command';
}

/** The file a native file tool worked on, stated by its arguments rather than
 * read out of a command line; null for any other tool. */
export function nativeFileOperation(name, argsRaw) {
  if (!Object.hasOwn(FILE_TOOLS, name)) return null;
  const args = toolArgs(argsRaw) ?? {};
  const path = [args.file_path, args.filePath, args.absolute_path, args.dir_path, args.notebook_path, args.path].find((value) => typeof value === 'string' && value);
  const lower = name.toLowerCase();
  // A search that prints matching lines puts file contents in context.
  const op = lower === 'grep' && args.output_mode === 'content' ? 'read' : FILE_TOOLS[name];
  const pattern = typeof args.pattern === 'string' ? args.pattern : null;
  if (!path && !pattern) return null;
  const range = lower === 'read' && Number.isFinite(args.offset) ? `, from line ${args.offset}` : '';
  return { op, path: path ?? '.',
    text: lower === 'grep' ? `"${pattern ?? ''}" in ${path ?? '.'}` : lower === 'glob' ? `${pattern ?? '*'}${path ? ` in ${path}` : ''}` : `${path}${range}` };
}

// OpenCode's shell tool (packages/core/src/shell/result.ts) returns the
// command's output as one text part and, when the command failed, a second
// part of its own: `Exit code: N`, `Exit code: 143 (SIGTERM)`, `Exit code:
// unknown`, or a timeout notice ending in that line. A command that printed
// nothing and exited 0 is the single text `(no output, exit code 0)`. Only a
// separate last part is read, so the command's own output can't fake it.
const OPENCODE_EXIT_PART = /(?:^|\n)Exit code: (-?\d+(?: \([A-Z0-9]+\))?|unknown)$/;
const OPENCODE_TIMEOUT_PART = /^Command timed out(?: after [\d.]+ seconds)?\. /;

/** `{ exitCode, failed }` from an OpenCode shell result, or null. */
function opencodeShellResult(output) {
  if (output === '(no output, exit code 0)') return { exitCode: 0, failed: false };
  if (!Array.isArray(output) || output.length < 2) return null;
  if (!output.every((part) => part?.type === 'text' && typeof part.text === 'string')) return null;
  const last = output.at(-1).text.replace(/\r\n/g, '\n').replace(/\n+$/, '');
  const match = OPENCODE_EXIT_PART.exec(last);
  if (!match) return null;
  // The notice is the whole part: `Exit code: N` alone, or after a timeout line.
  if (last.includes('\n') && !OPENCODE_TIMEOUT_PART.test(last)) return null;
  const code = match[1] === 'unknown' ? null : Number.parseInt(match[1], 10);
  return { exitCode: code, failed: code !== 0 };
}
