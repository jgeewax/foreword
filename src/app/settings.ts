// App preferences (per machine, not per project). Project settings live in
// .foreword.json instead.
import { DEFAULT_PERMISSIONS, PRESETS, sanitizePermissions, type AgentPermissions } from '../services/agent/permissions';
import { rulesFrom } from '../services/agent/command-rules';
import { DEFAULT_OPTION_COUNT, isOptionCount } from '../services/agent/options-mode';
import { DEFAULT_AGENT_STYLE, isAgentStyle, type AgentStyle } from '../services/agent/agent-style';

export type SendKey = 'enter' | 'mod-enter';

/** Which program runs the writing assistant: OpenCode, or an agent spoken to over ACP. */
export type AssistantId = 'opencode' | 'claude' | 'gemini' | 'codex' | 'antigravity';
export const ASSISTANTS: AssistantId[] = ['opencode', 'claude', 'gemini', 'codex', 'antigravity'];
export const ASSISTANT_NAMES: Record<AssistantId, string> = { opencode: 'OpenCode', claude: 'Claude Code', gemini: 'Gemini CLI', codex: 'Codex', antigravity: 'Antigravity' };
// Google's is Antigravity now: Gemini CLI, which it replaced, no longer takes personal Google logins.
const ASSISTANT_MAKERS: Record<string, AssistantId> = { anthropic: 'claude', google: 'antigravity', agy: 'antigravity', openai: 'codex', chatgpt: 'codex' };

/** How each assistant would run on this Mac, as far as choosing one needs (ipc's AssistantSetup). */
type Setups = Record<AssistantId, { program: string | null; signedIn: boolean | null }>;

/**
 * The assistant a first start begins with: the first one installed and signed
 * in, else the first installed and not signed out, else the first signed in
 * (its account is ready, and Foreword installs it), else OpenCode, which
 * Foreword can install too.
 */
export function firstAssistant(setups: Setups): AssistantId {
  const installed = (id: AssistantId) => !!setups[id].program;
  return (
    ASSISTANTS.find((id) => installed(id) && setups[id].signedIn === true) ??
    ASSISTANTS.find((id) => installed(id) && setups[id].signedIn !== false) ??
    ASSISTANTS.find((id) => setups[id].signedIn === true) ??
    'opencode'
  );
}

/** The assistants a word could name, for /assistant: the start of an id or name ("claude", "gem", "open"), or the maker. */
export function assistantsFor(word: string): AssistantId[] {
  const w = word.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!w) return [];
  if (ASSISTANT_MAKERS[w]) return [ASSISTANT_MAKERS[w]];
  return ASSISTANTS.filter((id) => id.startsWith(w) || ASSISTANT_NAMES[id].toLowerCase().startsWith(w));
}

/** Where the editor wraps a long line: at its edge, at a column (or the edge, if that comes first), or nowhere. */
export type WordWrap = 'window' | 'column' | 'off';

/** Which pages the preview keeps drawn: those near the ones on screen, or every page. */
export type PreviewPages = 'nearby' | 'all';

/** Light or dark: as macOS is set (System Settings ▸ Appearance), or always one of them. */
export type Theme = 'system' | 'light' | 'dark';

/** The programs Foreword runs itself; Settings ▸ Tools can choose each one. */
export type ToolName = 'tinymist' | 'opencode' | 'git';
export const TOOL_NAMES: ToolName[] = ['tinymist', 'opencode', 'git'];

export type AppSettings = {
  /** Light or dark, for the whole window (the Rust side reads it at launch too). */
  theme: Theme;
  /** Which key sends a chat message. */
  sendKey: SendKey;
  /** What the assistant may do (see permissions.ts). */
  permissions: AgentPermissions;
  /** Mark the lines the assistant changed (from History), in the editor's gutter; off, they look like the author's. */
  markAiEdits: boolean;
  /** Mark the lines the assistant read in the current conversation. */
  markAiReads: boolean;
  /** The colours of those marks (#rrggbb). */
  aiEditColor: string;
  aiReadColor: string;
  /**
   * Commands the assistant may run without asking in every book, and ones it
   * may never run, as rules ("python3 *", "git push *": command-rules.ts),
   * besides those that only look.
   */
  alwaysAllow: string[];
  neverAllow: string[];
  /** Format Typst files (typstyle, through Tinymist) when the author saves them. */
  formatOnSave: boolean;
  /** Save files with unsaved changes every this many minutes (0: never), as Word's AutoRecover. */
  autoSaveMinutes: number;
  /** The editor's text size in px (before the UI zoom), as VS Code's editor.fontSize. */
  editorFontSize: number;
  /** Where long lines wrap, as VS Code's editor.wordWrap ('window' is its "on", 'column' its "bounded"). */
  wordWrap: WordWrap;
  /** The column they wrap at, with wordWrap 'column', as VS Code's editor.wordWrapColumn. */
  wordWrapColumn: number;
  /** A vertical line at each of these columns, as VS Code's editor.rulers (ascending; none by default). */
  rulers: number[];
  /**
   * Which pages the preview keeps drawn: those near the ones on screen (others
   * are drawn as they come near), or every page, which for a long book takes
   * gigabytes (see PAGES_SCRIPT in preview.rs).
   */
  previewPages: PreviewPages;
  /** Programs chosen in Settings ▸ Tools (absent: found automatically). The Rust side reads these from the settings file. */
  toolPaths: Partial<Record<ToolName, string>>;
  /** Which program runs the writing assistant. */
  assistant: AssistantId;
  /** How many versions Options mode (and the selection bar's Options) asks for. */
  optionCount: number;
  /** How the assistant talks with the author, in every book (agent-style.ts); a book's AGENT_STYLE.md adds to it. */
  agentStyle: AgentStyle;
  /**
   * A report on the whole book, read chapter by chapter (report-read.ts): what
   * reads each chapter ('fast': a faster model of the assistant's, 'same': the
   * conversation's, or a model's id), at what effort ('same': the
   * conversation's), and the effort the report itself is written at.
   */
  reportReadModel: string;
  reportReadEffort: string;
  reportWriteEffort: string;
  /** Check spelling while typing: red squiggles (Edit ▸ Spelling and Grammar). */
  checkSpelling: boolean;
  /** Check grammar with spelling: blue squiggles. */
  checkGrammar: boolean;
  /** Style suggestions too (wordiness, house style): dotted purple underlines. */
  checkStyle: boolean;
  /** Check the words in code: raw blocks, the names a file defines, code files. */
  checkCode: boolean;
  /** As Word's "Ignore words in UPPERCASE": acronyms aren't flagged. */
  ignoreUppercase: boolean;
  /** As Word's "Ignore words that contain numbers". */
  ignoreNumbers: boolean;
  /** The language of a book that doesn't say ("en-GB"; '' for the Mac's). */
  spellingLanguage: string;
  /** Grammar rules turned on or off in every book, over Foreword's choice (proof/mod.rs BOOK_RULES). */
  proofRules: Record<string, boolean>;
  /** Look for a new version of Foreword when it starts. */
  checkForUpdates: boolean;
  /** A version the author chose to skip: not offered at start ('' for none). */
  skippedUpdate: string;
};

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'system',
  sendKey: 'enter',
  permissions: DEFAULT_PERMISSIONS,
  markAiEdits: true,
  markAiReads: true,
  aiEditColor: '#a371f7',
  aiReadColor: '#58a6ff',
  alwaysAllow: [],
  neverAllow: [],
  formatOnSave: true,
  autoSaveMinutes: 5,
  editorFontSize: 12,
  wordWrap: 'window',
  wordWrapColumn: 80,
  rulers: [],
  previewPages: 'nearby',
  toolPaths: {},
  assistant: 'opencode',
  optionCount: DEFAULT_OPTION_COUNT,
  agentStyle: DEFAULT_AGENT_STYLE,
  reportReadModel: 'fast',
  reportReadEffort: 'low',
  reportWriteEffort: 'high',
  checkSpelling: true,
  checkGrammar: true,
  checkStyle: false,
  checkCode: true,
  ignoreUppercase: true,
  ignoreNumbers: true,
  spellingLanguage: '',
  proofRules: {},
  checkForUpdates: true,
  skippedUpdate: '',
};

export const EDITOR_FONT_SIZES = { min: 9, max: 24 };

/** Auto save's interval, in whole minutes; 0 turns it off. */
export const AUTO_SAVE_MINUTES = { max: 120 };
export const isAutoSaveMinutes = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= AUTO_SAVE_MINUTES.max;

/** The editor's line height for a text size: VS Code's on macOS (1.5 times, rounded). */
export const editorLineHeight = (fontSize: number) => Math.round(fontSize * 1.5);

/** The columns the editor wraps at and draws rulers at (in characters). */
export const EDITOR_COLUMNS = { min: 20, max: 400 };
const MAX_RULERS = 8;

const isColumn = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= EDITOR_COLUMNS.min && n <= EDITOR_COLUMNS.max;

/** Rulers as typed ("80, 120"): ascending, each once; null if any isn't a column. Empty text is none. */
export function parseRulers(text: string): number[] | null {
  const words = text.split(/[\s,]+/).filter(Boolean);
  const columns = words.map(Number);
  if (!columns.every(isColumn)) return null;
  const out = [...new Set(columns)].sort((a, b) => a - b);
  return out.length <= MAX_RULERS ? out : null;
}

export const rulersText = (rulers: number[]) => rulers.join(', ');

const KEY = 'studio.settings';

export function loadSettings(): AppSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return { ...DEFAULT_SETTINGS, ...sanitize(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Foreword has run on this Mac before: it keeps a copy of the settings here. */
export function settingsSaved(): boolean {
  try {
    return localStorage.getItem(KEY) !== null;
  } catch {
    return false;
  }
}

export function saveSettings(settings: AppSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {}
}

/** The marks' colour choices, besides one of the author's own. */
export const MARK_COLORS = [
  { color: '#a371f7', name: 'Violet' },
  { color: '#58a6ff', name: 'Blue' },
  { color: '#3fb950', name: 'Green' },
  { color: '#d29922', name: 'Yellow' },
  { color: '#f0883e', name: 'Orange' },
  { color: '#db61a2', name: 'Pink' },
];

const isColor = (c: unknown): c is string => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);


export function sanitize(raw: Record<string, unknown>): Partial<AppSettings> {
  const out: Partial<AppSettings> = {};
  if (raw.theme === 'system' || raw.theme === 'light' || raw.theme === 'dark') out.theme = raw.theme;
  if (raw.sendKey === 'enter' || raw.sendKey === 'mod-enter') out.sendKey = raw.sendKey;
  const permissions = sanitizePermissions(raw.permissions);
  if (permissions) out.permissions = permissions;
  // Before fine-grained permissions there was one switch: edit without asking, or ask.
  else if (raw.agentEdits === 'allow') out.permissions = PRESETS.edit.permissions;
  if (typeof raw.markAiEdits === 'boolean') out.markAiEdits = raw.markAiEdits;
  if (typeof raw.markAiReads === 'boolean') out.markAiReads = raw.markAiReads;
  if (isColor(raw.aiEditColor)) out.aiEditColor = raw.aiEditColor.toLowerCase();
  if (isColor(raw.aiReadColor)) out.aiReadColor = raw.aiReadColor.toLowerCase();
  if ('alwaysAllow' in raw || 'neverAllow' in raw || 'allowCommands' in raw) Object.assign(out, rulesFrom(raw));
  if (typeof raw.formatOnSave === 'boolean') out.formatOnSave = raw.formatOnSave;
  if (isAutoSaveMinutes(raw.autoSaveMinutes)) out.autoSaveMinutes = raw.autoSaveMinutes;
  const size = raw.editorFontSize;
  if (typeof size === 'number' && size >= EDITOR_FONT_SIZES.min && size <= EDITOR_FONT_SIZES.max) out.editorFontSize = Math.round(size * 2) / 2;
  if (raw.wordWrap === 'window' || raw.wordWrap === 'column' || raw.wordWrap === 'off') out.wordWrap = raw.wordWrap;
  if (isColumn(raw.wordWrapColumn)) out.wordWrapColumn = raw.wordWrapColumn;
  if (Array.isArray(raw.rulers)) {
    const rulers = raw.rulers.filter(isColumn);
    out.rulers = [...new Set(rulers)].sort((a, b) => a - b).slice(0, MAX_RULERS);
  }
  if (raw.previewPages === 'nearby' || raw.previewPages === 'all') out.previewPages = raw.previewPages;
  if (raw.toolPaths && typeof raw.toolPaths === 'object' && !Array.isArray(raw.toolPaths)) out.toolPaths = sanitizeToolPaths(raw.toolPaths as Record<string, unknown>);
  if (ASSISTANTS.includes(raw.assistant as AssistantId)) out.assistant = raw.assistant as AssistantId;
  if (isOptionCount(raw.optionCount)) out.optionCount = raw.optionCount;
  if (isAgentStyle(raw.agentStyle)) out.agentStyle = raw.agentStyle;
  for (const k of ['reportReadModel', 'reportReadEffort', 'reportWriteEffort'] as const) {
    if (typeof raw[k] === 'string' && /^[\w.:/@+-]{1,100}$/.test(raw[k] as string)) out[k] = raw[k] as string;
  }
  for (const k of ['checkSpelling', 'checkGrammar', 'checkStyle', 'checkCode', 'ignoreUppercase', 'ignoreNumbers'] as const) {
    if (typeof raw[k] === 'boolean') out[k] = raw[k];
  }
  if (typeof raw.spellingLanguage === 'string' && (raw.spellingLanguage === '' || /^[a-z]{2,3}(-[A-Z]{2})?$/.test(raw.spellingLanguage))) out.spellingLanguage = raw.spellingLanguage;
  const rules = sanitizeRules(raw.proofRules);
  if (rules) out.proofRules = rules;
  if (typeof raw.checkForUpdates === 'boolean') out.checkForUpdates = raw.checkForUpdates;
  if (typeof raw.skippedUpdate === 'string' && /^[\w.+-]{0,40}$/.test(raw.skippedUpdate)) out.skippedUpdate = raw.skippedUpdate;
  return out;
}

/** Grammar rules on or off, by Harper's name for them ("AnA"). */
export function sanitizeRules(raw: unknown): Record<string, boolean> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw).slice(0, 1000)) if (/^[A-Za-z][A-Za-z0-9]{0,79}$/.test(k) && typeof v === 'boolean') out[k] = v;
  return out;
}

/** Paths for the known tools only: non-empty strings, trimmed. */
export function sanitizeToolPaths(raw: Record<string, unknown>): Partial<Record<ToolName, string>> {
  const out: Partial<Record<ToolName, string>> = {};
  for (const tool of TOOL_NAMES) {
    const p = raw[tool];
    if (typeof p === 'string' && p.trim() && p.length <= 1024) out[tool] = p.trim();
  }
  return out;
}

type KeyLike = { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean; isComposing?: boolean; keyCode?: number };

/**
 * What a key press in the chat composer does. Enter mode: Enter sends, ⇧Enter
 * is a new line. ⌘Enter mode: ⌘Enter sends, Enter is a new line. ⌘Enter always
 * sends. Enter that confirms an input-method composition never sends.
 */
export function composerKeyAction(e: KeyLike, sendKey: SendKey): 'send' | 'send-now' | null {
  if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return null;
  // ⌥⏎ while the assistant works: hand the message to it now, not after.
  if (e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey) return 'send-now';
  const mod = e.metaKey || e.ctrlKey;
  if (mod && !e.shiftKey && !e.altKey) return 'send';
  if (sendKey === 'enter' && !mod && !e.shiftKey && !e.altKey) return 'send';
  return null;
}

export function sendHint(sendKey: SendKey): string {
  return sendKey === 'enter' ? '⏎ send · ⇧⏎ new line' : '⌘⏎ send · ⏎ new line';
}
