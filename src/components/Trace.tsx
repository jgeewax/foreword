// The conversation as a trace of what happened. Each message starts a turn:
// what you asked, then the assistant's steps on a line, each with a dot of
// its kind's colour (blue: it looked, purple: it changed something, as the
// editor marks what it read and changed; grey: it thought; amber: it needs
// you; red: it didn't work), the words an edit changed, then its reply and how
// the turn ended. Earlier turns fold to a line each.
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { activityWords, clockTime, stepTimes, thinkingSoFar, thoughtHeading, waitedPrefix, waitingTip, workerName } from '../app/activity';
import { ASSISTANT_NAMES } from '../app/settings';
import { studio, type Activity, type ChatItem, type OptionConflict, type OptionTarget, type QuestionItem, type TurnBy } from '../app/studio';
import { withoutAddressed } from '../app/review';
import { actionText, messageLine, stockAction, type StockAction } from '../app/stock-prompts';
import { withoutMarker } from '../app/tasks';
import { describePermission, describeTool } from '../app/tool-labels';
import { attachmentPlace, editOf, linesOf, lookOf, looksLikeProse, patchChanges, spanWords, statsOf, toolTone, trimPieces, turnFailed, turnsOf, turnTime, turnWords, verbAndRest, type Edit, type Tone, type ToolItem, type Turn } from '../app/trace';
import { countWords, wordPieces, type Piece } from '../app/prose-diff';
import { plainLine } from '../app/task-list';
import { onContextMenu } from '../lib/context-menu';
import { refNamed, type BookFiles, type SourceRef } from '../lib/source-links';
import { useStore } from '../lib/store';
import { directionsOf, withoutDirections, type Direction } from '../services/agent/discuss-mode';
import { EARLIER_CHIP } from '../services/agent/message-context';
import { modeConfig, withoutModeOffer, type AgentMode } from '../services/agent/modes';
import { answerOf, answerText as answerPlainText, markedTerms, markPieces, proseAndCharts, quoteOf, withoutAnswerBlocks, type AnswerChange, type AnswerPlace, type AskAnswer, type Sure } from '../services/agent/ask-answer';
import { parseOptions, withoutAnchor } from '../services/agent/options-mode';
import { hasReport, reportOf, reportText, withoutReport, type ReportDraft } from '../services/agent/report-block';
import { aboutTime, READ_LANES, readAsked, readFraction, readSecondsLeft, withoutReadAsked, type BookRead, type ChapterRead } from '../services/agent/report-read';
import { answerText, questionText, splitQuestions } from '../services/agent/questions';
import { AssistantMark } from './AssistantSettings';
import { AttachedFiles, filesBelow, MentionText } from './AttachedFiles';
import { CommandPermission, RuleChip, scopeWords } from './CommandPermission';
import { FileIcon, Icon, type IconName } from './icons';
import { ChartBlock } from './Chart';
import { Markdown, MarkdownLine, useBookFiles } from './Markdown';
import { TryAgain } from './TryAgain';
import { TypstPassage } from './TypstSnippet';

const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function copyText(text: string) {
  navigator.clipboard.writeText(text).then(
    () => studio.toast('Copied'),
    (e) => studio.toast(`Couldn't copy: ${e}`, 'error'),
  );
}

const selectedText = () => String(window.getSelection() ?? '').trim();

/** Right-click on a chat item: copy the selection, the message, or a tool's details. */
const itemMenu = (text: string, what: string) =>
  onContextMenu(() => [
    !!selectedText() && { label: 'Copy', action: () => studio.copy(selectedText()) },
    { label: `Copy ${what}`, action: () => studio.copy(text) },
  ]);

/** A clock that ticks while `on`, for a live time. */
export function useNow(on: boolean, every = 250) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    const t = window.setInterval(() => setNow(Date.now()), every);
    return () => window.clearInterval(t);
  }, [on, every]);
  return now;
}

/** Who's at work, for the chat: "Claude", "Codex", or OpenCode's model. */
function useWorkerName() {
  const assistant = useStore(studio.store, (s) => s.settings.assistant);
  const model = useStore(studio.store, (s) => (s.agent.model ? s.agent.models.find((m) => m.providerID === s.agent.model!.providerID && m.id === s.agent.model!.id)?.name : null));
  return workerName(assistant, model);
}

/** A book file's text as it is now, again after each turn (null until it's read, or if it can't be). */
function useFileText(path: string | null) {
  const marks = useStore(studio.store, (s) => s.aiMarks);
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    if (path) void studio.textOf(path).then((t) => live && setText(t));
    return () => {
      live = false;
    };
  }, [path, marks]);
  return text;
}

/**
 * A small moving picture for what the assistant is doing: a sparkle that
 * twinkles while it thinks, a line being written while it writes, a comet
 * going round while a tool runs, an hourglass while it waits to try again.
 */
export function ActivityGlyph({ phase }: { phase: Activity['phase'] | 'starting' }) {
  if (phase === 'writing') {
    return (
      <svg className="glyph glyph-write" viewBox="0 0 24 24" aria-hidden>
        <path className="glyph-ink" d="M2 15c2.5-5 4.5-5 5.5-1s2.5 4 4.5-1 3.5-5.5 5-1 2.5 3.5 5 1" />
        <circle className="glyph-nib" cx="22" cy="13" r="1.6" />
      </svg>
    );
  }
  if (phase === 'tool') return <span className="glyph glyph-comet" aria-hidden />;
  if (phase === 'retrying') {
    return (
      <svg className="glyph glyph-hourglass" viewBox="0 0 24 24" aria-hidden>
        <path className="glass" d="M7 3.5h10M7 20.5h10M8 3.5c0 5 8 5 8 8.5s-8 3.5-8 8.5M16 3.5c0 5-8 5-8 8.5s8 3.5 8 8.5" />
        <path className="sand-top" d="M9.6 6.5h4.8L12 10.5z" />
        <path className="sand-bottom" d="M12 15.5l3.6 4H8.4z" />
      </svg>
    );
  }
  if (phase === 'asking') return <span className="glyph glyph-pulse" aria-hidden />;
  return (
    <svg className="glyph glyph-sparkle" viewBox="0 0 24 24" aria-hidden>
      <path className="sparkle-big" d="M10 3.5l1.9 6.6 6.6 1.9-6.6 1.9L10 20.5l-1.9-6.6L1.5 12l6.6-1.9z" />
      <path className="sparkle-small a" d="M19.5 2.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" />
      <path className="sparkle-small b" d="M19 16l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z" />
    </svg>
  );
}

// ---- one step on the line --------------------------------------------------------------

type NodeTone = Tone | 'said' | 'done';

/** A step on the line: its dot (its kind's colour and icon, alive while it runs) and what it was. */
function Step({ tone, icon, live, children, menu }: { tone: NodeTone; icon?: IconName; live?: boolean; children: React.ReactNode; menu?: React.MouseEventHandler }) {
  return (
    <li className={`trace-step tone-${tone}${live ? ' live' : ''}`} onContextMenu={menu}>
      <span className="trace-node" aria-hidden>
        {icon && <Icon name={icon} size={12} />}
      </span>
      <div className="trace-body">{children}</div>
    </li>
  );
}

const TOOL_ICONS: Record<string, IconName> = {
  read: 'book',
  grep: 'search',
  glob: 'search',
  websearch: 'search',
  webfetch: 'search',
  list: 'files',
  edit: 'edit',
  write: 'edit',
  patch: 'edit',
  apply_patch: 'edit',
  bash: 'terminal',
  shell: 'terminal',
  todowrite: 'todos',
  plan_write: 'checklist',
  plan_exit: 'checklist',
  plan_enter: 'checklist',
};

/** A tool call in words ("Read “The Storm” (chapter 2) · lines 1–40"); its raw output folds out. An edit shows the words it changed. */
function ToolStep({ item, editOpen }: { item: ToolItem; editOpen: boolean }) {
  const names = useStore(studio.store, (s) => s.names);
  // A question asked here is shown by its card.
  const hasCard = useStore(studio.store, (s) => item.name === 'question' && s.agent.items.some((i) => i.kind === 'question' && i.callId === item.id));
  if (hasCard) return null;
  const label = describeTool(item.name, item.input, names, undefined, item.read);
  const [verb, rest] = verbAndRest(item.status === 'running' ? `${label.running}…` : label.done);
  // A no from you (keep planning) isn't a failure: it says what you chose.
  const declined = item.status === 'failed' && label.declined && /doesn.t want to proceed|refused permission|keep planning/i.test(item.detail) ? label.declined : null;
  const note = declined ?? item.note ?? label.note;
  const tone = declined ? 'other' : toolTone(item, label.done);
  // A command that only looked: a book or a magnifier, not a terminal.
  const look = tone === 'look' && (!TOOL_ICONS[item.name] || TOOL_ICONS[item.name] === 'terminal') ? lookOf(label.done) : null;
  const edit = tone === 'change' ? editOf(item, names.root) : null;
  const time = item.started && item.ended ? spanWords(item.ended - item.started) : undefined;
  // A command that did more than look: the command itself, and the rule that let it run without asking.
  const command = (item.name === 'bash' || item.name === 'shell') && tone !== 'look' ? (item.input as { command?: unknown } | undefined)?.command : undefined;
  const open = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (item.read) void studio.showRead(item.read);
    else if (label.path) void studio.openFile(label.path);
  };
  const words = (
    <>
      <span className="step-verb">{verb}</span> {rest}
    </>
  );
  return (
    <Step tone={tone} icon={item.status === 'failed' ? 'close' : look ? (look === 'read' ? 'book' : 'search') : (TOOL_ICONS[item.name] ?? (item.name.startsWith('foreword') ? 'settings' : 'more'))} live={item.status === 'running'} menu={itemMenu(`${item.name} ${item.summary}\n${item.detail}`, 'Details')}>
      <details className={`tool ${item.status}`}>
        <summary title={`${item.name}: ${item.summary}`} data-time={time}>
          {label.path && (item.read || item.name !== 'read') ? (
            <button className="tool-label link" title={item.read ? 'Open the file with these lines selected' : 'Open the file'} onClick={open}>
              {words}
            </button>
          ) : (
            <span className="tool-label">{words}</span>
          )}
          {note && <span className="tool-note">· {note}</span>}
        </summary>
        {/* The command itself, for the curious: in words above, exact here. */}
        {label.code && <pre className="tool-command">{label.code}</pre>}
        {/* Words of its own (a plan) say more than the tool's reply. */}
        {label.text ? (
          <div className="tool-text md">
            <Markdown text={label.text} />
          </div>
        ) : (
          item.detail && !declined && <pre className="tool-detail">{item.detail}</pre>
        )}
      </details>
      {typeof command === 'string' && command.trim() && (
        <div className="tool-cmdline">
          <code title={command}>{command.trim().split('\n')[0]}</code>
          <RuleChip command={command} at={item.started} />
        </div>
      )}
      {item.read && <ReadBar read={item.read} />}
      {edit && <EditCard edit={edit} initiallyOpen={editOpen && item.status === 'done'} made={item.status === 'done'} />}
    </Step>
  );
}

/** How much of the file a read covered, as a bar. */
function ReadBar({ read }: { read: { path: string; from: number; to: number } }) {
  const text = useFileText(read.path);
  const total = text == null ? 0 : text.split('\n').length;
  if (!total) return null;
  const pct = (n: number) => `${Math.min(100, Math.max(0, (n / total) * 100))}%`;
  return (
    <div className="read-bar" title={`Lines ${read.from}–${read.to} of ${total}`} aria-hidden>
      <span style={{ left: pct(read.from - 1), width: pct(read.to - read.from + 1) }} />
    </div>
  );
}

/** Words of a diff: the same, cut (struck through) and put in. */
export function DiffText({ pieces, prose }: { pieces: Piece[]; prose: boolean }) {
  return (
    <p className={`diff-text${prose ? ' prose' : ''}`}>
      {pieces.map((p, i) => (p.kind === 'same' ? <span key={i}>{p.text}</span> : p.kind === 'del' ? <del key={i}>{p.text}</del> : <ins key={i}>{p.text}</ins>))}
    </p>
  );
}

/** What an edit changed, word by word, where it is now, and Show in editor / Undo this edit. */
function EditCard({ edit, initiallyOpen, made }: { edit: Edit; initiallyOpen: boolean; made: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const text = useFileText(edit.path || null);
  const where = text != null && !edit.whole ? linesOf(text, edit.after) : null;
  const pieces = useMemo(() => trimPieces(edit.pieces, 12), [edit.pieces]);
  const prose = looksLikeProse(`${edit.before} ${edit.after}`);
  const at = where ? (where.from === where.to ? `line ${where.from}` : `lines ${where.from}–${where.to}`) : null;
  const canAct = made && !!edit.path && !edit.whole && !!edit.after;
  return (
    <div className="edit-card">
      <div className="edit-meta">
        {at && <span>{at}</span>}
        {edit.whole ? (
          <span>
            <span className="plus">+{edit.added}</span> words, the whole file
          </span>
        ) : (
          <span>
            <span className="plus">+{edit.added}</span> <span className="minus">−{edit.removed}</span> words
          </span>
        )}
        {!edit.whole && (
          <button className="edit-toggle link" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide change' : 'Show change'}
            <Icon name={open ? 'chevronDown' : 'chevronRight'} size={11} />
          </button>
        )}
      </div>
      {open && !edit.whole && (
        <div className="edit-diff">
          <DiffText pieces={pieces} prose={prose} />
          {canAct && (
            <div className="edit-actions">
              <button className="small ghost" title="Select the text it wrote, in the editor" onClick={() => void studio.showEdit(edit.path, edit.after)}>
                <Icon name="eye" size={13} />
                Show in editor
              </button>
              <button className="small ghost" title="Put back what this edit replaced (⌘Z brings it back)" onClick={() => void studio.undoEdit(edit.path, edit.before, edit.after)}>
                <Icon name="undo" size={13} />
                Undo this edit
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The model's reasoning: its last lines while it streams, then folded to
 * "Waited 12 s · Thought for 4 s". Waiting (the model saying nothing yet:
 * queued, loading, or reasoning it doesn't show) and thinking (its reasoning
 * streaming in) are timed apart, so a slow start doesn't count as thought.
 */
function Thinking({ item }: { item: Extract<ChatItem, { kind: 'thinking' }> }) {
  const [open, setOpen] = useState(false);
  const now = useNow(!item.done, 1000);
  const name = useWorkerName();
  if (!item.done) {
    return (
      <div className="thinking live">
        <div className="thinking-head">
          <ActivityGlyph phase="thinking" />
          {waitedPrefix(item)}
          <span className="shimmer">{name} is thinking…</span> <span className="thinking-time">{clockTime(thinkingSoFar(item, now))}</span>
        </div>
        <div className="thinking-tail">
          <div>{item.text}</div>
        </div>
      </div>
    );
  }
  return (
    <div className="thinking">
      <button className="thinking-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        {thoughtHeading(item)}
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
      </button>
      {open && <div className="thinking-text">{item.text}</div>}
    </div>
  );
}

type Field = QuestionItem['fields'][number];

/** A question's short name, for tabs and the record: its header, or the start of the question. */
export function questionName(f: Field) {
  if (f.title) return f.title;
  const t = questionText(f).replace(/\s+/g, ' ');
  return t.length > 40 ? `${t.slice(0, 39)}…` : t;
}

/**
 * The question in the chat, once it's answered: what was asked and what you
 * said (asked in a reply, your message below says it). While it waits, a line
 * pointing to the panel.
 */
function QuestionRecord({ item }: { item: QuestionItem }) {
  const questions = item.fields.filter((f) => f.type !== 'external');
  const several = questions.length > 1;
  if (item.state === 'pending' || item.state === 'sending') {
    return (
      <div className="question-waiting">
        <strong>Needs you:</strong> the assistant asks you {several ? `${questions.length} questions` : 'a question'}, below
      </div>
    );
  }
  const head = item.state === 'answered' ? (item.via === 'message' ? 'The assistant asked' : 'You answered') : item.state === 'dismissed' ? `You skipped ${several ? 'the questions' : 'the question'}` : 'Not answered';
  const withAnswers = item.state === 'answered' && item.via !== 'message';
  return (
    <div className={`question-record ${item.state}`}>
      <div className="question-record-head">{head}</div>
      {questions.map((f) => (
        <div key={f.key} className="question-record-row" title={questionText(f)}>
          <span className="question-record-q">{withAnswers ? questionName(f) : questionText(f)}</span>
          {withAnswers && <span className="question-record-a">{answerText(f, item.answer?.[f.key]) ? <MarkdownLine text={answerText(f, item.answer?.[f.key])} /> : <span className="muted">Not answered</span>}</span>}
        </div>
      ))}
    </div>
  );
}

/** A unified diff, line by line: for a patch that isn't book text. */
function Patch({ text }: { text: string }) {
  const lines = text.split('\n').filter((l) => !l.startsWith('Index:') && !/^={5,}/.test(l));
  return (
    <pre className="patch">
      {lines.map((l, i) => (
        <div key={i} className={l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : ''}>
          {l || ' '}
        </div>
      ))}
    </pre>
  );
}

/** A question about something the assistant may not do without asking, in words; what it would change, word by word. */
function PermissionCard({ item }: { item: Extract<ChatItem, { kind: 'permission' }> }) {
  if ((item.action === 'shell' || item.action === 'bash') && !item.local) return <CommandPermission item={item} />;
  return <RequestPermission item={item} />;
}

/** A request that isn't a command: an edit (word by word), a page, a folder outside the book, a setting. */
function RequestPermission({ item }: { item: Extract<ChatItem, { kind: 'permission' }> }) {
  const names = useStore(studio.store, (s) => s.names);
  const assistant = useStore(studio.store, (s) => ASSISTANT_NAMES[s.settings.assistant]);
  const book = useStore(studio.store, (s) => s.workspace?.name ?? 'this book');
  const pending = item.state === 'pending' || item.state === 'sending';
  const { what, code } = describePermission(item.action, item.resources, names);
  const r = item.remembered;
  return (
    <div className={`permission ${pending ? 'pending' : item.state}`}>
      <div className="permission-title">
        {pending ? `${assistant} asks to` : item.state === 'reject' ? 'You didn’t let the assistant' : 'You let the assistant'} {what}
        {r && !r.removed ? `, and allowed ${r.label} ${scopeWords(r.scope, book)}` : ''}.
      </div>
      {r && (
        <div className="perm-remembered">
          <button className="link" onClick={() => void studio.forgetRemembered(item.id, !!r.removed)}>
            {r.removed ? 'Allow for this task again' : 'Undo for the rest of the task'}
          </button>
        </div>
      )}
      {pending && !item.local && (
        <div className="permission-why">
          You chose to be asked first, in{' '}
          <button className="link" onClick={() => studio.openSettings('permissions')}>
            Settings › Permissions
          </button>
          .
        </div>
      )}
      {code && (
        <details className="permission-command">
          <summary>Show the command</summary>
          <pre className="tool-command">{code}</pre>
        </details>
      )}
      {item.patches.map((p) => {
        const changes = patchChanges(p.patch);
        const prose = changes.length > 0 && changes.every((c) => looksLikeProse(`${c.before} ${c.after}`));
        return (
          <div key={p.file} className="permission-file">
            <div className="permission-file-name">
              <FileIcon path={p.file} />
              <span>{p.file}</span>
            </div>
            {prose ? (
              changes.map((c, i) => <PermissionChange key={i} file={p.file} change={c} />)
            ) : (
              <Patch text={p.patch} />
            )}
          </div>
        );
      })}
      {pending && (
        <div className="permission-actions">
          <button className="primary" disabled={item.state === 'sending'} title="Just this once; it asks again next time" onClick={() => void studio.replyPermission(item.id, 'once')}>
            Allow
          </button>
          {!item.local && (
            <button disabled={item.state === 'sending'} title="Allow this kind of request until this task ends; nothing is kept after it" onClick={() => void studio.replyPermission(item.id, 'always')}>
              Allow for this task
            </button>
          )}
          <button className="ghost" disabled={item.state === 'sending'} onClick={() => void studio.replyPermission(item.id, 'reject')}>
            Don’t allow
          </button>
        </div>
      )}
    </div>
  );
}

/** One change a permission asks for, word by word, at its line (from the file when the patch doesn't say). */
function PermissionChange({ file, change }: { file: string; change: { line: number; before: string; after: string } }) {
  const text = useFileText(change.line ? null : file);
  const line = change.line || (text != null ? (linesOf(text, change.before)?.from ?? 0) : 0);
  return (
    <div className="permission-change">
      <span className="permission-line">{line || ''}</span>
      <DiffText pieces={trimPieces(wordPieces(change.before, change.after), 12)} prose />
    </div>
  );
}

/** One step of a turn, by kind; `editOpen`, whether an edit shows its words at once. */
function StepItem({ item, editOpen }: { item: ChatItem; editOpen: boolean }) {
  switch (item.kind) {
    case 'tool':
      return <ToolStep item={item} editOpen={editOpen} />;
    case 'thinking':
      return (
        <Step tone="think" icon="bulb" live={!item.done}>
          <Thinking item={item} />
        </Step>
      );
    case 'question': {
      const pending = item.state === 'pending' || item.state === 'sending';
      return (
        <Step tone={pending ? 'ask' : 'other'} icon={pending ? 'help' : 'check'} live={pending}>
          <QuestionRecord item={item} />
        </Step>
      );
    }
    case 'permission': {
      const pending = item.state === 'pending' || item.state === 'sending';
      return (
        <Step tone={pending ? 'ask' : item.state === 'reject' ? 'other' : 'done'} icon={pending ? 'shield' : item.state === 'reject' ? 'close' : 'check'} live={pending}>
          <PermissionCard item={item} />
        </Step>
      );
    }
    case 'assistant': {
      const text = withoutAnswerBlocks(shownText(item.text));
      if (!text.trim()) return null;
      return (
        <Step tone="said" menu={itemMenu(item.text, 'Message')}>
          <div className={`msg assistant md${item.done ? '' : ' streaming'}`}>
            <Markdown text={text} />
          </div>
        </Step>
      );
    }
    case 'notice':
      return (
        <Step tone={item.tone === 'error' ? 'fail' : 'other'} icon={item.tone === 'error' ? 'close' : undefined}>
          <div className={`notice ${item.tone}`}>
            {item.text}
            {item.action && (
              <div className="notice-action">
                <button onClick={() => void (item.action!.resume ? studio.resume() : item.action!.mode ? studio.sendIn(item.action!.mode, item.action!.prompt ?? '') : studio.send(item.action!.prompt ?? ''))}>{item.action.label}</button>
              </div>
            )}
          </div>
        </Step>
      );
    case 'user':
      return null;
  }
}

// ---- the reply -------------------------------------------------------------------------

type AssistantItem = Extract<ChatItem, { kind: 'assistant' }>;

/** A reply's words as the chat shows them: without the markers, offers and questions the app reads. */
const shownText = (text: string) => withoutDirections(withoutReadAsked(withoutModeOffer(withoutAddressed(withoutMarker(splitQuestions(text).text)))));

/** Options-mode reply: one card per option; picking one replaces the passage in the editor. */
/** The options as written (Typst), or as they'd print; the last choice is the next reply's. */
type OptionsView = 'text' | 'preview';
const OPTIONS_VIEWS: { id: OptionsView; label: string; title: string }[] = [
  { id: 'text', label: 'Text', title: 'The options as written, in Typst: what goes into the chapter' },
  { id: 'preview', label: 'Preview', title: 'The options as they’d print, each set on its own' },
];
const OPTIONS_VIEW_KEY = 'studio.optionsView';
function lastOptionsView(): OptionsView {
  try {
    return localStorage.getItem(OPTIONS_VIEW_KEY) === 'preview' ? 'preview' : 'text';
  } catch {
    return 'text';
  }
}

/** Where an option goes, as the card says it: `two.typ:140–146` for lines, `two.typ:140`, or `two.typ:147:12` for a point. */
function placeLabel(t: OptionTarget): string {
  const file = t.path.split('/').pop();
  if (!t.text) return `${file}:${t.start.line}:${t.start.column}`;
  return t.end.line > t.start.line ? `${file}:${t.start.line}–${t.end.line}` : `${file}:${t.start.line}`;
}

function OptionsReply({ item }: { item: AssistantItem }) {
  const parsed = useMemo(() => parseOptions(item.text), [item.text]);
  const { target, applied, conflict, unplaced } = item.options!;
  const [view, setView] = useState<OptionsView>(lastOptionsView);
  // Like this, but…: the option it's open under, and what's typed so far.
  const [steer, setSteer] = useState<{ index: number; text: string } | null>(null);
  const optionCount = useStore(studio.store, (s) => s.settings.optionCount);
  if (!parsed.options.some((o) => o.text != null)) {
    return (
      <div className={`msg assistant md${item.done ? '' : ' streaming'}`}>
        <Markdown text={withoutAnchor(item.text)} />
      </div>
    );
  }
  // Where they go: as the reply says while it's still coming (found in the file once it's in), else as found.
  const said = !item.done && parsed.anchor?.at ? parsed.anchor : null;
  const where = said ? said.at.split('/').pop()! : target && placeLabel(target);
  const inserts = said ? !said.find.trim() : !target?.text;
  // The passage as this reply was asked about: what an option that's empty takes out.
  const asked = (item.options!.original ?? target)?.text ?? '';
  const pick = (v: OptionsView) => {
    setView(v);
    try {
      localStorage.setItem(OPTIONS_VIEW_KEY, v);
    } catch {
      // Remembering it is a nicety.
    }
  };
  return (
    <div className="msg assistant options-reply">
      {parsed.intro && (
        <div className="md">
          <Markdown text={parsed.intro} />
        </div>
      )}
      <div className="options-bar">
        <div className="options-target">
          {where ? (
            <>
              Pick one to {inserts ? 'insert at' : 'replace'} <span className="options-where">{where}</span>
            </>
          ) : unplaced?.at ? (
            <>
              The passage these replace (<span className="options-where">{unplaced.at.split('/').pop()}</span>) isn’t in the file as the reply quotes it: copy the one you want, or select the passage and ask again.
            </>
          ) : unplaced ? (
            'The reply doesn’t say where these go: copy the one you want, or select the passage and ask again.'
          ) : (
            'Nothing was selected: copy the one you want.'
          )}
        </div>
        <div className="segmented options-view" role="tablist" aria-label="Show the options as">
          {OPTIONS_VIEWS.map((v) => (
            <button key={v.id} role="tab" aria-selected={view === v.id} className={view === v.id ? 'active' : ''} title={v.title} onClick={() => pick(v.id)}>
              {v.label}
            </button>
          ))}
        </div>
      </div>
      {parsed.options.map((o, i) => {
        // Nothing in its place: a cut, shown as what it takes out, in either view (there's nothing to set).
        const empty = o.complete && o.text != null && !o.text.trim();
        const cut = empty && !!asked.trim();
        // The one it would pick, as Discuss marks its direction: a lone option is the pick anyway.
        const mine = o.pick && parsed.options.length > 1;
        return (
          <div key={i} className={`option-card${mine ? ' picked' : ''}${applied === i ? ' applied' : ''}`}>
            <div className="option-head">
              <span className="option-n">Option {o.n}</span>
              {o.label && <span className="option-label">{o.label}</span>}
              {mine && (
                <span className="option-pick" title="The one the assistant would pick: its note says why">
                  My pick
                </span>
              )}
            </div>
            {empty ? (
              <OptionCut passage={asked} />
            ) : (
              o.text != null &&
              (view === 'preview' && o.complete ? (
                <div className="option-preview">
                  <TypstPassage
                    source={o.text}
                    failed={(reason) => (
                      <>
                        <div className="option-preview-note">Can’t set this one apart from the book ({reason}). As written:</div>
                        <pre className="option-text">{o.text}</pre>
                      </>
                    )}
                  />
                </div>
              ) : (
                <pre className={`option-text${o.complete ? '' : ' streaming'}`}>{o.text}</pre>
              ))
            )}
            {o.note && (
              <div className="option-note md">
                <Markdown text={o.note} />
              </div>
            )}
            <div className="option-actions">
              {target && (
                <button
                  className={applied === i ? '' : 'primary'}
                  disabled={!item.done || !o.complete || o.text == null || (empty && !cut)}
                  title={
                    applied === i
                      ? cut
                        ? 'The passage is cut (⌘Z to undo)'
                        : 'This option is in the editor (⌘Z to undo)'
                      : cut
                        ? `Take ${where} out (⌘Z to undo)`
                        : `Put this in place of ${where} (⌘Z to undo)`
                  }
                  onClick={() => void studio.applyOption(item.id, i)}
                >
                  {applied === i ? (cut ? 'Cut ✓' : 'In use ✓') : applied != null ? (cut ? 'Cut it instead' : 'Use this instead') : cut ? 'Cut it' : target.text ? 'Use this' : 'Insert'}
                </button>
              )}
              {/* Nothing to take further or to copy. */}
              {!empty && (
                <>
                  <button disabled={!item.done || !o.complete || o.text == null} title={`${optionCount === 1 ? 'A new option that starts' : `${optionCount} new options that start`} from this one and take it further`} onClick={() => void studio.moreLikeOption(item.id, i)}>
                    More like this
                  </button>
                  <button
                    aria-expanded={steer?.index === i}
                    disabled={!item.done || !o.complete || o.text == null}
                    title={`Say what to change, and ${optionCount === 1 ? 'a new option starts' : `${optionCount} new options start`} from this one with that changed`}
                    onClick={() => setSteer(steer?.index === i ? null : { index: i, text: '' })}
                  >
                    Like this, but…
                  </button>
                  <button disabled={!o.complete || o.text == null} onClick={() => copyText(o.text ?? '')}>
                    Copy
                  </button>
                </>
              )}
            </div>
            {steer?.index === i && !empty && (
              <form
                className="option-steer"
                onSubmit={(e) => {
                  e.preventDefault();
                  const but = steer.text.trim();
                  if (!but || !item.done) return;
                  setSteer(null);
                  void studio.moreLikeOption(item.id, i, but);
                }}
              >
                <label htmlFor={`steer-${item.id}-${i}`}>Like Option {o.n}, but…</label>
                <textarea
                  id={`steer-${item.id}-${i}`}
                  rows={2}
                  value={steer.text}
                  autoFocus
                  placeholder="What’s wrong with it, or what to change: shorter, less formal, keep the last line…"
                  onChange={(e) => setSteer({ index: i, text: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      e.currentTarget.form?.requestSubmit();
                    }
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setSteer(null);
                    }
                  }}
                />
                <div className="option-steer-actions">
                  <button type="button" className="small" onClick={() => setSteer(null)}>
                    Cancel
                  </button>
                  <button type="submit" className="small primary" disabled={!steer.text.trim() || !item.done}>
                    Write {optionCount} more
                  </button>
                </div>
              </form>
            )}
            {conflict?.index === i && <OptionConflictNote id={item.id} conflict={conflict} />}
          </div>
        );
      })}
      {/* Once one is in use: was that it? */}
      {applied != null && item.taskCheck === 'ask' && <TaskCheck id={item.id} question={`Option ${parsed.options[applied]?.n ?? applied + 1} is in. Is this task done?`} />}
    </div>
  );
}

/** An option that puts nothing in its place: the passage it takes out, struck through. */
function OptionCut({ passage }: { passage: string }) {
  if (!passage.trim()) return <div className="option-preview-note">Empty: nothing to put in.</div>;
  const prose = looksLikeProse(passage);
  // How much, in words for prose (markup's words aren't a reader's).
  const words = prose ? countWords(passage) : 0;
  return (
    <div className="option-cut">
      <div className="option-cut-head">
        <Icon name="minus" size={12} />
        Cuts the whole passage{words ? ` (${words} ${words === 1 ? 'word' : 'words'})` : ''}:
      </div>
      <DiffText pieces={[{ kind: 'del', text: passage }]} prose={prose} />
    </div>
  );
}

/**
 * An option that couldn't simply go in, under it: the author changed the
 * passage since asking (their changes shown, to replace anyway or ask again
 * from their version), deleted it (put it back where it was), or it can't be
 * found (copy it instead).
 */
function OptionConflictNote({ id, conflict }: { id: string; conflict: OptionConflict }) {
  const { index, kind, was, now } = conflict;
  const pieces = useMemo(() => (kind === 'changed' ? trimPieces(wordPieces(was, now), 12) : []), [kind, was, now]);
  return (
    <div className="option-conflict" role="alert">
      <div className="option-conflict-head">
        <Icon name="warning" size={14} />
        <span>
          {kind === 'changed'
            ? 'You’ve changed this passage since asking. Your changes:'
            : kind === 'deleted'
              ? 'This passage has been deleted since you asked.'
              : 'This passage can’t be found any more: its file was closed and the passage changed, or its words are in the file more than once. Copy the option instead, or select the passage and ask again.'}
        </span>
      </div>
      {kind === 'changed' && <DiffText pieces={pieces} prose={looksLikeProse(`${was} ${now}`)} />}
      <div className="option-actions">
        {kind === 'changed' && (
          <>
            <button className="primary" title="Three new options, written from your version of the passage" onClick={() => void studio.optionsAgain(id)}>
              New options for it as it is
            </button>
            <button className="danger" title="Your changes to the passage are lost (⌘Z brings them back)" onClick={() => void studio.applyOption(id, index, { anyway: true })}>
              Replace mine anyway
            </button>
          </>
        )}
        {kind === 'deleted' && (
          <button className="primary" title="Put this option where the passage was (⌘Z to undo)" onClick={() => void studio.applyOption(id, index, { anyway: true })}>
            Put it where it was
          </button>
        )}
        <button title="Leave the passage as it is" onClick={() => studio.dismissOptionConflict(id)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** "Is the task done?" under the reply that asks it (or the option picked). */
function TaskCheck({ id, question = 'Is this task done?' }: { id: string; question?: string }) {
  const running = useStore(studio.store, (s) => s.agent.running);
  return (
    <div className="task-check">
      <Icon name="check" size={16} />
      <span className="task-check-words">
        <span className="task-check-question">{question}</span>
        <span className="task-check-hint">A new task starts fresh. This one stays in your list.</span>
      </span>
      <button className="primary" disabled={running} title="Saves your files, keeps a named version in History, and starts a new task" onClick={() => void studio.finishTask()}>
        Yes, it's done
      </button>
      <button disabled={running} title="Keep going in this task" onClick={() => studio.dismissTaskCheck(id)}>
        Not yet
      </button>
    </div>
  );
}

/** Who answered: the assistant's mark and name, its model and effort. */
function Byline({ by }: { by: TurnBy | undefined }) {
  const now = useStore(studio.store, (s) => s.settings.assistant);
  const model = useStore(studio.store, (s) => (s.agent.model ? (s.agent.models.find((m) => m.providerID === s.agent.model!.providerID && m.id === s.agent.model!.id)?.name ?? null) : null));
  const who = by ?? { assistant: now, model, effort: null };
  const more = [who.model, who.effort && `${who.effort.toLowerCase()} effort`].filter(Boolean).join(' · ');
  return (
    <div className="byline">
      <AssistantMark id={who.assistant} size={18} />
      <span className="byline-name">{ASSISTANT_NAMES[who.assistant]}</span>
      {more && <span className="byline-more">{more}</span>}
    </div>
  );
}

/** The reply that ends a turn, under its byline. */
function Reply({ item, by }: { item: AssistantItem; by: TurnBy | undefined }) {
  const text = withoutAnswerBlocks(shownText(item.text));
  const directions = useMemo(() => (item.options ? null : directionsOf(item.text)), [item.text, item.options]);
  const asksToRead = item.done && !!readAsked(item.text);
  if (!item.options && !text.trim() && item.taskCheck !== 'ask' && !item.modeSuggestion && !asksToRead && !directions?.directions.length) return null;
  return (
    <div className="reply" onContextMenu={itemMenu(item.text, 'Message')}>
      <Byline by={by} />
      {item.options ? (
        <OptionsReply item={item} />
      ) : (
        <div className={`msg assistant md${item.done ? '' : ' streaming'}`}>
          <Markdown text={text} />
        </div>
      )}
      {directions && directions.directions.length > 0 && <DirectionCards item={item} directions={directions.directions} />}
      {!item.options && item.taskCheck === 'ask' && <TaskCheck id={item.id} />}
      {item.modeSuggestion && <ModeChoice item={item} />}
      {asksToRead && <ReadChoice item={item} />}
    </div>
  );
}

/**
 * The ways forward a discussion reached (Discuss's ```directions block), a
 * card each: what to do, the assistant's pick marked, and the modes to take it
 * to, Write to make it or Options for versions to pick from. One taken says so.
 */
function DirectionCards({ item, directions }: { item: AssistantItem; directions: Direction[] }) {
  const running = useStore(studio.store, (s) => s.agent.running);
  // Where the messages after this reply took one (a string, so the store's comparison holds).
  const taken = useStore(studio.store, (s) => {
    const after = s.agent.items.slice(s.agent.items.findIndex((i) => i.id === item.id) + 1);
    return directions.map((d) => studio.directionTaken(d, after) ?? '').join(' ');
  }).split(' ');
  const write = modeConfig('write');
  const options = modeConfig('options');
  return (
    <div className="directions" role="group" aria-label="Ways forward">
      <span className="mode-choice-title">Ways forward</span>
      <div className="direction-list">
        {directions.map((d, i) => {
          const went = (taken[i] || null) as AgentMode | null;
          return (
            <div key={i} className={`direction${d.pick ? ' picked' : ''}`}>
              <div className="direction-head">
                <span className="direction-name">{d.name}</span>
                {d.pick && <span className="direction-pick">My pick</span>}
                {went && <span className={`direction-taken mode-${went}`}>Taken to {modeConfig(went).label}</span>}
              </div>
              <div className="direction-what">
                <MarkdownLine text={d.what} />
              </div>
              <div className="direction-ways">
                <button className="direction-go mode-write" disabled={running} title="Make it: Write mode changes the book" onClick={() => void studio.takeDirection(d, 'write')}>
                  <span className="mode-glyph" aria-hidden="true">
                    {write.icon}
                  </span>
                  Write it
                </button>
                <button className="direction-go mode-options" disabled={running} title="Versions of it to pick from: for the place it names, else the selected passage" onClick={() => void studio.takeDirection(d, 'options')}>
                  <span className="mode-glyph" aria-hidden="true">
                    {options.icon}
                  </span>
                  Options
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The assistant's offer of another mode: two ways on, each saying what it
 * would do, in that mode or staying in this one. Picking one sends it as your
 * next message; once you've written something else instead, it's a record.
 */
function ModeChoice({ item }: { item: AssistantItem }) {
  const s = item.modeSuggestion!;
  const running = useStore(studio.store, (st) => st.agent.running);
  const passed = useStore(studio.store, (st) => st.agent.items.slice(st.agent.items.findIndex((i) => i.id === item.id) + 1).some((i) => i.kind === 'user'));
  if (s.state !== 'pending' || passed) {
    const went = s.state === 'switched' ? s.mode : s.state === 'stayed' ? s.from : null;
    const c = modeConfig(went ?? s.mode);
    return (
      <div className={`mode-choice-record mode-${went ?? s.mode}`}>
        <span className="mode-glyph" aria-hidden="true">
          {c.icon}
        </span>
        {s.state === 'switched' ? `Went on in ${c.label}` : s.state === 'stayed' ? `Stayed in ${c.label}` : `Offered ${c.label}`}
      </div>
    );
  }
  return (
    <div className="mode-choice" role="group" aria-label="How should it go on?">
      <span className="mode-choice-title">How should it go on?</span>
      <div className="mode-ways">
        <ModeWay mode={s.mode} text={s.there} primary disabled={running} onPick={() => void studio.takeModeSuggestion(item.id, true)} />
        <ModeWay mode={s.from} text={s.here} disabled={running} onPick={() => void studio.takeModeSuggestion(item.id, false)} />
      </div>
    </div>
  );
}

function ModeWay({ mode, text, primary, disabled, onPick }: { mode: AgentMode; text: string; primary?: boolean; disabled: boolean; onPick: () => void }) {
  const c = modeConfig(mode);
  return (
    <button className={`mode-way mode-${mode}${primary ? ' primary-way' : ''}`} disabled={disabled} title={c.description} onClick={onPick}>
      <span className="mode-way-name">
        <span className="mode-glyph" aria-hidden="true">
          {c.icon}
        </span>
        {c.label}
      </span>
      <span className="mode-way-text" title={text}>
        {text}
      </span>
      <span className="mode-way-go">{c.go}</span>
    </button>
  );
}

/** While a turn runs: what it's doing now, animated, with the time so far, and Stop. */
function ActivityLine() {
  const running = useStore(studio.store, (s) => s.agent.running);
  const activity = useStore(studio.store, (s) => s.agent.activity);
  // A live thinking block already says "… is thinking".
  const thinkingShown = useStore(studio.store, (s) => {
    const last = s.agent.items[s.agent.items.length - 1];
    return last?.kind === 'thinking' && !last.done;
  });
  const waitingOnYou = useStore(studio.store, (s) => s.agent.items.some((it) => (it.kind === 'permission' || it.kind === 'question') && (it.state === 'pending' || it.state === 'sending')));
  const name = useWorkerName();
  const now = useNow(running);
  if (!running || !activity || (thinkingShown && activity.phase === 'thinking')) return null;
  if (waitingOnYou && activity.phase !== 'asking') return <ActivityCard activity={{ ...activity, phase: 'asking', label: undefined }} name={name} now={now} />;
  return <ActivityCard activity={activity} name={name} now={now} />;
}

function ActivityCard({ activity, name, now }: { activity: Activity; name: string; now: number }) {
  // This step's own time (how long it's been waiting, or thinking, or on this
  // tool), and the turn's when it has had other steps before.
  const { step, total } = stepTimes(activity, now);
  const wait = activity.retryAt ? Math.max(0, Math.ceil((activity.retryAt - now) / 1000)) : 0;
  const words = activityWords(activity, name, step, wait);
  const label = activity.phase === 'asking' || activity.phase === 'retrying' ? words : `${words}…`;
  // A long turn: something worth knowing, under the line (not while it's waiting on you).
  const tip = activity.phase === 'asking' ? null : waitingTip(total, activity.since);
  return (
    <div className={`activity phase-${activity.phase}`}>
      <div className="activity-card">
        <div className="activity-line" role="status" aria-live="polite" title={activity.reason}>
          <ActivityGlyph phase={activity.phase} />
          {/* Keyed by its words, so each new phrase comes in rather than just swapping. */}
          <span key={words} className="activity-label shimmer">
            {label}
          </span>
          <span className="activity-time">{clockTime(step)}</span>
          {total > step && (
            <span className="activity-total" title="Since you sent it">
              {clockTime(total)} in all
            </span>
          )}
        </div>
        <button className="activity-stop small" title="Stop the assistant now" onClick={() => void studio.cancel()}>
          <Icon name="stop" size={11} />
          Stop
        </button>
      </div>
      {tip && (
        <div key={tip} className="activity-tip">
          {tip}
        </div>
      )}
    </div>
  );
}

// ---- turns -----------------------------------------------------------------------------

/**
 * What you asked for with a button (Write it, Fix This Error…), as a step on
 * the line: the request and what it's about, not the brief Foreword wrote for it.
 */
function ActionStep({ action: a }: { action: StockAction }) {
  return (
    <div className={`user-action tone-${a.tone}${a.mode ? ` by-mode mode-${a.mode}` : ''}`}>
      <span className="trace-node" aria-hidden>
        {a.mode ? <span className="mode-glyph">{modeConfig(a.mode).icon}</span> : <Icon name={a.icon} size={12} />}
      </span>
      <div className="user-action-body">
        <div className="user-action-words">
          <span className="step-verb">{a.verb}</span>
          {a.note && <span className="user-action-note"> · {a.note}</span>}
        </div>
        {a.rows && a.rows.length > 0 && (
          <ul className="user-action-rows">
            {a.rows.map((r, i) => (
              <li key={i} title={r.label ? `${r.label} ${r.text}` : r.text}>
                {r.label && <span className="user-action-q">{r.label} </span>}
                {r.text}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/**
 * The mark beside the time on a message that took the chat to an assistant
 * that hadn't seen it, and its hover card (in the page, as the activity bar's,
 * so it zooms with everything else), under it.
 */
function CarriedMark({ who }: { who: string | null }) {
  const [card, setCard] = useState<{ top: number; left: number; arrow: number } | null>(null);
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = (el: HTMLElement, now = false) => {
    clearTimeout(timer.current);
    const open = () => {
      const r = el.getBoundingClientRect();
      const left = Math.max(8, Math.min(r.left - 10, window.innerWidth - 268));
      setCard({ top: r.bottom + 7, left, arrow: r.left + r.width / 2 - left });
    };
    if (now) open();
    else timer.current = window.setTimeout(open, 250);
  };
  const hide = () => {
    clearTimeout(timer.current);
    setCard(null);
  };
  const about = `You switched to ${who ?? 'another assistant'}, so the chat so far went with this message.`;
  return (
    <>
      <span
        className="carried-mark"
        tabIndex={0}
        aria-label={`Chat carried over. ${about}`}
        onMouseEnter={(e) => show(e.currentTarget)}
        onMouseLeave={hide}
        onFocus={(e) => e.currentTarget.matches(':focus-visible') && show(e.currentTarget, true)}
        onBlur={hide}
      >
        <Icon name="chat" size={13} />
      </span>
      {card &&
        createPortal(
          <div className="view-tip below" role="tooltip" style={{ top: card.top, left: card.left, '--arrow': `${card.arrow}px` } as CSSProperties}>
            <div className="view-tip-name">Chat carried over</div>
            <div className="view-tip-about">{about}</div>
          </div>,
          document.body,
        )}
    </>
  );
}

/** Your message: when you sent it, what you said (or asked for with a button), and what went with it. */
function UserCard({ item, onFold }: { item: Extract<ChatItem, { kind: 'user' }>; onFold?: () => void }) {
  const action = useMemo(() => {
    const a = stockAction(item.text);
    // A change asked for in another mode than Write (a TODO talked through in Discuss, a fix in Figures): drawn in it.
    const other = a && !a.mode && a.tone === 'change' && item.mode && item.mode !== 'write' ? item.mode : null;
    return other ? { ...a!, mode: other, note: a!.note ?? `in ${modeConfig(other).label}` } : a;
  }, [item.text, item.mode]);
  // The chat handed over to another assistant is a mark beside the time, not a chip.
  const carried = item.attachments.includes(EARLIER_CHIP);
  const chips = item.attachments.filter((a) => a !== EARLIER_CHIP);
  return (
    <div className={`msg user${action ? ' by-button' : ''}`} onContextMenu={itemMenu(action ? actionText(action) : item.text, 'Message')}>
      <div className="turn-who">
        You{item.at ? ` · ${clock(item.at)}` : ''}
        {/* Typed in Auto: the mode it picked, in that mode's colour. */}
        {item.picked && item.mode && (
          <span className={`mode-tag mode-${item.mode}`} title={`Auto picked ${modeConfig(item.mode).label}: ${item.picked}`}>
            {modeConfig(item.mode).label}
          </span>
        )}
        {carried && <CarriedMark who={item.by ? ASSISTANT_NAMES[item.by.assistant] : null} />}
        {onFold && (
          <button className="turn-fold icon" aria-label="Fold this turn" aria-expanded title="Fold this turn to a line" onClick={onFold}>
            <Icon name="chevronDown" size={13} />
          </button>
        )}
      </div>
      {action ? (
        <ActionStep action={action} />
      ) : (
        item.text.trim() && (
          <div className="msg-text">
            <MentionText text={item.text} files={item.files ?? []} />
          </div>
        )
      )}
      {item.files && <AttachedFiles files={action ? item.files : filesBelow(item.text, item.files)} />}
      {chips.length > 0 && (
        <div className="chips">
          {chips.map((a) => {
            const place = attachmentPlace(a);
            return place ? (
              <span key={a} className="chip place-chip" title={a}>
                <FileIcon path={place.path} />
                {basename(place.path)}
                <span className="chip-where">{place.where}</span>
              </span>
            ) : (
              <span key={a} className="chip">
                {a}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** How a finished turn ended: in how long, the History version it made, and copy / try again. */
function TurnFooter({ turn, last, copy, answered }: { turn: Turn; last: boolean; copy?: string; answered?: boolean }) {
  const stopped = useStore(studio.store, (s) => last && s.agent.stopped);
  const user = turn.user!;
  const failed = turnFailed(turn);
  const time = user.at && user.ended ? turnTime(user.ended - user.at) : null;
  const outcome = failed ? 'failed' : stopped ? 'stopped' : 'done';
  const done = answered ? 'Answered' : 'Done';
  const words = outcome === 'done' ? (time ? `${done} in ${time}` : done) : outcome === 'stopped' ? `Stopped${time ? ` after ${time}` : ''}` : 'Didn’t finish';
  const reply = copy ?? (turn.reply && withoutAnswerBlocks(withoutAnchor(withoutReadAsked(withoutModeOffer(withoutMarker(splitQuestions(turn.reply.text).text))))).trim());
  return (
    <div className={`turn-foot ${outcome}`}>
      <span className="turn-outcome">
        <Icon name={outcome === 'done' ? 'check' : outcome === 'stopped' ? 'stop' : 'close'} size={12} />
        {words}
      </span>
      {user.version && (
        <button className="link" title="What this turn changed, in History" onClick={() => void studio.showVersionChanges(user.version!)}>
          Saved in History
        </button>
      )}
      <span className="spacer" />
      {reply && (
        <button className="icon" aria-label="Copy the reply" title="Copy the reply" onClick={() => copyText(reply)}>
          <Icon name="copy" size={13} />
        </button>
      )}
      {last && <TryAgain userId={user.id} failed={outcome === 'failed'} />}
    </div>
  );
}

/** An earlier turn, folded to a line: what you asked, and what came of it. */
function FoldedTurn({ turn, onOpen }: { turn: Turn; onOpen: () => void }) {
  const names = useStore(studio.store, (s) => s.names);
  const user = turn.user!;
  const stats = useMemo(() => statsOf([...turn.steps, ...turn.after], names.root, (it) => describeTool(it.name, it.input, names).done), [turn, names]);
  const tone: NodeTone = stats.files.size ? 'change' : stats.looked ? 'look' : stats.failed ? 'fail' : 'said';
  const time = user.at && user.ended ? turnTime(user.ended - user.at) : null;
  // "Read 1 chapter · Answered in 6 s", "Edited 1 file · +4 −14 · Done in 21 s".
  const ended = stats.files.size ? 'Done' : turn.reply ? 'Answered' : '';
  const words = [turnWords(stats, (p) => names.chapters.includes(p)), ended ? `${ended}${time ? ` in ${time}` : ''}` : time].filter(Boolean).join(' · ');
  return (
    <button className="turn-folded" aria-expanded={false} title="Show this turn" onClick={onOpen}>
      <Icon name="chevronRight" size={13} />
      <span className="turn-folded-body">
        <span className="turn-who">You{user.at ? ` · ${clock(user.at)}` : ''}</span>
        <span className="turn-folded-text">{messageLine(user.text) || user.files?.map((f) => `📎 ${f.name}`).join(', ')}</span>
        {words && (
          <span className="turn-folded-sum">
            <span className={`turn-dot tone-${tone}`} aria-hidden />
            {words}
          </span>
        )}
      </span>
    </button>
  );
}

type TurnProps = { turn: Turn; last: boolean; running: boolean; onFold?: () => void };

/** A turn: an Ask answer's card, or the steps and the reply. */
function TurnView(props: TurnProps) {
  const { turn, last, running } = props;
  const answer = useMemo(() => answerOf(turnTexts(turn)), [turn]);
  // The reply that holds a report (Report mode's ```report block), if any.
  const report = useMemo(() => [...turn.steps, ...(turn.reply ? [turn.reply] : [])].findLast((it): it is AssistantItem => it.kind === 'assistant' && hasReport(it.text)) ?? null, [turn]);
  if (report || (running && last && turn.user?.mode === 'report')) return <ReportTurn {...props} item={report} />;
  // An answer on its way in Ask mode is a card from the start, before its first block.
  if (answer || (running && last && (turn.user?.mode === 'ask' || turn.user?.mode === 'review'))) return <AskTurn {...props} answer={answer} />;
  return <PlainTurn {...props} />;
}

/** A turn: your message, the steps on their line, the reply, and how it ended. */
function PlainTurn({ turn, last, running, onFold }: TurnProps) {
  // The first two edits show their words at once (short ones); the rest fold.
  const editIds = useMemo(() => {
    const open = new Set<string>();
    for (const it of turn.steps) {
      if (it.kind !== 'tool' || toolTone(it) !== 'change' || open.size >= 2) continue;
      const o = (it.input ?? {}) as Record<string, unknown>;
      if (String(o.oldString ?? '').length + String(o.newString ?? '').length < 1600) open.add(it.id);
    }
    return open;
  }, [turn.steps]);
  const steps = turn.steps.filter((it) => it.kind !== 'user');
  return (
    <div className={`turn${last ? ' last' : ''}`}>
      {turn.user && <UserCard item={turn.user} onFold={onFold} />}
      {steps.length > 0 && (
        <ol className="trace" aria-label="What the assistant did">
          {steps.map((it) => (
            <StepItem key={it.id} item={it} editOpen={editIds.has(it.id)} />
          ))}
        </ol>
      )}
      {turn.reply && <Reply item={turn.reply} by={turn.user?.by} />}
      {turn.after.length > 0 && (
        <ol className="trace after">
          {turn.after.map((it) => (
            <StepItem key={it.id} item={it} editOpen={false} />
          ))}
        </ol>
      )}
      {running && last && <ActivityLine />}
      {turn.user && !(running && last) && <TurnFooter turn={turn} last={last} />}
    </div>
  );
}

// ---- Ask mode's answer card ------------------------------------------------------------
//
// The question given back as the assistant understood it (Not quite?, or the
// other reading it could have meant), how it found out (the steps, folded once
// it's done), the answer and how sure with any chart, the places in the book
// that show it (quoted from the book, and pinned on a map of the file) and its
// reasoning, each folded to a line, what it would change (Make this change),
// and what to ask next.

/** What a turn's replies said, in order: before it looked, then its reply. */
const turnTexts = (turn: Turn) => [...turn.steps, ...(turn.reply ? [turn.reply] : [])].flatMap((it) => (it.kind === 'assistant' ? [it.text] : []));

const SURE: Record<Sure, { label: string; icon: IconName }> = {
  certain: { label: 'Certain', icon: 'check' },
  fairly: { label: 'Fairly sure', icon: 'minus' },
  guess: { label: 'A guess', icon: 'help' },
};

/** Book files' text as it is now, one read each, again after each turn and each change made from the card. */
function useFileTexts(paths: readonly string[], again: number): Map<string, string> {
  const marks = useStore(studio.store, (s) => s.aiMarks);
  const key = paths.join('\0');
  const [texts, setTexts] = useState<Map<string, string>>(() => new Map());
  useEffect(() => {
    let live = true;
    const list = key ? key.split('\0') : [];
    void Promise.all(list.map(async (p) => [p, await studio.textOf(p)] as const)).then((pairs) => {
      if (live) setTexts(new Map(pairs.flatMap(([p, t]) => (t == null ? [] : [[p, t] as [string, string]]))));
    });
    return () => {
      live = false;
    };
  }, [key, marks, again]);
  return texts;
}

/** How many lines a file has (a last line break doesn't start another). */
const lineCount = (text: string) => text.replace(/\n$/, '').split('\n').length;

/** A place the answer points to, found in the book; `n`, its number on the card and the map. */
type Place = AnswerPlace & { ref: SourceRef; n: number };

/** The places that are in the book: a file it has, and a line the file has (once its text is known). */
function placesIn(where: readonly AnswerPlace[], book: BookFiles | null, texts: Map<string, string>): Place[] {
  if (!book) return [];
  const out: Place[] = [];
  for (const p of where) {
    const ref = refNamed(book, p.place);
    if (!ref) continue;
    const text = texts.get(ref.path);
    if (text != null && ref.line && ref.line > lineCount(text)) continue;
    out.push({ ...p, ref, n: out.length + 1 });
  }
  return out;
}

const lineWords = (ref: SourceRef) => (!ref.line ? 'the file' : ref.endLine ? `lines ${ref.line}–${ref.endLine}` : `line ${ref.line}`);

/** A place's words, quoted from the book: its line, or the first line with words in its lines. */
function quoteAt(text: string | undefined, ref: SourceRef): string {
  if (text == null || !ref.line) return '';
  const lines = text.split('\n');
  for (let n = ref.line; n <= Math.min(ref.endLine ?? ref.line, ref.line + 40, lines.length); n++) {
    const q = quoteOf(lines[n - 1] ?? '');
    if (q && !/^(#|\/\/)/.test(q)) return q.length > 240 ? `${q.slice(0, 239)}…` : q;
  }
  return '';
}

/** The file with its places on it: a pin for a line, a band for lines, and (pale blue) what the assistant read of it. */
function PlaceMap({ path, total, places, reads, picked, onPick }: { path: string; total: number; places: Place[]; reads: { from: number; to: number }[]; picked: number | null; onPick: (p: Place) => void }) {
  const title = useStore(studio.store, (s) => s.names.titles[path]);
  const pct = (line: number) => `${Math.min(100, Math.max(0, ((line - 1) / Math.max(total, 1)) * 100))}%`;
  const width = (from: number, to: number) => `${Math.min(100, ((to - from + 1) / Math.max(total, 1)) * 100)}%`;
  // Pins close together take turns at two heights, so their numbers don't sit on each other.
  let lastAt = -Infinity;
  let lane = 0;
  const pins = places
    .filter((p) => p.ref.line)
    .sort((a, b) => a.ref.line! - b.ref.line!)
    .map((p) => {
      const at = ((p.ref.line! - 1) / Math.max(total, 1)) * 100;
      lane = at - lastAt < 5 ? 1 - lane : 0;
      lastAt = at;
      return { p, lane };
    });
  return (
    <div className="place-map">
      <div className="place-map-head">
        <FileIcon path={path} />
        <span className="place-map-name" title={path}>
          {title ?? basename(path)}
        </span>
        <span className="place-map-total">{plural(total, 'line')}</span>
      </div>
      <div className="place-map-plot">
        <span className="place-map-track" aria-hidden />
        {reads.map((r, i) => (
          <span key={`r${i}`} className="place-map-read" style={{ left: pct(r.from), width: width(r.from, r.to) }} title={`Read lines ${r.from}–${r.to}`} aria-hidden />
        ))}
        {pins
          .filter(({ p }) => p.ref.endLine)
          .map(({ p }) => (
            <span key={`b${p.n}`} className={`place-band${picked === p.n ? ' on' : ''}`} style={{ left: pct(p.ref.line!), width: width(p.ref.line!, p.ref.endLine!) }} aria-hidden />
          ))}
        {pins.map(({ p, lane }) => (
          <button key={p.n} className={`place-pin lane-${lane}${picked === p.n ? ' on' : ''}`} style={{ left: pct(p.ref.line!) }} title={`${p.label || lineWords(p.ref)}, ${lineWords(p.ref)}`} aria-label={`${p.n}: ${p.label || lineWords(p.ref)}, ${lineWords(p.ref)}`} onClick={() => onPick(p)}>
            {p.n}
          </button>
        ))}
      </div>
      <div className="place-map-scale" aria-hidden>
        <span>1</span>
        <span>{total}</span>
      </div>
    </div>
  );
}

/** One place: its number, label and line, the words there (the question's own words marked), and a note. A click shows it in the editor. */
function PlaceRow({ place, text, terms, picked, file, onPick }: { place: Place; text: string | undefined; terms: string[]; picked: boolean; file: string | null; onPick: () => void }) {
  const quote = quoteAt(text, place.ref);
  return (
    <li>
      <button className={`place-row${picked ? ' on' : ''}`} title={`Show ${lineWords(place.ref)} of ${place.ref.path} in the editor`} onClick={onPick}>
        <span className="place-head">
          <span className="place-n" aria-hidden>
            {place.n}
          </span>
          <span className="place-label">{place.label || lineWords(place.ref)}</span>
          <span className="place-where">
            {place.label ? lineWords(place.ref) : ''}
            {file ? `${place.label ? ' · ' : ''}${file}` : ''}
          </span>
          <span className="place-show">
            <Icon name="eye" size={12} />
            {picked ? 'In the editor' : 'Show'}
          </span>
        </span>
        {quote && (
          <span className={`place-quote${looksLikeProse(quote) ? ' prose' : ''}`}>
            {markPieces(quote, terms).map((p, i) => (p.mark ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>))}
          </span>
        )}
        {place.note && (
          <span className="place-note">
            <MarkdownLine text={place.note} />
          </span>
        )}
      </button>
    </li>
  );
}

/** A change the answer would make, word by word: Make this change (in the editor, or by Write mode when its words have moved), Copy; once made, Show and Undo. */
function ChangeCard({ change, index, itemId, made, book }: { change: AnswerChange; index: number; itemId: string | null; made: 'here' | 'write' | undefined; book: BookFiles | null }) {
  const running = useStore(studio.store, (s) => s.agent.running);
  const ref = book && change.at ? refNamed(book, change.at) : null;
  const pieces = useMemo(() => trimPieces(wordPieces(change.find, change.replace), 16), [change.find, change.replace]);
  const ready = !!itemId && change.complete;
  // One that only takes words out: nothing to copy, and Show puts the cursor where they were.
  const cut = !change.replace;
  return (
    <div className="answer-change">
      <div className="answer-change-head">
        <span className="answer-change-why">{change.why ? <MarkdownLine text={change.why} /> : 'A change'}</span>
        {ref && (
          <span className="place-where" title={ref.path}>
            {lineWords(ref)} · {basename(ref.path)}
          </span>
        )}
      </div>
      <DiffText pieces={pieces} prose={looksLikeProse(`${change.find} ${change.replace}`)} />
      <div className="answer-change-actions">
        {made === 'here' ? (
          <>
            <span className="answer-change-done">
              <Icon name="check" size={12} />
              Changed
            </span>
            <button className="small ghost" title={cut ? 'Put the cursor where the words were, in the editor' : 'Select the new words in the editor'} onClick={() => itemId && void studio.showAnswerChange(itemId, index)}>
              Show
            </button>
            <button className="small ghost" title="Put the words back as they were (⌘Z brings the change back)" onClick={() => itemId && void studio.undoAnswerChange(itemId, index)}>
              Undo
            </button>
          </>
        ) : made === 'write' ? (
          <span className="answer-change-done write">
            <span className="mode-glyph" aria-hidden>
              ✎
            </span>
            Went on in Write to make it
          </span>
        ) : (
          <>
            <button className="answer-make" disabled={!ready || running} title="Make it in the editor (⌘Z to undo); if the words have moved, Write mode makes it" onClick={() => itemId && void studio.applyAnswerChange(itemId, index)}>
              Make this change
            </button>
            {!cut && (
              <button className="small" title="Copy the new words" onClick={() => copyText(change.replace)}>
                Copy
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * A part of the card folded to a line saying what's in it, so the answer stays
 * near the bottom of the chat: a click opens it, and brings it into view.
 */
function AnswerFold({ name, label, summary, tone, children }: { name: string; label: string; summary: string; tone?: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) box.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [open]);
  return (
    <div ref={box} className={`answer-fold answer-${name}`}>
      <button className="answer-steps-toggle answer-fold-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        <span className={`turn-dot${tone ? ` ${tone}` : ''}`} aria-hidden />
        <span className="answer-fold-line">
          <strong>{label}</strong>
          {summary && !open && `: ${summary}`}
        </span>
      </button>
      {open && <div className="answer-fold-body">{children}</div>}
    </div>
  );
}

/** The answer card itself (AskTurn draws the turn around it). */
function AskCard({ turn, answer, prose, charts, live, canAsk }: { turn: Turn; answer: AskAnswer | null; prose: string; charts: { body: string; closed: boolean }[]; live: boolean; canAsk: boolean }) {
  const names = useStore(studio.store, (s) => s.names);
  const book = useBookFiles();
  const [stepsOpen, setStepsOpen] = useState<boolean | null>(null);
  const [rephrase, setRephrase] = useState<string | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  // A failure shows under the card (AskTurn), not folded away with how it found out.
  const steps = turn.steps.filter((it) => it.kind !== 'user' && !isFailure(it));
  // The reply that holds the changes (its record says which were made).
  const changeItem = useMemo(() => [...turn.steps, ...(turn.reply ? [turn.reply] : [])].findLast((it): it is AssistantItem => it.kind === 'assistant' && (answerOf([it.text])?.changes.length ?? 0) > 0) ?? null, [turn]);
  const madeCount = Object.keys(changeItem?.made ?? {}).length;
  const running = useStore(studio.store, (s) => s.agent.running);
  // The changes still to make, each with its Make this change.
  const unmade = (answer?.changes ?? []).filter((_, i) => !changeItem?.made?.[i]).length;
  const paths = useMemo(() => {
    const out: string[] = [];
    for (const p of answer?.where ?? []) {
      const ref = book && refNamed(book, p.place);
      if (ref && !out.includes(ref.path)) out.push(ref.path);
    }
    return out;
  }, [answer?.where, book]);
  const texts = useFileTexts(paths, madeCount);
  const places = useMemo(() => placesIn(answer?.where ?? [], book, texts), [answer?.where, book, texts]);
  const terms = useMemo(() => markedTerms(answer?.asked ?? ''), [answer?.asked]);
  const stats = useMemo(() => statsOf(steps, names.root, (it) => describeTool(it.name, it.input, names).done), [steps, names]);
  const shown = stepsOpen ?? live;
  const files = [...new Set(places.map((p) => p.ref.path))];
  const user = turn.user;
  const time = user?.at && user.ended ? turnTime(user.ended - user.at) : null;
  const found = [stats.searches ? `searched ${plural(stats.searches, 'time')}` : '', stats.reads ? `read ${plural(stats.reads, 'passage')}` : ''].filter(Boolean).join(', ');
  const summary = [found || (steps.length ? plural(steps.length, 'step') : 'from what it knew'), time].filter(Boolean).join(' · ');
  const asked = answer?.asked ?? '';
  const other = answer?.other ?? '';
  const pick = (p: Place) => {
    setPicked(p.n);
    void studio.openRef(p.ref);
  };
  const reads = (path: string) => steps.flatMap((it) => (it.kind === 'tool' && it.read?.path === path ? [it.read] : []));
  const review = isReviewTurn(turn);
  return (
    <section className={`answer-card${live ? ' live' : ''}${review ? ' review-card' : ''}`} aria-label={review ? 'The review' : 'The answer'}>
      {/* Write mode's answer to a question has no question given back (write-mode.ts), so nothing waits for one. */}
      {(asked || (live && (turn.user?.mode === 'ask' || review))) && (
        <div className="answer-asked">
          <div className="answer-asked-head">
            <span className="answer-glyph" aria-hidden>
              {review ? '✓' : '?'}
            </span>
            <span className="answer-label">{other ? 'I took it as' : 'You asked'}</span>
            <span className="spacer" />
            {asked && canAsk && rephrase == null && (
              <button className="link answer-rephrase" title="Say what you meant, and it answers again" onClick={() => setRephrase(asked.replace(/[*_`]/g, ''))}>
                Not quite?
              </button>
            )}
          </div>
          {asked ? (
            <div className="answer-asked-q">
              <MarkdownLine text={asked} />
            </div>
          ) : (
            <div className="answer-asked-q shimmer">Reading your question…</div>
          )}
          {rephrase != null && (
            <form
              className="answer-rephrase-form"
              onSubmit={(e) => {
                e.preventDefault();
                const q = rephrase.trim();
                setRephrase(null);
                if (q) void studio.askAgain(q);
              }}
            >
              <label htmlFor={`rephrase-${turn.key}`}>Say what you meant, and it answers again.</label>
              <textarea
                id={`rephrase-${turn.key}`}
                rows={2}
                value={rephrase}
                autoFocus
                onChange={(e) => setRephrase(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    e.currentTarget.form?.requestSubmit();
                  }
                  if (e.key === 'Escape') setRephrase(null);
                }}
              />
              <div className="answer-rephrase-actions">
                <button type="button" className="small" onClick={() => setRephrase(null)}>
                  Cancel
                </button>
                <button type="submit" className="small answer-ask" disabled={!rephrase.trim()}>
                  Ask again
                </button>
              </div>
            </form>
          )}
          {other && (
            <div className="answer-other">
              <div className="answer-other-q">
                <span className="muted">Or did you mean:</span> <MarkdownLine text={other} />
              </div>
              {canAsk && (
                <button className="small answer-ask" onClick={() => void studio.askAgain(other.replace(/[*_`]/g, ''))}>
                  Answer that instead
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {steps.length > 0 && (
        <div className="answer-steps">
          <button className="answer-steps-toggle" aria-expanded={shown} onClick={() => setStepsOpen(!shown)}>
            <Icon name={shown ? 'chevronDown' : 'chevronRight'} size={12} />
            <span className="turn-dot tone-look" aria-hidden />
            <span>
              <strong>{live ? 'How it’s finding out' : 'How it found out'}</strong>
              {!live && `: ${summary}`}
            </span>
          </button>
          {shown && (
            <ol className="trace" aria-label="What the assistant did">
              {steps.map((it) => (
                <StepItem key={it.id} item={it} editOpen={false} />
              ))}
            </ol>
          )}
        </div>
      )}

      {(answer?.answer || prose || charts.length > 0 || live) && (
        <div className="answer-main">
          <div className="answer-label">{review ? 'Verdict' : 'Answer'}</div>
          {answer?.answer ? (
            <div className="answer-headline md">
              <Markdown text={answer.answer} />
            </div>
          ) : prose ? (
            <div className={`msg assistant md${live ? ' streaming' : ''}`}>
              <Markdown text={prose} />
            </div>
          ) : (
            !charts.length && <div className="answer-skeleton" aria-label={review ? 'The review is on its way' : 'The answer is on its way'}>
              <span />
              <span />
              <div className="answer-skeleton-note">{asked ? 'Comes once it has looked.' : 'It’s reading your question.'}</div>
            </div>
          )}
          {answer?.sure && (
            <div className={`answer-sure sure-${answer.sure.level}`}>
              <span className="answer-sure-icon" aria-hidden>
                <Icon name={SURE[answer.sure.level].icon} size={11} />
              </span>
              <strong>{SURE[answer.sure.level].label}</strong>
              {answer.sure.checked && (
                <span className="answer-sure-checked">
                  <MarkdownLine text={answer.sure.checked} />
                </span>
              )}
            </div>
          )}
          {(answer?.stats.length ?? 0) > 0 && (
            <div className="answer-stats">
              {answer!.stats.map((s, i) => (
                <div key={i} className="answer-stat">
                  <span className="answer-stat-value">{s.value}</span>
                  <span className="answer-stat-label">{s.label}</span>
                </div>
              ))}
            </div>
          )}
          {/* A chart is numbers it counted for the answer, so it stays open with it. */}
          {charts.map((c, i) => (
            <ChartBlock key={i} source={c.body} open={!c.closed} />
          ))}
        </div>
      )}

      {/* Where it found it and why it thinks so, a click away: open, they'd push the answer up out of view. */}
      {places.length > 0 && (
        <AnswerFold name="where" label="Where in the book" summary={`${plural(places.length, 'place')} in ${files.map((p) => names.titles[p] ?? basename(p)).join(', ')}`} tone="tone-answer">
          {files.slice(0, 3).map((path) => {
            const text = texts.get(path);
            const total = text == null ? 0 : lineCount(text);
            const on = places.filter((p) => p.ref.path === path);
            return total > 0 && on.some((p) => p.ref.line) ? <PlaceMap key={path} path={path} total={total} places={on} reads={reads(path)} picked={picked} onPick={pick} /> : null;
          })}
          <ol className="place-list">
            {places.map((p) => (
              <PlaceRow key={p.n} place={p} text={texts.get(p.ref.path)} terms={terms} picked={picked === p.n} file={files.length > 1 ? basename(p.ref.path) : null} onPick={() => pick(p)} />
            ))}
          </ol>
        </AnswerFold>
      )}

      {answer?.answer && prose && (
        <AnswerFold name="why" label="Why" summary={plainLine(prose, 160)}>
          <div className={`msg assistant md${live ? ' streaming' : ''}`}>
            <Markdown text={prose} />
          </div>
        </AnswerFold>
      )}

      {(answer?.changes.length ?? 0) > 0 && (
        <div className="answer-changes">
          <div className="answer-changes-head">
            <span className="answer-change-glyph" aria-hidden>
              <Icon name="edit" size={11} />
            </span>
            <span className="answer-label">{review ? 'Suggested changes' : 'What I’d change'}</span>
            <span className="spacer" />
            {/* Two or more Make this change buttons: one for all of them. */}
            {unmade >= 2 && (
              <button
                className="answer-make-all"
                disabled={!changeItem || running}
                title={`Make ${madeCount ? 'the changes not made yet' : 'every change here'} in the editor (⌘Z to undo); any whose words have moved, Write mode makes`}
                onClick={() => changeItem && void studio.applyAllAnswerChanges(changeItem.id)}
              >
                {madeCount ? `Make the other ${unmade}` : `Make all ${unmade} changes`}
              </button>
            )}
          </div>
          {answer!.changes.map((c, i) => (
            <ChangeCard key={i} change={c} index={i} itemId={changeItem?.id ?? null} made={changeItem?.made?.[i]} book={book} />
          ))}
        </div>
      )}
    </section>
  );
}

const isFailure = (it: ChatItem) => it.kind === 'notice' && it.tone === 'error';

/** A turn sent in Review mode (or, reopened, one whose message is the selection bar's Review): its card is a review's. */
const isReviewTurn = (turn: Turn) => !!turn.user && (turn.user.mode === 'review' || (!turn.user.mode && stockAction(turn.user.text)?.mode === 'review'));

/** A turn in Ask or Review mode: your message, the answer card, then what to ask next and how it ended. */
function AskTurn({ turn, last, running, onFold, answer }: TurnProps & { answer: AskAnswer | null }) {
  const busy = useStore(studio.store, (s) => s.agent.running);
  const live = running && last;
  const reply = turn.reply;
  const { prose, charts } = useMemo(() => proseAndCharts(reply ? shownText(reply.text) : ''), [reply?.text]);
  const copy = answer ? answerPlainText(answer, prose) : prose;
  const canAsk = last && !busy;
  // A follow-up with no mode of its own stays in the turn's mode: Review's in Review.
  const home: AgentMode = isReviewTurn(turn) ? 'review' : 'ask';
  // Under the card: what went wrong (the card leaves it out of its steps), then what came after the answer.
  const after = [...turn.steps.filter(isFailure), ...turn.after];
  return (
    <div className={`turn ask-turn${last ? ' last' : ''}`}>
      {turn.user && <UserCard item={turn.user} onFold={onFold} />}
      <div className="reply" onContextMenu={itemMenu(copy, 'Answer')}>
        <Byline by={turn.user?.by} />
        <AskCard turn={turn} answer={answer} prose={prose} charts={charts} live={live} canAsk={canAsk} />
        {reply?.taskCheck === 'ask' && <TaskCheck id={reply.id} />}
        {reply?.modeSuggestion && <ModeChoice item={reply} />}
      </div>
      {canAsk && (answer?.next.length ?? 0) > 0 && (
        <div className="answer-next" role="group" aria-label="Ask next">
          <div className="answer-label">Ask next</div>
          {answer!.next.map((n, i) => {
            const mode = n.mode ?? home;
            return (
              <button key={i} className={`answer-next-q${mode !== 'ask' ? ` mode-${mode}` : ''}`} title={mode !== 'ask' ? `Ask it in ${modeConfig(mode).label} mode` : 'Ask it'} onClick={() => void studio.askNext(n.text, mode)}>
                <span className="answer-next-glyph" aria-hidden>
                  {modeConfig(mode).icon}
                </span>
                <span className="answer-next-text">
                  <MarkdownLine text={n.text} />
                </span>
                {mode !== home && <span className="answer-next-mode">in {modeConfig(mode).label}</span>}
              </button>
            );
          })}
        </div>
      )}
      {after.length > 0 && (
        <ol className="trace after">
          {after.map((it) => (
            <StepItem key={it.id} item={it} editOpen={false} />
          ))}
        </ol>
      )}
      {live && <ActivityLine />}
      {turn.user && !live && <TurnFooter turn={turn} last={last} copy={copy} answered={!!answer?.answer} />}
    </div>
  );
}

// ---- Report mode's report card -----------------------------------------------------------
//
// A report is read in its own tab (ReportTab.tsx), not in the narrow chat: the
// turn shows what was asked, how it got there (its steps, folded once it's
// done), and a card with the report's question, its verdict and what it found,
// and Open the Report.

/** A turn in Report mode: the steps, then the report's card (`item`: the reply that holds it, once it's begun). */
function ReportTurn({ turn, last, running, onFold, item }: TurnProps & { item: AssistantItem | null }) {
  const live = running && last;
  const names = useStore(studio.store, (s) => s.names);
  const [open, setOpen] = useState(false);
  const draft = useMemo(() => (item ? reportOf(item.text) : null), [item?.text]);
  // The steps, without the reply that holds the report (its card shows it) or a failure (shown under the card).
  const steps = turn.steps.filter((it) => it.kind !== 'user' && it !== item && !isFailure(it));
  const stats = useMemo(() => statsOf(steps, names.root, (it) => describeTool(it.name, it.input, names).done), [steps, names]);
  const reply = turn.reply;
  const around = item ? withoutReport(shownText(item.text)).trim() : '';
  const copy = draft ? reportText(draft) : undefined;
  const after = [...turn.steps.filter(isFailure), ...turn.after];
  const bookRead = turn.user?.kind === 'user' ? turn.user.read : undefined;
  const summary = [
    bookRead ? `${bookRead.read === bookRead.chapters ? `all ${bookRead.chapters} chapters` : `${bookRead.read} of ${bookRead.chapters} chapters`} read one by one` : '',
    stats.reads ? `read ${plural(stats.reads, 'passage')}` : '',
    stats.searches ? `searched ${plural(stats.searches, 'time')}` : '',
    steps.length ? plural(steps.length, 'step') : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const reading = useStore(studio.store, (s) => (live ? s.agent.reading : null));
  return (
    <div className={`turn report-turn${last ? ' last' : ''}`}>
      {turn.user && <UserCard item={turn.user} onFold={onFold} />}
      {steps.length > 0 &&
        (live || open ? (
          <ol className="trace" aria-label="What the assistant did">
            {steps.map((it) => (
              <StepItem key={it.id} item={it} editOpen={false} />
            ))}
          </ol>
        ) : (
          <button className="answer-steps-toggle report-steps-toggle" aria-expanded={false} onClick={() => setOpen(true)}>
            <Icon name="chevronRight" size={12} />
            <span className="turn-dot tone-look" aria-hidden />
            <span className="answer-fold-line">
              <strong>How it got here</strong>
              {summary && `: ${summary}`}
            </span>
          </button>
        ))}
      <div className="reply" onContextMenu={copy ? itemMenu(copy, 'Report') : undefined}>
        <Byline by={turn.user?.by} />
        {around && (
          <div className="msg assistant md">
            <Markdown text={around} />
          </div>
        )}
        {reading ? <ReadingCard reading={reading} /> : <ReportCard item={item} draft={draft} live={live} />}
        {reply?.taskCheck === 'ask' && <TaskCheck id={reply.id} />}
        {reply?.modeSuggestion && <ModeChoice item={reply} />}
      </div>
      {after.length > 0 && (
        <ol className="trace after">
          {after.map((it) => (
            <StepItem key={it.id} item={it} editOpen={false} />
          ))}
        </ol>
      )}
      {live && <ActivityLine />}
      {turn.user && !live && <TurnFooter turn={turn} last={last} copy={copy} />}
    </div>
  );
}

/**
 * The assistant judges that the question takes every chapter and asks to have
 * them read: how much that is and about how long, and yes or no. Nothing is
 * read before a yes. Once answered, or passed over, it's a record.
 */
function ReadChoice({ item }: { item: AssistantItem }) {
  const asked = readAsked(item.text);
  const running = useStore(studio.store, (s) => s.agent.running);
  const passed = useStore(studio.store, (s) => s.agent.items.slice(s.agent.items.findIndex((i) => i.id === item.id) + 1).some((i) => i.kind === 'user'));
  const who = useStore(studio.store, (s) => ASSISTANT_NAMES[s.settings.assistant]);
  const settings = useStore(studio.store, (s) => `${s.settings.reportReadModel}/${s.settings.reportReadEffort}/${s.agent.model?.id}`);
  const open = !item.readChoice && !passed;
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof studio.readPlan>>>(null);
  useEffect(() => {
    if (!open) return;
    let off = false;
    void studio.readPlan().then((p) => !off && setPlan(p));
    return () => {
      off = true;
    };
  }, [open, settings]);
  if (!open) {
    const words = item.readChoice === 'read' ? 'You said to read every chapter' : item.readChoice === 'skipped' ? 'You said not to read every chapter' : 'Asked to read every chapter';
    return (
      <div className="mode-choice-record mode-report">
        <Icon name="report" size={13} />
        {words}
      </div>
    );
  }
  const all = plan ? `all ${plan.chapters} chapters` : 'every chapter';
  return (
    <section className="report-card read-choice" aria-label="Read the whole book?">
      <div className="report-card-kicker">
        <Icon name="report" size={13} />
        Report
        <span className="report-card-state">waiting for you</span>
      </div>
      <div className="report-card-title">Read {all} first?</div>
      {asked?.why && (
        <div className="report-card-verdict">
          <MarkdownLine text={asked.why} />
        </div>
      )}
      {plan && (
        <div className="report-card-note">
          {plan.words.toLocaleString()} words{plan.seconds != null ? `, ${aboutTime(plan.seconds)}` : ''}. {who} reads each chapter on its own, {READ_LANES} at a time, with {plan.reader.model}
          {plan.reader.effort ? ` at ${plan.reader.effort.toLowerCase()} effort` : ''}.{' '}
          <button className="link" title="What reads the chapters: Settings ▸ Assistant" onClick={() => studio.openSettings('assistant')}>
            Change
          </button>
        </div>
      )}
      <div className="report-card-ways">
        <button className="report-open" disabled={running} title="Have every chapter read, then the report written from what’s found" onClick={() => void studio.takeReadChoice(item.id, true)}>
          Read {all}
        </button>
        <button className="report-skim" disabled={running} title="The report from Foreword’s counts and the few chapters the assistant reads itself" onClick={() => void studio.takeReadChoice(item.id, false)}>
          Write it without
        </button>
      </div>
    </section>
  );
}

/** A chapter's chip, in words: where its reader has got, and how long it's taken. */
function chipTitle(c: ChapterRead, now: number): string {
  const name = `${c.number !== null ? `Chapter ${c.number}, ` : ''}${c.title}`;
  const secs = (to: number) => `${Math.max(1, Math.round((to - (c.started ?? to)) / 1000))} s`;
  if (c.state === 'done') return `${name}: read in ${secs(c.ended ?? now)}`;
  if (c.state === 'failed') return `${name}: not read`;
  if (c.state === 'waiting') return `${name}: to come`;
  const part = c.writing ? 'writing its notes' : c.seen && c.lines ? `${Math.min(100, Math.round((c.seen / c.lines) * 100))}% read` : 'starting';
  return `${name}: ${part}, ${secs(now)}`;
}

const clockOf = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/**
 * A whole-book report's read, before the report: how long it's been and
 * about how long is left, a bar for how far it is, a chip per chapter that
 * fills as its reader reads it, what reads and what writes, and Write it now,
 * for a report from what's read so far. Stop (the message box's) stops it,
 * and nothing is sent.
 */
function ReadingCard({ reading }: { reading: BookRead }) {
  const now = useNow(true, 1000);
  const who = useStore(studio.store, (s) => ASSISTANT_NAMES[s.settings.assistant]);
  const writer = useStore(studio.store, (s) => (s.agent.model ? (s.agent.models.find((m) => m.id === s.agent.model!.id && m.providerID === s.agent.model!.providerID)?.name ?? s.agent.model.id) : null));
  const done = reading.chapters.filter((c) => c.state === 'done').length;
  const at = reading.chapters.filter((c) => c.state === 'reading').length;
  const left = readSecondsLeft(reading, now);
  const fraction = readFraction(reading, now);
  const reader = reading.reader;
  return (
    <section className="report-card live reading-card" aria-label="Reading the book chapter by chapter">
      <div className="report-card-kicker">
        <Icon name="report" size={13} />
        Report
        <span className="report-card-state">reading the book chapter by chapter</span>
        <span className="spacer" />
        <span className="reading-clock" title="How long it’s been reading">
          {clockOf(now - reading.started)}
        </span>
      </div>
      <div className="report-card-title">
        {done} of {reading.chapters.length} chapters read
        <span className="reading-left">{left != null ? ` · ${aboutTime(left)} left` : at ? ' · how long it takes shows after the first chapters' : ''}</span>
      </div>
      <div className="reading-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)} title={`${Math.round(fraction * 100)}% of the book’s words`}>
        <span style={{ width: `${fraction * 100}%` }} />
      </div>
      <div className="reading-chips" role="list">
        {reading.chapters.map((c) => (
          <span
            key={c.path}
            role="listitem"
            className={`reading-chip ${c.state}${c.writing ? ' writing' : ''}`}
            title={chipTitle(c, now)}
            style={c.state === 'reading' ? ({ '--p': `${Math.round(Math.min(1, c.writing ? 1 : c.lines && c.seen ? c.seen / c.lines : 0) * 100)}%` } as CSSProperties) : undefined}
          >
            {c.number ?? '·'}
          </span>
        ))}
      </div>
      <div className="report-card-note">
        {who} reads each chapter on its own, {READ_LANES} at a time{reader ? `, with ${reader.model}${reader.effort ? ` at ${reader.effort.toLowerCase()} effort` : ''}` : ''}; then {writer ?? 'it'} writes the report from their notes and Foreword’s counts
        {reading.writer ? `, at ${reading.writer.toLowerCase()} effort` : ''}.{' '}
        <button className="link" title="What reads the chapters, and how hard the report is thought about: Settings ▸ Assistant" onClick={() => studio.openSettings('assistant')}>
          Change
        </button>
      </div>
      <div className="report-card-ways">
        <button className="report-skim" disabled={!done} title="Stop reading, and write the report from the chapters read so far" onClick={() => studio.skimRead()}>
          Write it now
        </button>
        <span className="report-card-file">Stop sends nothing.</span>
      </div>
    </section>
  );
}

/** The report's card in the chat: its question and verdict, what it found, and Open the Report (saved in the book's folder). */
function ReportCard({ item, draft, live }: { item: AssistantItem | null; draft: ReportDraft | null; live: boolean }) {
  const count = (k: 'working' | 'not' | 'change') => draft?.findings.filter((f) => f.kind === k).length ?? 0;
  const whole = !!draft && !draft.writing;
  const found = [count('working') && `${count('working')} working`, count('not') && `${count('not')} not`, count('change') && plural(count('change'), 'change')].filter(Boolean).join(' · ');
  return (
    <section className={`report-card${live && !whole ? ' live' : ''}`} aria-label="The report">
      <div className="report-card-kicker">
        <Icon name="report" size={13} />
        Report
        {!whole && <span className="report-card-state">{draft ? 'writing it…' : live ? 'counting and reading…' : 'not finished'}</span>}
      </div>
      <div className={`report-card-title${draft?.title ? '' : ' shimmer'}`}>{draft?.title || (live ? 'Measuring the book first…' : 'A report that didn’t finish')}</div>
      {draft?.verdict && (
        <div className="report-card-verdict">
          <MarkdownLine text={draft.verdict} />
        </div>
      )}
      {found && <div className="report-card-found">{found}</div>}
      {whole && item && (
        <div className="report-card-ways">
          <button className="report-open mode-report" title={item.report ? `Open it in its tab (kept as ${item.report})` : 'Save it in the book’s folder and open it in its tab'} onClick={() => void studio.openReplyReport(item.id)}>
            <Icon name="report" size={13} />
            Open the report
          </button>
          {item.report && <span className="report-card-file">{basename(item.report)}</span>}
        </div>
      )}
      {!whole && live && <div className="report-card-note">It opens in a tab of its own when it’s done, and is kept in the book’s folder.</div>}
    </section>
  );
}

/** What the task changed, file by file: the words, and where in the file it read and wrote. */
function TaskChanges({ items }: { items: ChatItem[] }) {
  const root = useStore(studio.store, (s) => s.names.root);
  const files = useMemo(() => {
    const out = new Map<string, { added: number; removed: number; edits: Edit[]; reads: { from: number; to: number }[] }>();
    for (const it of items) if (it.kind === 'tool' && toolTone(it) === 'change' && it.status === 'done') {
      const edit = editOf(it, root);
      const path = edit?.path || '';
      if (!path) continue;
      const f = out.get(path) ?? { added: 0, removed: 0, edits: [], reads: [] };
      f.added += edit!.added;
      f.removed += edit!.removed;
      f.edits.push(edit!);
      out.set(path, f);
    }
    for (const it of items) if (it.kind === 'tool' && it.read && out.has(it.read.path)) out.get(it.read.path)!.reads.push(it.read);
    return out;
  }, [items, root]);
  if (!files.size) return null;
  return (
    <section className="task-changes" aria-label="Changed in this task">
      <div className="task-changes-head">
        <span>Changed in this task</span>
        <button className="link" title="Every version, in History" onClick={() => studio.revealSidebar('history')}>
          <Icon name="history" size={13} />
          Review in History
        </button>
      </div>
      {[...files].map(([path, f]) => (
        <ChangedFile key={path} path={path} {...f} />
      ))}
    </section>
  );
}

const ranges = (list: { from: number; to: number }[]) => list.map((r) => (r.from === r.to ? `${r.from}` : `${r.from}–${r.to}`)).join(', ');

function ChangedFile({ path, added, removed, edits, reads }: { path: string; added: number; removed: number; edits: Edit[]; reads: { from: number; to: number }[] }) {
  const text = useFileText(path);
  const total = text == null ? 0 : text.split('\n').length;
  const changed = text == null ? [] : edits.flatMap((e) => (e.whole ? [] : (linesOf(text, e.after) ?? [])));
  const pct = (n: number) => `${Math.min(100, Math.max(0, (n / Math.max(total, 1)) * 100))}%`;
  return (
    <div className="changed-file">
      <div className="changed-file-row">
        <button className="changed-file-name" title="This file’s versions, in History" onClick={() => void studio.showFileHistory(path)}>
          <FileIcon path={path} />
          <span>{path}</span>
        </button>
        <span className="changed-words">
          <span className="plus">+{added}</span> <span className="minus">−{removed}</span>
        </span>
      </div>
      {total > 0 && (
        <>
          <div className="file-map" role="img" aria-label={`Where in the file: ${reads.length ? `read lines ${ranges(reads)}, ` : ''}changed ${changed.length ? `lines ${ranges(changed)}` : 'text'}, of ${total} lines`}>
            {reads.map((r, i) => (
              <span key={`r${i}`} className="map-read" style={{ left: pct(r.from - 1), width: pct(r.to - r.from + 1) }} />
            ))}
            {changed.map((r, i) => (
              <span key={`c${i}`} className="map-change" style={{ left: pct(r.from - 1), width: pct(r.to - r.from + 1) }} />
            ))}
          </div>
          <div className="file-map-key">
            {reads.length > 0 && (
              <span>
                <i className="key-read" />
                Read {ranges(reads)}
              </span>
            )}
            {changed.length > 0 && (
              <span>
                <i className="key-change" />
                Changed {ranges(changed)}
              </span>
            )}
            <span className="file-map-total">{plural(total, 'line')}</span>
          </div>
        </>
      )}
    </div>
  );
}

/** The conversation: turns (earlier ones folded), then what the task changed. */
export function Transcript() {
  const items = useStore(studio.store, (s) => s.agent.items);
  const running = useStore(studio.store, (s) => s.agent.running);
  const turns = useMemo(() => turnsOf(items), [items]);
  // Opened or folded by hand (keyed by task, so another task starts afresh); otherwise the last turn is open and the others folded.
  const [shown, setShown] = useState<Record<string, boolean>>({});
  return (
    <>
      {turns.map((t, i) => {
        const last = i === turns.length - 1;
        const open = last || !t.user || (shown[t.key] ?? false);
        return open ? (
          <TurnView key={t.key} turn={t} last={last} running={running} onFold={!last && t.user ? () => setShown((s) => ({ ...s, [t.key]: false })) : undefined} />
        ) : (
          <FoldedTurn key={t.key} turn={t} onOpen={() => setShown((s) => ({ ...s, [t.key]: true }))} />
        );
      })}
      {!running && <TaskChanges items={items} />}
    </>
  );
}

// ---- the strip under the header --------------------------------------------------------

/** The style guide, from the strip: open it, have it changed as you say, or have it written again. */
function StyleGuideMenu() {
  const ready = useStore(studio.store, (s) => s.agent.status === 'ready' && !s.agent.running);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !rootRef.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const pick = (run: () => void) => () => {
    setOpen(false);
    run();
  };
  return (
    <div className="style-menu" ref={rootRef}>
      <button className="style-menu-trigger link" aria-haspopup="menu" aria-expanded={open} title="Every message follows your style guide (WRITING_STYLE.md)" onClick={() => setOpen(!open)}>
        <Icon name="check" size={12} />
        Style guide
      </button>
      {open && (
        <div className="style-menu-popover" role="menu">
          <button role="menuitem" onClick={pick(() => void studio.openFile('WRITING_STYLE.md'))}>
            Open WRITING_STYLE.md
          </button>
          <button
            role="menuitem"
            className="style-revise"
            disabled={!ready}
            title="Say what should change (a rule to add, change or drop) and the assistant changes just that, keeping the rest. History keeps this one."
            onClick={pick(() => void studio.reviseStyleGuide())}
          >
            Revise…
          </button>
          <button role="menuitem" className="style-interview" disabled={!ready} title="The assistant asks you how the book should read, and writes the guide again from your answers" onClick={pick(() => void studio.interviewStyleGuide())}>
            Interview me…
          </button>
          <button
            role="menuitem"
            className="style-redraft"
            disabled={!ready}
            title="Not quite right? The assistant drafts it again from your chapters, keeping the rules you wrote or changed yourself. History keeps this one."
            onClick={pick(() => void studio.redraftStyleGuide())}
          >
            Redraft…
          </button>
        </div>
      )}
    </div>
  );
}

/** Under the header: the task at a glance (turns, time, reads, edits, words) and the style guide. */
export function TaskStrip() {
  const items = useStore(studio.store, (s) => s.agent.items);
  const running = useStore(studio.store, (s) => s.agent.running);
  const names = useStore(studio.store, (s) => s.names);
  const guide = useStore(studio.store, (s) => s.styleGuide.exists && s.styleGuide.drafting === null);
  const now = useNow(running, 1000);
  const stats = useMemo(() => statsOf(items, names.root, (it) => describeTool(it.name, it.input, names).done), [items, names]);
  const users = items.filter((it): it is Extract<ChatItem, { kind: 'user' }> => it.kind === 'user');
  if (!users.length && !guide) return null;
  const first = users.find((u) => u.at)?.at;
  const end = running ? now : Math.max(0, ...users.map((u) => u.ended ?? 0));
  let added = 0;
  let removed = 0;
  for (const f of stats.files.values()) {
    added += f.added;
    removed += f.removed;
  }
  return (
    <div className="task-strip">
      {users.length > 0 ? (
        <span className="strip-words">
          {running ? 'Working' : plural(users.length, 'turn')}
          {first && end > first ? ` · ${spanWords(end - first)}` : ''}
        </span>
      ) : (
        <span className="strip-words">Every message follows your style guide.</span>
      )}
      {stats.reads > 0 && (
        <span className="strip-chip tone-look">
          <Icon name="book" size={12} />
          {plural(stats.reads, 'read')}
        </span>
      )}
      {stats.searches > 0 && (
        <span className="strip-chip tone-look">
          <Icon name="search" size={12} />
          {plural(stats.searches, 'search', 'searches')}
        </span>
      )}
      {stats.changed > 0 && (
        <span className="strip-chip tone-change">
          <Icon name="edit" size={12} />
          {plural(stats.changed, 'edit')}
        </span>
      )}
      {stats.files.size > 0 && (
        <span className="strip-chip files" title="Words added and removed">
          {plural(stats.files.size, 'file')}
          <span className="plus">+{added}</span>
          <span className="minus">−{removed}</span>
        </span>
      )}
      <span className="spacer" />
      {guide && <StyleGuideMenu />}
    </div>
  );
}
