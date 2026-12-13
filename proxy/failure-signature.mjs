/**
 * Failure signatures: collapse repeat failures ("ENOENT /work/a/x.js",
 * "ENOENT /work/b/x.js") into one cluster, Splunk `cluster`-style.
 * Deliberately conservative (under-clusters): volatile parts only --
 * absolute directory prefixes, hex/uuids, bare numbers, quoted temp
 * names -- are normalized; the failing program, error name and file
 * basename survive, so distinct failures stay distinct.
 */
import { createHash } from 'node:crypto';

const ERRORISH = /error|failed|failure|exception|traceback|not found|no such|denied|enoent|eacces|eperm|econn|timeout|timed out|exit(?:ed)? (?:with )?code|panic|fatal|cannot|unable|invalid|syntaxerror|typeerror|referenceerror/i;

const RUNNER_HEADER = /^(wall time:|process exited with code|process running with session|chunk id:|output:$|exit code:? -?\d+$|total output lines: \d+$)/i;

// A Python traceback opens with this header and names what went wrong only on
// its last line ("KeyError: 'user'"), after the stack frames. The header itself
// is the same for every Python failure, so it can't be the signature.
const PY_TRACEBACK = /^traceback \(most recent call last\):$/i;
// Python prints one of these between two tracebacks when the first exception
// led to the second; the one that ended the program is the last in the chain.
const PY_CHAINED = /^(during handling of the above exception, another exception occurred:|the above exception was the direct cause of the following exception:)$/i;

const indentOf = (line) => /^[ \t]*/.exec(line)[0].length;

// The exception line of the first traceback in `text` (following chained
// exceptions to the one that was raised last), or '' when there is none. The
// frames are indented under the header; the exception line is not.
function pythonException(text) {
  const raw = String(text ?? '').split('\n').map((line) => line.replace(/\s+$/, ''));
  let exception = '';
  for (let i = 0; i < raw.length; i++) {
    if (!PY_TRACEBACK.test(raw[i].trim())) continue;
    const header = indentOf(raw[i]);
    let end = i + 1;
    while (end < raw.length && (!raw[end].trim() || indentOf(raw[end]) > header)) end++;
    if (end >= raw.length || PY_TRACEBACK.test(raw[end].trim())) return exception;
    exception = raw[end].trim();
    let next = end + 1;
    while (next < raw.length && !raw[next].trim()) next++;
    if (next >= raw.length || !PY_CHAINED.test(raw[next].trim())) return exception;
    i = next;
  }
  return exception;
}

// Gemini CLI's shell result is `Output: <command output>` followed by its own
// lines (`Exit Code: N`, `Signal:`, `Background PIDs:`, `Process Group PGID:`).
// Neither the label nor those lines are the error.
const GEMINI_RUNNER_LINE = /^(exit code: -?\d+|signal: \S+|background pids: .+|process group pgid: \d+)$/i;

function pickLine(text) {
  text = String(text ?? '').replace(/^Output: /, '');
  const exception = pythonException(text);
  if (exception) return exception;
  const all = String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  // The runner's header ("Process exited with code 1") would cluster every
  // failure of a tool together; the output below it is the real signature.
  const lines = all.filter((line) => !RUNNER_HEADER.test(line) && !GEMINI_RUNNER_LINE.test(line));
  const pool = lines.length ? lines : all;
  if (!pool.length) return '';
  return pool.find((line) => ERRORISH.test(line)) ?? pool[0];
}

export function normalizeErrorLine(text) {
  let line = pickLine(text).toLowerCase();
  line = line
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
    // Absolute paths (POSIX, Windows drive, and UNC): keep only the basename.
    .replace(/(?:\/[\w.@+~-]+){2,}\/([\w.@+~-]+)/g, '<dir>/$1')
    .replace(/[a-z]:(?:\\[\w.@+~-]+)+\\([\w.@+~-]+)/gi, '<dir>/$1')
    .replace(/\\\\[\w.-]+\\[\w.$+-]+(?:\\[\w.@+~-]+)*\\([\w.@+~-]+)/g, '<dir>/$1')
    .replace(/(?:\/tmp|\/var\/tmp)\/(?:tmp[._-]?[a-z0-9]{4,}|raytrace-[a-z0-9_-]+)\b/gi, '<dir>/<tmp>')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?z?)?\b/g, '<date>')
    .replace(/\b\d+(?:\.\d+)?\s*(ms|s|sec|seconds|bytes|kb|mb|gb)\b/g, '<n>$1')
    .replace(/:\d+(?::\d+)?\b/g, ':<n>') // file:line:col
    .replace(/([\w.-]+\.(?:[cm]?[jt]sx?|cs|vb|fs|cpp|cc|c|h|hpp|java|kt|py|rs|go))\(\d+,\d+\)/gi, '$1(<n>,<n>)') // file.ts(line,col)
    .replace(/\bpid[:= ]\s*\d+\b/gi, 'pid=<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  return line;
}

/**
 * The cluster for one failure. `signature` is stable across runs of the
 * same failure; `label` is the human line shown for the cluster.
 * Returns null when there is no error text to sign.
 */
export function failureSignature({ errorText, exitCode = null, toolName = null } = {}) {
  const label = normalizeErrorLine(errorText);
  if (!label && exitCode == null) return null;
  const shown = exitCode != null && !/exit/.test(label) ? `exit ${String(exitCode)} · ${label}`.slice(0, 240) : (label || `exit ${String(exitCode)}`);
  const signature = createHash('sha256')
    .update(JSON.stringify([toolName ?? '', exitCode ?? '', label]))
    .digest('hex').slice(0, 16);
  return { signature, label: shown };
}
