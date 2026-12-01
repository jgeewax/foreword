import { describe, expect, it } from 'vitest';
import { REMINDER_START } from './message-context';
import { aboutTime, fastModel, notesMarkdown, notesMessage, notesOf, readFraction, readRate, readAsked, readChoiceMessage, readReminder, readSecondsLeft, withoutReadAsked, type BookRead, type ChapterRead } from './report-read';
import { REPORT_INSTRUCTIONS } from './report-mode';
import type { ModelInfo } from './types';

const CHAPTERS: ChapterRead[] = [
  { path: 'ch/a.typ', number: 1, title: 'Alpha', state: 'done', notes: 'holds: vectors\nnot: thin | ch/a.typ:4' },
  { path: 'ch/b.typ', number: 2, title: 'Beta "B"', state: 'failed' },
  { path: 'ch/c.typ', number: 3, title: 'Gamma', state: 'done', notes: 'holds: matrices' },
];

describe('the read', () => {
  it('asks for one chapter, with the question', () => {
    expect(notesMessage(' How consistent are my chapters? ', { path: 'ch/a.typ', number: 1, title: 'Alpha' })).toBe(
      "The author's question, for the whole book: How consistent are my chapters?\n\nRead chapter 1, “Alpha” (ch/a.typ) whole, with what it includes, and write its notes.",
    );
    expect(notesMessage('Q', { path: 'pre.typ', number: null, title: 'Preface' })).toContain('Read “Preface” (pre.typ)');
  });

  it('takes the notes block, or the reply when it wrote none', () => {
    expect(notesOf('Here:\n\n```notes\nholds: x\nworking: y | a.typ:3\n```\nDone.')).toBe('holds: x\nworking: y | a.typ:3');
    expect(notesOf('  holds: just prose  ')).toBe('holds: just prose');
    expect(notesOf('x'.repeat(5000))).toHaveLength(4000);
  });

  it('sends every chapter’s notes with the message, as a note the chat leaves out', () => {
    const r = readReminder({ question: 'Q', chapters: CHAPTERS, state: 'done' });
    expect(r.startsWith(REMINDER_START)).toBe(true);
    expect(r).toContain("Foreword had 2 of the book's 3 chapters read on its own");
    expect(r).toContain('No notes for chapter 2, “Beta "B"”: read those yourself if a finding needs them.');
    expect(r).toContain('<chapter-notes path="ch/a.typ" chapter="1" title="Alpha">\nholds: vectors\nnot: thin | ch/a.typ:4\n</chapter-notes>');
    expect(r).not.toContain('path="ch/b.typ"');
    expect(readReminder({ question: 'Q', chapters: CHAPTERS, state: 'skimmed' })).toContain('the author had the read cut short, so skim those');
    expect(readReminder({ question: 'Q', chapters: [CHAPTERS[0]], state: 'done' })).toContain("each of the book's 1 chapters");
  });

  it('keeps the notes beside the report', () => {
    const md = notesMarkdown('How consistent?', { chapters: CHAPTERS });
    expect(md).toContain('# Chapter notes: How consistent?');
    expect(md).toContain('## 1. Alpha\n\n`ch/a.typ`\n\nholds: vectors');
    expect(md).toContain('## 2. Beta "B"\n\n`ch/b.typ`\n\n_Not read._');
  });
});

describe('a reply that asks to have the whole book read', () => {
  const ASK = '```wholebook\nwhy: It rests on the text of every chapter.\n```';
  it('is read, with why', () => {
    expect(readAsked(ASK)).toEqual({ why: 'It rests on the text of every chapter.' });
    expect(readAsked(`Sure.\n\n${ASK}\n`)).toEqual({ why: 'It rests on the text of every chapter.' });
    expect(readAsked('```wholebook\n```')).toEqual({ why: '' });
  });

  it('is none while it’s being written, or without the block', () => {
    expect(readAsked('```wholebook\nwhy: It re')).toBeNull();
    expect(readAsked('The whole book. ```wholebooks')).toBeNull();
    expect(readAsked('```report\ntitle: T\n```')).toBeNull();
  });

  it('is shown without its block', () => {
    expect(withoutReadAsked(`Sure.\n\n${ASK}`)).toBe('Sure.');
    expect(withoutReadAsked('Sure.\n```wholebook\nwhy: It')).toBe('Sure.');
    expect(withoutReadAsked(ASK)).toBe('');
    expect(withoutReadAsked('No block.')).toBe('No block.');
  });

  it('is described by the instructions as the parser reads it', () => {
    expect(readAsked(REPORT_INSTRUCTIONS)?.why).toMatch(/^Whether the chapters are consistent/);
  });

  it('sends the question with the notes, since the author’s message only says yes', () => {
    expect(readReminder({ question: 'How consistent\nare they?', chapters: CHAPTERS, state: 'done' })).toContain('“How consistent are they?”');
    expect(readChoiceMessage(true)).not.toBe(readChoiceMessage(false));
  });
});

describe('what reads the chapters', () => {
  const model = (id: string, name = id, supportsTools = true): ModelInfo => ({ providerID: 'claude', id, name, supportsTools }) as ModelInfo;
  it('is the assistant’s faster model when it has one', () => {
    expect(fastModel([model('opus'), model('sonnet'), model('haiku', 'Haiku 4.5')], { providerID: 'claude', id: 'sonnet' })?.id).toBe('haiku');
    expect(fastModel([model('gpt-6'), model('gpt-6-mini')], null)?.id).toBe('gpt-6-mini');
    expect(fastModel([model('gemini-3-pro'), model('gemini-3-flash')], null)?.id).toBe('gemini-3-flash');
    expect(fastModel([model('gpt-6-astra'), model('gpt-6-luna', 'GPT-6 Luna')], null)?.id).toBe('gpt-6-luna');
  });

  it('is none when the conversation is on it already, or there’s none, or it can’t use tools', () => {
    expect(fastModel([model('sonnet'), model('haiku')], { providerID: 'claude', id: 'haiku' })).toBeNull();
    expect(fastModel([model('sonnet'), model('opus')], null)).toBeNull();
    expect(fastModel([model('haiku', 'Haiku', false)], null)).toBeNull();
  });
});

describe('how far the read has got, and how long it has left', () => {
  const t0 = 1_000_000;
  const read = (chapters: Partial<ChapterRead>[], rate?: number): Pick<BookRead, 'chapters' | 'rate'> => ({
    chapters: chapters.map((c, i) => ({ path: `c${i}.typ`, number: i + 1, title: `C${i}`, state: 'waiting', words: 6000, ...c })),
    ...(rate ? { rate } : {}),
  });

  it('measures each reader’s speed from the chapters done', () => {
    expect(readRate(read([{ state: 'done', words: 6000, started: t0, ended: t0 + 60_000 }, { state: 'done', words: 3000, started: t0, ended: t0 + 30_000 }]))).toBe(100);
    expect(readRate(read([{ state: 'reading', started: t0 }]))).toBeNull();
  });

  it('works out what’s left with three readers at a time, from the speed so far or an earlier read’s', () => {
    // 100 words a second: 60 s a chapter. Three reading (30 s in), three waiting: 30 s, then 60 s more.
    const r = read([{ state: 'done', started: t0 - 60_000, ended: t0 }, { state: 'reading', started: t0 }, { state: 'reading', started: t0 }, { state: 'reading', started: t0 }, {}, {}, {}]);
    expect(readSecondsLeft(r, t0 + 30_000)).toBe(90);
    expect(readSecondsLeft(read([{ state: 'reading', started: t0 }, {}]), t0)).toBeNull();
    expect(readSecondsLeft(read([{ state: 'reading', started: t0 }, {}], 200), t0)).toBe(30);
    expect(readSecondsLeft(read([{ state: 'done', started: t0 - 60_000, ended: t0 }]), t0)).toBe(0);
  });

  it('says how far it is by words, a chapter being read at most most of the way', () => {
    expect(readFraction(read([{ state: 'done' }, {}]), t0)).toBe(0.5);
    expect(readFraction(read([{ state: 'reading', lines: 100, seen: 100, started: t0 }, {}]), t0)).toBeCloseTo(0.4);
    expect(readFraction(read([{ state: 'reading', started: t0 }, {}], 100), t0 + 600_000)).toBeCloseTo(0.45);
  });

  it('says the time left as people do', () => {
    expect(aboutTime(20)).toBe('under a minute');
    expect(aboutTime(70)).toBe('about a minute');
    expect(aboutTime(250)).toBe('about 4 min');
  });
});
