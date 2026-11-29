import { useMemo, useState } from 'react';
import { studio } from '../app/studio';
import { median } from '../app/book-profile';
import { chapterNumber } from '../app/tool-labels';
import { type NumbersRow, type ReportNumbers, type SavedReport } from '../app/reports';
import type { Finding, FindingKind, ReportNext } from '../services/agent/report-block';
import { modeConfig } from '../services/agent/modes';
import { showContextMenu } from '../lib/context-menu';
import { useStore } from '../lib/store';
import { Icon } from './icons';
import { Markdown, MarkdownLine } from './Markdown';

const KINDS: { kind: FindingKind; title: string }[] = [
  { kind: 'working', title: 'What’s working' },
  { kind: 'not', title: 'What isn’t working' },
  { kind: 'change', title: 'What I’d change' },
];

const num = (n: number) => (Number.isInteger(n) ? n.toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 1 }));
/** "29 Nov 2026, 09:15" from the file's stamp; the stamp itself if it isn't a date. */
const when = (stamp: string) => {
  const d = new Date(stamp);
  return Number.isNaN(d.getTime()) ? stamp : d.toLocaleString([], { dateStyle: 'medium', ...(stamp.includes('T') ? { timeStyle: 'short' } : {}) });
};
const rowName = (r: Pick<NumbersRow, 'number' | 'title'>) => (r.number !== null ? `Chapter ${r.number}, ${r.title}` : r.title);
const shortName = (r: Pick<NumbersRow, 'number' | 'title'>) => (r.number !== null ? String(r.number) : r.title.slice(0, 3));

/**
 * The report tab: a report from Report mode, read from its file in
 * .foreword/reports (its verdict, what's working, what isn't, what to change,
 * each with its places and steps to take, and Foreword's numbers as the book
 * was then), or with none, the book by the numbers now and ways to ask for one.
 */
export function ReportTab() {
  const tab = useStore(studio.store, (s) => s.reportTab);
  const r = tab.report;
  const numbers = r ? r.numbers : tab.now;
  const pick = () =>
    void showContextMenu([
      ...tab.reports.map((e) => ({ label: `${e.title} (${when(e.written)})`, checked: e.path === tab.path, action: () => void studio.openReport(e.path) })),
      ...(tab.reports.length ? ['separator' as const] : []),
      { label: 'The Book by the Numbers, Now', checked: !r, action: () => void studio.openReport(null) },
    ]);
  return (
    <div className="report-tab">
      <div className="report-tab-head">
        <button className="report-tab-pick" title="Another report, or the book by the numbers now" onClick={pick}>
          <Icon name="report" size={14} />
          <span className="report-tab-pick-name">{r ? r.title : 'The book by the numbers, now'}</span>
          {tab.reports.length > 0 && <span className="report-tab-count">{tab.reports.length}</span>}
          <Icon name="chevronDown" size={12} />
        </button>
        <span className="spacer" />
        {r && (
          <>
            <button className="link" title={`The report as written, in the book’s folder: ${r.path}`} onClick={() => void studio.openFile(r.path)}>
              Open the file
            </button>
            <button className="report-again" title="Ask the same question again, as the book is now: a new report beside this one" onClick={() => void studio.runReportAgain()}>
              <Icon name="refresh" size={13} />
              Run again
            </button>
          </>
        )}
      </div>
      <div className="report-scroll">
        <article className="report-doc">
          {tab.loading && !r && !numbers ? <p className="report-quiet">Counting…</p> : r ? <ReportBody report={r} /> : <NoReport hasReports={tab.reports.length > 0} />}
          {numbers && numbers.rows.length > 0 && <Numbers numbers={numbers} metric={tab.metric} now={!r} />}
          {r?.read && (
            <section className="report-section report-read">
              <h2>How it got here</h2>
              <Markdown text={r.read} />
              <p className="report-quiet">
                Kept in the book’s folder as <code>{r.path}</code>.
                {r.notes && (
                  <>
                    {' '}
                    Each chapter was read on its own first:{' '}
                    <button className="link" title={r.notes} onClick={() => void studio.openFile(r.notes!)}>
                      the chapters’ notes
                    </button>
                    .
                  </>
                )}
              </p>
            </section>
          )}
        </article>
      </div>
    </div>
  );
}

function ReportBody({ report: r }: { report: SavedReport }) {
  const about = r.numbers?.rows.filter((row) => row.about) ?? [];
  const aboutWords = about.length ? about.map(rowName).join('; ') : /contents|toc|outline|structure/i.test(r.about) ? 'The book’s contents and shape' : 'The whole book';
  return (
    <>
      <header className="report-title">
        <div className="report-kicker">
          <span className="report-glyph" aria-hidden>
            {modeConfig('report').icon}
          </span>
          Report · {when(r.written)}
          {r.by && <> · {r.by}</>}
        </div>
        <h1>{r.title}</h1>
        <div className="report-about">{aboutWords}</div>
      </header>
      {r.verdict && (
        <p className="report-verdict">
          <MarkdownLine text={r.verdict} />
        </p>
      )}
      {r.summary && (
        <div className="report-summary">
          <Markdown text={r.summary} />
        </div>
      )}
      {KINDS.map(({ kind, title }) => {
        const fs = r.findings.filter((f) => f.kind === kind);
        if (!fs.length) return null;
        return (
          <section key={kind} className={`report-section report-${kind}`}>
            <h2>
              {title} <span className="report-section-count">{fs.length}</span>
            </h2>
            <div className="report-findings">
              {fs.map((f, i) => (
                <FindingCard key={i} finding={f} rank={kind === 'change' ? i + 1 : null} />
              ))}
            </div>
          </section>
        );
      })}
    </>
  );
}

/** A finding: what was found, the evidence, the places that show it, and the steps to take from it. */
function FindingCard({ finding: f, rank }: { finding: Finding; rank: number | null }) {
  const running = useStore(studio.store, (s) => s.agent.running);
  const steps: { next: ReportNext | null; label: string; mode: string; title: string }[] = f.next.map((n) => ({
    next: n,
    label: n.text,
    mode: n.to ?? 'discuss',
    title: n.to === 'todo' ? 'Leave a TODO at its first place' : `In ${modeConfig(n.to ?? 'discuss').label} mode, with this finding`,
  }));
  // What isn't working, or a change: always a way to talk it over, and to leave a note at its place.
  if (f.kind !== 'working' && !f.next.some((n) => n.to === 'discuss')) steps.push({ next: null, label: 'Discuss', mode: 'discuss', title: 'Talk it over in Discuss mode, with this finding' });
  if (f.kind !== 'working' && f.at.some((p) => /:\d/.test(p.place)) && !f.next.some((n) => n.to === 'todo'))
    steps.push({ next: { text: f.title, to: 'todo' }, label: 'Add as TODO', mode: 'todo', title: `A TODO at ${f.at.find((p) => /:\d/.test(p.place))!.place}: “${f.title}”` });
  return (
    <div className={`finding kind-${f.kind}`}>
      <div className="finding-title">
        {rank !== null && <span className="finding-rank">{rank}</span>}
        <MarkdownLine text={f.title} />
      </div>
      {f.why && (
        <div className="finding-why">
          <Markdown text={f.why} />
        </div>
      )}
      {f.at.length > 0 && (
        <div className="finding-places">
          {f.at.map((p, i) => (
            <button key={i} className="finding-place" title={`Open ${p.place}`} onClick={() => void studio.openReportPlace(p.place)}>
              <code>{p.place.split('/').pop()}</code>
              {p.label && <span className="finding-place-label">{p.label}</span>}
            </button>
          ))}
        </div>
      )}
      {steps.length > 0 && (
        <div className="finding-steps">
          {steps.map((s, i) => (
            <button
              key={i}
              className={`finding-step mode-${s.mode}`}
              disabled={running && s.mode !== 'todo'}
              title={s.title}
              onClick={() => void (s.next?.to === 'todo' ? studio.findingTodo(f, s.next.text) : studio.reportStep(f, s.next))}
            >
              <span className="mode-glyph" aria-hidden>
                {s.mode === 'todo' ? '+' : modeConfig(s.mode as 'discuss').icon}
              </span>
              <span className="finding-step-text">{s.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** With no report: what reports are, and questions to start from. */
function NoReport({ hasReports }: { hasReports: boolean }) {
  const names = useStore(studio.store, (s) => s.names);
  const active = useStore(studio.store, (s) => s.active);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const here = useMemo(() => (active ? studio.todoBook().chapterOf(active) : null), [active, names]);
  const n = here ? chapterNumber(here, names) : null;
  const title = here ? (names.titles[here] ?? here) : null;
  const chapter = here ? (n !== null ? `chapter ${n}, “${title}”` : `“${title}”`) : null;
  const auto = useStore(studio.store, (s) => s.agent.auto);
  // In Auto a comparison goes in Report mode as it is; otherwise the chat goes to Report mode for it, and says so.
  const compare = async (text: string) => {
    if (!auto) await studio.setMode('report');
    studio.fillComposer(text);
  };
  const starters = [
    ...(chapter ? [{ label: `What’s working in ${chapter}, and what isn’t?`, ask: `What's working in ${chapter}, and what isn't?` }] : []),
    { label: 'How consistent are my chapters?', ask: 'How consistent are my chapters? Do they hold similar amounts (code, figures, exercises) and have a similar structure?' },
    { label: 'Look through my contents and the chapters’ layout: what should change?', ask: "Look through my table of contents and the chapters' layout: what's working, what isn't, and what should change?" },
  ];
  return (
    <header className="report-title report-none">
      <div className="report-kicker">
        <span className="report-glyph" aria-hidden>
          {modeConfig('report').icon}
        </span>
        Reports
      </div>
      <h1>{hasReports ? 'The book by the numbers, now' : 'No reports yet'}</h1>
      <p className="report-intro">
        Ask a question bigger than a passage, in Report mode or just in your own words, and the assistant writes a report: what’s working, what isn’t, and what it would change, with the places that
        show it. Foreword counts what each chapter holds itself, below, so the numbers are exact. Reports are kept in the book’s folder, in <code>.foreword/reports</code>.
      </p>
      <div className="report-starters">
        {starters.map((s, i) => (
          <button key={i} className="report-starter mode-report" onClick={() => void studio.askReport(s.ask)}>
            <span className="mode-glyph" aria-hidden>
              {modeConfig('report').icon}
            </span>
            {s.label}
          </button>
        ))}
        {chapter && (
          <button className="report-starter mode-report" title="Name the other chapter in the message box" onClick={() => void compare(`Compare ${chapter} with chapter `)}>
            <span className="mode-glyph" aria-hidden>
              ⇄
            </span>
            Compare {chapter} with another…
          </button>
        )}
      </div>
    </header>
  );
}

/**
 * By the numbers: Foreword's counts for every chapter, one count at a time as
 * bars grouped by part (each part's average dashed), the report's own
 * chapters marked; beside them, for a report on one chapter or a few, those
 * chapters against the book's median. Or the whole table.
 */
function Numbers({ numbers, metric, now }: { numbers: ReportNumbers; metric: string | null; now: boolean }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const [hover, setHover] = useState<number | null>(null);
  const cols = numbers.columns;
  const col = Math.max(0, cols.findIndex((c) => c.key === metric));
  const rows = numbers.rows;
  // The chapters compared: the numbered ones (front matter a report is about is shown in its table only).
  const chapters = rows.filter((r) => r.number !== null || !rows.some((x) => x.number !== null));
  const about = rows.filter((r) => r.about);
  const med = (i: number) => median(chapters.map((r) => r.values[i]));
  const values = chapters.map((r) => r.values[col]);
  const top = Math.max(1, ...values);
  const groups = useMemo(() => {
    const out: { part: string | null; rows: { row: NumbersRow; index: number }[] }[] = [];
    chapters.forEach((row, index) => {
      const last = out[out.length - 1];
      if (last && last.part === row.part) last.rows.push({ row, index });
      else out.push({ part: row.part, rows: [{ row, index }] });
    });
    return out;
  }, [chapters]);
  const parted = groups.some((g) => g.part);
  const shown = hover ?? (about.length === 1 ? chapters.indexOf(about[0]) : null);
  const label = cols[col]?.label ?? '';
  const noun = label.startsWith('#') ? label : label.toLowerCase();
  return (
    <section className="report-section report-numbers">
      <h2>{now ? 'What each chapter holds' : 'By the numbers'}</h2>
      <p className="report-quiet">
        Foreword’s own counts{now ? ', from the book as it is now' : ', as the book was when the report was written'}: sections are the headings under a chapter’s title, and a <code>#name</code> is one of the book’s own
        elements, as its chapters write them.
      </p>
      {about.length > 0 && about.length <= 3 && (
        <table className="report-compare">
          <thead>
            <tr>
              <th />
              {about.map((r) => (
                <th key={r.path} title={r.path}>
                  <button className="link" onClick={() => void studio.openFile(r.path)}>
                    {rowName(r)}
                  </button>
                </th>
              ))}
              <th className="report-median-head">Book median</th>
            </tr>
          </thead>
          <tbody>
            {cols.map((c, i) => {
              const m = med(i);
              return (
                <tr key={c.key} className={i === col ? 'shown' : ''} onClick={() => studio.setReportMetric(c.key)}>
                  <th>{c.label}</th>
                  {about.map((r) => {
                    const v = r.values[i];
                    const off = m > 0 ? v / m : v > 0 ? 2 : 1;
                    // Far from the book's median: marked, in words for a screen reader.
                    const mark = off >= 1.6 ? 'high' : off <= 0.5 ? 'low' : '';
                    return (
                      <td key={r.path} className={mark} title={mark ? `${mark === 'high' ? 'Well above' : 'Well below'} the book’s median` : undefined}>
                        {num(v)}
                        {mark && <span className="report-mark">{mark === 'high' ? ' ▲' : ' ▼'}</span>}
                      </td>
                    );
                  })}
                  <td className="report-median">{num(m)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className="report-numbers-head">
        <div className="report-metrics" role="tablist" aria-label="Which count">
          {cols.map((c) => (
            <button key={c.key} role="tab" aria-selected={c.key === cols[col]?.key} className={`report-metric${c.key === cols[col]?.key ? ' on' : ''}`} onClick={() => studio.setReportMetric(c.key)}>
              {c.label}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <div className="kind-switch" role="tablist" aria-label="Show as">
          <button role="tab" aria-selected={view === 'chart'} className={view === 'chart' ? 'active' : ''} onClick={() => setView('chart')}>
            Chart
          </button>
          <button role="tab" aria-selected={view === 'table'} className={view === 'table' ? 'active' : ''} onClick={() => setView('table')}>
            Table
          </button>
        </div>
      </div>
      {view === 'chart' ? (
        <div className="report-chart" onMouseLeave={() => setHover(null)}>
          <div className="report-chart-caption">
            {label} per chapter · median {num(med(col))}
            {parted && <span className="report-chart-key"> · dashed: each part’s average</span>}
          </div>
          <div className="report-bars" role="img" aria-label={`${label} per chapter: ${chapters.map((r, i) => `${rowName(r)}, ${num(values[i])}`).join('; ')}`}>
            {groups.map((g, gi) => {
              const avg = g.rows.reduce((t, x) => t + x.row.values[col], 0) / g.rows.length;
              return (
                <div key={gi} className="report-part" style={{ flexGrow: g.rows.length }}>
                  <div className="report-part-bars">
                    {parted && g.rows.length > 1 && <div className="report-part-avg" style={{ bottom: `${(avg / top) * 100}%` }} title={`${g.part ?? 'These chapters'}: ${num(avg)} on average`} />}
                    {g.rows.map(({ row, index }) => (
                      <button
                        key={row.path}
                        className={`report-bar${row.about ? ' about' : ''}${about.length && !row.about ? ' quiet' : ''}${shown === index ? ' shown' : ''}`}
                        title={`${rowName(row)}: ${num(row.values[col])} ${noun}`}
                        onMouseEnter={() => setHover(index)}
                        onFocus={() => setHover(index)}
                        onClick={() => void studio.openFile(row.path)}
                      >
                        <span className="report-bar-fill" style={{ height: `${(row.values[col] / top) * 100}%` }} />
                      </button>
                    ))}
                  </div>
                  <div className="report-part-labels" aria-hidden>
                    {g.rows.map(({ row, index }) => (
                      <span key={row.path} className={shown === index ? 'shown' : ''}>
                        {shortName(row)}
                      </span>
                    ))}
                  </div>
                  {parted && (
                    <div className="report-part-name" title={g.part ?? ''}>
                      {g.part ?? ''}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="report-readout" aria-live="polite">
            {shown !== null && chapters[shown] ? (
              <>
                <strong>{rowName(chapters[shown])}</strong>: {num(chapters[shown].values[col])} {noun}
                <span className="report-quiet"> · the book’s median is {num(med(col))}</span>
              </>
            ) : (
              <span className="report-quiet">Point to a chapter for its count; click it to open it.</span>
            )}
          </div>
        </div>
      ) : (
        <div className="report-table-wrap">
          <table className="report-table">
            <thead>
              <tr>
                <th>Chapter</th>
                {cols.map((c) => (
                  <th key={c.key} className={c.key === cols[col]?.key ? 'shown' : ''}>
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.path} className={r.about ? 'about' : ''}>
                  <th>
                    <button className="link" title={r.path} onClick={() => void studio.openFile(r.path)}>
                      {rowName(r)}
                    </button>
                  </th>
                  {r.values.map((v, i) => (
                    <td key={i}>{num(v)}</td>
                  ))}
                </tr>
              ))}
              {chapters.length > 1 && (
                <tr className="report-median-row">
                  <th>Median of {chapters.length} chapters</th>
                  {cols.map((c, i) => (
                    <td key={c.key}>{num(med(i))}</td>
                  ))}
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
