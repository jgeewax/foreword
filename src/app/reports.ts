// Reports kept in the book's folder, in .foreword/reports: one Markdown file
// each, so they're versioned with the book, readable anywhere, and the
// assistant can read an earlier one. A report is what a Report mode reply
// wrote (report-block.ts) with Foreword's own numbers as the book was then
// (book-profile.ts): the tab reads the file back as it was written. Pure;
// studio.ts writes and reads the files.

import type { Finding, FindingKind, ReportDraft, ReportNext, ReportPlace } from '../services/agent/report-block';
export type { Finding, ReportNext } from '../services/agent/report-block';
import { modeConfig, modeNamed } from '../services/agent/modes';
import { metricsFor, metricValue, median, type BookProfile, type ChapterProfile } from './book-profile';
import { slugify } from './chapters';

export const REPORTS_DIR = '.foreword/reports';

/** Whether a file is one of the book's reports. */
export const isReportFile = (path: string) => path.startsWith(`${REPORTS_DIR}/`) && path.endsWith('.md') && !path.endsWith('.notes.md');

/** A count's column: its key (book-profile.ts's metrics) and its name. */
export type NumbersColumn = { key: string; label: string };

/** A chapter's counts as they were, and whether the report is about it. */
export type NumbersRow = { path: string; number: number | null; title: string; part: string | null; values: number[]; about: boolean };

/** Foreword's counts for every chapter, when the report was written. */
export type ReportNumbers = { columns: NumbersColumn[]; rows: NumbersRow[] };

export type SavedReport = Omit<ReportDraft, 'writing'> & {
  /** Its file. */
  path: string;
  /** When it was written (ISO, local time). */
  written: string;
  /** Who wrote it: "Claude Code · Sonnet 4.6". */
  by: string;
  /** The chapters' notes from the read before it, beside it (`<report>.notes.md`), if the whole book was read. */
  notes?: string;
  numbers: ReportNumbers | null;
};

/** A report in the list of earlier ones: its file, question and when. */
export type ReportEntry = { path: string; title: string; written: string };

// ---- what a report is about ----------------------------------------------------------------

/**
 * The chapters a report's `about:` names (files, numbers or titles), from the
 * profile; none for the book or its contents (or what it can't find).
 */
export function aboutChapters(about: string, profile: BookProfile): ChapterProfile[] {
  const a = about.trim();
  if (!a || /^(?:the )?(?:whole )?(?:book|contents|table of contents|toc|outline|structure|all(?: chapters)?|every chapter|chapters)$/i.test(a)) return [];
  const out = new Set<ChapterProfile>();
  for (const piece of a.split(/\s*[,;]\s*|\s+and\s+/i).filter(Boolean)) {
    const p = piece
      .replace(/^(?:chapters?|ch\.?)\s*(?=\d)|^chapters?\s+/i, '')
      .replace(/:\d+(?:-\d+)?$/, '')
      .trim();
    const low = p.toLowerCase();
    const c = /^\d+$/.test(p)
      ? profile.all.find((x) => x.number === Number(p))
      : (profile.all.find((x) => x.path === p || x.files.includes(p) || x.path.endsWith(`/${p}`)) ?? profile.all.find((x) => x.title.toLowerCase() === low));
    if (c) out.add(c);
  }
  return profile.all.filter((c) => out.has(c));
}

/** The numbers a report keeps: every chapter's counts now, the ones it's about marked. */
export function reportNumbers(profile: BookProfile, about: string): ReportNumbers | null {
  if (!profile.chapters.length) return null;
  const these = aboutChapters(about, profile);
  // A report on front matter (a preface) shows it beside the chapters.
  const rows = [...profile.chapters, ...these.filter((c) => !profile.chapters.includes(c))];
  const columns = metricsFor(profile, rows).map((m) => ({ key: m.key, label: m.label }));
  return {
    columns,
    rows: rows.map((c) => ({ path: c.path, number: c.number, title: c.title, part: c.part, values: columns.map((m) => metricValue(c, m.key)), about: these.includes(c) })),
  };
}

// ---- a finding's steps -----------------------------------------------------------------------

const FOUND: Record<FindingKind, string> = { working: 'what’s working', not: 'what isn’t working', change: 'a change it suggests' };

/**
 * A finding taken to a mode (its step, or Discuss): the step in the author's
 * words, then the finding as the report has it, so the message stands on its
 * own in a chat that never saw the report.
 */
export function findingMessage(report: Pick<SavedReport, 'title' | 'path'>, f: Finding, next: ReportNext | null): string {
  const ask = next?.text.trim() || `Let’s talk about this: ${f.title}.`;
  const why = f.why.replace(/\s+/g, ' ').trim();
  const places = f.at.map((p) => (p.label ? `${p.place} (${p.label})` : p.place)).join(', ');
  return `${ask}\n\nFrom the report “${report.title}” (${report.path}), ${FOUND[f.kind]}: “${f.title}”.${why ? ` ${why}` : ''}${places ? ` Where: ${places}.` : ''}`;
}

/** The text with a `// TODO:` line before line `line` (1-based), indented as that line is; the same text if there's no such line. */
export function withTodoAt(text: string, line: number, todo: string): string {
  const lines = text.split('\n');
  if (line < 1 || line > lines.length) return text;
  const indent = /^[ \t]*/.exec(lines[line - 1])![0];
  lines.splice(line - 1, 0, `${indent}// TODO: ${todo.replace(/\s+/g, ' ').trim()}`);
  return lines.join('\n');
}

// ---- the file --------------------------------------------------------------------------------

/** Its file: the day it was written and the question, `-2` and on if that's taken. */
export function reportPath(title: string, written: Date, taken: readonly string[]): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = `${written.getFullYear()}-${pad(written.getMonth() + 1)}-${pad(written.getDate())}`;
  const base = `${REPORTS_DIR}/${day}-${slugify(title, 'report')}`;
  let path = `${base}.md`;
  for (let i = 2; taken.includes(path); i++) path = `${base}-${i}.md`;
  return path;
}

/** A date as the report's front matter keeps it: local time, to the minute. */
export function writtenStamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const HEADINGS: Record<FindingKind, string> = { working: 'What’s working', not: 'What isn’t working', change: 'What I’d change' };
const NUMBERS = 'By the numbers';
const READ = 'How it got here';

/** A step's mode as the file says it ("in Figures"), or a TODO. */
const nextLine = (n: ReportNext) => `Next${n.to === 'todo' ? ', as a TODO' : n.to ? `, in ${modeConfig(n.to).label}` : ''}: ${n.text}`;

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
const num = (n: number) => (Number.isInteger(n) ? n.toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 1 }));
/** A path from the report's file to a book file, for a link that works in the folder and on GitHub. */
const fromReport = (path: string) => `../../${path.split('/').map(encodeURIComponent).join('/')}`;

/** The report as its file: front matter, the verdict, the findings, the numbers and how it got here. */
export function reportMarkdown(r: SavedReport): string {
  const out: string[] = ['---', `title: ${r.title.replace(/\n/g, ' ')}`, `about: ${r.about || 'book'}`, `written: ${r.written}`, ...(r.by ? [`by: ${r.by}`] : []), ...(r.notes ? [`notes: ${r.notes}`] : []), '---', '', `# ${r.title}`, ''];
  if (r.verdict) out.push(`**${r.verdict}**`, '');
  if (r.summary) out.push(r.summary.trim(), '');
  for (const kind of ['working', 'not', 'change'] as const) {
    const fs = r.findings.filter((f) => f.kind === kind);
    if (!fs.length) continue;
    out.push(`## ${HEADINGS[kind]}`, '');
    fs.forEach((f, i) => {
      out.push(`### ${kind === 'change' ? `${i + 1}. ` : ''}${f.title}`, '');
      if (f.why) out.push(f.why.trim(), '');
      if (f.at.length) out.push(...f.at.map((p) => `- \`${p.place}\`${p.label ? ` ${p.label}` : ''}`), '');
      if (f.next.length) out.push(...f.next.map(nextLine), '');
    });
  }
  const n = r.numbers;
  if (n?.rows.length) {
    const parts = n.rows.some((row) => row.part);
    const head = ['Ch', 'Chapter', ...(parts ? ['Part'] : []), ...n.columns.map((c) => c.label)];
    const compared = n.rows.filter((row) => row.number !== null || !n.rows.some((x) => x.number !== null));
    out.push(`## ${NUMBERS}`, '', `Foreword's own counts, as the book was then${n.rows.some((row) => row.about) ? '. The chapters this report is about are in bold' : ''}.`, '');
    out.push(`| ${head.join(' | ')} |`, `| ${head.map((_, i) => (i < (parts ? 3 : 2) ? '---' : '---:')).join(' | ')} |`);
    for (const row of n.rows) {
      const name = `[${cell(row.title)}](${fromReport(row.path)})`;
      out.push(`| ${row.number ?? '–'} | ${row.about ? `**${name}**` : name} | ${parts ? `${cell(row.part ?? '')} | ` : ''}${row.values.map(num).join(' | ')} |`);
    }
    if (compared.length > 1) out.push(`|  | Median of ${compared.length} chapters | ${parts ? ' | ' : ''}${n.columns.map((_, i) => num(median(compared.map((row) => row.values[i])))).join(' | ')} |`);
    out.push('');
  }
  if (r.read) out.push(`## ${READ}`, '', r.read.trim(), '');
  return out.join('\n');
}

/** A metric's key from its column's name ("Code blocks", "#exercise"). */
function columnKey(label: string): string {
  const l = label.trim();
  if (l.startsWith('#')) return `el:${l.slice(1)}`;
  const known: Record<string, string> = {
    words: 'words',
    sections: 'sections',
    subsections: 'subsections',
    'code blocks': 'code',
    figures: 'figures',
    tables: 'tables',
    images: 'images',
    footnotes: 'footnotes',
    todos: 'todos',
  };
  return known[l.toLowerCase()] ?? l.toLowerCase();
}

/** A table row's cells, a `\|` kept in its cell. */
function cells(line: string): string[] {
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (s[i] === '|') {
      out.push(cur.trim());
      cur = '';
    } else cur += s[i];
  }
  out.push(cur.trim());
  return out;
}

/** Its front matter's fields and what follows it. */
function frontMatter(text: string): { fields: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text.replace(/\r\n/g, '\n'));
  if (!m) return { fields: {}, body: text };
  const fields: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    const f = /^([a-z]+):\s*(.*)$/i.exec(line);
    if (f) fields[f[1].toLowerCase()] = f[2].trim();
  }
  return { fields, body: text.replace(/\r\n/g, '\n').slice(m[0].length) };
}

/** A report's entry in the list, from its front matter (its first heading, else its file's name). */
export function reportEntry(path: string, text: string): ReportEntry {
  const { fields, body } = frontMatter(text);
  const title = fields.title || /^#\s+(.+)$/m.exec(body)?.[1].trim() || path.split('/').pop()!.replace(/\.md$/, '');
  return { path, title, written: fields.written ?? /(\d{4}-\d{2}-\d{2})/.exec(path)?.[1] ?? '' };
}

/** A report file read back as the tab shows it (as Foreword wrote it, or close: it's the author's file too). */
export function parseReportFile(path: string, text: string): SavedReport {
  const { fields, body } = frontMatter(text);
  const r: SavedReport = { path, title: fields.title ?? '', about: fields.about ?? 'book', written: fields.written ?? '', by: fields.by ?? '', ...(fields.notes ? { notes: fields.notes } : {}), verdict: '', summary: '', findings: [], read: '', numbers: null };
  const lines = body.split('\n');
  let section: FindingKind | 'numbers' | 'read' | 'intro' = 'intro';
  let finding: Finding | null = null;
  const intro: string[] = [];
  const read: string[] = [];
  const table: string[] = [];
  for (const line of lines) {
    const h1 = /^#\s+(.+)$/.exec(line);
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    const h3 = /^###\s+(.+?)\s*$/.exec(line);
    if (h1 && section === 'intro') {
      if (!r.title) r.title = h1[1].trim();
      continue;
    }
    if (h2) {
      const name = h2[1].replace(/[’']/g, "'").toLowerCase();
      section = /working/.test(name) && !/isn't|not/.test(name) ? 'working' : /isn't|not working|doesn't/.test(name) ? 'not' : /change/.test(name) ? 'change' : /numbers/.test(name) ? 'numbers' : /got here|read/.test(name) ? 'read' : section;
      finding = null;
      continue;
    }
    if (section === 'intro') intro.push(line);
    else if (section === 'read') read.push(line);
    else if (section === 'numbers') {
      if (line.trim().startsWith('|')) table.push(line);
    } else if (h3) {
      finding = { kind: section, title: h3[1].replace(/^\d+\.\s+/, '').trim(), why: '', at: [], next: [] };
      r.findings.push(finding);
    } else if (finding) {
      const place = /^\s*[-*]\s+`([^`]+)`\s*(?:[—–-]\s*)?(.*)$/.exec(line);
      const next = /^Next(?:,\s*(?:in|as an?)\s+([\w ]+?))?:\s*(.+)$/i.exec(line.trim());
      if (place) finding.at.push({ place: place[1].trim(), label: place[2].trim() } satisfies ReportPlace);
      else if (next) {
        const said = (next[1] ?? '').trim().toLowerCase();
        finding.next.push({ text: next[2].trim(), to: said === 'todo' ? 'todo' : said ? modeNamed(said) : null });
      } else if (line.trim()) finding.why = finding.why ? `${finding.why}\n${line}` : line;
    }
  }
  // The intro: the verdict in bold, then the summary.
  const paras = intro
    .join('\n')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const bold = paras.length ? /^\*\*([\s\S]+)\*\*$/.exec(paras[0]) : null;
  if (bold) r.verdict = bold[1].trim();
  r.summary = (bold ? paras.slice(1) : paras).join('\n\n');
  r.read = read.join('\n').trim();
  r.numbers = numbersFrom(table);
  return r;
}

/** The numbers table read back: its columns, and a row per chapter (not the median). */
function numbersFrom(table: string[]): ReportNumbers | null {
  if (table.length < 3) return null;
  const head = cells(table[0]);
  const parts = head[2]?.toLowerCase() === 'part';
  const first = parts ? 3 : 2;
  const columns = head.slice(first).map((label) => ({ key: columnKey(label), label }));
  const rows: NumbersRow[] = [];
  for (const line of table.slice(2)) {
    const c = cells(line);
    const name = c[1] ?? '';
    const link = /^(\*\*)?\[(.+)\]\(([^)]+)\)\1?$/.exec(name);
    if (!link) continue;
    const path = decodeURIComponent(link[3].replace(/^(?:\.\.\/)+/, ''));
    const number = /^\d+$/.test(c[0]) ? Number(c[0]) : null;
    rows.push({ path, number, title: link[2], part: parts ? c[2] || null : null, values: c.slice(first).map((v) => Number(v.replace(/,/g, '')) || 0), about: !!link[1] });
  }
  return rows.length ? { columns, rows } : null;
}
