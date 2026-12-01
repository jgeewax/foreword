// Task-based conversations: each task is a chat with one goal. The assistant
// restates the goal first and, when it thinks the goal is met, ends its reply
// with a marker line; Foreword hides the marker and asks the author to
// confirm. Finished tasks are remembered per book on this Mac.
//
// A task is Foreword's, not an assistant's: it can go from Claude Code to
// Codex and back as a chat goes from one model to another. Each assistant
// keeps only its own conversation in it (a thread), so Foreword keeps the
// chat (tasks.rs) and lists every task, whichever assistant runs.

import { readLabel, readOf, type AiRead } from './ai-marks';
import type { AssistantId } from './settings';
import { describeTool, NO_NAMES } from './tool-labels';
import type { ChatItem } from './studio';
import type { AgentMode } from '../services/agent/modes';
import { AUTHOR_EDITS_INTRO } from '../services/agent/author-edits';
import { CHANGE_INTRO } from '../services/agent/change-context';
import { FILES_INTRO, filesFromText } from '../services/agent/attached-files';
import { EARLIER_CHIP, EARLIER_INTRO, REMINDER_START } from '../services/agent/message-context';
import type { AttachedFile } from '../services/agent/types';
import { questionFromTool, splitQuestions } from '../services/agent/questions';

export const TASK_INSTRUCTIONS_KEY = 'task';

export const TASK_MARKER = 'TASK COMPLETE?';

export const TASK_INSTRUCTIONS = `# This conversation is one task

The author works in tasks: each conversation has one goal.
- Begin your first reply, before any step, with the goal restated in one sentence. If something important is unclear, ask one or two short questions before starting; otherwise get going.
- Stay on that goal. If the author asks for something unrelated, help briefly, or suggest starting a new task for it.
- When you believe the goal is done, say in a sentence or two what you did, then end your reply with this exact line on its own:
${TASK_MARKER}
Foreword shows the author buttons to confirm. Don't use that line at any other time.`;

// A whole line; other marker lines (e.g. ADDRESSED:) may come after it.
const MARKER_LINE = /^[ \t]*[*_`]*TASK COMPLETE\?[*_`]*[ \t]*$/gm;

/** Whether the reply asks the author to confirm the task is done (in its last few lines). */
export function asksTaskDone(text: string): boolean {
  const tail = text.trimEnd().split('\n').slice(-4).join('\n');
  return new RegExp(MARKER_LINE.source, 'm').test(tail);
}

/** The reply without the marker line (for display). */
export function withoutMarker(text: string): string {
  return text.replace(MARKER_LINE, '').replace(/\n{3,}/g, '\n\n').trimEnd();
}

/** Marks a message's chip for the author's edits sent with it. */
export const AUTHOR_EDIT_CHIP = 'Your edit:';

/** A file a task changed: lines added and removed over its turns, and its latest version that changed it. */
export type TaskFile = { added: number; deleted: number; version: string };

/** An assistant's own conversation in a task, and the last item of the chat it has seen (null: not known, so all of it). */
export type TaskThread = { sessionId: string; seen: string | null };

/**
 * What Foreword remembers of a task on this Mac: done or not, and, from when
 * it started keeping them, the mode of its last turn, the author's first
 * message, its latest reply, how many messages, and the files its turns
 * changed; its title, when it last changed, the assistant of its latest turn,
 * each assistant's conversation in it, and whether its chat is kept.
 */
export type TaskNotes = {
  doneAt?: number;
  mode?: AgentMode;
  asked?: string;
  said?: string;
  turns?: number;
  files?: Record<string, TaskFile>;
  title?: string;
  updated?: number;
  /** The assistant its latest turn was with: the one that has seen all of it. */
  assistant?: AssistantId;
  threads?: Partial<Record<AssistantId, TaskThread>>;
  /** Foreword has its chat (tasks.rs), so any assistant can open it. */
  kept?: boolean;
  /** Conversations Foreword ran for this task, one chapter each, for a report's read (report-read.ts): never tasks of their own. */
  helpers?: string[];
};

/** A task's id is its first conversation's, as before tasks could change assistant: what was noted of them is keyed by it. */
export type TaskRecord = { id: string; status: 'open' | 'done' } & TaskNotes;

/** `sessionId`: its conversation with the assistant running now (null: none yet, and the next message starts one). */
export type TaskSummary = { id: string; sessionId: string | null; title: string; status: 'open' | 'done'; updated: number; tokens: number | null } & TaskNotes;

/** What's kept of the book's tasks (localStorage); from before, keyed by `sessionId`. */
export function readTaskRecords(raw: unknown): TaskRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r): TaskRecord[] => {
    if (!r || typeof r !== 'object') return [];
    const { sessionId, ...rest } = r as Partial<TaskRecord> & { sessionId?: unknown };
    const id = typeof rest.id === 'string' ? rest.id : typeof sessionId === 'string' ? sessionId : null;
    return id ? [{ ...rest, id, status: rest.status === 'done' ? 'done' : 'open' }] : [];
  });
}

/** One of the running assistant's conversations in the book, as it lists them. */
export type ListedConversation = { id: string; title: string; updated: number; tokens: number | null };

/**
 * The book's tasks, newest first: every one Foreword keeps, whichever
 * assistant it was with, and the running assistant's own conversations
 * (`listed`; null while it isn't running). One it lists that no task has
 * yet becomes a task (from before Foreword kept them, or started outside
 * it). A task shows when its chat is kept, when another assistant has it,
 * or when this one lists it. `changed`: the records to keep again.
 */
export function mergeTasks(records: readonly TaskRecord[], listed: readonly ListedConversation[] | null, assistant: AssistantId): { records: TaskRecord[]; tasks: TaskSummary[]; changed: boolean } {
  const byId = new Map(records.map((r) => [r.id, r]));
  const taskOf = new Map<string, string>();
  for (const r of records) {
    const t = r.threads?.[assistant];
    if (t) taskOf.set(t.sessionId, r.id);
  }
  const helpers = new Set(records.flatMap((r) => r.helpers ?? []));
  const shown = new Map<string, ListedConversation>();
  let changed = false;
  for (const c of listed ?? []) {
    if (helpers.has(c.id)) continue;
    const id = taskOf.get(c.id) ?? c.id;
    if (shown.has(id)) continue;
    const old = byId.get(id);
    const r: TaskRecord = old ?? { id, status: 'open' };
    const next: TaskRecord = {
      ...r,
      // The title the task started with, unless it has none.
      title: c.title && (c.id === id || !r.title) ? c.title : r.title,
      updated: Math.max(r.updated ?? 0, c.updated),
      assistant: r.assistant ?? assistant,
      threads: r.threads?.[assistant] ? r.threads : { ...r.threads, [assistant]: { sessionId: c.id, seen: null } },
    };
    if (!old || next.title !== old.title || next.updated !== old.updated || next.assistant !== old.assistant || next.threads !== old.threads) changed = true;
    byId.set(id, next);
    shown.set(id, c);
  }
  const visible = (r: TaskRecord) => shown.has(r.id) || !!r.kept || (!!r.assistant && (listed === null || r.assistant !== assistant));
  const tasks = [...byId.values()]
    .filter(visible)
    .map((r): TaskSummary => ({ ...r, sessionId: r.threads?.[assistant]?.sessionId ?? null, title: r.title ?? '', updated: r.updated ?? 0, tokens: shown.get(r.id)?.tokens ?? null }))
    .sort((a, b) => b.updated - a.updated);
  return { records: [...byId.values()], tasks, changed };
}

/** A task's chat as Foreword keeps it, and whether a turn was still going when it was kept. */
export type KeptChat = { items: ChatItem[]; running: boolean };

export function readKeptChat(text: string | null): KeptChat | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    return Array.isArray(v?.items) ? { items: v.items as ChatItem[], running: !!v.running } : null;
  } catch {
    return null;
  }
}

/**
 * A kept chat as it opens again: what waited on the author then is asked
 * again by its assistant if it still waits (pendingPermissions, pendingForms),
 * and nothing is still thinking.
 */
export function keptItems(items: readonly ChatItem[]): ChatItem[] {
  const waiting = (it: ChatItem) => (it.kind === 'permission' || (it.kind === 'question' && it.via !== 'message')) && (it.state === 'pending' || it.state === 'sending');
  return items.filter((it) => !waiting(it)).map((it) => (it.kind === 'thinking' && !it.done ? { ...it, done: true } : it));
}

/**
 * A chat kept while a turn was still going (it went on in the background, or
 * the window closed): that turn as its assistant has it now, after the
 * author's last message. As kept, if that message isn't in `theirs`, or if
 * what was kept of the turn goes further: Foreword closed (or the Mac went
 * down) mid-reply, and the assistant had written down less of it.
 */
export function withLatestTurn(kept: readonly ChatItem[], theirs: readonly ChatItem[]): ChatItem[] {
  const last = kept.map((it) => it.kind).lastIndexOf('user');
  const said = kept[last]?.kind === 'user' ? kept[last].text.trim() : null;
  if (said === null) return [...kept];
  const steps = (items: readonly ChatItem[]) => items.filter((it) => it.kind === 'assistant' || it.kind === 'thinking' || it.kind === 'tool').length;
  for (let j = theirs.length - 1; j >= 0; j--) {
    const it = theirs[j];
    if (it.kind !== 'user' || it.text.trim() !== said) continue;
    const turn = theirs.slice(j + 1);
    if (steps(turn) < steps(kept.slice(last + 1))) return [...kept];
    // A reply kept (by its id, as the live events make it): what Foreword added to it goes on (its options, its offers, what was made from it).
    const ours = new Map(kept.slice(last + 1).map((k) => [k.id, k]));
    return [...kept.slice(0, last + 1), ...turn.map((t) => withOwnState(t, ours.get(t.id)))];
  }
  return [...kept];
}

/** A reply as the assistant has it, with what Foreword added to it when it was kept. */
function withOwnState(theirs: ChatItem, kept: ChatItem | undefined): ChatItem {
  if (theirs.kind !== 'assistant' || kept?.kind !== 'assistant') return theirs;
  const { options, taskCheck, modeSuggestion, readChoice, made, removed } = kept;
  return { ...theirs, ...(options && { options }), ...(taskCheck && { taskCheck }), ...(modeSuggestion && { modeSuggestion }), ...(readChoice && { readChoice }), ...(made && { made }), ...(removed && { removed }) };
}

/**
 * The replies of a chat's latest turn that ended out of sight (the turn went
 * on in the background, or Foreword closed in the middle of it): in `items`
 * after the author's last message, not ended in what was kept. While the turn
 * still runs, its last reply is still being written (its end comes live).
 */
export function endedAway(kept: readonly ChatItem[], items: readonly ChatItem[], running: boolean): string[] {
  const done = new Set(kept.filter((k) => k.kind === 'assistant' && k.done).map((k) => k.id));
  const last = items.map((it) => it.kind).lastIndexOf('user');
  if (last < 0) return [];
  const replies = items.slice(last + 1).filter((it) => it.kind === 'assistant');
  return (running ? replies.slice(0, -1) : replies).filter((r) => !done.has(r.id)).map((r) => r.id);
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The context Foreword appends to a message: files (agent/attached-files.ts; a message can be files alone), selections (editor/selection.ts), the author's edits (agent/author-edits.ts), another assistant's turns (mode-setups.ts) and the mode's reminder (modes.ts). */
const CONTEXT_TAIL = new RegExp(
  `(?:\\n\\n|^(?=${escape(FILES_INTRO)}))(?:${escape(FILES_INTRO)}|Selected in the editor: |The cursor is in |${escape(AUTHOR_EDITS_INTRO)}|${escape(EARLIER_INTRO)}|${escape(CHANGE_INTRO)}|${escape(REMINDER_START)})[\\s\\S]*$`,
);

/** User message text as the author typed it, plus the labels of what was attached, and the files. */
export function splitUserText(text: string): { text: string; attachments: string[]; files?: AttachedFile[] } {
  const attachments = [
    ...[...text.matchAll(/<selection path="([^"]+)" start="(\d+):\d+" end="(\d+):\d+">/g)].map(([, path, a, b]) => (a === b ? `${path}:${a}` : `${path}:${a}–${b}`)),
    ...[...text.matchAll(/<author-edit path="([^"]+)" lines="(\d+)(?:–(\d+)| \(removed\))">/g)].map(([, path, a, b]) => `${AUTHOR_EDIT_CHIP} ${path}:${b && b !== a ? `${a}–${b}` : a}`),
    ...[...text.matchAll(/<change path="([^"]+)" version="[^"]*">/g)].map(([, path]) => `Change to ${path.split('/').pop()}`),
    ...(text.includes(`\n\n${EARLIER_INTRO}`) ? [EARLIER_CHIP] : []),
  ];
  const files = text.startsWith(FILES_INTRO) || text.includes(`\n\n${FILES_INTRO}`) ? filesFromText(text) : [];
  return { text: text.replace(CONTEXT_TAIL, ''), attachments, ...(files.length && { files }) };
}

type ContextPart = {
  type: string;
  text?: string;
  name?: string;
  id?: string;
  state?: { status?: string; input?: Record<string, unknown>; content?: { text?: string }[]; error?: string };
  time?: { created?: number; completed?: number };
};
type ContextMessage = {
  id: string;
  type: string;
  text?: string;
  content?: ContextPart[];
  tokens?: { input?: number; cache?: { read?: number; write?: number } };
  /** Compaction: the summary that replaced earlier messages, and any kept verbatim. */
  summary?: string;
  recent?: unknown;
};

const toolSummary = (input: Record<string, unknown> = {}) => String(input.path ?? input.filePath ?? input.command ?? input.pattern ?? input.url ?? input.query ?? '');

/** The lines the assistant read in a saved conversation (as far as it still holds them: compaction drops older reads). */
export function readsFromContext(messages: ContextMessage[], root: string): AiRead[] {
  const reads: AiRead[] = [];
  for (const m of messages) {
    if (m.type === 'compaction' && Array.isArray(m.recent)) reads.push(...readsFromContext(m.recent as ContextMessage[], root));
    if (m.type !== 'assistant') continue;
    for (const part of m.content ?? []) {
      if (part.type !== 'tool' || part.state?.status === 'error' || part.state?.status === 'failed') continue;
      const r = readOf(root, part.name ?? '', part.state?.input, part.state?.content?.map((c) => c.text ?? '').join('\n') ?? '');
      if (r) reads.push(r);
    }
  }
  return reads;
}

/** Chat items for a saved conversation (from GET /api/session/{id}/context). */
export function itemsFromContext(messages: ContextMessage[], root = ''): ChatItem[] {
  const items: ChatItem[] = [];
  for (const m of messages) {
    if (m.type === 'compaction') {
      if (m.summary?.trim()) items.push({ kind: 'assistant', id: m.id, text: `**Summary of the conversation so far**\n\n${m.summary}`, done: true });
      if (Array.isArray(m.recent)) items.push(...itemsFromContext(m.recent as ContextMessage[], root));
    } else if (m.type === 'user') {
      const { text, attachments, files } = splitUserText(m.text ?? '');
      items.push({ kind: 'user', id: m.id, text, attachments, ...(files && { files }) });
    } else if (m.type === 'assistant') {
      // Ids as the live events make them (text and reasoning are numbered per kind within a
      // message), so a reply still being written carries on in the same item after a switch.
      let texts = 0;
      let thoughts = 0;
      (m.content ?? []).forEach((part, i) => {
        if (part.type === 'text') {
          const n = texts++;
          if (part.text?.trim()) items.push({ kind: 'assistant', id: `${m.id}:${n}`, text: part.text, done: true });
          // Questions asked in the reply: still waiting, unless the author has written since (below).
          const { fields } = splitQuestions(part.text ?? '');
          if (fields) items.push({ kind: 'question', id: `${m.id}:${n}:ask`, title: 'Questions', fields, state: 'pending', via: 'message' });
        } else if (part.type === 'tool' && part.name === 'question' && isSettled(part.state?.status)) {
          // Asked with the question tool: the card as it was answered (or skipped).
          const output = part.state?.content?.map((c) => c.text ?? '').join('\n') ?? part.state?.error ?? '';
          const asked = questionFromTool(part.state?.input, output);
          if (asked) {
            items.push({ kind: 'question', id: part.id ?? `${m.id}:${i}`, title: 'Questions', fields: asked.fields, answer: asked.answer, state: asked.answered ? 'answered' : 'dismissed' });
            return;
          }
        } else if (part.type === 'reasoning') {
          const n = thoughts++;
          if (part.text?.trim()) items.push({ kind: 'thinking', id: `${m.id}:r${n}`, text: part.text, done: true, started: part.time?.created ?? 0, ended: part.time?.completed });
        }
        if (part.type === 'tool') {
          const status = part.state?.status;
          const output = part.state?.content?.map((c) => c.text ?? '').join('\n') ?? '';
          const read = root ? readOf(root, part.name ?? '', part.state?.input, output) : null;
          items.push({
            kind: 'tool',
            id: part.id ?? `${m.id}:${i}`,
            name: part.name ?? 'tool',
            summary: read ? readLabel(read) : toolSummary(part.state?.input),
            input: part.state?.input,
            note: describeTool(part.name ?? 'tool', part.state?.input, NO_NAMES, output).note,
            ...(read ? { read: { path: read.path, from: read.start, to: read.start + read.lines.length - 1 } } : {}),
            status: status === 'error' || status === 'failed' ? 'failed' : status === 'running' || status === 'pending' ? 'running' : 'done',
            detail: (part.state?.error ?? part.state?.content?.map((c) => c.text ?? '').join('\n') ?? '').slice(0, 4000),
          });
        }
      });
    }
  }
  // A reply's questions the author has written since: answered (that message has the answers).
  let wrote = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'user') wrote = true;
    else if (it.kind === 'question' && it.via === 'message' && it.state === 'pending' && wrote) items[i] = { ...it, state: 'answered' };
  }
  return items;
}

const isSettled = (status: string | undefined) => status !== 'running' && status !== 'pending';

/**
 * The latest model call's prompt size (input plus cached tokens): how much of
 * the context window the conversation fills. (session.usage.updated carries
 * the session's running total instead, which overstates it.)
 */
export function contextTokens(messages: ContextMessage[]): number | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = messages[i].tokens;
    if (messages[i].type !== 'assistant' || !t) continue;
    const total = (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0);
    if (total > 0) return total;
  }
  return null;
}
