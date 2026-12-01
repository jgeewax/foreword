// App controller: owns the workspace, documents, Typst service, preview
// webview and agent adapter, and exposes UI state through a Store.
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { documentDir } from '@tauri-apps/api/path';
import { ask, open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { baseName, dirName, isPicture, tildePath } from '../lib/paths';
import { bookFiles, refNamed, type SourceRef } from '../lib/source-links';
import { commandId, type TabCommand } from '../lib/tab-keys';
import { Documents, type Doc, type MergeQuestion } from '../editor/documents';
import { definitions, toMonacoRange, uriToRelative, type LspDiagnostic } from '../editor/lsp-convert';
import { monaco } from '../editor/monaco';
import { definitionPreview, filePreview, labelPreview } from '../editor/definition-preview';
import { jumpCandidates, jumpScrollTop } from '../editor/preview-sync';
import { rippleAt } from '../editor/ripple';
import { followLine, splitLines } from '../lib/diff';
import type { OutlineItem, SourceJump } from '../services/typst';
import { captureSelection, selectionLabel, type SourceSelection } from '../editor/selection';
import { Channel, errorMessage, ipc, isCmdError, isNotInstalled, type Bounds, type DialectHint, type DownloadProgress, type LaunchOptions, type ToolsStatus, type UpdateState, type Version, type WorkspaceInfo } from '../lib/ipc';
import { clock, PerfTracker } from '../lib/perf';
import { Emitter, Store } from '../lib/store';
import type { SnippetBook } from '../lib/typst-render';
import {
  absoluteFontPaths,
  outputPathPattern,
  typstRootOf,
  parseProjectSettings,
  PROJECT_FILE,
  serializeProjectSettings,
  validateProjectSettings,
  type ProjectSettings,
} from './project-settings';
import { ASSISTANT_NAMES, ASSISTANTS, assistantsFor, firstAssistant, loadSettings, saveSettings, settingsSaved, type AppSettings, type AssistantId, type ToolName } from './settings';
import { BookStore, type BookSession, type PreviewPlace, type PreviewScope, type UnsavedText } from './book-state';
import { handleMcp, STUDIO_TOOLS, type BookProblem, type CommentRow, type ModelChoice, type PageHeading, type StudioHost } from './studio-tools';
import { STUDIO_TOOL_ACTION, studioToolName } from '../services/agent/studio-tool';
import { nextZoom, type ZoomAction } from '../lib/zoom';
import { aiEdit, editMarks, readLabel, readOf, type AiEdit, type AiRead } from './ai-marks';
import { formerPreviewScope, parseConfig, serializeConfig } from './config';
import { chapterNumber, describeTool, fileName, firstHeading, mainIncludes, NO_NAMES, toolActivity, unnumberedHeading, type BookNames } from './tool-labels';
import {
  bookNumbersPath,
  bookNumbersText,
  CHAPTER_PREVIEW_NAME,
  chapterOf,
  chapterPreviewPath,
  chapterPreviewText,
  importTree,
  includeTree,
  NUMBERS_LABEL,
  NUMBERS_NAME,
  parseBookNumbers,
  textHash,
  type BookNumber,
} from './chapter-preview';
import { scanImports, scanIncludes } from './includes';
import { labelPlaces, referenceAt } from './labels';
import { aloneRoot, canPreviewAlone, filesOutsideBook } from './preview-files';
import { fileUses, snippetPrelude, type FileUses } from './snippet-book';
import { nextActivity, waitedFor } from './activity';
import { initialGit, SourceControl, type GitState } from './source-control';
import { initialProofing, Proofing, type ProofingState } from './proofing';
import { bookLanguage, checkable, languageName, PROOFING_KEYS, proofOptions } from './proofing-core';
import { History, initialHistory, type ChangedFile, type HistoryState } from './history';
import { proseDiff } from './prose-diff';
import { fileTabs, GIT_TAB, GUIDE_TAB, HISTORY_FILE_TAB, HISTORY_TAB, isViewTab, REPORT_TAB, TODO_TAB } from './view-tabs';
import { profileBook, type BookProfile } from './book-profile';
import { findingMessage, isReportFile, parseReportFile, reportEntry, reportMarkdown, reportNumbers, reportPath, withTodoAt, writtenStamp, REPORTS_DIR, type ReportEntry, type ReportNumbers, type SavedReport } from './reports';
import { hasReport, reportOf, type Finding, type ReportNext } from '../services/agent/report-block';
import { againMessage } from '../services/agent/report-mode';
import { fastModel, NO_READ_REMINDER, NOTES_INSTRUCTIONS, notesMarkdown, notesMessage, notesOf, READ_LANES, readAsked, readChoiceMessage, readRate, readReminder, readSecondsLeft, type BookRead, type ChapterRead } from '../services/agent/report-read';
import { todoKey, type BookChapter, type TodoRef, type TodoScope } from './todo-tab';
import { bookFolder, type BookLocation, PAPER_TEMPLATES, paperExtras, paperSetupMessage, TEMPLATES, templateFiles, typstLength } from '../templates';
import { SAMPLES, SAMPLES_FOLDER } from '../samples';
import { makefile } from '../templates/makefile';
import { edgeToEdgeWithoutBleed, lengthPt, parseCoverSpec, PRINT_WRAPPER, printChecks, printWrapper, type Check, type PdfInfo, type PrintFacts } from '../print';
import { shouldStartTour, TOUR_SEEN_KEY, TOUR_STEPS } from './tour';
import { replaceText, searchPattern, searchText, SEARCHABLE, type FileMatches, type SearchMatch, type SearchOptions } from './book-search';
import { fileContents, whereWritten, type FileContents } from './contents';
import { bibliographyKeyPlaces, bookPreviewText, inRefGuard, RefIndex, refDiagnostic, refGuard, type RefProblem } from './broken-refs';
import { badLabelName, cleanLabelName, nameAt, placesOf, renameAt, type NamePlace } from './label-refs';
import { peacockColor } from './book-color';
import { COVER_DESIGN, COVER_DIR, COVER_PREVIEW, COVER_PRINT, COVER_SPEC, COVER_STYLES, coverFiles, namesFromMain, trimFromMain, updateSpec, type CoverInfo } from '../cover';
import { snippetInsertion } from '../help/guide';
import { CodeRunner, initialCode, type CodeState } from '../code/runner';
import { OUTPUTS_FILE } from '../code/cells';
import { message } from '@tauri-apps/plugin-dialog';
import { copyText, showContextMenu, type MenuEntry } from '../lib/context-menu';
import { includePath, nextChapterPath, withInclude } from './chapters';
import { bookKind, headingOver, importsFor, includeInPlace, includeLines, insertLine, movedText, partName, partPath, partText, partTitle, placesOver, sectionEnd, sectionIncludes, topFolder, wholeLines, type BookKind, type PartPlace } from './new-parts';
import { headingPath, headings } from '../editor/outline';
import { restatesError, turnsOf } from './trace';
import { quotedAt, referencesTo, removeIncludes, resolveRef, updateReferences } from './references';
import { findInSource, findPartial } from '../editor/find-text';
import { parseTodos, restoreTodo, takeOutTodo, todoAt, todoPrompt, type DoneTodo, type Todo } from './todos';
import { asksTaskDone, AUTHOR_EDIT_CHIP, contextTokens, endedAway, itemsFromContext, keptItems, mergeTasks, readKeptChat, readsFromContext, readTaskRecords, TASK_INSTRUCTIONS, TASK_INSTRUCTIONS_KEY, withLatestTurn, withoutMarker, type KeptChat, type ListedConversation, type TaskRecord, type TaskSummary } from './tasks';
import { chatSoFar, fromModeSetups, readModeSetups, readSetup, sameSetup, setupLine, setupOf, type ModeSetup, type Setups } from './mode-setups';
import { EARLIER_CHIP } from '../services/agent/message-context';
import { addressPrompt, locate, makeComment, nextCommentId, parseReport, parseReview, passageChange, REVIEW_FILE, serializeReview, undoChange, type ReviewComment } from './review';
import { minimalEdit } from '../editor/text-edit';
import { OpenCodeAdapter } from '../services/agent/opencode';
import { AcpAdapter, CLAUDE_ASKS, GOOGLE_SIGN_IN, isSignedOut } from '../services/agent/acp';
import { buildInstructions, INSTRUCTIONS_KEY } from '../services/agent/instructions';
import { AUTO_MENU, MODE_INSTRUCTIONS_KEY, modeChoiceMessage, modeConfig, modeOffer, type AgentMode, type ChatMode, type ModeSuggestion, type RequestMode } from '../services/agent/modes';
import { AUTO_INSTRUCTIONS, autoReminder, pickMode, type AutoPick } from '../services/agent/auto-mode';
import { answerOf, removalLines, withoutAnswerBlocks, type AnswerChange } from '../services/agent/ask-answer';
import { changePrompt, changesPrompt, meantMessage } from '../services/agent/ask-mode';
import { optionsReminder, parseOptions, withoutAnchor, type OptionsAnchor } from '../services/agent/options-mode';
import { closestOurs, findPassage, locatePassage, namesElsewhere, optionText, type PassageAt } from './option-passage';
import { STYLE_TEMPLATES } from '../style-guides';
import { bookId, chapterFile, chapterHead, CONTAINER_XML, didntCarryOver, EPUB_CSS, epubSource, extractImages, fixedFor, fixedPage, linkParts, mathHeavy, navPage, packageOpf, splitBook, toXhtml, uniqueSvgIds, xhtmlPage, type EpubFile, type EpubKind, type ManifestItem } from '../epub';
import { STYLE_DRAFT_KEY, STYLE_DRAFT_MESSAGE, STYLE_GUIDE_FILE, STYLE_INSTRUCTIONS_KEY, STYLE_INTERVIEW_MESSAGE, STYLE_REDRAFT_MESSAGE, STYLE_REVISE_PLACEHOLDER, styleDraftBrief, styleInstructions, styleInterviewBrief, styleReviseBrief, styleReviseMessage, type AuthorRevision, type GuideChange } from '../services/agent/style-guide';
import { AGENT_STYLE_FILE, AGENT_STYLE_KEY, AGENT_STYLE_TEMPLATE, agentStyleInfo, agentStyleInstructions, agentStyleReminder, agentStyleSays } from '../services/agent/agent-style';
import { matchesQuery, pushRecent } from '../services/agent/model-search';
import { chooseModel, effortFor, effortKey, effortOption, PREFERRED_PROVIDERS } from '../services/agent/models';
import { SCRATCH_DIR } from '../services/agent/scratch';
import { describePermissions, onlyLooks, PRESETS, sessionRules, type PermissionRule } from '../services/agent/permissions';
import { commandPermissionRules, ruleKey, rulesUsed, type CommandRule, type RuleEffect, type RuleScope } from '../services/agent/command-rules';
import { decide } from '../services/agent/acp-events';
import { claudeRules, codexRules, type OwnRule } from '../services/agent/assistant-rules';
import { mentionedEntries, mentionedPaths } from './mentions';
import { parseSlash, PERMISSION_WORDS, SLASH_COMMANDS } from './slash';
import { BAR_MODE, barMessage, optionsAskedFor, type BarKind } from './selection-bar';
import { directionOptionsPrompt, directionWritePrompt, fixErrorPrompt, mergePrompt, messageLine, moreLikePrompt, OPTIONS_AGAIN_PROMPT, stockAction, stockTitle } from './stock-prompts';
import type { Direction } from '../services/agent/discuss-mode';
import { changeHunks, changeLabel, type ChangeNote, type ChangeTurn } from '../services/agent/change-context';
import { clip, plainLine } from './task-list';
import type { AgentAdapter, AgentEvent, AttachedFile, Delivery, EffortOption, FilePatch, FormAnswer, FormField, FormRequest, MessageContext, ModelInfo, ModelRef, PermissionDecision } from '../services/agent/types';
import { inlineFiles } from './attachments';
import { mimeOf } from '../services/agent/attached-files';
import { answersMessage, splitQuestions } from '../services/agent/questions';
import { authorEditLabel, authorEdits, type AuthorEdit } from '../services/agent/author-edits';
import { TypstService } from '../services/typst';

export type ToastAction = { label: string; run: () => void };

/** What the author allowed for one task (a conversation): commands, as rules, and other requests. Kept while the app runs. */
export type TaskRules = { alwaysAllow: string[]; actions: PermissionRule[] };

/** When a rule was made and how often it let a command run (kept in the app, not in the settings files). */
export type RuleStat = { created: number; uses: number; last: number };

/** What an "always" answer kept: command rules where they apply, or a task's allowance; `removed` once taken back. */
export type Remembered = { scope: RuleScope; label: string; patterns: string[]; actions: PermissionRule[]; removed?: boolean };

const RULE_STATS_KEY = 'studio.ruleStats';
function loadRuleStats(): Record<string, RuleStat> {
  try {
    const raw = JSON.parse(localStorage.getItem(RULE_STATS_KEY) ?? '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

/** A conversation that isn't shown: what it's doing, and whether it needs the author. */
export type BackgroundTask = {
  running: boolean;
  /** Waiting on the author: a permission card or a question. */
  attention: 'permission' | 'question' | null;
  /** Finished, with a reply the author hasn't seen. */
  unread: boolean;
  /** What it's doing now ("Reading “The Storm” (chapter 2)"), or how it ended. */
  label: string;
  since: number;
  failed?: string;
};

/** A message sent while the assistant works: `id` is OpenCode's inbox id once it has one. */
export type QueuedMessage = { id: string; text: string; attachments: string[]; files?: AttachedFile[]; delivery: Delivery; sending: boolean };

/**
 * A running turn's progress: sending, waiting for the model (it has said
 * nothing yet), thinking (its reasoning streams), using a tool, writing, or
 * waiting to retry a busy model.
 */
export type Activity = {
  phase: 'sending' | 'waiting' | 'thinking' | 'tool' | 'writing' | 'retrying' | 'asking';
  /** When the turn started (ms). */
  since: number;
  /** When this phase started (ms), for its own time: waiting and thinking are timed apart. */
  phaseSince?: number;
  /** For a tool: what it's doing ("Reading chapters/ch1.typ"). */
  label?: string;
  /** For a retry: when (ms since 1970), which attempt, and why. */
  retryAt?: number;
  attempt?: number;
  reason?: string;
};

export type ChatItem =
  | {
      kind: 'user';
      id: string;
      text: string;
      attachments: string[];
      /** Files that went with it (dropped, pasted or picked), in the book. */
      files?: AttachedFile[];
      /** When it was sent, and when the turn it started ended (ms). */
      at?: number;
      ended?: number;
      /** Who answered: the assistant, its model's name and the effort, as they were. */
      by?: TurnBy;
      /** The mode it was sent in (this window's turns only: a conversation opened again doesn't say). */
      mode?: AgentMode;
      /** Typed in Auto: why Auto picked its mode (auto-mode.ts). */
      picked?: string;
      /** The History version of what the turn changed (null: it changed nothing). */
      version?: string | null;
      /** A whole-book report's read before it: how many chapters, how many were read, and whether the author cut it short. */
      read?: { chapters: number; read: number; skimmed?: boolean };
      /** The author's yes to reading every chapter: the question they're read for (Try again reads for it too). */
      readFor?: string;
    }
  | {
      kind: 'assistant';
      id: string;
      text: string;
      done: boolean;
      options?: OptionsState;
      taskCheck?: 'ask' | 'dismissed';
      modeSuggestion?: ModeSuggestion;
      /** A reply that asked to have the whole book read (its ```wholebook block): what the author said, once they have. */
      readChoice?: 'read' | 'skipped';
      /** An Ask answer's changes made from its card, by number: in the editor, or sent to Write mode to make. */
      made?: Record<number, 'here' | 'write'>;
      /** Those made in the editor that only took words out: what they took, and the text either side, so Show and Undo find the place. */
      removed?: Record<number, Removal>;
      /** A Report mode reply's report, saved: its file in .foreword/reports. */
      report?: string;
    }
  /**
   * The assistant asks (choices, several choices, yes or no, or its own words)
   * and waits: the question panel takes the composer's place until it's
   * answered or skipped. `expired`: the assistant stopped waiting.
   */
  | {
      kind: 'question';
      id: string;
      title: string;
      fields: FormField[];
      state: 'pending' | 'sending' | 'answered' | 'dismissed' | 'expired';
      answer?: FormAnswer;
      /** The question tool call that asked (its chat row is then left out: the card is the record). */
      callId?: string;
      /** Asked in a reply (a ```questions block): the answers go back as the author's next message. */
      via?: 'message';
    }
  /** The model's reasoning, as it streams (shown faintly, then folded to "Thought for 4 s"). */
  | {
      kind: 'thinking';
      id: string;
      text: string;
      done: boolean;
      /** When its first words came (ms); `ended`, when its last did. */
      started: number;
      ended?: number;
      /** How long the model said nothing before it (ms): waiting, not thinking. */
      waited?: number;
    }
  | {
      kind: 'tool';
      id: string;
      name: string;
      summary: string;
      status: 'running' | 'done' | 'failed';
      detail: string;
      /** A read: the lines it read (1-based, inclusive). */
      read?: { path: string; from: number; to: number };
      /** The tool's input (for describing it in words) and a note on its result ("3 matches"). */
      input?: unknown;
      note?: string;
      /** When it started and finished (ms). */
      started?: number;
      ended?: number;
    }
  | {
      kind: 'permission';
      id: string;
      action: string;
      resources: string[];
      patches: FilePatch[];
      state: 'pending' | 'sending' | 'once' | 'always' | 'reject';
      /** Asked by Foreword itself (its settings tools, for an assistant that asks no one): answered here, not by the assistant. */
      local?: boolean;
      /** For "always": what the app kept (command-rules.ts). */
      remembered?: Remembered;
      /** Answered by a rule the author made, or a setting they changed, while it waited. */
      byRule?: boolean;
    }
  | { kind: 'notice'; id: string; text: string; tone: 'info' | 'error'; action?: { label: string; prompt?: string; mode?: RequestMode; resume?: boolean } };

export type QuestionItem = Extract<ChatItem, { kind: 'question' }>;
type AssistantItem = Extract<ChatItem, { kind: 'assistant' }>;

/** Who answered a turn, for its reply's byline. */
export type TurnBy = { assistant: AssistantId; model: string | null; effort: string | null };

/**
 * The question waiting for the author in the shown conversation (the question
 * panel, in the composer's place): the first one asked. A reply's questions
 * wait once its turn is over.
 */
export function pendingQuestion(a: { items: ChatItem[]; running: boolean }): QuestionItem | null {
  const q = a.items.find((it): it is QuestionItem => it.kind === 'question' && (it.state === 'pending' || it.state === 'sending') && (it.via !== 'message' || !a.running));
  return q ?? null;
}

/** `passage`: an Options passage, as it is now (a follow-up about it, or new options for it). */
export type Attachment = { id: string; label: string; selection: SourceSelection; passage?: string };

/** What a message says, for a version's name or a task's goal: its words, or (files alone) the files' names. */
const saidIn = (m: { text: string; files?: AttachedFile[] }) => (m.text.trim() ? m.text : (m.files ?? []).map((f) => f.name).join(', '));

/** Identifies a selection for "leave it out" (same place and same text). */
const selectionKey = (s: SourceSelection) => `${selectionLabel(s)}|${s.start.column}:${s.end.column}|${s.selectedText.length}`;

/** Settings' pages: Foreword's own (every book), then this book's (saved with it). */
/** The Search view's state. */
export type SearchState = {
  query: string;
  replace: string;
  options: SearchOptions;
  /** What it found, file by file in reading order (null: no search). */
  results: FileMatches[] | null;
  total: number;
  /** It stopped at SEARCH_LIMIT matches. */
  capped: boolean;
  searching: boolean;
  /** A pattern that doesn't parse. */
  error: string | null;
};

const initialSearch: SearchState = { query: '', replace: '', options: { matchCase: false, wholeWord: false, regex: false }, results: null, total: 0, capped: false, searching: false, error: null };

/** The most matches Search lists. */
const SEARCH_LIMIT = 2000;

/** Whether the tour has run here before (finished or skipped). */
function tourSeen(): boolean {
  try {
    return localStorage.getItem(TOUR_SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

/** VS Code's settings for the book's folder, where Peacock keeps its colour. */
const VSCODE_SETTINGS = '.vscode/settings.json';

export type SettingsPage = 'general' | 'editor' | 'spelling' | 'assistant' | 'permissions' | 'tools' | 'book' | 'book-spelling' | 'book-assistant' | 'book-color';
export type NewBookTab = 'book' | 'paper' | 'sample';

/** How the style guide is being written: from the chapters, again from them, from the author's answers, or changed as they ask. */
export type StyleDraftKind = 'draft' | 'redraft' | 'interview' | 'revise';

/** What Export EPUB made: where, which kind and why, and what the reflowing kind left behind. */
export type EpubResult = { path: string; kind: EpubKind; why: string; lost: string[]; chapters: number };

export type PromptRequest = { title: string; label: string; value: string; placeholder?: string; okLabel: string; help?: string; multiline?: boolean };

/** Where a picked option goes: the passage as it stands in the buffer (1-based positions). */
export type OptionTarget = { path: string; start: { line: number; column: number }; end: { line: number; column: number }; text: string };
/**
 * An Options-mode reply: where a picked option goes (null: nothing to replace,
 * copy only), the passage as it was asked about, and the option in use.
 * `passage`: the passage followed through edits (Studio's, shared by the
 * replies about it); `conflict`: why the option last picked didn't go in;
 * `unplaced`: why there's nowhere to put them (target null), the place the
 * reply named whose words aren't there (`at`), or null for a reply that
 * didn't say.
 */
export type OptionsState = {
  target: OptionTarget | null;
  original: OptionTarget | null;
  applied: number | null;
  passage?: string;
  conflict?: OptionConflict | null;
  unplaced?: { at: string | null };
};
/**
 * An option that couldn't simply go in, and the card asks what to do: the
 * author changed the passage since it was asked about (`was`, the version it
 * comes from, and `now`), deleted it, or it can't be found.
 */
export type OptionConflict = { index: number; kind: 'changed' | 'deleted' | 'lost'; was: string; now: string };

/** An Ask change that only took words out, made in the editor: the words it took (whole lines with their line break), and up to 40 characters either side. */
export type Removal = { text: string; before: string; after: string };

/** Where `text` ends, written from `p` (line breaks counted as lines, whatever the file's). */
const endOf = (p: monaco.IPosition, text: string) => {
  const lines = text.split('\n');
  return lines.length === 1 ? new monaco.Position(p.lineNumber, p.column + text.length) : new monaco.Position(p.lineNumber + lines.length - 1, lines[lines.length - 1].length + 1);
};

/** An Options turn: the passage as it was asked about, and the passage followed (null: nothing to replace). */
type OptionsTurn = { target: OptionTarget | null; passage: string | null };

/**
 * A passage Options replies are about, followed while its file is open, so
 * moving the cursor, selecting something else or writing before or after it
 * never moves it: two decorations over it, one that grows with typing at its
 * edges and one that doesn't (option-passage.ts says why both).
 */
type OptionPassage = {
  path: string;
  model: monaco.editor.ITextModel | null;
  /** The one that grows, and the one that doesn't. */
  decorations: [string, string] | null;
  /** Where it was last seen, for when its file was closed meanwhile. */
  last: OptionTarget;
  /** The options put in it so far, by any reply about it, the latest last: the assistant's words, not the author's. */
  put: string[];
};

/** What follows an Options passage, unseen: grown by typing at its edges, and not. */
const PASSAGE_DECORATIONS: monaco.editor.IModelDecorationOptions[] = [
  { stickiness: monaco.editor.TrackedRangeStickiness.AlwaysGrowsWhenTypingAtEdges },
  { stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges },
];

const offsetsRange = (model: monaco.editor.ITextModel, start: number, end: number) => monaco.Range.fromPositions(model.getPositionAt(start), model.getPositionAt(end));

/** A range of `model` as an Options target: where it is, and what it holds. */
const targetIn = (path: string, model: monaco.editor.ITextModel, r: monaco.IRange): OptionTarget => ({
  path,
  start: { line: r.startLineNumber, column: r.startColumn },
  end: { line: r.endLineNumber, column: r.endColumn },
  text: model.getValueInRange(r),
});

export type Stat = { p50: number | null; p95: number | null; n: number };

/** What the ⌘P box was opened for: a file, a command, or a recent book (the commands, "Open Recent: " typed). */
export type QuickOpenMode = 'files' | 'commands' | 'recent';

export type StudioState = {
  launch: LaunchOptions | null;
  tools: ToolsStatus | null;
  workspace: WorkspaceInfo | null;
  opening: string | null;
  openError: string | null;
  /** The open tabs, in order: files' paths, and tabs that aren't files (see view-tabs.ts). */
  tabs: string[];
  /** The file the editor holds: in front, unless `viewTab` is. */
  active: string | null;
  /** The tab in front when it isn't a file (Typst basics); null: `active`'s. */
  viewTab: string | null;
  dirty: Record<string, boolean>;
  conflicts: Record<string, string>;
  /** Passages a merge with the file on disk asks about, per file (documents.ts). */
  questions: Record<string, MergeQuestion[]>;
  cursor: { line: number; column: number } | null;
  problems: { errors: number; warnings: number };
  /** Spelling and grammar: each open file's mistakes, counted (proofing.ts). */
  proofing: ProofingState;
  compile: { status: 'idle' | 'compiling' | 'ok' | 'error'; pages?: number; words?: number };
  preview: { status: 'off' | 'starting' | 'ready' | 'error'; url?: string; error?: string };
  agent: {
    status: 'off' | 'starting' | 'ready' | 'error';
    error?: string;
    /** It didn't start because it isn't signed in (Settings ▸ Assistant signs in). */
    signedOut?: boolean;
    /** It didn't start because it isn't on the Mac yet: Foreword can install its own copy. */
    notInstalled?: boolean;
    /** Starting with its own sign-in (Antigravity's, with Google): waiting for the author, in the browser. */
    signingIn?: boolean;
    connection: 'open' | 'lost' | 'unknown';
    models: ModelInfo[];
    model: ModelRef | null;
    recentModels: ModelRef[];
    /** The model's levels of effort (none: it has no such setting), and the one in use (or for the next conversation). */
    efforts: EffortOption[];
    effort: string | null;
    /** The task shown (tasks.ts): Foreword's, whichever assistant it's with. */
    taskId: string | null;
    /** Its conversation with the assistant running now (null: none yet; the next message starts one). */
    sessionId: string | null;
    title: string | null;
    running: boolean;
    items: ChatItem[];
    attachments: Attachment[];
    /** A change the next message asks about (Ask About This Change), from History. */
    change: ChangeNote | null;
    /** Files for the next message (dropped, pasted or picked), already in the book. */
    files: AttachedFile[];
    /** The current selection (editor, or mapped from the preview): sent with each message unless dismissed. */
    selection: { attachment: Attachment; from: 'editor' | 'preview' } | null;
    /** A selection the author dismissed for now (key: label + text; until it changes). */
    selectionDismissed: string | null;
    /** The mode the chat is in: the one chosen, or in Auto the one the last message went in (Write, Ask, Discuss, Review, Options or Figures). */
    mode: AgentMode;
    /** Auto (the default): Foreword picks the mode for each message typed (auto-mode.ts); `mode` is the last one picked. */
    auto: boolean;
    /** In Auto, the mode for the next message typed, when a card handed it over in its own (Continue in chat). */
    autoFor: AgentMode | null;
    /** The assistant, model and effort the modes run on: the usual one, and the modes pinned to their own (mode-setups.ts; kept on this Mac). */
    setups: Setups;
    /** This book's conversations (tasks), newest first. */
    tasks: TaskSummary[];
    /** Input tokens of the latest call: how full the context window is. */
    contextTokens: number | null;
    compacting: boolean;
    /** What the running turn is doing right now (the chat's live progress line). */
    activity: Activity | null;
    /** Messages sent during a turn, waiting for it (queue) or for its next step (steer). */
    queued: QueuedMessage[];
    /** Other conversations still at work, or waiting on the author, while another is shown. */
    background: Record<string, BackgroundTask>;
    /** A whole-book report's read, chapter by chapter, before its message goes (report-read.ts); null when none runs. */
    reading: BookRead | null;
    /** The last turn was stopped or failed: it can be resumed (with the model chosen now). */
    stopped: boolean;
  };
  perf: { input: Stat; preview: Stat };
  toast: { text: string; tone: 'info' | 'error'; actions?: ToastAction[] } | null;
  /** What the author allowed for each task (by conversation), and how the command rules have been used. */
  taskRules: Record<string, TaskRules>;
  ruleStats: Record<string, RuleStat>;
  /** UI zoom factor (1 = 100%). */
  zoom: number;
  settings: AppSettings;
  settingsOpen: boolean;
  /** The tour's step, while it's on (see app/tour.ts). */
  tour: number | null;
  /** Foreword's update (the same in every window), and whether its dialog is open. */
  update: UpdateState | null;
  updateDialog: boolean;
  /** About Foreword (the app menu's first item). */
  aboutOpen: boolean;
  /** The Settings page to open at (null: the one last shown). */
  settingsPage: SettingsPage | null;
  newBookOpen: boolean;
  /** The New Book dialog's tab: books from a template, papers, or the samples. */
  newBookTab: NewBookTab;
  /** "Typst basics" is in front: its tab (or a dialog on the welcome screen). */
  guideOpen: boolean;
  /** Recently opened books, newest first. */
  recent: string[];
  /** A one-line text question (our own dialog: WKWebView has no window.prompt). */
  prompt: PromptRequest | null;
  /** `.foreword.json` of the open workspace. */
  project: { settings: ProjectSettings; raw: Record<string, unknown>; hash: string | null; error: string | null };
  /** The colour VS Code's Peacock gives the book (`peacock.color` in its .vscode/settings.json), if any. */
  peacockColor: string | null;
  exporting: boolean;
  /**
   * WRITING_STYLE.md: whether it exists, and whether the user dismissed the
   * setup prompt. `drafting`: the conversation drafting it from the chapters
   * ('' while it starts), until the guide is written.
   */
  styleGuide: { exists: boolean; chars: number; dismissed: boolean; drafting: string | null; draftKind: StyleDraftKind };
  /** AGENT_STYLE.md, how the assistant talks with the author in this book: whether it's there, and whether it says anything (not only comments). */
  agentStyleFile: { exists: boolean; says: boolean };
  history: HistoryState;
  /** The author's own Git repository, if the book is in one. */
  git: GitState;
  /** Runnable code examples in the book. */
  code: CodeState;
  /** TODOs left in the book's files. */
  todos: Todo[];
  /**
   * The To do tab: the book's TODOs or one chapter's (`chapter`: the one
   * picked above the list; null, the one being written in), the one picked,
   * and those marked done there, struck through until the tab is left.
   */
  todoTab: { scope: TodoScope; chapter: string | null; selected: TodoRef | null; done: DoneTodo[] };
  /**
   * The report tab (ReportTab.tsx): the report shown, read from its file in
   * .foreword/reports (null: none yet, or the book as it is now), the book's
   * reports, newest first, the count its chart shows, and the book's numbers
   * now, when it shows those.
   */
  reportTab: { path: string | null; report: SavedReport | null; reports: ReportEntry[]; metric: string | null; now: ReportNumbers | null; loading: boolean };
  /**
   * Review comments (beside the text, in .foreword/review.json), and the one
   * being written in the editor (a passage of the open file).
   */
  review: { comments: ReviewComment[]; draft: { path: string; start: number; end: number } | null; busy: string[] };
  /**
   * What the preview shows: the book (null: all of it or one chapter, as
   * previewScope says), or a Typst file on its own (the cover, with guides;
   * any file outside the book: preview-files.ts).
   */
  previewFile: string | null;
  /**
   * Of the book, all of it or only the chapter being edited: this window's
   * choice (the switch above the preview), kept with its book.
   */
  previewScope: PreviewScope;
  /**
   * The chapter the preview shows, when it shows only one (previewScope
   * "chapter": chapter-preview.ts); null when it shows the whole book.
   */
  previewChapter: string | null;
  /** The book's page count, last seen while previewing the book (for the cover's spine). */
  bookPages: number | null;
  coverDialogOpen: boolean;
  /** Writing Style Guide Templates: pick one to start WRITING_STYLE.md from. */
  styleTemplatesOpen: boolean;
  /** Export EPUB: which kind, then the result. */
  epubOpen: boolean;
  /** The book's names for its files (chapters, headings): how the chat describes tool calls. */
  names: BookNames;
  /** The book's imports, which the chat's formulas and Typst blocks are set with (null: none, or no book). */
  snippetBook: SnippetBook | null;
  /** ⌘P: go to a file by name; ⇧⌘P: run a command; ⌃R: open a recent book. What it was opened for (false: closed). */
  quickOpen: false | QuickOpenMode;
  /** The settings file: where it is, and why it can't be used (if so). */
  configFile: { path: string; error: string | null } | null;
  /** Foreword installing its own copy of an assistant (install.rs), or why it couldn't. */
  assistantDownload: ({ kind: AssistantId; error?: string } & Partial<DownloadProgress>) | null;
  /** Bumped when the assistant's marks change (the editor repaints them). */
  aiMarks: number;
  /** Print with Mixam: the print files and the checks on them. */
  print: {
    open: boolean;
    status: 'idle' | 'working' | 'done';
    checks: Check[];
    files: { interior?: string; cover?: string };
    facts?: PrintFacts;
  };
  /** Left pane: the file tree, the book's history, its code examples, or its TODOs. */
  sidebar: 'files' | 'contents' | 'search' | 'spelling' | 'history' | 'tasks' | 'code' | 'todos' | 'review' | 'git';
  /** Each Typst file's headings and about how many words it has (the Contents view). */
  contents: Record<string, FileContents>;
  /** The Search view: what's searched for, how, and what it found. */
  search: SearchState;
};

const initialState: StudioState = {
  launch: null,
  tools: null,
  workspace: null,
  opening: null,
  openError: null,
  tabs: [],
  active: null,
  viewTab: null,
  dirty: {},
  conflicts: {},
  questions: {},
  cursor: null,
  problems: { errors: 0, warnings: 0 },
  proofing: initialProofing,
  compile: { status: 'idle' },
  preview: { status: 'off' },
  agent: {
    status: 'off',
    connection: 'unknown',
    models: [],
    model: null,
    recentModels: readJson<ModelRef[]>('studio.recentModels') ?? [],
    efforts: [],
    effort: null,
    taskId: null,
    sessionId: null,
    title: null,
    running: false,
    items: [],
    attachments: [],
    change: null,
    files: [],
    selection: null,
    selectionDismissed: null,
    mode: 'write',
    auto: true,
    autoFor: null,
    // Read at init (readSetups).
    setups: { usual: null, pins: {} },
    tasks: [],
    contextTokens: null,
    compacting: false,
    activity: null,
    queued: [],
    background: {},
    reading: null,
    stopped: false,
  },
  perf: { input: { p50: null, p95: null, n: 0 }, preview: { p50: null, p95: null, n: 0 } },
  toast: null,
  taskRules: {},
  ruleStats: loadRuleStats(),
  zoom: 1,
  settings: loadSettings(),
  settingsOpen: false,
  tour: null,
  search: initialSearch,
  contents: {},
  update: null,
  updateDialog: false,
  aboutOpen: false,
  settingsPage: null,
  newBookOpen: false,
  newBookTab: 'book',
  guideOpen: false,
  prompt: null,
  recent: readJson<string[]>('studio.recentWorkspaces') ?? [],
  project: { settings: {}, raw: {}, hash: null, error: null },
  peacockColor: null,
  exporting: false,
  styleGuide: { exists: false, chars: 0, dismissed: false, drafting: null, draftKind: 'draft' },
  agentStyleFile: { exists: false, says: false },
  history: initialHistory,
  git: initialGit,
  code: initialCode,
  todos: [],
  todoTab: { scope: 'chapter', chapter: null, selected: null, done: [] },
  reportTab: { path: null, report: null, reports: [], metric: null, now: null, loading: false },
  review: { comments: [], draft: null, busy: [] },
  previewFile: null,
  previewScope: 'book',
  previewChapter: null,
  bookPages: null,
  coverDialogOpen: false,
  styleTemplatesOpen: false,
  epubOpen: false,
  print: { open: false, status: 'idle', checks: [], files: {} },
  aiMarks: 0,
  names: NO_NAMES,
  snippetBook: null,
  configFile: null,
  assistantDownload: null,
  quickOpen: false,
  sidebar: 'files',
};

const LAST_WORKSPACE = 'studio.lastWorkspace';
/** The sidebar's views, for one kept with a book. */
const SIDEBAR_VIEWS: readonly StudioState['sidebar'][] = ['files', 'contents', 'search', 'spelling', 'history', 'tasks', 'code', 'todos', 'review', 'git'];
const MODEL_KEY = 'studio.model';
/** The effort chosen for each model (effortKey → level). */
const EFFORTS_KEY = 'studio.efforts';
/** What the modes not pinned run on (mode-setups.ts), for every window: each reads it when it needs it. */
const USUAL_SETUP_KEY = 'studio.usualSetup';
/** The modes pinned to their own assistant, model and effort. */
const MODE_PINS_KEY = 'studio.modePins';
/** Before pins: each mode's last setup (fromModeSetups), read once. */
const OLD_SETUPS_KEY = 'studio.modeSetups';
/** Each assistant's models as last listed, and each model's levels of effort: the selection card's menu offers another assistant's while this one runs. */
const MODEL_LISTS_KEY = 'studio.modelLists';
const EFFORT_LISTS_KEY = 'studio.effortLists';
/** How long ⇧Tab may rest on a mode before its assistant, model and effort come in (ms). */
const SETUP_DELAY = 350;
const ZOOM_KEY = 'studio.zoom';
const RECENT_KEY = 'studio.recentWorkspaces';
export const NEW_BOOK_PARENT = 'studio.newBookParent';
/** The window's book across Reload Window (sessionStorage: this window's page only). */
const RELOAD_KEY = 'studio.reloadWorkspace';
/** Per book: where its PDF was last exported (the Save dialog starts there). */
const EXPORT_TARGETS_KEY = 'studio.exportTargets';

/** How many of the assistant's latest versions of a file are marked in the editor. */
const AI_EDIT_VERSIONS = 12;

/** How many of the book's conversations the Tasks view lists, and how many Foreword remembers things about. */
const TASK_LIMIT = 500;
const TASK_RECORDS = 1000;
/** A whole-book report's read: how long one chapter may take, how few chapters a book can have for it, and where reading speeds are kept. */
const READ_RATES_KEY = 'studio.readRates';
const READ_TIMEOUT = 8 * 60_000;
const READ_AT_LEAST = 3;

/** A picture or PDF named in the text (⌘-click): an empty model stands in for it, since Monaco only links to one. */
const VIEWER_SCHEME = 'foreword-viewer';

export const AUTHOR_KEY = 'studio.author';
const tabsKey = (root: string) => `studio.tabs:${root}`;
/** Per book: where the preview was, in the book, its cover, and each chapter shown alone ("chapter:<path>"). */
const previewPlaceKey = (root: string) => `studio.previewPlace:${root}`;
/** Per book: the chapter the preview last showed alone. */
const previewChapterKey = (root: string) => `studio.previewChapter:${root}`;
/** Per book: its numbers when it was last typeset whole for them (BookNumbers), so a chapter shown alone has them at once. */
const bookNumbersKey = (root: string) => `studio.bookNumbers:${root}`;
/**
 * What the book's references read as, the whole book typeset (bookNumbersText),
 * and the hash of each of its files' texts then: they're out of date for a
 * chapter shown alone when a file outside it has changed since.
 */
type BookNumbers = { hashes: Record<string, number>; numbers: Map<string, BookNumber> };
let seq = 0;
/** This page's, so ids made after a reload never meet a kept chat's (tasks.rs). */
const PAGE = Date.now().toString(36);
const uid = (p: string) => `${p}${PAGE}_${++seq}`;

/** Wait until OpenCode reports the session idle (e.g. after compaction), up to a minute. */
async function waitIdle(agent: AgentAdapter, sessionId: string) {
  for (let i = 0; i < 120 && (await agent.isRunning(sessionId).catch(() => false)); i++) await new Promise((r) => setTimeout(r, 500));
}

function readJson<T>(key: string): T | null {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
}
function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}
/** A sessionStorage value, removed as it's read (null: none). */
function takeSession(key: string): string | null {
  try {
    const v = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    return v;
  } catch {
    return null;
  }
}

/** Whether two settings' command rules differ. */
const rulesDiffer = (a: { alwaysAllow?: string[]; neverAllow?: string[] }, b: { alwaysAllow?: string[]; neverAllow?: string[] }) =>
  (a.alwaysAllow ?? []).join('\n') !== (b.alwaysAllow ?? []).join('\n') || (a.neverAllow ?? []).join('\n') !== (b.neverAllow ?? []).join('\n');

/** What "allow for this task" lets in, for a request that isn't a command: its edits, that site, that folder or file. */
export function taskAllowance(action: string, resources: string[]): PermissionRule[] {
  const allow = (resource: string): PermissionRule => ({ action, resource, effect: 'allow' });
  switch (action) {
    case 'edit':
      // Outside the book (a full path): those files. In it, every change to the book's files, except .env files, which ask each time.
      if (resources.some((r) => r.startsWith('/'))) return resources.map(allow);
      return [allow('*'), { action, resource: '*.env', effect: 'ask' }, { action, resource: '*.env.*', effect: 'ask' }];
    case 'websearch':
      return [allow('*')];
    case 'webfetch':
      return resources.flatMap((r) => {
        try {
          const { origin } = new URL(r);
          return [allow(origin), allow(`${origin}/*`)];
        } catch {
          return [allow(r)];
        }
      });
    default:
      return resources.map(allow);
  }
}

/** That allowance in words, for the chat and the toast. */
export function taskAllowanceWords(action: string, resources: string[]): string {
  switch (action) {
    case 'edit':
      return resources.some((r) => r.startsWith('/')) ? `changes to ${resources.join(', ')}` : 'changes to the book’s files';
    case 'websearch':
      return 'web searches';
    case 'webfetch': {
      const hosts = [...new Set(resources.map((r) => (/^https?:\/\/([^/]+)/.exec(r)?.[1] ?? r)))];
      return `pages on ${hosts.join(', ')}`;
    }
    case 'external_directory':
      return `files in ${resources.join(', ')}`;
    case 'shell':
      return 'this command';
    default:
      return resources.length ? resources.join(', ') : 'this';
  }
}

export class Studio {
  readonly store = new Store<StudioState>(initialState);
  readonly events = new Emitter<{
    'focus-composer': [];
    /** ⇧⌘F: the Search view's box, with this text in it if any (the editor's selection). */
    'focus-search': [text: string | null];
    'focus-editor': [];
    /** `focus` false: the text goes in without taking the keyboard (the book opening with a message half written). */
    'fill-composer': [text: string, focus?: boolean];
    /** The selection bar's card, open on Revise, Options or Ask (the context menu, the command). */
    'selection-card': [kind: BarKind];
    /** A click in the preview, a native view whose clicks the page never sees. */
    'preview-click': [];
    'find-in-settings': [];
    'show-agent-pane': [];
    'show-explorer': [];
    'toggle-pane': [pane: 'explorer' | 'preview' | 'agent'];
    /** ⌘P, ⇧⌘P or ⌃R, pressed again while the box is open: it starts over in that mode. */
    'quick-open': [mode: QuickOpenMode];
    /** Next or Previous TODO while the To do tab is in front: the next row in its list (1) or the one before (-1). */
    'todo-tab-move': [step: 1 | -1];
  }>();
  readonly perf = new PerfTracker();
  readonly typst = new TypstService();
  docs: Documents | null = null;
  agent: AgentAdapter | null = null;
  editor: monaco.editor.IStandaloneCodeEditor | null = null;
  readonly git = new SourceControl({
    get: () => this.state.git,
    set: (patch) => {
      this.store.set((s) => ({ git: { ...s.git, ...patch } }));
      if ('view' in patch) {
        this.followChanges(GIT_TAB, patch.view, patch.view?.files === null);
        this.scheduleDiffRelease();
      }
    },
    buffer: (path) => this.docs?.get(path)?.model.getValue() ?? null,
    report: (text, tone) => this.toast(text, tone),
    confirm: (message, title, ok) => this.confirmAction(message, title, ok),
    prompt: (request) => this.prompt(request),
    keep: async (paths) => {
      // Unsaved words in an open file are part of what's discarded: saved first, so History has them.
      for (const p of paths) if (this.state.dirty[p]) await this.docs?.save(p);
      await this.history.checkpoint();
    },
    trash: async (path) => {
      this.store.set((s) => ({ dirty: { ...s.dirty, [path]: false } }));
      for (const t of this.tabsUnder(path)) await this.closeTab(t);
      await ipc.fsTrash(path);
    },
    discarded: async (paths, trashed) => {
      // One step for ⌘Z in each open file, as Revert File is.
      for (const p of paths) if (this.docs?.get(p)) await this.reloadFromDisk(p);
      await this.refreshFiles();
      const all = [...paths, ...trashed];
      const what = all.length === 1 ? all[0].slice(all[0].lastIndexOf('/') + 1) : `${all.length} files`;
      await this.history.checkpoint('restore', `Discarded the changes in ${what}`);
    },
    ignore: async (path) => {
      const line = `/${path}`;
      const add = (text: string) => (text.split('\n').includes(line) ? text : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
      const hash = await ipc.fsHash('.gitignore').catch(() => null);
      if (hash || this.docs?.get('.gitignore')) await this.editFile('.gitignore', add);
      else await ipc.fsWrite('.gitignore', add(''), null);
    },
  });
  private gitTimer: number | undefined;

  /** Source Control's status, soon after files change (saves, the assistant, another app). */
  private scheduleGitRefresh(delay = 800) {
    clearTimeout(this.gitTimer);
    this.gitTimer = window.setTimeout(() => void this.git.refresh(), delay);
  }

  readonly history = new History({
    get: () => this.state.history,
    set: (patch) => {
      this.store.set((s) => ({ history: { ...s.history, ...patch } }));
      if ('changes' in patch) {
        this.followChanges(HISTORY_TAB, patch.changes, patch.changes?.files === null);
        this.scheduleDiffRelease();
      }
      if ('diff' in patch) this.followChanges(HISTORY_FILE_TAB, patch.diff, true);
    },
    docs: () => this.docs,
    agentRunning: () => this.state.agent.running,
    report: (text, tone) => this.toast(text, tone),
  });
  /**
   * The message box's text, kept here so it survives the composer remounting
   * (collapsing the pane, opening a book) and can be filled before it mounts;
   * and with the book, so it's there when the book opens again.
   */
  get composerDraft() {
    return this.draft;
  }
  set composerDraft(text: string) {
    this.draft = text;
    if (this.bookStore && this.bookStore.session.draft !== text) this.bookStore.updateSession({ draft: text });
  }
  private draft = '';
  /** The open book's state as Foreword keeps it (book-state.ts): where the window was, its tasks, what's unsaved. */
  private bookStore: BookStore | null = null;
  readonly code = new CodeRunner({
    get: () => this.state.code,
    set: (patch) => this.store.set((s) => ({ code: { ...s.code, ...patch } })),
    root: () => this.state.workspace?.root ?? null,
    files: () => this.state.workspace?.files ?? [],
    docs: () => this.docs,
    editFile: async (path, transform) => {
      if (!(this.state.workspace?.files ?? []).includes(path) && !this.docs?.get(path)) {
        await ipc.fsWrite(path, transform(''), await ipc.fsHash(path));
        return true;
      }
      return this.editFile(path, transform);
    },
    confirm: (m, t, ok) => this.confirmAction(m, t, ok),
    toast: (text, tone) => this.toast(text, tone),
    notice: (text, tone, action) => this.pushItem({ kind: 'notice', id: uid('n'), tone, text, action }),
    refreshFiles: () => this.refreshFiles(),
  });
  private codeScanTimer: number | undefined;
  /** Spelling and grammar, for each open file (proofing.ts; the checking is in Rust, proof/). */
  readonly proofing = new Proofing({
    docs: () => this.docs,
    editor: () => this.writer()?.editor ?? null,
    options: () => {
      const { settings, project, workspace } = this.state;
      if (!workspace) return null;
      return proofOptions(settings, project.settings, bookLanguage(project.settings, this.typstLanguage, settings, navigator.language), []);
    },
    set: (update) => this.store.set((s) => ({ proofing: update(s.proofing) })),
    log: (text) => void ipc.uiLog(text),
    disableRule: (rule, scope) => {
      if (scope === 'book') void this.updateProjectSettings({ proofRules: { ...this.state.project.settings.proofRules, [rule]: false } }).then(() => this.proofing.recheckAll());
      else this.updateSettings({ proofRules: { ...this.state.settings.proofRules, [rule]: false } });
    },
    dialect: (hint) => this.offerDialect(hint),
    bookFiles: () => this.searchFiles().filter((p) => checkable(p, this.state.settings.checkCode)),
    get: () => this.state.proofing,
    openAt: async (path, start, end) => {
      await this.openFile(path);
      const model = this.editor?.getModel();
      if (!model || this.state.active !== path) return;
      const range = monaco.Range.fromPositions(model.getPositionAt(start), model.getPositionAt(end));
      this.editor!.setSelection(range);
      this.editor!.revealRangeInCenterIfOutsideViewport(range);
      this.editor!.focus();
    },
  });
  /** Books offered another English this session (offerDialect). */
  private dialectOffered = new Set<string>();

  /**
   * A book whose words are spelled as in British English, say, but checked as
   * American (its Typst says `lang: "en"`, the Mac is in en-US): offered, once a
   * session, to check it as British English (This book ▸ Spelling).
   */
  private offerDialect(hint: DialectHint) {
    const root = this.state.workspace?.root;
    if (!root || this.state.project.settings.language || this.dialectOffered.has(root)) return;
    this.dialectOffered.add(root);
    const name = languageName(hint.tag);
    const words = hint.words.map((w) => `“${w}”`).join(', ');
    this.toast(`Words like ${words} are spelled as in ${name}. Check this book as ${name}?`, 'info', [
      { label: `Use ${name}`, run: () => void this.updateProjectSettings({ language: hint.tag }) },
    ]);
  }
  /** The language the book's Typst sets (`set text(lang: "en", region: "gb")`), for spelling. */
  private typstLanguage: string | null = null;

  /** Look up the language the book's Typst sets again (its files saved, its settings read); a new one checks again. */
  private async refreshTypstLanguage() {
    const entry = this.state.workspace?.entry;
    const lang = entry ? await ipc.proofLanguage(entry).catch(() => null) : null;
    if (lang === this.typstLanguage) return;
    this.typstLanguage = lang;
    this.proofing.recheckAll();
  }
  /** The message of the agent turn in progress (names its history version). */
  private turnMessage = '';

  private viewStates = new Map<string, monaco.editor.ICodeEditorViewState | null>();
  /** What the editor marks in each file: Tinymist's errors and warnings (typstDiagnostics), and the references that go nowhere (refProblems). */
  private diagnostics = new Map<string, LspDiagnostic[]>();
  private typstDiagnostics = new Map<string, LspDiagnostic[]>();
  private previewBounds: Bounds | null = null;
  /** The last click in the preview: its height there (the preview's px), the words clicked, and when, for the jump it makes. */
  private previewClick: { y: number; text: string; at: number } | null = null;
  private previewVisible = true;
  private previewOpened = false;
  private pendingDisk = new Set<string>();
  private diskTimer: number | undefined;
  /** When a file last changed on disk (the assistant's edits, say): Tinymist hears of it a moment later. */
  private lastDiskChange = 0;
  /** Typesets that worked since Tinymist started, and the headings as the latest one placed them (Tinymist sends them while the preview is connected). */
  private typesets = 0;
  private pageOutline: { items: OutlineItem[]; typeset: number } | null = null;
  private unsubscribeAgent: (() => void) | null = null;
  /** Which program the running assistant is (Settings ▸ Assistant). */
  private agentKind: AssistantId | null = null;
  /** A new OpenCode was chosen while the assistant worked: start it once the turn is over. */
  private restartAgentWhenIdle = false;
  /** Errors already shown for the current turn (OpenCode reports a failure more than once). */
  private turnErrors = new Set<string>();
  /** Tool calls in flight: name and input, for when their result arrives. */
  private toolCalls = new Map<string, { name: string; input?: unknown }>();
  private styleGuideText: string | null = null;
  /** AGENT_STYLE.md as it is on disk (null: none). */
  private agentStyleText: string | null = null;
  /** Options mode: the passage the current turn's options replace. */
  private optionsTurn: OptionsTurn | null = null;
  /** The same for each message queued in Options mode, until it's handed to the conversation. */
  private queuedOptions = new Map<string, OptionsTurn | null>();
  /** The same for each conversation left while at work, by its id: its replies get it when its task is shown again. */
  private awayOptions = new Map<string, OptionsTurn | null>();
  /** Options passages, followed through edits (OptionsState's `passage`). */
  private passages = new Map<string, OptionPassage>();
  private syncTimer: number | undefined;
  /** Cursor moves caused by a preview click must not bounce back to the preview. */
  private suppressSyncUntil = 0;
  private syncRun = 0;
  /** Zoom used to convert CSS pixels to window points for the preview webview. */
  zoomFactor = 1;
  /**
   * Where the page's viewport starts inside the window, in points. The main
   * webview spans the window; WebKit insets the page below an opaque title bar
   * (32 pt on macOS 26) but not below ours, which is transparent (lib.rs). The
   * preview webview is placed in window coordinates, so it must add this inset.
   */
  viewportInset = { top: 0, left: 0 };
  /** The title bar's height and the room its window buttons need, in points. */
  private titleBar = { height: 32, buttons: 0 };
  private insetTimer: number | undefined;
  private lastZoom = { action: '', at: 0 };
  private jumpWaiters = new Set<() => void>();

  constructor() {
    // Whenever a dialog opens or closes (any of them), the preview hides or shows.
    let dialog = false;
    this.store.subscribe(() => {
      if (this.dialogOpen() !== dialog) {
        dialog = !dialog;
        this.syncPreviewVisibility();
      }
    });
    // Auto save follows its setting (Settings, the settings file, the assistant's tools).
    let autoSave = -1;
    this.store.subscribe(() => {
      if (this.state.settings.autoSaveMinutes === autoSave) return;
      autoSave = this.state.settings.autoSaveMinutes;
      window.clearInterval(this.autoSaveTimer);
      if (autoSave > 0) this.autoSaveTimer = window.setInterval(() => void this.autoSave(), autoSave * 60_000);
    });
    // A preview of one chapter follows the editor into another chapter.
    let active: string | null = null;
    this.store.subscribe(() => {
      if (this.state.active === active) return;
      active = this.state.active;
      this.scheduleChapterPreview(0);
    });
    // The shown task's chat is kept as it changes (tasks.rs), within a second while a reply comes in, a message
    // the author sends at once; and as the window goes. A crash or a force quit loses that second at most.
    let chat: ChatItem[] | null = null;
    let wasRunning = false;
    this.store.subscribe(() => {
      const { taskId, items, running } = this.state.agent;
      if (!taskId || (items === chat && running === wasRunning)) return;
      const sent = items.at(-1)?.kind === 'user' && chat?.at(-1)?.id !== items.at(-1)?.id;
      chat = items;
      wasRunning = running;
      if (sent) this.keepChat();
      else this.chatTimer ??= window.setTimeout(() => this.keepChat(), running ? 1000 : 300);
    });
    // Which task the chat shows, the sidebar's view and what the preview shows (the book, one chapter, a file on its own): kept with the book as they change.
    this.store.subscribe(() => {
      const book = this.bookStore;
      const s = this.state;
      if (!book || s.workspace?.root !== book.root) return;
      const now: Partial<BookSession> = { task: s.agent.taskId, sidebar: s.sidebar, previewFile: s.previewFile, previewScope: s.previewScope };
      if (now.task !== book.session.task || now.sidebar !== book.session.sidebar || now.previewFile !== book.session.previewFile || now.previewScope !== book.session.previewScope) book.updateSession(now);
    });
    window.addEventListener('pagehide', () => {
      this.keepChat();
      this.keepViews();
      void this.bookStore?.flush();
    });
    this.typst.on('diagnostics', (uri, list) => this.onDiagnostics(uri, list));
    this.typst.on('outline', (items) => (this.pageOutline = { items, typeset: this.typesets }));
    this.typst.on('compile', (s) => {
      const status = s.status === 'compiling' ? 'compiling' : s.status === 'compileSuccess' ? 'ok' : 'error';
      if (status === 'ok') this.typesets++;
      this.store.set((st) => ({
        compile: {
          status,
          pages: s.pageCount || st.compile.pages,
          words: s.wordsCount?.words ?? st.compile.words,
        },
        ...(!st.previewFile && !st.previewChapter && s.pageCount ? { bookPages: s.pageCount } : {}),
      }));
    });
    this.typst.on('scrollSource', (jump) => {
      // While mapping a preview selection, jumps are caught, not shown.
      if (this.jumpCatcher) return this.jumpCatcher(jump);
      void this.revealSource(jump);
    });
    this.typst.on('closed', () => {
      if (this.store.get().workspace) {
        this.store.set({ preview: { status: 'error', error: 'Tinymist stopped. Editing still works; restart the preview to continue.' } });
        this.syncPreviewVisibility();
      }
    });
    void getCurrentWebview().listen<string>('menu', (e) => void this.menuCommand(e.payload));
    // File → Open Recent: a book no window has (the app brings forward one that does).
    void getCurrentWebview().listen<string>('open-recent', (e) => void this.openWorkspace(e.payload));
    // The update is the app's: any window's check, download or install shows in all of them.
    void listen<UpdateState>('update', (e) => this.store.set({ update: e.payload }));
    // A word added to a dictionary, in any window: check again.
    void listen('proofing:words', () => this.proofing.recheckAll());
    void getCurrentWebview().listen<{ tag?: string; x?: number; y?: number; text?: string; selection?: string; page?: number; offset?: number }>('preview:report', (e) => {
      if (e.payload?.tag === 'loaded') this.configurePreview({ place: true });
      if (e.payload?.tag === 'place') this.rememberPreviewPlace(e.payload);
      if (e.payload?.tag === 'jump') for (const w of [...this.jumpWaiters]) w();
      if (e.payload?.tag === 'click') {
        this.previewClick = { y: e.payload.y ?? 0, text: e.payload.text ?? '', at: performance.now() };
        this.events.emit('preview-click');
        void this.revealClickedRef();
      }
      if (e.payload?.tag === 'contextmenu') void this.previewContextMenu(e.payload.x ?? 0, e.payload.y ?? 0, e.payload.selection ?? '');
      if (e.payload?.tag === 'selection') void this.previewSelection(e.payload as { text: string; end?: boolean });
    });
    void getCurrentWebview().listen<number[]>('perf:preview-paint', (e) => {
      this.perf.previewPainted(e.payload);
      this.publishPerf();
      if (this.store.get().preview.status === 'starting') this.store.set((s) => ({ preview: { ...s.preview, status: 'ready' } }));
    });
  }

  get state() {
    return this.store.get();
  }

  /** What each item of the menu bar does (src-tauri/src/menu.rs lists the ids). */
  readonly menuCommands: Record<string, () => unknown> = {
    settings: () => this.openSettings(),
    about: () => this.openAbout(),
    'check-updates': () => this.checkForUpdates({ dialog: true }),
    // File
    'new-book': () => this.openNewBook(),
    'new-chapter': () => this.newChapter(),
    'new-file': () => this.newFile(),
    'open-book': () => this.chooseWorkspace(),
    'open-recent-more': () => this.openRecentPicker(),
    'clear-recent': () => this.clearRecent(),
    'go-to-file': () => this.openQuickOpen(),
    save: () => this.save(),
    'save-all': () => this.saveAll(),
    'close-tab': () => this.tabCommand('close'),
    'reopen-tab': () => this.tabCommand('reopen'),
    // Edit
    find: () => (this.state.settingsOpen ? this.events.emit('find-in-settings') : this.editorAction('actions.find')),
    'find-in-book': () => this.showSearch(),
    replace: () => this.editorAction('editor.action.startFindReplaceAction'),
    'format-document': () => this.formatDocument(),
    'next-spelling': () => this.nextSpelling(),
    'prev-spelling': () => this.nextSpelling(true),
    'add-comment': () => this.addComment(),
    // View
    'command-palette': () => this.openCommandPalette(),
    'toggle-sidebar': () => this.events.emit('toggle-pane', 'explorer'),
    'toggle-preview': () => this.events.emit('toggle-pane', 'preview'),
    'toggle-assistant': () => this.events.emit('toggle-pane', 'agent'),
    'show-files': () => this.revealSidebar('files'),
    'show-contents': () => this.revealSidebar('contents'),
    'show-review': () => this.showReview(),
    'show-history': () => this.revealSidebar('history'),
    'show-tasks': () => this.showTasks(),
    'show-git': () => this.revealSidebar('git'),
    'show-todo-tab': () => this.openTodoTab(),
    'show-reports': () => void this.openReport(),
    'show-in-preview': () => this.syncPreviewToCursor(),
    'show-spelling': () => this.revealSidebar('spelling'),
    'zoom-in': () => this.zoom('in', 'menu'),
    'zoom-out': () => this.zoom('out', 'menu'),
    'zoom-reset': () => this.zoom('reset', 'menu'),
    // Book
    'export-pdf': () => this.exportPdf(),
    'export-epub': () => this.openEpubDialog(),
    'open-pdf': () => this.openExportedPdf(),
    'print-mixam': () => this.openPrint(),
    'design-cover': () => this.openCoverDialog(),
    'style-guide': () => this.openStyleGuide(),
    'name-version': () => this.nameVersion(),
    'setup-code': () => this.openCodeExamples(),
    'add-makefile': () => (this.state.workspace?.files.includes('Makefile') ? this.openFile('Makefile') : this.addMakefile()),
    'book-settings': () => this.openSettings('book'),
    // Assistant
    'new-task': () => this.newTask(),
    'task-done': () => this.finishTask(),
    'ask-selection': () => this.attachSelection(),
    'fix-comments': () => this.runSlash('/fix'),
    stop: () => this.cancel(),
    permissions: () => this.openSettings('permissions'),
    // Window, Help
    'prev-tab': () => this.tabCommand('prev'),
    'next-tab': () => this.tabCommand('next'),
    'typst-guide': () => this.openGuide(),
    'take-tour': () => this.startTour(),
  };

  /** Commands that need a book open do nothing without one (the menu bar can't grey them out). */
  private static readonly WITHOUT_A_BOOK = new Set(['settings', 'command-palette', 'new-book', 'open-book', 'open-recent-more', 'clear-recent', 'zoom-in', 'zoom-out', 'zoom-reset', 'typst-guide', 'toggle-sidebar', 'toggle-preview', 'toggle-assistant']);

  async menuCommand(id: string) {
    if (!this.state.workspace && !Studio.WITHOUT_A_BOOK.has(id)) return;
    try {
      await this.menuCommands[id]?.();
    } catch (e) {
      this.toast(errorMessage(e), 'error');
    }
  }

  /** A sidebar view, showing the sidebar if it was hidden. */
  revealSidebar(view: StudioState['sidebar']) {
    this.events.emit('show-explorer');
    this.showSidebar(view);
  }

  /** Run one of the editor's own actions (Find, Replace) from the menu bar or the command palette, where the author is writing. */
  editorAction(id: string) {
    const editor = this.writer()?.editor;
    if (!editor) return;
    editor.focus();
    // Monaco's newer actions (Peek References, Go to Definition) aren't found by getAction, only run by their id.
    const action = editor.getAction(id);
    if (action) void action.run();
    else editor.trigger('command-palette', id, null);
  }

  /** The writing style guide, created from the template if there isn't one. */
  async openStyleGuide() {
    if (this.state.styleGuide.exists) await this.openFile(STYLE_GUIDE_FILE);
    else this.openStyleTemplates();
  }

  /** Name the current version (as History's "Name this version…" does). */
  async nameVersion() {
    if (this.state.history.status !== 'ready') return;
    const name = await this.prompt({ title: 'Name this version', label: 'Name', placeholder: 'e.g. Draft 2 sent to editor', okLabel: 'Save' });
    if (!name?.trim()) return;
    await this.history.saveNamed(name.trim());
    this.revealSidebar('history');
  }

  /** Runnable code examples: set them up if needed, and show the Code view. */
  async openCodeExamples() {
    if (!this.state.code.setUp) await this.code.setUp();
    this.revealSidebar('code');
  }

  // ---- startup / workspace ----------------------------------------------------

  async init() {
    const launch = await ipc.launchOptions();
    this.store.set({ launch });
    const zoom = readJson<number>(ZOOM_KEY);
    if (zoom && zoom !== 1) await this.setZoom(zoom, { persist: false }).catch(() => {});
    // The settings file wins over this machine's cached copy; edits made elsewhere apply on return.
    await this.loadConfig();
    this.setAgent({ setups: this.readSetups() });
    // File → Open Recent offers the recent books, and the Dock's menu, each in a window of its own.
    void ipc.recentBooks(this.state.recent).catch(() => {});
    // Another window changed what a mode runs on: the mode menu says so here too. Or opened a book: it's recent here too.
    window.addEventListener('storage', (e) => {
      if (e.key === USUAL_SETUP_KEY || e.key === MODE_PINS_KEY) this.setAgent({ setups: this.readSetups() });
      if (e.key === RECENT_KEY) this.store.set({ recent: readJson<string[]>(RECENT_KEY) ?? [] });
    });
    // When the author last typed in the book (an editor), so a report that's ready doesn't take the tab from under them.
    document.addEventListener('keydown', (e) => {
      if (e.target instanceof Element && e.target.closest('.monaco-editor')) this.typedAt = Date.now();
    }, true);
    window.addEventListener('focus', () => {
      void this.loadConfig();
      // Commits made in a terminal or another app while this window was in the background.
      if (this.state.workspace) this.scheduleGitRefresh(0);
      // Pages can come back blank; redraw them (also on the preview's own return, see preview.rs).
      if (this.previewOpened) void ipc.previewEval("window.dispatchEvent(new Event('resize'))").catch(() => {});
    });
    await this.refreshViewportInset();
    // The inset changes with the title bar (e.g. full screen hides it).
    window.addEventListener('resize', () => {
      clearTimeout(this.insetTimer);
      this.insetTimer = window.setTimeout(() => void this.refreshViewportInset(), 100);
    });
    ipc.toolsStatus().then((tools) => this.store.set({ tools }));
    void ipc.updateState().then((update) => {
      this.store.set({ update });
      // At start, once (the first window), a few seconds in: a new version offered, unless it was skipped.
      if (getCurrentWebview().label === 'main' && !launch.selftestOut && !launch.fresh && update.installable && this.state.settings.checkForUpdates && update.status === 'idle') {
        window.setTimeout(() => void this.checkForUpdates({ dialog: false }), 4000);
      }
    });
    // A new window starts on the welcome screen, not the last book (open in the first window).
    // After Reload Window, the window's own book ('' for none). A window brought back as it was left, its own.
    const reloaded = takeSession(RELOAD_KEY);
    const initial = reloaded !== null ? reloaded || null : (launch.workspace ?? (launch.restored ? launch.restore : launch.fresh ? null : localStorage.getItem(LAST_WORKSPACE)));
    if (initial) await this.openWorkspace(initial);
  }

  async chooseWorkspace() {
    const picked = await openDialog({ directory: true, multiple: false, title: 'Open Typst project folder' });
    if (typeof picked === 'string') await this.openWorkspace(picked);
  }

  async openWorkspace(path: string) {
    // Each book opens in one window; asking first keeps this window's book if it's elsewhere.
    if (await ipc.workspaceElsewhere(path).catch(() => false)) {
      this.toast(`${path.slice(path.lastIndexOf('/') + 1)} is open in another window.`);
      return;
    }
    await this.closeWorkspace();
    this.store.set({ opening: path, openError: null });
    const changes = new Channel<string[]>();
    changes.onmessage = (paths) => this.onDiskChange(paths);
    let info: WorkspaceInfo;
    try {
      info = await ipc.workspaceOpen(path, changes);
    } catch (e) {
      this.store.set({ opening: null, openError: `Couldn't open ${path}: ${errorMessage(e)}` });
      return;
    }
    // Self-tests run against scratch folders: keep them out of the author's recent books.
    if (!this.state.launch?.selftestOut) {
      localStorage.setItem(LAST_WORKSPACE, info.root);
      // The list as kept, not as this window last read it: other windows open books too.
      const recent = [info.root, ...(readJson<string[]>(RECENT_KEY) ?? []).filter((r) => r !== info.root)].slice(0, 8);
      writeJson(RECENT_KEY, recent);
      this.store.set({ recent });
      void ipc.recentBooks(recent).catch(() => {});
    }
    // The book as it was left (book-state.ts): its tabs and where in them, its tasks, what wasn't saved, and the chat it showed.
    const book = await BookStore.open(info.root, this.keptBefore(info.root));
    const shown = book.session.task;
    const kept = shown ? readKeptChat(await ipc.taskChatRead(shown).catch(() => null)) : null;
    // Another book chosen meanwhile: that one opens instead.
    if (this.state.opening !== path) return;
    this.docs = new Documents(info.root, this.typst, {
      onEdit: (p) => {
        this.keepUnsaved(p);
        this.perf.edit(() => this.publishPerf());
        // What Search found follows the text as it changes.
        if (this.state.search.query) this.scheduleSearch(500);
        if (p.endsWith('.typ')) {
          clearTimeout(this.codeScanTimer);
          this.codeScanTimer = window.setTimeout(() => {
            const doc = this.docs?.get(p);
            if (!doc) return;
            this.code.updateFile(p, doc.model.getValue());
            this.updateTodos(p, doc.model.getValue());
            this.store.set((s) => ({ contents: { ...s.contents, [p]: fileContents(doc.model.getValue()) } }));
          }, 400);
        }
        // A chapter shown alone is the main file with the others left out: it follows the main file's changes.
        if (p === this.state.workspace?.entry) this.scheduleChapterPreview();
        // Its labels and references (or a bibliography's keys): which references go nowhere.
        if (p.endsWith('.typ') || this.refs.hasBibliography(p)) this.scheduleRefs(p);
        // A "what changed" tab showing it as it is now: its words and counts follow.
        this.scheduleLiveDiff(p);
      },
      onDirtyChange: (p, dirty) => {
        this.store.set((s) => ({ dirty: { ...s.dirty, [p]: dirty } }));
        // Saved (or back as it is on disk): its unsaved text is no longer kept.
        if (!dirty) this.keepUnsaved(p, 0);
        // Saved: headings (and, for the main file, the chapter order) may have changed.
        if (!dirty && p.endsWith('.typ')) void this.refreshNames([p]);
        // Its headings and labels count for a chapter shown alone (its number, references to it).
        if (!dirty && p.endsWith('.typ')) this.scheduleChapterPreview();
        // It may set the book's language (`set text(lang: …)`).
        if (!dirty && p.endsWith('.typ')) void this.refreshTypstLanguage();
      },
      onConflict: (p, message) =>
        this.store.set((s) => {
          const conflicts = { ...s.conflicts };
          if (message) conflicts[p] = message;
          else delete conflicts[p];
          return { conflicts };
        }),
      onOpened: (doc) => this.proofing.opened(doc),
      onClosed: (p) => this.proofing.closed(p),
      onQuestions: (p, questions) =>
        this.store.set((s) => {
          const all = { ...s.questions };
          if (questions.length) all[p] = questions;
          else delete all[p];
          return { questions: all };
        }),
      agentAtWork: () => (this.assistantBusy ? ASSISTANT_NAMES[this.state.settings.assistant] : null),
    });
    this.bookStore = book;
    this.restoringTabs = true;
    const sidebar = SIDEBAR_VIEWS.find((v) => v === book.session.sidebar) ?? this.state.sidebar;
    // The whole book or one chapter, as this book was left; one never chosen starts as the setting every window shared had it.
    const previewScope = book.session.previewScope ?? this.formerPreviewScope ?? 'book';
    this.store.set({ workspace: info, opening: null, tabs: [], active: null, viewTab: null, guideOpen: false, sidebar, previewFile: book.session.previewFile, previewScope });
    if (shown) this.showKeptTask(shown, kept);
    // The message being written, not sent yet.
    if (book.session.draft) {
      this.draft = book.session.draft;
      this.events.emit('fill-composer', this.draft, false);
    }

    await this.loadProjectSettings();
    void this.loadPeacockColor();
    await this.loadStyleGuide();
    await this.loadAgentStyle();
    this.aiEdits.clear();
    this.aiReads = [];
    void this.refreshNames();
    // Before the preview starts (it waits for the bibliographies' keys).
    void this.updateRefs();
    void this.history.start(this.historyExcludes()).then(() => this.refreshAiEdits());
    void this.git.refresh();
    void this.code.scan();
    void this.scanTodos();
    void this.loadReview();
    void this.startTypst();
    // The assistant the mode runs on: its own if it's pinned, else the usual one (mode-setups.ts).
    this.forgetHandover();
    const own = this.setupFor(this.state.agent.mode)?.assistant;
    if (own && own !== this.state.settings.assistant) this.updateSettings({ assistant: own }, { restart: false });
    void this.startAgent();

    // Its tabs, each file's cursor and scroll as they were, and what was typed in them and not saved.
    const saved = book.session;
    for (const [p, view] of Object.entries(saved.views)) this.viewStates.set(p, view as monaco.editor.ICodeEditorViewState);
    const tabs = saved.tabs.filter((t) => info.files.includes(t));
    const fallback = info.entry ? [info.entry] : info.files.filter((f) => f.endsWith('.typ')).slice(0, 1);
    try {
      for (const t of tabs.length ? tabs : fallback) await this.openFile(t, { activate: false });
      if (this.bookStore === book) await this.restoreUnsaved(book.unsaved, info.files);
      const active = saved.active && this.state.tabs.includes(saved.active) ? saved.active : this.state.tabs[0];
      if (active && this.bookStore === book) await this.openFile(active);
    } finally {
      if (this.bookStore === book) this.restoringTabs = false;
    }
    this.persistTabs();
    // Someone new (this is the only book they've opened): the tour, once the window has settled.
    if (!this.state.launch?.selftestOut && shouldStartTour(tourSeen(), this.state.recent.length)) setTimeout(() => this.state.workspace?.root === info.root && this.startTour(), 1500);
  }

  // ---- search (the Search view, ⇧⌘F) ------------------------------------------------------

  private searchTimer = 0;
  private searchRun = 0;

  /** ⇧⌘F: the Search view, its box focused, with the editor's selection in it (one line of it). */
  showSearch() {
    this.revealSidebar('search');
    const editor = this.writer()?.editor;
    const selection = editor?.hasTextFocus() ? editor.getModel()?.getValueInRange(editor.getSelection()!) : '';
    this.events.emit('focus-search', selection && !selection.includes('\n') ? selection : null);
  }

  /** What to search for, and how: the book is searched again a moment after typing, at once for an option. */
  setSearch(patch: Partial<Pick<SearchState, 'query' | 'replace' | 'options'>>) {
    this.store.set((s) => ({ search: { ...s.search, ...patch } }));
    if ('query' in patch || 'options' in patch) this.scheduleSearch('query' in patch ? 200 : 0);
  }

  private scheduleSearch(delay: number) {
    clearTimeout(this.searchTimer);
    this.searchTimer = window.setTimeout(() => void this.runSearch(), delay);
  }

  /** The book's text files in reading order: the main file, its chapters as it includes them, then the rest by name. */
  private searchFiles(): string[] {
    const ws = this.state.workspace;
    if (!ws) return [];
    const skip = this.historyExcludes();
    const files = ws.files.filter((f) => SEARCHABLE.test(f) && !f.startsWith('.foreword/') && f !== PROJECT_FILE && !skip.some((x) => `/${f}`.startsWith(x)));
    const first = [ws.entry, ...this.state.names.chapters].filter((f): f is string => !!f && files.includes(f));
    return [...new Set([...first, ...files.filter((f) => !first.includes(f)).sort()])];
  }

  /** Search the book's text (open files as they are in the editor), up to SEARCH_LIMIT matches. */
  async runSearch() {
    const run = ++this.searchRun;
    const { query, options } = this.state.search;
    const re = searchPattern(query, options);
    const done = (patch: Partial<SearchState>) => run === this.searchRun && this.store.set((s) => ({ search: { ...s.search, searching: false, ...patch } }));
    if (!re) return done({ results: null, error: null, total: 0, capped: false });
    if ('error' in re) return done({ results: null, error: re.error, total: 0, capped: false });
    this.store.set((s) => ({ search: { ...s.search, searching: true, error: null } }));
    const results: FileMatches[] = [];
    let total = 0;
    for (const path of this.searchFiles()) {
      const text = await this.currentText(path);
      if (run !== this.searchRun) return;
      const matches = text == null ? [] : searchText(text, re, SEARCH_LIMIT - total);
      if (matches.length) results.push({ path, matches });
      total += matches.length;
      if (total >= SEARCH_LIMIT) break;
    }
    done({ results, total, capped: total >= SEARCH_LIMIT });
  }

  /** A match: its file in front, the match selected. */
  async revealMatch(path: string, match: SearchMatch) {
    await this.openFile(path);
    const editor = this.editor;
    if (!editor) return;
    const range = new monaco.Range(match.line, match.column, match.line, match.column + match.length);
    editor.setSelection(range);
    editor.revealRangeInCenterIfOutsideViewport(range);
    editor.focus();
  }

  /**
   * Replace every match in the book, after asking. History keeps a version of
   * the book from just before; open files can be undone in the editor too.
   */
  async replaceAll() {
    const { query, replace, options, results, total } = this.state.search;
    const re = searchPattern(query, options);
    if (!re || 'error' in re || !results?.length) return;
    const files = results.length;
    const what = `${total} match${total === 1 ? '' : 'es'} in ${files} file${files === 1 ? '' : 's'}`;
    const ok = await this.confirmAction(`Replace ${what} with “${replace}”?\n\nHistory keeps the book as it is now, so you can go back.`, 'Replace All', 'Replace All');
    if (!ok) return;
    await this.history.checkpoint().catch(() => null);
    let count = 0;
    for (const { path } of results) {
      try {
        await this.editFile(path, (text) => {
          const r = replaceText(text, re, replace, options);
          count += r.count;
          return r.text;
        });
      } catch (e) {
        this.toast(`Couldn't replace in ${path}: ${errorMessage(e)}`, 'error');
      }
    }
    this.toast(`Replaced ${count} match${count === 1 ? '' : 'es'} in ${files} file${files === 1 ? '' : 's'}.`);
    await this.runSearch();
  }

  // ---- the tour -----------------------------------------------------------------------

  /** The tour from its first step (Help ▸ Take the Tour, and a new author's first book). */
  startTour() {
    if (!this.state.workspace) return;
    this.store.set({ tour: 0, quickOpen: false, settingsOpen: false, guideOpen: false });
  }

  /** The next step (1) or the one before (−1); past the last, the tour ends. */
  tourStep(direction: 1 | -1) {
    const at = this.state.tour;
    if (at === null) return;
    const next = at + direction;
    if (next >= TOUR_STEPS.length) return this.endTour();
    this.store.set({ tour: Math.max(0, next) });
  }

  /** The tour is over (finished or skipped): it won't start by itself again. */
  endTour() {
    this.store.set({ tour: null });
    try {
      localStorage.setItem(TOUR_SEEN_KEY, '1');
    } catch {
      // Then it may offer itself again next time: harmless.
    }
  }

  /** Put text in the message box (without sending). */
  fillComposer(text: string) {
    this.composerDraft = text;
    this.events.emit('fill-composer', text);
  }

  // ---- small dialogs ------------------------------------------------------------------

  private promptResolve: ((value: string | null) => void) | null = null;

  /** Ask for a line of text (a few, with `multiline`). Resolves null if cancelled. */
  prompt(request: Omit<PromptRequest, 'value'> & { value?: string }): Promise<string | null> {
    this.promptResolve?.(null);
    this.store.set({ prompt: { value: '', ...request } });
    this.syncPreviewVisibility();
    return new Promise((resolve) => (this.promptResolve = resolve));
  }

  answerPrompt(value: string | null) {
    const resolve = this.promptResolve;
    this.promptResolve = null;
    this.store.set({ prompt: null });
    this.syncPreviewVisibility();
    resolve?.(value);
  }

  // ---- files: new, rename, duplicate, trash ---------------------------------------------

  /** The folder new files go in by default: the active file's folder. */
  private defaultFolder() {
    const a = this.state.active;
    return a?.includes('/') ? a.slice(0, a.lastIndexOf('/')) : '';
  }

  private static validName(name: string): string | null {
    const n = name.trim().replace(/^\/+|\/+$/g, '');
    if (!n || n.split('/').some((p) => !p || p === '.' || p === '..' || p.startsWith('.'))) return null;
    return n;
  }

  /** Apply a text transform to a file: in its buffer if open (saved unless it had unsaved edits), else on disk. */
  private async editFile(path: string, transform: (text: string) => string): Promise<boolean> {
    const doc = this.docs?.get(path);
    if (doc && this.docs) {
      const before = doc.model.getValue();
      const after = transform(before);
      if (after === before) return false;
      const wasDirty = this.docs.isDirty(doc);
      const edit = minimalEdit(before, after);
      if (edit) {
        const start = doc.model.getPositionAt(edit.start);
        const end = doc.model.getPositionAt(edit.end);
        // Its own step in the editor's undo, not part of what the author last typed.
        doc.model.pushStackElement();
        doc.model.pushEditOperations([], [{ range: monaco.Range.fromPositions(start, end), text: edit.text }], () => null);
        doc.model.pushStackElement();
      }
      if (!wasDirty) await this.docs.save(path);
      return true;
    }
    const { text, hash } = await ipc.fsRead(path);
    const after = transform(text);
    if (after === text) return false;
    await ipc.fsWrite(path, after, hash);
    return true;
  }

  /**
   * editFile through an open document, so Tinymist has the new text at once (a
   * disk write only reaches it through its file watcher, a moment later: too
   * late for an export straight after).
   */
  private async editForExport(path: string, transform: (text: string) => string): Promise<boolean> {
    await this.docs?.open(path);
    return this.editFile(path, transform);
  }

  private typFiles() {
    return (this.state.workspace?.files ?? []).filter((f) => f.endsWith('.typ'));
  }

  async newFile(folder = this.defaultFolder()) {
    const answer = await this.prompt({
      title: 'New file',
      label: 'Name',
      value: folder ? `${folder}/` : '',
      placeholder: 'e.g. notes.typ or chapters/epilogue.typ',
      okLabel: 'Create',
      help: `In the book’s folder, ${tildePath(this.state.workspace?.root ?? '')}. Folders in the name are created as needed.`,
    });
    const path = answer && Studio.validName(answer);
    if (answer && !path) return this.toast(`“${answer}” isn't a usable file name`, 'error');
    if (!path) return;
    try {
      if (path.includes('/')) await ipc.fsMkdir(path.slice(0, path.lastIndexOf('/'))).catch(() => {});
      await ipc.fsWrite(path, '', null);
      await this.refreshFiles();
      await this.openFile(path);
    } catch (e) {
      this.toast(`Couldn't create ${path}: ${errorMessage(e)}`, 'error');
    }
  }

  async newFolder(folder = this.defaultFolder()) {
    const answer = await this.prompt({
      title: 'New folder',
      label: 'Name',
      value: folder ? `${folder}/` : '',
      placeholder: 'e.g. figures',
      okLabel: 'Create',
      help: `In the book’s folder, ${tildePath(this.state.workspace?.root ?? '')}.`,
    });
    const path = answer && Studio.validName(answer);
    if (answer && !path) return this.toast(`“${answer}” isn't a usable folder name`, 'error');
    if (!path) return;
    try {
      await ipc.fsMkdir(path);
      await this.refreshFiles();
      this.toast(`Created ${path}/ (it shows in the file list once it has a file in it)`);
    } catch (e) {
      this.toast(`Couldn't create ${path}: ${errorMessage(e)}`, 'error');
    }
  }

  /** Open tabs inside `path` (a file or a folder). */
  private tabsUnder(path: string) {
    return this.state.tabs.filter((t) => t === path || t.startsWith(`${path}/`));
  }

  /**
   * Rename a file or folder (in place), then point every reference in the
   * book's .typ files at the new name, and move open tabs along. Refuses while
   * an affected file has unsaved edits.
   */
  async renamePath(path: string) {
    const ws = this.state.workspace;
    if (!ws) return;
    const name = path.split('/').pop()!;
    const dir = path.slice(0, path.length - name.length).replace(/\/$/, '');
    const answer = await this.prompt({ title: `Rename ${name}`, label: 'New name', value: name, okLabel: 'Rename', help: 'References to it in the book (#include, images…) are updated too.' });
    if (!answer || answer.trim() === name) return;
    const newName = answer.trim();
    if (newName.includes('/') || !Studio.validName(newName)) return this.toast(`“${newName}” isn't a usable name`, 'error');
    const to = dir ? `${dir}/${newName}` : newName;
    const open = this.tabsUnder(path);
    const dirty = open.filter((t) => this.state.dirty[t]);
    if (dirty.length) return this.toast(`Save or close ${dirty.join(', ')} first: it has unsaved changes.`, 'error');
    const active = this.state.active;
    for (const t of open) await this.closeTab(t);
    try {
      await ipc.fsRename(path, to);
    } catch (e) {
      for (const t of open) await this.openFile(t, { activate: false }).catch(() => {});
      return this.toast(`Couldn't rename: ${errorMessage(e)}`, 'error');
    }
    // References: every .typ file, at its new location if it moved too.
    let updated = 0;
    const files: string[] = [];
    const moved = (f: string) => (f === path || f.startsWith(`${path}/`) ? to + f.slice(path.length) : f);
    // The file the preview shows on its own, under its new name (shown again from it below), so it isn't taken for gone.
    const alone = this.state.previewFile;
    const aloneMoved = !!alone && moved(alone) !== alone;
    if (aloneMoved) this.store.set({ previewFile: moved(alone) });
    for (const was of this.typFiles()) {
      const now = moved(was);
      try {
        let count = 0;
        const changed = await this.editFile(now, (text) => {
          const r = updateReferences(text, now, path, to, was, this.typstRoot());
          count = r.count;
          return r.text;
        });
        if (changed) {
          updated += count;
          files.push(now);
        }
      } catch (e) {
        this.toast(`Renamed, but couldn't update references in ${now}: ${errorMessage(e)}`, 'error');
      }
    }
    // The file list must know the new name before the main file can point at it.
    await this.refreshFiles();
    const entryMoved = !!ws.entry && (ws.entry === path || ws.entry.startsWith(`${path}/`));
    if (entryMoved) await this.setEntryPoint(moved(ws.entry!));
    else if (aloneMoved) await this.restartTypst();
    for (const t of open) await this.openFile(moved(t), { activate: false }).catch(() => {});
    if (active && open.includes(active)) await this.openFile(moved(active)).catch(() => {});
    this.toast(`Renamed to ${newName}${updated ? `; updated ${updated} reference${updated > 1 ? 's' : ''} in ${files.join(', ')}` : ''}`);
  }

  async duplicate(path: string) {
    const name = path.split('/').pop()!;
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [path.slice(0, path.length - name.length + dot), name.slice(dot)] : [path, ''];
    const files = new Set(this.state.workspace?.files ?? []);
    let copy = `${stem} copy${ext}`;
    for (let i = 2; files.has(copy); i++) copy = `${stem} copy ${i}${ext}`;
    try {
      if (this.state.dirty[path]) await this.save(path, { format: false });
      await ipc.fsCopy(path, copy);
      await this.refreshFiles();
      await this.openFile(copy);
    } catch (e) {
      this.toast(`Couldn't duplicate ${path}: ${errorMessage(e)}`, 'error');
    }
  }

  /**
   * Move a file or folder to the Trash, after confirming. Whole-line
   * #include lines for it are removed too (otherwise the book stops
   * compiling); other references are named in the confirmation.
   */
  async trashPath(path: string) {
    const ws = this.state.workspace;
    if (!ws) return;
    const refs: { file: string; include: boolean }[] = [];
    for (const f of this.typFiles()) {
      if (f === path || f.startsWith(`${path}/`)) continue;
      const doc = this.docs?.get(f);
      const text = doc ? doc.model.getValue() : await ipc.fsRead(f).then((r) => r.text, () => '');
      for (const ref of referencesTo(text, f, path, this.typstRoot())) refs.push({ file: f, include: ref.wholeInclude });
    }
    const includeFiles = [...new Set(refs.filter((r) => r.include).map((r) => r.file))];
    const otherFiles = [...new Set(refs.filter((r) => !r.include).map((r) => r.file))];
    const dirty = this.tabsUnder(path).filter((t) => this.state.dirty[t]);
    const lines = [
      `Move “${path}” to the Trash? You can put it back from the Trash in Finder, and History keeps a copy.`,
      includeFiles.length ? `Its #include line in ${includeFiles.join(', ')} will be removed too.` : '',
      otherFiles.length ? `${otherFiles.join(', ')} also refer${otherFiles.length === 1 ? 's' : ''} to it, and won't compile until you change that.` : '',
      dirty.length ? `Unsaved changes in ${dirty.join(', ')} will be lost.` : '',
    ].filter(Boolean);
    if (!(await this.confirmAction(lines.join('\n\n'), 'Move to Trash', 'Move to Trash'))) return;
    for (const t of this.tabsUnder(path)) {
      this.store.set((st) => ({ dirty: { ...st.dirty, [t]: false } }));
      await this.closeTab(t);
    }
    try {
      await ipc.fsTrash(path);
    } catch (e) {
      return this.toast(`Couldn't move it to the Trash: ${errorMessage(e)}`, 'error');
    }
    let removed = 0;
    for (const f of includeFiles) {
      await this.editFile(f, (text) => {
        const r = removeIncludes(text, f, path, this.typstRoot());
        removed += r.count;
        return r.text;
      }).catch((e) => this.toast(`Couldn't update ${f}: ${errorMessage(e)}`, 'error'));
    }
    await this.refreshFiles();
    this.toast(`Moved ${path} to the Trash${removed ? ` and removed its #include from ${includeFiles.join(', ')}` : ''}`);
  }

  /** A yes/no question (native dialog; the self-test overrides it). */
  confirmAction: (message: string, title: string, okLabel: string) => Promise<boolean> = (message, title, okLabel) =>
    ask(message, { title, kind: 'warning', okLabel, cancelLabel: 'Cancel' });

  // ---- chapters, sections and other new parts ------------------------------------------

  /** Whether the book is in chapters or (a paper) in sections: what the + menu and New Chapter call its parts. */
  bookKind(): BookKind {
    const entry = this.state.workspace?.entry;
    return bookKind((entry && this.state.contents[entry]?.headings) || [], this.state.names.chapters);
  }

  /** The folder the main file's parts (chapters, a paper's sections) go in. */
  topFolder() {
    return topFolder(this.state.workspace?.entry ?? null, this.state.names.chapters, this.bookKind());
  }

  /** File → New Chapter (New Section, in a paper): ask for a title, then add it after the last one. */
  async newChapter() {
    const ws = this.state.workspace;
    if (!ws) return;
    const kind = this.bookKind();
    const name = partName(1, kind);
    const title = await this.prompt({
      title: `New ${name}`,
      label: `${partTitle(1, kind)} title`,
      placeholder: kind === 'book' ? 'e.g. The Island' : 'e.g. Related Work',
      okLabel: `Add ${name}`,
      help: ws.entry
        ? `In a file of its own in ${this.topFolder()}/, added to ${ws.entry} after the last ${name}.`
        : `In a file of its own in ${this.topFolder()}/.`,
    });
    if (title?.trim()) await this.addChapter(title.trim());
  }

  /**
   * Create chapters/NN-title.typ (numbered after the last one, in the folder
   * the main file's parts are in, with their #import lines, or the main
   * file's) and add its #include to the main file, then open it. The main
   * file is changed in its buffer (undoable) and saved unless it already had
   * unsaved edits.
   */
  async addChapter(title: string): Promise<string | null> {
    const ws = this.state.workspace;
    if (!ws || !this.docs) return null;
    const folder = this.topFolder();
    const path = nextChapterPath(ws.files, title, folder);
    const sample = ws.files.filter((f) => f.startsWith(`${folder}/`) && f.endsWith('.typ')).sort()[0] ?? ws.entry;
    const imports = sample ? importsFor((await this.currentText(sample).catch(() => null)) ?? '', sample, path, this.typstRoot()) : [];
    try {
      await ipc.fsMkdir(folder).catch(() => {});
      await ipc.fsWrite(path, partText(title, 1, imports), null);
    } catch (e) {
      this.toast(`Couldn't create ${path}: ${errorMessage(e)}`, 'error');
      return null;
    }
    if (ws.entry) {
      try {
        const doc = await this.docs.open(ws.entry);
        const wasDirty = this.docs.isDirty(doc);
        const before = doc.model.getValue();
        const edit = minimalEdit(before, withInclude(before, includePath(ws.entry, path)));
        if (edit) {
          const start = doc.model.getPositionAt(edit.start);
          const end = doc.model.getPositionAt(edit.end);
          doc.model.pushEditOperations([], [{ range: monaco.Range.fromPositions(start, end), text: edit.text }], () => null);
        }
        if (!wasDirty) await this.docs.save(ws.entry);
      } catch (e) {
        this.toast(`Created ${path}, but couldn't add it to ${ws.entry}: ${errorMessage(e)}`, 'error');
      }
    }
    await this.openNewPart(path);
    this.toast(ws.entry ? `Added ${path} to ${ws.entry}` : `Created ${path}`);
    return path;
  }

  /** A new part's file, open at its end, ready to write in. */
  private async openNewPart(path: string) {
    await this.refreshFiles();
    await this.openFile(path);
    const model = this.editor?.getModel();
    if (model) {
      const last = model.getLineCount();
      this.editor!.setPosition({ lineNumber: last, column: model.getLineMaxColumn(last) });
      this.editor!.focus();
    }
  }

  /** A .typ file's headings: as it is in the editor when it's open, else as last read. */
  private headingsOf(path: string) {
    const doc = this.docs?.get(path);
    return doc ? headings(doc.model.getLinesContent(), 'typst') : (this.state.contents[path]?.headings ?? []);
  }

  /**
   * Where a new section can go from where the cursor is: the headings it's
   * under, outermost first (the deepest four), in the file in front and, above
   * that file's #include, in the files that include it (so a section's own
   * file is still in its chapter). None away from a .typ file.
   */
  partPlaces(): PartPlace[] {
    const path = this.state.viewTab ? null : this.state.active;
    if (!this.state.workspace || !path?.endsWith('.typ')) return [];
    const w = this.writer();
    const line = w?.path === path ? (w.editor.getPosition()?.lineNumber ?? 1) : 1;
    const chains: PartPlace[][] = [headingPath(this.headingsOf(path), line).map((heading) => ({ file: path, heading }))];
    const root = this.typstRoot();
    for (let file = path, seen = new Set([path]); ; ) {
      const parent = [...this.includeLines.keys()].find((p) => !seen.has(p) && this.includeLines.get(p)!.some((x) => x.file === file));
      if (!parent) break;
      seen.add(parent);
      // Its #include's line as it is now, when the file's open with changes.
      const doc = this.docs?.get(parent);
      const lines = doc ? includeLines(doc.model.getValue(), parent, root) : this.includeLines.get(parent)!;
      const at = lines.find((x) => x.file === file)?.line;
      if (at) chains.unshift(headingPath(this.headingsOf(parent), at).map((heading) => ({ file: parent, heading })));
      file = parent;
    }
    return placesOver(chains)
      .filter((p) => p.heading.level < 6)
      .slice(-4);
  }

  /** "New Section in “Methods”…": ask for its title, then add it. */
  async newPart(place: PartPlace) {
    const kind = this.bookKind();
    const level = place.heading.level + 1;
    const name = partName(level, kind);
    const title = await this.prompt({
      title: `New ${name} in “${place.heading.title}”`,
      label: `${partTitle(level, kind)} title`,
      placeholder: level === 2 ? 'e.g. Sampling' : 'e.g. Random samples',
      okLabel: `Add ${name}`,
      help: `In a file of its own, added at the end of “${place.heading.title}” in ${place.file}.`,
    });
    if (title?.trim()) await this.addPart(place, title.trim());
  }

  /**
   * A section in a file of its own: the file (beside the parts the heading's
   * file already includes, named as they are, else in a folder named after
   * that file), starting with its heading one level under `place`'s and with
   * the imports its siblings have, and its #include at the end of `place`'s
   * section. The including file is changed in its buffer (undoable) and saved
   * unless it had unsaved edits. Opens the new file.
   */
  async addPart(place: PartPlace, title: string): Promise<string | null> {
    const ws = this.state.workspace;
    if (!ws || !this.docs) return null;
    const from = place.file;
    const root = this.typstRoot();
    const text = (await this.docs.open(from).catch(() => null))?.model.getValue();
    if (text == null) {
      this.toast(`Couldn't read ${from}`, 'error');
      return null;
    }
    // The heading as it is now: the text may have changed since the menu was made.
    const now = (t: string) => {
      const all = headings(t.split('\n'), 'typst');
      const same = (h: (typeof all)[number]) => h.title === place.heading.title && h.level === place.heading.level;
      return { all, heading: all.find((h) => same(h) && h.line === place.heading.line) ?? all.find(same) };
    };
    const { heading } = now(text);
    if (!heading) {
      this.toast(`“${place.heading.title}” isn't in ${from} any more.`, 'error');
      return null;
    }
    const siblings = sectionIncludes(text, from, heading, root).filter((f) => ws.files.includes(f));
    const path = partPath(ws.files, from, siblings, title, ws.entry);
    const sample = siblings[0] ?? from;
    const sampleText = sample === from ? text : ((await this.currentText(sample).catch(() => null)) ?? '');
    try {
      await ipc.fsMkdir(path.slice(0, path.lastIndexOf('/'))).catch(() => {});
      await ipc.fsWrite(path, partText(title, heading.level + 1, importsFor(sampleText, sample, path, root)), null);
    } catch (e) {
      this.toast(`Couldn't create ${path}: ${errorMessage(e)}`, 'error');
      return null;
    }
    let line = 0;
    try {
      await this.editFile(from, (t) => {
        const { all, heading: h } = now(t);
        const r = insertLine(t, sectionEnd(t.split('\n'), all, h ?? heading), `#include "${includePath(from, path)}"`);
        line = r.line + 1;
        return r.text;
      });
    } catch (e) {
      this.toast(`Created ${path}, but couldn't add it to ${from}: ${errorMessage(e)}`, 'error');
    }
    await this.openNewPart(path);
    this.toast(`Added ${path} at the end of “${heading.title}” in ${from}`, 'info', line ? [{ label: 'Show the #include', run: () => void this.openAt(from, line) }] : undefined);
    return path;
  }

  /** The selected lines in the file in front (a .typ file), when there are some. */
  private selectedLines() {
    const w = this.writer();
    const path = this.state.viewTab ? null : this.state.active;
    const model = w?.editor.getModel();
    const sel = w?.editor.getSelection();
    if (!path?.endsWith('.typ') || w?.path !== path || !model || !sel || sel.isEmpty()) return null;
    const { from, to } = wholeLines(sel.getStartPosition(), sel.getEndPosition());
    return { path, editor: w.editor, model, from, to, range: new monaco.Range(from, 1, to, model.getLineMaxColumn(to)) };
  }

  /**
   * Move the selected lines (whole lines) into a new file and put an #include
   * of it in their place, undoable in the editor. The file is named after the
   * first heading in them, beside the parts the file already includes; it
   * starts with the file's imports, which it needs on its own.
   */
  async moveSelectionToFile() {
    const ws = this.state.workspace;
    const sel = this.selectedLines();
    const passage = sel?.model.getValueInRange(sel.range);
    if (!ws || !sel || !passage?.trim()) return this.toast('Select the lines to move first, in a .typ file.');
    const { path, editor, model, from, to, range } = sel;
    const root = this.typstRoot();
    const first = headings(passage.split('\n'), 'typst')[0];
    // Named as the parts already in the section it's in are.
    const over = headingOver(headings(model.getLinesContent(), 'typst'), from, first?.level ?? null);
    const siblings = sectionIncludes(model.getValue(), path, over, root).filter((f) => ws.files.includes(f));
    const title = first?.title ?? 'untitled';
    const answer = await this.prompt({
      title: 'Move to a new file',
      label: 'File',
      value: partPath(ws.files, path, siblings, title, ws.entry),
      okLabel: 'Move',
      help: `Lines ${from}–${to} of ${path} go into this file, and an #include of it takes their place.`,
    });
    const named = answer && Studio.validName(answer);
    if (answer && !named) return this.toast(`“${answer}” isn't a usable file name`, 'error');
    if (!named) return;
    const target = /\.typ$/i.test(named) ? named : `${named}.typ`;
    if (ws.files.includes(target)) return this.toast(`${target} already exists`, 'error');
    // The lines as they are now (the prompt was open a while), if they're still there.
    if (model.isDisposed() || model.getValueInRange(range) !== passage) return this.toast('The text changed while the dialog was open; select it again.', 'error');
    try {
      if (target.includes('/')) await ipc.fsMkdir(target.slice(0, target.lastIndexOf('/'))).catch(() => {});
      await ipc.fsWrite(target, movedText(passage, importsFor(model.getValue(), path, target, root)), null);
    } catch (e) {
      return this.toast(`Couldn't create ${target}: ${errorMessage(e)}`, 'error');
    }
    const wasDirty = !!this.state.dirty[path];
    editor.pushUndoStop();
    editor.executeEdits('move-to-file', [{ range, text: includeInPlace(passage, `#include "${includePath(path, target)}"`) }]);
    editor.pushUndoStop();
    editor.setPosition({ lineNumber: from, column: 1 });
    if (!wasDirty) await this.save(path, { format: false });
    await this.refreshFiles();
    this.toast(`Moved lines ${from}–${to} to ${target}`, 'info', [{ label: 'Open', run: () => void this.openFile(target) }]);
  }

  /** What a menu shows of a heading: short, and with its & as a literal one (a lone & is a mnemonic). */
  menuTitle(title: string) {
    return (title.length > 40 ? `${title.slice(0, 39).trimEnd()}…` : title).replace(/&/g, '&&');
  }

  /**
   * The Files pane's +: a chapter (a paper's section) after the last one, a
   * section in each heading the cursor is under, the selection moved to a file
   * of its own, then a plain file or folder.
   */
  newMenu(): MenuEntry[] {
    const kind = this.bookKind();
    return [
      { label: `New ${partTitle(1, kind)}…`, accelerator: 'CmdOrCtrl+Alt+N', action: () => void this.newChapter() },
      ...this.partPlaces().map((p) => ({
        label: `New ${partTitle(p.heading.level + 1, kind)} in “${this.menuTitle(p.heading.title)}”…`,
        action: () => void this.newPart(p),
      })),
      !!this.selectedLines() && { label: 'Move Selection to a New File…', action: () => void this.moveSelectionToFile() },
      'separator',
      { label: 'New File…', accelerator: 'CmdOrCtrl+N', action: () => void this.newFile() },
      { label: 'New Folder…', action: () => void this.newFolder() },
    ];
  }

  showNewMenu() {
    return showContextMenu(this.newMenu());
  }

  // ---- help for writers new to Typst ------------------------------------------------

  /** "Typst basics" in its own tab, beside the files (a dialog on the welcome screen). */
  openGuide() {
    if (this.state.workspace) this.openViewTab(GUIDE_TAB);
    else this.store.set({ guideOpen: true });
  }

  closeGuide() {
    if (this.state.tabs.includes(GUIDE_TAB)) this.closeViewTab(GUIDE_TAB);
    this.store.set({ guideOpen: false });
  }

  /** Put a guide example at the cursor (block examples get their own paragraph), in front. Undoable. */
  insertSnippet(code: string) {
    if (this.state.viewTab && this.state.active) this.activate(this.state.active);
    const editor = this.editor;
    const model = editor?.getModel();
    const selection = editor?.getSelection();
    if (!editor || !model || !selection || !this.state.active) {
      this.toast('Open a chapter first, then put the cursor where the example should go.');
      return;
    }
    const line = model.getLineContent(selection.startLineNumber);
    const before = line.slice(0, selection.startColumn - 1);
    const after = model.getLineContent(selection.endLineNumber).slice(selection.endColumn - 1);
    editor.pushUndoStop();
    editor.executeEdits('typst-guide', [{ range: selection, text: snippetInsertion(code, before, after), forceMoveMarkers: true }]);
    editor.pushUndoStop();
    editor.focus();
  }

  /** ⌘; (as in Pages and TextEdit): the next spelling or grammar mistake, selected, with its suggestions. */
  nextSpelling(back = false) {
    const found = this.proofing.next(back);
    if (found) return this.writer()?.editor.trigger('proofing', 'editor.action.showHover', { focus: false });
    const { checkSpelling, checkGrammar } = this.state.settings;
    this.toast(checkSpelling || checkGrammar ? 'No spelling or grammar mistakes in this file.' : 'Spelling and grammar checking is off (Settings ▸ Spelling & Grammar).', 'info');
  }

  /** Errors across the book, in file and line order. */
  private errorList() {
    return [...this.diagnostics.entries()]
      .flatMap(([path, list]) => list.filter((d) => d.severity === 1).map((d) => ({ path, d })))
      .sort((a, b) => a.path.localeCompare(b.path) || a.d.range.start.line - b.d.range.start.line);
  }

  /** Select the next error after the cursor (wrapping around), opening its file. */
  async nextProblem() {
    const errors = this.errorList();
    if (!errors.length) return null;
    const cursor = this.state.cursor;
    const active = this.state.active;
    const next =
      errors.find(({ path, d }) => {
        if (!active || !cursor) return true;
        const c = path.localeCompare(active);
        return c > 0 || (c === 0 && d.range.start.line + 1 > cursor.line);
      }) ?? errors[0];
    await this.openFile(next.path);
    const { start, end } = next.d.range;
    const range = new monaco.Range(start.line + 1, start.character + 1, end.line + 1, end.character + 1);
    this.editor?.setSelection(range);
    this.editor?.revealRangeInCenterIfOutsideViewport(range);
    this.editor?.focus();
    return next;
  }

  /** Ask the assistant to explain and fix the next error, with its line attached. */
  async fixProblem(problem?: { path: string; d: LspDiagnostic }) {
    problem ??= (await this.nextProblem()) ?? undefined;
    if (!problem) return;
    const editor = await this.writerFor(problem.path);
    const model = editor?.getModel();
    if (!editor || !model) return;
    const { start, end } = problem.d.range;
    editor.setSelection(new monaco.Range(start.line + 1, 1, end.line + 1, model.getLineMaxColumn(end.line + 1)));
    this.setAgent({ attachments: [] });
    await this.attachSelection({ focus: false });
    this.events.emit('show-agent-pane');
    await this.sendIn('edit', fixErrorPrompt(problem.d.message));
  }

  /** The Typst error under a position in a file (1-based; the one being written in), if any. */
  errorAt(line: number, column: number, path = this.writer()?.path) {
    const d = path
      ? (this.diagnostics.get(path) ?? []).find((x) => {
          if (x.severity !== 1) return false;
          const { start, end } = x.range;
          const after = line - 1 > start.line || (line - 1 === start.line && column - 1 >= start.character);
          const before = line - 1 < end.line || (line - 1 === end.line && column - 1 <= end.character);
          return after && before;
        })
      : undefined;
    return path && d ? { path, d } : null;
  }

  // ---- selection actions (the selection bar, context menus) ---------------------------

  /**
   * A request from the selection bar's card, in its mode: Revise changes the
   * passage in place (that changes the book, so it's done in Write mode),
   * Options writes as many versions to pick from as the author chose, Ask
   * answers the author's question about it and changes nothing.
   */
  sendFromBar(kind: BarKind, instruction: string, signal?: AbortSignal): Promise<boolean> {
    return this.sendAboutSelection(BAR_MODE[kind], barMessage(kind, instruction, this.state.settings.optionCount), signal);
  }

  /**
   * A message about the selection alone, in `mode`. The selection goes with
   * it, and the editor lets go of it (the cursor at its end), so the mark on
   * the passage shows while the assistant works. The card says so itself
   * while a reply in another mode finishes first; `signal` calls it off.
   */
  private async sendAboutSelection(mode: AgentMode, message: string, signal?: AbortSignal): Promise<boolean> {
    this.setAgent({ attachments: [] });
    await this.attachSelection({ focus: false });
    const editor = this.writer()?.editor;
    const end = editor?.getSelection()?.getEndPosition();
    if (end) editor!.setSelection(monaco.Range.fromPositions(end));
    this.events.emit('show-agent-pane');
    return this.sendIn(mode, message, { signal, quiet: true });
  }

  /** Where a button's change to the book is made: in Write, or in Figures if the chat is in it (it edits too). */
  modeForChanges(): AgentMode {
    return this.state.agent.mode === 'figures' ? 'figures' : 'write';
  }

  /**
   * A button's request (Fix this error, a TODO, a merge…) in the mode its task
   * is done in, not whatever mode the chat was left in: a fix asked for after
   * some Options goes in Write. A reply running in another mode is let finish
   * first, so it keeps what its mode allowed (an Ask reply never gets to edit),
   * and the chat says the request waits for it (`quiet`: the caller says so);
   * `signal` calls it off meanwhile.
   */
  async sendIn(mode: RequestMode, message: string, { signal, quiet = false }: { signal?: AbortSignal; quiet?: boolean } = {}): Promise<boolean> {
    const to = mode === 'edit' ? this.modeForChanges() : mode;
    if (this.state.agent.mode !== to) {
      if (this.state.agent.running && !quiet) {
        const what = stockAction(message)?.verb ?? 'Your request';
        this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: `${what} waits for this reply, then goes in ${modeConfig(to).label} mode.` });
      }
      await this.untilIdle();
      if (signal?.aborted) return false;
      if (!(await this.enterMode(to))) return false;
    }
    return !signal?.aborted && this.send(message);
  }

  /** Once no reply is running in the conversation shown. */
  private untilIdle(): Promise<void> {
    if (!this.state.agent.running) return Promise.resolve();
    return new Promise((resolve) => {
      const off = this.store.subscribe(() => {
        if (this.state.agent.running) return;
        off();
        resolve();
      });
    });
  }

  /**
   * "Ask About This Change": a History version's change to `path` goes with
   * the next message, in Ask mode, with what Foreword knows of the turn that
   * made it; the author says what they want to know. `near`, a line in the
   * file after the change, picks the stretch there (a mark in the editor).
   */
  async askAboutChange(versionId: string, path: string, near?: number) {
    const version = this.state.history.versions.find((v) => v.id === versionId) ?? (await ipc.historyList(300).catch(() => [])).find((v) => v.id === versionId);
    if (!version) return this.toast('That version is too far back in History to ask about.', 'error');
    const [before, after] = await Promise.all([version.parent ? ipc.historyFile(version.parent, path).catch(() => null) : null, ipc.historyFile(version.id, path).catch(() => null)]);
    const { hunks, more } = changeHunks(before, after, near);
    if (!hunks.length) return this.toast(`That version didn’t change ${path.split('/').pop()}.`, 'error');
    const turn = version.kind === 'agent' ? this.changeTurn(version.id) : null;
    const change: ChangeNote = { path, version: { id: version.id, label: version.label, time: version.time, byAssistant: version.kind === 'agent' }, hunks, more, ...(turn && { turn }) };
    this.setAgent({ change });
    this.events.emit('show-agent-pane');
    // A reply running in another mode finishes first; the note waits in the box meanwhile.
    if (this.state.agent.mode !== 'ask') {
      await this.untilIdle();
      await this.enterMode('ask');
    }
    this.events.emit('focus-composer');
  }

  /** Take the change off the next message. */
  dropChange() {
    this.setAgent({ change: null });
  }

  /**
   * What Foreword knows of the turn that made a version: in the chat shown,
   * the author's message and the assistant's reply; otherwise the task whose
   * files it last changed, by name.
   */
  private changeTurn(versionId: string): ChangeTurn | null {
    const { items, title } = this.state.agent;
    const turn = turnsOf(items).find((t) => t.user?.version === versionId);
    if (turn?.user) {
      const said = turn.reply ? withoutAnswerBlocks(withoutAnchor(withoutMarker(turn.reply.text))).trim() : '';
      return { ...(title && { task: title }), asked: messageLine(turn.user.text), ...(said && { said }) };
    }
    const task = this.state.agent.tasks.find((t) => Object.values(t.files ?? {}).some((f) => f?.version === versionId));
    return task ? { task: task.title } : null;
  }

  /** "Add to chat" (the selection bar's ⌘I): the selection goes with the chat, in the mode it's in, which shows with the cursor in its message box. */
  async askAboutSelection() {
    this.events.emit('show-agent-pane');
    await this.attachSelection();
  }

  /** The card's "Continue in chat": in its tab's mode (Ask's for a question), what the author typed goes after what's in the message box. */
  async continueInChat(kind: BarKind, draft: string) {
    // In Auto, it goes in the tab's mode whatever its words would pick.
    if (this.state.agent.auto) this.setAgent({ autoFor: BAR_MODE[kind] });
    else await this.setMode(BAR_MODE[kind]);
    this.events.emit('show-agent-pane');
    await this.attachSelection({ focus: false });
    const typed = draft.trim();
    if (!typed) return this.events.emit('focus-composer');
    const before = this.composerDraft.trimEnd();
    this.fillComposer(before ? `${before}\n\n${typed}` : typed);
  }

  /** The first Typst error in a range of a file (1-based; the one being written in), if any: the selection bar offers to fix it. */
  errorIn(range: monaco.IRange, path = this.writer()?.path) {
    const d = path
      ? (this.diagnostics.get(path) ?? []).find((x) => {
          if (x.severity !== 1) return false;
          const { start, end } = x.range;
          const startsBefore = start.line + 1 < range.endLineNumber || (start.line + 1 === range.endLineNumber && start.character + 1 <= range.endColumn);
          const endsAfter = end.line + 1 > range.startLineNumber || (end.line + 1 === range.startLineNumber && end.character + 1 >= range.startColumn);
          return startsBefore && endsAfter;
        })
      : undefined;
    return path && d ? { path, d } : null;
  }

  async closeTabs(paths: string[]) {
    for (const p of paths) await this.closeTab(p);
  }

  /** Make a .typ file the book's main file (saved in .foreword.json). */
  async setEntryPoint(path: string) {
    const errors = await this.updateProjectSettings({ entryPoint: path });
    if (errors.length) this.toast(errors.join(' '), 'error');
    else this.toast(`${path} is now the main file`);
  }

  /**
   * The Typst root, relative to the folder opened ('' for the folder itself):
   * where paths starting with "/" begin. `root` in .foreword.json, else the
   * main file's folder, as `typst compile` does.
   */
  typstRoot(): string {
    return typstRootOf(this.state.project.settings, this.state.workspace?.entry ?? null);
  }

  absolutePath(path: string) {
    return `${this.state.workspace?.root ?? ''}/${path}`.replace(/\/$/, '');
  }

  async reveal(path: string) {
    try {
      await ipc.revealInFinder(path);
    } catch (e) {
      this.toast(`Couldn't show it in Finder: ${errorMessage(e)}`, 'error');
    }
  }

  copy(text: string, what = 'Copied') {
    copyText(text).then(
      () => this.toast(what),
      (e) => this.toast(`Couldn't copy: ${errorMessage(e)}`, 'error'),
    );
  }

  private jumpCatcher: ((jump: SourceJump) => void) | null = null;

  /** Click a marked text run in the preview and catch where Tinymist says it comes from. */
  private async sourceOf(which: 'start' | 'end'): Promise<SourceJump | null> {
    const jump = new Promise<SourceJump | null>((resolve) => {
      const timer = window.setTimeout(() => resolve(null), 1500);
      this.jumpCatcher = (j) => {
        clearTimeout(timer);
        resolve(j);
      };
    });
    await ipc.previewEval(
      `(() => { const el = document.querySelector('[data-studio-sel="${which}"]'); if (el) { const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 1, clientY: r.top + r.height / 2 })); } })()`,
    );
    const result = await jump;
    this.jumpCatcher = null;
    return result;
  }

  /**
   * Text selected in the preview: find it in the source (where the preview's
   * click-to-source mapping points, then the exact text nearby) and select it
   * in the editor, so it goes with the next chat message.
   */
  private async previewSelection(report: { text: string; end?: boolean }) {
    if (!report.text.trim() || this.jumpCatcher) return;
    const start = await this.sourceOf('start');
    const end = report.end ? await this.sourceOf('end') : null;
    const root = this.state.workspace?.root;
    if (!start?.start || !root || !start.filepath.startsWith(root + '/')) return;
    const path = start.filepath.slice(root.length + 1);
    this.suppressSyncUntil = performance.now() + 800;
    await this.openFile(path);
    const editor = this.editor;
    const model = editor?.getModel();
    if (!editor || !model || this.state.active !== path) return;
    const a = model.getOffsetAt({ lineNumber: start.start[0] + 1, column: start.start[1] + 1 });
    const sameFile = end?.start && end.filepath === start.filepath;
    const b = sameFile ? model.getOffsetAt({ lineNumber: end!.end![0] + 1, column: end!.end![1] + 1 }) : a;
    // Look for the text around where the preview says it starts.
    const from = model.getOffsetAt({ lineNumber: Math.max(1, start.start[0] - 2), column: 1 });
    const toLine = Math.min(model.getLineCount(), (sameFile ? end!.start![0] : start.start[0]) + 4);
    const to = model.getOffsetAt({ lineNumber: toLine, column: model.getLineMaxColumn(toLine) });
    const windowText = model.getValue().slice(from, to);
    const found = findInSource(windowText, report.text, a - from) ?? findPartial(windowText, report.text, a - from);
    const [s0, s1] = found ? [from + found[0], from + found[1]] : [Math.min(a, b), Math.max(a, b, model.getOffsetAt({ lineNumber: start.start[0] + 1, column: model.getLineMaxColumn(start.start[0] + 1) }))];
    const range = monaco.Range.fromPositions(model.getPositionAt(s0), model.getPositionAt(s1));
    this.selectionFrom = 'preview';
    // The author's own selection, so the selection bar comes for it as for one made in the editor.
    editor.setSelection(range, 'preview');
    editor.revealRangeInCenterIfOutsideViewport(range);
    this.onEditorSelection();
  }

  /** Right-click in the preview (reported by the preview webview). */
  private async previewContextMenu(x: number, y: number, selection: string) {
    // Tinymist handles clicks on its text elements; the topmost element at the point
    // can be a canvas layer, so find the text under (or nearest to) the point.
    const click = () =>
      ipc.previewEval(`(() => {
        const x = ${x}, y = ${y};
        let best = null, bestD = Infinity;
        for (const t of document.querySelectorAll('.typst-text')) {
          const r = t.getBoundingClientRect();
          const dx = Math.max(r.left - x, 0, x - r.right), dy = Math.max(r.top - y, 0, y - r.bottom);
          const d = dx * dx + dy * dy;
          if (d < bestD) { best = t; bestD = d; }
        }
        if (best) best.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
      })()`);
    await showContextMenu([
      !!selection.trim() && { label: 'Copy', action: () => this.copy(selection) },
      'separator',
      { label: 'Show the Text Here', action: () => void click() },
      ...(this.state.previewFile
        ? [
            { label: 'Show the Book', action: () => void this.showBook() },
            ...(this.showsCover()
              ? [
                  { label: 'Update Cover from Book', action: () => void this.updateCoverFromBook() },
                  { label: 'Export Cover', action: () => void this.exportCover(), enabled: !this.state.exporting },
                ]
              : [{ label: `Export ${baseName(this.state.previewFile)} to PDF`, action: () => void this.exportPreviewFile(), enabled: !this.state.exporting }]),
          ]
        : [
            { label: 'Export PDF…', accelerator: 'CmdOrCtrl+Shift+E', action: () => void this.exportPdf(), enabled: !this.state.exporting },
            this.chapterPreview
              ? { label: 'Show the Whole Book', action: () => void this.showInPreview('book') }
              : { label: 'Show Only This Chapter', action: () => void this.showInPreview('chapter'), enabled: this.state.names.chapters.length > 1 },
          ]),
      'separator',
      { label: 'Restart Preview', action: () => void this.restartTypst() },
    ]);
  }

  // ---- new book from a template ------------------------------------------------------

  openNewBook(tab: NewBookTab = 'book') {
    this.store.set({ newBookOpen: true, newBookTab: tab });
    this.syncPreviewVisibility();
  }

  /**
   * Open a sample book: its copy in ~/Documents/Foreword Samples, made
   * the first time (later, the same copy opens with the author's changes).
   * Throws (for the dialog) if that fails. `parent` is for self-tests.
   */
  async openSample(id: string, parent?: string) {
    const sample = SAMPLES.find((s) => s.id === id);
    if (!sample) throw new Error(`Unknown sample ${id}`);
    parent ??= `${(await documentDir()).replace(/\/$/, '')}/${SAMPLES_FOLDER}`;
    const root = await ipc.sampleCreate(id, parent, sample.name);
    this.closeNewBook();
    await this.openWorkspace(root);
    await this.openFile(sample.firstFile).catch(() => {});
    this.toast(`Opened “${sample.name}”, your copy in ${tildePath(parent)}`);
  }

  closeNewBook() {
    this.store.set({ newBookOpen: false });
    this.syncPreviewVisibility();
  }

  /** The folder a new book went in and its author, for next time; not by self-tests (they share the author's storage). */
  private rememberNewBook(root: string, author: string) {
    if (this.state.launch?.selftestOut) return;
    localStorage.setItem(NEW_BOOK_PARENT, dirName(root));
    if (author.trim()) localStorage.setItem(AUTHOR_KEY, author.trim());
  }

  /**
   * Create a book from a template and open it. `where` is a folder to make
   * `<title>` in, or `{ root }`: the folder the author chose for the book
   * itself (its files go right in it). Throws (for the dialog) if that fails.
   */
  async createBook(templateId: string, info: { title: string; author: string; size?: { width: string; height: string } }, where: BookLocation) {
    const paper = PAPER_TEMPLATES.find((t) => t.id === templateId);
    if (paper) return this.createPaper(paper, info, where);
    const template = TEMPLATES.find((t) => t.id === templateId);
    if (!template) throw new Error(`Unknown template ${templateId}`);
    const files = templateFiles(template, { ...info, year: String(new Date().getFullYear()) });
    const folder = bookFolder(where, info.title);
    const root = await ipc.projectCreate(folder.root, folder.existing, files);
    this.rememberNewBook(root, info.author);
    this.closeNewBook();
    await this.openWorkspace(root);
    await this.openFile(template.firstFile).catch(() => {});
    this.toast(`Created “${root.split('/').pop()}” from the ${template.name} template`);
  }

  /**
   * A paper from an official template package (downloaded from Typst
   * Universe). Its title and authors live in the template's own markup, so the
   * assistant is offered the job of filling them in (the message waits in
   * the composer).
   */
  private async createPaper(paper: (typeof PAPER_TEMPLATES)[number], info: { title: string; author: string }, where: BookLocation) {
    const folder = bookFolder(where, info.title);
    const created = await ipc.projectCreateFromPackage(folder.root, folder.existing, paper.package, paperExtras(info));
    this.rememberNewBook(created.root, info.author);
    this.closeNewBook();
    await this.openWorkspace(created.root);
    await this.openFile(created.entry).catch(() => {});
    const fonts = paper.fonts ?? [];
    if (fonts.length) {
      this.pushItem({
        kind: 'notice',
        id: uid('n'),
        tone: 'info',
        text: `The ${paper.name} template looks best with ${fonts.map((f) => f.name).join(' and ')} (free). Without them Typst uses similar fonts and shows a warning. To install: brew install --cask ${fonts.map((f) => f.cask).join(' ')}`,
      });
    }
    this.events.emit('show-agent-pane');
    this.fillComposer(paperSetupMessage(info));
    this.toast(`Created “${created.root.split('/').pop()}” from the ${paper.name} template (${paper.package.name} ${paper.package.version})`);
  }

  // ---- TODOs in the book -----------------------------------------------------------

  private todoFiles = new Map<string, Todo[]>();

  private static todoSource = (f: string) => f.endsWith('.typ') || f.endsWith('.md');

  /** Read every .typ and .md file (open buffers as they are) for TODOs. */
  async scanTodos() {
    const docs = this.docs;
    const next = new Map<string, Todo[]>();
    for (const path of (this.state.workspace?.files ?? []).filter(Studio.todoSource)) {
      const doc = docs?.get(path);
      const text = doc ? doc.model.getValue() : await ipc.fsRead(path).then((r) => r.text, () => '');
      const found = parseTodos(text, path);
      if (found.length) next.set(path, found);
    }
    this.todoFiles = next;
    this.store.set({ todos: [...next.values()].flat() });
  }

  /** The files of the chapter `path` is in (the chapter, then what it includes); just `path` if it's in none. */
  async chapterFiles(path: string): Promise<string[]> {
    const book = await this.bookTexts();
    if (!book) return [path];
    const root = this.typstRoot();
    const chapter = chapterOf(path, book.chapters, book.read, root);
    return chapter ? includeTree(chapter, book.read, root) : [path];
  }

  private updateTodos(path: string, text: string) {
    if (!Studio.todoSource(path)) return;
    const found = parseTodos(text, path);
    if (!found.length && !this.todoFiles.has(path)) return;
    if (found.length) this.todoFiles.set(path, found);
    else this.todoFiles.delete(path);
    this.store.set({ todos: [...this.todoFiles.values()].flat() });
  }

  /**
   * "Done": remove the TODO comment (undoable in the editor, and kept in
   * History). Done in the To do tab, its row stays there, struck through with
   * Undo, until the tab is left. Returns how to put it back (null: not taken out).
   */
  async todoDone(todo: Todo): Promise<DoneTodo | null> {
    const taken: { done: DoneTodo | null } = { done: null };
    try {
      await this.editFile(todo.path, (text) => {
        const out = takeOutTodo(text, todo);
        taken.done = out?.done ?? null;
        return out?.text ?? text;
      });
    } catch (e) {
      this.toast(`Couldn't update ${todo.path}: ${errorMessage(e)}`, 'error');
      return null;
    }
    const { done } = taken;
    if (!done) this.toast('Remove this one in the editor (it isn’t a // TODO comment).', 'error');
    else if (this.state.viewTab === TODO_TAB) {
      this.store.set((s) => ({ todoTab: { ...s.todoTab, done: [...s.todoTab.done.filter((d) => todoKey(d.todo) !== todoKey(todo)), done] } }));
    }
    await this.scanTodos();
    return done;
  }

  /** Undo on a TODO the To do tab marked done: the comment back where it was (⌘Z in the editor does it too). */
  async todoUndo(done: DoneTodo) {
    const put = { back: false };
    try {
      await this.editFile(done.todo.path, (text) => {
        const next = restoreTodo(text, done);
        put.back = next !== null;
        return next ?? text;
      });
    } catch (e) {
      return this.toast(`Couldn't update ${done.todo.path}: ${errorMessage(e)}`, 'error');
    }
    if (!put.back && !this.state.todos.some((t) => t.path === done.todo.path && t.text === done.todo.text)) {
      return this.toast('The text around this TODO has changed since: use ⌘Z in the editor to put it back.', 'error');
    }
    this.store.set((s) => ({ todoTab: { ...s.todoTab, done: s.todoTab.done.filter((d) => d !== done), selected: done.todo } }));
    await this.scanTodos();
  }

  /**
   * The To do tab, in front: the book's TODOs, or a chapter's: the one being
   * written in, or `todo`'s when that's another (picked above the list).
   * `todo` is picked; without one, the tab keeps what it had picked.
   */
  openTodoTab({ scope = 'chapter', todo }: { scope?: TodoScope; todo?: TodoRef } = {}) {
    if (!this.state.workspace) return;
    let chapter: string | null = null;
    if (todo && scope === 'chapter') {
      // A TODO in another chapter than the one being written in: that chapter, picked (a file in none: itself).
      const { here, chapterOf } = this.todoBook();
      const its = chapterOf(todo.path) ?? todo.path;
      if (its !== (here ?? this.state.active)) chapter = its;
    }
    this.store.set((s) => ({ todoTab: { ...s.todoTab, scope, chapter, selected: todo ?? s.todoTab.selected } }));
    this.openViewTab(TODO_TAB);
  }

  /** The To do tab: show the book's TODOs or a chapter's, or pick a TODO (null: none). */
  setTodoTab(patch: Partial<Pick<StudioState['todoTab'], 'scope' | 'chapter' | 'selected'>>) {
    this.store.set((s) => ({ todoTab: { ...s.todoTab, ...patch } }));
  }

  /** The To do tab left (another tab in front, or closed): the TODOs marked done there lose their rows. */
  leftTodoTab() {
    if (this.state.todoTab.done.length) this.store.set((s) => ({ todoTab: { ...s.todoTab, done: [] } }));
  }

  // ---- Reports (Report mode, reports.ts) -------------------------------------------------

  /** What each chapter holds now, counted from its files (open ones as they are); null without a main file that includes chapters. */
  async bookProfile(): Promise<BookProfile | null> {
    const entry = this.state.workspace?.entry;
    const book = await this.bookTexts();
    if (!book || !entry || !book.chapters.length) return null;
    const names = this.state.names;
    return profileBook(book.main, entry, book.chapters.map((path) => ({ path, numbered: chapterNumber(path, names) !== null })), book.read, this.typstRoot());
  }

  /** The book's reports, newest first. */
  private async loadReports(): Promise<ReportEntry[]> {
    const paths = (this.state.workspace?.files ?? []).filter(isReportFile);
    const entries = await Promise.all(paths.map(async (path) => reportEntry(path, (await this.currentText(path).catch(() => null)) ?? '')));
    return entries.sort((a, b) => b.written.localeCompare(a.written) || b.path.localeCompare(a.path));
  }

  /**
   * The report tab, in front: the report in `path`, or (undefined) the latest;
   * with none (null, or none yet), the book by the numbers as it is now, and
   * ways to ask for a report.
   */
  async openReport(path?: string | null) {
    if (!this.state.workspace) return;
    this.store.set((s) => ({ reportTab: { ...s.reportTab, loading: true } }));
    this.openViewTab(REPORT_TAB);
    const reports = await this.loadReports();
    const want = path === undefined ? (reports[0]?.path ?? null) : path;
    let report: SavedReport | null = null;
    if (want) {
      const text = await this.currentText(want).catch(() => null);
      if (text == null) this.toast(`Couldn't read ${want}.`, 'error');
      else report = parseReportFile(want, text);
    }
    const now = report ? null : await this.bookProfile().then((p) => (p ? reportNumbers(p, 'book') : null), () => null);
    this.store.set((s) => ({
      reportTab: { ...s.reportTab, path: report ? want : null, report, reports, now, loading: false, metric: s.reportTab.path === (report ? want : null) ? s.reportTab.metric : null },
    }));
  }

  /** The count the report tab's chart shows. */
  setReportMetric(metric: string) {
    this.store.set((s) => ({ reportTab: { ...s.reportTab, metric } }));
  }

  /** Replies whose reports are being saved, so the reply's end and its card's Open the Report save it once. */
  private savingReports = new Map<string, Promise<string | null>>();

  /**
   * A reply's report, saved in the book's folder (.foreword/reports) with the
   * book's numbers as they are now: its file, once; null if the reply has no
   * whole report or it couldn't be written.
   */
  saveReport(itemId: string): Promise<string | null> {
    const item = this.state.agent.items.find((i) => i.id === itemId);
    if (item?.kind !== 'assistant') return Promise.resolve(null);
    if (item.report) return Promise.resolve(item.report);
    const pending = this.savingReports.get(itemId);
    if (pending) return pending;
    const run = (async () => {
      const draft = reportOf(item.text);
      if (!draft || draft.writing) return null;
      const items = this.state.agent.items;
      const asked = items
        .slice(0, items.indexOf(item))
        .reverse()
        .find((i): i is Extract<ChatItem, { kind: 'user' }> => i.kind === 'user');
      const title = draft.title || messageLine(asked?.readFor ?? asked?.text ?? '') || 'Report';
      const now = new Date();
      const profile = await this.bookProfile().catch(() => null);
      const by = asked?.by ? [ASSISTANT_NAMES[asked.by.assistant], asked.by.model].filter(Boolean).join(' · ') : '';
      const { writing: _writing, ...written } = draft;
      const path = reportPath(title, now, this.state.workspace?.files ?? []);
      const report: SavedReport = { ...written, title, path, written: writtenStamp(now), by, numbers: profile ? reportNumbers(profile, draft.about) : null };
      // The chapters' notes from a read before it, beside it.
      const read = asked ? this.readNotes.get(asked.id) : undefined;
      if (read) report.notes = path.replace(/\.md$/, '.notes.md');
      try {
        await ipc.fsMkdir(REPORTS_DIR).catch(() => {});
        await ipc.fsWrite(path, reportMarkdown(report), null);
        if (read && report.notes) await ipc.fsWrite(report.notes, notesMarkdown(title, read), (await ipc.fsHash(report.notes).catch(() => null)) ?? null);
      } catch (e) {
        this.toast(`Couldn't save the report: ${errorMessage(e)}`, 'error');
        return null;
      }
      this.updateItem(itemId, (it) => (it.kind === 'assistant' ? { ...it, report: path } : it));
      await this.refreshFiles();
      return path;
    })().finally(() => this.savingReports.delete(itemId));
    this.savingReports.set(itemId, run);
    return run;
  }

  /** When the author last pressed a key in an editor (ms). */
  private typedAt = 0;

  /**
   * A report's reply has ended: it's saved, and shown in its tab, unless the
   * author has been typing in the book in the last few seconds (then a toast
   * offers it, rather than taking the editor from under them).
   */
  private async reportEnded(itemId: string) {
    const path = await this.saveReport(itemId);
    if (!path) return;
    const typing = Date.now() - this.typedAt < 15_000 && this.state.viewTab !== REPORT_TAB;
    if (typing) this.toast('The report is ready.', 'info', [{ label: 'Open the Report', run: () => void this.openReport(path) }]);
    else await this.openReport(path);
  }

  /** "Open the Report" on a reply's card: saved first, if it isn't yet. */
  async openReplyReport(itemId: string) {
    const path = await this.saveReport(itemId);
    if (path) await this.openReport(path);
  }

  /** A report asked for from the report tab: sent in Report mode. */
  async askReport(question: string) {
    this.events.emit('show-agent-pane');
    await this.sendIn('report', question);
  }

  /** Run Again: the report's question once more, in Report mode, as the book is now. */
  async runReportAgain() {
    const r = this.state.reportTab.report;
    if (r) await this.askReport(againMessage(r.title));
  }

  /** A place a report names (`chapters/one.typ:42`), in the book as it is now; null if there's no such file. */
  private reportPlace(place: string): SourceRef | null {
    const ws = this.state.workspace;
    return ws ? refNamed(bookFiles(ws.files, ws.root), place) : null;
  }

  /** A place a report names, opened in the editor. */
  async openReportPlace(place: string) {
    const ref = this.reportPlace(place);
    if (ref) await this.openRef(ref);
    else this.toast(`There's no ${place.replace(/:.*$/, '')} in the book now.`, 'error');
  }

  /**
   * A finding's step: a TODO left at its first place, or a message in the
   * mode it names (Discuss, when it names none), with the finding in it.
   */
  async reportStep(finding: Finding, next: ReportNext | null) {
    const r = this.state.reportTab.report;
    if (!r) return;
    if (next?.to === 'todo') return this.findingTodo(finding, next.text);
    this.events.emit('show-agent-pane');
    await this.sendIn(next?.to ?? 'discuss', findingMessage(r, finding, next));
  }

  // ---- The whole book read chapter by chapter, for a report (report-read.ts) -----------------

  /** Conversations reading a chapter each, and what to do with their events. */
  private readers = new Map<string, (e: AgentEvent) => void>();
  /** The read running now: stop it ('skim': the report is written from what's read; 'stop': nothing is sent). */
  private readStop: ((how: 'skim' | 'stop') => void) | null = null;
  /** A read's notes, by the message they went with, until its report is saved beside them. */
  private readNotes = new Map<string, BookRead>();

  /** "Write it now": the read stops, and the report is written from the chapters read so far. */
  skimRead() {
    this.readStop?.('skim');
  }

  /**
   * What reads a whole-book report's chapters (Settings ▸ Assistant ▸ Reports
   * on the whole book): the assistant's faster model, the conversation's, or
   * one named, at the effort chosen when that model has it (else its own).
   */
  async chapterReader(): Promise<{ model: ModelRef | null; name: string; effort: string | null; effortName: string | null; key: string }> {
    const { models, model: current, effort: currentEffort, efforts } = this.state.agent;
    const { reportReadModel: which, reportReadEffort: word } = this.state.settings;
    const named = which !== 'fast' && which !== 'same' ? models.find((m) => m.id === which && m.supportsTools) : undefined;
    const model: ModelRef | null = which === 'same' ? current : (named ?? fastModel(models, current) ?? current);
    const same = !!model && !!current && model.id === current.id && model.providerID === current.providerID;
    let effort: string | null = null;
    if (word === 'same') effort = same ? currentEffort : null;
    else if (model) {
      const options = same ? efforts : ((await this.agent?.efforts(null, model).catch(() => null))?.options ?? []);
      effort = effortFor(word, options)?.value ?? null;
    }
    const name = (model && models.find((m) => m.id === model.id && m.providerID === model.providerID)?.name) || model?.id || 'its usual model';
    return { model, name, effort, effortName: effort ? effortOption(effort).name : null, key: `${this.state.settings.assistant}/${model ? effortKey(model) : '-'}/${effort ?? ''}` };
  }

  /** The effort a whole-book report is written at, when it isn't the conversation's own (null: the conversation's). */
  reportWriteEffort(): { value: string; name: string } | null {
    const word = this.state.settings.reportWriteEffort;
    const option = word === 'same' ? null : effortFor(word, this.state.agent.efforts);
    return option && option.value !== this.state.agent.effort ? { value: option.value, name: option.name } : null;
  }

  /** The conversation's effort to go back to once a report written at another has ended. */
  private effortBack: { sessionId: string; model: ModelRef; effort: string } | null = null;

  /**
   * What reading every chapter would take, for the card that asks: how many
   * chapters and words, and about how long at the speed of the last read on the
   * same model and effort (null: none yet), and what would read them.
   */
  async readPlan(): Promise<{ chapters: number; words: number; seconds: number | null; reader: { model: string; effort: string | null } } | null> {
    const profile = await this.bookProfile().catch(() => null);
    if (!profile || profile.chapters.length < READ_AT_LEAST) return null;
    const reader = await this.chapterReader();
    const rate = (readJson<Record<string, number>>(READ_RATES_KEY) ?? {})[reader.key];
    const chapters = profile.chapters.map((c): ChapterRead => ({ path: c.path, number: c.number, title: c.title, state: 'waiting', words: c.words }));
    return { chapters: chapters.length, words: chapters.reduce((t, c) => t + (c.words ?? 0), 0), seconds: rate ? readSecondsLeft({ chapters, rate }, Date.now()) : null, reader: { model: reader.name, effort: reader.effortName } };
  }

  /**
   * The author's answer to a reply that asks to have the whole book read: yes
   * reads every chapter, then has the report written; no has it written
   * without. Nothing is read before it.
   */
  async takeReadChoice(itemId: string, go: boolean) {
    const items = this.state.agent.items;
    const at = items.findIndex((it) => it.id === itemId);
    const item = items[at];
    if (item?.kind !== 'assistant' || item.readChoice || !readAsked(item.text) || this.state.agent.running || items.slice(at + 1).some((it) => it.kind === 'user')) return;
    const asked = items.slice(0, at).findLast((it): it is Extract<ChatItem, { kind: 'user' }> => it.kind === 'user');
    if (!(await this.enterMode('report'))) return;
    const choose = (readChoice: 'read' | 'skipped' | undefined) => this.updateItem(itemId, (it) => (it.kind === 'assistant' ? { ...it, readChoice } : it));
    choose(go ? 'read' : 'skipped');
    const sent = await this.send(readChoiceMessage(go), go && asked ? { read: { question: asked.text } } : {});
    // Not sent (it said why): asked again.
    if (!sent) choose(undefined);
  }

  /**
   * Each chapter read on its own, a few at a time, in conversations of their
   * own with the same assistant, model and effort, read-only, kept out of the
   * Tasks view: the notes to send with the message (null: no read, the book
   * has too few chapters), or 'stopped' when the author stopped it.
   */
  private async readBook(question: string, userId: string): Promise<string | 'stopped' | null> {
    const agent = this.agent;
    const profile = await this.bookProfile().catch(() => null);
    if (!agent || !profile || profile.chapters.length < READ_AT_LEAST) return null;
    const { sessionId: shown, taskId } = this.state.agent;
    const reader = await this.chapterReader();
    const rates = readJson<Record<string, number>>(READ_RATES_KEY) ?? {};
    const read: BookRead = {
      question,
      chapters: profile.chapters.map((c): ChapterRead => ({ path: c.path, number: c.number, title: c.title, state: 'waiting', words: c.words, lines: Object.values(c.lines).reduce((t, n) => t + n, 0) })),
      state: 'reading',
      started: Date.now(),
      reader: { model: reader.name, effort: reader.effortName },
      writer: this.reportWriteEffort()?.name ?? null,
      ...(rates[reader.key] ? { rate: rates[reader.key] } : {}),
    };
    const files = new Map(profile.chapters.map((c) => [c.path, new Set(c.files)]));
    const here = () => this.state.agent.sessionId === shown;
    const publish = () => {
      if (!here()) return;
      const done = read.chapters.filter((c) => c.state === 'done' || c.state === 'failed').length;
      this.setAgent({ reading: { ...read, chapters: read.chapters.map((c) => ({ ...c })) }, activity: { phase: 'tool', since: read.started, phaseSince: read.started, label: `Reading the book chapter by chapter: ${done} of ${read.chapters.length}` } });
    };
    const sessions = new Set<string>();
    let how: 'skim' | 'stop' | null = null;
    this.readStop = (h) => {
      how ??= h;
      for (const s of sessions) void agent.cancel(s).catch(() => {});
    };
    const entries: [string, string][] = [...this.instructionEntries().filter(([k]) => k === INSTRUCTIONS_KEY), [MODE_INSTRUCTIONS_KEY, NOTES_INSTRUCTIONS]];
    const root = this.state.workspace?.root ?? '';
    const one = async (c: ChapterRead) => {
      c.state = 'reading';
      c.started = Date.now();
      publish();
      let sessionId: string | null = null;
      try {
        sessionId = await agent.createSession(reader.model, { permissions: this.state.settings.permissions, readOnly: true, rules: this.authorRules(taskId), effort: reader.effort, instructions: entries });
        const id = sessionId;
        sessions.add(id);
        // Its own conversation, but never a task of its own.
        if (taskId) this.updateTaskRecord(taskId, (r) => ({ helpers: [...(r.helpers ?? []), id].slice(-500) }));
        const texts: string[] = [];
        // How far its reader has got: the chapter's lines it has read, from its reads.
        const calls = new Map<string, { name: string; input?: unknown }>();
        const seen = new Map<string, Set<number>>();
        const mine = files.get(c.path) ?? new Set([c.path]);
        const finished = new Promise<boolean>((resolve) => {
          const timer = window.setTimeout(() => resolve(false), READ_TIMEOUT);
          this.readers.set(id, (e) => {
            if (e.type === 'tool-started') calls.set(e.callId, { name: e.name });
            else if (e.type === 'tool-called') calls.set(e.callId, { name: calls.get(e.callId)?.name ?? '', input: e.input });
            else if (e.type === 'tool-succeeded') {
              const call = calls.get(e.callId);
              const got = call ? readOf(root, call.name, call.input, e.output) : null;
              if (got && mine.has(got.path)) {
                const lines = seen.get(got.path) ?? new Set<number>();
                got.lines.forEach((_, i) => lines.add(got.start + i));
                seen.set(got.path, lines);
                c.seen = [...seen.values()].reduce((t, l) => t + l.size, 0);
                publish();
              }
            } else if (e.type === 'text-delta' && !c.writing) {
              c.writing = true;
              publish();
            } else if (e.type === 'text-ended') texts.push(e.text);
            // It may only read: anything else is refused, and a question goes unanswered.
            else if (e.type === 'permission-asked') void agent.replyPermission(id, e.requestId, 'reject').catch(() => {});
            else if (e.type === 'form-asked') void agent.cancelForm(id, e.form.id).catch(() => {});
            else if (e.type === 'turn-finished') {
              window.clearTimeout(timer);
              resolve(e.outcome === 'succeeded');
            }
          });
        });
        for (const [key, text] of entries) await agent.setInstructions(id, key, text);
        if (how) throw new Error('stopped');
        await agent.send(id, notesMessage(question, c), []);
        const notes = (await finished) && !how ? notesOf(texts.join('\n\n')) : '';
        c.state = notes ? 'done' : 'failed';
        c.ended = Date.now();
        if (notes) c.notes = notes;
      } catch {
        c.state = 'failed';
      } finally {
        if (sessionId) {
          this.readers.delete(sessionId);
          sessions.delete(sessionId);
          if (c.state !== 'done') void agent.cancel(sessionId).catch(() => {});
        }
        publish();
      }
    };
    let next = 0;
    const lane = async () => {
      while (!how && next < read.chapters.length) await one(read.chapters[next++]);
    };
    publish();
    await Promise.all(Array.from({ length: READ_LANES }, lane));
    this.readStop = null;
    // Left unread by a stop, or failed: not read.
    for (const c of read.chapters) if (c.state !== 'done') c.state = 'failed';
    read.state = how === 'stop' ? 'stopped' : how === 'skim' ? 'skimmed' : 'done';
    const count = read.chapters.filter((c) => c.state === 'done').length;
    // How fast this model and effort read, for the next read's first estimate.
    const rate = readRate(read);
    if (rate) writeJson(READ_RATES_KEY, { ...rates, [reader.key]: rate });
    this.readNotes.set(userId, read);
    if (this.readNotes.size > 10) this.readNotes.delete(this.readNotes.keys().next().value!);
    this.updateItem(userId, (it) => (it.kind === 'user' ? { ...it, read: { chapters: read.chapters.length, read: count, ...(how === 'skim' && { skimmed: true }) } } : it));
    if (here()) this.setAgent({ reading: null, activity: { phase: 'sending', since: Date.now() } });
    return how === 'stop' ? 'stopped' : readReminder(read);
  }

  /** The notes a read already made for the message `from`, for Try again: nothing is read twice (null: none, or it was stopped). */
  private keptNotes(from: string | undefined, userId: string): string | null {
    const read = from ? this.readNotes.get(from) : undefined;
    const count = read?.chapters.filter((c) => c.state === 'done').length ?? 0;
    if (!read || read.state === 'stopped' || !count) return null;
    this.readNotes.set(userId, read);
    this.updateItem(userId, (it) => (it.kind === 'user' ? { ...it, read: { chapters: read.chapters.length, read: count, ...(read.state === 'skimmed' && { skimmed: true }) } } : it));
    return readReminder(read);
  }

  /** A TODO for a finding, on the line before its first place (undoable in the editor). */
  async findingTodo(finding: Finding, text = finding.title) {
    const ref = finding.at.map((p) => this.reportPlace(p.place)).find((x) => x?.line);
    if (!ref?.line) return this.toast('This finding names no line in the book to leave a TODO at.', 'error');
    const line = ref.line;
    try {
      if (!(await this.editFile(ref.path, (t) => withTodoAt(t, line, text)))) return this.toast(`${ref.path} has no line ${line} now.`, 'error');
    } catch (e) {
      return this.toast(`Couldn't update ${ref.path}: ${errorMessage(e)}`, 'error');
    }
    await this.scanTodos();
    this.toast(`Left a TODO in ${fileName(ref.path, this.state.names)}, line ${line}.`, 'info', [{ label: 'Show It', run: () => void this.openAt(ref.path, line) }]);
  }

  /**
   * The book's chapters for the To do tab, in order, each with its files (the
   * chapter, then what it includes), and the one being written in. Without a
   * main file that includes chapters, none: then a chapter is its file.
   */
  todoBook(): { chapters: BookChapter[]; here: string | null; chapterOf: (path: string) => string | null } {
    // From what each file includes, read with the book's names (so it follows them: `names` changes with it).
    const tree = (path: string, seen: Set<string>): string[] => {
      if (seen.has(path)) return [];
      seen.add(path);
      return [path, ...(this.includeLines.get(path) ?? []).flatMap((x) => tree(x.file, seen))];
    };
    const chapters = this.state.names.chapters.map((path) => ({ path, files: tree(path, new Set()) }));
    const chapterOf = (path: string) => chapters.find((c) => c.files.includes(path))?.path ?? null;
    const active = this.state.active;
    return { chapters, here: active ? chapterOf(active) : null, chapterOf };
  }

  /** The file the To do tab's editor shows (opened for it if it has no tab), kept open while it does. */
  private todoPassage: string | null = null;

  /** The open file for the To do tab's editor, opened for it if need be (null: it can't be read). */
  async todoPassageDoc(path: string): Promise<Doc | null> {
    const doc = await this.diffDoc(path);
    if (doc && this.state.tabs.includes(TODO_TAB)) {
      if (this.todoPassage !== path) this.scheduleDiffRelease();
      this.todoPassage = path;
    }
    return doc;
  }

  /** The files the "what changed" tabs and the To do tab edit as they are now: kept open while they show them. */
  private editedInViewTabs(): Set<string> {
    const paths = this.liveDiffPaths();
    if (this.todoPassage && this.state.tabs.includes(TODO_TAB)) paths.add(this.todoPassage);
    return paths;
  }

  /**
   * The next TODO in the chapter being written in, after the cursor (`back`:
   * before it), round to the first again: in the To do tab, the next one in
   * its list.
   */
  async nextTodo(back = false) {
    if (this.state.viewTab === TODO_TAB) return this.events.emit('todo-tab-move', back ? -1 : 1);
    const w = this.writer();
    const path = w?.path ?? this.state.active;
    if (!path) return;
    const files = await this.chapterFiles(path);
    const order = (t: Todo) => files.indexOf(t.path);
    const list = this.state.todos.filter((t) => files.includes(t.path)).sort((a, b) => order(a) - order(b) || a.line - b.line);
    if (!list.length) return this.toast('No TODOs in this chapter.');
    const line = w?.editor.getPosition()?.lineNumber ?? 0;
    const here = files.indexOf(path);
    const after = (t: Todo) => order(t) > here || (t.path === path && t.line > line);
    const before = (t: Todo) => order(t) < here || (t.path === path && t.line < line);
    const target = back ? ([...list].reverse().find(before) ?? list[list.length - 1]) : (list.find(after) ?? list[0]);
    const text = (await this.textOf(target.path)) ?? '';
    const at = todoAt(text.split('\n')[target.line - 1] ?? '', target.path, target.line);
    await this.openAt(target.path, target.line, at?.from ?? 1);
  }

  /**
   * Ask the assistant to do a TODO, with its line attached: as a change to the
   * book, or in a mode the author picked from its menu (talked through in
   * Discuss, answered in Ask, drawn in Figures). A TODO can ask for any of them.
   */
  async askTodo(todo: Todo, mode: RequestMode = 'edit') {
    // In the diff it's in, when that's where the author is writing; else in its tab.
    const editor = await this.writerFor(todo.path);
    const model = editor?.getModel();
    if (editor && model) {
      editor.revealLineInCenter(todo.line);
      editor.setSelection(new monaco.Range(todo.line, 1, todo.line, model.getLineMaxColumn(todo.line)));
      editor.focus();
    }
    this.setAgent({ attachments: [] });
    await this.attachSelection({ focus: false });
    this.events.emit('show-agent-pane');
    await this.sendIn(mode, todoPrompt(todo));
  }

  /** A Makefile so the book builds without Foreword (`make` → export/<name>.pdf). */
  async addMakefile() {
    const ws = this.state.workspace;
    if (!ws) return;
    const fonts = this.state.project.settings.fontPaths ?? [];
    try {
      await ipc.fsWrite('Makefile', makefile(ws.name, ws.entry ?? 'main.typ', fonts, this.typstRoot() || '.'), null);
      await this.refreshFiles();
      await this.openFile('Makefile');
      this.toast('Added a Makefile: run make in the book folder to build the PDF into export/ (needs brew install typst).');
    } catch (e) {
      this.toast(`Couldn't add a Makefile: ${errorMessage(e)}`, 'error');
    }
  }

  // ---- review comments -----------------------------------------------------------------

  /** The turn addressing comments: which, in which conversation, and the files and passages as they were. */
  private reviewTurn: { sessionId: string | null; ids: string[]; before: Record<string, string>; at: Record<string, [number, number]> } | null = null;

  async loadReview() {
    const exists = (this.state.workspace?.files ?? []).includes(REVIEW_FILE);
    const comments = exists ? parseReview(await ipc.fsRead(REVIEW_FILE).then((r) => r.text, () => '')) : [];
    this.store.set((s) => ({ review: { ...s.review, comments } }));
  }

  private async saveReview(comments: ReviewComment[]) {
    this.store.set((s) => ({ review: { ...s.review, comments } }));
    try {
      const hash = await ipc.fsHash(REVIEW_FILE);
      if (hash === null) await ipc.fsMkdir('.foreword').catch(() => {});
      await ipc.fsWrite(REVIEW_FILE, serializeReview(comments), hash);
      if (hash === null) await this.refreshFiles();
    } catch (e) {
      this.toast(`Couldn't save the comments: ${errorMessage(e)}`, 'error');
    }
  }

  private updateComment(id: string, patch: (c: ReviewComment) => ReviewComment) {
    return this.saveReview(this.state.review.comments.map((c) => (c.id === id ? patch(c) : c)));
  }

  /** The current text of a file: its buffer if open, else from disk. */
  private async currentText(path: string): Promise<string | null> {
    const doc = this.docs?.get(path);
    if (doc) return doc.model.getValue();
    return ipc.fsRead(path).then((r) => r.text, () => null);
  }

  /** ⌘P: go to a file. */
  openQuickOpen() {
    if (!this.state.workspace) return;
    this.store.set({ quickOpen: 'files' });
    this.events.emit('quick-open', 'files');
  }

  /** ⇧⌘P: the command palette (the same box, with ">" typed). It works without a book too. */
  openCommandPalette() {
    this.store.set({ quickOpen: 'commands' });
    this.events.emit('quick-open', 'commands');
  }

  /** File → Open Recent → More… (⌃R, as in VS Code): the palette, with "Open Recent: " typed, so a book is found by name. */
  openRecentPicker() {
    this.store.set({ quickOpen: 'recent' });
    this.events.emit('quick-open', 'recent');
  }

  /** File → Open Recent → Clear Recently Opened, after asking (as VS Code does). Every window's list, and the Dock's. */
  async clearRecent() {
    if (!this.state.recent.length) return;
    if (!(await this.confirmAction('Clear the list of recently opened books? The books themselves stay where they are.', 'Clear Recently Opened', 'Clear'))) return;
    writeJson(RECENT_KEY, []);
    this.store.set({ recent: [] });
    await ipc.recentBooks([]);
  }

  closeQuickOpen() {
    this.store.set({ quickOpen: false });
  }

  /** The Review view in the sidebar (shown, if the sidebar was hidden). */
  showReview() {
    this.events.emit('show-explorer');
    this.showSidebar('review');
  }

  /** Comment on the selection where the author is writing: a box to write it in opens under the passage. */
  async addComment() {
    const w = this.writer();
    const path = w?.path;
    const model = w?.editor.getModel();
    const range = w?.editor.getSelection();
    if (!path || !model || !range || range.isEmpty()) return this.toast('Select the passage you want to comment on first.');
    this.store.set((s) => ({ review: { ...s.review, draft: { path, start: model.getOffsetAt(range.getStartPosition()), end: model.getOffsetAt(range.getEndPosition()) } } }));
  }

  cancelComment() {
    this.store.set((s) => ({ review: { ...s.review, draft: null } }));
    this.writer()?.editor.focus();
  }

  /** Save the comment being written. */
  async saveDraftComment(text: string) {
    const draft = this.state.review.draft;
    if (!draft || !text.trim()) return this.cancelComment();
    const full = await this.currentText(draft.path);
    if (full == null) return this.cancelComment();
    const comment = makeComment(nextCommentId(this.state.review.comments), draft.path, full, draft.start, draft.end, text);
    this.store.set((s) => ({ review: { ...s.review, draft: null } }));
    await this.saveReview([...this.state.review.comments, comment]);
    this.writer()?.editor.focus();
  }

  async editComment(id: string, text: string) {
    if (text.trim()) await this.updateComment(id, (c) => ({ ...c, text: text.trim() }));
  }

  async deleteComment(id: string) {
    await this.saveReview(this.state.review.comments.filter((x) => x.id !== id));
  }

  async setCommentStatus(id: string, status: ReviewComment['status']) {
    await this.updateComment(id, (c) => ({ ...c, status, resolved: status === 'resolved' ? Date.now() : undefined }));
  }

  async clearResolved() {
    await this.saveReview(this.state.review.comments.filter((x) => x.status !== 'resolved'));
  }

  /** Where a comment's passage is now (1-based lines), or null if it has changed. */
  async locateComment(c: ReviewComment): Promise<{ start: number; end: number; line: number } | null> {
    const text = await this.currentText(c.path);
    const at = text == null ? null : locate(text, c);
    return at && text != null ? { start: at[0], end: at[1], line: text.slice(0, at[0]).split('\n').length } : null;
  }

  async goToComment(c: ReviewComment) {
    const at = await this.locateComment(c);
    await this.openAt(c.path, at?.line ?? c.outcome?.change?.line ?? c.line);
    const model = this.editor?.getModel();
    if (at && model) this.editor!.setSelection(monaco.Range.fromPositions(model.getPositionAt(at.start), model.getPositionAt(at.end)));
  }

  /**
   * Ask the assistant to fix comments (one, or every open one). It reports on
   * each; a changed passage waits for the author to keep or undo it.
   */
  async addressComments(ids?: string[]) {
    const open = this.state.review.comments.filter((c) => c.status === 'open' && (!ids || ids.includes(c.id)));
    if (!open.length || this.state.agent.running || this.reviewTurn) return;
    const located = [];
    const before: Record<string, string> = {};
    const at: Record<string, [number, number]> = {};
    for (const comment of open) {
      const where = await this.locateComment(comment);
      located.push({ comment, line: where?.line ?? null });
      if (before[comment.path] === undefined) before[comment.path] = (await this.currentText(comment.path)) ?? '';
      if (where) at[comment.id] = [where.start, where.end];
    }
    this.events.emit('show-agent-pane');
    this.reviewTurn = { sessionId: null, ids: open.map((c) => c.id), before, at };
    this.store.set((s) => ({ review: { ...s.review, busy: open.map((c) => c.id) } }));
    if (!(await this.sendIn('edit', addressPrompt(located)))) {
      this.reviewTurn = null;
      this.store.set((s) => ({ review: { ...s.review, busy: [] } }));
      return;
    }
    if (this.reviewTurn) this.reviewTurn.sessionId = this.state.agent.sessionId;
  }

  /** The turn addressing comments has ended (shown, or in the background): record what it did with each. */
  private async afterReviewTurn(sessionId = this.state.agent.sessionId) {
    const turn = this.reviewTurn;
    if (!turn || (turn.sessionId && turn.sessionId !== sessionId)) return;
    this.reviewTurn = null;
    this.store.set((s) => ({ review: { ...s.review, busy: [] } }));
    // Its last reply: on screen, or from OpenCode if the conversation isn't shown.
    let reply = '';
    if (sessionId === this.state.agent.sessionId) {
      const last = [...this.state.agent.items].reverse().find((i) => i.kind === 'assistant');
      reply = last?.kind === 'assistant' ? last.text : '';
    } else if (sessionId && this.agent) {
      const items = itemsFromContext(await this.agent.sessionContext(sessionId).catch(() => []));
      const last = [...items].reverse().find((i) => i.kind === 'assistant');
      reply = last?.kind === 'assistant' ? last.text : '';
    }
    const reports = parseReport(reply).filter((r) => turn.ids.includes(r.id));
    const now = Date.now();
    const after: Record<string, string> = {};
    for (const path of Object.keys(turn.before)) after[path] = (await this.currentText(path)) ?? '';
    await this.saveReview(
      this.state.review.comments.map((c) => {
        const r = reports.find((x) => x.id === c.id);
        if (!r) return c;
        if (r.kind === 'declined') return { ...c, outcome: { kind: 'declined', note: r.note, at: now } };
        const span = turn.at[c.id];
        const change = span && turn.before[c.path] !== undefined ? (passageChange(turn.before[c.path], after[c.path], span[0], span[1]) ?? undefined) : undefined;
        return { ...c, status: 'addressed', outcome: { kind: 'changed', note: r.note, at: now, change } };
      }),
    );
    const changed = reports.filter((r) => r.kind === 'changed').length;
    const declined = reports.filter((r) => r.kind === 'declined').length;
    const silent = turn.ids.length - reports.length;
    const parts = [
      changed ? `${changed} changed (check ${changed > 1 ? 'them' : 'it'} in the editor or the Review tab: keep or undo)` : '',
      declined ? `${declined} declined (the reason is on the comment)` : '',
      silent ? `${silent} not reported on, still open` : '',
    ].filter(Boolean);
    this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: `Review: ${parts.join('; ')}.` });
  }

  /** Keep the assistant's change for a comment: it's resolved. */
  async keepChange(id: string) {
    await this.setCommentStatus(id, 'resolved');
  }

  /** Undo the assistant's change for a comment (if the passage is still as it left it), and reopen it. */
  async undoCommentChange(id: string) {
    const c = this.state.review.comments.find((x) => x.id === id);
    const change = c?.outcome?.change;
    if (!c || !change) return;
    const text = await this.currentText(c.path);
    const next = text == null ? null : undoChange(text, change);
    if (next == null) return this.toast('That passage has changed since, so the change can’t be undone here. History has the earlier version.', 'error');
    try {
      await this.editFile(c.path, () => next);
    } catch (e) {
      return this.toast(`Couldn't undo it: ${errorMessage(e)}`, 'error');
    }
    await this.updateComment(id, (x) => ({ ...x, status: 'open', outcome: undefined }));
    this.toast('Undone: the passage is back as it was, and the comment is open again.');
  }

  // ---- cover --------------------------------------------------------------------------

  hasCover() {
    return (this.state.workspace?.files ?? []).includes(COVER_PREVIEW);
  }

  /** Whether the cover has the designer's measurements (cover/spec.typ), for Update Cover from Book. */
  hasCoverSpec() {
    return (this.state.workspace?.files ?? []).includes(COVER_SPEC);
  }

  /** Whether the preview shows the cover the designer made, with its guides (cover/preview.typ, cover/spec.typ beside it). */
  showsCover() {
    return this.state.previewFile === COVER_PREVIEW && this.hasCover() && this.hasCoverSpec();
  }

  /** The cover in the preview, with its guides; the cover designer when the book has none yet. */
  async showCover() {
    if (!this.hasCover()) return this.openCoverDialog();
    await this.showFileInPreview(COVER_PREVIEW);
  }

  openCoverDialog() {
    if (this.hasCover()) {
      void this.showFileInPreview(COVER_PREVIEW);
      void this.openFile(COVER_DESIGN);
      return;
    }
    this.store.set({ coverDialogOpen: true });
    this.syncPreviewVisibility();
  }

  closeCoverDialog() {
    this.store.set({ coverDialogOpen: false });
    this.syncPreviewVisibility();
  }

  /** The book's page size, title and author (from its main file) and page count, for the cover. */
  async bookMeasurements(): Promise<{ width: string | null; height: string | null; pages: number | null; title: string | null; author: string | null }> {
    const ws = this.state.workspace;
    const main = ws?.entry ? await this.currentText(ws.entry) : null;
    const trim = main ? trimFromMain(main) : null;
    return { width: trim?.width ?? null, height: trim?.height ?? null, pages: this.state.bookPages, ...(main ? namesFromMain(main) : { title: null, author: null }) };
  }

  /** Create cover/ from a style, then preview it. Never overwrites: throws if any of its files exist. */
  async designCover(styleId: string, info: Omit<CoverInfo, 'width' | 'height' | 'pages'> & Partial<Pick<CoverInfo, 'width' | 'height' | 'pages'>>) {
    const style = COVER_STYLES.find((s) => s.id === styleId) ?? COVER_STYLES[0];
    const book = await this.bookMeasurements();
    const files = coverFiles(style, { ...info, width: info.width ?? book.width ?? '6in', height: info.height ?? book.height ?? '9in', pages: info.pages ?? book.pages ?? 200 });
    const taken = [];
    for (const f of files) if (await ipc.fsHash(f.path)) taken.push(f.path);
    if (taken.length) throw new Error(`${taken.join(', ')} already exist${taken.length === 1 ? 's' : ''}. Move or rename them first.`);
    try {
      await ipc.fsMkdir(COVER_DIR);
    } catch (e) {
      if (!/already exists/.test(errorMessage(e))) throw e;
    }
    for (const f of files) await ipc.fsWrite(f.path, f.text, null);
    await this.refreshFiles();
    this.closeCoverDialog();
    await this.showFileInPreview(COVER_PREVIEW);
    await this.openFile(COVER_DESIGN);
    this.toast('Cover created: edit cover/design.typ; the preview shows it with guides. Switch back with Book in the preview.');
  }

  /** Bring the cover's page size and page count (spine) in line with the book. */
  async updateCoverFromBook(pages?: number) {
    const book = await this.bookMeasurements();
    if (pages) book.pages = pages;
    if (!book.pages) return this.toast('Show the book in the preview once, so Foreword knows its page count.', 'error');
    try {
      await this.editForExport(COVER_SPEC, (text) => updateSpec(text, book));
      this.toast(`Cover updated: ${book.pages} pages${book.width ? `, ${book.width} × ${book.height}` : ''}.`);
    } catch (e) {
      this.toast(`Couldn't update the cover: ${errorMessage(e)}`, 'error');
    }
  }

  // ---- the assistant's marks in the editor ---------------------------------------------

  /** Recent agent versions per file, for the "changed by the assistant" marks. */
  private aiEdits = new Map<string, AiEdit[]>();
  /** Versions never change: their per-file changes are worked out once. */
  private aiEditCache = new Map<string, AiEdit>();

  aiEditsFor(path: string): AiEdit[] {
    return this.aiEdits.get(path) ?? [];
  }

  /** What the assistant has read in the current conversation. */
  private aiReads: AiRead[] = [];

  aiReadsFor(path: string): AiRead[] {
    return this.aiReads.filter((r) => r.path === path);
  }

  private addAiRead(read: AiRead) {
    this.setAiReads([...this.aiReads, read]);
  }

  private setAiReads(reads: AiRead[]) {
    this.aiReads = reads;
    this.store.set((s) => ({ aiMarks: s.aiMarks + 1 }));
  }

  /** Who's answering now: the assistant, its model's name and the effort. */
  private turnBy(): TurnBy {
    const a = this.state.agent;
    const model = a.model ? (a.models.find((m) => m.providerID === a.model!.providerID && m.id === a.model!.id)?.name ?? a.model.id) : null;
    const effort = a.effort && a.effort !== 'default' ? (a.efforts.find((o) => o.value === a.effort)?.name ?? a.effort) : null;
    return { assistant: this.state.settings.assistant, model, effort };
  }

  /** A book file's text as it is now: the editor's, if it's open, else the file's (null if it can't be read). */
  async textOf(path: string): Promise<string | null> {
    const doc = this.docs?.get(path);
    if (doc) return doc.model.getValue();
    try {
      return (await ipc.fsRead(path)).text;
    } catch {
      return null;
    }
  }

  /** From the chat: the text an edit wrote, selected in the editor. */
  async showEdit(path: string, after: string) {
    await this.openFile(path);
    const editor = this.editor;
    const model = editor?.getModel();
    if (!editor || !model || this.state.active !== path) return;
    const found = after ? model.findMatches(after, false, false, true, null, false, 2) : [];
    if (found.length !== 1) return this.toast(after ? 'That text has changed since the assistant wrote it.' : 'The assistant only took text out there.');
    this.showWords(found[0].range);
  }

  /**
   * Words the chat points to (Show, or a change just made from it): selected
   * and in view, with the editor focused, so the selection is drawn in full
   * and not in the pale colour Monaco gives an unfocused editor's.
   */
  private showWords(range: monaco.IRange) {
    const editor = this.editor;
    if (!editor) return;
    editor.setSelection(range);
    editor.revealRangeInCenterIfOutsideViewport(range);
    editor.focus();
  }

  /** From the chat: put back what one edit replaced (in the editor, so ⌘Z brings the edit back). Whether it could. */
  async undoEdit(path: string, before: string, after: string): Promise<boolean> {
    await this.openFile(path);
    const editor = this.editor;
    const model = editor?.getModel();
    if (!editor || !model || this.state.active !== path) return false;
    const found = after ? model.findMatches(after, false, false, true, null, false, 2) : [];
    if (found.length !== 1) {
      this.toast(found.length ? 'That text is in the file more than once: undo it there, or in History.' : 'That text has changed since the assistant wrote it: undo it in History.', 'error');
      return false;
    }
    const range = found[0].range;
    editor.pushUndoStop();
    editor.executeEdits('undo-assistant-edit', [{ range, text: before, forceMoveMarkers: true }]);
    editor.pushUndoStop();
    const start = range.getStartPosition();
    const end = model.getPositionAt(model.getOffsetAt(start) + before.length);
    editor.setSelection(monaco.Range.fromPositions(start, end));
    editor.revealRangeInCenterIfOutsideViewport(monaco.Range.fromPositions(start, end));
    this.toast('Edit undone (⌘Z to bring it back).');
    return true;
  }

  /** From the chat: open the file with the lines the assistant read selected. */
  async showRead(read: { path: string; from: number; to: number }) {
    await this.openAt(read.path, read.from);
    const editor = this.editor;
    const model = editor?.getModel();
    if (!editor || !model || this.state.active !== read.path) return;
    const to = Math.min(read.to, model.getLineCount());
    editor.setSelection(new monaco.Range(read.from, 1, to, model.getLineMaxColumn(to)));
    editor.revealRangeInCenterIfOutsideViewport(new monaco.Range(read.from, 1, to, 1));
  }

  /**
   * From the chat: a place a reply points to (`one.typ:42`), with the cursor
   * there, or its lines selected when it names more than one (`one.typ:42-48`);
   * or the file, as from Files (a picture or PDF in Preview).
   */
  async openRef({ path, line, column, endLine }: SourceRef) {
    if (!line || isPicture(path) || /\.pdf$/i.test(path)) return this.openFile(path);
    if (endLine) return this.showRead({ path, from: line, to: endLine });
    await this.openAt(path, line, column);
  }

  /** The assistant's changes to a file, from History's agent versions (the most recent ones). */
  async loadAiEdits(path: string) {
    if (this.state.history.status !== 'ready') return;
    try {
      const versions = (await ipc.historyList(80, path)).filter((v) => v.kind === 'agent').slice(0, AI_EDIT_VERSIONS);
      const edits: AiEdit[] = [];
      for (const v of versions) {
        const e = await this.aiEditOf(v, path);
        if (e) edits.push(e);
      }
      this.aiEdits.set(path, edits);
      this.store.set((s) => ({ aiMarks: s.aiMarks + 1 }));
    } catch (e) {
      console.warn('assistant marks: history', e);
    }
  }

  /** What one agent version changed in a file (cached; null if it isn't a text file there). */
  private async aiEditOf(v: Version, path: string): Promise<AiEdit | null> {
    const key = `${v.id}\0${path}`;
    let e = this.aiEditCache.get(key);
    if (!e) {
      try {
        const [before, after] = await Promise.all([v.parent ? ipc.historyFile(v.parent, path) : Promise.resolve(null), ipc.historyFile(v.id, path)]);
        if (after === null) return null;
        e = aiEdit(v, before, after);
        this.aiEditCache.set(key, e);
      } catch {
        return null; // not a text file
      }
    }
    return e;
  }

  /**
   * Each task's place in History: the version right after its last turn, and
   * the versions its turns made (with any assistant). In memory: after a
   * restart, edits are reported from the next turn on.
   */
  private turnVersions = new Map<string, { head: string; versions: string[] }>();

  private recordTurn(taskId: string | null, turn: { head: string | null; created: string | null }) {
    if (!taskId || !turn.head) return;
    const t = this.turnVersions.get(taskId) ?? { head: turn.head, versions: [] };
    t.head = turn.head;
    if (turn.created) t.versions.push(turn.created);
    this.turnVersions.set(taskId, t);
    if (turn.created) void this.noteTaskChanges(taskId, turn.created);
  }

  /**
   * The author's changes, since this task's last turn, to text the assistant
   * wrote in it ("you wrote A, the author changed it to A′"), for the next
   * message. Between turns only the author changes the files.
   */
  private async authorEditsSince(taskId: string): Promise<AuthorEdit[]> {
    const turn = this.turnVersions.get(taskId);
    if (!turn?.versions.length || this.state.history.status !== 'ready') return [];
    try {
      const paths = new Set<string>();
      for (const id of turn.versions) for (const c of await ipc.historyChanges(null, id)) if (c.status !== 'D') paths.add(c.path);
      const out: AuthorEdit[] = [];
      for (const path of paths) {
        const [after, current] = await Promise.all([ipc.historyFile(turn.head, path).catch(() => null), ipc.fsRead(path).then((f) => f.text).catch(() => null)]);
        if (after == null || current == null || after === current) continue;
        const versions = (await ipc.historyList(80, path)).filter((v) => turn.versions.includes(v.id));
        const edits = (await Promise.all(versions.map((v) => this.aiEditOf(v, path)))).filter((e): e is AiEdit => !!e);
        const lines = editMarks(edits, after).filter((m) => !m.removal);
        out.push(...authorEdits(path, after, current, lines));
      }
      return out.slice(0, 6);
    } catch (e) {
      console.warn("author's edits: history", e);
      return [];
    }
  }

  /** After a turn (or once History is up): reload the marks for the open files. */
  private async refreshAiEdits() {
    for (const path of fileTabs(this.state.tabs)) await this.loadAiEdits(path);
  }

  /** "What changed" for a version, by id (from a mark's hover). */
  async showVersionChanges(versionId: string) {
    const version = this.state.history.versions.find((v) => v.id === versionId) ?? (await ipc.historyList(300).catch(() => [])).find((v) => v.id === versionId);
    if (!version) return this.toast('That version is too far back in History to show here.', 'error');
    await this.history.showChanges(version);
  }

  /** History, showing only the versions that changed `path`. */
  async showFileHistory(path: string) {
    this.revealSidebar('history');
    await this.history.setFilter(path);
  }

  // ---- printing ------------------------------------------------------------------------

  openPrint() {
    if (!this.state.workspace?.entry) return this.toast('Open a book first.', 'error');
    this.store.set((s) => ({ print: { ...s.print, open: true } }));
    this.syncPreviewVisibility();
    void this.preparePrint();
  }

  closePrint() {
    this.store.set((s) => ({ print: { ...s.print, open: false } }));
    this.syncPreviewVisibility();
  }

  /**
   * Make the print files (the interior with bleed, through a generated wrapper
   * that includes the book unchanged; and the cover), then check them.
   */
  async preparePrint() {
    const ws = this.state.workspace;
    if (!ws?.entry || this.state.print.status === 'working') return;
    const setPrint = (p: Partial<StudioState['print']>) => this.store.set((s) => ({ print: { ...s.print, ...p } }));
    if (!this.typst.running) {
      setPrint({ status: 'done', files: {}, checks: [{ level: 'bad', text: 'The print files need the Typst preview running. Restart the preview and try again.' }] });
      return;
    }
    setPrint({ status: 'working' });
    const rel = (path: string) => (path.startsWith(ws.root + '/') ? path.slice(ws.root.length + 1) : path);
    const info = (path: string) => ipc.pdfInfo(path).catch((): PdfInfo | null => null);
    const failures: Check[] = [];
    const files: StudioState['print']['files'] = {};
    try {
      const unsaved = (await this.docs?.saveAll()) ?? [];
      if (unsaved.length) throw new Error(`couldn't save ${unsaved.map((f) => f.path).join(', ')}`);

      // The wrapper is Foreword's own file; never write over anything else there.
      const existing = await ipc.fsRead(PRINT_WRAPPER).catch(() => null);
      if (existing && !existing.text.startsWith('// Foreword writes this file for printing')) throw new Error(`${PRINT_WRAPPER} isn't Foreword's; move it away first`);
      const wrapper = printWrapper(ws.entry);
      if (!existing) {
        await ipc.fsMkdir('.foreword').catch(() => {});
        await ipc.fsWrite(PRINT_WRAPPER, wrapper, null);
      }
      await this.editForExport(PRINT_WRAPPER, () => wrapper);

      let interior: PdfInfo | null = null;
      try {
        files.interior = rel(await this.typst.exportPdf(`${ws.root}/${PRINT_WRAPPER}`));
        interior = await info(files.interior);
      } catch (e) {
        failures.push({ level: 'bad', text: `The interior PDF couldn’t be made: ${errorMessage(e)}` });
      }

      let cover: PrintFacts['cover'] = null;
      if (this.hasCover()) {
        const spec = parseCoverSpec((await ipc.fsRead(COVER_SPEC).catch(() => ({ text: '' }))).text);
        let pdf: PdfInfo | null = null;
        try {
          files.cover = rel(await this.typst.exportPdf(`${ws.root}/${COVER_PRINT}`));
          pdf = await info(files.cover);
        } catch (e) {
          failures.push({ level: 'bad', text: `The cover PDF couldn’t be made: ${errorMessage(e)}` });
        }
        cover = { spec, pdf };
      }

      const main = await this.currentText(ws.entry);
      const trim = main ? trimFromMain(main) : null;
      const edgeToEdge: string[] = [];
      for (const f of ws.files) {
        if (!f.endsWith('.typ') || f.startsWith('cover/') || f.startsWith('.foreword/')) continue;
        const text = await this.currentText(f);
        if (text && edgeToEdgeWithoutBleed(text)) edgeToEdge.push(f);
      }
      const facts: PrintFacts = {
        trim: trim && lengthPt(trim.width) && lengthPt(trim.height) ? { width: lengthPt(trim.width)!, height: lengthPt(trim.height)! } : null,
        interior,
        cover,
        // Problems are the previewed document's: the book's only while the book is showing.
        errors: !this.state.previewFile ? this.state.problems.errors : 0,
        staleCode: this.code.problems().length,
        edgeToEdge,
      };
      setPrint({ status: 'done', files, facts, checks: [...failures, ...printChecks(facts)] });
      void this.refreshFiles();
    } catch (e) {
      setPrint({ status: 'done', files, checks: [{ level: 'bad', text: `Couldn’t make the print files: ${errorMessage(e)}` }] });
    }
  }

  /** Use the printer's spine width for the cover, then make the print files again. */
  async setCoverSpine(width: string) {
    const length = typstLength(width.trim());
    if (!length) return this.toast(`Not a width: ${width}. Use a length like 15.2mm or 0.6in.`, 'error');
    try {
      await this.editForExport(COVER_SPEC, (text) => updateSpec(text, { spineWidth: length }));
    } catch (e) {
      return this.toast(`Couldn't update the cover: ${errorMessage(e)}`, 'error');
    }
    await this.preparePrint();
  }

  /** A printer's page in the browser (the Rust side only opens known printers' https pages). */
  async openPrinterPage(url: string) {
    try {
      await ipc.openUrl(url);
    } catch (e) {
      this.toast(`Couldn't open ${url}: ${errorMessage(e)}`, 'error');
    }
  }

  /** A fix offered next to a print check. */
  async printAction(action: NonNullable<Check['action']>) {
    if (action === 'design-cover') {
      this.closePrint();
      return this.openCoverDialog();
    }
    if (action === 'update-cover') {
      // The page count of the PDF just made is the one that matters.
      await this.updateCoverFromBook(this.state.print.facts?.interior?.pages);
      return this.preparePrint();
    }
    if (action === 'run-code') {
      await this.code.runAll({ onlyStale: true });
      return this.preparePrint();
    }
    this.closePrint();
    await this.nextProblem();
  }

  /** Export the printable cover (no guides) to the export folder. */
  async exportCover() {
    const ws = this.state.workspace;
    if (!ws || this.state.exporting) return;
    if (!this.typst.running) return this.toast('Export needs the Typst preview running. Restart the preview and try again.', 'error');
    this.store.set({ exporting: true });
    try {
      const failures = (await this.docs?.saveAll()) ?? [];
      if (failures.length) throw new Error(`couldn't save ${failures.map((f) => f.path).join(', ')}`);
      const path = await this.typst.exportPdf(`${ws.root}/${COVER_PRINT}`);
      const rel = path.startsWith(ws.root + '/') ? path.slice(ws.root.length + 1) : path;
      this.toast(`Cover exported to ${tildePath(path)}`);
      void this.refreshFiles();
      return rel;
    } catch (e) {
      this.toast(`Cover export failed: ${errorMessage(e)}`, 'error');
    } finally {
      this.store.set({ exporting: false });
    }
  }

  /**
   * Export the file the preview shows on its own to PDF, as it is (the
   * cover's has guides: Export Cover prints it without), beside it or in the
   * export folder. The book's PDF is Export PDF's, whatever the preview shows.
   */
  async exportPreviewFile() {
    const ws = this.state.workspace;
    const file = this.state.previewFile;
    if (!ws || !file || this.state.exporting) return;
    if (this.showsCover()) return this.exportCover();
    if (!this.typst.running) return this.toast('Export needs the Typst preview running. Restart the preview and try again.', 'error');
    this.store.set({ exporting: true });
    try {
      const failures = (await this.docs?.saveAll()) ?? [];
      if (failures.length) throw new Error(`couldn't save ${failures.map((f) => f.path).join(', ')}`);
      const path = await this.typst.exportPdf(`${ws.root}/${file}`);
      this.toast(`Exported ${baseName(file)} to ${tildePath(path)}`, 'info', [
        { label: 'Open', run: () => void this.openPdf(path) },
        { label: 'Show in Finder', run: () => void ipc.revealPdf(path).catch((e) => this.toast(errorMessage(e), 'error')) },
      ]);
      void this.refreshFiles();
    } catch (e) {
      this.toast(`Export failed: ${errorMessage(e)}`, 'error');
    } finally {
      this.store.set({ exporting: false });
    }
  }

  /** Open a file with the cursor on a line (1-based). */
  async openAt(path: string, line: number, column = 1) {
    await this.openFile(path);
    this.editor?.setPosition({ lineNumber: line, column });
    this.editor?.revealLineInCenter(line);
    this.editor?.focus();
  }

  /**
   * Go to Definition (⌘-click; ⌘ alone underlines): a file the path under the
   * pointer names (fileLinkAt), or where Tinymist says the name there is
   * defined, when that's in the book: a #let in the style file, a label, a
   * citation's entry in the bibliography. Built-ins like #figure are defined in
   * Typst itself, and a package's files aren't the book's, so they're not
   * links. A reference goes to its label in the book's text first
   * (labelLinksAt). A definition's file is opened (without a tab) as it's
   * found, so the editor can show the definition under the pointer.
   */
  async definitionsAt(model: monaco.editor.ITextModel, position: monaco.IPosition): Promise<monaco.languages.LocationLink[]> {
    const docs = this.docs;
    const root = this.state.workspace?.root;
    const doc = docs?.all().find((d) => d.model === model);
    if (!docs || !root || !doc) return [];
    const file = await this.fileLinkAt(doc.path, model, position);
    if (file) return [file];
    const labels = await this.labelLinksAt(doc.path, model, position);
    if (labels.length || !doc.lspOpen) return labels;
    const found = await this.typst.definition(doc.uri, { line: position.lineNumber - 1, character: position.column - 1 }).catch(() => null);
    const links: monaco.languages.LocationLink[] = [];
    for (const d of definitions(found)) {
      const path = this.asWritten(uriToRelative(d.uri, root));
      const target = path && (await docs.open(path).catch(() => null));
      if (!target) continue;
      // Tinymist's range is the name alone; the editor shows the range's text under the pointer.
      const lines = target.model.getLinesContent();
      const { start } = d.nameRange;
      const { from, to } = lines[start.line]?.[start.character] === '<' ? labelPreview(lines, start.line, start.character) : definitionPreview(lines, start.line);
      const range = new monaco.Range(from + 1, 1, to + 1, (lines[to]?.length ?? 0) + 1);
      const originSelectionRange = d.originRange && toMonacoRange(d.originRange);
      links.push({ uri: target.model.uri, range, targetSelectionRange: toMonacoRange(d.nameRange), originSelectionRange });
    }
    return links;
  }

  /**
   * The label that a reference under the pointer names (`@fig-1`,
   * `#ref(<fig-1>)`), found in the text of the book's files, this one first.
   * Tinymist only knows the labels in what it last typeset, which in the
   * chapter preview is one chapter, and only answers once it's done: 20 s
   * after the preview starts on a 750-page book. A citation, or a label made
   * by code or in an imported file, is left to it.
   */
  private async labelLinksAt(from: string, model: monaco.editor.ITextModel, position: monaco.IPosition): Promise<monaco.languages.LocationLink[]> {
    const ref = referenceAt(model.getLineContent(position.lineNumber), position.column - 1);
    if (!ref) return [];
    const book = await this.bookTexts();
    const originSelectionRange = new monaco.Range(position.lineNumber, ref.start + 1, position.lineNumber, ref.end + 1);
    const links: monaco.languages.LocationLink[] = [];
    for (const path of [from, ...(book?.files ?? []).filter((f) => f !== from)]) {
      const text = path === from ? model.getValue() : book?.read(path);
      if (!text || !labelPlaces(text, ref.name).length) continue;
      const target = path === from ? model : (await this.docs?.open(path).catch(() => null))?.model;
      if (!target) continue;
      const lines = target.getLinesContent();
      for (const place of labelPlaces(target.getValue(), ref.name)) {
        const start = target.getPositionAt(place.start);
        const { from: top, to } = labelPreview(lines, start.lineNumber - 1, start.column - 1);
        const range = new monaco.Range(top + 1, 1, to + 1, lines[to].length + 1);
        links.push({ uri: target.uri, range, targetSelectionRange: monaco.Range.fromPositions(start, target.getPositionAt(place.end)), originSelectionRange });
      }
    }
    return links;
  }

  /**
   * A path in quotes under the pointer that names a file in the book, found as
   * Typst finds it (from this file's folder, or the Typst root for "/…"):
   * `#include "chapters/one.typ"`, `image("figures/a.png")`, a list of the
   * chapters' files. The link goes to the start of the file, and the editor
   * shows its opening lines under the pointer. A picture or PDF opens in
   * Preview; an empty model stands in for it.
   */
  private async fileLinkAt(from: string, model: monaco.editor.ITextModel, position: monaco.IPosition): Promise<monaco.languages.LocationLink | null> {
    const quoted = quotedAt(model.getLineContent(position.lineNumber), position.column - 1);
    const path = quoted && resolveRef(from, quoted.text, this.typstRoot());
    if (!quoted || !path || path === from || !this.state.workspace?.files.includes(path)) return null;
    const originSelectionRange = new monaco.Range(position.lineNumber, quoted.start + 1, position.lineNumber, quoted.end + 1);
    const start = new monaco.Range(1, 1, 1, 1);
    if (isPicture(path) || /\.pdf$/i.test(path)) {
      const uri = monaco.Uri.from({ scheme: VIEWER_SCHEME, path: `/${path}` });
      if (!monaco.editor.getModel(uri)) monaco.editor.createModel('', 'plaintext', uri);
      return { uri, range: start, originSelectionRange };
    }
    const target = await this.docs?.open(path).catch(() => null);
    if (!target) return null;
    const lines = target.model.getLinesContent();
    const { from: top, to } = filePreview(lines);
    return { uri: target.model.uri, range: new monaco.Range(top + 1, 1, to + 1, lines[to].length + 1), targetSelectionRange: start, originSelectionRange };
  }

  /**
   * A definition in another file (⌘-click): its tab, with the cursor where
   * Monaco puts it. A path goes to the start of its file, so the file opens
   * where it was left, as from Files. False if it isn't the book's.
   */
  async openDefinition(uri: monaco.Uri, at?: monaco.IRange | monaco.IPosition): Promise<boolean> {
    if (uri.scheme === VIEWER_SCHEME) {
      await this.openFile(uri.path.slice(1));
      return true;
    }
    const root = this.state.workspace?.root;
    const path = root ? this.asWritten(uriToRelative(uri.toString(), root)) : null;
    if (!path || !this.docs?.get(path)) return false;
    await this.openFile(path);
    const editor = this.editor;
    if (!editor || this.state.active !== path) return false;
    const range = at && ('startLineNumber' in at ? monaco.Range.lift(at) : monaco.Range.fromPositions(at));
    if (range && !(range.startLineNumber === 1 && range.startColumn === 1)) {
      editor.setSelection(range);
      editor.revealRangeInCenterIfOutsideViewport(range, monaco.editor.ScrollType.Immediate);
    }
    return true;
  }

  // ---- labels: Rename Label (F2) and Find All References (⇧F12), as in VS Code (label-refs.ts) ----

  /** The Typst files in the book's folder that name `names`, as they are now (open files as the editor has them), with where. */
  private async labelsNamed(...names: string[]): Promise<Map<string, { path: string; places: NamePlace[] }[]>> {
    const texts = await Promise.all(this.typFiles().map(async (path) => ({ path, text: await this.currentText(path) })));
    return new Map(
      names.map((name) => [
        name,
        texts.flatMap(({ path, text }) => {
          const places = text ? placesOf(text, name) : [];
          return places.length ? [{ path, places }] : [];
        }),
      ]),
    );
  }

  /**
   * F2's first step: the label under the cursor (`<intro>`, `@intro`,
   * `#ref(<intro>)`, `#show <intro>: …`), its name in the box to rename it;
   * or why it can't be renamed, said where the cursor is.
   */
  async renameLocation(model: monaco.editor.ITextModel, position: monaco.IPosition): Promise<monaco.languages.RenameLocation & monaco.languages.Rejection> {
    const at = this.fileOf(model) ? nameAt(model.getValue(), model.getOffsetAt(position)) : null;
    const range = at ? monaco.Range.fromPositions(model.getPositionAt(at.start), model.getPositionAt(at.end)) : monaco.Range.fromPositions(position);
    const no = (rejectReason: string) => ({ range, text: at?.name ?? '', rejectReason });
    if (!at) return no('Put the cursor on a label (<intro>) or a reference to one (@intro) to rename it.');
    const labels = (await this.labelsNamed(at.name)).get(at.name)!.flatMap((f) => f.places.filter((p) => p.kind === 'label'));
    const entry = this.state.workspace?.entry;
    if (!labels.length && entry && this.refs.citationKeys(entry).includes(at.name)) return no(`@${at.name} is a citation: its key is in the bibliography, which Foreword doesn’t rename.`);
    if (!labels.length) return no(`There’s no <${at.name}> written in the book to rename.`);
    // Two things labelled the same: a reference can't say which it means, but a label can be renamed alone.
    if (labels.length > 1 && at.kind !== 'label') return no(`${labels.length} things in the book are labelled <${at.name}>, so this can’t say which to rename. Rename one of the labels instead.`);
    return { range, text: at.name };
  }

  /**
   * F2: the label under the cursor renamed in the whole book, with every
   * reference to it and every use in code, as Replace All makes its changes
   * (History keeps the book as it was; an open file can be undone in the
   * editor too). A label on more than one thing is renamed alone, which tells
   * them apart. The toast says what changed, with Undo.
   */
  async renameLabel(model: monaco.editor.ITextModel, position: monaco.IPosition, typed: string) {
    const path = this.fileOf(model);
    const at = path ? nameAt(model.getValue(), model.getOffsetAt(position)) : null;
    if (!path || !at) return;
    const from = at.name;
    const to = cleanLabelName(typed);
    if (to === from) return;
    const bad = badLabelName(to);
    if (bad) return this.toast(bad, 'error');
    const named = await this.labelsNamed(from, to);
    const labels = named.get(from)!.flatMap((f) => f.places.filter((p) => p.kind === 'label'));
    const taken = named.get(to)!.find((f) => f.places.some((p) => p.kind === 'label'));
    if (taken) return this.toast(`There’s already a <${to}> in ${taken.path}: pick another name.`, 'error');
    const entry = this.state.workspace?.entry;
    if (entry && this.refs.citationKeys(entry).includes(to)) return this.toast(`${to} is a citation’s key in the bibliography: pick another name.`, 'error');
    if (!labels.length) return this.toast(`There’s no <${from}> written in the book to rename.`, 'error');
    const alone = labels.length > 1;
    if (alone && at.kind !== 'label') return this.toast(`${labels.length} things in the book are labelled <${from}>: rename one of the labels instead.`, 'error');
    await this.history.checkpoint().catch(() => null);
    const done = await this.renameLabelIn(named.get(from)!.map((f) => f.path), from, to, (file, p) => !alone || (file === path && p.kind === 'label' && p.start === at.start));
    if (!done.files) return;
    const undo = [{ label: 'Undo', run: () => void this.renameLabelIn(this.typFiles(), to, from, (_, p) => !alone || p.kind === 'label').then(() => this.toast(`<${to}> is <${from}> again.`)) }];
    if (alone) {
      const others = labels.length - 1;
      return this.toast(`Renamed this <${from}> to <${to}>. ${others === 1 ? `The book had two, and @${from} now refers to the other.` : `${others} other things are still labelled <${from}>.`}`, 'info', undo);
    }
    const refs = done.places - 1;
    this.toast(`Renamed <${from}> to <${to}>${refs ? `, and ${refs} reference${refs === 1 ? '' : 's'} to it` : ''}${done.files > 1 ? ` in ${done.files} files` : ''}.`, 'info', undo);
  }

  /** `from` renamed `to` where `keep` says, in `paths` (each read again as it is now): how many places, in how many files. */
  private async renameLabelIn(paths: string[], from: string, to: string, keep: (path: string, p: NamePlace) => boolean): Promise<{ places: number; files: number }> {
    const done = { places: 0, files: 0 };
    for (const path of paths) {
      try {
        const changed = await this.editFile(path, (text) => {
          const places = placesOf(text, from).filter((p) => keep(path, p));
          done.places += places.length;
          return renameAt(text, places, to);
        });
        if (changed) done.files++;
      } catch (e) {
        this.toast(`Couldn’t rename <${from}> in ${path}: ${errorMessage(e)}`, 'error');
      }
    }
    return done;
  }

  /**
   * ⇧F12: every place the book names the label under the cursor (where it's
   * put on something, with `includeDeclaration`, its references, its uses in
   * code), for the editor's peek. A citation's are its citations, and its entry
   * in the bibliography. Each file is opened (without a tab) so the peek can
   * show it.
   */
  async labelReferences(model: monaco.editor.ITextModel, position: monaco.IPosition, includeDeclaration: boolean): Promise<monaco.languages.Location[]> {
    const at = this.fileOf(model) ? nameAt(model.getValue(), model.getOffsetAt(position)) : null;
    if (!at) return [];
    const out: monaco.languages.Location[] = [];
    const add = async (path: string, find: (text: string) => { start: number; end: number }[]) => {
      const target = path === this.fileOf(model) ? model : (await this.docs?.open(path).catch(() => null))?.model;
      for (const p of target ? find(target.getValue()) : []) out.push({ uri: target!.uri, range: monaco.Range.fromPositions(target!.getPositionAt(p.start), target!.getPositionAt(p.end)) });
    };
    const files = (await this.labelsNamed(at.name)).get(at.name)!;
    for (const { path } of files) await add(path, (text) => placesOf(text, at.name).filter((p) => includeDeclaration || p.kind !== 'label'));
    const ws = this.state.workspace;
    const labelled = files.some((f) => f.places.some((p) => p.kind === 'label'));
    if (includeDeclaration && !labelled && ws?.entry && this.refs.citationKeys(ws.entry).includes(at.name)) {
      const { files: named, unknown } = this.refs.bibliographyFiles(ws.entry);
      for (const path of unknown ? ws.files.filter((f) => /\.(?:bib|ya?ml)$/i.test(f)) : named) {
        const text = await this.currentText(path);
        if (text && bibliographyKeyPlaces(path, text, at.name).length) await add(path, (t) => bibliographyKeyPlaces(path, t, at.name));
      }
    }
    return out;
  }

  /** The book's tasks (conversations): the sidebar's Tasks view. */
  showTasks() {
    this.revealSidebar('tasks');
  }

  showSidebar(view: StudioState['sidebar']) {
    this.store.set({ sidebar: view });
    if (view === 'history') void this.history.refresh().catch(() => {});
    if (view === 'tasks') void this.loadTasks();
  }

  /** Exported PDFs aren't part of the book's history. */
  private historyExcludes(): string[] {
    const dir = this.state.project.settings.outputDir?.trim().replace(/^\.\/+/, '').replace(/\/+$/, '');
    const entry = this.state.workspace?.entry;
    return [...(dir ? [`/${dir}/`] : []), ...(entry ? [`/${entry.replace(/\.typ$/, '')}.pdf`] : [])];
  }

  private async closeWorkspace() {
    if (!this.state.workspace) return;
    this.keepChat();
    // The book as it's left now is kept, and nothing after: closing it (its files' unsaved text too) doesn't change that.
    this.keepViews();
    const book = this.bookStore;
    this.bookStore = null;
    this.reopenOnStart = null;
    this.keptAsIs = null;
    await book?.close();
    this.composerDraft = '';
    this.setAgent({ files: [] });
    this.code.reset();
    this.todoPassage = null;
    this.store.set({ todos: [], todoTab: { scope: 'chapter', chapter: null, selected: null, done: [] }, reportTab: { path: null, report: null, reports: [], metric: null, now: null, loading: false }, review: { comments: [], draft: null, busy: [] }, previewFile: null, previewChapter: null, bookPages: null, compile: { status: 'idle' }, snippetBook: null });
    await this.history.stop();
    this.git.reset();
    this.unsubscribeAgent?.();
    this.unsubscribeAgent = null;
    await Promise.allSettled([this.typst.stop(), this.agent?.stop(), ipc.previewClose()]);
    this.previewOpened = false;
    this.diffDocs.clear();
    for (const t of this.liveDiffTimers.values()) clearTimeout(t);
    this.liveDiffTimers.clear();
    this.docs?.dispose();
    this.docs = null;
    this.proofing.stopBook();
    this.agent = null;
    this.diagnostics.clear();
    this.typstDiagnostics.clear();
    this.refs = new RefIndex();
    this.refList = [];
    this.refProblems.clear();
    this.viewStates.clear();
    this.store.set({
      workspace: null,
      tabs: [],
      active: null,
      viewTab: null,
      guideOpen: false,
      dirty: {},
      conflicts: {},
      questions: {},
      problems: { errors: 0, warnings: 0 },
      proofing: initialProofing,
      compile: { status: 'idle' },
      preview: { status: 'off' },
      agent: initialState.agent,
      project: initialState.project,
      styleGuide: initialState.styleGuide,
      agentStyleFile: initialState.agentStyleFile,
    });
    this.styleGuideText = null;
    this.agentStyleText = null;
  }

  async refreshFiles() {
    const root = this.state.workspace?.root;
    if (!root) return;
    const files = await ipc.workspaceList();
    // Update only the file list, against the current workspace: other fields (the
    // entry point) may have changed while the listing was in flight.
    this.store.set((s) => (s.workspace?.root === root ? { workspace: { ...s.workspace, files } } : {}));
    // The file the preview showed on its own went (to the Trash, or renamed outside Foreword): the book again.
    const alone = this.state.previewFile;
    if (alone && this.state.workspace?.root === root && !files.includes(alone)) void this.showBook();
  }

  private onDiskChange(paths: string[]) {
    this.lastDiskChange = Date.now();
    for (const p of paths) this.pendingDisk.add(p);
    clearTimeout(this.diskTimer);
    this.diskTimer = window.setTimeout(() => {
      const batch = [...this.pendingDisk];
      this.pendingDisk.clear();
      void this.docs?.diskChanged(batch);
      void this.refreshFiles().then(() => {
        void this.code.scan();
        void this.scanTodos();
        void this.refreshNames(batch);
        void this.updateRefs(batch);
        // Another chapter changed on disk (the assistant's edit): its headings, labels and numbers count for a chapter shown alone.
        if (batch.some((p) => p.endsWith('.typ'))) this.scheduleChapterPreview();
        if (batch.includes(REVIEW_FILE)) void this.loadReview();
        if (batch.includes(VSCODE_SETTINGS)) void this.loadPeacockColor();
        if (this.state.search.query) this.scheduleSearch(300);
        // The Spelling view's files, as they are now on disk.
        void this.proofing.bookChanged(batch);
      });
      this.history.scheduleSave();
      this.scheduleGitRefresh();
      if (batch.includes(PROJECT_FILE)) void this.loadProjectSettings({ restartIfNeeded: true });
      if (batch.includes(STYLE_GUIDE_FILE)) void this.loadStyleGuide({ updateSession: true });
      if (batch.includes(AGENT_STYLE_FILE)) void this.loadAgentStyle({ updateSession: true });
    }, 120);
  }

  // ---- tabs / editor ------------------------------------------------------------

  attachEditor(editor: monaco.editor.IStandaloneCodeEditor) {
    this.editor = editor;
    const active = this.state.active && this.docs?.get(this.state.active);
    if (active) {
      editor.setModel(active.model);
      const view = this.viewStates.get(active.path);
      if (view) editor.restoreViewState(view);
    }
    // Where the cursor and the scroll are: kept with the book as they change.
    editor.onDidChangeCursorSelection(() => this.scheduleViewSave());
    editor.onDidScrollChange(() => this.scheduleViewSave());
  }

  /** The tabs are being opened as the book was left: what's kept of them waits until they all are. */
  private restoringTabs = false;
  private viewTimer: number | undefined;

  private scheduleViewSave() {
    if (!this.bookStore || this.viewTimer !== undefined) return;
    this.viewTimer = window.setTimeout(() => {
      this.viewTimer = undefined;
      this.keepViews();
    }, 500);
  }

  /** The tabs, the one in front, and each open file's cursor, selection and scroll (the editor's as it is now): kept with the book. */
  private keepViews() {
    const book = this.bookStore;
    if (!book || this.restoringTabs || book.root !== this.state.workspace?.root) return;
    const { active } = this.state;
    const doc = active ? this.docs?.get(active) : undefined;
    if (this.editor && doc && this.editor.getModel() === doc.model) this.viewStates.set(doc.path, this.editor.saveViewState());
    const tabs = fileTabs(this.state.tabs);
    const views = Object.fromEntries(tabs.flatMap((t) => (this.viewStates.get(t) ? [[t, this.viewStates.get(t)]] : [])));
    book.updateSession({ tabs, active, views });
  }

  /** A file's unsaved text, kept with the book a moment after it changes (book-state.ts); once it's saved, no longer. */
  private keepUnsaved(path: string, delay?: number) {
    const docs = this.docs;
    this.bookStore?.keepUnsaved(
      path,
      () => {
        const unsaved = docs?.unsavedOf(path);
        return unsaved ? { path, ...unsaved, at: Date.now() } : null;
      },
      delay,
    );
  }

  /**
   * What was typed and not saved when the book was last open (it quit,
   * crashed, or the Mac went down): back in its files, as unsaved changes,
   * each in a tab. A file gone from the book keeps its text kept.
   */
  private async restoreUnsaved(unsaved: readonly UnsavedText[], files: readonly string[]) {
    const back: string[] = [];
    for (const u of unsaved) {
      const docs = this.docs;
      if (!docs || !files.includes(u.path)) continue;
      try {
        if (!this.state.tabs.includes(u.path)) await this.openFile(u.path, { activate: false });
        if (await docs.restoreUnsaved(u.path, u)) back.push(u.path);
        // Kept again as it is now (or not at all, if it's what's on disk).
        this.keepUnsaved(u.path, 0);
      } catch (e) {
        console.warn(`restoring the unsaved text of ${u.path}`, e);
      }
    }
    if (back.length) this.toast(`Your unsaved changes to ${back.map((p) => p.slice(p.lastIndexOf('/') + 1)).join(', ')} are back, as you left them.`);
  }

  /** What Foreword kept of a book in the page's storage before it kept the book's files (book-state.ts), and an older Foreword still does. */
  private keptBefore(root: string): { session: Partial<BookSession>; tasks: TaskRecord[] } {
    const tabs = readJson<{ tabs?: string[]; active?: string | null }>(tabsKey(root));
    return {
      session: { tabs: tabs?.tabs ?? [], active: tabs?.active ?? null, previewPlace: readJson<Record<string, PreviewPlace>>(previewPlaceKey(root)) ?? {}, previewChapter: readJson<string>(previewChapterKey(root)) },
      tasks: readTaskRecords(readJson(`studio.tasks:${root}`)),
    };
  }

  async openFile(path: string, { activate = true } = {}) {
    if (!this.docs) return;
    // PDFs (an exported book, say) open in the PDF viewer, not as text, and pictures in Preview.
    if (/\.pdf$/i.test(path)) return this.openPdf(path);
    if (isPicture(path)) return this.openPicture(path);
    try {
      await this.docs.open(path);
    } catch (e) {
      this.toast(`Can't open ${path}: ${errorMessage(e)}`, 'error');
      return;
    }
    // What was found in it before it opened (Tinymist reports on files that aren't).
    const marks = this.diagnostics.get(path);
    if (marks) this.docs.setDiagnostics(path, marks);
    this.store.set((s) => ({ tabs: s.tabs.includes(path) ? s.tabs : [...s.tabs, path] }));
    if (activate) this.activate(path);
    this.persistTabs();
  }

  /** Bring a tab to the front: a file's, or one that isn't a file. */
  activate(path: string) {
    if (isViewTab(path)) return this.showViewTab(path);
    const doc = this.docs?.get(path);
    if (!doc) return;
    const current = this.state.active;
    if (this.editor && current && current !== path) this.viewStates.set(current, this.editor.saveViewState());
    this.store.set({ active: path, viewTab: null, guideOpen: false });
    if (this.editor) {
      // Back from a tab that isn't a file, the editor is still as it was left.
      if (current !== path || this.editor.getModel() !== doc.model) {
        this.editor.setModel(doc.model);
        const view = this.viewStates.get(path);
        if (view) this.editor.restoreViewState(view);
      }
      this.editor.focus();
    }
    this.persistTabs();
  }

  /** The file the editor holds, without bringing it to the front (null: none). */
  private holdFile(path: string | null) {
    const doc = path ? this.docs?.get(path) : undefined;
    this.store.set({ active: doc ? path : null });
    if (!this.editor) return;
    this.editor.setModel(doc?.model ?? null);
    const view = path && this.viewStates.get(path);
    if (view) this.editor.restoreViewState(view);
  }

  /** Open a tab that isn't a file (or bring it forward). */
  openViewTab(key: string) {
    this.store.set((s) => ({ tabs: s.tabs.includes(key) ? s.tabs : [...s.tabs, key] }));
    this.showViewTab(key);
  }

  private showViewTab(key: string) {
    if (this.state.tabs.includes(key)) this.store.set({ viewTab: key, guideOpen: key === GUIDE_TAB });
  }

  /** Close a tab that isn't a file; if it was in front, the last tab takes its place. */
  private closeViewTab(key: string) {
    const tabs = this.state.tabs.filter((t) => t !== key);
    const front = this.state.viewTab === key;
    this.store.set({ tabs, ...(front ? { viewTab: null } : {}), ...(key === GUIDE_TAB ? { guideOpen: false } : {}) });
    // What it showed goes too.
    if (key === HISTORY_TAB) this.history.closeChanges();
    if (key === HISTORY_FILE_TAB) this.history.closeDiff();
    if (key === GIT_TAB) this.git.closeView();
    if (key === TODO_TAB) {
      this.todoPassage = null;
      this.leftTodoTab();
      this.scheduleDiffRelease();
    }
    const next = tabs[tabs.length - 1];
    if (front && next) this.activate(next);
  }

  /**
   * History's and Source Control's "what changed" each show in a tab, as VS
   * Code's diff editors (and, like its preview tab, the next one shown takes
   * the same tab): opened, or brought to the front, when something new is
   * shown (`fresh`), and closed when it's cleared.
   */
  private followChanges(key: string, shown: unknown, fresh: boolean) {
    if (!shown) {
      if (this.state.tabs.includes(key)) this.closeViewTab(key);
    } else if (fresh || !this.state.tabs.includes(key)) {
      this.openViewTab(key);
    }
  }

  // ---- "what changed" tabs that edit the file (uncommitted changes, Compare with Now) ----

  /** Files opened only for a diff's new side: closed again once no tab shows them. */
  private diffDocs = new Set<string>();
  private diffReleaseTimer: number | undefined;
  private liveDiffTimers = new Map<string, number>();

  /** The files the "what changed" tabs show as they are now (ChangedFile.live): their diffs edit them. */
  liveDiffPaths(): Set<string> {
    const { git, history } = this.state;
    return new Set([...(git.view?.files ?? []), ...(history.changes?.files ?? [])].filter((f) => f.live).map((f) => f.path));
  }

  /** A file's text for a diff's new side: the open file's, or opened for the diff. Null if it can't be read. */
  async diffDoc(path: string): Promise<Doc | null> {
    if (!this.docs) return null;
    const open = this.docs.get(path);
    if (open) return open;
    const doc = await this.docs.open(path).catch(() => null);
    if (!doc) return null;
    if (!this.state.tabs.includes(path)) this.diffDocs.add(path);
    // What was found in it before it opened, as openFile shows it.
    const marks = this.diagnostics.get(path);
    if (marks) this.docs.setDiagnostics(path, marks);
    return doc;
  }

  /** A "what changed" tab shows something else, or closed: soon after its editors let go of the text. */
  private scheduleDiffRelease() {
    clearTimeout(this.diffReleaseTimer);
    this.diffReleaseTimer = window.setTimeout(() => this.releaseDiffDocs(), 0);
  }

  /**
   * Files opened for a diff that no tab shows now are closed; one with unsaved
   * words gets a tab of its own instead (not in front), so they're kept, as VS
   * Code keeps a diff edited in its preview tab.
   */
  private releaseDiffDocs() {
    const { git, history } = this.state;
    // Still loading: what it will show isn't known yet.
    if (git.view?.files === null || history.changes?.files === null) return;
    const shown = this.editedInViewTabs();
    const kept: string[] = [];
    for (const path of this.diffDocs) {
      if (shown.has(path)) continue;
      this.diffDocs.delete(path);
      if (this.state.tabs.includes(path) || !this.docs?.get(path)) continue;
      if (this.state.dirty[path]) {
        kept.push(path);
        void this.openFile(path, { activate: false });
      } else this.docs.close(path);
    }
    if (kept.length) this.toast(`Your unsaved changes to ${kept.map((p) => p.slice(p.lastIndexOf('/') + 1)).join(', ')} are in ${kept.length === 1 ? 'its tab' : 'their tabs'}.`, 'info');
  }

  /** A file edited while a "what changed" tab shows it as it is now: its words and counts there follow, a moment later. */
  private scheduleLiveDiff(path: string) {
    if (!this.liveDiffPaths().has(path)) return;
    clearTimeout(this.liveDiffTimers.get(path));
    this.liveDiffTimers.set(
      path,
      window.setTimeout(() => {
        this.liveDiffTimers.delete(path);
        const text = this.docs?.get(path)?.model.getValue();
        if (text === undefined) return;
        const follow = (f: ChangedFile): ChangedFile => (f.live && f.path === path && f.after !== text ? { ...f, after: text, diff: proseDiff(f.before ?? null, text) } : f);
        this.store.set((s) => ({
          git: s.git.view?.files ? { ...s.git, view: { ...s.git.view, files: s.git.view.files.map(follow) } } : s.git,
          history: s.history.changes?.files ? { ...s.history, changes: { ...s.history.changes, files: s.history.changes.files.map(follow) } } : s.history,
        }));
      }, 300),
    );
  }

  /** A "what changed" tab with unsaved words in a file it edits (its tab's ●). */
  viewTabDirty(key: string): boolean {
    const { git, history, dirty } = this.state;
    if (key === TODO_TAB) return !!this.todoPassage && !!dirty[this.todoPassage];
    const files = key === GIT_TAB ? git.view?.files : key === HISTORY_TAB ? history.changes?.files : null;
    return !!files?.some((f) => f.live && dirty[f.path]);
  }

  /** The file side of a diff that edits its file, the last one to have the keys (attachDiffWriter). */
  private diffWriter: monaco.editor.IStandaloneCodeEditor | null = null;

  /** A diff's file side, written in as the editor is (DiffEditor): once it has the keys, the editor's tools act in it. Returns its cleanup. */
  attachDiffWriter(editor: monaco.editor.IStandaloneCodeEditor): () => void {
    const take = () => (this.diffWriter = editor);
    const focus = editor.onDidFocusEditorText(take);
    // A click on its bars and hovers too: they leave the keys where they were (a TODO's bar under the pointer, say).
    const node = editor.getContainerDomNode();
    node.addEventListener('mousedown', take, true);
    return () => {
      focus.dispose();
      node.removeEventListener('mousedown', take, true);
      if (this.diffWriter === editor) this.diffWriter = null;
    };
  }

  /**
   * Where the author is writing, and in which file: a diff's file side while
   * its tab is in front and it had the keys last, else the editor. The
   * selection bar's requests, ⌘I, comments, a TODO's request, spelling's fixes
   * and the menu bar's editing commands act there.
   */
  writer(): { editor: monaco.editor.IStandaloneCodeEditor; path: string | null } | null {
    const diff = this.state.viewTab ? this.diffWriter : null;
    if (diff) return { editor: diff, path: this.fileOf(diff.getModel()) };
    return this.editor && { editor: this.editor, path: this.state.active };
  }

  /** The open file a model is the text of (the editor's, a diff's file side), or null (a diff's copy of a version). */
  fileOf(model: monaco.editor.ITextModel | null): string | null {
    return (model && this.docs?.all().find((d) => d.model === model)?.path) ?? null;
  }

  /** The editor to work on `path` in: the diff being written in, if it's that file's, else the file's tab (opened, in front). */
  private async writerFor(path: string): Promise<monaco.editor.IStandaloneCodeEditor | null> {
    const w = this.writer();
    if (w && w.path === path && (w.editor !== this.editor || !this.state.viewTab)) return w.editor;
    await this.openFile(path);
    return this.state.active === path && !this.state.viewTab ? this.editor : null;
  }

  async closeTab(path: string) {
    if (isViewTab(path)) return this.closeViewTab(path);
    if (this.state.dirty[path]) {
      const discard = await ask(`${path} has unsaved changes. Close it and discard them?`, {
        title: 'Unsaved changes',
        kind: 'warning',
        okLabel: 'Discard changes',
        cancelLabel: 'Cancel',
      });
      if (!discard) return;
    }
    const tabs = this.state.tabs.filter((t) => t !== path);
    if (this.editedInViewTabs().has(path)) {
      // A "what changed" tab (or the To do tab) edits it too: the text stays open there, as it is on disk.
      if (this.state.dirty[path]) await this.docs?.reload(path);
      this.diffDocs.add(path);
    } else {
      this.docs?.close(path);
      // Its unsaved changes discarded: not kept either.
      this.keepUnsaved(path, 0);
    }
    this.viewStates.delete(path);
    this.closedTabs = [...this.closedTabs.filter((p) => p !== path), path].slice(-30);
    this.store.set((s) => {
      const dirty = { ...s.dirty };
      delete dirty[path];
      return { tabs, dirty };
    });
    if (this.state.active === path) {
      // The editor takes the last file still open. If this tab was in front, the last tab takes its place.
      const front = this.state.viewTab ? null : tabs[tabs.length - 1];
      this.holdFile(fileTabs(tabs).pop() ?? null);
      if (front) this.activate(front);
    }
    this.persistTabs();
  }

  // ---- tabs: VS Code's shortcuts ----------------------------------------------------------

  private lastTabCommand = { id: '', at: 0 };

  /**
   * Run a tab shortcut. A press can arrive as a key event and again as the
   * menu's (⌘W, ⌃⇥…): the same command within 300 ms runs once.
   */
  tabCommand(command: TabCommand) {
    if (!this.state.workspace) return;
    const id = commandId(command);
    const now = performance.now();
    if (this.lastTabCommand.id === id && now - this.lastTabCommand.at < 300) return;
    this.lastTabCommand = { id, at: now };
    // Copy Path and Reveal are for a file in front.
    const active = this.state.viewTab ? null : this.state.active;
    if (typeof command !== 'string') return this.showTabAt(command.at);
    switch (command) {
      case 'close':
        return this.closeActiveTab();
      case 'reopen':
        return void this.reopenClosedTab();
      case 'close-others':
        return void this.closeOtherTabs();
      case 'close-all':
        return void this.closeAllTabs();
      case 'close-saved':
        return void this.closeSavedTabs();
      case 'next':
        return this.showNextTab(1);
      case 'prev':
        return this.showNextTab(-1);
      case 'copy-path':
        if (active) this.copy(this.absolutePath(active), 'Path copied');
        return;
      case 'reveal':
        if (active) void this.reveal(active);
        return;
    }
  }

  /** Recently closed tabs, newest last (Reopen Closed Tab). */
  private closedTabs: string[] = [];

  async reopenClosedTab() {
    const files = this.state.workspace?.files ?? [];
    while (this.closedTabs.length) {
      const path = this.closedTabs.pop()!;
      if (files.includes(path) && !this.state.tabs.includes(path)) return this.openFile(path);
    }
  }

  /** The tab in front: a file's, or one that isn't a file. */
  private get frontTab() {
    return this.state.viewTab ?? this.state.active;
  }

  closeActiveTab() {
    if (this.frontTab) void this.closeTab(this.frontTab);
  }

  async closeAllTabs() {
    await this.closeTabs([...this.state.tabs]);
  }

  async closeOtherTabs(keep = this.frontTab) {
    await this.closeTabs(this.state.tabs.filter((t) => t !== keep));
  }

  /** Close the tabs without unsaved changes. */
  async closeSavedTabs() {
    await this.closeTabs(this.state.tabs.filter((t) => !this.state.dirty[t]));
  }

  /** The next (1) or previous (−1) tab, wrapping round. */
  showNextTab(step: 1 | -1) {
    const { tabs } = this.state;
    if (!tabs.length) return;
    const i = this.frontTab ? tabs.indexOf(this.frontTab) : -1;
    this.activate(tabs[(i + step + tabs.length) % tabs.length]);
  }

  /** The tab at a position (0-based); −1 is the last. */
  showTabAt(index: number) {
    const { tabs } = this.state;
    const path = index < 0 ? tabs[tabs.length - 1] : tabs[index];
    if (path) this.activate(path);
  }

  private persistTabs() {
    const root = this.state.workspace?.root;
    if (root && !this.restoringTabs) writeJson(tabsKey(root), { tabs: fileTabs(this.state.tabs), active: this.state.active });
    this.keepViews();
  }

  /** `typing`: the cursor moved with an edit (typing, paste, undo), not a click or an arrow key. */
  setCursor(line: number, column: number, typing = false) {
    this.store.set({ cursor: { line, column } });
    // Behind a tab that isn't a file, the editor's cursor moves only when its text is edited in a diff there: the preview stays put.
    if (!this.state.viewTab) this.schedulePreviewSync(typing);
  }

  // ---- source ↔ preview sync ----------------------------------------------------

  /**
   * Source → preview: once the cursor settles, scroll the preview to it. While
   * typing, after a longer pause and quietly (see `syncPreviewToCursor`).
   */
  private schedulePreviewSync(typing = false) {
    if (performance.now() < this.suppressSyncUntil) return;
    clearTimeout(this.syncTimer);
    this.syncTimer = window.setTimeout(() => void this.syncPreviewToCursor({ quiet: typing }), typing ? 400 : 150);
  }

  /**
   * Scroll the preview to the editor's cursor. Tinymist marks each jump with a
   * ripple; a jump it can't map is ignored, so nearby positions are tried in
   * turn until one jumps.
   * - `quiet` (while typing): the cursor's own position only, with the ripple
   *   hidden. Fallbacks while the preview recompiles answered late, so several
   *   jumped, each with a ripple somewhere else.
   * - Otherwise one ripple, and a preview still compiling gets time to answer
   *   before the next position is tried.
   */
  async syncPreviewToCursor({ quiet = false } = {}) {
    const w = this.writer();
    const path = w?.path;
    const model = w?.editor.getModel();
    const pos = w?.editor.getPosition();
    if (!path || !model || !pos) return;
    const lineAt = (n: number) => (n >= 0 && n < model.getLineCount() ? model.getLineContent(n + 1) : null);
    await this.jumpPreview(path, lineAt, pos.lineNumber - 1, pos.column - 1, quiet);
  }

  /**
   * From a diff, as from the editor: once the cursor settles on a line of
   * `text` (one side of a change to `path`; 1-based), the preview shows where
   * that line is in the book now. Lines changed since (an older version, edits
   * not saved) are followed onto the text the preview is drawn from; a line
   * the change took out goes to where it was.
   */
  previewDiffAt(path: string, text: string, line: number, column: number) {
    if (performance.now() < this.suppressSyncUntil || !path.endsWith('.typ')) return;
    clearTimeout(this.syncTimer);
    this.syncTimer = window.setTimeout(async () => {
      const now = await this.textOf(path);
      if (now === null) return;
      const lines = splitLines(now);
      const at = followLine(splitLines(text), lines, line - 1);
      if (at >= 0) await this.jumpPreview(path, (n) => lines[n] ?? null, at, column - 1);
    }, 150);
  }

  /** Scroll the preview to a position (0-based) in a book file whose lines `lineAt` gives (see `syncPreviewToCursor`). */
  private async jumpPreview(path: string, lineAt: (n: number) => string | null, line: number, character: number, quiet = false) {
    const root = this.state.workspace?.root;
    if (!root || !path.endsWith('.typ') || !this.previewOpened || !this.typst.running) return;
    path = this.asShown(path);
    const run = ++this.syncRun;
    const candidates = jumpCandidates(lineAt, line, character);
    if (quiet) {
      if (!candidates.length) return;
      await ipc
        .previewEval(
          "document.documentElement.classList.add('studio-quiet-jump'); clearTimeout(window.__studioQuiet); window.__studioQuiet = setTimeout(() => document.documentElement.classList.remove('studio-quiet-jump'), 1500);",
        )
        .catch(() => {});
      await this.typst.scrollPreviewTo(`${root}/${path}`, candidates[0].line, candidates[0].character).catch(() => {});
      return;
    }
    // A click or arrow key right after typing: the ripple shows again.
    await ipc.previewEval("clearTimeout(window.__studioQuiet); document.documentElement.classList.remove('studio-quiet-jump');").catch(() => {});
    // Best candidate first; stop at the first the preview actually jumps to (one smooth scroll, one ripple).
    const wait = this.state.compile.status === 'compiling' ? 400 : 120;
    for (const c of candidates.slice(0, 16)) {
      if (run !== this.syncRun) return; // the cursor moved again
      const jumped = this.nextPreviewJump(wait);
      await this.typst.scrollPreviewTo(`${root}/${path}`, c.line, c.character).catch(() => {});
      if (await jumped) return;
    }
  }

  private nextPreviewJump(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (v: boolean) => {
        this.jumpWaiters.delete(onJump);
        clearTimeout(timer);
        resolve(v);
      };
      const onJump = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.jumpWaiters.add(onJump);
    });
  }

  /** Preview → source: a click on rendered content selects the source that produced it. */
  private async revealSource(jump: SourceJump): Promise<void> {
    const root = this.state.workspace?.root;
    if (!root || !jump.start || !jump.end || !jump.filepath.startsWith(root + '/')) return;
    const shown = jump.filepath.slice(root.length + 1);
    // Words the guard made (refGuard) aren't the book's: a click on them goes to the reference (revealClickedRef).
    const entry = this.state.workspace?.entry;
    if (entry && shown === chapterPreviewPath(entry) && inRefGuard(this.entryText, this.previewKeys, jump.start[0], jump.start[1])) return;
    const path = this.asWritten(shown)!;
    this.suppressSyncUntil = performance.now() + 600;
    clearTimeout(this.syncTimer);
    await this.openFile(path);
    const editor = this.editor;
    if (!editor || this.state.active !== path) return;
    const range = new monaco.Range(jump.start[0] + 1, jump.start[1] + 1, jump.end[0] + 1, jump.end[1] + 1);
    editor.setSelection(range);
    // Level with the click in the preview, so the eye stays where it was; 10% down without one.
    const click = this.previewClick && performance.now() - this.previewClick.at < 3000 ? this.previewClick : null;
    const body = document.querySelector('.preview-body')?.getBoundingClientRect();
    const clickAt = click && body ? body.top + click.y / this.zoomFactor - editor.getDomNode()!.getBoundingClientRect().top : null;
    const start = range.getStartPosition();
    editor.setScrollTop(jumpScrollTop(editor.getTopForPosition(start.lineNumber, start.column), editor.getOption(monaco.editor.EditorOption.lineHeight), editor.getLayoutInfo().height, clickAt));
    rippleAt(editor, start);
    // The click gave the preview webview keyboard focus; hand it back to the editor.
    await ipc.focusMain().catch(() => {});
    editor.focus();
  }

  /** The file whose text has the keyboard: the editor's, or the one a diff in a "what changed" tab edits. */
  private focusedFile(): string | null {
    const editor = monaco.editor.getEditors().find((e) => e.hasTextFocus());
    if (!editor) return null;
    const diff = monaco.editor.getDiffEditors().find((d) => d.getOriginalEditor() === editor || d.getModifiedEditor() === editor);
    const model = (diff?.getModifiedEditor() ?? editor).getModel();
    return (model && this.docs?.all().find((d) => d.model === model)?.path) ?? null;
  }

  /** Save a file (⌘S): the one being written in (a diff's too), else the editor's. A Typst file is formatted first if Format on save is on. */
  async save(path = this.focusedFile() ?? this.state.active, opts?: { overwrite?: boolean; format?: boolean }) {
    if (!path || !this.docs) return;
    try {
      await this.docs.save(path, { format: this.state.settings.formatOnSave, ...opts });
      this.history.scheduleSave();
    } catch (e) {
      this.toast(`Not saved: ${errorMessage(e)}`, 'error');
    }
  }

  /** Format Document (⇧⌥F): the Typst file being written in, with typstyle, whether or not Format on save is on. Undoable. */
  async formatDocument(path = this.writer()?.path) {
    if (!path || !this.docs) return;
    if (!path.endsWith('.typ')) return this.toast('Only Typst files can be formatted.', 'error');
    const outcome = await this.docs.format(path);
    if (outcome === 'syntax-error') this.toast(`Not formatted: ${path} has a syntax error. Fix it, then format again.`, 'error');
    else if (outcome === 'timeout') this.toast('Not formatted: Tinymist didn’t answer in time.', 'error');
    else if (outcome === 'unavailable') this.toast('Not formatted: Tinymist isn’t running.', 'error');
  }

  /** Save All (⌥⌘S): every file with unsaved changes. */
  async saveAll() {
    for (const path of Object.keys(this.state.dirty).filter((p) => this.state.dirty[p])) await this.save(path);
  }

  private autoSaveTimer: number | undefined;

  /** Auto save, every few minutes (Settings ▸ Editor): what's unsaved goes to disk, unformatted (as VS Code's), so nothing moves under the cursor. */
  private async autoSave() {
    for (const path of Object.keys(this.state.dirty).filter((p) => this.state.dirty[p])) await this.save(path, { format: false });
  }

  /**
   * An assistant's turn starts: it reads the files as they are now (saved just
   * before). Saves while it works stay protected from a write it makes from an
   * older copy (documents.ts merge), until no assistant is at work.
   */
  private turnStarts() {
    if (!Object.values(this.state.agent.background).some((t) => t.running)) this.docs?.markSeen();
  }

  private turnEnds() {
    if (!this.assistantBusy) this.docs?.markSeen();
  }

  // ---- merge questions: a passage both the author and another program changed ----

  /** "Use theirs": the other version of the passage, in the editor (unsaved, undoable). */
  useTheirs(path: string, id: string) {
    this.docs?.useTheirs(path, id);
  }

  /** "Keep mine": the editor already has it; the question goes. */
  keepMine(path: string, id: string) {
    this.docs?.dismissQuestion(path, id);
  }

  /** Ask the assistant to combine both versions of the passage, in the file. */
  async resolveWithAssistant(path: string, id: string) {
    const q = this.state.questions[path]?.find((x) => x.id === id);
    const range = this.docs?.questionRange(path, id);
    if (!q || !range) return;
    const editor = await this.writerFor(path);
    const model = editor?.getModel();
    if (!editor || !model) return;
    // The passage as it is now (the author's) goes as the selection; theirs is in the message.
    const end = range.endColumn === 1 && range.endLineNumber > range.startLineNumber ? new monaco.Position(range.endLineNumber - 1, model.getLineMaxColumn(range.endLineNumber - 1)) : range.getEndPosition();
    editor.setSelection(monaco.Range.fromPositions(range.getStartPosition(), end));
    this.setAgent({ attachments: [] });
    await this.attachSelection({ focus: false });
    this.events.emit('show-agent-pane');
    const sent = await this.sendIn('edit', mergePrompt(path, q.theirs, q.by === ASSISTANT_NAMES[this.state.settings.assistant]));
    if (sent) this.docs?.dismissQuestion(path, id);
  }

  async reloadFromDisk(path: string) {
    try {
      await this.docs?.reload(path);
    } catch (e) {
      this.toast(`Reload failed: ${errorMessage(e)}`, 'error');
    }
  }

  /** Revert File: the file as saved, without the unsaved changes. It's one edit, so ⌘Z brings them back. */
  async revertFile(path = this.state.active) {
    if (!path) return;
    await this.reloadFromDisk(path);
    if (!this.state.dirty[path]) this.toast(`${path.split('/').pop()} is as it was saved. ⌘Z brings your changes back.`);
  }

  /**
   * Reload Window, as VS Code's: the page starts over with the same book (its
   * tabs come back), and Tinymist and the preview start again. Unsaved changes
   * are saved first, if the author agrees.
   */
  async reloadWindow() {
    const dirty = Object.keys(this.state.dirty).filter((p) => this.state.dirty[p]);
    if (dirty.length) {
      const which = dirty.length === 1 ? `${dirty[0]} has` : `${dirty.length} files have`;
      if (!(await this.confirmAction(`${which} unsaved changes. Save, then reload the window?`, 'Unsaved changes', 'Save and Reload'))) return;
      await this.saveAll();
      if (Object.values(this.state.dirty).some(Boolean)) return; // a save failed (and said why)
    } else if (this.state.agent.running && !(await this.confirmAction('The assistant is still working. It carries on, but this window stops following it. Reload anyway?', 'Reload window', 'Reload'))) {
      return;
    }
    // This window's book, not the last one opened in any window (a second window has none of its own).
    try {
      sessionStorage.setItem(RELOAD_KEY, this.state.workspace?.root ?? '');
    } catch {}
    await ipc.previewClose().catch(() => {});
    location.reload();
  }

  private onDiagnostics(uri: string, list: LspDiagnostic[]) {
    const root = this.state.workspace?.root;
    const path = root ? this.asWritten(uriToRelative(uri, root)) : null;
    // The book typeset for its numbers (learnBookNumbers) is no file of the book's.
    if (!path || path.endsWith(NUMBERS_NAME)) return;
    if (list.length) this.typstDiagnostics.set(path, list);
    else this.typstDiagnostics.delete(path);
    this.publishDiagnostics([path]);
  }

  /** The editor's marks in files, and the status bar's counts: Tinymist's errors and warnings, with the references that go nowhere. */
  private publishDiagnostics(paths: Iterable<string>) {
    const covers = (d: LspDiagnostic, at: { line: number; character: number }) =>
      (d.range.start.line < at.line || (d.range.start.line === at.line && d.range.start.character <= at.character)) &&
      (d.range.end.line > at.line || (d.range.end.line === at.line && d.range.end.character >= at.character));
    for (const path of paths) {
      const typst = this.typstDiagnostics.get(path) ?? [];
      // Where Tinymist has its own error for one, that's enough.
      const refs = (this.refProblems.get(path) ?? []).filter((r) => !typst.some((d) => d.severity === 1 && covers(d, r.range.start)));
      const list = [...typst, ...refs];
      if (list.length) this.diagnostics.set(path, list);
      else this.diagnostics.delete(path);
      this.docs?.setDiagnostics(path, list);
    }
    let errors = 0;
    let warnings = 0;
    for (const ds of this.diagnostics.values()) {
      for (const d of ds) {
        if (d.severity === 1) errors++;
        else if (d.severity === 2) warnings++;
      }
    }
    this.store.set({ problems: { errors, warnings } });
  }

  // ---- Typst / preview -------------------------------------------------------------

  async startTypst() {
    const ws = this.state.workspace;
    if (!ws) return;
    if (!ws.entry) {
      this.store.set({ preview: { status: 'error', error: 'No .typ entry point found in this folder.' } });
      return;
    }
    this.store.set({ preview: { status: 'starting' } });
    this.pageOutline = null;
    // A file on its own instead of the book (the cover, a scratch file), while it's there and isn't the main file.
    const was = this.state.previewFile;
    if (was && !(ws.files.includes(was) && canPreviewAlone(was, ws.entry))) this.store.set({ previewFile: null });
    const alone = this.state.previewFile;
    // The book's citations, for the guard against references that go nowhere (refGuard): known before it's first typeset.
    await this.refRun;
    this.previewKeys = this.refs.citationKeys(ws.entry);
    // Or one chapter of the book alone (Chapter, above the preview), when the book has chapters to leave out.
    const chapter =
      !alone && this.state.previewScope === 'chapter'
        ? await this.chapterPreviewFile()
            .then(async (c) => c && (await ipc.previewChapterFile(c.path), c))
            .catch(() => null)
        : null;
    // The whole book: the main file, included after the guard by a file beside it (bookPreviewText).
    const book =
      !alone && !chapter
        ? await ipc.previewChapterFile(chapterPreviewPath(ws.entry)).then(
            () => ({ path: chapterPreviewPath(ws.entry!), text: bookPreviewText(ws.entry!, this.previewKeys) }),
            () => null,
          )
        : null;
    this.entryText = chapter?.text ?? book?.text ?? '';
    // Nothing typeset yet: the page count is the last document's (the book's, a chapter's, a file's) until it is.
    this.store.set((st) => ({ previewChapter: chapter?.chapter ?? null, compile: { status: 'idle', words: st.compile.words } }));
    if (chapter) this.keepPreviewChapter(ws.root, chapter.chapter);
    const entry = alone ?? chapter?.path ?? book?.path ?? ws.entry;
    try {
      const project = this.state.project.settings;
      const { previewUrl } = await this.typst.start(ws.root, entry, {
        outputPath: outputPathPattern(project, ws.root),
        fontPaths: absoluteFontPaths(project, ws.root),
        // The book's root; a file alone outside it (the cover, in cover/ beside src/) has the folder opened.
        rootPath: `${ws.root}/${alone ? aloneRoot(alone, this.typstRoot()) : this.typstRoot()}`.replace(/\/$/, ''),
        entryText: chapter?.text ?? book?.text,
      });
      this.docs?.syncLsp();
      this.store.set({ preview: { status: 'starting', url: previewUrl } });
      await this.showPreview();
    } catch (e) {
      this.store.set({ preview: { status: 'error', error: errorMessage(e) } });
    }
  }

  /** Called by PreviewPane whenever its on-screen rectangle changes. */
  setPreviewBounds(bounds: Bounds | null) {
    this.previewBounds = bounds;
    this.previewVisible = !!bounds && bounds.width > 4 && bounds.height > 4;
    if (this.previewOpened && bounds && this.previewVisible) void ipc.previewSetBounds(bounds);
    if (!this.previewOpened) void this.showPreview();
    this.syncPreviewVisibility();
  }

  /** A dialog is open: the preview (a native view above the page) must hide, or it's drawn over it. */
  private dialogOpen() {
    const s = this.state;
    // The tour too, but on its preview step, which is about the preview.
    const tour = s.tour !== null && !TOUR_STEPS[s.tour]?.preview;
    return s.settingsOpen || s.updateDialog || s.aboutOpen || s.newBookOpen || !!s.prompt || s.coverDialogOpen || s.styleTemplatesOpen || s.epubOpen || s.print.open || !!s.quickOpen || tour;
  }

  private syncPreviewVisibility() {
    if (!this.previewOpened) return;
    const ok = this.state.preview.status !== 'error';
    void ipc.previewSetVisible(this.previewVisible && ok && !this.dialogOpen());
  }

  private async showPreview() {
    const url = this.state.preview.url;
    if (!url || !this.previewBounds || this.previewOpened || !this.previewVisible) return;
    this.previewOpened = true;
    try {
      await ipc.previewOpen(url, this.previewBounds);
      this.syncPreviewVisibility(); // opening shows the webview; respect an open dialog
      setTimeout(() => {
        if (this.state.preview.status === 'starting') this.store.set((s) => ({ preview: { ...s.preview, status: 'ready' } }));
      }, 3000);
    } catch (e) {
      this.previewOpened = false;
      this.store.set({ preview: { status: 'error', error: errorMessage(e) } });
    }
  }

  /**
   * The preview's page loaded (opened, or again: after macOS took back its
   * memory, Restart Preview, reopening the book): which pages it keeps drawn,
   * and with `place`, where the reader was, to go back to (see PAGES_SCRIPT
   * in preview.rs).
   */
  private configurePreview({ place = false } = {}) {
    if (!this.previewOpened) return;
    const options = { pages: this.state.settings.previewPages, ...(place ? { place: this.previewPlace() } : {}) };
    void ipc.previewEval(`window.__studioPreview && window.__studioPreview.configure(${JSON.stringify(options)})`).catch(() => {});
  }

  /** What the preview shows now, for remembering where it was: the book, one chapter, the cover, or another file. */
  private placeKey(): string {
    const { previewFile, previewChapter } = this.state;
    if (previewFile) return previewFile === COVER_PREVIEW ? 'cover' : `file:${previewFile}`;
    return previewChapter ? `chapter:${previewChapter}` : 'book';
  }

  /** Where the preview was in what it shows now (the book, a chapter, a file), if it's been shown. */
  private previewPlace(): PreviewPlace | null {
    const root = this.state.workspace?.root;
    if (!root) return null;
    const places = this.bookStore?.root === root ? this.bookStore.session.previewPlace : readJson<Record<string, PreviewPlace>>(previewPlaceKey(root));
    return places?.[this.placeKey()] ?? null;
  }

  private rememberPreviewPlace({ page, offset }: { page?: number; offset?: number }) {
    const root = this.state.workspace?.root;
    if (!root || !Number.isInteger(page) || page! < 0 || typeof offset !== 'number' || !(offset >= 0 && offset <= 1)) return;
    const place = { [this.placeKey()]: { page: page!, offset } };
    writeJson(previewPlaceKey(root), { ...readJson<Record<string, PreviewPlace>>(previewPlaceKey(root)), ...place });
    if (this.bookStore?.root === root) this.bookStore.updateSession({ previewPlace: { ...this.bookStore.session.previewPlace, ...place } });
  }

  /** The chapter the preview shows alone now: kept for when it shows one next (and the book opens again). */
  private keepPreviewChapter(root: string, chapter: string) {
    writeJson(previewChapterKey(root), chapter);
    if (this.bookStore?.root === root) this.bookStore.updateSession({ previewChapter: chapter });
  }

  async restartTypst() {
    await this.typst.stop().catch(() => {});
    await ipc.previewClose().catch(() => {});
    this.previewOpened = false;
    // The next Tinymist reports its own problems; another file (the cover, a chapter alone) may have none of these.
    const paths = [...this.typstDiagnostics.keys()];
    this.typstDiagnostics.clear();
    this.publishDiagnostics(paths);
    await this.startTypst();
  }

  // ---- the chapter preview ------------------------------------------------------------

  /** Whether the preview shows one chapter alone (see chapter-preview.ts), rather than the whole book or a file on its own. */
  get chapterPreview(): boolean {
    return !this.state.previewFile && !!this.state.previewChapter;
  }

  /**
   * What this window's preview shows of the book: all of it, or the chapter
   * being edited (instead of a file on its own, if one's shown). Only this
   * window's: another window's book shows what that window chose.
   */
  async showInPreview(what: PreviewScope) {
    if (!this.state.previewFile && this.state.previewScope === what) return;
    // The whole book or one chapter: another main file for Tinymist.
    this.store.set({ previewFile: null, previewScope: what });
    if (this.state.workspace) await this.restartTypst();
  }

  /** The book in the preview again, as it was shown (all of it or one chapter), instead of a file on its own. */
  async showBook() {
    if (!this.state.previewFile) return;
    this.store.set({ previewFile: null });
    if (this.state.workspace) await this.restartTypst();
  }

  /**
   * A Typst file on its own in the preview instead of the book: the cover, a
   * title page being tried out, a scratch file (preview-files.ts). It stays
   * while other files are edited (a cover that takes its title from the
   * book's metadata), until the book is shown again. The main file is the book.
   */
  async showFileInPreview(path: string) {
    const ws = this.state.workspace;
    if (!ws) return;
    if (path === ws.entry) return this.showBook();
    if (!canPreviewAlone(path, ws.entry) || this.state.previewFile === path) return;
    this.store.set({ previewFile: path });
    await this.restartTypst();
  }

  /**
   * The Typst files the preview can show on their own, as offered above it:
   * those outside the book that aren't modules (filesOutsideBook), the one
   * shown now among them.
   */
  filesToPreview(): string[] {
    const ws = this.state.workspace;
    if (!ws) return [];
    const shown = this.state.previewFile;
    const root = this.typstRoot();
    // Asked on every change to the state (the switch above the preview): again only when the files or their uses change.
    const was = this.previewFilesMemo;
    if (was && was.files === ws.files && was.uses === this.fileUses && was.entry === ws.entry && was.root === root && was.shown === shown) return was.list;
    const outside = filesOutsideBook(ws.files, ws.entry, (p) => this.fileUses.get(p), root);
    const list = shown && !outside.includes(shown) ? [...outside, shown].sort((a, b) => a.localeCompare(b)) : outside;
    this.previewFilesMemo = { files: ws.files, uses: this.fileUses, entry: ws.entry, root, shown, list };
    return list;
  }

  private previewFilesMemo: { files: string[]; uses: Map<string, FileUses>; entry: string | null; root: string; shown: string | null; list: string[] } | null = null;

  /**
   * Whether "Show in Preview" applies to a file: a Typst file but the main
   * file, a chapter (Chapter shows it, with the book's setup) and the one
   * shown now. A module or a file outside the book.
   */
  canShowInPreview(path: string | null): boolean {
    const ws = this.state.workspace;
    return !!ws && !!path && canPreviewAlone(path, ws.entry) && !this.state.names.chapters.includes(path) && this.state.previewFile !== path && ws.files.includes(path);
  }

  /**
   * The main file and the files it includes (however deep), as they are now,
   * open buffers included; with `imports`, `read` has what the main file
   * imports too (however deep), for the book's definitions.
   */
  private async bookTexts(imports = false): Promise<{ main: string; chapters: string[]; files: string[]; read: (path: string) => string | null } | null> {
    const entry = this.state.workspace?.entry;
    const main = entry ? await this.currentText(entry) : null;
    if (!entry || main == null) return null;
    const root = this.typstRoot();
    const texts = new Map<string, string | null>([[entry, main]]);
    const load = (follow: (text: string) => { spec: string }[]) => {
      const visit = async (path: string): Promise<void> => {
        if (texts.has(path)) return;
        texts.set(path, null);
        const text = await this.currentText(path);
        texts.set(path, text);
        if (text) await Promise.all(follow(text).flatMap(({ spec }) => resolveRef(path, spec, root) ?? []).map(visit));
      };
      return visit;
    };
    const chapters = mainIncludes(main, entry, root).map((x) => x.file);
    await Promise.all(chapters.map(load(scanIncludes)));
    const files = [...texts.keys()];
    if (imports) await Promise.all(scanImports(main).flatMap(({ spec }) => resolveRef(entry, spec, root) ?? []).map(load(scanImports)));
    return { main, chapters, files, read: (path) => texts.get(path) ?? null };
  }

  /**
   * The preview's main file for showing one chapter: the chapter the editor is
   * in, else the one shown now, else the one shown last, else the first. Null
   * if the main file includes fewer than two files: there's nothing to leave out.
   */
  private async chapterPreviewFile(): Promise<{ path: string; text: string; chapter: string } | null> {
    const ws = this.state.workspace;
    const book = await this.bookTexts(true);
    if (!ws?.entry || !book || book.chapters.length < 2) return null;
    const root = this.typstRoot();
    const active = this.state.active ? chapterOf(this.state.active, book.chapters, book.read, root) : null;
    const first = book.chapters.find((c) => chapterNumber(c, this.state.names) != null) ?? book.chapters[0];
    const last = (this.bookStore?.root === ws.root ? this.bookStore.session.previewChapter : null) ?? readJson<string>(previewChapterKey(ws.root));
    const chapter = [active, this.state.previewChapter, last, first].find((c): c is string => !!c && book.chapters.includes(c))!;
    // References out of the chapter read as the whole book has them, once it's typeset for them again if a file outside it changed.
    const numbers = this.numbersOf(ws.root);
    const mine = new Set(includeTree(chapter, book.read, root));
    const hashes = this.bookHashes(book, ws.entry, root);
    const outside = (f: string) => !mine.has(f);
    if (!numbers || [...Object.keys(hashes), ...Object.keys(numbers.hashes)].filter(outside).some((f) => hashes[f] !== numbers.hashes[f])) this.scheduleBookNumbers();
    // The guard on its first line, before the main file's: its lines stay where they are.
    return { path: chapterPreviewPath(ws.entry), chapter, text: refGuard(this.previewKeys) + chapterPreviewText(book.main, ws.entry, chapter, book.read, root, numbers?.numbers) };
  }

  /** The hash of the text of each file the book is made of: the main file, what it includes and what it imports. */
  private bookHashes(book: { files: string[]; read: (path: string) => string | null }, entry: string, root: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const f of new Set([...book.files, ...importTree(entry, book.read, root)])) out[f] = textHash(book.read(f) ?? '');
    return out;
  }

  /** The book's numbers (BookNumbers), as last learned, for the book at `root`; null if they never were. */
  private numbersOf(root: string): BookNumbers | null {
    if (this.bookNumbers?.root !== root) {
      const kept = readJson<{ hashes: Record<string, number>; numbers: [string, BookNumber][] }>(bookNumbersKey(root));
      this.bookNumbers = { root, value: kept ? { hashes: kept.hashes, numbers: new Map(kept.numbers) } : null };
    }
    return this.bookNumbers.value;
  }

  private bookNumbers: { root: string; value: BookNumbers | null } | null = null;
  private numbersTimer: number | undefined;
  private numbersRun: Promise<void> | null = null;

  /** Typeset the whole book for its numbers soon (bookNumbersText): after the chapter, so it comes first. */
  private scheduleBookNumbers(delay = 2000) {
    clearTimeout(this.numbersTimer);
    this.numbersTimer = window.setTimeout(() => void (this.numbersRun ??= this.learnBookNumbers().finally(() => (this.numbersRun = null))), delay);
  }

  /**
   * The whole book typeset in the background, beside the preview, for what its
   * references read as; then the chapter shown alone again, with them. A few
   * seconds on a long book, during which the chapter's typesetting can lag.
   * When it fails (the book has an error), the numbers stay as they were, until
   * a file outside the chapter changes again.
   */
  private async learnBookNumbers() {
    const ws = this.state.workspace;
    if (!ws?.entry || !this.chapterPreview || !this.typst.running) return;
    if (this.state.compile.status === 'compiling') await this.nextCompile(30_000);
    const book = await this.bookTexts(true);
    if (!book || this.state.workspace?.root !== ws.root) return;
    const hashes = this.bookHashes(book, ws.entry, this.typstRoot());
    let numbers = this.numbersOf(ws.root)?.numbers ?? new Map<string, BookNumber>();
    try {
      const values = await this.typst.queryText(bookNumbersPath(ws.entry), bookNumbersText(book.main, refGuard(this.previewKeys)), NUMBERS_LABEL);
      numbers = parseBookNumbers(values);
    } catch (e) {
      // Tinymist restarted or stopped: again when the preview's back.
      if (!this.typst.running || /^tinymist (restarted|stopped|exited)/.test(errorMessage(e))) return;
      console.warn('typesetting the book for its numbers failed', e);
    }
    if (this.state.workspace?.root !== ws.root) return;
    this.bookNumbers = { root: ws.root, value: { hashes, numbers } };
    writeJson(bookNumbersKey(ws.root), { hashes, numbers: [...numbers] });
    this.scheduleChapterPreview(0);
  }

  /**
   * The chapter preview's file is the main file line for line (chapterPreviewText):
   * Tinymist's errors and jumps in it are the main file's (`asWritten`), and a
   * place in the main file is found in it (`asShown`). The whole book's preview
   * has the same file, which includes the main file (bookPreviewText), so it
   * has nothing of its own to map but the guard (see revealSource).
   */
  private asWritten<T extends string | null>(path: T): T {
    const entry = this.state.workspace?.entry;
    return (entry && path === chapterPreviewPath(entry) ? entry : path) as T;
  }

  private asShown(path: string): string {
    const entry = this.state.workspace?.entry;
    return entry && path === entry && this.chapterPreview ? chapterPreviewPath(entry) : path;
  }

  /** The text Tinymist has for the preview's main file: the chapter preview's, or the book's (bookPreviewText). */
  private entryText = '';
  /** The citation keys the preview's guard leaves to Typst (refGuard). */
  private previewKeys: string[] = [];
  private chapterTimer: number | undefined;
  private chapterRun: Promise<void> = Promise.resolve();

  /**
   * Bring the chapter preview up to date: into the chapter the editor moved to,
   * or after the main file changed, or a file was saved (a chapter's headings
   * and labels count for the others). Tinymist typesets the new text without
   * restarting.
   */
  private scheduleChapterPreview(delay = 400) {
    if (!this.chapterPreview) return;
    clearTimeout(this.chapterTimer);
    this.chapterTimer = window.setTimeout(() => (this.chapterRun = this.chapterRun.then(() => this.refreshChapterPreview())), delay);
  }

  private async refreshChapterPreview() {
    if (!this.chapterPreview || !this.typst.running) return;
    const next = await this.chapterPreviewFile().catch(() => null);
    if (!next || !this.chapterPreview) return;
    if (next.text !== this.entryText && this.typst.setEntryText(next.text)) this.entryText = next.text;
    if (next.chapter === this.state.previewChapter) return;
    // Its page count comes when it's typeset; until then it would be the last chapter's.
    this.store.set((st) => ({ previewChapter: next.chapter, compile: { ...st.compile, pages: undefined } }));
    this.keepPreviewChapter(this.state.workspace!.root, next.chapter);
    // Into the new chapter once it's typeset, where the editor is.
    await this.nextCompile(10_000);
    void this.syncPreviewToCursor();
  }

  /** Resolves when Tinymist next finishes typesetting (or fails to), or after `timeoutMs`. */
  private nextCompile(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        off();
        clearTimeout(timer);
        resolve();
      };
      const off = this.typst.on('compile', (s) => void (s.status !== 'compiling' && done()));
      const timer = window.setTimeout(done, timeoutMs);
    });
  }

  // ---- references that go nowhere (broken-refs.ts) -------------------------------------

  /** The labels and references in the book's Typst files, and its bibliographies' keys. */
  private refs = new RefIndex();
  /** The book's references that go nowhere, in reading order, and as the editor marks them, by file. */
  private refList: RefProblem[] = [];
  private refProblems = new Map<string, LspDiagnostic[]>();
  private refPending = new Set<string>();
  private refTimer: number | undefined;
  private refRun: Promise<void> = Promise.resolve();

  /** A file changed in the editor: read it again a moment after typing stops. */
  private scheduleRefs(path: string) {
    this.refPending.add(path);
    clearTimeout(this.refTimer);
    this.refTimer = window.setTimeout(() => {
      const paths = [...this.refPending];
      this.refPending.clear();
      void this.updateRefs(paths);
    }, 400);
  }

  /** Read the book's labels and references again: in `paths`, or in every Typst file (and the bibliographies they name). */
  private updateRefs(paths?: string[]): Promise<void> {
    return (this.refRun = this.refRun.then(() => this.readRefs(paths)).catch((e) => console.error('reading references failed', e)));
  }

  private async readRefs(paths?: string[]) {
    const ws = this.state.workspace;
    if (!ws?.entry) return;
    const root = this.typstRoot();
    if (!paths || this.refs.root !== root) {
      this.refs = new RefIndex(root);
      paths = ws.files.filter((f) => f.endsWith('.typ'));
    }
    const read = (list: string[]) => Promise.all(list.map(async (path) => [path, await this.currentText(path)] as const));
    for (const [path, text] of await read(paths.filter((p) => p.endsWith('.typ')))) this.refs.setFile(path, text);
    // The bibliographies the book names now (any, if it names one some other way): new ones, and the ones that changed.
    const { files, unknown } = this.refs.bibliographyFiles(ws.entry);
    const bibliographies = (unknown ? ws.files.filter((f) => /\.(?:bib|ya?ml)$/i.test(f)) : files).filter((f) => !this.refs.hasBibliography(f) || paths.includes(f));
    for (const [path, text] of await read(bibliographies)) this.refs.setBibliography(path, text);
    if (this.state.workspace?.root !== ws.root) return;
    this.showRefProblems();
    this.refreshPreviewKeys();
  }

  /** Mark the references that go nowhere in the editor (and count them with the errors). */
  private showRefProblems() {
    const entry = this.state.workspace?.entry;
    this.refList = entry ? this.refs.problems(entry) : [];
    const next = new Map<string, LspDiagnostic[]>();
    for (const p of this.refList) next.set(p.path, [...(next.get(p.path) ?? []), refDiagnostic(p)]);
    const paths = new Set([...this.refProblems.keys(), ...next.keys()]);
    this.refProblems = next;
    this.publishDiagnostics(paths);
  }

  /** The bibliographies' keys changed: the preview's guard gets them (refGuard), and Tinymist sets the book again. */
  private refreshPreviewKeys() {
    const entry = this.state.workspace?.entry;
    if (!entry || this.state.previewFile || !this.typst.running) return;
    const keys = this.refs.citationKeys(entry);
    if (keys.join('\n') === this.previewKeys.join('\n')) return;
    this.previewKeys = keys;
    if (this.chapterPreview) return this.scheduleChapterPreview(0);
    const text = bookPreviewText(entry, keys);
    if (text !== this.entryText && this.typst.setEntryText(text)) this.entryText = text;
  }

  /**
   * A click in the preview on a reference it sets in red (`@intro`): Tinymist
   * doesn't jump for it, since the guard made its words, so it's found by them
   * and selected in the editor. The one nearest the cursor, else in the
   * chapter shown, else the book's first with that label.
   */
  private async revealClickedRef() {
    const root = this.state.workspace?.root;
    const words = this.previewClick?.text.trim() ?? '';
    const named = this.refList.filter((p) => !p.link && words === `@${p.name}`);
    if (!root || !named.length) return;
    const { active, cursor, previewChapter } = this.state;
    const near = (p: RefProblem) => Math.abs(p.line + 1 - (cursor?.line ?? 0));
    const ref = named.filter((p) => p.path === active).sort((a, b) => near(a) - near(b))[0] ?? named.find((p) => p.path === previewChapter) ?? named[0];
    await this.revealSource({ filepath: `${root}/${ref.path}`, start: [ref.line, ref.character], end: [ref.endLine, ref.endCharacter] });
  }

  private publishPerf() {
    const stat = (s: { percentile(p: number): number | null; count: number }): Stat => ({
      p50: s.percentile(50),
      p95: s.percentile(95),
      n: s.count,
    });
    this.store.set({ perf: { input: stat(this.perf.inputToPaint), preview: stat(this.perf.editToPreview) } });
  }

  // ---- agent -----------------------------------------------------------------------

  private setAgent(patch: Partial<StudioState['agent']> | ((a: StudioState['agent']) => Partial<StudioState['agent']>)) {
    const wasRunning = this.state.agent.running;
    this.store.set((s) => ({ agent: { ...s.agent, ...(typeof patch === 'function' ? patch(s.agent) : patch) } }));
    // What the agent changed in this turn becomes one history version.
    if (wasRunning && !this.state.agent.running) {
      // The turn is over: no progress line, and no thinking left open.
      const now = Date.now();
      const turnId = [...this.state.agent.items].reverse().find((it) => it.kind === 'user')?.id;
      this.store.set((s) => ({
        agent: {
          ...s.agent,
          activity: null,
          items: s.agent.items.map((it) =>
            it.kind === 'thinking' && !it.done ? { ...it, done: true, ended: it.ended ?? now } : it.kind === 'tool' && it.status === 'running' ? { ...it, ended: it.ended ?? now } : it.id === turnId && it.kind === 'user' ? { ...it, ended: it.ended ?? now } : it,
          ),
        },
      }));
      void this.afterReviewTurn();
      void this.loadTasks();
      void this.refreshContextSize();
      this.turnEnds();
      const { sessionId, taskId } = this.state.agent;
      // Its latest reply, for the Tasks view's search; and the assistant has seen all of the chat.
      const reply = [...this.state.agent.items].reverse().find((it) => it.kind === 'assistant' && it.text.trim());
      if (taskId && reply?.kind === 'assistant') this.updateTaskRecord(taskId, { said: plainLine(answerOf([reply.text])?.answer || withoutAnswerBlocks(withoutAnchor(withoutMarker(reply.text))), 300), updated: Date.now() });
      this.noteSeen();
      void this.history.afterAgent(this.turnMessage).then((turn) => {
        this.recordTurn(taskId, turn);
        if (turnId && this.state.agent.taskId === taskId) this.updateItem(turnId, (it) => (it.kind === 'user' ? { ...it, version: turn.created } : it));
        return this.refreshAiEdits();
      });
      void this.afterStyleDraft(sessionId);
      void this.runWhenIdle();
      void this.code.afterAgentTurn();
      if (this.restartAgentWhenIdle) {
        this.restartAgentWhenIdle = false;
        void this.restartAgent();
      }
    }
  }

  /** What the running turn is doing now (keeps the turn's start time). */
  private setActivity(next: Omit<Activity, 'since' | 'phaseSince'>) {
    if (!this.state.agent.running) return;
    this.setAgent((a) => ({ activity: nextActivity(a.activity, next, Date.now()) }));
  }

  /** Start OpenCode again (another program was chosen for it); after the turn, if the assistant is working. */
  async restartAgent() {
    if (this.state.agent.running) {
      this.restartAgentWhenIdle = true;
      this.toast('The assistant will start again when it finishes.');
      return;
    }
    await this.agent?.stop().catch(() => {});
    await this.startAgent();
  }

  /** Start the assistant; `signIn`: with its own sign-in first (an ACP agent's authentication method). */
  async startAgent({ signIn }: { signIn?: string } = {}) {
    const ws = this.state.workspace;
    if (!ws) return;
    // OpenCode, or Claude Code, Gemini CLI, Codex or Antigravity over ACP (Settings ▸ Assistant).
    const which = this.state.settings.assistant;
    // Foreword's own tools (its settings), for every conversation.
    const url = await this.studioToolsUrl();
    const tools = url ? { name: STUDIO_TOOLS, url } : null;
    const agent = which === 'opencode' ? new OpenCodeAdapter(ws.root, tools) : new AcpAdapter(ws.root, which, undefined, signIn, tools);
    // Another program: its own models (the list fills in once it's started).
    const switched = this.agentKind !== which;
    this.agentKind = which;
    this.agent = agent;
    this.setAgent({ status: 'starting', error: undefined, signedOut: false, notInstalled: false, signingIn: !!signIn, background: {}, ...(switched ? { models: [], model: null } : {}) });
    this.unsubscribeAgent?.();
    this.unsubscribeAgent = agent.subscribe((e) => this.onAgentEvent(e));
    window.clearInterval(this.backgroundPoll);
    this.backgroundPoll = window.setInterval(() => void this.pollBackground(), 4000);
    try {
      await agent.start();
      // Started again meanwhile (a sign-in given up, another assistant chosen): that start says how it went.
      if (this.agent !== agent) return;
      this.setAgent({ status: 'ready', signingIn: false });
      await this.loadModels();
      await this.resumeCarried(agent);
      void this.loadTasks();
      await this.afterToolSwitch();
      // A task whose chat only this assistant had.
      const open = this.openOnStart;
      this.openOnStart = null;
      if (open && this.agent === agent) await this.switchTask(open);
      // The task shown when the book was last open (showKeptTask): its conversation, opened again, unless the author has moved on.
      const again = this.reopenOnStart;
      this.reopenOnStart = null;
      if (again && this.agent === agent && this.state.agent.taskId === again && !this.state.agent.sessionId) await this.switchTask(again, { again: true });
    } catch (e) {
      if (this.agent !== agent) return;
      this.setAgent({ status: 'error', error: errorMessage(e), signedOut: isSignedOut(e), notInstalled: isNotInstalled(e), signingIn: false });
      // An older copy of Foreword's own (a release that pins a newer version): the author installed
      // this assistant once already, so its update goes in without asking.
      if (isNotInstalled(e) && !this.state.assistantDownload) {
        const plan = await ipc.assistantPlan(which).catch(() => null);
        if (plan?.update && this.state.settings.assistant === which) void this.installAssistant(which);
      }
    }
  }

  /**
   * The chat or Settings ▸ Assistant: install Foreword's own copy of an
   * assistant, from its maker's release (install.rs); then, if it's the
   * assistant, start it. Kept here, not in Settings, so closing Settings
   * doesn't lose it.
   */
  async installAssistant(kind: AssistantId) {
    if (this.state.assistantDownload && !this.state.assistantDownload.error) return;
    this.store.set({ assistantDownload: { kind, received: 0, total: null } });
    const progress = new Channel<DownloadProgress>();
    progress.onmessage = (p) => this.store.set({ assistantDownload: { kind, ...p } });
    try {
      await ipc.assistantInstall(kind, progress);
      this.store.set({ assistantDownload: null });
      if (this.state.settings.assistant === kind && this.state.workspace) await this.restartAgent();
    } catch (e) {
      this.store.set({ assistantDownload: { kind, error: errorMessage(e) } });
    }
  }

  /**
   * Is there a newer Foreword? From the menu, the dialog opens at once and
   * says (up to date, or what's new). At start, it opens only for a version
   * that wasn't skipped; Settings shows the answer in place.
   */
  async checkForUpdates({ dialog, inPlace = false }: { dialog: boolean; inPlace?: boolean }) {
    if (dialog) this.store.set({ updateDialog: true });
    const update = await ipc.updateCheck().catch((e) => ({ ...(this.state.update as UpdateState), status: 'error' as const, error: errorMessage(e) }));
    this.store.set({ update });
    if (!dialog && !inPlace && update.status === 'available' && update.version !== this.state.settings.skippedUpdate) this.store.set({ updateDialog: true });
  }

  closeUpdateDialog() {
    this.store.set({ updateDialog: false });
  }

  openAbout() {
    this.store.set({ aboutOpen: true });
  }

  closeAbout() {
    this.store.set({ aboutOpen: false });
  }

  /** Download, install and restart, with the dialog showing each step. */
  async installUpdateNow() {
    this.store.set({ updateDialog: true });
    // It restarts the app when it's done; it returns only if something went wrong (the dialog says what).
    await ipc.updateInstall().catch((e) => console.warn('update', e));
  }

  /** Download now and install when the app quits. */
  async installUpdateOnQuit() {
    const version = this.state.update?.version;
    this.closeUpdateDialog();
    this.toast(`Foreword ${version} is downloading, and installs when you quit.`);
    await ipc.updateInstallOnQuit().catch((e) => this.toast(`The update didn’t download: ${errorMessage(e)}`, 'error'));
  }

  async cancelUpdateOnQuit() {
    this.store.set({ update: await ipc.updateCancelOnQuit() });
  }

  /** Don't offer this version at start again (a newer one still is). */
  skipUpdate() {
    const version = this.state.update?.version;
    if (version) this.updateSettings({ skippedUpdate: version });
    this.closeUpdateDialog();
  }

  /** Settings ▸ Assistant: start Antigravity with its sign-in, a Google account, in the browser. */
  async signInWithGoogle() {
    await this.agent?.stop().catch(() => {});
    await this.startAgent({ signIn: GOOGLE_SIGN_IN });
  }

  /**
   * OpenCode fills its model list in lazily after startup (the first response
   * may list only one provider), so keep refreshing until the saved model and
   * a preferred provider show up.
   */
  async loadModels(attempt = 0) {
    if (!this.agent) return;
    try {
      const [models, serverDefault] = await Promise.all([this.agent.listModels(), this.agent.defaultModel()]);
      // The mode's model, if it was picked with this assistant; else the one picked last.
      const setup = this.setupFor(this.state.agent.mode);
      const saved = (setup?.assistant === this.agentKind ? setup.model : null) ?? readJson<ModelRef>(MODEL_KEY);
      // Only an active session pins the model; otherwise re-choose as the list fills in.
      const current = this.state.agent.sessionId ? this.state.agent.model : null;
      const chosen = chooseModel(models, { current, saved, serverDefault });
      this.setAgent({ models, model: chosen ? { providerID: chosen.providerID, id: chosen.id } : null });
      if (this.agentKind && models.length) writeJson(MODEL_LISTS_KEY, { ...readJson<object>(MODEL_LISTS_KEY), [this.agentKind]: models });
      const missingSaved = !!saved && !models.some((m) => m.providerID === saved.providerID && m.id === saved.id);
      const missingPreferred = !models.some((m) => PREFERRED_PROVIDERS.includes(m.providerID));
      if ((missingSaved || missingPreferred) && attempt < 8) setTimeout(() => void this.loadModels(attempt + 1), 1500);
      // The effort too before it's started (a mode's handover sends at once): a new conversation starts at it.
      await this.refreshEfforts();
    } catch (e) {
      this.setAgent({ error: `Couldn't list models: ${errorMessage(e)}` });
    }
  }

  /** The model for this conversation; `remember`: the author's choice, kept as the mode's (its own if pinned, else the usual one); else a mode's, brought back. */
  async selectModel(model: ModelRef, { remember = true } = {}) {
    const { sessionId, models } = this.state.agent;
    const info = models.find((m) => m.providerID === model.providerID && m.id === model.id);
    if (info && !info.supportsTools) {
      this.pushItem({
        kind: 'notice',
        id: uid('n'),
        tone: 'error',
        text: `${info.name} doesn't support tool calls, so the agent couldn't read or edit files with it. Pick another model.`,
      });
      return;
    }
    try {
      if (sessionId && this.agent) await this.agent.switchModel(sessionId, model);
      if (remember) {
        writeJson(MODEL_KEY, model);
        const recentModels = pushRecent(this.state.agent.recentModels, model);
        writeJson('studio.recentModels', recentModels);
        this.setAgent({ recentModels });
      }
      this.setAgent({ model: { providerID: model.providerID, id: model.id } });
    } catch (e) {
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Model not changed: ${errorMessage(e)}` });
      remember = false;
    }
    await this.refreshEfforts();
    if (remember) this.rememberSetup();
  }

  /**
   * The model's levels of effort, and the one in use. The author's choice for
   * this model wins when it has that level: set on the conversation, or kept
   * for the next one.
   */
  async refreshEfforts() {
    const agent = this.agent;
    const { model, sessionId } = this.state.agent;
    if (!agent || !model) return this.setAgent({ efforts: [], effort: null });
    const efforts = await agent.efforts(sessionId, model).catch(() => null);
    // Another model, conversation or assistant meanwhile: that one's refresh says.
    const now = this.state.agent;
    if (this.agent !== agent || now.sessionId !== sessionId || !now.model || effortKey(now.model) !== effortKey(model)) return;
    if (!efforts) return this.setAgent({ efforts: [], effort: null });
    // Kept for the selection card's menu when they're surely the model's own (with no conversation, an ACP assistant may give another's).
    if (this.agentKind && (sessionId || efforts.current !== null)) writeJson(EFFORT_LISTS_KEY, { ...readJson<object>(EFFORT_LISTS_KEY), [`${this.agentKind}:${effortKey(model)}`]: efforts.options });
    // The mode's effort with its model; else the one last chosen for the model.
    const setup = this.setupFor(now.mode);
    const own = setup?.model && setup.effort && effortKey(setup.model) === effortKey(model) ? setup.effort : null;
    const chosen = own ?? readJson<Record<string, string>>(EFFORTS_KEY)?.[effortKey(model)];
    let effort = efforts.current;
    if (chosen && chosen !== effort && efforts.options.some((o) => o.value === chosen)) {
      if (!sessionId) effort = chosen;
      else if (!now.running) effort = await agent.switchEffort(sessionId, model, chosen).then(() => chosen, () => effort);
    }
    this.setAgent({ efforts: efforts.options, effort });
  }

  /** The chat's effort menu, or /effort: from the next message on, and remembered for this model and as the mode's (its own if pinned, else the usual one). */
  async selectEffort(value: string) {
    const { model, sessionId, efforts } = this.state.agent;
    const option = efforts.find((o) => o.value === value);
    if (!model || !option) return false;
    try {
      if (sessionId && this.agent) await this.agent.switchEffort(sessionId, model, value);
      writeJson(EFFORTS_KEY, { ...readJson<Record<string, string>>(EFFORTS_KEY), [effortKey(model)]: value });
      this.setAgent({ effort: value });
      this.rememberSetup();
      return true;
    } catch (e) {
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Effort not changed: ${errorMessage(e)}` });
      return false;
    }
  }

  /**
   * The mode menu's choice (⇧Tab, /ask, the palette): Auto, or one of the
   * modes, for the conversation shown. A mode pinned to its own assistant,
   * model and effort brings them in once the author rests on it, and leaving
   * it brings back the usual ones; between modes not pinned they stay, and
   * Auto runs on the usual ones whatever it picks (mode-setups.ts).
   */
  async setMode(to: ChatMode) {
    const { mode: previous, auto: wasAuto } = this.state.agent;
    const auto = to === 'auto';
    // Into Auto, the chat goes on in the mode it's in until the next message picks one.
    const mode = to === 'auto' ? previous : to;
    if (auto === wasAuto && mode === previous) return this.setupReady();
    this.keepSetup(previous);
    this.setAgent({ mode, auto, autoFor: null });
    // Another assistant's mode: the chat goes over to it (handOverTo), which takes the mode with it.
    const elsewhere = this.setupFor(mode)?.assistant;
    const leaving = !!elsewhere && elsewhere !== this.state.settings.assistant && !this.assistantBusy;
    if (!leaving && !(await this.modeToSession({ mode: previous, auto: wasAuto }))) return;
    await this.settleSetup();
  }

  /**
   * The mode a request goes in: a button's, a card's, or Auto's pick for a
   * message typed. In Auto the chat stays in Auto, and only the mode this
   * message goes in changes, quietly: what the assistant may do, and the note
   * with the message (it has every mode's instructions already). Otherwise
   * it's the mode menu's choice. True once the chat is in it.
   */
  private async enterMode(mode: AgentMode): Promise<boolean> {
    if (!this.state.agent.auto) {
      await this.setMode(mode);
      return this.state.agent.mode === mode;
    }
    const previous = this.state.agent.mode;
    if (mode === previous) return true;
    this.setAgent({ mode });
    const { sessionId, taskId } = this.state.agent;
    if (!sessionId || !this.agent) return true;
    try {
      await this.agent.setPermissions(sessionId, this.state.settings.permissions, modeConfig(mode).readOnly, this.authorRules(taskId));
      return true;
    } catch (e) {
      this.setAgent({ mode: previous });
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Couldn't go on in ${modeConfig(mode).label} mode: ${errorMessage(e)}` });
      return false;
    }
  }

  /** The mode's instructions, or in Auto every mode's (auto-mode.ts). */
  private modeInstructions(): string | null {
    return this.state.agent.auto ? AUTO_INSTRUCTIONS : modeConfig(this.state.agent.mode).instructions;
  }

  /** The mode, for the conversation shown: what it may do, and its instructions; false if it couldn't (back to `back`). */
  private async modeToSession(back: { mode: AgentMode; auto: boolean } | null): Promise<boolean> {
    const { sessionId, mode, auto } = this.state.agent;
    if (!sessionId || !this.agent) return true;
    const config = modeConfig(mode);
    const instructions = this.modeInstructions();
    try {
      await this.agent.setPermissions(sessionId, this.state.settings.permissions, config.readOnly, this.authorRules(this.state.agent.taskId));
      if (instructions) await this.agent.setInstructions(sessionId, MODE_INSTRUCTIONS_KEY, instructions);
      else await this.agent.removeInstructions(sessionId, MODE_INSTRUCTIONS_KEY).catch(() => {});
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: auto ? AUTO_MENU.notice : config.notice });
      return true;
    } catch (e) {
      if (back) this.setAgent(back);
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Couldn't switch to ${auto ? 'Auto' : `${config.label} mode`}: ${errorMessage(e)}` });
      return false;
    }
  }

  /** Auto's pick for a message typed now: the message box shows it as it's typed. */
  autoPick(text: string): AutoPick {
    const a = this.state.agent;
    if (a.autoFor) return { mode: a.autoFor, why: `as the card asked: ${modeConfig(a.autoFor).label}` };
    return pickMode(text, { change: !!a.change, last: a.items.some((it) => it.kind === 'user') ? a.mode : null });
  }

  /**
   * A message typed in the box: in Auto, in the mode picked for it (autoPick);
   * otherwise in the chat's mode. While a reply is at work, one for another
   * mode waits for it (so the reply keeps what its mode allowed), and one
   * sent into it ("send now") goes in its mode.
   */
  async sendTyped(text: string, { delivery = 'queue' as Delivery } = {}): Promise<boolean> {
    const a = this.state.agent;
    if (!a.auto || (a.running && delivery === 'steer')) return this.send(text, { delivery });
    const { mode, why } = this.autoPick(text);
    if (a.running && mode !== a.mode) {
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: `Your message waits for this reply, then goes in ${modeConfig(mode).label} mode.` });
      while (this.state.agent.running) await this.untilIdle();
      if (!this.state.agent.auto) return this.send(text);
    }
    if (!(await this.enterMode(mode))) return false;
    this.setAgent({ autoFor: null });
    return this.send(text, { delivery, picked: why });
  }

  // ---- what the modes run on: the usual setup, and a pinned mode's own (mode-setups.ts) -----

  private setupTimer: number | undefined;
  private setupWaiting: (() => void)[] = [];
  private setupChain: Promise<void> = Promise.resolve();

  /** Every window's (another may have changed one since this one started). */
  private readSetups(): Setups {
    const old = readJson(OLD_SETUPS_KEY);
    if (old !== null) {
      // Once: Write's last setup is the usual one, and no mode is pinned.
      const usual = fromModeSetups(old).usual;
      if (usual && !readSetup(readJson(USUAL_SETUP_KEY))) writeJson(USUAL_SETUP_KEY, usual);
      try {
        localStorage.removeItem(OLD_SETUPS_KEY);
      } catch {}
    }
    return { usual: readSetup(readJson(USUAL_SETUP_KEY)), pins: readModeSetups(readJson(MODE_PINS_KEY)) };
  }

  /** What `mode` runs on: its own if it's pinned, else the usual one; in Auto, the usual one whatever it picks. */
  private setupFor(mode: AgentMode): ModeSetup | undefined {
    const setups = this.readSetups();
    return this.state.agent.auto ? (setups.usual ?? undefined) : setupOf(setups, mode);
  }

  /** Whose setup `mode` runs on: its own (pinned), or the usual one (null), as Auto's always is. */
  private ownerOf(mode: AgentMode): AgentMode | null {
    return !this.state.agent.auto && this.readSetups().pins[mode] ? mode : null;
  }

  /** `mode` runs on what's in use now: it's the mode shown, or neither is pinned. */
  setupInUse(mode: AgentMode): boolean {
    return this.ownerOf(mode) === this.ownerOf(this.state.agent.mode);
  }

  /** Kept as `owner`'s (a pinned mode's own, or null: the usual one); a pin given null is taken out. */
  private saveSetup(owner: AgentMode | null, setup: ModeSetup | null) {
    if (owner) {
      const { [owner]: _, ...pins } = this.readSetups().pins;
      writeJson(MODE_PINS_KEY, setup ? { ...pins, [owner]: setup } : pins);
    } else if (setup) writeJson(USUAL_SETUP_KEY, setup);
    this.setAgent({ setups: this.readSetups() });
  }

  /** What's in use now, with the names the menus show it by; null while an assistant is still starting. */
  private setupNow(): ModeSetup | null {
    const a = this.state.agent;
    if (a.status !== 'ready' || !a.model || this.agentKind !== this.state.settings.assistant) return null;
    const model = a.model;
    const effort = a.efforts.find((o) => o.value === a.effort);
    return {
      assistant: this.state.settings.assistant,
      model,
      effort: a.effort,
      modelName: a.models.find((m) => m.providerID === model.providerID && m.id === model.id)?.name ?? model.id,
      ...(effort ? { effortName: effort.name } : {}),
    };
  }

  /** What's in use now, as the mode's (the author chose it there): its own if it's pinned, else the usual one. */
  private rememberSetup(mode = this.state.agent.mode) {
    const setup = this.setupNow();
    if (setup) this.saveSetup(this.ownerOf(mode), setup);
  }

  /** Nothing kept yet for `mode` (or an assistant chosen without a model): what's in use. */
  private keepSetup(mode: AgentMode) {
    const setup = this.setupFor(mode);
    if (!setup || (!setup.model && setup.assistant === this.state.settings.assistant)) this.rememberSetup(mode);
  }

  /**
   * Pin `mode` to its own assistant, model and effort (the message box's pin,
   * the selection card's menu, /pin): what it runs on now, which it then keeps
   * whatever the other modes run on. Unpinned, it runs on the usual ones again,
   * at once if it's the mode shown. False if there's nothing to pin it to yet.
   */
  async pinMode(mode: AgentMode, pin: boolean): Promise<boolean> {
    if (!!this.readSetups().pins[mode] === pin) return true;
    if (pin) {
      const setup = (this.setupInUse(mode) ? this.setupNow() : null) ?? this.setupFor(mode) ?? this.setupNow();
      if (!setup) return false;
      this.saveSetup(mode, setup);
      return true;
    }
    this.saveSetup(mode, null);
    // Not under a reply at work: a model switched mid-turn could stop it.
    if (mode !== this.state.agent.mode) return true;
    await this.untilIdle();
    if (mode === this.state.agent.mode) await this.settleSetup(0);
    return true;
  }

  /**
   * The selection card's menu: what a request in `mode` runs on, changed there.
   * In use now, it's as the message box's menus (from the next message on);
   * else it's kept, for the mode's own or the usual one, until a request goes.
   */
  async chooseSetup(mode: AgentMode, choice: { assistant: AssistantId } | { model: ModelInfo } | { effort: EffortOption }) {
    if (this.setupInUse(mode)) {
      if ('assistant' in choice) this.switchAssistant(choice.assistant);
      else if ('model' in choice) await this.selectModel({ providerID: choice.model.providerID, id: choice.model.id });
      else await this.selectEffort(choice.effort.value);
      return;
    }
    const was = this.setupFor(mode) ?? { assistant: this.state.settings.assistant, model: null, effort: null };
    let next: ModeSetup;
    if ('assistant' in choice) next = { assistant: choice.assistant, model: null, effort: null };
    else if ('model' in choice) {
      const { providerID, id, name } = choice.model;
      // Levels differ between models: the effort stays unless this one is known not to have it (then the one kept for the model).
      const levels = this.effortsOf(was.assistant, choice.model);
      const keeps = !!was.effort && (!levels || levels.some((o) => o.value === was.effort));
      next = { assistant: was.assistant, model: { providerID, id }, modelName: name, effort: keeps ? was.effort : null, ...(keeps && was.effortName ? { effortName: was.effortName } : {}) };
    } else next = { ...was, effort: choice.effort.value, effortName: choice.effort.name };
    this.saveSetup(this.ownerOf(mode), next);
  }

  /** An assistant's models, for the selection card's menu: the running one's, else as it last listed them here. */
  modelsOf(assistant: AssistantId): ModelInfo[] {
    if (assistant === this.agentKind && this.state.agent.models.length) return this.state.agent.models;
    return readJson<Partial<Record<AssistantId, ModelInfo[]>>>(MODEL_LISTS_KEY)?.[assistant] ?? [];
  }

  /** A model's levels of effort: the model in use's, else as last listed here (null: not known yet). */
  effortsOf(assistant: AssistantId, model: ModelRef): EffortOption[] | null {
    const a = this.state.agent;
    if (assistant === this.agentKind && a.model && effortKey(a.model) === effortKey(model)) return a.efforts;
    return readJson<Record<string, EffortOption[]>>(EFFORT_LISTS_KEY)?.[`${assistant}:${effortKey(model)}`] ?? null;
  }

  /** After a mode switch changed what's in use (not another assistant's: handOverTo says so): why, in the chat. */
  private saySetup(setup: ModeSetup) {
    const { mode, items } = this.state.agent;
    if (!items.some((it) => it.kind === 'user' || it.kind === 'assistant')) return;
    this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: `${this.setupWords(mode, setup)}.` });
  }

  /** "Figures mode is pinned to Codex · GPT-6 · High", or "Write mode, back to your usual Claude Code · Opus 5.5". */
  private setupWords(mode: AgentMode, setup: ModeSetup) {
    const label = modeConfig(mode).label;
    if (this.state.agent.auto) return `Auto, back to your usual ${setupLine(setup)}`;
    return this.ownerOf(mode) ? `${label} mode is pinned to ${setupLine(setup)}` : `${label} mode, back to your usual ${setupLine(setup)}`;
  }

  /** The mode's setup, once ⇧Tab rests on a mode: it passes through others on the way, each maybe another program to start. */
  private settleSetup(delay = SETUP_DELAY): Promise<void> {
    window.clearTimeout(this.setupTimer);
    return new Promise((resolve) => {
      this.setupWaiting.push(resolve);
      this.setupTimer = window.setTimeout(() => {
        this.setupTimer = undefined;
        const waiting = this.setupWaiting.splice(0);
        this.setupChain = this.setupChain
          .then(() => this.applyModeSetup())
          .catch((e) => console.warn('mode setup', e))
          .finally(() => waiting.forEach((w) => w()));
      }, delay);
    });
  }

  /** Before a message goes: the mode's setup now, if it's waiting. */
  private setupReady(): Promise<void> {
    return this.setupTimer !== undefined ? this.settleSetup(0) : this.setupChain;
  }

  /** The mode's assistant, model and effort: its own if it's pinned, else the usual ones (none kept yet: what's in use). */
  private async applyModeSetup() {
    const { mode } = this.state.agent;
    const setup = this.setupFor(mode);
    if (!setup) return this.keepSetup(mode);
    if (!this.state.workspace) return;
    if (setup.assistant !== this.state.settings.assistant) return this.handOverTo(setup.assistant);
    // Still starting: it takes the mode's model and effort when it's ready (loadModels).
    const { model, models, status } = this.state.agent;
    if (status !== 'ready') return;
    const before = this.setupNow();
    const want = setup.model;
    const listed = want && models.some((m) => m.supportsTools && m.providerID === want.providerID && m.id === want.id);
    if (want && listed && (want.providerID !== model?.providerID || want.id !== model?.id)) await this.selectModel(want, { remember: false });
    else await this.refreshEfforts();
    const after = this.setupNow();
    if (before && after && !sameSetup(before, after)) this.saySetup(after);
  }

  /** The turns after `after` (null: all of them) go with the next message: the chat came over from another assistant. */
  private handover: { after: string | null } | null = null;
  /** The conversation to open again once the assistant handed over to has started. */
  private resumeOnStart: string | null = null;
  /** The task to open once the assistant that has its chat has started (switchTask). */
  private openOnStart: string | null = null;
  /** The task shown (its chat as kept) when the book opened as it was left: its conversation opens again once the assistant has started. */
  private reopenOnStart: string | null = null;
  /** The task whose chat is shown just as it's kept, until its conversation opens: not kept again meanwhile. */
  private keptAsIs: string | null = null;

  /**
   * The task the chat showed when the book was last open, at once, as
   * Foreword kept it; its conversation with the assistant opens again once
   * that has started (startAgent). One whose chat only an assistant has opens
   * then.
   */
  private showKeptTask(taskId: string, kept: KeptChat | null) {
    if (!kept) {
      this.openOnStart = taskId;
      return;
    }
    this.reopenOnStart = taskId;
    this.keptAsIs = taskId;
    const record = this.taskRecord(taskId);
    const title = record?.title ? stockTitle(record.title) : record?.asked ? clip(record.asked, 60) : null;
    this.store.set((s) => ({ agent: { ...s.agent, taskId, sessionId: null, title, items: keptItems(kept.items), contextTokens: null, queued: [], running: false, activity: null, stopped: false } }));
  }

  /** A new chat (or another task shown): nothing to hand over. */
  private forgetHandover() {
    this.handover = null;
    this.resumeOnStart = null;
  }

  /** The shown task's record. */
  private taskRecord(taskId = this.state.agent.taskId): TaskRecord | undefined {
    return taskId ? this.taskRecords().find((r) => r.id === taskId) : undefined;
  }

  /**
   * The assistant running now has seen all of the shown task's chat (a turn
   * ended, or the author leaves it), unless what it was to be given hasn't
   * gone yet: what it hasn't seen goes with the message it next gets.
   */
  private noteSeen() {
    const { taskId, sessionId, items } = this.state.agent;
    const assistant = this.agentKind;
    if (!taskId || !sessionId || !assistant || this.handover) return;
    const seen = items.at(-1)?.id ?? null;
    this.updateTaskRecord(taskId, (r) => {
      const t = r.threads?.[assistant];
      return t?.sessionId === sessionId && t.seen !== seen ? { threads: { ...r.threads, [assistant]: { sessionId, seen } } } : {};
    });
  }

  /**
   * Another assistant takes the chat over, as another model would: a mode set
   * to it, or the author's switch (`why`). The task stays; that assistant's
   * own conversation in it opens again (or a new one starts once the author
   * writes), and the turns it hasn't seen go with the next message. Not while
   * a conversation is at work: switching would stop it.
   */
  private async handOverTo(next: AssistantId, why: 'mode' | 'switch' | 'tool' = 'mode') {
    const from = this.state.settings.assistant;
    const label = modeConfig(this.state.agent.mode).label;
    if (this.assistantBusy) {
      this.toast(`${label} is set to ${ASSISTANT_NAMES[next]}, but ${ASSISTANT_NAMES[from]} is at work, so ${label} stays with it this time.`);
      await this.modeToSession(null);
      return;
    }
    const a = this.state.agent;
    const turns = a.items.some((it) => it.kind === 'user' || it.kind === 'assistant');
    this.noteSeen();
    this.keepChat();
    const there = this.taskRecord()?.threads?.[next];
    this.handover = turns ? { after: there?.seen ?? null } : null;
    this.resumeOnStart = there?.sessionId ?? null;
    this.store.set((s) => ({ agent: { ...s.agent, sessionId: null, title: null, contextTokens: null, queued: [], activity: null, stopped: false } }));
    this.setAiReads([]);
    this.updateSettings({ assistant: next }, { restart: false });
    await this.restartAgent();
    const now = this.state.agent;
    if (!turns || why === 'tool' || this.state.settings.assistant !== next || now.status !== 'ready') return;
    const setup = this.setupNow() ?? this.setupFor(now.mode);
    const who = setup ? setupLine(setup) : ASSISTANT_NAMES[next];
    this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: `${why === 'mode' && setup ? this.setupWords(now.mode, setup) : `With ${who} now`}: ${this.carryOverWords()}.` });
  }

  /** What the assistant just handed over to has of the chat: "a new conversation, and the chat so far goes with your next message". */
  private carryOverWords() {
    const { sessionId, items } = this.state.agent;
    const told = this.handover && chatSoFar(items, this.handover.after) !== null;
    return `${sessionId ? 'back in its conversation' : 'a new conversation'}${told ? `, and ${sessionId ? 'what was said since' : 'the chat so far'} goes with your next message` : ''}`;
  }

  /** Started for a chat handed over to it: its conversation in the task, opened again (if it can't be, a new one gets all of the chat). */
  private async resumeCarried(agent: AgentAdapter) {
    const sessionId = this.resumeOnStart;
    this.resumeOnStart = null;
    if (!sessionId) return;
    try {
      const messages = await agent.sessionContext(sessionId);
      if (this.agent !== agent || this.state.agent.sessionId) return;
      const root = this.state.workspace?.root ?? '';
      const { taskId } = this.state.agent;
      this.setAgent({ sessionId, title: this.state.agent.tasks.find((t) => t.id === taskId)?.title ?? null, contextTokens: contextTokens(messages) });
      this.setAiReads(readsFromContext(messages, root));
      // The mode, its permissions and instructions, and its model and effort.
      const config = modeConfig(this.state.agent.mode);
      await agent.setPermissions(sessionId, this.state.settings.permissions, config.readOnly, this.authorRules(taskId)).catch(() => {});
      await this.applyInstructions(sessionId);
      if (!this.modeInstructions()) await agent.removeInstructions(sessionId, MODE_INSTRUCTIONS_KEY).catch(() => {});
      const { model } = this.state.agent;
      if (model) await agent.switchModel(sessionId, model).catch(() => {});
      await this.refreshEfforts();
    } catch (e) {
      console.warn('handover: the conversation did not open again', e);
      if (this.state.agent.items.some((it) => it.kind === 'user' || it.kind === 'assistant')) this.handover = { after: null };
    }
  }

  /**
   * A reply's offer of another mode (its ```mode block), as its two ways on:
   * never the mode the chat is in, nor one the author stayed out of when it was
   * offered earlier in this task.
   */
  private modeSuggestionIn(text: string): { modeSuggestion: ModeSuggestion } | Record<string, never> {
    const offer = modeOffer(text);
    const { mode, items } = this.state.agent;
    const declined = items.some((it) => it.kind === 'assistant' && it.modeSuggestion?.state === 'stayed' && it.modeSuggestion.mode === offer?.mode);
    return offer && offer.mode !== mode && !declined ? { modeSuggestion: { ...offer, from: mode, state: 'pending' } } : {};
  }

  /**
   * One of the two ways on that the assistant offered: `go` to its mode, or
   * staying in the one it was in. Sent as the author's next message, in the
   * assistant's own words, so it knows which it was.
   */
  async takeModeSuggestion(itemId: string, go: boolean) {
    const item = this.state.agent.items.find((it) => it.id === itemId);
    const s = item?.kind === 'assistant' ? item.modeSuggestion : undefined;
    if (!s || s.state !== 'pending' || this.state.agent.running) return;
    if (!(await this.enterMode(go ? s.mode : s.from))) return;
    this.updateItem(itemId, (it) => (it.kind === 'assistant' && it.modeSuggestion ? { ...it, modeSuggestion: { ...it.modeSuggestion, state: go ? 'switched' : 'stayed' } } : it));
    await this.send(modeChoiceMessage(s, go));
  }

  /**
   * The mode's reminder of how to reply, to go with a message (Ask's answer
   * card, how many options); in Auto, which mode the message is in, too. Then
   * how to talk with the author, when that isn't Foreword's usual.
   */
  private modeReminder(mode: AgentMode): MessageContext[] {
    const own = mode === 'options' ? optionsReminder(this.state.settings.optionCount) : modeConfig(mode).reminder;
    const reminder = this.state.agent.auto ? autoReminder(mode, own) : own;
    const style = agentStyleReminder(this.state.settings.agentStyle, this.agentStyleText);
    return [...(reminder ? [{ reminder }] : []), ...(style ? [{ reminder: style }] : [])];
  }

  /**
   * A direction from Discuss, taken on: made in Write mode, or as versions to
   * pick from in Options mode (for the place it names; else the selected
   * passage, or the one the last options were about). A reply running in
   * another mode finishes first.
   */
  async takeDirection(d: Direction, to: 'write' | 'options') {
    if (to === 'options') return this.sendForOptions(directionOptionsPrompt(d, this.state.settings.optionCount), null);
    if (this.state.agent.mode !== 'write') await this.untilIdle();
    if (await this.enterMode('write')) await this.send(directionWritePrompt(d));
  }

  /** The mode a direction was taken to, in the messages after it (`after`), if it was. */
  directionTaken(d: Direction, after: readonly ChatItem[]): AgentMode | null {
    const write = directionWritePrompt(d);
    for (const it of after) {
      if (it.kind !== 'user') continue;
      if (it.text === write) return 'write';
      const a = stockAction(it.text);
      if (a?.mode === 'options' && a.rows?.[0]?.label === `${d.name.trim()}:` && a.rows[0].text === d.what.trim()) return 'options';
    }
    return null;
  }

  /** "Write it" (Discuss): back to Write mode, to make what was agreed. */
  async carryOut() {
    const carry = modeConfig(this.state.agent.mode).carryOut;
    if (!carry) return;
    if (await this.enterMode('write')) await this.send(carry.prompt);
  }

  // ---- Ask mode's answer card (ask-answer.ts) -----------------------------------------------

  /** A question sent from an answer card (Ask next, Not quite?, Answer that instead), in its mode: Ask unless it says. */
  async askNext(text: string, mode: AgentMode | null = null) {
    if (this.state.agent.running || !text.trim()) return;
    const to = mode ?? 'ask';
    if (await this.enterMode(to)) await this.send(text);
  }

  /** "Not quite?" and "Answer that instead": the question as the author meant it, answered again. */
  askAgain(question: string) {
    return this.askNext(meantMessage(question));
  }

  /** Change `index` of an answer, as the reply wrote it, the book file its `at` names, and what it took out once made (if that's all it did). */
  private answerChange(itemId: string, index: number): { change: AnswerChange; ref: SourceRef | null; removed?: Removal } | null {
    const item = this.state.agent.items.find((i) => i.id === itemId);
    if (item?.kind !== 'assistant') return null;
    const change = answerOf([item.text])?.changes[index];
    if (!change?.complete) return null;
    const ws = this.state.workspace;
    return { change, ref: ws && change.at ? refNamed(bookFiles(ws.files, ws.root), change.at) : null, removed: item.removed?.[index] };
  }

  /**
   * An answer's change made in the editor, at its words' `range` (the caller
   * sets the undo stops): where its new words are, and for one that only
   * takes words out, what it took. Whole lines go with their line break, and
   * a blank line they'd leave doubled.
   */
  private editAnswerChange(editor: monaco.editor.IStandaloneCodeEditor, model: monaco.editor.ITextModel, range: monaco.Range, replace: string): { range: monaco.Range; removed?: Removal } {
    let at = range;
    if (!replace && at.startColumn === 1 && at.endColumn === model.getLineMaxColumn(at.endLineNumber)) {
      const { from, to } = removalLines(model.getLinesContent(), at.startLineNumber, at.endLineNumber);
      const n = model.getLineCount();
      at =
        to < n
          ? new monaco.Range(from, 1, to + 1, 1)
          : from > 1
            ? new monaco.Range(from - 1, model.getLineMaxColumn(from - 1), to, model.getLineMaxColumn(to))
            : new monaco.Range(from, 1, to, model.getLineMaxColumn(to));
    }
    const lf = monaco.editor.EndOfLinePreference.LF;
    const start = at.getStartPosition();
    const offset = (p: monaco.IPosition, by: number) => model.getPositionAt(model.getOffsetAt(p) + by);
    const removed = replace
      ? undefined
      : {
          text: model.getValueInRange(at, lf),
          before: model.getValueInRange(monaco.Range.fromPositions(offset(start, -40), start), lf),
          after: model.getValueInRange(monaco.Range.fromPositions(at.getEndPosition(), offset(at.getEndPosition(), 40)), lf),
        };
    editor.executeEdits('ask-change', [{ range: at, text: replace, forceMoveMarkers: true }]);
    return { range: monaco.Range.fromPositions(start, endOf(start, replace)), removed };
  }

  /** Where a cut's words were: between the text that was either side of them, if that's in the file once. */
  private removalAt(model: monaco.editor.ITextModel, cut: Removal): monaco.Position | null {
    if (!cut.before && !cut.after) return model.getValueLength() ? null : new monaco.Position(1, 1);
    const found = model.findMatches(cut.before + cut.after, false, false, true, null, false, 2);
    return found.length === 1 ? endOf(found[0].range.getStartPosition(), cut.before) : null;
  }

  /**
   * Where a change's words are in its file, opened in the editor: the one
   * place they are, or the one nearest the line it names (a few lines off is
   * fine; the assistant counts loosely). Null if they aren't there.
   */
  private async changeRange(ref: SourceRef, change: AnswerChange): Promise<monaco.Range | null> {
    await this.openFile(ref.path).catch(() => {});
    const model = this.editor?.getModel();
    if (!model || this.state.active !== ref.path || model !== this.docs?.get(ref.path)?.model) return null;
    const unquoted = change.find.trim().replace(/^["“'`](.*)["”'`]$/s, '$1');
    for (const words of [...new Set([change.find, change.find.trim(), unquoted])]) {
      if (!words) continue;
      const found = model.findMatches(words, false, false, true, null, false);
      if (found.length === 1) return found[0].range;
      if (found.length > 1 && ref.line) {
        const near = found.map((f) => ({ f, d: Math.abs(f.range.startLineNumber - ref.line!) })).sort((a, b) => a.d - b.d);
        if (near[0].d <= 60 && (near.length < 2 || near[1].d > near[0].d)) return near[0].f.range;
      }
    }
    return null;
  }

  /**
   * "Make this change" on an answer card: made in the editor, as Options puts
   * an option in (an ordinary edit: ⌘Z takes it back, and it's saved with
   * the file). When its words can't be found there (changed since, or
   * misquoted), Write mode makes it instead.
   */
  async applyAnswerChange(itemId: string, index: number) {
    if (this.state.agent.running) return;
    const found = this.answerChange(itemId, index);
    if (!found) return;
    const { change, ref } = found;
    const made = (how: 'here' | 'write' | null, removed?: Removal) =>
      this.updateItem(itemId, (it) => {
        if (it.kind !== 'assistant') return it;
        const m = { ...it.made };
        if (how) m[index] = how;
        else delete m[index];
        return { ...it, made: m, ...(removed && { removed: { ...it.removed, [index]: removed } }) };
      });
    const range = ref ? await this.changeRange(ref, change) : null;
    const editor = this.editor;
    const model = editor?.getModel();
    if (!range || !editor || !model) {
      if (!(await this.enterMode('write'))) return;
      made('write');
      await this.send(changePrompt(change));
      return;
    }
    editor.pushUndoStop();
    const done = this.editAnswerChange(editor, model, range, change.replace);
    editor.pushUndoStop();
    this.showWords(done.range);
    made('here', done.removed);
    this.toast(change.replace ? 'Changed (⌘Z to undo).' : 'Taken out (⌘Z to undo).');
  }

  /**
   * "Make all changes" on an answer card: each change not made yet, in the
   * editor as Make this change makes it, in the order they come. A file's
   * changes are one step for ⌘Z. The ones whose words can't be found there
   * go to Write mode together, in one message.
   */
  async applyAllAnswerChanges(itemId: string) {
    if (this.state.agent.running) return;
    const item = this.state.agent.items.find((i) => i.id === itemId);
    if (item?.kind !== 'assistant') return;
    const all = answerOf([item.text])?.changes ?? [];
    const todo = all.flatMap((c, i) => {
      const found = c.complete && !item.made?.[i] ? this.answerChange(itemId, i) : null;
      return found ? [{ i, ...found }] : [];
    });
    if (!todo.length) return;
    const made: Record<number, 'here' | 'write'> = {};
    const removed: Record<number, Removal> = {};
    const elsewhere: typeof todo = [];
    // The last one made, selected at the end (nothing is changed in its file after it).
    let last: { path: string; range: monaco.Range } | null = null;
    // A file at a time (it opens once); each change's words looked for after the one before is in.
    const paths = [...new Set(todo.flatMap((t) => (t.ref ? [t.ref.path] : [])))];
    for (const path of paths) {
      let open = false;
      for (const t of todo.filter((x) => x.ref?.path === path)) {
        const range = await this.changeRange(t.ref!, t.change);
        const editor = this.editor;
        const model = editor?.getModel();
        if (!range || !editor || !model) {
          elsewhere.push(t);
          continue;
        }
        if (!open) editor.pushUndoStop();
        open = true;
        const done = this.editAnswerChange(editor, model, range, t.change.replace);
        last = { path, range: done.range };
        made[t.i] = 'here';
        if (done.removed) removed[t.i] = done.removed;
      }
      if (open) this.editor?.pushUndoStop();
    }
    elsewhere.push(...todo.filter((t) => !t.ref));
    let write = false;
    if (elsewhere.length) {
      write = await this.enterMode('write');
      if (write) for (const t of elsewhere) made[t.i] = 'write';
    }
    this.updateItem(itemId, (it) => (it.kind === 'assistant' ? { ...it, made: { ...it.made, ...made }, removed: { ...it.removed, ...removed } } : it));
    if (last) {
      await this.openFile(last.path);
      if (this.state.active === last.path) this.showWords(last.range);
    }
    const here = Object.values(made).filter((m) => m === 'here').length;
    if (here) this.toast(`${here === 1 ? 'Changed' : `Made ${here} changes`} (⌘Z to undo).${write ? ` Write mode makes the other ${elsewhere.length === 1 ? 'one' : elsewhere.length}.` : ''}`);
    if (write) await this.send(changesPrompt(elsewhere.map((t) => t.change)));
  }

  /** An answer's change made in the editor, taken back from its card (⌘Z brings it back). */
  async undoAnswerChange(itemId: string, index: number) {
    const found = this.answerChange(itemId, index);
    if (!found?.ref) return;
    const { change, ref } = found;
    if (!(await (change.replace ? this.undoEdit(ref.path, change.find, change.replace) : this.undoRemoval(ref.path, found.removed)))) return;
    this.updateItem(itemId, (it) => {
      if (it.kind !== 'assistant') return it;
      const m = { ...it.made };
      const r = { ...it.removed };
      delete m[index];
      delete r[index];
      return { ...it, made: m, removed: r };
    });
  }

  /** An answer's cut, taken back from its card: its words put back where they were (⌘Z takes them out again). Whether it could. */
  private async undoRemoval(path: string, cut: Removal | undefined): Promise<boolean> {
    await this.openFile(path);
    const editor = this.editor;
    const model = editor?.getModel();
    if (!editor || !model || this.state.active !== path) return false;
    const at = cut && this.removalAt(model, cut);
    if (!cut || !at) {
      this.toast('The text around it has changed since: undo it with ⌘Z, or in History.', 'error');
      return false;
    }
    editor.pushUndoStop();
    editor.executeEdits('undo-ask-change', [{ range: monaco.Range.fromPositions(at), text: cut.text, forceMoveMarkers: true }]);
    editor.pushUndoStop();
    this.showWords(monaco.Range.fromPositions(at, endOf(at, cut.text)));
    this.toast('Put back (⌘Z to take it out again).');
    return true;
  }

  /** An answer's change made in the editor: its new words selected, or for a cut, the cursor where its words were. */
  async showAnswerChange(itemId: string, index: number) {
    const found = this.answerChange(itemId, index);
    if (!found?.ref) return;
    if (found.change.replace) return this.showEdit(found.ref.path, found.change.replace);
    await this.openFile(found.ref.path);
    const model = this.editor?.getModel();
    if (!model || this.state.active !== found.ref.path) return;
    const at = found.removed && this.removalAt(model, found.removed);
    if (at) this.showWords(monaco.Range.fromPositions(at));
    else this.toast('The text around it has changed since.');
  }

  newSession() {
    this.reopenOnStart = null;
    this.leaveTask();
    this.store.set((s) => ({ agent: { ...s.agent, taskId: null, sessionId: null, title: null, items: [], contextTokens: null, queued: [], running: false, activity: null, stopped: false } }));
    this.setAiReads([]);
    void this.refreshEfforts();
  }

  /** New task (the button, ⌘T, /new, Done): a blank conversation, its message box focused to type in. */
  newTask() {
    this.newSession();
    this.events.emit('show-agent-pane');
    this.events.emit('focus-composer');
  }

  // ---- several conversations at once ----------------------------------------------------

  private backgroundPoll: number | undefined;
  /** The message that started each conversation's current turn (History labels its version with it). */
  private turnMessages = new Map<string, string>();

  private setBackground(sessionId: string, task: BackgroundTask | null) {
    this.store.set((s) => {
      const background = { ...s.agent.background };
      if (task) background[sessionId] = task;
      else delete background[sessionId];
      return { agent: { ...s.agent, background } };
    });
  }

  /** Leaving the shown task: its chat kept as it is, and a conversation still at work carries on in the background. */
  private leaveTask() {
    this.keepChat();
    this.noteSeen();
    this.stashCurrent();
    this.forgetHandover();
  }

  /** Leaving the shown conversation: if it's at work or waiting on the author, it's tracked in the background. */
  private stashCurrent() {
    const a = this.state.agent;
    if (!a.sessionId) return;
    const attention = a.items.some((i) => i.kind === 'question' && i.state === 'pending')
      ? 'question'
      : a.items.some((i) => i.kind === 'permission' && i.state === 'pending')
        ? 'permission'
        : null;
    if (!a.running && !attention) return;
    this.turnMessages.set(a.sessionId, this.turnMessage);
    if (a.running) this.awayOptions.set(a.sessionId, this.optionsTurn);
    this.setBackground(a.sessionId, { running: a.running, attention, unread: false, label: activityText(a.activity), since: a.activity?.since ?? Date.now() });
  }

  /** The task an assistant's conversation is part of (its id, for one from before tasks could change assistant). */
  private taskOf(sessionId: string): string {
    const a = this.state.agent;
    if (sessionId === a.sessionId && a.taskId) return a.taskId;
    return a.tasks.find((t) => t.sessionId === sessionId)?.id ?? this.taskRecords().find((r) => Object.values(r.threads ?? {}).some((t) => t?.sessionId === sessionId))?.id ?? sessionId;
  }

  /** A task's title; until its assistant has named it, its first words. */
  private taskTitle(taskId: string) {
    const a = this.state.agent;
    const task = a.tasks.find((t) => t.id === taskId);
    const title = taskId === a.taskId ? (a.title ?? task?.title) : task?.title;
    if (title && title !== 'Untitled task') return title;
    const message = taskId === a.taskId ? this.turnMessage : task?.sessionId ? this.turnMessages.get(task.sessionId) : undefined;
    const first = (message ?? '').replace(/\s+/g, ' ').trim();
    return first ? (first.length > 48 ? `${first.slice(0, 47)}…` : first) : 'A task';
  }

  /** Events of a conversation that isn't shown: its status in the task list, and a note when it needs the author or ends. */
  private backgroundEvent(e: AgentEvent) {
    if (!('sessionId' in e) || !e.sessionId) return;
    const sessionId = e.sessionId;
    const bg = this.state.agent.background[sessionId];
    // Only this book's known conversations.
    if (!bg && !this.state.agent.tasks.some((t) => t.sessionId === sessionId)) return;
    const base: BackgroundTask = bg ?? { running: false, attention: null, unread: false, label: '', since: Date.now() };
    const set = (patch: Partial<BackgroundTask>) => this.setBackground(sessionId, { ...base, ...patch });
    const taskId = this.taskOf(sessionId);
    const show = { label: 'Show', run: () => void this.switchTask(taskId) };
    switch (e.type) {
      case 'turn-started':
        if (!base.running) set({ running: true, unread: false, since: Date.now(), label: 'Thinking…', failed: undefined });
        break;
      case 'step-started':
      case 'reasoning-delta':
        if (base.label !== 'Thinking…') set({ label: 'Thinking…' });
        break;
      case 'text-delta':
        if (base.label !== 'Writing…') set({ label: 'Writing…' });
        break;
      case 'text-ended':
        // Questions in a reply: they wait for the author once the turn ends.
        if (splitQuestions(e.text).fields) {
          set({ attention: 'question' });
          this.toast(`“${this.taskTitle(taskId)}” needs you: it has a question.`, 'info', [show]);
        }
        break;
      case 'retry-scheduled':
        set({ label: 'The model is busy, trying again' });
        break;
      case 'tool-started':
        this.toolCalls.set(e.callId, { name: e.name });
        set({ label: toolActivity(e.name, undefined, this.state.names) });
        break;
      case 'tool-called': {
        const name = this.toolCalls.get(e.callId)?.name ?? '';
        set({ label: toolActivity(name, e.input, this.state.names) });
        break;
      }
      case 'tool-succeeded':
      case 'tool-failed':
        this.toolCalls.delete(e.callId);
        break;
      case 'permission-asked':
      case 'form-asked': {
        const attention = e.type === 'form-asked' ? 'question' : 'permission';
        set({ attention });
        this.toast(`“${this.taskTitle(taskId)}” needs you: ${attention === 'question' ? 'it has a question' : 'it asks for permission'}.`, 'info', [show]);
        break;
      }
      case 'permission-replied':
      case 'form-settled':
        if (base.attention) set({ attention: null });
        break;
      case 'session-renamed':
        void this.loadTasks();
        break;
      case 'turn-finished':
        this.backgroundFinished(sessionId, e.outcome === 'failed' ? (e.error ?? 'it stopped with an error') : undefined);
        break;
    }
  }

  /** A background conversation's turn ended: its changes become a History version, and the author hears of it. */
  private backgroundFinished(sessionId: string, failed?: string) {
    const bg = this.state.agent.background[sessionId];
    if (!bg?.running) return;
    this.setBackground(sessionId, { ...bg, running: false, unread: true, label: failed ? `Stopped: ${failed}` : 'Finished', failed });
    this.turnEnds();
    const taskId = this.taskOf(sessionId);
    const title = this.taskTitle(taskId);
    this.updateTaskRecord(taskId, { updated: Date.now() });
    void this.history.afterAgent(this.turnMessages.get(sessionId) || title).then((turn) => {
      this.recordTurn(taskId, turn);
      return this.refreshAiEdits();
    });
    if (this.reviewTurn?.sessionId === sessionId) void this.afterReviewTurn(sessionId);
    void this.loadTasks();
    this.toast(failed ? `“${title}” stopped: ${failed}` : `“${title}” is done.`, failed ? 'error' : 'info', [{ label: 'Show', run: () => void this.switchTask(taskId) }]);
  }

  /** Turns can end without an event (a rejected permission): check the running background ones now and then. */
  private async pollBackground() {
    const running = Object.entries(this.state.agent.background).filter(([, b]) => b.running);
    if (!running.length || !this.agent) return;
    const active = await this.agent.activeSessions().catch(() => null);
    if (!active) return;
    for (const [sessionId] of running) if (!active.has(sessionId)) this.backgroundFinished(sessionId);
  }

  // ---- tasks (conversations) ----------------------------------------------------------

  private chatTimer: number | undefined;

  /** The shown task's chat, kept as it is now (tasks.rs): whichever assistant runs, the task opens from it. */
  private keepChat() {
    window.clearTimeout(this.chatTimer);
    this.chatTimer = undefined;
    const { taskId, items, running } = this.state.agent;
    const key = this.tasksKey();
    // Shown as it's kept (showKeptTask): kept as it is, with whether a turn was going then.
    if (!taskId || taskId === this.keptAsIs || !this.state.workspace || !items.some((it) => it.kind === 'user')) return;
    ipc.taskChatWrite(taskId, JSON.stringify({ items, running })).then(
      () => {
        if (this.tasksKey() === key && !this.taskRecord(taskId)?.kept) this.updateTaskRecord(taskId, { kept: true });
      },
      (e) => console.warn('tasks: keeping the chat', e),
    );
  }

  private tasksKey() {
    return `studio.tasks:${this.state.workspace?.root ?? ''}`;
  }

  private taskRecords(): TaskRecord[] {
    const book = this.bookStore;
    return book && book.root === this.state.workspace?.root ? book.tasks : readTaskRecords(readJson(this.tasksKey()));
  }

  /** What's remembered of the book's tasks: in its file (book-state.ts), and in the page's storage, where an older Foreword looks. */
  private keepTaskRecords(records: TaskRecord[]) {
    writeJson(this.tasksKey(), records);
    const book = this.bookStore;
    if (book && book.root === this.state.workspace?.root) book.setTasks(records);
  }

  /** Change what's remembered of a task, keeping the rest, in the list as well. */
  private updateTaskRecord(taskId: string, patch: Partial<TaskRecord> | ((r: TaskRecord) => Partial<TaskRecord>)) {
    const records = this.taskRecords();
    const old: TaskRecord = records.find((r) => r.id === taskId) ?? { id: taskId, status: 'open' };
    const change = typeof patch === 'function' ? patch(old) : patch;
    if (!Object.keys(change).length) return;
    const next: TaskRecord = { ...old, ...change, id: taskId };
    this.keepTaskRecords([...records.filter((r) => r.id !== taskId), next].slice(-TASK_RECORDS));
    const assistant = this.state.settings.assistant;
    this.setAgent((a) => ({ tasks: a.tasks.map((t) => (t.id === taskId ? { ...t, ...next, title: t.title, updated: next.updated ?? t.updated, sessionId: next.threads?.[assistant]?.sessionId ?? t.sessionId } : t)) }));
  }

  private setTaskRecord(taskId: string, status: TaskRecord['status']) {
    this.updateTaskRecord(taskId, { status, doneAt: status === 'done' ? Date.now() : undefined });
  }

  /** What a turn's version changed, added to its task's files (for the Tasks view). */
  private async noteTaskChanges(taskId: string, version: string) {
    try {
      const changes = await ipc.historyChanges(null, version);
      if (!changes.length) return;
      this.updateTaskRecord(taskId, (r) => {
        const files = { ...r.files };
        for (const c of changes) files[c.path] = { added: (files[c.path]?.added ?? 0) + (c.added ?? 0), deleted: (files[c.path]?.deleted ?? 0) + (c.deleted ?? 0), version };
        return { files };
      });
    } catch (e) {
      console.warn('tasks: changes', e);
    }
  }

  /**
   * The book's tasks (tasks.ts): every one this Mac keeps, whichever
   * assistant it was with, and the running assistant's own conversations,
   * which it lists.
   */
  async loadTasks() {
    const root = this.state.workspace?.root;
    if (!root) return;
    const assistant = this.state.settings.assistant;
    const agent = this.agent;
    let listed: ListedConversation[] | null = null;
    if (agent && this.agentKind === assistant && this.state.agent.status === 'ready') {
      try {
        listed = await agent.listSessions(TASK_LIMIT);
      } catch (e) {
        console.warn('tasks: list failed', e);
      }
    }
    // Another book or assistant meanwhile: its own list says.
    if (this.state.workspace?.root !== root || this.state.settings.assistant !== assistant) return;
    const { records, tasks, changed } = mergeTasks(this.taskRecords(), listed, assistant);
    if (changed) this.keepTaskRecords(records.slice(-TASK_RECORDS));
    this.setAgent({ tasks: tasks.slice(0, TASK_LIMIT).map((t) => ({ ...t, title: t.title ? stockTitle(t.title) : t.asked ? clip(t.asked, 60) : 'Untitled task' })) });
  }

  /** A task from the Tasks view: shown in the assistant pane (brought back if hidden). */
  async openTask(taskId: string) {
    this.events.emit('show-agent-pane');
    await this.switchTask(taskId);
  }

  /** What a task changed in a file: its latest version's change there, side by side (as a file under a version in History). */
  async showTaskChange(versionId: string, path: string) {
    const version = this.state.history.versions.find((v) => v.id === versionId) ?? (await ipc.historyList(300).catch(() => [])).find((v) => v.id === versionId);
    if (!version) return this.toast('That change is too far back in History to show here.', 'error');
    await this.history.showDiff(version, path);
  }

  /** A task's conversation at work, shown or in the background. */
  private taskRunning(taskId: string) {
    const a = this.state.agent;
    if (taskId === a.taskId && a.running) return true;
    const sessionId = a.tasks.find((t) => t.id === taskId)?.sessionId;
    return !!sessionId && !!a.background[sessionId]?.running;
  }

  /** Several tasks done at once (the Tasks view's selection, or its tidy-up): one named version for them all. */
  async markTasksDone(taskIds: string[]) {
    const ids = taskIds.filter((id) => !this.taskRunning(id));
    if (!ids.length) return;
    if (ids.length === 1) return this.markTaskDone(ids[0]);
    const titles = ids.map((id) => this.taskTitle(id));
    const shown = ids.includes(this.state.agent.taskId ?? '');
    if (shown) {
      const failures = (await this.docs?.saveAll()) ?? [];
      if (failures.length) return this.toast(`Not marked done: couldn't save ${failures.map((f) => `${f.path} (${errorMessage(f.error)})`).join(', ')}`, 'error');
    }
    for (const id of ids) this.setTaskRecord(id, 'done');
    await this.history.saveNamed(`Tasks done: ${titles.slice(0, 2).join('; ')}${titles.length > 2 ? ` and ${titles.length - 2} more` : ''}`).catch(() => {});
    // As Done on the shown one: the next task is a new one.
    if (shown) this.newTask();
    await this.loadTasks();
    this.toast(`${ids.length} tasks marked done.`, 'info', [{ label: 'Undo', run: () => ids.forEach((id) => this.reopenTask(id)) }]);
  }

  /**
   * Open another task: its chat as Foreword kept it, and its conversation with
   * the assistant running now, opened again. With none (it was with another
   * assistant), the next message starts one and takes the chat so far, as when
   * the chat goes over to another assistant. One at work carries on in the
   * background. A task from before Foreword kept chats opens with the
   * assistant that has it. `again`: the task shown (as kept, when the book
   * opened as it was left), with its conversation now.
   */
  async switchTask(taskId: string, { again = false } = {}) {
    const agent = this.agent;
    const assistant = this.agentKind;
    if (!agent || !assistant || (taskId === this.state.agent.taskId && !again)) return;
    if (!again) this.reopenOnStart = null;
    const record = this.taskRecord(taskId);
    // From before tasks could change assistant: its id is this assistant's conversation.
    const thread = record?.threads ? record.threads[assistant] : { sessionId: taskId, seen: null };
    try {
      const kept = readKeptChat(await ipc.taskChatRead(taskId).catch(() => null));
      let sessionId = thread?.sessionId ?? null;
      let messages: any[] = [];
      if (sessionId) {
        try {
          messages = await agent.sessionContext(sessionId);
        } catch (e) {
          // It can't be opened again: a new one gets all of the chat.
          if (!kept) throw e;
          console.warn('tasks: the conversation did not open again', e);
          sessionId = null;
        }
      }
      if (this.agent !== agent) return;
      if (!kept && !sessionId) {
        const owner = record?.assistant;
        if (owner && owner !== assistant) return this.openWith(owner, taskId);
        return this.toast(`Couldn't open that task: ${ASSISTANT_NAMES[assistant]} doesn't have it.`, 'error');
      }
      const [active, permissions] = sessionId ? await Promise.all([agent.activeSessions().catch(() => new Set<string>()), agent.pendingPermissions(sessionId).catch(() => [])]) : [new Set<string>(), []];
      if (this.agent !== agent) return;
      this.leaveTask();
      this.keptAsIs = null;
      const task = this.state.agent.tasks.find((t) => t.id === taskId);
      const root = this.state.workspace?.root ?? '';
      // This assistant had its latest turn: its own record of it, if that went on after the chat was kept.
      const latest = !record?.assistant || record.assistant === assistant;
      const theirs = itemsFromContext(messages, root);
      // Kept while a turn was going: that turn as its assistant has it now.
      const merged = !!kept?.running && !!sessionId && latest;
      const items: ChatItem[] = kept ? keptItems(merged ? withLatestTurn(kept.items, theirs) : kept.items) : theirs;
      // An Options turn: its replies written out of sight are option cards too, about the turn's passage.
      const away = sessionId ? this.awayOptions.get(sessionId) : undefined;
      if (sessionId) this.awayOptions.delete(sessionId);
      const optionsTurn = merged ? (away !== undefined ? away : this.optionsTurnIn(items)) : null;
      if (optionsTurn) {
        const last = items.map((it) => it.kind).lastIndexOf('user');
        for (let i = last + 1; i < items.length; i++) {
          const it = items[i];
          if (it.kind === 'assistant' && !it.options) items[i] = { ...it, ...this.newOptionsState(optionsTurn) };
        }
      }
      for (const p of permissions) items.push({ kind: 'permission', id: p.requestId, action: p.action, resources: p.resources, patches: p.patches, state: 'pending' });
      // What this assistant hasn't seen of the chat goes with the next message.
      const turns = items.some((it) => it.kind === 'user' || it.kind === 'assistant');
      this.handover = kept && turns && !(sessionId && latest) ? { after: sessionId ? (thread?.seen ?? null) : null } : null;
      const running = !!sessionId && active.has(sessionId);
      const bg = sessionId ? this.state.agent.background[sessionId] : undefined;
      // Kept while at work, and neither at work now nor seen to finish (in the background): Foreword closed, or the Mac went down, mid-turn.
      const cut = !!kept?.running && !running && !bg && items.at(-1)?.kind !== 'assistant';
      if (cut) items.push({ kind: 'notice', id: uid('n'), tone: 'info', text: `Foreword closed while this task was at work, so it stopped here.${sessionId ? ' Resume carries on.' : ''}` });
      this.turnMessage = (sessionId && this.turnMessages.get(sessionId)) || '';
      // Not setAgent: leaving a running conversation isn't the end of its turn.
      this.store.set((s) => {
        const background = { ...s.agent.background };
        if (sessionId) delete background[sessionId];
        return {
          agent: {
            ...s.agent,
            taskId,
            sessionId,
            title: task?.title ?? null,
            items,
            contextTokens: sessionId ? contextTokens(messages) : null,
            attachments: [],
            change: null,
            files: [],
            queued: [],
            running,
            activity: running ? { phase: 'waiting', since: bg?.since ?? Date.now() } : null,
            background,
            // Cut off: as if stopped, so Send with nothing typed resumes it.
            stopped: cut && !!sessionId,
          },
        };
      });
      // A turn still going: its replies to come are about its passage, not the last task's.
      this.optionsTurn = running ? optionsTurn : null;
      // Replies that ended out of sight: finished as they would have been shown.
      if (merged) for (const id of endedAway(kept!.items, items, running)) this.replyEnded(id);
      this.setAiReads(sessionId ? readsFromContext(messages, root) : []);
      if (this.handover) this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: `With ${ASSISTANT_NAMES[assistant]}: ${this.carryOverWords()}.` });
      if (!sessionId) return void this.refreshEfforts();
      void this.syncQuestions();
      // Bring the conversation in line with the current mode, permissions and instructions.
      const config = modeConfig(this.state.agent.mode);
      await agent.setPermissions(sessionId, this.state.settings.permissions, config.readOnly, this.authorRules(taskId)).catch(() => {});
      await this.applyInstructions(sessionId);
      void this.refreshEfforts();
    } catch (e) {
      this.toast(`Couldn't open that conversation: ${errorMessage(e)}`, 'error');
    }
  }

  /** A task only another assistant has the chat of (from before Foreword kept chats): opened with that one. */
  private openWith(owner: AssistantId, taskId: string) {
    const name = ASSISTANT_NAMES[owner];
    if (this.assistantBusy) return this.toast(`That task’s chat is with ${name}: switch once ${ASSISTANT_NAMES[this.state.settings.assistant]} has finished.`, 'error');
    this.toast(`That task’s chat is with ${name}, so it opens with ${name}.`);
    this.newSession();
    this.openOnStart = taskId;
    this.switchAssistant(owner);
  }

  /** How full the current conversation is, from its latest call. */
  private async refreshContextSize() {
    const { sessionId } = this.state.agent;
    if (!sessionId || !this.agent) return;
    try {
      const size = contextTokens(await this.agent.sessionContext(sessionId));
      if (this.state.agent.sessionId === sessionId) this.setAgent({ contextTokens: size });
    } catch {}
  }

  /** "Yes, it's done": mark the task finished, save a named version, start a new one. */
  async finishTask() {
    const { taskId } = this.state.agent;
    if (!taskId || this.state.agent.running) return;
    // What's in the editor is part of it (an option picked in Options mode is an unsaved edit): saved first, so the version has it.
    const failures = (await this.docs?.saveAll()) ?? [];
    if (failures.length) {
      this.toast(`Not marked done: couldn't save ${failures.map((f) => `${f.path} (${errorMessage(f.error)})`).join(', ')}`, 'error');
      return;
    }
    const title = this.taskTitle(taskId);
    this.setTaskRecord(taskId, 'done');
    await this.history.saveNamed(`Task done: ${title}`).catch(() => {});
    this.newTask();
    await this.loadTasks();
    this.toast(`Done: ${title}. Ready for the next one.`, 'info', [{ label: 'Open it again', run: () => void this.switchTask(taskId) }]);
  }

  /** "Not yet": hide the buttons on that reply. */
  dismissTaskCheck(itemId: string) {
    this.updateItem(itemId, (it) => (it.kind === 'assistant' ? { ...it, taskCheck: 'dismissed' } : it));
    this.events.emit('focus-composer');
  }

  /** Mark any task done (the shown one goes through `finishTask`, which starts the next). */
  async markTaskDone(taskId: string) {
    if (taskId === this.state.agent.taskId) return this.finishTask();
    const title = this.taskTitle(taskId);
    this.setTaskRecord(taskId, 'done');
    await this.history.saveNamed(`Task done: ${title}`).catch(() => {});
    await this.loadTasks();
  }

  reopenTask(taskId: string) {
    this.setTaskRecord(taskId, 'open');
    void this.loadTasks();
  }

  /** Summarize the conversation so far, freeing context (OpenCode compaction). */
  async compactTask() {
    const { sessionId } = this.state.agent;
    if (!sessionId || !this.agent || this.state.agent.running) return;
    this.setAgent({ compacting: true });
    try {
      await this.agent.compact(sessionId);
      await new Promise((r) => setTimeout(r, 500));
      await waitIdle(this.agent, sessionId);
      const messages = await this.agent.sessionContext(sessionId);
      const root = this.state.workspace?.root ?? '';
      // The chat as its assistant has it now, unless another assistant had turns in it: those are only in the chat.
      const kind = this.agentKind;
      const mixed = this.state.agent.items.some((it) => it.kind === 'user' && !!it.by && it.by.assistant !== kind);
      this.setAgent({ ...(mixed ? {} : { items: itemsFromContext(messages, root) }), contextTokens: contextTokens(messages) });
      // Reads summarized away are no longer in the conversation.
      this.setAiReads(readsFromContext(messages, root));
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: 'Compacted: the conversation so far was summarized to free up the context window.' });
    } catch (e) {
      this.toast(`Couldn't compact: ${errorMessage(e)}`, 'error');
    } finally {
      this.setAgent({ compacting: false });
    }
  }

  /** ⌘I: attach the selection (or cursor position) where the author is writing to the chat and focus it. */
  async attachSelection({ focus = true } = {}) {
    const w = this.writer();
    const path = w?.path;
    const editor = w?.editor;
    const model = editor?.getModel();
    const selection = editor?.getSelection();
    if (!path || !model || !selection) {
      if (focus) this.events.emit('focus-composer');
      return;
    }
    const captured = await captureSelection(path, model, selection);
    const label = selectionLabel(captured);
    this.setAgent((a) => ({
      attachments: [...a.attachments.filter((x) => x.label !== label), { id: uid('a'), label, selection: captured }],
    }));
    if (focus) this.events.emit('focus-composer');
  }

  private selectionTimer: number | undefined;
  /** Set while a preview selection is being mapped, so it's labelled as coming from the preview. */
  private selectionFrom: 'editor' | 'preview' = 'editor';

  /** The editor's selection changed: keep the chat's live selection in step (debounced). */
  onEditorSelection() {
    clearTimeout(this.selectionTimer);
    this.selectionTimer = window.setTimeout(() => void this.captureLiveSelection(), 150);
  }

  private async captureLiveSelection() {
    const w = this.writer();
    const path = w?.path;
    const editor = w?.editor;
    const model = editor?.getModel();
    const range = editor?.getSelection();
    const from = this.selectionFrom;
    this.selectionFrom = 'editor';
    if (!path || !model || !range || range.isEmpty()) {
      if (this.state.agent.selection) this.setAgent({ selection: null });
      return;
    }
    const captured = await captureSelection(path, model, range);
    if (!captured.selectedText.trim()) return this.setAgent({ selection: null });
    const label = selectionLabel(captured);
    const key = selectionKey(captured);
    this.setAgent((a) => ({
      selection: { attachment: { id: uid('s'), label, selection: captured }, from },
      selectionDismissed: a.selectionDismissed === key ? key : null,
    }));
  }

  /** Whether the live selection goes with the next message (not dismissed). */
  isSelectionIncluded() {
    const { selection, selectionDismissed } = this.state.agent;
    return !!selection && selectionKey(selection.attachment.selection) !== selectionDismissed;
  }

  /** Leave the current selection out of messages until it changes. */
  dismissSelection() {
    const sel = this.state.agent.selection?.attachment.selection;
    this.setAgent({ selectionDismissed: sel ? selectionKey(sel) : null });
  }

  /** What goes with the next message: pinned attachments, plus the live selection. */
  private outgoingAttachments(): Attachment[] {
    const { attachments, selection, selectionDismissed } = this.state.agent;
    const live =
      selection && selectionKey(selection.attachment.selection) !== selectionDismissed && !attachments.some((a) => a.label === selection.attachment.label) ? [selection.attachment] : [];
    return [...attachments, ...live];
  }

  /** Keep the live selection with the chat, after the editor's selection moves on. */
  keepSelection() {
    const live = this.state.agent.selection;
    if (!live) return;
    const { label, selection } = live.attachment;
    this.setAgent((a) => ({ attachments: [...a.attachments.filter((x) => x.label !== label), { id: uid('a'), label, selection }] }));
  }

  /** Select a passage sent (or to be sent) to the chat, in its file. */
  async revealSelection(sel: SourceSelection) {
    const editor = await this.writerFor(sel.relativePath);
    if (!editor) return;
    const range = new monaco.Range(sel.start.line, sel.start.column, sel.end.line, sel.end.column);
    editor.setSelection(range);
    editor.revealRangeInCenterIfOutsideViewport(range);
    editor.focus();
  }

  removeAttachment(id: string) {
    this.setAgent((a) => ({ attachments: a.attachments.filter((x) => x.id !== id) }));
  }

  // ---- files attached to the next message ---------------------------------------------
  // In the book, so every assistant can open them: one already there is used
  // where it is; others are copied into .foreword/attachments/ (attachments.rs).

  /** Files the page has as bytes (dropped from Finder or another app, or pasted). */
  async attachFiles(files: readonly File[]) {
    const added: AttachedFile[] = [];
    for (const f of files) {
      try {
        added.push(await ipc.attachBytes(f.name, await f.arrayBuffer()));
      } catch (e) {
        this.toast(`Couldn't attach ${f.name || 'the file'}: ${errorMessage(e)}`, 'error');
      }
    }
    this.addFiles(added);
  }

  /** Files by path: absolute (the file picker), or the book's own (dragged from the file tree). */
  async attachPaths(paths: readonly string[]) {
    const added: AttachedFile[] = [];
    for (const p of paths) {
      try {
        added.push(...(await ipc.attachPaths([p.startsWith('/') ? p : this.absolutePath(p)])));
      } catch (e) {
        this.toast(`Couldn't attach ${p.split('/').pop()}: ${errorMessage(e)}`, 'error');
      }
    }
    this.addFiles(added);
  }

  /** The message box's paperclip: pick files anywhere on the Mac. */
  async pickFiles() {
    const picked = await openDialog({ multiple: true, title: 'Attach to the Message', defaultPath: this.state.workspace?.root });
    if (picked?.length) await this.attachPaths(picked);
  }

  private addFiles(files: AttachedFile[]) {
    if (!files.length) return;
    this.setAgent((a) => ({ files: [...a.files.filter((x) => !files.some((f) => f.path === x.path)), ...files] }));
    this.events.emit('focus-composer');
  }

  removeFile(path: string) {
    this.setAgent((a) => ({ files: a.files.filter((f) => f.path !== path) }));
  }

  /** The message box's files, then the book's files and folders the words name with "@" (mentions.ts), each once. One gone since is left out. */
  private async withMentioned(text: string, files: readonly AttachedFile[]): Promise<AttachedFile[]> {
    const named = mentionedEntries(text, this.state.workspace?.files ?? []).filter((e) => !files.some((f) => f.path === e.path));
    if (!named.length) return [...files];
    const found = await Promise.all(named.map((e) => ipc.attachPaths([this.absolutePath(e.path)]).catch(() => [] as AttachedFile[])));
    return [...files, ...found.flat().filter((f, i, all) => !files.some((x) => x.path === f.path) && all.findIndex((x) => x.path === f.path) === i)];
  }

  /** Open an attached file: a picture or a PDF in Preview, text in the editor, anything else (or a folder) in Finder. */
  openAttachment(f: AttachedFile) {
    const mime = mimeOf(f.name);
    const opens = mime.startsWith('image/') || mime.startsWith('text/') || /^application\/(pdf|json|xml|yaml|toml)$/.test(mime);
    if (f.dir || !opens) void this.reveal(f.path);
    else void this.openFile(f.path);
  }

  /** What went with each message sent from here (Try again sends it again): its passages and the change it was about. */
  private sentWith = new Map<string, { attachments: Attachment[]; change: ChangeNote | null }>();

  /**
   * `files`: these instead of the message box's (Try again: the same files as before); `again`: these passages and change
   * instead of the box's and the selection (Try again's), which stay; `picked`: Auto's reason for the mode it's in (sendTyped);
   * `read`: every chapter read first for this question, as the author agreed to (takeReadChoice), or, for Try again, the notes
   * already made for the message `from`.
   */
  async send(
    text: string,
    { delivery = 'queue' as Delivery, files: given, again, picked, read }: { delivery?: Delivery; files?: AttachedFile[]; again?: { attachments: Attachment[]; change: ChangeNote | null }; picked?: string; read?: { question: string; from?: string } } = {},
  ): Promise<boolean> {
    // The mode just chosen: its assistant, model and effort first.
    await this.setupReady();
    const { agent, docs } = this;
    const state = this.state.agent;
    // Files can go on their own, with no words.
    const boxFiles = given ?? state.files;
    if (!agent || state.status !== 'ready' || (!text.trim() && !boxFiles.length)) return false;
    // While a turn runs, the message waits for it (or, "send now", joins it at its next step).
    if (state.running) return read ? false : this.queueMessage(text, delivery, given);
    // A reply's questions, passed over: the author wrote something else instead.
    const passedOver = (it: ChatItem): it is QuestionItem => it.kind === 'question' && it.via === 'message' && it.state === 'pending';
    if (state.items.some(passedOver)) this.setAgent((a) => ({ items: a.items.map((it) => (passedOver(it) ? { ...it, state: 'dismissed' as const } : it)) }));
    // Options replace a passage: the one selected or attached; else, a follow-up, the one the last options were about; else
    // the cursor goes, for the assistant to know where it is. Where they go in the end is where the reply says (placeOptions).
    this.prunePassages();
    if (!again && state.mode === 'options' && !this.outgoingAttachments().length) await this.attachForOptions();
    const attachments = again?.attachments ?? this.outgoingAttachments();
    const change = again ? again.change : state.change;
    // Followed from now on, so nothing the author does meanwhile moves it.
    const optionsTurn = state.mode === 'options' ? this.optionsTurnFor(attachments[0]) : null;
    // Handed over from another assistant: the turns this one hasn't seen go too.
    const handover = this.handover;
    const earlier = handover ? chatSoFar(state.items, handover.after, this.state.workspace?.root) : null;
    // The book's files the words name with "@" go too (Try again's files have them already).
    const files = given ?? (await this.withMentioned(text, boxFiles));
    // The message shows at once; saving, the History version and the request follow.
    const userId = uid('u');
    this.setAgent((a) => ({
      running: true,
      stopped: false,
      ...(!again && { attachments: [], change: null }),
      ...(!given && { files: [] }),
      activity: { phase: 'sending', since: Date.now() },
      items: [
        ...a.items,
        { kind: 'user', id: userId, text, attachments: [...attachments.map((x) => x.label), ...(change ? [changeLabel(change)] : []), ...(earlier ? [EARLIER_CHIP] : [])], ...(files.length && { files }), at: Date.now(), by: this.turnBy(), mode: a.mode, ...(picked && { picked }), ...(read && { readFor: read.question }) },
      ],
    }));
    this.sentWith.set(userId, { attachments, change });
    if (this.sentWith.size > 20) this.sentWith.delete(this.sentWith.keys().next().value!);
    const unsend = (why: string) => {
      this.setAgent((a) => ({ running: false, ...(!again && { attachments, change }), ...(!given && { files: boxFiles }), items: a.items.filter((it) => it.id !== userId) }));
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: why });
      return false;
    };
    // SPEC §4: flush pending editor writes so the agent sees what the user sees.
    const failures = (await docs?.saveAll()) ?? [];
    if (failures.length) return unsend(`Not sent: couldn't save ${failures.map((f) => `${f.path} (${errorMessage(f.error)})`).join(', ')}`);
    this.turnStarts();
    // Sending in a finished task reopens it.
    if (state.taskId && state.tasks.find((t) => t.id === state.taskId)?.status === 'done') this.reopenTask(state.taskId);
    // Everything up to now is its own version, so the agent's changes can be undone separately.
    await this.history.beforeAgent();
    this.turnMessage = messageLine(saidIn({ text, files }));
    this.turnErrors.clear();
    // What the author changed in the assistant's text since its last turn goes with the message.
    const edits = state.taskId ? await this.authorEditsSince(state.taskId) : [];
    if (edits.length) this.updateItem(userId, (it) => (it.kind === 'user' ? { ...it, attachments: [...it.attachments, ...edits.map((e) => `${AUTHOR_EDIT_CHIP} ${authorEditLabel(e)}`)] } : it));
    const context: MessageContext[] = [
      ...(files.length ? [{ files, inline: await inlineFiles(files, agent.takes()) }] : []),
      ...attachments.map((a) => ({
        selection: a.selection,
        stale: docs?.get(a.selection.relativePath)?.model.getVersionId() !== a.selection.documentVersion,
      })),
      ...(change ? [{ change }] : []),
      ...(edits.length ? [{ authorEdits: edits }] : []),
      ...(earlier ? [{ earlier }] : []),
      ...this.modeReminder(state.mode),
    ];
    this.optionsTurn = optionsTurn && this.turnAsItIs(optionsTurn);
    try {
      let sessionId = this.state.agent.sessionId;
      const assistant = this.agentKind ?? this.state.settings.assistant;
      if (!sessionId) {
        const config = modeConfig(this.state.agent.mode);
        sessionId = await agent.createSession(this.state.agent.model, {
          permissions: this.state.settings.permissions,
          readOnly: config.readOnly,
          rules: this.authorRules(this.state.agent.taskId),
          effort: this.state.agent.effort,
          // For an agent that takes them above the conversation only as it starts (Codex, Antigravity).
          instructions: this.instructionEntries(),
        });
        // A new task, named for its first conversation; or this assistant's own conversation in the task shown.
        const id = sessionId;
        const taskId = this.state.agent.taskId ?? id;
        this.setAgent({ sessionId, taskId });
        this.updateTaskRecord(taskId, (r) => ({ threads: { ...r.threads, [assistant]: { sessionId: id, seen: null } } }));
        await this.applyInstructions(sessionId);
        // Where the conversation's effort really is (a model can start somewhere of its own).
        void this.refreshEfforts();
      }
      // A brief that goes with this message, out of sight (the style guide's draft).
      if (this.pendingBrief) await agent.setInstructions(sessionId, this.pendingBrief.key, this.pendingBrief.text);
      // A report on the whole book, as the author agreed to: each chapter read on its own first, and their notes go with the message.
      if (read) {
        const notes = this.keptNotes(read.from, userId) ?? (await this.readBook(read.question, userId));
        if (notes === 'stopped') {
          this.setAgent({ running: false, activity: null });
          this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: 'Stopped while the chapters were being read: nothing was sent, so there’s no report.' });
          return true;
        }
        context.push({ reminder: notes ?? NO_READ_REMINDER });
        if (notes) {
          // The report itself, thought about harder (or as chosen), for this turn only.
          const write = this.reportWriteEffort();
          const { model, effort } = this.state.agent;
          if (write && model && effort) {
            try {
              await agent.switchEffort(sessionId, model, write.value);
              this.effortBack = { sessionId, model, effort };
            } catch {}
          }
        }
      }
      await agent.send(sessionId, text, context);
      if (this.handover === handover) this.handover = null;
      // For the Tasks view: the mode, the goal (the author's first message, as the chat shows it), how many messages, and who has it now.
      const sent = state.items.filter((it) => it.kind === 'user');
      const taskId = this.state.agent.taskId ?? sessionId;
      this.updateTaskRecord(taskId, (r) => ({ mode: state.mode, turns: sent.length + 1, asked: r.asked ?? clip(messageLine(saidIn(sent[0]?.kind === 'user' ? sent[0] : { text, files })), 300), assistant, updated: Date.now() }));
      if (!sent.length || !this.state.agent.tasks.some((t) => t.id === taskId)) void this.loadTasks();
      return true;
    } catch (e) {
      return unsend(`Message not sent: ${errorMessage(e)}`);
    }
  }

  /**
   * Try again: a turn's message once more, as it went (its words, files and
   * passages, in its mode), on another model or effort if `on` says. Those are
   * the conversation's from then on, as when chosen in the message box's menus.
   * A message whose passages aren't known any more (sent before a restart)
   * takes what would go with a message typed now.
   */
  async tryAgain(userId: string, on: { model?: ModelRef; effort?: string } = {}): Promise<boolean> {
    const user = this.state.agent.items.find((it): it is Extract<ChatItem, { kind: 'user' }> => it.id === userId && it.kind === 'user');
    if (!user || this.state.agent.running || this.state.agent.status !== 'ready') return false;
    if (user.mode && !(await this.enterMode(user.mode))) return false;
    const onIt = (m: ModelRef) => !!this.state.agent.model && effortKey(this.state.agent.model) === effortKey(m);
    if (on.model && !onIt(on.model)) {
      await this.selectModel(on.model);
      // Not changed (it said why in the chat): not sent on the old one.
      if (!onIt(on.model)) return false;
    }
    if (on.effort && on.effort !== this.state.agent.effort && !(await this.selectEffort(on.effort))) return false;
    const again = this.sentWith.get(userId);
    return this.send(user.text, { files: user.files ?? [], ...(again && { again }), ...(user.picked && { picked: user.picked }), ...(user.readFor && { read: { question: user.readFor, from: userId } }) });
  }

  // ---- questions from the assistant ------------------------------------------------
  // Asked with its question tool (OpenCode's form, an ACP agent's form
  // elicitation), or in a reply (a ```questions block): one panel either way.

  private addQuestion(form: FormRequest) {
    if (this.state.agent.items.some((it) => it.id === form.id)) return;
    this.pushItem({ kind: 'question', id: form.id, title: form.title, fields: form.fields, state: 'pending', callId: form.callId });
    this.setActivity({ phase: 'asking' });
    this.events.emit('show-agent-pane');
  }

  /** A reply that ends with a ```questions block: its panel, answered with a message. */
  private addReplyQuestions(itemId: string, text: string) {
    const { fields } = splitQuestions(text);
    const id = `${itemId}:ask`;
    if (!fields || this.state.agent.items.some((it) => it.id === id)) return;
    this.pushItem({ kind: 'question', id, title: 'Questions', fields, state: 'pending', via: 'message' });
    this.events.emit('show-agent-pane');
  }

  /** Questions still waiting in this conversation (after a switch, or if an event was missed). */
  async syncQuestions() {
    const sessionId = this.state.agent.sessionId;
    if (!this.agent || !sessionId) return;
    try {
      for (const form of await this.agent.pendingForms(sessionId)) if (this.state.agent.sessionId === sessionId) this.addQuestion(form);
    } catch (e) {
      console.warn('questions: list failed', e);
    }
  }

  async answerQuestion(formId: string, answer: FormAnswer) {
    const sessionId = this.state.agent.sessionId;
    if (!this.agent || !sessionId) return;
    const item = this.state.agent.items.find((it) => it.id === formId);
    if (item?.kind !== 'question' || (item.state !== 'pending' && item.state !== 'sending')) return;
    if (item.via === 'message') {
      // Answered first, so sending doesn't count it as passed over.
      this.updateItem(formId, (it) => (it.kind === 'question' ? { ...it, state: 'answered', answer } : it));
      if (!(await this.send(answersMessage(item.fields, answer)))) this.updateItem(formId, (it) => (it.kind === 'question' ? { ...it, state: 'pending' } : it));
      return;
    }
    this.updateItem(formId, (it) => (it.kind === 'question' ? { ...it, state: 'sending', answer } : it));
    try {
      await this.agent.replyForm(sessionId, formId, answer);
      this.updateItem(formId, (it) => (it.kind === 'question' ? { ...it, state: 'answered' } : it));
      this.setActivity({ phase: 'waiting' });
    } catch (e) {
      this.updateItem(formId, (it) => (it.kind === 'question' ? { ...it, state: 'pending' } : it));
      this.toast(`Couldn't send the answer: ${errorMessage(e)}`, 'error');
    }
  }

  /** Skip: the assistant hears that the author didn't answer (a reply's questions just go). */
  async dismissQuestion(formId: string) {
    const sessionId = this.state.agent.sessionId;
    if (!this.agent || !sessionId) return;
    const item = this.state.agent.items.find((it) => it.id === formId);
    if (item?.kind === 'question' && item.via === 'message') {
      this.updateItem(formId, (it) => (it.kind === 'question' ? { ...it, state: 'dismissed' } : it));
      return;
    }
    try {
      await this.agent.cancelForm(sessionId, formId);
      this.updateItem(formId, (it) => (it.kind === 'question' ? { ...it, state: 'dismissed' } : it));
    } catch (e) {
      this.toast(`Couldn't dismiss the question: ${errorMessage(e)}`, 'error');
    }
  }

  // ---- messages sent while the assistant works ---------------------------------------

  /** Inbox ids OpenCode delivered before we knew them (the reply to our request can come after the event). */
  private deliveredEarly = new Set<string>();

  private async queueMessage(text: string, delivery: Delivery, given?: AttachedFile[]): Promise<boolean> {
    const { agent, docs } = this;
    const sessionId = this.state.agent.sessionId;
    if (!agent || !sessionId) return false;
    // Its own passage in Options mode, as send's; its reply gets it once it's handed over (queuedDelivered).
    const options = this.state.agent.mode === 'options';
    if (options && !this.outgoingAttachments().length) await this.attachForOptions();
    const attachments = this.outgoingAttachments();
    const optionsTurn = options ? this.optionsTurnFor(attachments[0]) : null;
    const boxFiles = given ?? this.state.agent.files;
    const files = given ?? (await this.withMentioned(text, boxFiles));
    const change = this.state.agent.change;
    const tempId = uid('q');
    this.setAgent((a) => ({ attachments: [], change: null, ...(!given && { files: [] }), queued: [...a.queued, { id: tempId, text, attachments: [...attachments.map((x) => x.label), ...(change ? [changeLabel(change)] : [])], ...(files.length && { files }), delivery, sending: true }] }));
    const failures = (await docs?.saveAll()) ?? [];
    const context: MessageContext[] = [
      ...(files.length ? [{ files, inline: await inlineFiles(files, agent.takes()) }] : []),
      ...attachments.map((x) => ({
        selection: x.selection,
        stale: docs?.get(x.selection.relativePath)?.model.getVersionId() !== x.selection.documentVersion,
      })),
      ...(change ? [{ change }] : []),
      ...this.modeReminder(this.state.agent.mode),
    ];
    try {
      if (failures.length) throw new Error(`couldn't save ${failures.map((f) => f.path).join(', ')}`);
      const inboxId = (await agent.send(sessionId, text, context, delivery)) ?? tempId;
      this.queuedOptions.set(inboxId, optionsTurn && this.turnAsItIs(optionsTurn));
      this.setAgent((a) => ({ queued: a.queued.map((q) => (q.id === tempId ? { ...q, id: inboxId, sending: false } : q)) }));
      if (this.deliveredEarly.delete(inboxId)) this.queuedDelivered(inboxId);
      return true;
    } catch (e) {
      this.setAgent((a) => ({ attachments, change, ...(!given && { files: boxFiles }), queued: a.queued.filter((q) => q.id !== tempId) }));
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Message not sent: ${errorMessage(e)}` });
      return false;
    }
  }

  /** OpenCode handed a message to the conversation: a queued one joins the transcript there. */
  private queuedDelivered(inboxId: string) {
    const q = this.state.agent.queued.find((m) => m.id === inboxId);
    if (!q) {
      // Ours, sent normally (already shown), or a queued one whose request hasn't returned yet.
      this.deliveredEarly.add(inboxId);
      if (this.deliveredEarly.size > 50) this.deliveredEarly.delete(this.deliveredEarly.values().next().value!);
      return;
    }
    this.turnMessage = messageLine(saidIn(q));
    // What it's about: the replies from here on answer it.
    if (this.queuedOptions.has(inboxId)) {
      this.optionsTurn = this.queuedOptions.get(inboxId)!;
      this.queuedOptions.delete(inboxId);
    }
    this.setAgent((a) => ({
      queued: a.queued.filter((m) => m.id !== inboxId),
      items: [...a.items, { kind: 'user', id: uid('u'), text: q.text, attachments: q.attachments, ...(q.files?.length && { files: q.files }), at: Date.now(), by: this.turnBy(), mode: a.mode }],
    }));
  }

  /** "Send now": the running turn reads the message at its next step instead of after it. */
  async steerQueued(id: string) {
    const sessionId = this.state.agent.sessionId;
    if (!this.agent || !sessionId) return;
    this.setAgent((a) => ({ queued: a.queued.map((q) => (q.id === id ? { ...q, delivery: 'steer' } : q)) }));
    try {
      await this.agent.steer(sessionId, id);
    } catch (e) {
      // Already delivered (the turn ended meanwhile) is fine.
      if (this.state.agent.queued.some((q) => q.id === id)) this.toast(`Couldn't send it now: ${errorMessage(e)}`, 'error');
    }
  }

  /** Take a queued message back (to edit it, with `edit`). */
  async unqueue(id: string, { edit = false } = {}) {
    const sessionId = this.state.agent.sessionId;
    const q = this.state.agent.queued.find((m) => m.id === id);
    if (!this.agent || !sessionId || !q) return;
    try {
      await this.agent.unqueue(sessionId, id);
    } catch (e) {
      // It may have been delivered meanwhile: then it's in the conversation.
      if (this.state.agent.queued.some((m) => m.id === id)) this.toast(`Couldn't take it back: ${errorMessage(e)}`, 'error');
      return;
    }
    this.setAgent((a) => ({ queued: a.queued.filter((m) => m.id !== id) }));
    this.queuedOptions.delete(id);
    if (edit) {
      // Those its words name come back as the words ("@path"), not as files in the box too.
      const named = mentionedPaths(q.text, q.files ?? []);
      if (q.files?.length) this.addFiles(q.files.filter((f) => !named.has(f.path)));
      this.events.emit('fill-composer', q.text);
    }
  }

  async cancel() {
    // Reading the book for a report: the read stops, and nothing is sent.
    if (this.readStop) return this.readStop('stop');
    const { sessionId } = this.state.agent;
    if (!sessionId || !this.agent) return;
    try {
      await this.agent.cancel(sessionId);
    } catch (e) {
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Stop failed: ${errorMessage(e)}` });
    }
    void this.checkTurnEnded(800);
  }

  /**
   * The author's answer to a permission request. "Always" is the app's to keep
   * (command-rules.ts): `remember` says which command rules and where; without
   * it, what was asked is allowed for the rest of the task. The assistant hears
   * "once" either way, so it keeps no rules of its own.
   */
  async replyPermission(requestId: string, decision: PermissionDecision, remember?: { patterns: string[]; scope: RuleScope; label: string }) {
    const item = this.state.agent.items.find((it) => it.id === requestId);
    if (item?.kind === 'permission' && item.local) return this.answerLocalAsk(requestId, decision !== 'reject');
    const { sessionId } = this.state.agent;
    if (!sessionId || !this.agent) return;
    this.updateItem(requestId, (it) => (it.kind === 'permission' ? { ...it, state: 'sending' } : it));
    try {
      // The rules first, so requests it makes meanwhile meet them.
      const remembered = decision === 'always' && item?.kind === 'permission' ? await this.rememberFor(item, this.state.agent.taskId ?? sessionId, remember) : undefined;
      await this.agent.replyPermission(sessionId, requestId, decision);
      this.updateItem(requestId, (it) => (it.kind === 'permission' ? { ...it, state: decision, ...(remembered ? { remembered } : {}) } : it));
      // A yes for one of the settings tools: the tool won't ask again.
      const tool = item?.kind === 'permission' ? (item.action === STUDIO_TOOL_ACTION ? item.resources[0] : studioToolName(item.action)) : null;
      if (tool && decision !== 'reject') this.studioApprovals.set(tool, Date.now());
      if (remembered) {
        const where = remembered.scope === 'task' ? 'Allowed for this task' : `Remembered ${remembered.scope === 'book' ? `in ${this.state.workspace?.name ?? 'this book'}` : 'in every book'}`;
        this.toast(`${where}: ${remembered.label}.`, 'info', [
          { label: 'Undo', run: () => void this.forgetRemembered(requestId) },
          { label: 'Rules', run: () => this.openSettings('permissions') },
        ]);
      }
    } catch (e) {
      this.updateItem(requestId, (it) => (it.kind === 'permission' ? { ...it, state: 'pending' } : it));
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Permission reply failed: ${errorMessage(e)}` });
    }
  }

  /** Session context, as (key, text): this is a Typst book, not a software project (see instructions.ts); the style guide, how to talk with the author, the task, the mode. */
  private instructionEntries(): [string, string][] {
    const ws = this.state.workspace;
    if (!ws || !this.agent) return [];
    const text = buildInstructions({
      projectName: ws.name,
      entry: ws.entry,
      typFiles: ws.files.filter((f) => f.endsWith('.typ')),
      codeExamples: ws.files.includes(OUTPUTS_FILE) || this.state.code.cells.length > 0,
      root: ws.root,
      assistant: this.agentKind ?? this.state.settings.assistant,
      studioTools: this.agent.hasStudioTools(),
      ownPrompt: this.agent.ownsSystemPrompt(),
    });
    const modeText = this.modeInstructions();
    const talk = agentStyleInstructions(this.state.settings.agentStyle, this.agentStyleText);
    return [
      [INSTRUCTIONS_KEY, text],
      ...(this.styleGuideText?.trim() ? [[STYLE_INSTRUCTIONS_KEY, styleInstructions(this.styleGuideText)] as [string, string]] : []),
      ...(talk ? [[AGENT_STYLE_KEY, talk] as [string, string]] : []),
      [TASK_INSTRUCTIONS_KEY, TASK_INSTRUCTIONS],
      ...(modeText ? [[MODE_INSTRUCTIONS_KEY, modeText] as [string, string]] : []),
    ];
  }

  private async applyInstructions(sessionId: string) {
    if (!this.agent) return;
    try {
      for (const [key, text] of this.instructionEntries()) await this.agent.setInstructions(sessionId, key, text);
    } catch (e) {
      // Still usable without them, but the agent will behave like a coding assistant: say so.
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Couldn't set the writing-assistant instructions: ${errorMessage(e)}` });
    }
  }

  private newOptionsState(turn = this.optionsTurn): { options?: OptionsState } {
    return turn ? { options: { target: turn.target, original: turn.target, applied: null, ...(turn.passage ? { passage: turn.passage } : {}) } } : {};
  }

  /**
   * The latest turn's passage, as its chat has it (its task left at work in
   * another window, or Foreword closed meanwhile): a reply's that has one; else,
   * for a message sent in Options mode, none (its replies say where theirs go);
   * null for a turn in another mode.
   */
  private optionsTurnIn(items: readonly ChatItem[]): OptionsTurn | null {
    const last = items.map((it) => it.kind).lastIndexOf('user');
    const reply = items.slice(last + 1).find((it): it is AssistantItem => it.kind === 'assistant' && !!it.options);
    if (reply?.options) return { target: reply.options.original ?? reply.options.target, passage: reply.options.passage ?? null };
    const asked = items[last];
    return asked?.kind === 'user' && asked.mode === 'options' ? { target: null, passage: null } : null;
  }

  /** A reply in, as the chat finishes it: its options placed where it says, an offer of another mode, whether the task is done. */
  private replyEnded(id: string) {
    const item = this.state.agent.items.find((it) => it.id === id);
    if (item?.kind !== 'assistant') return;
    const taskCheck = !item.taskCheck && asksTaskDone(item.text) ? ({ taskCheck: 'ask' } as const) : {};
    const offer = item.modeSuggestion ? {} : this.modeSuggestionIn(item.text);
    if (Object.keys(taskCheck).length || Object.keys(offer).length) this.updateItem(id, (it) => (it.kind === 'assistant' ? { ...it, ...taskCheck, ...offer } : it));
    if (item.options) this.placeOptions(id, item.text);
    else if (!item.report && hasReport(item.text)) void this.reportEnded(id);
  }

  /** Replies being placed (placeOptions), so a pick waits for where it goes. */
  private placing = new Map<string, Promise<void>>();

  /**
   * Where an Options reply's options go, once it's in: the place its
   * ```replaces block names (the passage found by its words, near the line it
   * gives; or with no words, the line and column), followed from now on. A
   * reply that doesn't say, or whose words aren't in the file, falls back on
   * the selection it was asked about, unless it names somewhere else (then its
   * options are for there, whatever was selected); a bare cursor isn't one (it
   * goes with every message, whatever the message is about), so then there's
   * nowhere, and the card says why: copy only.
   */
  private placeOptions(itemId: string, text: string) {
    const parsed = parseOptions(text);
    if (!parsed.options.length && !parsed.anchor) return;
    const run = (async () => {
      const anchor = parsed.anchor?.complete ? parsed.anchor : null;
      const place = anchor ? await this.anchorTarget(anchor) : null;
      const item = this.state.agent.items.find((i) => i.id === itemId);
      const asked = item?.kind === 'assistant' ? item.options?.target : null;
      if (item?.kind !== 'assistant' || !item.options || item.options.applied != null) return;
      const said = anchor && this.anchorRef(anchor);
      let options: OptionsState;
      if (place) {
        const passage = this.followPassage(place);
        options = { ...item.options, target: place, original: place, passage, unplaced: undefined };
      } else if (asked?.text && !(said && namesElsewhere(said, asked))) return;
      else options = { ...item.options, target: null, original: null, passage: undefined, unplaced: { at: parsed.anchor?.at || null } };
      this.updateItem(itemId, (it) => (it.kind === 'assistant' ? { ...it, options } : it));
      this.prunePassages();
    })().finally(() => this.placing.delete(itemId));
    this.placing.set(itemId, run);
  }

  /** The place a reply's ```replaces block names, in its file as it is now (opened for it, unseen), or null if it isn't there. */
  private async anchorTarget(anchor: OptionsAnchor): Promise<OptionTarget | null> {
    const ref = this.anchorRef(anchor);
    if (!ref) return null;
    const model = (this.docs?.get(ref.path) ?? (await this.docs?.open(ref.path).catch(() => null)))?.model;
    if (!model || model.isDisposed()) return null;
    if (!anchor.find.trim()) {
      // Nothing replaced: in at the line and column it gives (the line's start without one).
      if (!ref.line || ref.line > model.getLineCount()) return null;
      return targetIn(ref.path, model, monaco.Range.fromPositions(model.validatePosition({ lineNumber: ref.line, column: ref.column ?? 1 })));
    }
    const at = findPassage(model.getValue(), anchor.find, ref.line ?? null);
    return at && targetIn(ref.path, model, offsetsRange(model, at.start, at.end));
  }

  /** The book's file (and lines) a reply's ```replaces block names in `at`, or null if it names none of them. */
  private anchorRef(anchor: OptionsAnchor): SourceRef | null {
    const ws = this.state.workspace;
    return ws && anchor.at ? refNamed(bookFiles(ws.files, ws.root), anchor.at) : null;
  }

  // ---- the passage Options replies are about ------------------------------------------
  // Followed by decorations from the moment the message goes (option-passage.ts):
  // the cursor, another selection, or writing before or after it never move it.

  /** What a message in Options mode is about: the passage it carries, one already followed there, or a new one. */
  private optionsTurnFor(a: Attachment | undefined): OptionsTurn {
    if (!a) return { target: null, passage: null };
    const now = a.passage ? this.passageTarget(a.passage) : null;
    if (now) return { target: now, passage: a.passage! };
    const s = a.selection;
    const target: OptionTarget = { path: s.relativePath, start: s.start, end: s.end, text: s.selectedText };
    return { target, passage: this.followPassage(target) };
  }

  /** The turn's passage as it is once its files are saved (formatting on save can change it). */
  private turnAsItIs(turn: OptionsTurn): OptionsTurn {
    const now = turn.passage ? this.passageTarget(turn.passage) : null;
    return now ? { ...turn, target: now } : turn;
  }

  /** Follow `target` in its file from now on: the passage already followed there, or a new one. */
  private followPassage(target: OptionTarget): string {
    const model = this.docs?.get(target.path)?.model;
    if (!model) {
      const id = uid('p');
      this.passages.set(id, { path: target.path, model: null, decorations: null, last: target, put: [] });
      return id;
    }
    const range = this.rangeFor(model, target);
    const same = [...this.passages].find(([, p]) => p.model === model && p.decorations?.some((d) => model.getDecorationRange(d)?.equalsRange(range)));
    const id = same?.[0] ?? uid('p');
    const p = same?.[1] ?? { path: target.path, model: null, decorations: null, last: target, put: [] };
    p.last = target;
    this.passages.set(id, p);
    this.refollow(p, model, range);
    return id;
  }

  /** Where `t` is: as captured if its words are still there, else where they're found; else as captured (then it's not ours, and picking asks first). */
  private rangeFor(model: monaco.editor.ITextModel, t: OptionTarget): monaco.Range {
    const at = model.validateRange(new monaco.Range(t.start.line, t.start.column, t.end.line, t.end.column));
    if (model.getValueInRange(at) === t.text) return at;
    const found = locatePassage(model.getValue(), null, [t.text], model.getOffsetAt(at.getStartPosition()));
    return found.kind === 'ours' ? offsetsRange(model, found.start, found.end) : at;
  }

  /** The decorations that follow `p`, over `range` in `model` (its file reopened: new ones there). */
  private refollow(p: OptionPassage, model: monaco.editor.ITextModel, range: monaco.IRange) {
    const old = p.model === model && p.decorations ? p.decorations : [];
    const [outer, inner] = model.deltaDecorations(old, PASSAGE_DECORATIONS.map((options) => ({ range, options })));
    p.decorations = [outer, inner];
    p.model = model;
  }

  /** Where the passage is in `model` and whether it's safe to replace, given what it may hold (`ours`). */
  private locateIn(p: OptionPassage, model: monaco.editor.ITextModel, ours: string[]): PassageAt {
    const [outer, inner] = (p.model === model && p.decorations ? p.decorations : []).map((d) => model.getDecorationRange(d));
    const span = (r: monaco.Range) => ({ start: model.getOffsetAt(r.getStartPosition()), end: model.getOffsetAt(r.getEndPosition()) });
    const tracked = outer && inner ? { outer: span(outer), inner: span(inner) } : null;
    const at = locatePassage(model.getValue(), tracked, ours, tracked ? null : model.getOffsetAt(model.validatePosition({ lineNumber: p.last.start.line, column: p.last.start.column })));
    if (!tracked && at.kind === 'ours') this.refollow(p, model, offsetsRange(model, at.start, at.end));
    return at;
  }

  /** The passage as it stands, whatever it holds (null: deleted, or not to be found). */
  private passageTarget(id: string): OptionTarget | null {
    const p = this.passages.get(id);
    const model = p && this.docs?.get(p.path)?.model;
    if (!p || !model) return null;
    const at = this.locateIn(p, model, [...p.put].reverse().concat(p.last.text));
    const range = at.kind === 'ours' || at.kind === 'changed' ? offsetsRange(model, at.start, at.end) : null;
    return range && targetIn(p.path, model, range);
  }

  /** A follow-up in Options mode with nothing selected or attached: the passage the last options were about, as it is now; else the cursor. */
  private async attachForOptions() {
    const reply = [...this.state.agent.items].reverse().find((it) => it.kind === 'assistant' && it.options);
    const id = reply && (await this.passageOf(reply.id));
    const sel = id ? await this.passageSelection(id) : null;
    if (!id || !sel) return this.attachSelection({ focus: false });
    const label = selectionLabel(sel);
    this.setAgent((a) => ({ attachments: [...a.attachments.filter((x) => x.label !== label), { id: uid('a'), label, selection: sel, passage: id }] }));
  }

  /** The passage as it stands, as a selection to send with a message. */
  private async passageSelection(id: string): Promise<SourceSelection | null> {
    const p = this.passages.get(id);
    const model = p && this.docs?.get(p.path)?.model;
    const now = model ? this.passageTarget(id) : null;
    if (!p || !model || !now) return null;
    return captureSelection(p.path, model, { startLineNumber: now.start.line, startColumn: now.start.column, endLineNumber: now.end.line, endColumn: now.end.column });
  }

  /**
   * A reply's passage, followed: as it is, or followed again where the reply
   * last put its options (or was asked about) if it was let go meanwhile (its
   * task was out of sight, or Foreword has opened again since), for every
   * reply about it. Its file is opened for it, unseen.
   */
  private async passageOf(itemId: string): Promise<string | undefined> {
    const item = this.state.agent.items.find((i) => i.id === itemId);
    const opts = item?.kind === 'assistant' ? item.options : undefined;
    const p = opts?.passage ? this.passages.get(opts.passage) : undefined;
    const path = p?.path ?? opts?.target?.path;
    if (path && !this.docs?.get(path)) await this.docs?.open(path).catch(() => null);
    if (!opts || p) return opts?.passage;
    if (!opts.target) return undefined;
    const lost = opts.passage;
    const id = this.followPassage(opts.target);
    this.setAgent((a) => ({
      items: a.items.map((it) => (it.kind === 'assistant' && it.options && (it.id === itemId || (lost && it.options.passage === lost)) ? { ...it, options: { ...it.options, passage: id } } : it)),
    }));
    return id;
  }

  /** Let go of the passages no reply, turn or queued message is about any more. */
  private prunePassages() {
    const used = new Set<string>();
    for (const it of this.state.agent.items) if (it.kind === 'assistant' && it.options?.passage) used.add(it.options.passage);
    for (const turn of [this.optionsTurn, ...this.queuedOptions.values(), ...this.awayOptions.values()]) if (turn?.passage) used.add(turn.passage);
    for (const [id, p] of this.passages) {
      if (used.has(id)) continue;
      if (p.model && p.decorations && !p.model.isDisposed()) p.model.deltaDecorations(p.decorations, []);
      this.passages.delete(id);
    }
  }

  /**
   * Put option `index` of an Options reply in place of its passage: an ordinary
   * editor edit (undoable, unsaved until the author saves). The passage is
   * followed through edits, so it goes in where the passage is now, wherever
   * the cursor is. It goes in only over what's safe to replace: the passage as
   * asked about, or an option put in it (by this reply or another about it,
   * undone or not). If the author has changed the passage meanwhile, or deleted
   * it, the card asks first (`conflict`); `anyway` is its answer: replace what
   * the card showed (not anything changed since), or put it back where it was.
   */
  async applyOption(itemId: string, index: number, { anyway = false } = {}) {
    await this.placing.get(itemId);
    const item = this.state.agent.items.find((i) => i.id === itemId);
    if (item?.kind !== 'assistant' || !item.options?.target) return;
    const option = parseOptions(item.text).options[index];
    if (option?.text == null || !option.complete) return;
    const opts = item.options;
    const target = item.options.target;
    const asked = opts.original ?? target;
    const id = opts.passage && this.passages.has(opts.passage) ? opts.passage : this.followPassage(asked);
    const p = this.passages.get(id)!;
    const fail = (why: string) => this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Option ${option.n} not applied: ${why}` });
    try {
      await this.openFile(p.path);
    } catch (e) {
      return fail(errorMessage(e));
    }
    const editor = this.editor;
    const model = editor?.getModel();
    if (!editor || !model || this.state.active !== p.path || model !== this.docs?.get(p.path)?.model) return fail(`couldn't open ${p.path}.`);
    // Safe to replace: the options put in it (the latest first), and the passage as this reply was asked about.
    const ours = [...p.put].reverse().concat(target.text, asked.text);
    const at = this.locateIn(p, model, ours);
    const shown = opts.conflict?.index === index ? opts.conflict : null;
    let range: monaco.Range;
    if (at.kind === 'ours') range = offsetsRange(model, at.start, at.end);
    else if (anyway && at.kind === 'changed' && shown?.kind === 'changed' && shown.now === at.now) range = offsetsRange(model, at.start, at.end);
    else if (anyway && at.kind === 'deleted' && shown?.kind === 'deleted') range = offsetsRange(model, at.at, at.at);
    else {
      const conflict: OptionConflict =
        at.kind === 'changed' ? { index, kind: 'changed', was: closestOurs(at.now, ours), now: at.now } : { index, kind: at.kind, was: ours[0], now: '' };
      this.updateItem(itemId, (it) => (it.kind === 'assistant' && it.options ? { ...it, options: { ...it.options, passage: id, conflict } } : it));
      return;
    }
    const start = range.getStartPosition();
    // In at a line's start: as lines of its own, whichever option (the passage asked about says, not what's in it now).
    const text = optionText(option.text, asked);
    editor.pushUndoStop();
    editor.executeEdits('agent-option', [{ range, text, forceMoveMarkers: true }]);
    editor.pushUndoStop();
    const end = model.getPositionAt(model.getOffsetAt(start) + text.length);
    const put = monaco.Range.fromPositions(start, end);
    this.showWords(put);
    const applied = targetIn(p.path, model, put);
    this.refollow(p, model, put);
    p.last = applied;
    p.put = [...p.put.filter((t) => t !== applied.text), applied.text];
    // Every reply about the passage: this is where their options go now, and only this one is in use.
    // Picked one: is that the task done? (Asked once; "Not yet" isn't asked again for this reply.)
    this.setAgent((a) => ({
      items: a.items.map((it) => {
        if (it.kind !== 'assistant' || !it.options || (it.id !== itemId && it.options.passage !== id)) return it;
        const options = { ...it.options, passage: id, target: applied, conflict: null, applied: it.id === itemId ? index : null };
        return it.id === itemId ? { ...it, options, taskCheck: it.taskCheck === 'dismissed' ? 'dismissed' : 'ask' } : { ...it, options };
      }),
    }));
  }

  /** The card's Cancel: the option stays out, the passage as it is. */
  dismissOptionConflict(itemId: string) {
    this.updateItem(itemId, (it) => (it.kind === 'assistant' && it.options ? { ...it, options: { ...it.options, conflict: null } } : it));
  }

  /** "New options for it as it is": the passage, as the author has changed it, asked about again in Options mode. */
  async optionsAgain(itemId: string) {
    const id = await this.passageOf(itemId);
    const sel = id ? await this.passageSelection(id) : null;
    if (!id || !sel) return this.toast('The passage can’t be found any more: select it and ask again.', 'error');
    this.dismissOptionConflict(itemId);
    await this.sendForOptions(OPTIONS_AGAIN_PROMPT, { id, sel });
  }

  /**
   * "More like this" on an option: as many new options again (the author's
   * count), for the same passage as it is now, starting from that one, for when
   * it's the closest but not there yet. Again from the new ones, until one is.
   * What they asked for goes with it, so the assistant needn't remember it.
   * "Like this, but…" says what's still wrong (`but`): the new ones change that.
   */
  async moreLikeOption(itemId: string, index: number, but = '') {
    const item = this.state.agent.items.find((i) => i.id === itemId);
    if (item?.kind !== 'assistant' || !item.options) return;
    const option = parseOptions(item.text).options[index];
    if (option?.text == null || !option.complete) return;
    await this.placing.get(itemId);
    const id = await this.passageOf(itemId);
    const sel = id ? await this.passageSelection(id) : null;
    if (id && !sel) return this.toast('The passage can’t be found any more: select it and ask again.', 'error');
    // Nothing was selected for these (a title, say): as a follow-up typed in the box.
    const asked = optionsAskedFor(this.state.agent.items, itemId);
    await this.sendForOptions(moreLikePrompt({ n: option.n, label: option.label, text: option.text }, this.state.settings.optionCount, asked, but), id && sel ? { id, sel } : null);
  }

  /** `message` in Options mode, about `passage` as it is now; a reply running in another mode finishes first, as from the selection bar. */
  private async sendForOptions(message: string, passage: { id: string; sel: SourceSelection } | null) {
    if (this.state.agent.mode !== 'options') await this.untilIdle();
    if (!(await this.enterMode('options'))) return;
    if (passage) this.setAgent({ attachments: [{ id: uid('a'), label: selectionLabel(passage.sel), selection: passage.sel, passage: passage.id }] });
    await this.send(message);
  }

  /** The turn failed, and its last words only said so (restatesError): the failure shows instead of them, as the answer. */
  private dropRestatedError(error: string) {
    const items = this.state.agent.items;
    const from = items.findLastIndex((it) => it.kind === 'user');
    const last = items.slice(from + 1).findLast((it) => it.kind !== 'notice');
    if (last?.kind === 'assistant' && restatesError(last.text, error)) this.setAgent((a) => ({ items: a.items.filter((it) => it.id !== last.id) }));
  }

  private agentError(message: string) {
    this.turnErrors.add(message);
    const m = this.state.agent.model;
    this.pushItem({
      kind: 'notice',
      id: uid('n'),
      tone: 'error',
      text: m ? `${m.providerID}/${m.id}: ${message}` : message,
      ...(this.state.agent.sessionId ? { action: { label: 'Resume', resume: true } } : {}),
    });
  }

  /**
   * A slash command typed in the message box ("/discuss", "/model sonnet"). True if the
   * text was a command (run, or explained), so it isn't sent to the assistant.
   */
  async runSlash(text: string): Promise<boolean> {
    const cmd = parseSlash(text);
    if (!cmd) return false;
    const say = (t: string, tone: 'info' | 'error' = 'info') => this.pushItem({ kind: 'notice', id: uid('n'), tone, text: t });
    switch (cmd.name) {
      case 'write':
      case 'ask':
      case 'chat':
      case 'discuss':
      case 'review':
      case 'options':
      case 'figures':
      case 'report':
        await this.setMode(cmd.name);
        // "/write make it shorter": that, sent in Write (back in the box if it can't go).
        if (cmd.arg && this.state.agent.mode === cmd.name && !(await this.send(cmd.arg))) this.fillComposer(cmd.arg);
        break;
      case 'auto':
        await this.setMode('auto');
        // "/auto tighten this": that, in the mode Auto picks for it.
        if (cmd.arg && this.state.agent.auto && !(await this.sendTyped(cmd.arg))) this.fillComposer(cmd.arg);
        break;
      case 'pin': {
        if (this.state.agent.auto) {
          say('Auto runs every message on your usual assistant, model and effort, whatever mode it picks: choose a mode to pin it to its own.', 'error');
          break;
        }
        const { mode } = this.state.agent;
        const label = modeConfig(mode).label;
        const had = this.state.agent.setups.pins[mode];
        if (!(await this.pinMode(mode, true))) say(`${label} mode can be pinned once the assistant has started.`, 'error');
        else {
          const setup = this.setupFor(mode);
          say(`${label} mode is pinned to ${setup ? setupLine(setup) : 'what’s in use'}${had ? ' already' : ': it keeps them whatever the other modes run on (/unpin to undo)'}.`);
        }
        break;
      }
      case 'unpin': {
        const { mode } = this.state.agent;
        const label = modeConfig(mode).label;
        if (!this.state.agent.setups.pins[mode]) say(`${label} mode isn’t pinned: it runs on your usual assistant, model and effort.`);
        else {
          say(`${label} mode isn’t pinned now: it runs on your usual assistant, model and effort.`);
          await this.pinMode(mode, false);
        }
        break;
      }
      case 'new':
        this.newTask();
        break;
      case 'done':
        if (!this.state.agent.taskId) say('There’s no task to finish yet.', 'error');
        else await this.finishTask();
        break;
      case 'compact':
        await this.compactTask();
        break;
      case 'stop':
        await this.cancel();
        break;
      case 'resume':
        if (!this.state.agent.stopped) say('Nothing to resume: the last turn wasn’t stopped.', 'error');
        else await this.resume();
        break;
      case 'model': {
        if (!cmd.arg) {
          say(`Model: ${this.state.agent.model?.id ?? 'the default'}. Switch with /model and part of a name, e.g. /model sonnet.`);
          break;
        }
        const recent = this.state.agent.recentModels;
        const found = this.state.agent.models.filter((m) => m.supportsTools && matchesQuery(m, cmd.arg));
        const pick = found.find((m) => recent.some((r) => r.providerID === m.providerID && r.id === m.id)) ?? found[0];
        if (!pick) say(`No model matches “${cmd.arg}”.`, 'error');
        else {
          await this.selectModel({ providerID: pick.providerID, id: pick.id });
          say(`Model: ${pick.name} (${pick.providerName}).`);
        }
        break;
      }
      case 'effort': {
        const { efforts, effort } = this.state.agent;
        if (!efforts.length) {
          say('This model has no effort setting.', cmd.arg ? 'error' : 'info');
          break;
        }
        const levels = efforts.map((o) => o.name).join(', ');
        if (!cmd.arg) {
          say(`Effort: ${efforts.find((o) => o.value === effort)?.name ?? 'not known'}. Change it with /effort and a level: ${levels}.`);
          break;
        }
        const pick = effortFor(cmd.arg, efforts);
        if (!pick) say(`This model's levels are ${levels}: “${cmd.arg}” isn't one of them.`, 'error');
        else if (await this.selectEffort(pick.value)) say(`Effort: ${pick.name}.`);
        break;
      }
      case 'assistant': {
        const names = ASSISTANTS.map((id) => ASSISTANT_NAMES[id]).join(', ');
        if (!cmd.arg) {
          say(`Assistant: ${ASSISTANT_NAMES[this.state.settings.assistant]}. Switch with /assistant and a name: ${names}.`);
          break;
        }
        const [id, ...more] = assistantsFor(cmd.arg);
        if (!id) say(`No assistant is called “${cmd.arg}”. Try ${names}.`, 'error');
        else if (more.length) say(`“${cmd.arg}” could be ${[id, ...more].map((a) => ASSISTANT_NAMES[a]).join(' or ')}: type more of the name.`, 'error');
        else if (id === this.state.settings.assistant) say(`${ASSISTANT_NAMES[id]} is the assistant already.`);
        else this.switchAssistant(id);
        break;
      }
      case 'permissions': {
        const preset = PERMISSION_WORDS[cmd.arg.toLowerCase()];
        if (!preset) say('Use /permissions ask, /permissions edit or /permissions readonly.', 'error');
        else this.updateSettings({ permissions: PRESETS[preset].permissions });
        break;
      }
      case 'fix':
        if (!this.state.review.comments.some((c) => c.status === 'open')) say('No open review comments to fix.', 'error');
        else await this.addressComments();
        break;
      case 'export':
        await this.exportPdf();
        break;
      case 'pdf':
        await this.openExportedPdf();
        break;
      case 'help':
        say(`Commands: ${SLASH_COMMANDS.map((c) => `/${c.name}${c.arg ? ` <${c.arg}>` : ''} — ${c.description}`).join('; ')}. Type @ to name a file or folder of the book (@chapters/intro.typ): it goes with the message.`);
        break;
      default:
        say(`There’s no /${cmd.name} command. Type / to see them all.`, 'error');
    }
    return true;
  }

  /** Carry on with a stopped or failed turn (with the model chosen now). */
  async resume() {
    const sessionId = this.state.agent.sessionId;
    if (!this.agent || !sessionId || this.state.agent.running) return;
    this.setAgent({ running: true, stopped: false, activity: { phase: 'sending', since: Date.now() } });
    this.turnStarts();
    await this.history.beforeAgent();
    try {
      await this.agent.resume(sessionId);
    } catch (e) {
      this.setAgent({ running: false, stopped: true });
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Couldn't resume: ${errorMessage(e)}` });
    }
  }

  private pushItem(item: ChatItem) {
    this.setAgent((a) => ({ items: [...a.items, item] }));
  }

  private updateItem(id: string, fn: (item: ChatItem) => ChatItem) {
    this.setAgent((a) => ({ items: a.items.map((it) => (it.id === id ? fn(it) : it)) }));
  }

  private async checkTurnEnded(delay: number) {
    await new Promise((r) => setTimeout(r, delay));
    const { sessionId, running } = this.state.agent;
    if (!running || !sessionId || !this.agent) return;
    try {
      if (!(await this.agent.isRunning(sessionId))) this.setAgent({ running: false });
    } catch {}
  }

  /** The progress line while a permission question waits, to go back to once it's answered. */
  private activityBeforeAsking: StudioState['agent']['activity'] = null;

  /** Permission requests answered by the app, and ones it gave back to the author (the reply failed). */
  private answered = new Set<string>();

  /**
   * Requests that only look although OpenCode asks ("ls figures 2>/dev/null",
   * "sed -n '205,242p' ch1.typ"; see `onlyLooks`): the app says yes for the
   * author. Background conversations are judged as read-only, whatever their mode.
   */
  private answerForAuthor(e: Extract<AgentEvent, { type: 'permission-asked' }>): boolean {
    const agent = this.agent;
    if (!agent || this.answered.has(e.requestId)) return false;
    const foreground = e.sessionId === this.state.agent.sessionId;
    const rules = sessionRules(this.state.settings.permissions, foreground ? modeConfig(this.state.agent.mode).readOnly : true, this.authorRules(this.taskOf(e.sessionId)));
    // OpenCode asks about any ">": one into its own working files is the rules' to allow (an ACP agent's ask has been through them).
    const scratch = e.action === 'shell' && e.resources.some((r) => r.includes(SCRATCH_DIR)) && decide(e.action, e.resources, rules, this.state.workspace?.root) === 'allow';
    if (!scratch && !onlyLooks(e.action, e.resources, rules)) return false;
    this.answered.add(e.requestId);
    agent.replyPermission(e.sessionId, e.requestId, 'once').catch(() => this.onAgentEvent(e)); // the author answers after all
    return true;
  }

  private onAgentEvent(e: AgentEvent) {
    if (e.type === 'connection') {
      this.setAgent({ connection: e.status });
      return;
    }
    // A conversation reading one chapter for a report: the read's own.
    const reader = this.readers.get(e.sessionId);
    if (reader) return reader(e);
    if (e.type === 'permission-asked' && this.answerForAuthor(e)) return;
    if (e.sessionId !== this.state.agent.sessionId) return this.backgroundEvent(e);
    switch (e.type) {
      case 'turn-started':
        // Also when a queued message starts the next turn by itself.
        this.setAgent((a) => ({ running: true, activity: a.activity ?? { phase: 'waiting', since: Date.now(), phaseSince: Date.now() } }));
        break;
      case 'turn-finished':
        this.setAgent({ running: false, stopped: e.outcome === 'failed' || e.outcome === 'interrupted' });
        // A whole-book report written at another effort: the conversation's own again.
        if (this.effortBack?.sessionId === e.sessionId) {
          const back = this.effortBack;
          this.effortBack = null;
          void this.agent?.switchEffort(back.sessionId, back.model, back.effort).catch(() => {});
        }
        if (e.outcome === 'failed') {
          if (e.error) this.dropRestatedError(e.error);
          // The same failure usually arrives first as a session error; show it once.
          if (!e.error || !this.turnErrors.has(e.error)) this.agentError(e.error ?? 'The agent stopped with an error.');
        } else if (e.outcome === 'interrupted') {
          this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: 'The request was interrupted.', action: { label: 'Resume', resume: true } });
        }
        break;
      case 'step-started':
        this.setActivity({ phase: 'waiting' });
        break;
      case 'inbox-delivered':
        this.queuedDelivered(e.inboxId);
        break;
      case 'form-asked':
        this.addQuestion(e.form);
        break;
      case 'form-settled':
        this.updateItem(e.formId, (it) =>
          it.kind === 'question' && (it.state === 'pending' || it.state === 'sending')
            ? { ...it, state: e.outcome === 'answered' ? 'answered' : e.outcome === 'withdrawn' ? 'expired' : 'dismissed' }
            : it,
        );
        if (this.state.agent.activity?.phase === 'asking') this.setActivity({ phase: 'waiting' });
        break;
      case 'step-finished':
        void this.checkTurnEnded(1500);
        break;
      case 'reasoning-delta': {
        const id = `${e.messageId}:r${e.ordinal}`;
        const now = Date.now();
        const waited = waitedFor(this.state.agent.activity, now);
        this.setActivity({ phase: 'thinking' });
        this.setAgent((a) => {
          const idx = a.items.findIndex((it) => it.id === id);
          if (idx < 0) return { items: [...a.items, { kind: 'thinking', id, text: e.delta, done: false, started: now, ended: now, waited }] };
          const items = a.items.slice();
          const it = items[idx] as Extract<ChatItem, { kind: 'thinking' }>;
          items[idx] = { ...it, text: it.text + e.delta, ended: now };
          return { items };
        });
        break;
      }
      case 'reasoning-ended': {
        const id = `${e.messageId}:r${e.ordinal}`;
        const now = Date.now();
        // Reasoning that came all at once: how long it took is unknown, the wait before it isn't.
        const waited = waitedFor(this.state.agent.activity, now);
        // Done thinking (that it showed), not yet saying anything else: a new wait.
        const phase = this.state.agent.activity?.phase;
        const shown = e.text.trim() || this.state.agent.items.some((it) => it.id === id);
        if (shown && this.state.agent.running && (phase === 'thinking' || phase === 'waiting')) this.setAgent((a) => ({ activity: a.activity && { ...a.activity, phase: 'waiting', phaseSince: now } }));
        this.setAgent((a) =>
          a.items.some((it) => it.id === id)
            ? { items: a.items.map((it) => (it.id === id && it.kind === 'thinking' ? { ...it, text: e.text || it.text, done: true, ended: it.ended ?? now } : it)) }
            : e.text.trim()
              ? { items: [...a.items, { kind: 'thinking', id, text: e.text, done: true, started: now, ended: now, waited }] }
              : {},
        );
        break;
      }
      case 'retry-scheduled':
        this.setActivity({ phase: 'retrying', retryAt: e.at, attempt: e.attempt, reason: e.message });
        break;
      case 'session-renamed':
        this.setAgent({ title: stockTitle(e.title) });
        break;
      case 'text-delta': {
        const id = `${e.messageId}:${e.ordinal}`;
        if (this.state.agent.activity?.phase !== 'writing') this.setActivity({ phase: 'writing' });
        this.setAgent((a) => {
          const idx = a.items.findIndex((it) => it.id === id);
          if (idx < 0) return { items: [...a.items, { kind: 'assistant', id, text: e.delta, done: false, ...this.newOptionsState() }] };
          const items = a.items.slice();
          const it = items[idx] as Extract<ChatItem, { kind: 'assistant' }>;
          items[idx] = { ...it, text: it.text + e.delta };
          return { items };
        });
        break;
      }
      case 'text-ended': {
        const id = `${e.messageId}:${e.ordinal}`;
        this.setAgent((a) =>
          a.items.some((it) => it.id === id)
            ? { items: a.items.map((it) => (it.id === id ? { ...it, text: e.text, done: true } : it)) }
            : { items: [...a.items, { kind: 'assistant', id, text: e.text, done: true, ...this.newOptionsState() }] },
        );
        this.replyEnded(id);
        this.addReplyQuestions(id, e.text);
        break;
      }
      case 'tool-started':
        this.setActivity({ phase: 'tool', label: toolActivity(e.name, undefined) });
        // Should the form event not arrive, look for the question ourselves.
        if (e.name === 'question') window.setTimeout(() => void this.syncQuestions(), 1500);
        this.toolCalls.set(e.callId, { name: e.name });
        this.pushItem({ kind: 'tool', id: e.callId, name: e.name, summary: '', status: 'running', detail: '', started: Date.now() });
        break;
      case 'tool-called':
        this.countRuleUse(this.taskOf(e.sessionId), e.callId, e.input);
        this.toolCalls.set(e.callId, { name: this.toolCalls.get(e.callId)?.name ?? '', input: e.input });
        this.setActivity({ phase: 'tool', label: toolActivity(this.toolCalls.get(e.callId)!.name, e.input, this.state.names) });
        this.updateItem(e.callId, (it) => (it.kind === 'tool' ? { ...it, input: e.input, summary: summarizeToolInput(e.input) } : it));
        break;
      case 'tool-succeeded': {
        this.setActivity({ phase: 'waiting' });
        const call = this.toolCalls.get(e.callId);
        this.toolCalls.delete(e.callId);
        const read = call && this.state.workspace ? readOf(this.state.workspace.root, call.name, call.input, e.output) : null;
        if (read) this.addAiRead(read);
        const note = call ? describeTool(call.name, call.input, this.state.names, e.output).note : undefined;
        this.updateItem(e.callId, (it) =>
          it.kind === 'tool'
            ? {
                ...it,
                status: 'done',
                detail: e.output.slice(0, 4000),
                note,
                ended: Date.now(),
                ...(read ? { summary: readLabel(read), read: { path: read.path, from: read.start, to: read.start + read.lines.length - 1 } } : {}),
              }
            : it,
        );
        break;
      }
      case 'tool-failed':
        this.setActivity({ phase: 'waiting' });
        this.updateItem(e.callId, (it) => (it.kind === 'tool' ? { ...it, status: 'failed', detail: e.error, ended: Date.now() } : it));
        break;
      case 'permission-asked':
        this.pushItem({
          kind: 'permission',
          id: e.requestId,
          action: e.action,
          resources: e.resources,
          patches: e.patches,
          state: 'pending',
        });
        // Nothing runs until the author answers: say so, not "Running…".
        this.activityBeforeAsking = this.state.agent.activity;
        this.setActivity({ phase: 'asking' });
        break;
      case 'permission-replied':
        this.updateItem(e.requestId, (it) =>
          // An "always" the app kept reaches the assistant as "once" (OpenCode says so back).
          it.kind === 'permission' && !(it.state === 'always' && e.reply === 'once') ? { ...it, state: (['once', 'always', 'reject'].includes(e.reply) ? e.reply : 'reject') as 'once' } : it,
        );
        if (this.state.agent.activity?.phase === 'asking' && this.activityBeforeAsking) {
          const { since: _since, ...before } = this.activityBeforeAsking;
          this.setActivity(e.reply === 'reject' ? { phase: 'waiting' } : before);
        }
        this.activityBeforeAsking = null;
        break;
      case 'session-error':
        if (!this.turnErrors.has(e.message)) this.agentError(e.message);
        break;
      case 'usage':
        break;
    }
  }

  async refreshViewportInset() {
    try {
      const g = await ipc.nativeGeometry('main');
      // Measured, not assumed: the webview less the page's viewport, in points.
      const [, , width, height] = (g?.webviewFrame ?? []) as number[];
      const inset = (frame: number | undefined, css: number) => {
        const d = (frame ?? 0) - css * this.zoomFactor;
        return d > 2 ? Math.round(d) : 0; // the viewport is whole CSS pixels
      };
      const next = { top: inset(height, innerHeight), left: inset(width, innerWidth) };
      if (next.top !== this.viewportInset.top || next.left !== this.viewportInset.left) {
        this.viewportInset = next;
        window.dispatchEvent(new Event('studio-layout'));
      }
      // As tall as macOS's own title bar (its buttons are centred in that), and
      // clear of the buttons, which full screen takes away.
      const safeTop = (g?.webviewSafeAreaInsets as { top?: number } | undefined)?.top;
      const buttons = g?.windowButtons as [number, number, number, number] | null | undefined;
      this.titleBar = { height: safeTop || 32, buttons: buttons ? buttons[2] + 10 : 0 };
      this.applyTitleBar();
    } catch {
      // Non-macOS or unavailable: no inset, and a native title bar above ours.
    }
  }

  /**
   * The title bar is sized in points whatever the zoom, since macOS draws the
   * window's buttons in it at one size. What's in the bar never gets smaller
   * than at 100% (as in VS Code, whose title bar doesn't zoom out), and grows
   * with the zoom above it: `--titlebar-scale` undoes a zoom below 100%. The
   * status bar uses it too, being in the window's corners, which are in points.
   */
  private applyTitleBar() {
    const style = document.documentElement.style;
    style.setProperty('--titlebar-height', `${this.titleBar.height / this.zoomFactor}px`);
    style.setProperty('--titlebar-buttons', `${this.titleBar.buttons / this.zoomFactor}px`);
    style.setProperty('--titlebar-scale', `${Math.max(1, 1 / this.zoomFactor)}`);
  }

  // ---- settings -------------------------------------------------------------------

  /** Settings, at `page` if given (else the one last shown). */
  openSettings(page?: SettingsPage) {
    this.store.set({ settingsOpen: true, settingsPage: page ?? null });
    this.syncPreviewVisibility();
  }

  closeSettings() {
    this.store.set({ settingsOpen: false });
    this.syncPreviewVisibility();
    this.events.emit('focus-editor');
  }

  /** `restart`: another assistant starts at once, with a new chat (else its caller starts it; the author's switches carry the chat over: switchAssistant). */
  updateSettings(patch: Partial<AppSettings>, { write = true, restart = true } = {}) {
    const before = this.state.settings;
    const settings = { ...before, ...patch };
    saveSettings(settings);
    this.store.set({ settings });
    if (write) this.scheduleConfigWrite();
    if (settings.previewPages !== before.previewPages) this.configurePreview();
    if (PROOFING_KEYS.some((k) => JSON.stringify(settings[k]) !== JSON.stringify(before[k]))) this.proofing.recheckAll();
    if (settings.agentStyle !== before.agentStyle) void this.applyAgentStyle(`The assistant is ${agentStyleInfo(settings.agentStyle).label} from your next message.`);
    if (JSON.stringify(settings.permissions) !== JSON.stringify(before.permissions)) this.permissionsApplied = this.applyPermissions();
    else if (rulesDiffer(settings, before)) this.permissionsApplied = this.applyPermissions({ notice: false });
    if (settings.assistant !== before.assistant && this.state.workspace && restart) {
      // Another program's conversations: start a new one with it.
      this.newSession();
      void this.restartAgent();
    }
  }

  /** A conversation is at work (shown or in the background): switching assistant would stop it. */
  get assistantBusy() {
    const a = this.state.agent;
    return a.running || Object.values(a.background).some((t) => t.running);
  }

  /**
   * Another program as the writing assistant (Settings, the chat's assistant
   * menu, /assistant, the assistant's own tools): the chat carries on with it,
   * as with another model, and its next message takes the chat so far.
   */
  switchAssistant(id: AssistantId, why: 'switch' | 'tool' = 'switch'): boolean {
    if (id === this.state.settings.assistant) return true;
    if (this.assistantBusy) {
      this.toast(`The assistant is working: stop it, or let it finish, then switch to ${ASSISTANT_NAMES[id]}.`, 'error');
      return false;
    }
    // The assistant from now on (this mode's own, if it's pinned), with its own model until one is picked.
    this.saveSetup(this.ownerOf(this.state.agent.mode), { assistant: id, model: null, effort: null });
    if (this.state.workspace) void this.handOverTo(id, why);
    else this.updateSettings({ assistant: id });
    return true;
  }

  /** Settings ▸ Tools: check again which programs are in use (e.g. after installing one). */
  async refreshTools() {
    this.store.set({ tools: await ipc.toolsStatus() });
  }

  /**
   * Settings ▸ Tools: run this program for a tool ('' to find it automatically).
   * The Rust side reads the path from the settings file, so that's written at
   * once; then whatever runs the tool starts again with it, in the background
   * and one restart at a time.
   */
  async setToolPath(tool: ToolName, path: string) {
    const p = path.trim();
    if (p === (this.state.settings.toolPaths[tool] ?? '')) return;
    if (this.state.configFile?.error) {
      this.toast('The settings file has a mistake (see Settings ▸ General), so this can’t be saved until it’s fixed.', 'error');
      return;
    }
    const { [tool]: _, ...others } = this.state.settings.toolPaths;
    this.updateSettings({ toolPaths: p ? { ...others, [tool]: p } : others }, { write: false });
    window.clearTimeout(this.configTimer);
    await this.writeConfig();
    await this.refreshTools();
    if (!this.state.workspace) return;
    if (tool === 'git') {
      if (this.state.history.status === 'unavailable') void this.history.start(this.historyExcludes());
      this.scheduleGitRefresh(0);
      return;
    }
    const restart = tool === 'tinymist' ? () => this.restartTypst() : () => this.restartAgent();
    this.toolRestarts = this.toolRestarts.then(restart).catch(() => {});
  }
  private toolRestarts = Promise.resolve();

  // ---- the author's rules (command-rules.ts) ---------------------------------------------

  /** The author's command rules where they apply: every book's, this book's, and the task's (`taskId`, whichever assistant it's with). */
  commandRules(taskId: string | null = this.state.agent.taskId): CommandRule[] {
    const app = this.state.settings;
    const book = this.state.project.settings;
    const task = taskId ? this.state.taskRules[taskId] : undefined;
    const rules = (patterns: string[] | undefined, effect: RuleEffect, scope: RuleScope) => (patterns ?? []).map((pattern): CommandRule => ({ pattern, effect, scope }));
    return [
      ...rules(app.alwaysAllow, 'allow', 'all'),
      ...rules(book.alwaysAllow, 'allow', 'book'),
      ...rules(task?.alwaysAllow, 'allow', 'task'),
      ...rules(app.neverAllow, 'deny', 'all'),
      ...rules(book.neverAllow, 'deny', 'book'),
    ];
  }

  /** A conversation's rules on top of the kinds of action: the author's commands, and what they allowed for the task. */
  private authorRules(taskId: string | null): PermissionRule[] {
    return [...commandPermissionRules(this.commandRules(taskId)), ...(taskId ? (this.state.taskRules[taskId]?.actions ?? []) : [])];
  }

  /** When a rule was made and how often it's been used. */
  ruleStat(r: CommandRule, taskId = this.state.agent.taskId): RuleStat | undefined {
    return this.state.ruleStats[this.ruleStatKey(r, taskId)];
  }

  private ruleStatKey(r: CommandRule, taskId: string | null) {
    return ruleKey(r, r.scope === 'book' ? (this.state.workspace?.root ?? '') : r.scope === 'task' ? (taskId ?? '') : '');
  }

  private setRuleStats(update: (stats: Record<string, RuleStat>) => void) {
    const ruleStats = { ...this.state.ruleStats };
    update(ruleStats);
    this.store.set({ ruleStats });
    try {
      localStorage.setItem(RULE_STATS_KEY, JSON.stringify(ruleStats));
    } catch {
      // Counts are a nicety.
    }
  }

  private updateTaskRules(taskId: string, update: (t: TaskRules) => TaskRules) {
    this.store.set((s) => ({ taskRules: { ...s.taskRules, [taskId]: update(s.taskRules[taskId] ?? { alwaysAllow: [], actions: [] }) } }));
  }

  /** The conversation's rules, brought up to date (the last change's, awaited by whoever made it). */
  private permissionsApplied: Promise<void> = Promise.resolve();

  /**
   * Let commands run without asking (`allow`) or never (`deny`): for this task,
   * in this book (its .foreword.json) or in every book (the settings file).
   * The conversation has them at once.
   */
  async rememberCommands(patterns: string[], scope: RuleScope, effect: RuleEffect = 'allow') {
    const key = effect === 'allow' ? 'alwaysAllow' : 'neverAllow';
    const { taskId } = this.state.agent;
    const add = (list: string[] | undefined) => [...new Set([...(list ?? []), ...patterns])];
    if (scope === 'task') {
      if (!taskId || effect !== 'allow') throw new Error('A task’s rules are for commands to allow, in a conversation.');
      this.updateTaskRules(taskId, (t) => ({ ...t, alwaysAllow: add(t.alwaysAllow) }));
      this.permissionsApplied = this.applyPermissions({ notice: false });
    } else if (scope === 'book') {
      const errors = await this.updateProjectSettings({ [key]: add(this.state.project.settings[key]) });
      if (errors.length) throw new Error(errors.join(' '));
    } else this.updateSettings({ [key]: add(this.state.settings[key]) });
    const now = Date.now();
    this.setRuleStats((stats) => {
      for (const pattern of patterns) {
        const k = this.ruleStatKey({ pattern, effect, scope }, taskId);
        stats[k] ??= { created: now, uses: 0, last: 0 };
      }
    });
    await this.permissionsApplied;
  }

  /** Take rules back; asking again from the next request. */
  async forgetCommands(patterns: string[], scope: RuleScope, effect: RuleEffect = 'allow') {
    const key = effect === 'allow' ? 'alwaysAllow' : 'neverAllow';
    const { taskId } = this.state.agent;
    const without = (list: string[] | undefined) => (list ?? []).filter((p) => !patterns.includes(p));
    if (scope === 'task') {
      if (taskId) this.updateTaskRules(taskId, (t) => ({ ...t, alwaysAllow: without(t.alwaysAllow) }));
      this.permissionsApplied = this.applyPermissions({ notice: false });
    } else if (scope === 'book') {
      const errors = await this.updateProjectSettings({ [key]: without(this.state.project.settings[key]) });
      if (errors.length) throw new Error(errors.join(' '));
    } else this.updateSettings({ [key]: without(this.state.settings[key]) });
    await this.permissionsApplied;
  }

  /** What "always" keeps for a request: the command rules the card chose, or else this kind of request for the task. */
  private async rememberFor(item: Extract<ChatItem, { kind: 'permission' }>, taskId: string, remember?: { patterns: string[]; scope: RuleScope; label: string }): Promise<Remembered> {
    if (remember?.patterns.length) {
      await this.rememberCommands(remember.patterns, remember.scope);
      return { scope: remember.scope, label: remember.label, patterns: remember.patterns, actions: [] };
    }
    const actions = taskAllowance(item.action, item.resources);
    this.updateTaskRules(taskId, (t) => ({ ...t, actions: [...t.actions, ...actions] }));
    this.permissionsApplied = this.applyPermissions({ notice: false });
    await this.permissionsApplied;
    return { scope: 'task', label: remember?.label ?? taskAllowanceWords(item.action, item.resources), patterns: [], actions };
  }

  /** Take back what an "always" kept (`restore`: put it back). */
  async forgetRemembered(itemId: string, restore = false) {
    const item = this.state.agent.items.find((it) => it.id === itemId);
    const r = item?.kind === 'permission' ? item.remembered : undefined;
    const { taskId } = this.state.agent;
    if (!r || !!r.removed === !restore) return;
    try {
      if (r.patterns.length) await (restore ? this.rememberCommands(r.patterns, r.scope) : this.forgetCommands(r.patterns, r.scope));
      if (r.actions.length && taskId) {
        const same = (a: PermissionRule) => r.actions.some((b) => JSON.stringify(a) === JSON.stringify(b));
        this.updateTaskRules(taskId, (t) => ({ ...t, actions: restore ? [...t.actions, ...r.actions] : t.actions.filter((a) => !same(a)) }));
        this.permissionsApplied = this.applyPermissions({ notice: false });
        await this.permissionsApplied;
      }
      this.updateItem(itemId, (it) => (it.kind === 'permission' && it.remembered ? { ...it, remembered: { ...it.remembered, removed: !restore } } : it));
    } catch (e) {
      this.toast(`Couldn't change the rule: ${errorMessage(e)}`, 'error');
    }
  }

  /** Requests still waiting that the author's rules now answer (the same command, asked again meanwhile). */
  private answerCovered() {
    const { sessionId, taskId } = this.state.agent;
    if (!sessionId) return;
    const rules = sessionRules(this.state.settings.permissions, modeConfig(this.state.agent.mode).readOnly, this.authorRules(taskId));
    for (const it of this.state.agent.items) {
      if (it.kind !== 'permission' || it.state !== 'pending' || it.local || decide(it.action, it.resources, rules, this.state.workspace?.root) !== 'allow') continue;
      this.updateItem(it.id, (x) => (x.kind === 'permission' ? { ...x, byRule: true } : x));
      void this.replyPermission(it.id, 'once');
    }
  }

  /**
   * The author's rules that let a command run without asking: those that cover
   * it, made before it ran (`at`), where the kinds of action alone would have asked.
   */
  rulesThatAllowed(command: string, at = Infinity): CommandRule[] {
    const readOnly = modeConfig(this.state.agent.mode).readOnly;
    if (decide('shell', [command], sessionRules(this.state.settings.permissions, readOnly), this.state.workspace?.root) === 'allow') return [];
    return rulesUsed(command, this.commandRules()).filter((r) => r.effect === 'allow' && (this.ruleStat(r)?.created ?? 0) <= at);
  }

  /**
   * How the rules see one command of a line: it only looks (never asks), the
   * kinds of action allow it, a rule of the author's does, it needs asking, or
   * it may never run.
   */
  commandStatus(command: string): 'looks' | 'allowed' | 'rule' | 'asks' | 'never' {
    const readOnly = modeConfig(this.state.agent.mode).readOnly;
    const effect = decide('shell', [command], sessionRules(this.state.settings.permissions, readOnly, this.authorRules(this.state.agent.taskId)), this.state.workspace?.root);
    if (effect === 'deny') return 'never';
    if (effect === 'ask') return 'asks';
    if (this.rulesThatAllowed(command).length) return 'rule';
    return decide('shell', [command], sessionRules(PRESETS.readonly.permissions, true)) === 'allow' ? 'looks' : 'allowed';
  }

  /**
   * The rules the assistant keeps of its own, which let it act without asking
   * (so Foreword never sees those requests): Codex's rules files, and
   * Claude Code's settings in the book's .claude folder and in ~/.claude, for
   * the tools it doesn't ask the app about anyway. Read only.
   */
  async assistantOwnRules(): Promise<{ path: string; inBook: boolean; rules: OwnRule[] }[]> {
    const kind = this.state.settings.assistant;
    if (kind !== 'claude' && kind !== 'codex') return [];
    const files: { path: string; text: string; inBook: boolean }[] = [];
    if (kind === 'claude' && this.state.workspace) {
      for (const path of ['.claude/settings.local.json', '.claude/settings.json']) {
        const text = await ipc.fsRead(path).then((f) => f.text, () => null);
        if (text) files.push({ path, text, inBook: true });
      }
    }
    for (const f of await ipc.assistantRuleFiles(kind).catch(() => [])) files.push({ ...f, inBook: false });
    // Claude Code asks the app about commands, edits, reads and the web whatever its rules say (CLAUDE_ASKS);
    // a skill's commands and edits ask too. Its MCP tools are what still act unasked.
    const stillUnasked = (r: OwnRule) => kind !== 'claude' || (!r.command && !(CLAUDE_ASKS as readonly string[]).includes(r.text.replace(/\(.*$/s, '')) && /^mcp__/.test(r.text));
    return files
      .map((f) => ({ path: f.path, inBook: f.inBook, rules: (kind === 'claude' ? claudeRules : codexRules)(f.text).filter((r) => r.effect === 'allow' && stillUnasked(r)) }))
      .filter((f) => f.rules.length);
  }

  /** Commands it ran: how often each rule let one run. */
  private counted = new Set<string>();
  private countRuleUse(taskId: string, callId: string, input: unknown) {
    const command = input && typeof input === 'object' ? (input as { command?: unknown }).command : undefined;
    if (typeof command !== 'string' || this.counted.has(callId)) return;
    const used = rulesUsed(command, this.commandRules(taskId)).filter((r) => r.effect === 'allow');
    if (!used.length) return;
    this.counted.add(callId);
    const now = Date.now();
    this.setRuleStats((stats) => {
      for (const r of used) {
        const k = this.ruleStatKey(r, taskId);
        const was = stats[k] ?? { created: 0, uses: 0, last: 0 };
        stats[k] = { ...was, uses: was.uses + 1, last: now };
      }
    });
  }

  // ---- the settings file (~/.foreword/settings.json) ---------------------------------

  /** The file's last known text (to notice edits made elsewhere) and its parsed object (to keep unknown keys). */
  private config: { text: string | null; raw: Record<string, unknown> } = { text: null, raw: {} };
  /** The preview's whole book or one chapter, from when the settings file had it for every window (null: it didn't). */
  private formerPreviewScope: PreviewScope | null = null;
  private configTimer: number | undefined;
  /** Foreword's first start on this Mac: no settings kept here yet. */
  private readonly firstStart = !settingsSaved();

  /** Read the settings file; with none yet, write it from the settings this machine had. */
  async loadConfig() {
    try {
      const { path, text } = await ipc.configRead();
      this.store.set({ configFile: { path, error: null } });
      if (text === null) {
        this.config = { text: null, raw: {} };
        // An assistant this Mac already has, rather than OpenCode, which it may not.
        if (this.firstStart) {
          const setups = await ipc.assistantsStatus().catch(() => null);
          if (setups) this.updateSettings({ assistant: firstAssistant(setups) }, { write: false });
        }
        this.scheduleConfigWrite(0);
        return;
      }
      if (text === this.config.text) return;
      const parsed = parseConfig(text);
      if (parsed.error) {
        // Keep using the last good settings, and leave the file alone until it's fixed.
        this.config = { text, raw: this.config.raw };
        this.store.set({ configFile: { path, error: parsed.error } });
        return;
      }
      this.config = { text, raw: parsed.raw };
      // Where a book that never chose starts: the whole book or one chapter, as the file had it for every window.
      this.formerPreviewScope ??= formerPreviewScope(parsed.raw);
      // A window keeps the assistant its mode runs on: the file has the one another window switched to.
      const own = this.setupFor(this.state.agent.mode) ? { assistant: this.state.settings.assistant } : {};
      this.updateSettings({ ...parsed.settings, ...own }, { write: false });
      if (parsed.zoom && Math.abs(parsed.zoom - this.state.zoom) > 0.001) await this.setZoom(parsed.zoom, { persist: false, write: false });
    } catch (e) {
      console.warn('settings file: read failed', e);
    }
  }

  private scheduleConfigWrite(delay = 300) {
    window.clearTimeout(this.configTimer);
    this.configTimer = window.setTimeout(() => void this.writeConfig(), delay);
  }

  private async writeConfig() {
    if (this.state.configFile?.error) return; // a broken file is the author's to fix
    const text = serializeConfig(this.config.raw, this.state.settings, this.state.zoom);
    if (text === this.config.text) return;
    try {
      await ipc.configWrite(text);
      this.config = { text, raw: JSON.parse(text) };
    } catch (e) {
      console.warn('settings file: write failed', e);
    }
  }

  async openConfigFile() {
    try {
      await this.writeConfig();
      await ipc.configOpen();
    } catch (e) {
      this.toast(`Couldn't open the settings file: ${errorMessage(e)}`, 'error');
    }
  }

  /** Apply the permission settings to the current conversation, and say so in the chat. */
  /** Give the conversation the permissions and rules as they are now; `notice`: say so in the chat (not for a rule the author just made there). */
  private async applyPermissions({ notice = true } = {}) {
    const { sessionId, taskId } = this.state.agent;
    if (!sessionId || !this.agent) return;
    const permissions = this.state.settings.permissions;
    try {
      await this.agent.setPermissions(sessionId, permissions, modeConfig(this.state.agent.mode).readOnly, this.authorRules(taskId));
      if (notice) this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: describePermissions(permissions) });
      // A rule made in Settings, or a kind of action now allowed, answers what's waiting for it.
      this.answerCovered();
    } catch (e) {
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Couldn't change permissions for this conversation: ${errorMessage(e)}` });
    }
  }

  // ---- project settings (.foreword.json) -----------------------------------------

  /** Read the project file. With `restartIfNeeded`, restart Typst when an entry/font/output setting changed on disk. */
  async loadProjectSettings({ restartIfNeeded = false } = {}) {
    let text: string | null = null;
    let hash: string | null = null;
    try {
      const file = await ipc.fsRead(PROJECT_FILE);
      text = file.text;
      hash = file.hash;
    } catch (e) {
      if (!isCmdError(e) || e.kind !== 'notFound') {
        this.store.set((s) => ({ project: { ...s.project, error: errorMessage(e) } }));
        return;
      }
    }
    if (hash !== null && hash === this.state.project.hash) return; // our own write echoing back
    const before = this.state.project.settings;
    const parsed = parseProjectSettings(text);
    this.store.set({ project: { settings: parsed.settings, raw: parsed.raw, hash, error: parsed.error } });
    if (restartIfNeeded && needsRestart(before, parsed.settings)) await this.applyEntryAndRestart(parsed.settings);
    if (before.language !== parsed.settings.language || JSON.stringify(before.proofRules) !== JSON.stringify(parsed.settings.proofRules)) this.proofing.recheckAll();
    void this.refreshTypstLanguage();
    if (rulesDiffer(before, parsed.settings)) this.permissionsApplied = this.applyPermissions({ notice: false });
  }

  /** The colour VS Code's Peacock gives the book, which the window wears until the book has its own. */
  async loadPeacockColor() {
    const root = this.state.workspace?.root;
    const text = await ipc
      .fsRead(VSCODE_SETTINGS)
      .then((f) => f.text)
      .catch(() => null);
    if (this.state.workspace?.root === root) this.store.set({ peacockColor: peacockColor(text) });
  }

  private bookColorTimer = 0;

  /**
   * The book's colour: a colour, "none", or null for VS Code's Peacock colour
   * (if any). The window wears it at once; it's saved in the book's settings a
   * moment later, so dragging in the colour picker writes the file once.
   */
  setBookColor(color: string | null) {
    this.store.set((s) => ({ project: { ...s.project, settings: { ...s.project.settings, color: color ?? undefined } } }));
    clearTimeout(this.bookColorTimer);
    this.bookColorTimer = window.setTimeout(async () => {
      const errors = await this.updateProjectSettings({ color: color ?? undefined });
      if (!errors.length) return;
      this.toast(errors.join(' '), 'error');
      // Back to what the file says.
      this.store.set((s) => ({ project: { ...s.project, settings: parseProjectSettings(JSON.stringify(s.project.raw)).settings } }));
    }, 400);
  }

  /** Save project settings; returns validation or write errors (empty on success). */
  async updateProjectSettings(patch: ProjectSettings): Promise<string[]> {
    const ws = this.state.workspace;
    if (!ws) return ['No project is open.'];
    const { project } = this.state;
    if (project.error) return [project.error];
    const next = { ...project.settings, ...patch };
    const errors = validateProjectSettings(next, ws.files.filter((f) => f.endsWith('.typ')));
    if (errors.length) return errors;
    const text = serializeProjectSettings(project.raw, patch);
    try {
      const hash = await ipc.fsWrite(PROJECT_FILE, text, project.hash);
      const parsed = parseProjectSettings(text);
      this.store.set({ project: { settings: parsed.settings, raw: parsed.raw, hash, error: null } });
    } catch (e) {
      if (isCmdError(e) && e.kind === 'conflict') {
        await this.loadProjectSettings();
        return [`${PROJECT_FILE} changed on disk; reloaded it. Try again.`];
      }
      return [`Couldn't save ${PROJECT_FILE}: ${errorMessage(e)}`];
    }
    if (needsRestart(project.settings, next)) await this.applyEntryAndRestart(next);
    if (rulesDiffer(project.settings, next)) this.permissionsApplied = this.applyPermissions({ notice: false });
    if ('language' in patch || 'proofRules' in patch) this.proofing.recheckAll();
    return [];
  }

  private async applyEntryAndRestart(settings: ProjectSettings) {
    const ws = this.state.workspace;
    if (!ws) return;
    const entry = settings.entryPoint && ws.files.includes(settings.entryPoint) ? settings.entryPoint : ws.entry;
    if (entry !== ws.entry) this.store.set({ workspace: { ...ws, entry } });
    await this.restartTypst();
  }

  /** Export the entry point to PDF through Tinymist, after saving open edits. */
  async exportPdf() {
    const ws = this.state.workspace;
    if (!ws || this.state.exporting) return;
    if (!this.typst.running) {
      this.toast('Export needs the Typst preview running. Restart the preview and try again.', 'error');
      return;
    }
    // Code examples that aren't up to date would print "not run" / "out of date" notes in the PDF.
    const stale = this.code.problems();
    if (stale.length) {
      const answer = await message(
        `${stale.length} code example${stale.length > 1 ? 's are' : ' is'} not up to date, so the PDF would show that:\n\n${stale.slice(0, 8).join('\n')}${stale.length > 8 ? '\n…' : ''}`,
        { title: 'Code examples', kind: 'warning', buttons: { yes: 'Run them, then export', no: 'Export anyway', cancel: 'Cancel' } },
      );
      if (answer === 'Cancel') return;
      if (answer === 'Yes' || answer === 'Run them, then export') await this.code.runAll({ onlyStale: true });
    }
    // A reference that goes nowhere stops Typst (only the preview sets it in red).
    const broken = this.refList;
    if (broken.length) {
      const list = broken.slice(0, 8).map((p) => `${p.link ? `<${p.name}>` : `@${p.name}`} in ${p.path.slice(p.path.lastIndexOf('/') + 1)}, line ${p.line + 1}`);
      const answer = await message(
        `${broken.length === 1 ? 'A reference goes' : `${broken.length} references go`} nowhere, so Typst will stop at ${broken.length === 1 ? 'it' : 'them'}:\n\n${list.join('\n')}${broken.length > 8 ? '\n…' : ''}`,
        { title: 'References', kind: 'warning', buttons: { yes: 'Show me', no: 'Export anyway', cancel: 'Cancel' } },
      );
      if (answer === 'Cancel') return;
      if (answer === 'Yes' || answer === 'Show me') {
        const [p] = broken;
        await this.openFile(p.path);
        const range = new monaco.Range(p.line + 1, p.character + 1, p.endLine + 1, p.endCharacter + 1);
        this.editor?.setSelection(range);
        this.editor?.revealRangeInCenterIfOutsideViewport(range);
        this.editor?.focus();
        return;
      }
    }
    // Where to save it: the Save dialog, starting where this book was last saved.
    const target = await this.pickExportPath(await this.defaultExportPath());
    if (!target) return;
    this.store.set({ exporting: true });
    try {
      const failures = (await this.docs?.saveAll()) ?? [];
      if (failures.length) throw new Error(`couldn't save ${failures.map((f) => f.path).join(', ')}`);
      // The book's main file, also while the preview shows the cover.
      const path = await this.typst.exportPdf(ws.entry ? `${ws.root}/${ws.entry}` : undefined);
      const rel = path.startsWith(ws.root + '/') ? path.slice(ws.root.length + 1) : path;
      const saved = await ipc.exportCopy(rel, target);
      this.rememberExportPath(saved);
      this.lastExport = saved;
      const name = saved.slice(saved.lastIndexOf('/') + 1);
      this.toast(`Saved “${name}” in ${tildePath(saved.slice(0, saved.lastIndexOf('/')))}`, 'info', [
        { label: 'Open', run: () => void this.openPdf(saved) },
        { label: 'Show in Finder', run: () => void ipc.revealPdf(saved).catch((e) => this.toast(errorMessage(e), 'error')) },
      ]);
      void this.refreshFiles();
    } catch (e) {
      this.toast(`Export failed: ${errorMessage(e)}`, 'error');
    } finally {
      this.store.set({ exporting: false });
    }
  }

  /**
   * The book's names for its files: headings of the .typ files and the order the
   * main file includes them. With `only`, just those files are re-read. Also
   * the imports the chat's snippets are set with.
   */
  private async refreshNames(only?: string[]) {
    const ws = this.state.workspace;
    if (!ws) return;
    const typ = ws.files.filter((f) => f.endsWith('.typ'));
    const titles = only ? { ...this.state.names.titles } : {};
    const unnumbered = new Set(only ? this.unnumberedFiles : []);
    const contents = only ? { ...this.state.contents } : {};
    const uses = new Map(only ? this.fileUses : []);
    const included = new Map(only ? this.includeLines : []);
    const root = this.typstRoot();
    for (const f of only ? only.filter((p) => p.endsWith('.typ')) : typ) {
      const text = await this.currentText(f).catch(() => null);
      const heading = text == null ? null : firstHeading(text);
      if (heading) titles[f] = heading;
      else delete titles[f];
      if (text != null && unnumberedHeading(text)) unnumbered.add(f);
      else unnumbered.delete(f);
      if (text != null) contents[f] = fileContents(text);
      else delete contents[f];
      if (text != null) uses.set(f, fileUses(text));
      else uses.delete(f);
      if (text != null) included.set(f, includeLines(text, f, root));
      else included.delete(f);
    }
    const main = ws.entry ? await this.currentText(ws.entry).catch(() => null) : null;
    const includes = main && ws.entry ? mainIncludes(main, ws.entry, root) : [];
    const chapters = includes.map((x) => x.file);
    // Unnumbered too: what the main file includes with heading numbers off around it (a preface, an afterword).
    const front = includes.filter((x) => x.unnumbered).map((x) => x.file);
    const prelude = ws.entry ? snippetPrelude(ws.entry, (p) => uses.get(p), root) : '';
    const was = this.state.snippetBook;
    const snippetBook = prelude ? (was?.root === root && was.prelude === prelude ? was : { root, prelude }) : null;
    if (this.state.workspace?.root !== ws.root) return;
    this.unnumberedFiles = unnumbered;
    this.fileUses = uses;
    this.includeLines = included;
    this.store.set({ names: { root: ws.root, entry: ws.entry, chapters, titles, unnumbered: [...new Set([...unnumbered, ...front])] }, contents, snippetBook });
  }

  /** The files whose own text turns heading numbers off before their first heading (refreshNames keeps it). */
  private unnumberedFiles = new Set<string>();

  /** What each .typ file imports and includes (refreshNames keeps it), for the snippets' imports. */
  private fileUses = new Map<string, FileUses>();

  /** The files each .typ file includes, and on which line (refreshNames keeps it): which file a section's file is in, for the + menu. */
  private includeLines = new Map<string, { file: string; line: number }[]>();

  /** The last PDF exported in this session (Open Exported PDF). */
  lastExport: string | null = null;

  openEpubDialog() {
    if (!this.state.workspace?.entry) return;
    this.store.set({ epubOpen: true });
    this.syncPreviewVisibility();
  }

  closeEpubDialog() {
    this.store.set({ epubOpen: false });
    this.syncPreviewVisibility();
  }

  /** An exported EPUB in Finder, or opened (Books adds it to its library). */
  async revealEpub(path: string, open = false) {
    await ipc.epubReveal(path, open).catch((e) => this.toast(errorMessage(e), 'error'));
  }

  /** The Save dialog for Export EPUB (replaced in self-tests). */
  pickEpubPath: (defaultPath: string) => Promise<string | null> = async (defaultPath) => {
    const picked = await saveDialog({ title: 'Export EPUB', defaultPath, filters: [{ name: 'EPUB', extensions: ['epub'] }] });
    if (!picked) return null;
    return /\.epub$/i.test(picked) ? picked : `${picked}.epub`;
  };

  /** Where the EPUB goes by default: beside this book's last PDF, else in Documents, named for the book. */
  async defaultEpubPath(): Promise<string> {
    const pdf = await this.defaultExportPath();
    return pdf.replace(/\.pdf$/i, '.epub');
  }

  /**
   * Export EPUB (epub/): reflowing text, or fixed layout (every page as
   * typeset). "auto" picks per book: fixed for a picture book or a paper, for
   * a book with math on most pages, or when the reflowing export fails;
   * reflowing text otherwise. Says which it made, why, and what didn't carry over.
   */
  async exportEpub(choice: 'auto' | EpubKind, target: string): Promise<EpubResult> {
    const ws = this.state.workspace;
    if (!ws?.entry) throw new Error('This book has no main file.');
    const failures = (await this.docs?.saveAll()) ?? [];
    if (failures.length) throw new Error(`couldn't save ${failures.map((f) => f.path).join(', ')}`);
    const entry = ws.entry;
    const main = (await this.currentText(entry)) ?? '';
    const names = namesFromMain(main);
    const title = names.title || ws.name;
    const root = this.typstRoot() || '.';
    const fonts = absoluteFontPaths(this.state.project.settings, ws.root);
    const id = await bookId(ws.root);

    let kind: EpubKind = choice === 'fixed' ? 'fixed' : 'reflow';
    let why = choice === 'fixed' ? 'you chose fixed layout' : choice === 'reflow' ? 'you chose reflowing text' : 'it’s mostly text, so it reflows to fit any screen';
    const fixedWhy = choice === 'auto' ? fixedFor({ files: ws.files, main }) : null;
    if (fixedWhy) [kind, why] = ['fixed', fixedWhy];
    let html: { html: string | null; warnings: string[]; errors: string[] } | null = null;
    if (kind === 'reflow') {
      html = await ipc.epubHtml(entry, epubSource(main).source, root, fonts);
      if (!html.html) [kind, why] = ['fixed', `the reflowing export didn’t work for this book (${html.errors[0] ?? 'Typst stopped'}), so every page stays as typeset`];
      else if (choice === 'auto' && mathHeavy(html.html)) [kind, why] = ['fixed', 'it has math on most pages, which e-readers can’t reflow well'];
    }

    const files: EpubFile[] = [{ name: 'META-INF/container.xml', text: CONTAINER_XML }];
    const items: ManifestItem[] = [{ id: 'nav', href: 'nav.xhtml', mediaType: 'application/xhtml+xml', properties: 'nav' }];
    const toc: { title: string; href: string }[] = [];
    let lang = /#set text\([^)]*lang:\s*"([a-z-]+)"/i.exec(main)?.[1] ?? 'en';
    let lost: string[] = [];
    let temp: string | null = null;
    try {
      if (kind === 'reflow' && html?.html) {
        const book = splitBook(html.html);
        lang = book?.lang ?? lang;
        const parts = book ? [...(book.front.trim() ? [{ file: null as string | null, body: book.front }] : []), ...book.chapters] : [{ file: null as string | null, body: html.html }];
        items.push({ id: 'css', href: 'style.css', mediaType: 'text/css' });
        files.push({ name: 'OEBPS/style.css', text: EPUB_CSS });
        // Each part's pictures made its own (their ids, and files instead of data: URLs), then links between parts.
        let pictures = 0;
        const bodies = parts.map((part, i) => {
          const { html: body, images } = extractImages(uniqueSvgIds(part.body, `s${i + 1}-`), pictures);
          for (const img of images) {
            items.push({ id: `image-${++pictures}`, href: img.name, mediaType: img.mediaType });
            files.push({ name: `OEBPS/${img.name}`, base64: img.base64 });
          }
          return body;
        });
        const linked = linkParts(
          bodies,
          parts.map((_, i) => chapterFile(i + 1)),
        );
        parts.forEach((part, i) => {
          const n = i + 1;
          const body = linked[i];
          // A chapter's title is its first heading (as the chat names it), else "Chapter 3".
          const number = book && part.file ? book.chapters.findIndex((c) => c.file === part.file) + 1 : n;
          const chapterTitle = part.file ? (this.state.names.titles[resolveRef(entry, part.file, this.typstRoot()) ?? ''] ?? `Chapter ${number}`) : title;
          const href = chapterFile(n);
          files.push({ name: `OEBPS/${href}`, text: xhtmlPage({ title: chapterTitle, lang, body: toXhtml(part.file ? chapterHead(body, chapterTitle) : body), type: part.file ? 'bodymatter' : 'frontmatter' }) });
          items.push({ id: `part-${n}`, href, mediaType: 'application/xhtml+xml', spine: true, ...(/<svg[\s>]/.test(body) ? { properties: 'svg' } : {}) });
          toc.push({ title: chapterTitle, href });
        });
        lost = didntCarryOver(html.warnings);
      } else {
        const pages = await ipc.epubPages(entry, root, fonts);
        temp = pages.dir;
        if (!pages.pages.length) throw new Error(pages.errors[0] ?? 'Typst made no pages');
        const pad = (n: number) => String(n).padStart(3, '0');
        pages.pages.forEach((p, i) => {
          const n = i + 1;
          const image = `images/page-${pad(n)}.svg`;
          files.push({ name: `OEBPS/${image}`, temp: p.file });
          items.push({ id: `image-${n}`, href: image, mediaType: 'image/svg+xml', ...(n === 1 ? { properties: 'cover-image' } : {}) });
          const href = `page-${pad(n)}.xhtml`;
          files.push({ name: `OEBPS/${href}`, text: fixedPage({ n, lang, image, width: p.width, height: p.height }) });
          items.push({ id: `page-${n}`, href, mediaType: 'application/xhtml+xml', spine: true });
        });
        const chapters = pages.toc.filter((t) => t.level === 1 && t.page >= 1 && t.page <= pages.pages.length);
        for (const t of chapters.length ? chapters : [{ title, page: 1 }]) toc.push({ title: t.title, href: `page-${pad(t.page)}.xhtml` });
      }
      files.push({ name: 'OEBPS/nav.xhtml', text: navPage({ lang, entries: toc }) });
      files.push({ name: 'OEBPS/content.opf', text: packageOpf({ id, title, author: names.author, lang, modified: new Date(), fixed: kind === 'fixed', items }) });
      const path = await ipc.epubWrite(target, files);
      return { path, kind, why, lost, chapters: toc.length };
    } finally {
      if (temp) void ipc.epubDone(temp).catch(() => {});
    }
  }

  /** The Save dialog for Export PDF (replaced in self-tests, which can't click native dialogs). */
  pickExportPath: (defaultPath: string) => Promise<string | null> = async (defaultPath) => {
    const picked = await saveDialog({ title: 'Export PDF', defaultPath, filters: [{ name: 'PDF', extensions: ['pdf'] }] });
    if (!picked) return null;
    return /\.pdf$/i.test(picked) ? picked : `${picked}.pdf`;
  };

  private exportTargets() {
    return readJson<Record<string, string>>(EXPORT_TARGETS_KEY) ?? {};
  }

  /** Where this book was last saved; else Documents/<title>.pdf. */
  private async defaultExportPath(): Promise<string> {
    const ws = this.state.workspace!;
    const last = this.exportTargets()[ws.root];
    if (last) return last;
    const main = ws.entry ? await this.currentText(ws.entry) : null;
    const title = (main ? namesFromMain(main).title : null) || ws.name;
    const file = `${title.replace(/[/\\:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Book'}.pdf`;
    const dir = await documentDir().catch(() => ws.root);
    return `${dir.replace(/\/$/, '')}/${file}`;
  }

  private rememberExportPath(path: string) {
    const root = this.state.workspace?.root;
    // Self-tests share this storage with the author's app: never record their paths.
    if (!root || this.state.launch?.selftestOut) return;
    writeJson(EXPORT_TARGETS_KEY, { ...this.exportTargets(), [root]: path });
  }

  /**
   * The book's latest PDF, in the PDF viewer: where it was last exported to,
   * else the export folder, else next to the main file.
   */
  async openExportedPdf() {
    const ws = this.state.workspace;
    if (!ws?.entry) return;
    const stem = ws.entry.replace(/\.typ$/, '');
    const name = `${stem.slice(stem.lastIndexOf('/') + 1)}.pdf`;
    const outputDir = this.state.project.settings.outputDir?.trim().replace(/^\.\/+/, '').replace(/\/+$/, '');
    const candidates = [
      this.lastExport ?? this.exportTargets()[ws.root],
      outputDir ? `${outputDir}/${name}` : null,
      `${stem}.pdf`,
    ].filter((p): p is string => !!p);
    for (const path of candidates) {
      try {
        await this.pdfViewer(path);
        return;
      } catch {
        // Not there: the next place.
      }
    }
    this.toast('There’s no PDF of this book yet.', 'info', [{ label: 'Export PDF…', run: () => void this.exportPdf() }]);
  }

  /** Opens a PDF in the viewer; fails if it doesn't exist (replaced in self-tests, which mustn't open windows). */
  pdfViewer: (path: string) => Promise<void> = (path) => ipc.openPdf(path);

  /** Open a PDF (book-relative or absolute) in Preview (or the author's PDF viewer). */
  async openPdf(path: string) {
    try {
      await this.pdfViewer(path);
    } catch (e) {
      this.toast(`Couldn't open ${path}: ${errorMessage(e)}`, 'error');
    }
  }

  /** Opens a picture in the book in Preview (replaced in self-tests, which mustn't open windows). */
  pictureViewer: (path: string) => Promise<void> = (path) => ipc.openPicture(path);

  /** Open a picture in the book (PNG, JPEG…) in Preview: the editor can't show it. */
  async openPicture(path: string) {
    try {
      await this.pictureViewer(path);
    } catch (e) {
      this.toast(`Couldn't open ${path}: ${errorMessage(e)}`, 'error');
    }
  }

  // ---- the assistant's own tools: Foreword's settings (studio-tools.ts) ----------

  private toolsUrl: Promise<string | null> | null = null;
  /** What the tools asked for, to do when the assistant's reply ends. */
  private idleQueue: (() => unknown)[] = [];
  /** An assistant the tools switched to, and its model and effort, for when it has started. */
  private toolSwitch: { assistant: AssistantId; from: AssistantId; choice: ModelChoice } | null = null;

  /** This window's address for the tools (served once; null if they can't be). */
  studioToolsUrl(): Promise<string | null> {
    this.toolsUrl ??= (async () => {
      const page = new Channel<{ id: number; body: string }>();
      page.onmessage = ({ id, body }) =>
        void handleMcp(body, this.toolsHost).then(
          (answer) => ipc.mcpReply(id, answer),
          () => ipc.mcpReply(id, null),
        );
      try {
        return await ipc.mcpServe(page);
      } catch (e) {
        console.warn('Foreword’s tools for the assistant are off:', e);
        return null;
      }
    })();
    return this.toolsUrl;
  }

  /** The author's yes to an assistant's own ask about a settings tool, by tool (when): used once, by the tool. */
  private studioApprovals = new Map<string, number>();
  /** Foreword's own asks, waiting: their answers. */
  private localAsks = new Map<string, (yes: boolean) => void>();

  /**
   * The author's yes for a settings change at Ask. When the assistant asked
   * (Claude Code, OpenCode), the author's answer to that is it; otherwise (Codex
   * asks no one about these tools) a card in the chat, the same as an
   * assistant's. Not answered in 50 s: the assistant would stop waiting for the
   * tool, so it hears so, and the card goes.
   */
  private async approveStudioChange(tool: string, what: string): Promise<'yes' | 'no' | 'unanswered'> {
    const given = this.studioApprovals.get(tool);
    this.studioApprovals.delete(tool);
    if (given && Date.now() - given < 120_000) return 'yes';
    const id = uid('ask');
    const answer = new Promise<boolean | null>((resolve) => {
      this.localAsks.set(id, resolve);
      setTimeout(() => resolve(null), 50_000);
    });
    this.pushItem({ kind: 'permission', id, action: STUDIO_TOOL_ACTION, resources: [tool, what], patches: [], state: 'pending', local: true });
    this.activityBeforeAsking = this.state.agent.activity;
    this.setActivity({ phase: 'asking' });
    this.events.emit('show-agent-pane');
    const yes = await answer;
    this.localAsks.delete(id);
    if (yes === null) this.setAgent((a) => ({ items: a.items.filter((it) => it.id !== id) }));
    if (this.state.agent.activity?.phase === 'asking' && this.activityBeforeAsking) {
      const { since: _since, ...before } = this.activityBeforeAsking;
      this.setActivity(yes ? before : { phase: 'waiting' });
    }
    this.activityBeforeAsking = null;
    return yes === null ? 'unanswered' : yes ? 'yes' : 'no';
  }

  private answerLocalAsk(id: string, yes: boolean) {
    this.updateItem(id, (it) => (it.kind === 'permission' ? { ...it, state: yes ? 'once' : 'reject' } : it));
    this.localAsks.get(id)?.(yes);
  }

  readonly toolsHost: StudioHost = {
    state: () => {
      const a = this.state.agent;
      return {
        settings: this.state.settings,
        zoom: this.state.zoom,
        previewScope: this.state.previewScope,
        assistant: this.state.settings.assistant,
        models: a.models,
        model: a.model,
        efforts: a.efforts,
        effort: a.effort,
        mode: a.auto ? 'auto' : a.mode,
        permission: this.state.settings.permissions.settings,
      };
    },
    approve: (tool, what) => this.approveStudioChange(tool, what),
    changePreferences: (patch, zoom, previewScope) => {
      if (Object.keys(patch).length) this.updateSettings(patch);
      if (zoom !== undefined) void this.setZoom(zoom);
      // This window's, as the switch above the preview (a file on its own stays, if that's what it shows).
      if (previewScope && !this.state.previewFile) void this.showInPreview(previewScope);
      else if (previewScope) this.store.set({ previewScope });
    },
    whenIdle: (run) => {
      if (this.state.agent.running) this.idleQueue.push(run);
      else void run();
    },
    switchAssistant: (assistant, choice) => {
      this.toolSwitch = { assistant, from: this.state.settings.assistant, choice };
      if (!this.switchAssistant(assistant, 'tool')) this.toolSwitch = null;
    },
    chooseModel: async (choice) => {
      const said = await this.chooseFromTools(choice);
      if (said) this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: `As the assistant was asked: ${said}.` });
    },
    setMode: (mode) => this.setMode(mode),
    openSettings: (page) => this.openSettings(page),
    book: {
      preview: () => {
        const { previewFile, previewChapter, names, compile } = this.state;
        return {
          shows: this.showsCover() ? { kind: 'cover' } : previewFile ? { kind: 'file', file: previewFile } : previewChapter ? { kind: 'chapter', chapter: fileName(previewChapter, names) } : { kind: 'book' },
          pages: compile.pages ?? null,
          status: compile.status,
        };
      },
      settled: () => this.typesetSettled(),
      pageImages: (pages, ppi) => this.typst.pageImages(pages, ppi),
      outline: () => {
        const o = this.pageOutline;
        return o && { headings: this.pageHeadings(o.items), stale: o.typeset < this.typesets };
      },
      problems: () =>
        [...this.diagnostics.entries()]
          .filter(([path]) => !path.endsWith(CHAPTER_PREVIEW_NAME))
          .flatMap(([path, list]) =>
            list
              .filter((d) => d.severity === 1 || d.severity === 2)
              .map((d): BookProblem => ({ path, line: d.range.start.line + 1, column: d.range.start.character + 1, severity: d.severity === 1 ? 'error' : 'warning', message: d.message })),
          )
          .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column),
      profile: () => this.bookProfile(),
      comments: async () => {
        const rows: CommentRow[] = [];
        for (const c of this.state.review.comments) {
          if (c.status === 'resolved') continue;
          const text = await this.currentText(c.path);
          const at = text == null ? null : locate(text, c);
          rows.push({ id: c.id, path: c.path, line: at && text != null ? text.slice(0, at[0]).split('\n').length : null, quote: c.quote, text: c.text, status: c.status });
        }
        return rows;
      },
    },
  };

  /**
   * Once Tinymist has caught up: a file changed on disk a moment ago reaches it
   * through its watcher (or the editor's merge), then it typesets. False if it's
   * still at it after 20 s (a long book's first typeset can take that).
   */
  private async typesetSettled(): Promise<boolean> {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const deadline = Date.now() + 20_000;
    const sinceDisk = Date.now() - this.lastDiskChange;
    if (sinceDisk < 700) await wait(700 - sinceDisk);
    while (this.state.compile.status === 'compiling' || this.state.preview.status === 'starting') {
      if (Date.now() > deadline) return false;
      await wait(100);
    }
    return true;
  }

  /** Tinymist's outline as a list, each heading with where it's written (the files in reading order, then the main file). */
  private pageHeadings(items: OutlineItem[]): PageHeading[] {
    const flat: PageHeading[] = [];
    const walk = (list: OutlineItem[], level: number) => {
      for (const it of list) {
        flat.push({ level, title: String(it.title ?? '').trim(), page: Number(it.position?.page_no) || 0 });
        walk(Array.isArray(it.children) ? it.children : [], level + 1);
      }
    };
    walk(items, 1);
    const { names, contents } = this.state;
    const files = [...names.chapters, ...(names.entry ? [names.entry] : [])];
    const written = files.flatMap((path) => (contents[path]?.headings ?? []).map((h) => ({ path, line: h.line, title: h.title })));
    const at = whereWritten(flat, written);
    return flat.map((h, i) => (at[i] ? { ...h, at: at[i] } : h));
  }

  /** The reply that asked is over: what the tools asked for, in order. */
  private async runWhenIdle() {
    for (let run = this.idleQueue.shift(); run; run = this.idleQueue.shift()) {
      try {
        await run();
      } catch (e) {
        this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Couldn’t change that: ${errorMessage(e)}` });
      }
    }
  }

  /** The model and effort the tools asked for: what came of it, in words ("model Sonnet 5.5, effort High"). */
  private async chooseFromTools({ model, effort }: ModelChoice): Promise<string> {
    const said: string[] = [];
    if (model) {
      const { models, recentModels } = this.state.agent;
      const usable = models.filter((m) => m.supportsTools);
      let pick: ModelInfo | undefined;
      if (model.toLowerCase() === 'default') {
        const own = await this.agent?.defaultModel().catch(() => null);
        pick = usable.find((m) => m.id === 'default') ?? (own ? usable.find((m) => m.providerID === own.providerID && m.id === own.id) : undefined);
      } else {
        const found = usable.filter((m) => matchesQuery(m, model));
        pick = usable.find((m) => m.id === model) ?? found.find((m) => recentModels.some((r) => r.providerID === m.providerID && r.id === m.id)) ?? found[0];
      }
      if (pick) {
        await this.selectModel({ providerID: pick.providerID, id: pick.id });
        said.push(`model ${pick.name}`);
      } else said.push(`no model like “${model}”, so the model is unchanged`);
    }
    if (effort) {
      const { efforts } = this.state.agent;
      const level = effortFor(effort, efforts);
      if (!efforts.length) said.push('this model has no effort setting');
      else if (!level) said.push(`the effort is unchanged (“${effort}” isn’t one of ${efforts.map((e) => e.name).join(', ')})`);
      else if (await this.selectEffort(level.value)) said.push(`effort ${level.name}`);
    }
    return said.join(', ');
  }

  /** Started the assistant the tools switched to: its model and effort, and a word in the new conversation. */
  private async afterToolSwitch() {
    const pending = this.toolSwitch;
    if (!pending || pending.assistant !== this.state.settings.assistant) return;
    this.toolSwitch = null;
    const said = await this.chooseFromTools(pending.choice);
    const model = this.state.agent.models.find((m) => m.providerID === this.state.agent.model?.providerID && m.id === this.state.agent.model?.id);
    const effort = this.state.agent.efforts.find((e) => e.value === this.state.agent.effort);
    const now = said || [model && `model ${model.name}`, effort && `effort ${effort.name}`].filter(Boolean).join(', ');
    this.pushItem({
      kind: 'notice',
      id: uid('n'),
      tone: 'info',
      text: `${ASSISTANT_NAMES[pending.assistant]} is the writing assistant now${now ? ` (${now})` : ''}, as you asked, and this task carries on with it: ${this.carryOverWords()}.`,
    });
  }

  // ---- writing style guide (WRITING_STYLE.md) --------------------------------------

  private styleDismissKey() {
    return `studio.styleGuideDismissed:${this.state.workspace?.root ?? ''}`;
  }

  /** Read WRITING_STYLE.md; with `updateSession`, push the new text to the running conversation. */
  async loadStyleGuide({ updateSession = false } = {}) {
    let text: string | null = null;
    try {
      text = (await ipc.fsRead(STYLE_GUIDE_FILE)).text;
    } catch {}
    const changed = text !== this.styleGuideText;
    this.styleGuideText = text;
    const dismissed = (() => {
      try {
        return localStorage.getItem(this.styleDismissKey()) === '1';
      } catch {
        return false;
      }
    })();
    this.store.set((s) => ({ styleGuide: { ...s.styleGuide, exists: text !== null, chars: text?.length ?? 0, dismissed } }));
    const { sessionId } = this.state.agent;
    if (!updateSession || !changed || !sessionId || !this.agent) return;
    try {
      if (text?.trim()) await this.agent.setInstructions(sessionId, STYLE_INSTRUCTIONS_KEY, styleInstructions(text));
      else await this.agent.removeInstructions(sessionId, STYLE_INSTRUCTIONS_KEY);
      // The draft says it's ready when its turn ends (afterStyleDraft).
      if (sessionId === this.state.styleGuide.drafting) return;
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: text?.trim() ? `Using the updated ${STYLE_GUIDE_FILE}.` : `${STYLE_GUIDE_FILE} was removed; no style guide in use.` });
    } catch (e) {
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Couldn't update the style guide for this conversation: ${errorMessage(e)}` });
    }
  }

  // ---- how the assistant talks (Settings ▸ Assistant, AGENT_STYLE.md) ----------------

  /** Read AGENT_STYLE.md; with `updateSession`, give the conversation what it says now. */
  async loadAgentStyle({ updateSession = false } = {}) {
    let text: string | null = null;
    try {
      text = (await ipc.fsRead(AGENT_STYLE_FILE)).text;
    } catch {}
    const before = this.agentStyleText;
    this.agentStyleText = text;
    this.store.set({ agentStyleFile: { exists: text !== null, says: agentStyleSays(text) } });
    if (!updateSession || text === before) return;
    const says = agentStyleSays(text);
    // Only comments, as a new file is, then and now: nothing for the assistant changed.
    if (!says && !agentStyleSays(before)) return;
    await this.applyAgentStyle(says ? `Using the updated ${AGENT_STYLE_FILE}.` : `${AGENT_STYLE_FILE} says nothing now; the assistant talks as Settings ▸ Assistant says.`);
  }

  /** How to talk with the author, as it is now, for the conversation shown; `notice` says what changed. */
  private async applyAgentStyle(notice: string) {
    const { sessionId } = this.state.agent;
    if (!sessionId || !this.agent) return;
    const text = agentStyleInstructions(this.state.settings.agentStyle, this.agentStyleText);
    try {
      if (text) await this.agent.setInstructions(sessionId, AGENT_STYLE_KEY, text);
      else await this.agent.removeInstructions(sessionId, AGENT_STYLE_KEY);
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text: notice });
    } catch (e) {
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'error', text: `Couldn't change how the assistant talks in this conversation: ${errorMessage(e)}` });
    }
  }

  /** Open AGENT_STYLE.md, made from its template first if the book has none. */
  async openAgentStyle() {
    if (!this.state.workspace) return;
    if (!this.state.agentStyleFile.exists) {
      try {
        await ipc.fsWrite(AGENT_STYLE_FILE, AGENT_STYLE_TEMPLATE, null);
      } catch (e) {
        this.toast(`Couldn't write ${AGENT_STYLE_FILE}: ${errorMessage(e)}`, 'error');
        return;
      }
      await this.refreshFiles();
      await this.loadAgentStyle();
    }
    await this.openFile(AGENT_STYLE_FILE);
  }

  openStyleTemplates() {
    this.store.set({ styleTemplatesOpen: true });
    this.syncPreviewVisibility();
  }

  closeStyleTemplates() {
    this.store.set({ styleTemplatesOpen: false });
    this.syncPreviewVisibility();
  }

  /**
   * WRITING_STYLE.md from a template (style-guides/; Blank has a prompt under each
   * heading), named for the book, and open it. Over a guide that's there, asked
   * first: History keeps the one it replaces.
   */
  async createStyleGuideFromTemplate(templateId = 'blank') {
    const ws = this.state.workspace;
    if (!ws) return false;
    const template = STYLE_TEMPLATES.find((t) => t.id === templateId) ?? STYLE_TEMPLATES[STYLE_TEMPLATES.length - 1];
    const title = (await this.bookMeasurements().catch(() => null))?.title ?? ws.name;
    const there = await ipc.fsRead(STYLE_GUIDE_FILE).catch(() => null);
    if (there) {
      const ok = await this.confirmAction(
        `This replaces your ${STYLE_GUIDE_FILE} with the ${template.name} template. History keeps the guide you have now, so you can go back to it.`,
        'Replace the style guide?',
        'Replace',
      );
      if (!ok) return false;
      await this.docs?.saveAll();
      await this.history.checkpoint().catch(() => null);
    }
    try {
      await ipc.fsWrite(STYLE_GUIDE_FILE, template.text(title), there?.hash ?? null);
    } catch (e) {
      this.toast(`Couldn't write ${STYLE_GUIDE_FILE}: ${errorMessage(e)}`, 'error');
      return false;
    }
    this.closeStyleTemplates();
    await this.loadStyleGuide({ updateSession: true });
    await this.refreshFiles();
    await this.reloadFromDisk(STYLE_GUIDE_FILE).catch(() => {});
    await this.openFile(STYLE_GUIDE_FILE);
    return true;
  }

  /** Instructions for the next message's conversation, which the author doesn't see (set by draftStyleGuide). */
  private pendingBrief: { key: string; text: string } | null = null;

  /** The guide's text when its draft began: the draft is done when the file is there and different. */
  private styleDraftBefore: string | null = null;

  /**
   * "Draft from my chapters": a task of its own, in Write mode, that reads the
   * manuscript, may ask a question or two about the book, and writes the guide.
   * The chat shows the author a short message; the brief goes with it as that
   * conversation's instructions, out of sight.
   */
  async draftStyleGuide({ kind = 'draft' as StyleDraftKind, request = '' } = {}) {
    const a = this.state.agent;
    if (!this.agent || a.status !== 'ready' || a.running) return false;
    if (a.sessionId || a.items.length) this.newSession();
    await this.enterMode('write');
    this.styleDraftBefore = this.styleGuideText;
    // How the author has rewritten the assistant's text: the guide should ask for that (a revision changes only what they ask).
    const revisions = kind === 'revise' ? [] : await this.authorRevisions();
    const brief =
      kind === 'revise'
        ? styleReviseBrief()
        : kind === 'interview'
          ? styleInterviewBrief({ revisions, existing: this.state.styleGuide.exists })
          : styleDraftBrief({ revisions, ...(kind === 'redraft' ? { redraft: { authorChanges: await this.guideAuthorChanges() } } : {}) });
    this.pendingBrief = { key: STYLE_DRAFT_KEY, text: brief };
    this.store.set((s) => ({ styleGuide: { ...s.styleGuide, drafting: '', draftKind: kind } }));
    const sent = await this.send(kind === 'revise' ? styleReviseMessage(request) : kind === 'interview' ? STYLE_INTERVIEW_MESSAGE : kind === 'redraft' ? STYLE_REDRAFT_MESSAGE : STYLE_DRAFT_MESSAGE);
    this.pendingBrief = null;
    this.store.set((s) => ({ styleGuide: { ...s.styleGuide, drafting: sent ? this.state.agent.sessionId : null } }));
    return sent;
  }

  /** A turn of the draft ended: once the guide is written, it opens in the editor. */
  private async afterStyleDraft(sessionId: string | null) {
    if (!sessionId || sessionId !== this.state.styleGuide.drafting) return;
    const kind = this.state.styleGuide.draftKind;
    await this.loadStyleGuide();
    const text = this.styleGuideText;
    if (!text?.trim() || text === this.styleDraftBefore) {
      // A revision that changed nothing (the guide said so already): it's over, unless it asked something first.
      const asking = this.state.agent.sessionId === sessionId && this.state.agent.items.some((it) => it.kind === 'question' && it.state === 'pending');
      if (kind === 'revise' && !asking) this.store.set((s) => ({ styleGuide: { ...s.styleGuide, drafting: null } }));
      return;
    }
    this.store.set((s) => ({ styleGuide: { ...s.styleGuide, drafting: null } }));
    // What the author says next in this task changes the guide as they ask, rather than writing it all again.
    if (kind !== 'revise') await this.agent?.setInstructions(sessionId, STYLE_DRAFT_KEY, styleReviseBrief()).catch((e) => console.warn('style guide: the revision brief', e));
    await this.refreshFiles();
    await this.openFile(STYLE_GUIDE_FILE);
    if (this.state.agent.sessionId === sessionId) {
      const text =
        kind === 'revise'
          ? `Your style guide is changed, and open in the editor (${STYLE_GUIDE_FILE}). Say here if anything else should change.`
          : `${this.styleDraftBefore !== null ? `Your new style guide is open in the editor (${STYLE_GUIDE_FILE}); History keeps the one before.` : `Your style guide is open in the editor (${STYLE_GUIDE_FILE}).`} Every message follows it from now on. Say here what should change, or change it yourself.`;
      this.pushItem({ kind: 'notice', id: uid('n'), tone: 'info', text });
    }
  }

  /** "Revise…": the author says what should change, and the assistant changes that in the guide, in a task of its own, keeping the rest. */
  async reviseStyleGuide() {
    if (!this.state.styleGuide.exists) return false;
    const request = await this.prompt({
      title: 'Revise the style guide',
      label: 'What should change?',
      placeholder: STYLE_REVISE_PLACEHOLDER,
      okLabel: 'Revise',
      multiline: true,
      help: `The assistant changes just that in ${STYLE_GUIDE_FILE}, in a task of its own, and leaves the rest as it is. History keeps this version.`,
    });
    if (!request?.trim()) return false;
    return this.draftStyleGuide({ kind: 'revise', request });
  }

  /** "Redraft…": the guide isn't quite right. Asked first: it's written again (History keeps this one). */
  async redraftStyleGuide() {
    if (!this.state.styleGuide.exists) return this.draftStyleGuide();
    const ok = await this.confirmAction(
      `The assistant reads your chapters again and rewrites ${STYLE_GUIDE_FILE}, keeping the rules you wrote or changed yourself. History keeps this version, so you can go back to it.`,
      'Redraft the style guide?',
      'Redraft',
    );
    if (ok) await this.draftStyleGuide({ kind: 'redraft' });
  }

  /** "Interview me": the guide from the author's answers. Over a guide that's there, asked first (History keeps it). */
  async interviewStyleGuide() {
    if (this.state.styleGuide.exists) {
      const ok = await this.confirmAction(
        `The assistant asks you how the book should read, then writes ${STYLE_GUIDE_FILE} again from your answers, keeping the rules you wrote yourself. History keeps this version, so you can go back to it.`,
        'Write the style guide by interview?',
        'Interview me',
      );
      if (!ok) return;
    }
    await this.draftStyleGuide({ kind: 'interview' });
  }

  /**
   * How the author rewrote the assistant's text, from History, newest first:
   * for each of the assistant's recent versions, the passages it wrote in the
   * book's Typst files that the author then changed by hand, as they left them
   * before an assistant next changed that file (or as they are now), so later
   * assistant changes never count as the author's. Changes of spacing only, and
   * the style guide itself, are left out.
   */
  async authorRevisions(): Promise<AuthorRevision[]> {
    if (this.state.history.status !== 'ready') return [];
    const out: AuthorRevision[] = [];
    try {
      const agents = (await ipc.historyList(400)).filter((v) => v.kind === 'agent' && v.parent).slice(0, 40);
      /** Per file, the assistant's next version that changed it (newer than the one being looked at). */
      const next = new Map<string, Version>();
      const flat = (t: string) => t.replace(/\s+/g, ' ').trim();
      for (const v of agents) {
        const paths = (await ipc.historyChanges(v.parent, v.id)).filter((c) => c.status !== 'D' && c.path.endsWith('.typ')).map((c) => c.path);
        for (const path of paths) {
          if (out.length >= 12) break;
          const edit = await this.aiEditOf(v, path);
          const lines = edit?.blocks.filter((b) => b.to > b.from).map((b) => ({ from: b.from + 1, to: b.to })) ?? [];
          const later = next.get(path);
          const left = later ? await ipc.historyFile(later.parent!, path).catch(() => null) : await this.currentText(path).catch(() => null);
          if (!edit || !lines.length || left == null) continue;
          for (const e of authorEdits(path, edit.after.join('\n'), left, lines)) if (flat(e.wrote) !== flat(e.now)) out.push({ path, wrote: e.wrote, now: e.now });
        }
        for (const path of paths) next.set(path, v);
      }
    } catch (e) {
      console.warn('style guide: the author’s revisions', e);
    }
    return out.slice(0, 12);
  }

  /**
   * What the author changed in the guide since an assistant last wrote it (theirs,
   * to keep): null when no assistant ever wrote it, undefined when History can't say.
   */
  private async guideAuthorChanges(): Promise<GuideChange[] | null | undefined> {
    if (this.state.history.status !== 'ready') return undefined;
    try {
      const written = (await ipc.historyList(200, STYLE_GUIDE_FILE)).find((v) => v.kind === 'agent');
      if (!written) return null;
      const edit = await this.aiEditOf(written, STYLE_GUIDE_FILE);
      const current = (await ipc.fsRead(STYLE_GUIDE_FILE)).text;
      if (!edit) return undefined;
      const lines = edit.blocks.filter((b) => b.to > b.from).map((b) => ({ from: b.from + 1, to: b.to }));
      return authorEdits(STYLE_GUIDE_FILE, edit.after.join('\n'), current, lines).map((e) => ({ wrote: e.wrote, now: e.now }));
    } catch (e) {
      console.warn('style guide: History', e);
      return undefined;
    }
  }

  dismissStyleGuidePrompt() {
    try {
      localStorage.setItem(this.styleDismissKey(), '1');
    } catch {}
    this.store.set((s) => ({ styleGuide: { ...s.styleGuide, dismissed: true } }));
  }

  // ---- zoom -----------------------------------------------------------------------

  /** ⌘= / ⌘− / ⌘0. The same press can arrive as a key event and as a menu event; apply it once. */
  async zoom(action: ZoomAction, source: 'key' | 'menu') {
    const now = performance.now();
    if (source === 'menu' && this.lastZoom.action === action && now - this.lastZoom.at < 300) return;
    this.lastZoom = { action, at: now };
    await this.setZoom(nextZoom(this.state.zoom, action));
  }

  async setZoom(factor: number, { persist = true, write }: { persist?: boolean; write?: boolean } = {}) {
    write ??= persist;
    this.zoomFactor = factor;
    const applied = await ipc.setUiZoom(factor);
    this.zoomFactor = applied;
    this.applyTitleBar();
    this.store.set({ zoom: applied });
    if (persist) writeJson(ZOOM_KEY, applied);
    if (write) this.scheduleConfigWrite();
    monaco.editor.remeasureFonts();
    window.dispatchEvent(new Event('studio-layout')); // re-place the preview webview
  }

  // ---- misc -----------------------------------------------------------------------

  toast(text: string, tone: 'info' | 'error' = 'info', actions?: ToastAction[]) {
    this.store.set({ toast: { text, tone, actions } });
    // Longer when there's something to click.
    setTimeout(
      () => {
        if (this.state.toast?.text === text) this.store.set({ toast: null });
      },
      actions?.length ? 12000 : 6000,
    );
  }

  now() {
    return clock();
  }
}

/** Settings Tinymist reads at start-up: changing them needs a restart. */
function needsRestart(a: ProjectSettings, b: ProjectSettings): boolean {
  return a.entryPoint !== b.entryPoint || (a.root ?? '') !== (b.root ?? '') || (a.outputDir ?? '') !== (b.outputDir ?? '') || JSON.stringify(a.fontPaths ?? []) !== JSON.stringify(b.fontPaths ?? []);
}

/** A running turn's activity in a few words (the task list). */
export function activityText(a: Activity | null): string {
  if (!a) return '';
  if (a.phase === 'tool') return a.label ?? 'Working';
  return { sending: 'Sending…', waiting: 'Waiting for the model…', thinking: 'Thinking…', writing: 'Writing…', retrying: 'The model is busy, trying again', asking: 'Waiting for your answer', tool: '' }[a.phase];
}

function summarizeToolInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  const v = o.path ?? o.filePath ?? o.file ?? o.pattern ?? o.command ?? o.query ?? o.url;
  return typeof v === 'string' ? v : JSON.stringify(input).slice(0, 120);
}

export const studio = new Studio();
