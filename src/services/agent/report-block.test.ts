import { describe, expect, it } from 'vitest';
import { hasReport, reportOf, withoutReport } from './report-block';
import { REPORT_INSTRUCTIONS } from './report-mode';

const REPLY = `I counted every chapter and read the three the findings rest on.

\`\`\`report
title: How consistent are my chapters?
about: book
verdict: The frame is consistent. What goes inside it drifts.
summary: Every chapter keeps the same opening and close.
But pictures give way to code.

working: Every chapter keeps the same frame
why: All 25 open with #chaptergoals.
at: chapters/ch01.typ:6 | Chapter 1's goals
at: \`chapters/ch22.typ:6\`

not: **Pictures give way to code**
why: Part 1 has 6.8 figures a chapter,
and Part 5 has 2.5.
at: chapters/ch18.typ:319 | "The scree plot", with no plot
next: Draw the scree plot in chapter 18 | figures
next: Leave a note to draw it | todo

change: Give chapter 18 its pictures
why: It's the only chapter with none.
next: Should it have them? | Discuss

read: Counted all 25 chapters.
\`\`\``;

describe('reportOf', () => {
  it('reads the report’s fields and its findings, each with its evidence, places and steps', () => {
    const r = reportOf(REPLY)!;
    expect(r).toMatchObject({
      title: 'How consistent are my chapters?',
      about: 'book',
      verdict: 'The frame is consistent. What goes inside it drifts.',
      summary: 'Every chapter keeps the same opening and close.\nBut pictures give way to code.',
      read: 'Counted all 25 chapters.',
      writing: false,
    });
    expect(r.findings.map((f) => [f.kind, f.title])).toEqual([
      ['working', 'Every chapter keeps the same frame'],
      ['not', 'Pictures give way to code'],
      ['change', 'Give chapter 18 its pictures'],
    ]);
    expect(r.findings[0].at).toEqual([
      { place: 'chapters/ch01.typ:6', label: "Chapter 1's goals" },
      { place: 'chapters/ch22.typ:6', label: '' },
    ]);
    expect(r.findings[1].why).toBe('Part 1 has 6.8 figures a chapter,\nand Part 5 has 2.5.');
    expect(r.findings[1].next).toEqual([
      { text: 'Draw the scree plot in chapter 18', to: 'figures' },
      { text: 'Leave a note to draw it', to: 'todo' },
    ]);
    expect(r.findings[2].next).toEqual([{ text: 'Should it have them?', to: 'discuss' }]);
  });

  it('reads a block still being written, its last line left until it ends', () => {
    const part = REPLY.slice(0, REPLY.indexOf('next: Draw') + 'next: Draw the scr'.length);
    const r = reportOf(part)!;
    expect(r.writing).toBe(true);
    expect(r.findings).toHaveLength(2);
    expect(r.findings[1].next).toEqual([]);
    expect(r.findings[1].at).toHaveLength(1);
  });

  it('takes other words for a finding’s kind, and a place without a label', () => {
    const r = reportOf('```report\ntitle: T\nproblem: Too long\nwhere: chapters/a.typ:3-9\nstrength: Clear\nfix: Cut it\n```')!;
    expect(r.findings.map((f) => f.kind)).toEqual(['not', 'working', 'change']);
    expect(r.findings[0].at).toEqual([{ place: 'chapters/a.typ:3-9', label: '' }]);
  });

  it('takes the first line of a place that lists several', () => {
    const r = reportOf('```report\nnot: Thin\nat: ch18.typ:44, 113-120, 204 | three spots\n```')!;
    expect(r.findings[0].at).toEqual([{ place: 'ch18.typ:44', label: 'three spots' }]);
  });

  it('leaves out what isn’t a place, and a step to a mode it doesn’t know keeps its words', () => {
    const r = reportOf('```report\nnot: Thin\nat: somewhere in chapter 3\nat: Book profile: Parts 4–5 average 1.8\nat: main.typ | the parts\nat: chapters/My Chapter.typ:12-14\nnext: Ask a friend | the pub\n```')!;
    expect(r.findings[0].at).toEqual([
      { place: 'main.typ', label: 'the parts' },
      { place: 'chapters/My Chapter.typ:12-14', label: '' },
    ]);
    expect(r.findings[0].next).toEqual([{ text: 'Ask a friend | the pub', to: null }]);
  });

  it('isn’t fooled by a raw block inside the report', () => {
    const r = reportOf('```report\ntitle: T\nnot: Old syntax\nwhy: It writes\n```typst\n#set x\n```\nstill.\nread: All.\n```\nAfter.')!;
    expect(r.writing).toBe(false);
    expect(r.read).toBe('All.');
    expect(r.findings[0].why).toContain('#set x');
  });

  it('is null without a report block', () => {
    expect(reportOf('Just words.')).toBeNull();
    expect(reportOf('```answer\nanswer: x\n```')).toBeNull();
  });
});

describe('withoutReport', () => {
  it('keeps what’s around the block', () => {
    expect(withoutReport(`${REPLY}\n\nAsk me about any of it.`)).toBe('I counted every chapter and read the three the findings rest on.\n\nAsk me about any of it.');
    expect(withoutReport('No report.')).toBe('No report.');
    expect(hasReport(REPLY)).toBe(true);
    expect(hasReport('```reported\n```')).toBe(false);
  });
});

describe('the instructions', () => {
  it('give an example the parser reads whole', () => {
    const example = /```report[\s\S]*?\n```/.exec(REPORT_INSTRUCTIONS)![0];
    const r = reportOf(example)!;
    expect(r.writing).toBe(false);
    expect(r.findings.map((f) => f.kind)).toEqual(['working', 'not', 'change']);
    expect(r.findings.every((f) => f.why && f.at.length)).toBe(true);
    expect(r.findings[1].next[0].to).toBe('figures');
  });
});
