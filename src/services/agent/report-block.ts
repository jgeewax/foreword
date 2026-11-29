// A Report mode reply's ```report block (report-mode.ts says how it's
// written): the report's title, what it covers, the verdict, and its findings,
// each with its evidence, places and a step to take. The chat draws the block
// as a card, and Foreword saves the report (reports.ts).
import { closingFence } from './fences';
import { modeNamed, type AgentMode } from './modes';

/** What a finding is: something working, something that isn't, or a change to make. */
export type FindingKind = 'working' | 'not' | 'change';

/** A place a finding points to: `chapters/one.typ:42` (or `:42-48`) and a short label. */
export type ReportPlace = { place: string; label: string };

/** A step to take from a finding: in a mode, or a TODO left at its first place. */
export type ReportNext = { text: string; to: AgentMode | 'todo' | null };

export type Finding = { kind: FindingKind; title: string; why: string; at: ReportPlace[]; next: ReportNext[] };

/** A report as the assistant wrote it. */
export type ReportDraft = {
  title: string;
  /** What it covers, as written: "book", "contents", or chapters' files. */
  about: string;
  verdict: string;
  summary: string;
  findings: Finding[];
  read: string;
  /** Its block is still being written. */
  writing: boolean;
};

/** Where a reply's report starts: a ```report fence on a line of its own. */
const OPEN = /(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*report[ \t]*(?=\n)/i;

/** The reply's report block: where it is, its body, and whether it's closed. */
function reportBlock(text: string): { start: number; end: number; body: string; closed: boolean } | null {
  const open = OPEN.exec(text);
  if (!open) return null;
  const start = open.index + open[1].length;
  const lines = text.slice(start).split('\n');
  const close = closingFence(lines, 0);
  const body = lines.slice(1, close < 0 ? lines.length : close).join('\n');
  const end = close < 0 ? text.length : start + lines.slice(0, close + 1).join('\n').length;
  return { start, end, body, closed: close >= 0 };
}

/** Whether a reply has a report block (closed or still being written). */
export const hasReport = (text: string) => OPEN.test(text);

const KINDS: Record<string, FindingKind> = {
  working: 'working',
  works: 'working',
  strength: 'working',
  good: 'working',
  not: 'not',
  notworking: 'not',
  isnt: 'not',
  problem: 'not',
  weakness: 'not',
  weak: 'not',
  change: 'change',
  fix: 'change',
  suggestion: 'change',
};
const TEXT_KEYS = new Set(['title', 'about', 'verdict', 'summary', 'read']);
const PART_KEYS = new Set(['why', 'at', 'next', 'where']);
const KEY = /^[ \t]*(?:[-*][ \t]+)?\**([a-z][a-z' ]*?)\**[ \t]*:[ \t]?(.*)$/i;

const unquote = (s: string) => s.trim().replace(/^`(.*)`$/s, '$1').replace(/^"(.*)"$/s, '$1').replace(/^“(.*)”$/s, '$1').replace(/^\*\*(.*)\*\*$/s, '$1').trim();
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

function place(value: string): ReportPlace | null {
  const [where, ...label] = oneLine(value).split('|').map((p) => p.trim());
  // "ch18.typ:44, 113, 204": the first of the lines it lists.
  const p = unquote(where ?? '').replace(/^(.+?:\d+(?:[-–]\d+)?)(?:\s*,\s*\d+(?:[-–]\d+)?)+$/, '$1');
  // A file and line, or a file (its extension starts with a letter: "average 1.8" isn't one).
  return /^[^:|]+\.[a-z]\w*(?::\d+(?:[-–]\d+)?)?$/i.test(p) ? { place: p, label: unquote(label.join(' | ')) } : null;
}

function next(value: string): ReportNext | null {
  const ps = oneLine(value).split('|').map((p) => p.trim());
  const last = ps.length > 1 ? ps[ps.length - 1].toLowerCase() : '';
  const to = last === 'todo' ? 'todo' : last ? modeNamed(last) : null;
  const text = unquote((to ? ps.slice(0, -1) : ps).join(' | '));
  return text ? { text, to } : null;
}

/**
 * The report a reply's ```report block gives, as far as it's written (its
 * last line waits while the block is still open), or null without one. A line
 * with no key goes on with the one before.
 */
export function reportOf(text: string): ReportDraft | null {
  const block = reportBlock(text);
  if (!block) return null;
  const r: ReportDraft = { title: '', about: '', verdict: '', summary: '', findings: [], read: '', writing: !block.closed };
  const lines = block.body.split('\n');
  if (!block.closed) lines.pop();
  // Each line's key and value; a line without one goes on with the one before.
  const fields: { key: string; value: string }[] = [];
  for (const line of lines) {
    const m = KEY.exec(line);
    const key = m?.[1].toLowerCase().replace(/[' ]/g, '');
    if (m && key && (TEXT_KEYS.has(key) || PART_KEYS.has(key) || KINDS[key])) fields.push({ key, value: m[2] });
    else if (fields.length && line.trim()) fields[fields.length - 1].value += `\n${line}`;
  }
  let finding: Finding | null = null;
  for (const { key, value } of fields) {
    if (KINDS[key]) {
      const title = unquote(oneLine(value));
      finding = title ? { kind: KINDS[key], title, why: '', at: [], next: [] } : null;
      if (finding) r.findings.push(finding);
    } else if (PART_KEYS.has(key)) {
      if (!finding) continue;
      if (key === 'why') finding.why = [finding.why, value.trim()].filter(Boolean).join(' ');
      else if (key === 'next') {
        const n = next(value);
        if (n && finding.next.length < 2) finding.next.push(n);
      } else {
        const p = place(value);
        if (p && finding.at.length < 4) finding.at.push(p);
      }
    } else {
      r[key as 'title' | 'about' | 'verdict' | 'summary' | 'read'] = key === 'summary' ? value.trim() : unquote(oneLine(value));
      finding = null;
    }
  }
  return r;
}

/** The reply as the chat shows it around the report's card: what's before and after its block. */
export function withoutReport(text: string): string {
  const block = reportBlock(text);
  if (!block) return text;
  return [text.slice(0, block.start).trimEnd(), text.slice(block.end).trim()].filter(Boolean).join('\n\n');
}

const KIND_WORDS: Record<FindingKind, string> = { working: 'What’s working', not: 'What isn’t working', change: 'What I’d change' };

/** The report as plain text, for Copy: the question, the verdict, each kind of finding with its places, and how it got here. */
export function reportText(r: Pick<ReportDraft, 'title' | 'verdict' | 'summary' | 'findings' | 'read'>): string {
  const out = [r.title, r.verdict, r.summary].filter(Boolean);
  for (const kind of ['working', 'not', 'change'] as const) {
    const fs = r.findings.filter((f) => f.kind === kind);
    if (!fs.length) continue;
    out.push(`${KIND_WORDS[kind]}:\n${fs.map((f) => `- ${f.title}${f.why ? `: ${f.why.replace(/\s+/g, ' ')}` : ''}${f.at.length ? ` (${f.at.map((p) => p.place).join(', ')})` : ''}`).join('\n')}`);
  }
  if (r.read) out.push(r.read);
  return out.join('\n\n');
}
