// What the assistant may do, as OpenCode session permission rules.
//
// OpenCode 2.x actions (verified against the server's built-in agents, 2.0.20):
// read, glob, grep, edit (also covers creating files), shell, external_directory
// (any path outside the project), webfetch, websearch, subagent, question.
// Rules are last-match-wins.
//
// Outside the project, OpenCode asks external_directory about the folder
// first (for a read, an edit, or a path in a command), then the tool's own
// action with the file's full path: "edit /Users/a/notes.md". Inside, paths
// are relative. Verified in the 2.0.20 binary (FileAccess.resolve).
//
// Shell: OpenCode splits a command line into its commands and checks each one
// (`ls a && wc -l b; echo x | cat` asks about "ls a", "wc -l b", "echo x",
// "cat"; `$(…)` and backticks are checked on their own too). Redirections
// and flags stay in the command ("echo hi > f.txt"). Verified live, 2.0.20.

import { hideQuotedArrows, hidesCommands, splitCommands } from './shell-words';
import { SCRATCH_DIR } from './scratch';
import { STUDIO_LOOK_TOOLS, STUDIO_TOOL_ACTION, STUDIO_TOOL_NAMES, STUDIO_TOOLS } from './studio-tool';

export type Level = 'allow' | 'ask' | 'deny';

export type AgentPermissions = {
  /** Edit and create files in the book. */
  edit: Level;
  /** Rename or move files (mv). */
  move: Level;
  /** Delete files (rm and friends). */
  delete: Level;
  /** Read files outside the book: other folders on this Mac. */
  outsideRead: Level;
  /** Change or create files outside the book. */
  outsideEdit: Level;
  /** Any other terminal command. */
  shell: Level;
  /** Web search and fetching pages. */
  web: Level;
  /** Change Foreword's settings with its tools (studio-tools.ts): preferences, model, effort, mode, which assistant. */
  settings: Level;
};

export type PermissionRule = { action: string; resource: string; effect: Level };

export const PERMISSION_ITEMS: { key: keyof AgentPermissions; label: string; detail: string }[] = [
  { key: 'edit', label: 'Edit and create files', detail: 'Changes to the book’s files, and new files in it.' },
  { key: 'move', label: 'Rename or move files', detail: 'The mv command.' },
  { key: 'delete', label: 'Delete files', detail: 'rm and similar commands. History keeps a copy.' },
  { key: 'outsideRead', label: 'Read files outside this book', detail: 'Looking in other folders on this Mac.' },
  { key: 'outsideEdit', label: 'Change files outside this book', detail: 'Editing or creating files in other folders on this Mac.' },
  { key: 'shell', label: 'Run other commands', detail: 'Anything else in a terminal. Commands that only look (ls, cat, grep, git status…) always run; building the book is always blocked.' },
  { key: 'web', label: 'Search and read the web', detail: 'Web search and fetching pages.' },
  {
    key: 'settings',
    label: 'Change Foreword’s settings',
    detail: 'Preferences like the text size, and its own model, effort, mode or assistant, when you ask. Looking at them is always fine; these permissions are only yours to change.',
  },
];

export type PresetId = 'ask' | 'edit' | 'readonly';

export const PRESETS: Record<PresetId, { label: string; description: string; permissions: AgentPermissions }> = {
  ask: {
    label: 'Ask first',
    description: 'Asks before every change. You see each edit first.',
    permissions: { edit: 'ask', move: 'ask', delete: 'ask', outsideRead: 'ask', outsideEdit: 'ask', shell: 'ask', web: 'ask', settings: 'ask' },
  },
  edit: {
    label: 'Edit freely',
    description: 'Edits, creates and renames files in the book, and changes Foreword’s settings, without asking; asks for the rest.',
    permissions: { edit: 'allow', move: 'allow', delete: 'ask', outsideRead: 'ask', outsideEdit: 'ask', shell: 'ask', web: 'ask', settings: 'allow' },
  },
  readonly: {
    label: 'Read-only',
    description: 'Reads and answers, never changes anything.',
    permissions: { edit: 'deny', move: 'deny', delete: 'deny', outsideRead: 'deny', outsideEdit: 'deny', shell: 'deny', web: 'ask', settings: 'deny' },
  },
};

export const DEFAULT_PERMISSIONS = PRESETS.ask.permissions;

export function presetOf(p: AgentPermissions): PresetId | 'custom' {
  for (const [id, preset] of Object.entries(PRESETS) as [PresetId, (typeof PRESETS)[PresetId]][]) {
    if ((Object.keys(p) as (keyof AgentPermissions)[]).every((k) => p[k] === preset.permissions[k])) return id;
  }
  return 'custom';
}

const LEVELS: Level[] = ['allow', 'ask', 'deny'];
export function sanitizePermissions(raw: unknown): AgentPermissions | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const out = { ...DEFAULT_PERMISSIONS };
  for (const k of Object.keys(out) as (keyof AgentPermissions)[]) {
    if (LEVELS.includes(r[k] as Level)) out[k] = r[k] as Level;
  }
  // From before there was a settings permission: as for editing files.
  if (!LEVELS.includes(r.settings as Level)) out.settings = out.edit;
  // From before reading and changing outside the book were apart: one setting for both.
  for (const k of ['outsideRead', 'outsideEdit'] as const) if (!LEVELS.includes(r[k] as Level) && LEVELS.includes(r.outside as Level)) out[k] = r.outside as Level;
  return out;
}

/** The preview compiles live, so Typst build commands are always denied, last. */
export const NO_COMPILE_RULES: readonly PermissionRule[] = [
  { action: 'shell', resource: 'typst *', effect: 'deny' },
  { action: 'shell', resource: '*typst compile*', effect: 'deny' },
  { action: 'shell', resource: '*typst c *', effect: 'deny' },
  { action: 'shell', resource: '*typst watch*', effect: 'deny' },
  { action: 'shell', resource: '*typst w *', effect: 'deny' },
  { action: 'shell', resource: '*tinymist*', effect: 'deny' },
  // Book projects get a Makefile for the author; make would build the book too.
  { action: 'shell', resource: 'make', effect: 'deny' },
  { action: 'shell', resource: 'make *', effect: 'deny' },
  { action: 'shell', resource: '* make', effect: 'deny' },
  { action: 'shell', resource: '* make *', effect: 'deny' },
  { action: 'shell', resource: '*;make*', effect: 'deny' },
  { action: 'shell', resource: '*&&make*', effect: 'deny' },
];

/** The book's settings (its command rules) and Claude Code's (its own rules), in the book. */
const PERMISSION_FILES = ['.foreword.json', '*/.foreword.json', '.claude/*', '*/.claude/*'];

/**
 * How the rules name a file in Claude Code's own folder for the book, where it
 * keeps its memory and the tool output it saves to read back:
 * ~/.claude/projects/<the book's path, all but letters and digits a "-">.
 * acp-events.ts names files there this way, so the rules take them as the
 * book's own; every other path outside the book is a full one.
 */
export const CLAUDE_PROJECT = '~/.claude/projects/';

/**
 * Claude Code's working folder for the book at `root`, where a command run in
 * the background leaves its output to read: /private/tmp/claude-<user>/<as
 * above>. Reading there is as reading the book; a change there isn't.
 */
export function claudeOutputFile(root: string, path: string): boolean {
  const name = root.replace(/[^a-zA-Z0-9]/g, '-');
  const folder = name.length <= 200 ? name : `${name.slice(0, 200)}-[0-9a-z]+`;
  return new RegExp(`^(/private)?/tmp/claude-\\d+/${folder}/.`).test(path) && !path.split('/').includes('..');
}

/** A full path in Claude Code's folder for the book at `root`, as the rules name it (null: not in it). */
export function claudeProjectFile(root: string, path: string): string | null {
  // Named as Claude Code names it (claude-agent-sdk 0.3.300): a name over 200 characters is cut there and given a hash.
  const name = root.replace(/[^a-zA-Z0-9]/g, '-');
  const folder = name.length <= 200 ? name : `${name.slice(0, 200)}-[0-9a-z]+`;
  const m = new RegExp(`^/Users/[^/]+/\\.claude/projects/(${folder})(/.*)?$`).exec(path);
  if (!m || path.split('/').includes('..')) return null;
  return `${CLAUDE_PROJECT}${m[1]}${m[2] ?? ''}`;
}

/** Ask, Discuss and Options modes: no file changes and no commands, whatever the settings. */
export const READ_ONLY_RULES: readonly PermissionRule[] = [
  { action: 'edit', resource: '*', effect: 'deny' },
  { action: 'shell', resource: '*', effect: 'deny' },
];

/**
 * Commands that only look (list, read, search, compare) and never need asking:
 * in every mode, like the read and search tools. Each command of a chained
 * line is checked on its own, so `ls; rm x` still asks about `rm x`.
 */
export const LOOK_COMMANDS = [
  'ls', 'pwd', 'cd', 'cat', 'head', 'tail', 'wc', 'file', 'stat', 'du', 'tree', 'which', 'echo', 'printf', 'date', 'basename', 'dirname',
  'realpath', 'diff', 'cmp', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'sort', 'cut', 'tr', 'nl', 'column', 'jq', 'shasum', 'md5', 'true',
  'git status', 'git log', 'git diff', 'git show', 'git blame', 'git ls-files',
] as const;

const lookRules = (): PermissionRule[] =>
  LOOK_COMMANDS.flatMap((c) => [
    { action: 'shell', resource: c, effect: 'allow' },
    { action: 'shell', resource: `${c} *`, effect: 'allow' },
  ]);

/**
 * Forms of those commands that write after all: redirection into a file, find's
 * -delete/-exec, sort -o, --output. They fall back to the shell setting.
 */
const WRITING_FORMS = ['*>*', 'find *-delete*', 'find *-exec*', 'find *-ok*', 'find *-fprint*', 'find *-fls*', 'sort *-o*', '*--output*', 'tree *-o *'];
const writingRules = (effect: Level): PermissionRule[] => WRITING_FORMS.map((resource) => ({ action: 'shell', resource, effect }));

/** Shell patterns for a command at the start or after a separator ("cd x && rm y"). */
const commandPatterns = (cmds: string[]) => cmds.flatMap((c) => [`${c} *`, `* ${c} *`, `*;${c} *`, `*&&${c} *`, `*|${c} *`]);

/**
 * `extra`: the author's own rules on top of these (command-rules.ts: commands
 * they always or never allow, and what they allowed for this task). They win
 * over the kinds of action above them; read-only modes and the build commands
 * still win over an allow, and a "never" holds in every mode.
 */
export function sessionRules(p: AgentPermissions, readOnly = false, extra: readonly PermissionRule[] = []): PermissionRule[] {
  const studioEffect: Level = p.settings === 'ask' ? 'ask' : 'allow';
  const rules: PermissionRule[] = [
    // Anything not named below asks.
    { action: '*', resource: '*', effect: 'ask' },
    { action: 'read', resource: '*', effect: 'allow' },
    { action: 'glob', resource: '*', effect: 'allow' },
    { action: 'grep', resource: '*', effect: 'allow' },
    { action: 'list', resource: '*', effect: 'allow' },
    { action: 'read', resource: '*.env', effect: 'ask' },
    { action: 'read', resource: '*.env.*', effect: 'ask' },
    // Another folder: reading there is this setting's to say; a change there asks again, as an edit (below).
    { action: 'external_directory', resource: '*', effect: p.outsideRead },
    { action: 'edit', resource: '*', effect: p.edit },
    ...(p.edit === 'allow'
      ? ([
          { action: 'edit', resource: '*.env', effect: 'ask' },
          { action: 'edit', resource: '*.env.*', effect: 'ask' },
        ] as PermissionRule[])
      : []),
    { action: 'shell', resource: '*', effect: p.shell },
    ...lookRules(),
    ...writingRules(p.shell),
    ...commandPatterns(['mv', 'git mv']).map((resource): PermissionRule => ({ action: 'shell', resource, effect: p.move })),
    ...commandPatterns(['rm', 'rmdir', 'unlink', 'trash', 'git rm', 'shred']).map((resource): PermissionRule => ({ action: 'shell', resource, effect: p.delete })),
    { action: 'webfetch', resource: '*', effect: p.web },
    { action: 'websearch', resource: '*', effect: p.web },
    // Subagents run under their own allow-all rules. The question tool asks the author
    // (multiple choice or free text, in the chat): asking needs no permission.
    { action: 'subagent', resource: '*', effect: 'deny' },
    { action: 'task', resource: '*', effect: 'deny' },
    // OpenCode's Code Mode: `execute` runs code that calls its built-in browser tools (and MCP
    // servers in code mode; Foreword's own are plain tools). Denied, the tool and its catalog
    // leave the prompt: 8,700 of its 24,000 characters (2.0.20).
    { action: 'execute', resource: '*', effect: 'deny' },
    // 2.2 offers those browser tools directly, checked as `browser`: its own default deny is undone by the
    // catch-all ask above, which offered the model 45 of them. Not a writer's.
    { action: 'browser', resource: '*', effect: 'deny' },
    { action: 'question', resource: '*', effect: 'allow' },
    // Foreword's own tools: changing its settings is the author's call (never these rules: the tools can't);
    // looking at them, and opening Settings for the author, never needs asking. Never is the tools' own to
    // say: they refuse, with the reason, so the assistant can tell the author (a refusal here says nothing).
    { action: STUDIO_TOOL_ACTION, resource: '*', effect: studioEffect },
    ...STUDIO_LOOK_TOOLS.map((t): PermissionRule => ({ action: STUDIO_TOOL_ACTION, resource: t, effect: 'allow' })),
    ...STUDIO_TOOL_NAMES.map((t): PermissionRule => ({ action: `${STUDIO_TOOLS}_${t}`, resource: '*', effect: STUDIO_LOOK_TOOLS.includes(t) ? 'allow' : studioEffect })),
    ...authorRules(extra, p.shell),
    // A change outside the book (a full path) is for its own setting, whatever "allow for this task" let in
    // for the book's files; .env files there still ask, and what the task allowed out there holds.
    { action: 'edit', resource: '/*', effect: p.outsideEdit },
    ...(p.outsideEdit === 'allow'
      ? ([
          { action: 'edit', resource: '/*.env', effect: 'ask' },
          { action: 'edit', resource: '/*.env.*', effect: 'ask' },
        ] as PermissionRule[])
      : []),
    ...extra.filter((r) => r.action === 'edit' && r.resource.startsWith('/')),
    // Its working files (scratch.ts): never asked about, where it may change files at all.
    ...(p.edit === 'deny'
      ? []
      : ([
          { action: 'edit', resource: `${SCRATCH_DIR}/*`, effect: 'allow' },
          { action: 'edit', resource: `${SCRATCH_DIR}/*../*`, effect: 'ask' }, // a way out of it
        ] as PermissionRule[])),
    // Files that say what the assistant may do: changing them is the author's to allow, each time, whatever else is allowed.
    ...PERMISSION_FILES.map((resource): PermissionRule => ({ action: 'edit', resource, effect: p.edit === 'deny' ? 'deny' : 'ask' })),
    ...(p.outsideEdit === 'deny' ? [{ action: 'edit', resource: '/*', effect: 'deny' } as PermissionRule] : []),
  ];
  return [
    ...rules,
    // Claude Code's own folder for the book: as the book's files (reads there are already), though its path has .claude in it.
    { action: 'edit', resource: `${CLAUDE_PROJECT}*`, effect: ruleEffect('edit', 'notes.md', rules) ?? 'ask' },
    // Read-only: commands that only look still run; writing forms never do.
    ...(readOnly ? [...READ_ONLY_RULES, ...lookRules(), ...writingRules('deny'), ...extra.filter((r) => r.effect === 'deny')] : []),
    ...NO_COMPILE_RULES,
  ];
}

/**
 * The author's rules, allows before nevers. A rule that covers a command with
 * anything after it ("lint.py *") doesn't cover writing into a file with ">"
 * ("lint.py --help > ~/.zshrc"): that's for the setting for other commands.
 */
function authorRules(extra: readonly PermissionRule[], shell: Level): PermissionRule[] {
  const allows = extra.filter((r) => r.effect !== 'deny');
  const guards = allows.filter((r) => r.action === 'shell' && r.resource.endsWith(' *')).map((r): PermissionRule => ({ action: 'shell', resource: `${r.resource} *>*`.replace(/ \* \*>\*$/, ' *>*'), effect: shell }));
  return [...allows, ...guards, ...extra.filter((r) => r.effect === 'deny')];
}

/** OpenCode's wildcard matching for permission resources (`*` = any run of characters). */
export function ruleMatches(pattern: string, value: string): boolean {
  return new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's').test(value);
}

/** What `rules` say about one request: the last matching rule wins, as in OpenCode. */
export function ruleEffect(action: string, resource: string, rules: readonly PermissionRule[]): Level | null {
  let result: Level | null = null;
  for (const r of rules) if ((r.action === '*' || r.action === action) && ruleMatches(r.resource, resource)) result = r.effect;
  return result;
}

/** Redirections that write no file: into /dev/null, or one output into another (`2>&1`). */
export function withoutHarmlessRedirects(command: string): string {
  return command
    .replace(/(^|\s)(?:\d|&)?>>?\s*\/dev\/null(?=\s|$)/g, '$1')
    .replace(/(^|\s)\d?>&\d(?=\s|$)/g, '$1')
    // Spaces only: a newline ends a command, and must still split the line.
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * `sed -n '205,242p' file`: printing lines, which only looks. Models reach for
 * it to read part of a file. sed can also write (-i, the w command), so only
 * line addresses with p, and plain file names, count.
 */
const SED_PRINT = /^sed -n +(['"]?)\d+(,(\d+|\$))?p(;\d+(,(\d+|\$))?p)*\1( +[\w./-]+)+$/;

/**
 * Requests OpenCode asks about although they only look, which the app answers
 * for the author:
 * - with a ">" (OpenCode asks about any), when every redirection writes nothing
 *   ("ls figures 2>/dev/null") and the session's own rules allow the commands
 *   without them;
 * - `sed -n` printing line ranges of files.
 * Anything that could hide a command (`$(…)`, backticks) or still redirects
 * keeps asking; a < or > in quotes doesn't redirect (`rg "a>b"`).
 */
export function onlyLooks(action: string, resources: readonly string[], rules: readonly PermissionRule[]): boolean {
  if (action !== 'shell' || !resources.length) return false;
  return resources.every((r) => {
    if (hidesCommands(r)) return false;
    const parts = splitCommands(r).map((p) => withoutHarmlessRedirects(hideQuotedArrows(p)));
    return parts.length > 0 && parts.every((bare) => !/[<>]/.test(bare) && (SED_PRINT.test(bare) || ruleEffect('shell', bare, rules) === 'allow'));
  });
}

/** A short sentence for the chat when permissions change mid-conversation. */
export function describePermissions(p: AgentPermissions): string {
  const preset = presetOf(p);
  if (preset !== 'custom') return `Permissions: ${PRESETS[preset].label}. ${PRESETS[preset].description}`;
  // Lower case to go mid-sentence, but not the names in it ("Foreword").
  const by = (level: Level) => PERMISSION_ITEMS.filter((i) => p[i.key] === level).map((i) => i.label.charAt(0).toLowerCase() + i.label.slice(1));
  const parts = [
    by('allow').length ? `allowed: ${by('allow').join(', ')}` : '',
    by('ask').length ? `asks first: ${by('ask').join(', ')}` : '',
    by('deny').length ? `never: ${by('deny').join(', ')}` : '',
  ].filter(Boolean);
  return `Permissions changed (${parts.join('; ')}).`;
}
