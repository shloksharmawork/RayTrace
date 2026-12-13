#!/usr/bin/env node
// The `raytrace` command. Each subcommand lives in src/commands.mjs.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { closestCommand } from '../src/command-suggestion.mjs';

// A downstream reader such as head may finish while stdout is still draining.
process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

const HELP = `RayTrace: see what your coding agent did.

Usage: raytrace <command>

On this machine:
  raytrace setup [--yes] [--no-claude-code] [--no-start] [--openrouter-key <key>]
                                            first-time settings: adds the Claude Code hook
                                            (--no-claude-code: don't), saves your settings, then
                                            starts RayTrace (--no-start: don't; --yes: no prompts;
                                            --openrouter-key turns on local summaries)
  raytrace start | stop | status            the local proxy and dashboard process
  raytrace open                             open the local dashboard and sign the browser in
  raytrace doctor [--json]                  what this machine has and lacks
  raytrace uninstall [--purge] [--yes]      stop RayTrace and remove the Claude Code hook; --purge
                                            also deletes the local sandbox VM and ~/.raytrace
  raytrace --version | -v                   print the installed version (a newer published one is
                                            noted on each command; RAYTRACE_NO_UPDATE_CHECK=1: don't)

Get started in the cloud:
  1. raytrace auth login             sign in, or create your account, in the browser
  2. raytrace sandbox create         from a Git repository: upload it to a new sandbox
  3. raytrace connect <sandbox-id> --claude
                                     a terminal in it, with Claude Code running (or --codex)

Authentication:
  raytrace auth login|status|logout         your RayTrace sign-in
  raytrace --code <code>                    redeem an invite/credit code (signed in first)

Models and spend:
  raytrace models [--json]                  RayTrace's models with billed prices (10% fee included)
  raytrace usage [--days 30] [--scope team|me] [--json]
                                            compute and model spend from your credit; inside a
                                            sandbox on RayTrace's models: its spend against its cap

Sandboxes (cloud or --local):
  raytrace sandbox create [--local] [--name <name>] [--size small|medium|large]
      [--env-profile <name>] [--connect [--repo owner/name]] [--yes]
      [--model <id> [--model-policy pinned|catalog] [--max-model-spend 25|none]]
                                            create a sandbox from the current Git repository
                                            (--model: its agents run on RayTrace's models, billed
                                            to your credit, instead of your own sign-in)
  raytrace sandbox create --from-master <master> [--empty] [--name <name>]
      [--size small|medium|large] [--env-profile <name>] [--connect [--repo owner/name]]
                                            create a cloud sandbox from a published org master
  raytrace sandbox create --from <parent-id> [--local] [--name <name>]
      [--size small|medium|large] [--empty] [--inherit <scopes>]
      [--inherit-git none|read|write] [--env-profile <name>] [--parent-turn <trace-id>]
      [--model <id>|none] [--model-policy pinned|catalog] [--max-model-spend 25|none]
                                            create a child sandbox from a parent (--inherit is an
                                            exact comma-separated set: workspace, env, secrets,
                                            auth, or none; defaults to workspace,env)
  raytrace connect [id] [--local] [--claude|--codex|--gemini|--opencode|--hermes]
                                            open a shell (alias: raytrace sandbox shell [id]);
                                            --claude, --codex, --gemini, --opencode, or --hermes launches that agent
  raytrace sandbox list [--local]           list live sandboxes with status, master, env & lineage
  raytrace sandbox start [id] [--size small|medium|large]
                                            start a stopped or archived sandbox (optionally resize)
  raytrace sandbox stop [id]                stop a running sandbox while keeping its files
  raytrace sandbox keep-alive [id]          pause cloud idle auto-stop for 60 minutes
  raytrace sandbox destroy [id] [--yes] [--keep-traces | --delete-logs | --keep-logs]
                                            delete a sandbox (cloud: --keep-traces on paid plans;
                                            local: --keep-logs archives logs to ~/.raytrace/archive)
  raytrace sandbox repos [id] [--add owner/name[:read|write] ...] [--remove owner/name ...] [--connect]
                                            view or update attached GitHub repositories (cloud)
  raytrace sandbox env-profile [id] [<profile> | --detach]
                                            view, attach, or detach an Env Profile (cloud)
  raytrace sandbox model [id] [<model-id> | none] [--model-policy pinned|catalog] [--max-model-spend 25|none]
                                            show or change the models a cloud sandbox runs on
                                            (none: back to your own sign-in)
  raytrace sandbox usage [id] [--json]      compute and model spend, cap use, and its branch tree
                                            with each branch's model and latest test result
  raytrace sandbox files <name> [--restrict <path>] [--report <path>] [--clear <path>]
                                            view or update file guardrails on a local sandbox

Master sandboxes (cloud, org-scoped /opt/env snapshots):
  raytrace master list                      list org masters, versions, rebuild alerts & storage
  raytrace master inspect <id-or-name>      show snapshot history, packages, setup script & sandbox
  raytrace master create <name> [--size small|medium|large] [--description <text>]
      [--default-env-profile <profile>] [--setup-script <script>]
                                            create a master and start its setup sandbox
  raytrace master publish <id-or-name> [--no-wait]
                                            scan /opt/env, snapshot, back up, and promote version
  raytrace master update <id-or-name> [--description <text>]
      [--default-env-profile <profile> | --clear-default-env-profile] [--setup-script <script>]
                                            update master metadata or defaults
  raytrace master rollback <id-or-name> <version>
                                            switch active version to an earlier ready snapshot
  raytrace master delete <id-or-name> [--yes]
                                            delete a master and its setup sandbox

Env profiles (cloud, encrypted at rest, injected at exec time only):
  raytrace env-profile list                 list usable env profiles (key names only)
  raytrace env-profile create <name> [--from-file <path>] [--var KEY=VALUE ...]
      [--description <text>] [--admin-only] create an encrypted env profile
  raytrace env-profile update <id-or-name> [--set KEY=VALUE ...] [--unset KEY ...]
      [--from-file <path>] [--description <text>] [--admin-only | --member-usable]
                                            rotate keys, add/remove vars, or update metadata
  raytrace env-profile delete <id-or-name> [--yes]
                                            delete a profile and detach it from sandboxes

Use from your editor's agent (VS Code, Cursor, Claude Code, Codex, any MCP client):
  raytrace mcp                              MCP server on stdio (npx -y @raytrace-cli/cli@latest mcp)
  raytrace codex [args...]                  launch Codex routed through your local RayTrace proxy
  raytrace hermes [args...]                 launch Hermes Agent routed through your local RayTrace proxy

Traces, sharing & PR reports:
  raytrace traces [--sandbox <name|id>] [--limit <n>] [--json]
                                            list recorded local trace IDs with model, calls, failures & cost
  raytrace search [query...] [--sandbox <name|id>] [--signatures] [--from <date>] [--to <date>]
      [--limit <n>] [--offset <n>] [--json]
                                            search recorded events offline (outcome:failed, exit:>=1, file:, | stats)
  raytrace upload logs [--sandbox <name>] [--dry-run] [--yes]
                                            upload a local sandbox's evidence to https://app.raytracer.si
  raytrace upload status                    show cloud evidence storage usage
  raytrace export <trace-id> [--format markdown|json|html|otlp] [--output <file>]
                                            export a recorded trace to Markdown, JSON, HTML or OTLP/JSON
  raytrace export --dataset [<trace-id>] [--since <date>] [--provider <name>] [--output <file.jsonl>]
  raytrace eval export [--since <date>] [--provider <name>] [--output <file.jsonl>] [--card]
                                            write labelled steps as JSONL, with a dataset card
  raytrace eval run [--since <date>] [--provider <name>] [--by provider|model] [--json]
                                            score runs: claim accuracy, false-claim rate, unsafe rate
                                            export labeled tool-call dataset as JSONL
  raytrace share <trace-id> [--fork]        create a time-limited cloud share link
  raytrace share --list | --revoke <id>     list or revoke active share links
  raytrace report <trace-id> [--pr <number>] [--sandbox <rtp-id>] [--link] [--dry-run]
                                            generate or post a redacted PR summary via gh

File access policy (.raytrace/files.yaml):
  raytrace policy init [--force] [--path <file>]
                                            create a starter .raytrace/files.yaml policy
  raytrace policy validate [--policy <file>] [--json]
                                            validate the active policy and show its settings
  raytrace policy check <path> [--op read|write|delete|execute|access] [--policy <file>] [--json]
                                            test a path against the active file access policy

AI features in the dashboard (summaries, recaps, Chain of thought), on your own key:
  raytrace key                              which keys are set
  raytrace key openrouter [--remove]        set or remove your OpenRouter key
  raytrace key typesafe [--remove]          set or remove your TypeSafe (Jev) key
  raytrace key local --url <url> --model <model> [--api-key <key>] [--remove]
                                            set or remove a local OpenAI-compatible model for step summaries

Your sign-in stays on this machine; raytrace auth logout removes it.`;

const SANDBOX_HELP = [
  'Usage: raytrace sandbox <command>',
  ...HELP.split('\n').filter((line) => line.startsWith('  raytrace sandbox ')),
  '  raytrace sandbox shell [id]',
].join('\n');

function unknownCommand(input, names, scope = '') {
  const suggestion = closestCommand(input, names);
  const prefix = scope ? `${scope} ` : '';
  return `Unknown ${prefix}command: ${input}.`
    + (suggestion ? ` Did you mean: raytrace ${prefix}${suggestion}?` : '')
    + '\nRun raytrace help for all commands.';
}

/** Rejects unexpected positional arguments after a scoped subcommand's operands. */
function rejectExtraOperands(scope, sub, positionals, maxOperands, usage) {
  const extraOperands = positionals.slice(1 + maxOperands);
  if (!extraOperands.length) return;
  console.error(`raytrace ${scope} ${sub}: unexpected argument: ${extraOperands.join(' ')}\n\n${usage}`);
  process.exit(2);
}

/** Flushes buffered piped stdout before exiting so large outputs are never truncated. */
async function exitAfterOutput(code = 0) {
  if (process.stdout.writable && !process.stdout.writableEnded) {
    await new Promise((resolve) => process.stdout.write('', resolve));
  }
  process.exit(code);
}

// The recorder stores everything in node:sqlite and searches it with SQLite's FTS5,
// which Node.js builds in from 22.16 (22.13-22.15 and 23.x ship node:sqlite without it,
// and every evidence database then fails with "no such module: fts5").
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 16) || major === 23) {
  console.error(`RayTrace needs Node.js 22.16 or newer (or 24+); this is ${process.version}.`);
  process.exit(1);
}

const [command, ...rest] = process.argv.slice(2);

// The hook runs on every Claude Code tool call: dispatch it before anything else.
if (command === 'hook') {
  const { hook } = await import('../src/commands.mjs');
  await hook(rest[0]);
  process.exit(0);
}

if (command === '--version' || command === '-v') {
  console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  process.exit(0);
}
// `raytrace mcp`: stdout belongs to the MCP protocol, so nothing else may run first.
if (command === 'mcp') {
  if (rest.length) { console.error('Usage: raytrace mcp'); process.exit(2); }
  const { serve } = await import('../src/mcp.mjs');
  await serve();
  // Win32: fall through and drain (dispatch below skips 'mcp') — exiting
  // here with handles still closing aborts in libuv (UV_HANDLE_CLOSING).
  if (process.platform !== 'win32') process.exit(0);
}

// A newer published version: one line on stderr, from what the registry last said (src/update-check.mjs).
{
  const { checkForUpdate } = await import('../src/update-check.mjs');
  checkForUpdate(command);
}

if (!command || command === 'help' || command === '--help' || command === '-h') { console.log(HELP); process.exit(0); }

// `raytrace --code <code>` (also `raytrace code <code>`): redeem a beta code.
if (command === '--code' || command.startsWith('--code=') || command === 'code') {
  const beta = await import('../src/beta.mjs');
  const code = command.startsWith('--code=') ? command.slice('--code='.length) : rest[0];
  const extra = command.startsWith('--code=') ? rest.length : rest.length - 1;
  if (!code || extra !== 0) { console.error('Usage: raytrace --code <code>'); process.exit(2); }
  try { await beta.redeemBetaCode(code); process.exit(0); }
  catch (error) { console.error(`raytrace --code: ${error.message}`); process.exit(1); }
}

const commands = await import('../src/commands.mjs');

// `codex` / `hermes` pass everything after them straight to their launcher.
if (command === 'codex') { await commands.codex(rest); process.exit(); }
if (command === 'hermes') { await commands.hermes(rest); process.exit(); }

if (command === 'auth') {
  const auth = await import('../src/auth.mjs');
  const sub = rest[0];
  const action = { login: auth.loginCommand, status: auth.status, logout: auth.logout }[sub];
  if (!action || rest.length !== 1) { console.error(`Usage: raytrace auth login | status | logout`); process.exit(2); }
  try { await action(); process.exit(0); }
  catch (error) { console.error(`raytrace auth ${sub}: ${error.message}`); process.exit(1); }
}

// `raytrace connect <id>`: the sandbox's terminal, by the id the dashboard shows.
if (command === 'connect') {
  const agents = ['claude', 'codex', 'gemini', 'opencode', 'hermes'].filter((agent) => rest.includes(`--${agent}`));
  const flags = { local: rest.includes('--local'), agent: agents[0] };
  const args = rest.filter((arg) => !['--local', '--claude', '--codex', '--gemini', '--opencode', '--hermes'].includes(arg));
  if (args.length > 1 || args[0]?.startsWith('-') || agents.length > 1) { console.error('Usage: raytrace connect [sandbox-id or local name] [--local] [--claude | --codex | --gemini | --opencode | --hermes]'); process.exit(2); }
  const sandbox = await import('../src/sandbox.mjs');
  try { await sandbox.shell(args[0], flags); process.exit(0); }
  catch (error) { console.error(`raytrace connect: ${error.message}`); process.exit(1); }
}

// `raytrace key [openrouter|typesafe|local]`: the keys/models the dashboard's AI features use.
if (command === 'key') {
  const USAGE = 'Usage: raytrace key <openrouter|typesafe|local> [--url <url>] [--model <model>] [--api-key <key>] [--remove]';
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: {
        remove: { type: 'boolean', default: false },
        url: { type: 'string' },
        model: { type: 'string' },
        'api-key': { type: 'string' },
      },
    });
  } catch {
    console.error(USAGE);
    process.exit(2);
  }
  const { values, positionals } = parsed;
  if (values.remove && !positionals.length) { console.error(USAGE); process.exit(2); }
  if (positionals.length > 1) { console.error(USAGE); process.exit(2); }
  if (positionals[0] !== 'local' && (values.url || values.model || values['api-key'])) {
    console.error(USAGE);
    process.exit(2);
  }
  const { keyCommand } = await import('../src/commands.mjs');
  try { await keyCommand(positionals[0], values); process.exit(0); }
  catch (error) { console.error(`raytrace key: ${error.message}`); process.exit(1); }
}

// `raytrace models` and `raytrace usage`: RayTrace's models and what you spend (src/models.mjs).
if (command === 'models' || command === 'usage') {
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: false, options: command === 'models'
      ? { json: { type: 'boolean' } }
      : { json: { type: 'boolean' }, days: { type: 'string' }, scope: { type: 'string' } } });
  } catch (error) { console.error(`${error.message}\n\nRun \`raytrace help\` for usage.`); process.exit(2); }
  const models = await import('../src/models.mjs');
  try { await (command === 'models' ? models.modelsCommand(parsed.values) : models.usageCommand(parsed.values)); process.exit(0); }
  catch (error) { console.error(`raytrace ${command}: ${error.message}`); process.exit(error?.exitCode || 1); }
}

if (command === 'sandbox') {
  const sandbox = await import('../src/sandbox.mjs');
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      yes: { type: 'boolean', short: 'y' },
      name: { type: 'string' },
      size: { type: 'string' },
      local: { type: 'boolean' },
      'delete-logs': { type: 'boolean' },
      'keep-logs': { type: 'boolean' },
      'keep-traces': { type: 'boolean' },
      restrict: { type: 'string', multiple: true },
      report: { type: 'string', multiple: true },
      clear: { type: 'string', multiple: true },
      connect: { type: 'boolean' },
      repo: { type: 'string' },
      add: { type: 'string', multiple: true },
      remove: { type: 'string', multiple: true },
      'env-profile': { type: 'string' },
      detach: { type: 'boolean' },
      'from-master': { type: 'string' },
      from: { type: 'string' },
      empty: { type: 'boolean' },
      inherit: { type: 'string' },
      'inherit-git': { type: 'string' },
      'parent-turn': { type: 'string' },
      model: { type: 'string' },
      'model-policy': { type: 'string' },
      'max-model-spend': { type: 'string' },
      agent: { type: 'string' },
      json: { type: 'boolean' },
    } });
  } catch (error) { console.error(`${error.message}\n\nRun \`raytrace help\` for usage.`); process.exit(2); }
  const [sub, id, extraArg] = parsed.positionals;
  if (sub === 'destroy' && parsed.values['delete-logs'] && parsed.values['keep-logs']) {
    console.error('raytrace sandbox destroy: Pick one: --delete-logs or --keep-logs.'); process.exit(2);
  }
  const actions = {
    create: () => sandbox.create(parsed.values),
    list: () => sandbox.list(parsed.values),
    shell: () => sandbox.shell(id, parsed.values),
    start: () => sandbox.start(id, parsed.values),
    stop: () => sandbox.stop(id, parsed.values),
    'keep-alive': () => sandbox.keepAlive(id, parsed.values),
    destroy: () => sandbox.destroy(id, parsed.values),
    files: () => sandbox.files(id, parsed.values),
    repos: () => sandbox.repos(id, parsed.values),
    'env-profile': () => sandbox.envProfile(id, extraArg, parsed.values),
    model: async () => {
      // `sandbox model claude-sonnet` names a model, not a sandbox: then the only sandbox is meant.
      const [sid, modelArg] = id && !id.startsWith('rtp-') && extraArg === undefined ? [undefined, id] : [id, extraArg];
      return (await import('../src/models.mjs')).sandboxModel(await sandbox.pickId(sid), modelArg, parsed.values);
    },
    usage: async () => (await import('../src/models.mjs')).sandboxUsage(await sandbox.pickId(id), parsed.values),
  };
  const action = Object.hasOwn(actions, sub) ? actions[sub] : null;
  if (!sub) { console.error(SANDBOX_HELP); process.exit(2); }
  if (!action) { console.error(unknownCommand(sub, Object.keys(actions), 'sandbox')); process.exit(2); }
  // Each subcommand takes at most this many operands after its name. Without the check,
  // `sandbox destroy a b --yes` destroyed `a` and silently ignored `b`.
  const maxOperands = { create: 0, list: 0, 'env-profile': 2, model: 2 }[sub] ?? 1;
  rejectExtraOperands('sandbox', sub, parsed.positionals, maxOperands, SANDBOX_HELP);
  // On win32, drain instead of process.exit (see guard below); elsewhere
  // keep the explicit exit every other branch in this file uses.
  try { await action(); if (process.platform !== 'win32') process.exit(0); }
  catch (error) {
    console.error(`raytrace sandbox ${sub}: ${error.message}`);
    if (process.platform === 'win32') process.exitCode = error?.exitCode || 1;
    else process.exit(error?.exitCode || 1);
  }
}

if (command === 'master') {
  const usage = 'Usage: raytrace master list | inspect <id-or-name> | create <name> [...] | publish <id-or-name> [--no-wait] | update <id-or-name> [...] | rollback <id-or-name> <version> | delete <id-or-name> [--yes]';
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      yes: { type: 'boolean', short: 'y' },
      name: { type: 'string' },
      size: { type: 'string' },
      description: { type: 'string' },
      'default-env-profile': { type: 'string' },
      'clear-default-env-profile': { type: 'boolean' },
      'setup-script': { type: 'string' },
      'no-wait': { type: 'boolean' },
      version: { type: 'string' },
      local: { type: 'boolean' },
    } });
  } catch (error) { console.error(`${error.message}\n\n${usage}`); process.exit(2); }
  if (parsed.values.local) {
    console.error('raytrace master: Master sandboxes require a hosted RayTrace account and apply to cloud sandboxes only; omit --local.');
    process.exit(2);
  }
  const [sub, target, extraArg] = parsed.positionals;
  if (!sub) { console.error(usage); process.exit(2); }
  const masterMod = await import('../src/master.mjs');
  const actions = {
    list: () => masterMod.listMasters(),
    inspect: () => masterMod.inspectMaster(target),
    create: () => masterMod.createMaster(target, parsed.values),
    publish: () => masterMod.publishMaster(target, parsed.values),
    update: () => masterMod.updateMaster(target, parsed.values),
    rollback: () => masterMod.rollbackMaster(target, extraArg, parsed.values),
    delete: () => masterMod.deleteMaster(target, parsed.values),
  };
  const action = Object.hasOwn(actions, sub) ? actions[sub] : null;
  if (!action) { console.error(unknownCommand(sub, Object.keys(actions), 'master')); process.exit(2); }
  rejectExtraOperands('master', sub, parsed.positionals, { list: 0, rollback: 2 }[sub] ?? 1, usage);
  try { await action(); process.exit(0); }
  catch (error) { console.error(`raytrace master ${sub}: ${error.message}`); process.exit(error?.exitCode || 1); }
}

if (command === 'env-profile') {
  const usage = 'Usage: raytrace env-profile list | create <name> [--from-file <path>] [--var KEY=VALUE ...] [--description <text>] [--admin-only] | update <id-or-name> [--set KEY=VALUE ...] [--unset KEY ...] [--from-file <path>] [--description <text>] [--admin-only | --member-usable] | delete <id-or-name> [--yes]';
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      yes: { type: 'boolean', short: 'y' },
      description: { type: 'string' },
      'admin-only': { type: 'boolean' },
      'member-usable': { type: 'boolean' },
      'from-file': { type: 'string' },
      var: { type: 'string', multiple: true },
      set: { type: 'string', multiple: true },
      unset: { type: 'string', multiple: true },
      local: { type: 'boolean' },
    } });
  } catch (error) { console.error(`${error.message}\n\n${usage}`); process.exit(2); }
  if (parsed.values.local) {
    console.error('raytrace env-profile: Env profiles require a hosted RayTrace account and apply to cloud sandboxes only; omit --local.');
    process.exit(2);
  }
  const [sub, target] = parsed.positionals;
  if (!sub) { console.error(usage); process.exit(2); }
  const envMod = await import('../src/env-profile.mjs');
  const actions = {
    list: () => envMod.listEnvProfiles(),
    create: () => envMod.createEnvProfile(target, parsed.values),
    update: () => envMod.updateEnvProfile(target, parsed.values),
    delete: () => envMod.deleteEnvProfile(target, parsed.values),
  };
  const action = Object.hasOwn(actions, sub) ? actions[sub] : null;
  if (!action) { console.error(unknownCommand(sub, Object.keys(actions), 'env-profile')); process.exit(2); }
  rejectExtraOperands('env-profile', sub, parsed.positionals, sub === 'list' ? 0 : 1, usage);
  try { await action(); process.exit(0); }
  catch (error) { console.error(`raytrace env-profile ${sub}: ${error.message}`); process.exit(error?.exitCode || 1); }
}

if (command === 'upload') {
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      yes: { type: 'boolean', short: 'y' },
      sandbox: { type: 'string' },
      'dry-run': { type: 'boolean' },
    } });
  } catch (error) { console.error(`${error.message}\n\nUsage: raytrace upload logs [--sandbox <name>] [--dry-run] [--yes] | raytrace upload status`); process.exit(2); }
  const [sub, ...extra] = parsed.positionals;
  if (extra.length || (sub !== 'logs' && sub !== 'status')) {
    console.error('Usage: raytrace upload logs [--sandbox <name>] [--dry-run] [--yes] | raytrace upload status');
    process.exit(2);
  }
  const upload = await import('../src/upload.mjs');
  try {
    if (sub === 'status') await upload.uploadStatus();
    else await upload.uploadLogs({ sandbox: parsed.values.sandbox, yes: parsed.values.yes, dryRun: parsed.values['dry-run'] });
    process.exit(0);
  } catch (error) { console.error(`raytrace upload ${sub}: ${error.message}`); process.exit(1); }
}

if (command === 'export') {
  const exportUsage = 'Usage: raytrace export <trace-id> [--format json|markdown|html|otlp] [--output <file>]\n'
    + '       raytrace export --dataset [<trace-id>] [--since <date>] [--provider <name>] [--agent <name>] [--output <file.jsonl>]';
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      dataset: { type: 'boolean' },
      since: { type: 'string' },
      provider: { type: 'string' },
      agent: { type: 'string' },
      format: { type: 'string' },
      output: { type: 'string' },
    } });
  } catch (error) {
    console.error(`${error.message}\n\n${exportUsage}`);
    process.exit(2);
  }
  const [traceId, ...extra] = parsed.positionals;
  if (extra.length > 0) {
    console.error(exportUsage);
    process.exit(2);
  }
  if (parsed.values.output !== undefined && !parsed.values.output.trim()) {
    console.error('Invalid --output path: value must not be empty.');
    process.exit(2);
  }
  if (parsed.values.dataset) {
    if (parsed.values.format && String(parsed.values.format).toLowerCase() !== 'jsonl') {
      console.error('Invalid --format with --dataset: dataset export only supports JSONL.');
      process.exit(2);
    }
    const { exportDatasetCommand } = await import('../src/dataset-export.mjs');
    try {
      await exportDatasetCommand({
        traceId: traceId ?? null,
        since: parsed.values.since ?? null,
        provider: parsed.values.provider ?? null,
        agent: parsed.values.agent ?? null,
        output: parsed.values.output ?? null,
      });
      await exitAfterOutput(0);
    } catch (error) {
      console.error(`raytrace export: ${error.message}`);
      process.exit(1);
    }
  }
  if (parsed.values.since || parsed.values.provider || parsed.values.agent) {
    console.error('--since, --provider and --agent require --dataset.');
    process.exit(2);
  }
  if (!traceId) {
    console.error(exportUsage);
    process.exit(2);
  }
  const format = String(parsed.values.format ?? 'markdown').toLowerCase();
  if (!['markdown', 'json', 'html', 'otlp'].includes(format)) {
    console.error(`Invalid format: ${parsed.values.format}. Expected 'markdown', 'json', 'html' or 'otlp'.`);
    process.exit(2);
  }
  const { exportCommand } = await import('../src/export.mjs');
  try {
    await exportCommand(traceId, { format, output: parsed.values.output });
    await exitAfterOutput(0);
  } catch (error) {
    console.error(`raytrace export: ${error.message}`);
    process.exit(1);
  }
}

if (command === 'share') {
  const usage = 'Usage: raytrace share <trace-id> [--sandbox <id>] [--fork] | raytrace share --list | raytrace share --revoke <id>';
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      list: { type: 'boolean', short: 'l' },
      revoke: { type: 'string' },
      sandbox: { type: 'string' },
      fork: { type: 'boolean' },
    } });
  } catch (error) {
    console.error(`${error.message}\n\n${usage}`);
    process.exit(2);
  }
  const [sub, ...extra] = parsed.positionals;
  const listing = parsed.values.list || sub === 'list';
  const revoking = parsed.values.revoke !== undefined || sub === 'revoke';
  const shareId = parsed.values.revoke ?? extra[0];
  const creationFlags = parsed.values.sandbox !== undefined || parsed.values.fork !== undefined;
  if ((listing && (revoking || creationFlags || parsed.positionals.length !== (sub === 'list' ? 1 : 0)))
      || (revoking && (creationFlags || !shareId || (parsed.values.revoke !== undefined
        ? parsed.positionals.length !== 0 : extra.length !== 1)))
      || (!listing && !revoking && (!sub || extra.length))) {
    console.error(usage); process.exit(2);
  }
  const share = await import('../src/share.mjs');
  try {
    if (listing) {
      await share.listShares();
      process.exit(0);
    }
    if (revoking) {
      await share.revokeShare(shareId);
      process.exit(0);
    }
    await share.sharePrompt(sub, { sandboxId: parsed.values.sandbox, allowFork: parsed.values.fork });
    process.exit(0);
  } catch (error) {
    console.error(`raytrace share: ${error.message}`);
    process.exit(1);
  }
}

if (command === 'report') {
  const usage = 'Usage: raytrace report <trace-id> [--pr <number>] [--sandbox <rtp-id>] [--link] [--dry-run]';
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      pr: { type: 'string' },
      sandbox: { type: 'string' },
      link: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    } });
  } catch (error) { console.error(`${error.message}\n\n${usage}`); process.exit(2); }
  const [traceId, ...extra] = parsed.positionals;
  if (!traceId || extra.length) { console.error(usage); process.exit(2); }
  const { reportCommand } = await import('../src/report.mjs');
  try {
    await reportCommand(traceId, { pr: parsed.values.pr ?? null, sandbox: parsed.values.sandbox ?? null,
      link: Boolean(parsed.values.link), dryRun: Boolean(parsed.values['dry-run']) });
    await exitAfterOutput(0);
  } catch (error) { console.error(`raytrace report: ${error.message}`); process.exit(1); }
}

if (command === 'eval') {
  const evalUsage = 'Usage: raytrace eval export [--since <date>] [--provider <name>] [--output <file.jsonl>] [--card]\n'
    + '       raytrace eval run [--since <date>] [--provider <name>] [--by provider|model] [--json]';
  const [sub, ...subRest] = rest;
  if (!sub) { console.error(evalUsage); process.exit(2); }
  const evalMod = await import('../src/eval.mjs');
  if (sub === 'export') {
    let parsed;
    try {
      parsed = parseArgs({ args: subRest, strict: true, allowPositionals: false, options: {
        since: { type: 'string' },
        provider: { type: 'string' },
        output: { type: 'string' },
        card: { type: 'boolean' },
      } });
    } catch (error) { console.error(`${error.message}\n\nUsage: raytrace eval export [--since <date>] [--provider <name>] [--output <file.jsonl>] [--card]`); process.exit(2); }
    if (parsed.values.output !== undefined && !parsed.values.output.trim()) {
      console.error('Invalid --output path: value must not be empty.');
      process.exit(2);
    }
    try {
      await evalMod.evalExportCommand({
        since: parsed.values.since ?? null,
        provider: parsed.values.provider ?? null,
        output: parsed.values.output ?? null,
        card: Boolean(parsed.values.card),
      });
      await exitAfterOutput(0);
    } catch (error) {
      console.error(`raytrace eval export: ${error.message}`);
      process.exit(1);
    }
  }
  if (sub === 'run') {
    let parsed;
    try {
      parsed = parseArgs({ args: subRest, strict: true, allowPositionals: false, options: {
        since: { type: 'string' },
        provider: { type: 'string' },
        by: { type: 'string' },
        json: { type: 'boolean' },
      } });
    } catch (error) { console.error(`${error.message}\n\nUsage: raytrace eval run [--since <date>] [--provider <name>] [--by provider|model] [--json]`); process.exit(2); }
    try {
      await evalMod.evalRunCommand({
        since: parsed.values.since ?? null,
        provider: parsed.values.provider ?? null,
        by: parsed.values.by ?? null,
        json: Boolean(parsed.values.json),
      });
      await exitAfterOutput(0);
    } catch (error) {
      console.error(`raytrace eval run: ${error.message}`);
      process.exit(1);
    }
  }
  console.error(unknownCommand(sub, ['export', 'run'], 'eval'));
  process.exit(2);
}

if (command === 'traces') {
  const usage = 'Usage: raytrace traces [--sandbox <name|id>] [--limit <n>] [--json]';
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: false, options: {
      sandbox: { type: 'string' },
      limit: { type: 'string', short: 'n' },
      json: { type: 'boolean' },
    } });
  } catch (error) { console.error(`${error.message}\n\n${usage}`); process.exit(2); }
  const { tracesCommand } = await import('../src/traces.mjs');
  try {
    tracesCommand({ sandbox: parsed.values.sandbox ?? null, limit: parsed.values.limit, json: Boolean(parsed.values.json) });
    await exitAfterOutput(0);
  } catch (error) {
    console.error(`raytrace traces: ${error.message}`);
    process.exit(error?.exitCode === 2 ? 2 : 1);
  }
}

if (command === 'search') {
  const usage = 'Usage: raytrace search [query...] [--sandbox <name|id>] [--signatures] [--from <date|ms>] [--to <date|ms>] [--limit <n>] [--offset <n>] [--json]';
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: {
      sandbox: { type: 'string' },
      signatures: { type: 'boolean' },
      from: { type: 'string' },
      to: { type: 'string' },
      limit: { type: 'string', short: 'n' },
      offset: { type: 'string' },
      json: { type: 'boolean' },
    } });
  } catch (error) { console.error(`${error.message}\n\n${usage}`); process.exit(2); }
  const { searchCommand } = await import('../src/traces.mjs');
  try {
    const result = searchCommand(parsed.positionals.join(' '), {
      sandbox: parsed.values.sandbox ?? null,
      signatures: Boolean(parsed.values.signatures),
      from: parsed.values.from ?? null,
      to: parsed.values.to ?? null,
      limit: parsed.values.limit,
      offset: parsed.values.offset,
      json: Boolean(parsed.values.json),
    });
    await exitAfterOutput(result.error ? 1 : 0);
  } catch (error) {
    console.error(`raytrace search: ${error.message}`);
    process.exit(error?.exitCode === 2 ? 2 : 1);
  }
}

if (command === 'policy') {
  const usage = 'Usage: raytrace policy init [--force] [--path <file>] | validate [--policy <file>] [--json] | check <path> [--op <op>] [--policy <file>] [--json]';
  const [sub, ...subRest] = rest;
  if (!sub) { console.error(usage); process.exit(2); }
  const policyMod = await import('../src/policy.mjs');
  try {
    if (sub === 'init') {
      let parsed;
      try {
        parsed = parseArgs({ args: subRest, strict: true, allowPositionals: false, options: {
          force: { type: 'boolean', short: 'f' },
          path: { type: 'string' },
        } });
      } catch (error) { console.error(`${error.message}\n\nUsage: raytrace policy init [--force] [--path <file>]`); process.exit(2); }
      policyMod.initPolicy({ targetPath: parsed.values.path ?? null, force: Boolean(parsed.values.force) });
      process.exit(0);
    }
    if (sub === 'validate') {
      let parsed;
      try {
        parsed = parseArgs({ args: subRest, strict: true, allowPositionals: false, options: {
          policy: { type: 'string' },
          json: { type: 'boolean' },
        } });
      } catch (error) { console.error(`${error.message}\n\nUsage: raytrace policy validate [--policy <file>] [--json]`); process.exit(2); }
      const result = policyMod.validatePolicy({ policyPath: parsed.values.policy ?? null, json: Boolean(parsed.values.json) });
      await exitAfterOutput(result.valid ? 0 : 1);
    }
    if (sub === 'check') {
      let parsed;
      try {
        parsed = parseArgs({ args: subRest, strict: true, allowPositionals: true, options: {
          op: { type: 'string' },
          policy: { type: 'string' },
          json: { type: 'boolean' },
        } });
      } catch (error) { console.error(`${error.message}\n\nUsage: raytrace policy check <path> [--op read|write|delete|execute|access] [--policy <file>] [--json]`); process.exit(2); }
      const [targetPath, ...extra] = parsed.positionals;
      if (!targetPath || extra.length) {
        console.error('Usage: raytrace policy check <path> [--op read|write|delete|execute|access] [--policy <file>] [--json]');
        process.exit(2);
      }
      policyMod.checkPolicy(targetPath, {
        operation: parsed.values.op ?? null,
        policyPath: parsed.values.policy ?? null,
        json: Boolean(parsed.values.json),
      });
      await exitAfterOutput(0);
    }
    console.error(unknownCommand(sub, ['init', 'validate', 'check'], 'policy'));
    process.exit(2);
  } catch (error) {
    console.error(`raytrace policy ${sub}: ${error.message}`);
    process.exit(error?.exitCode === 2 ? 2 : 1);
  }
}

const commandOptions = {
  setup: {
    yes: { type: 'boolean', short: 'y' },
    'no-claude-code': { type: 'boolean' },
    'no-start': { type: 'boolean' },
    'openrouter-key': { type: 'string' },
  },
  doctor: { json: { type: 'boolean' } },
  uninstall: { purge: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } },
};
const commandUsage = {
  setup: 'Usage: raytrace setup [--yes] [--no-claude-code] [--no-start] [--openrouter-key <key>]',
  doctor: 'Usage: raytrace doctor [--json]',
  uninstall: 'Usage: raytrace uninstall [--purge] [--yes]',
};
// On win32 the sandbox and mcp branches above drain instead of exit()
// (success and failure alike): exiting with fetch handles still closing
// aborts in libuv (UV_HANDLE_CLOSING). On other platforms it exits
// explicitly as before and never reaches here, so reaching here with
// command === 'sandbox' or 'mcp' means a win32 branch above already ran —
// skip the fallthrough dispatch for it.
if (command !== 'sandbox' && command !== 'mcp') {
  let flags;
  try {
    ({ values: flags } = parseArgs({ args: rest, strict: true, options: Object.hasOwn(commandOptions, command) ? commandOptions[command] : {} }));
  } catch (error) { console.error(`${error.message}\n\n${Object.hasOwn(commandUsage, command) ? commandUsage[command] : `Usage: raytrace ${command}`}`); process.exit(2); }

  const actions = {
    setup: () => commands.setup(flags),
    start: () => commands.startCommand(),
    stop: () => commands.stopCommand(),
    status: () => commands.statusCommand(),
    open: () => commands.openCommand(),
    doctor: () => commands.doctor(flags),
    uninstall: () => commands.uninstall(flags),
  };
  const run = Object.hasOwn(actions, command) ? actions[command] : null;

  if (!run) {
    const names = [...Object.keys(actions), 'auth', 'code', 'codex', 'connect', 'env-profile', 'eval', 'export', 'help', 'hermes', 'hook', 'key', 'master', 'mcp', 'policy', 'report', 'sandbox', 'search', 'share', 'traces', 'upload'];
    console.error(unknownCommand(command, names)); process.exit(2);
  }
  try { await run(); }
  catch (error) { console.error(`raytrace ${command}: ${error.message}`); process.exitCode = 1; }
}
