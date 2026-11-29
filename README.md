<div align="center">

<img src="src-tauri/icons/128x128@2x.png" width="128" height="128" alt="">

# Foreword

**Write your book with AI. See every page as it'll print.**

A Mac app for writing books in [Typst](https://typst.app). Your chapter on one side, the finished pages on the other, updating as you type. Beside them, an AI assistant that drafts, revises and lays out the pages with you.

![macOS](https://img.shields.io/badge/macOS-Apple%20Silicon%20first-111?logo=apple&logoColor=white)
![Typst](https://img.shields.io/badge/Typst-0.15-239dad)
![Tauri](https://img.shields.io/badge/Tauri-2-24c8db?logo=tauri&logoColor=white)
![Release](https://img.shields.io/github/v/release/jgeewax/foreword?label=release&color=2f63d8)
![Status](https://img.shields.io/badge/status-early%20development-e0a040)

**[Download for Mac](https://github.com/jgeewax/foreword/releases/latest/download/Foreword_aarch64.dmg)** · [Website](https://jgeewax.github.io/foreword/) · [Releases](https://github.com/jgeewax/foreword/releases) · [What's new](CHANGELOG.md)

**New in 0.14:** Report mode, a report on a chapter, two side by side or the whole book, read chapter by chapter · Chat mode, to just talk

<br>

<img src="docs/images/calculus.webp" alt="Foreword with Calculus Made Easy open: a chapter's Typst source with a passage selected, the typeset page with its equations, and Claude Code explaining why (dx)² can be dropped, with Done and New task above the message box." width="100%">

<sub><i>Calculus Made Easy, one of the sample books: a passage selected in the source, its page in the preview, and Claude Code explaining the step.</i></sub>

</div>

<br>

## Why another editor

Every tool for writing a book was made for something else.

| | |
| :-- | :-- |
| **Word** | Made for letters and reports. Three hundred pages in, the styles drift, the figures wander and the numbering breaks. |
| **Google Docs** | Made for sharing a draft, not for laying out pages you'd send to a printer. |
| **LaTeX** | Gorgeous pages, eventually. Slow builds, cryptic errors, and nothing to look at until it compiles. |
| **Typst** | Fast, readable and beautiful. But its editors are made for papers and programmers, not for writing a whole book. |
| **AI in a code editor** | The assistant is brilliant; the room is wrong. Terminals, diffs and build commands, when all you wanted was the next chapter. |

Foreword is made for one job: **writing a book**, with an AI assistant at your side and the pages in front of you.

## What it's like

<table>
<tr>
<td width="50%" valign="top">

### See the page as it'll print, while you type

A book lives or dies on details: a figure that lands two pages late, a reference that points nowhere, a citation that didn't resolve. Foreword typesets the book from what you've typed, saved or not, so you catch them the moment they happen, not after a slow build.

It redraws only the pages in view: in a 491-page book, a change shows up in about a tenth of a second. It keeps only the pages near them drawn, so even a 700-page book stays light, and it can show just the chapter you're in, so a keystroke there is on the page in under a tenth of a second too. Click anything in the pages to jump to its source. A mistake is underlined where it is, in plain words, and the pages stay up while you fix it.

</td>
<td width="50%" valign="top">

<img src="docs/images/paper.webp" alt="The first page of Attention Is All You Need in the NeurIPS template, as the preview shows it: the title, the authors, the abstract and the start of the introduction.">
<sub><i>Attention Is All You Need, set with the NeurIPS template.</i></sub>

</td>
</tr>
<tr>
<td width="50%" valign="top">

<img src="docs/images/jekyll-edit.webp" alt="Claude Code's account of an edit to Jekyll and Hyde: the request, the chapter it read, its three edits with the words each changed, what it cut, and Is this task done?">
<sub><i>Claude Code tightening the first paragraph of Jekyll and Hyde, and saying what it cut.</i></sub>

</td>
<td width="50%" valign="top">

### An AI assistant, in an editor made for writing

AI is a great writing partner, but a code editor is the wrong place to write a book. Here the assistant works on chapters and passages. Select some text and a bar under it offers **Revise**, **Options**, **Ask** and **Review**: say what you want changed or what you want to know, or pick one of the usual ones. It edits the book itself, then tells you what it did in a sentence or two, and a line it points to is a link to that line. Its steps read as sentences, like *Read "Story of the Door" (chapter 1)*, never as shell commands, and the formulas and Typst in its replies are drawn as your book sets them, in the book's own notation.

It reads the chapters it needs (type @ to name one) and follows your book's style guide, and the lines it changed stay marked, so you know what's yours. **Auto** picks the mode for each message from what you type, and only a request to change the text can change the book. **Ask** answers questions in the chat and changes nothing. **Chat** just talks, about the book or anything else, with nothing in particular to get done. **Review** reads a passage for whatever you ask and suggests a change for each problem, to make or skip. **Discuss** thinks a direction through with you before anything is written: it gives its honest view, argues back, and ends with ways forward to take to Write or Options. **Options** gives you versions of a passage to pick from (three, or as many as five), as text or set as they'd print, with the one it would pick marked, and *More like this* or *Like this, but…* when one is close but not there yet. **Report** answers the bigger questions (what's working in a chapter, how two compare, how consistent the book is) with a report in a tab of its own: what's working, what isn't and what to change, each with the places that show it, and Foreword's own counts of the book. When another mode would suit what you asked, it says so and offers it, with what it would do either way. When it needs you to decide something, it asks in a panel where you type, with answers to pick from. You decide what it may do without asking: before a command runs, it says what the command does, and an “always” is a rule you can read and take back.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Beautiful layouts, without learning how

Typst can set almost anything a book designer can imagine, if you know how to ask it. Now you don't have to. Say what you want in plain words, the assistant writes the Typst, and the result is on the page a moment later:

> *“Start every chapter on a right-hand page.”*<br>
> *“Put this paragraph in a shaded box beside the text.”*<br>
> *“Draw a flowchart of the hiring process.”*<br>
> *“Make a chart from data/sales.csv.”*

It sees the pages as you do, so it checks its own work: a figure that landed two pages late, a table running off the page, a heading left alone at the foot of one.

And when you're stuck, it gets you moving: an outline for the next chapter, a rough first pass, three ways to open a scene.

</td>
<td width="50%" valign="top">

<img src="docs/images/luca.webp" alt="A page of Luca's Wonderful Brain in the preview: a watercolour of Luca rubbing his chin on someone's shoulder, the words above it, and the sound words rub, rub, rub! drawn on the picture.">
<sub><i>Luca's Wonderful Brain, a picture book: words and sound words set on full-page watercolours.</i></sub>

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Comment through the chapter, then fix it all at once

Chat is good for one change at a time. Revising a chapter is dozens. So read it through like an editor and leave a comment wherever something's off: *too slow*, *cut this*, *needs a source*. Then press **Fix all**. The assistant works through every comment, and you check each change before it stays.

Comments sit beside the text, never in it.

</td>
<td width="50%" valign="top">

1. **Talk the chapter through.** Weigh it up with the assistant first, in Discuss. Nothing changes until you're ready.
2. **Comment as you read.** Select a passage, in the text or the pages, and press **Comment** under it, or <kbd>⌥</kbd><kbd>⌘</kbd><kbd>M</kbd>.
3. **Fix them all.** One click, *Fix all with the assistant*, hands every open comment over.
4. **Check each change.** See it before and after, then **Keep** it or **Undo change**.

</td>
</tr>
<tr>
<td width="50%" valign="top">

<img src="docs/images/jekyll-changes.webp" alt="What changed in the assistant's version of chapter one, word by word: the words it cut struck through in red, the words it put in their place in green, with Undo these changes, and Open, Side by side and Restore for the file.">
<sub><i>What the assistant changed in chapter one, word by word, with Undo these changes.</i></sub>

</td>
<td width="50%" valign="top">

### Go back to any version. No Git required

Engineers keep every version in Git. Most writers keep *chapter-3-final-v2-REAL.docx*. Foreword keeps the versions for you, as you work and around every change the assistant makes, in a repository of its own outside the book's folder.

History is a timeline of them, coloured by who made each one. Click a version to see what changed, line by line or word by word, then undo just that change or put the whole book back. Name a version, like “Draft sent to my editor”. Want Git as well? Source Control works as VS Code's: start a repository, stage, commit, discard, switch branches, pull, push and sync, with what's changed in Git's colours in the file tree.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### A style guide, written with you

Every book gets a short guide to how it's written (voice, tone, the words it uses), and every request to the assistant follows it. Press **Interview me** and answer a few rounds of questions about your book, picking from answers that fit it, and the assistant writes the guide from your answers.

Or start from a template made for your kind of book, or have it drafted from the chapters you've written. It learns from how you rewrite the assistant's text. **Revise** changes just what you say ("less formal", "never use semicolons") and leaves the rest alone, and **Redraft** keeps the rules you wrote yourself.

</td>
<td width="50%" valign="top">

<img src="docs/images/interview.webp" alt="The assistant's questions for Jekyll and Hyde's style guide, in a panel: three of them, the first asking how closely new text should imitate Stevenson's own syntax, with three answers to pick from, the first recommended, and one of your own.">
<sub><i>Claude Code writing a style guide for Jekyll and Hyde with you: how closely should new text imitate Stevenson?</i></sub>

</td>
</tr>
</table>

## Bring the AI you already use

The assistant is a program on your Mac, signed in with your own account, so there's no new subscription. Pick one in **Settings ▸ Assistant**, or from the chat, beside the model. If you already have it, Foreword uses yours. If you don't, **Install** puts in Foreword's own copy, from the maker's own release (OpenCode's on GitHub, Anthropic's, OpenAI's and Google's packages on npm, Google's servers for Antigravity), in Foreword's own folder: nothing else on your Mac changes, and nothing you installed yourself is touched.

| Assistant | From | Runs on | How Foreword talks to it |
| :-- | :-- | :-- | :-- |
| **OpenCode** | Open source | Any model you've set up in it: OpenAI, Anthropic, Google, or one on your Mac | Its own server |
| **Claude Code** | Anthropic | Your Claude plan or an API key | Agent Client Protocol |
| **Codex** | OpenAI | Your ChatGPT plan or an API key | Agent Client Protocol |
| **Antigravity** | Google | Your Google account, a Gemini API key or Gemini Enterprise | Agent Client Protocol, through Google's connector |
| **Gemini CLI** | Google | A paid Gemini API key or a Gemini Code Assist work account | Agent Client Protocol |

Each conversation is its own task, and several can run at once. Switch assistants halfway through one and the chat carries on, as it does when you change model; the Tasks view in the sidebar shows which need you, which are at work, and what each one changed. Choose the model, and how hard it thinks (Claude Code's effort, Codex's reasoning effort, an OpenCode model's variants), beside the message box, and pin a mode to give it its own: Discuss with one, Write with another. Or just ask: *"switch me to Claude Code with its default model"*, *"make the text bigger"*, and the assistant changes Foreword's settings itself, asking you first if you'd like it to (it can never change its own permissions). Settings ▸ Assistant says what each one needs on your Mac and signs you in.

## Everything else a book needs

- **Templates for any book.** A novel, non-fiction, a textbook, a programming book or a picture book, at the page sizes printers use in the US, the UK and Europe, and Asia. Papers start from IEEE, ACM, NeurIPS, CVPR, AAAI, ACL, Springer LNCS, arXiv, AMS or APA.
- **Sample books to try.** Open a finished one and try the assistant on it: *Jekyll and Hyde*, *Calculus Made Easy*, *The Elements of Style*, *Luca's Wonderful Brain*, *Attention Is All You Need*, and *Counting Words*, whose Python examples run.
- **Code that runs.** Examples in Python, JavaScript, R, Julia, Ruby, Lua, Perl and shell run from the book, with their real output set beneath and checked against what you expect.
- **Covers and printing.** Design a print cover with the spine worked out from the page count, check the files against the printer's rules, and order through Mixam.
- **E-books.** Export an EPUB for Apple Books, Kobo, Google Play and Kindle: reflowing text for prose, or every page exactly as typeset for picture books, papers and books full of math. Foreword picks for you and says what didn't carry over.
- **Your style, kept.** A `WRITING_STYLE.md` for each book (voice, tone, terminology) that every request follows. Start it from a template for your kind of book, let the assistant draft it from your chapters, or answer its questions and have it write the guide from your answers. Revise it by saying what should change, and it changes only that. Or redraft it whenever it isn't quite right: it keeps the rules you wrote, and learns from how you've rewritten its text.
- **An assistant that talks your way.** Choose how it talks with you in Settings ▸ Assistant: Balanced, Concise (the answer first, no preamble or recap), Candid (says plainly what isn't working), Encouraging (starts with what works) or Explains (the why behind each change). Or say it in your own words in a book's `AGENT_STYLE.md`. Either way it changes how the assistant talks, never how it writes your book.
- **Spelling and grammar, as Word does it.** A red squiggle under a misspelling and a blue one under a grammar slip, with suggestions on a click, all checked on your Mac (no AI, nothing sent). Math, labels and settings aren't checked; comments and code are, names and all (`tmie_zone` suggests `time_zone`). Passages in other languages are checked as their language, a book's own words go in its dictionary (with one click from the Spelling view, which lists every unknown word in the book), and <kbd>⌘</kbd><kbd>;</kbd> goes to the next mistake.
- **Find anything.** Search every chapter at once and replace across the book (<kbd>⇧</kbd><kbd>⌘</kbd><kbd>F</kbd>), see the whole book in Contents (each chapter with its sections and how many words), and go to a chapter by its number or name (<kbd>⌘</kbd><kbd>P</kbd>).
- **A window that's the book's own.** Give each book a colour, as VS Code's Peacock does for a folder, and its title bar, sidebar icons, status bar and the dividers between the panes wear it. Pick a swatch or say it in words ("brighter pink please", "a calmer blue"), and watch the window change as you type. A book that already has a Peacock colour keeps it. Light or dark is your choice too, whatever the Mac is set to.
- **Nothing lost.** Quit, force quit, a crash or the Mac restarting: open the book again and it's as you left it, with its tabs, the chat, the message you were writing and anything not yet saved. Every window comes back with its book, and the Dock's menu has your recent books.
- **New to Typst?** Typst is plain text with a little markup. *Typst basics* opens beside your book and takes about five minutes; the assistant answers the rest. New to Foreword? A short tour shows you around the window the first time you open a book (Help ▸ Take the Tour, any time).
- **Familiar keys.** A command palette (<kbd>⇧</kbd><kbd>⌘</kbd><kbd>P</kbd>), Go to File (<kbd>⌘</kbd><kbd>P</kbd>), tabs and shortcuts as in VS Code (type `_` or `*` over a word to wrap it, <kbd>⌘</kbd>-click a name to go to where it's defined, a reference to what it points to, or a file's name to open it), <kbd>F2</kbd> to rename a label across the book, formatting on save, wrapping at a column with rulers, and a window for each book. The + in Files makes a chapter, or a section in a file of its own. Rest the pointer on a `// TODO` and the assistant can do it for you, or work through a chapter's TODOs in the To do tab, beside the text.

## Download

**[Download Foreword for Mac](https://github.com/jgeewax/foreword/releases/latest/download/Foreword_aarch64.dmg)** (Apple Silicon, macOS 13 or later), or pick a version from the [releases](https://github.com/jgeewax/foreword/releases). Open it and drag Foreword to Applications. It carries Tinymist, so the preview needs nothing else installed. It doesn't carry an assistant: it uses the one you have, or installs its own copy of the one you pick, from the maker's own release, when you click Install. To build one from any branch, run **Actions ▸ Release build ▸ Run workflow**; the DMG is kept with the run.

The app isn't notarized yet, so the first time macOS may ask: open System Settings ▸ Privacy & Security and click **Open Anyway**. A copy fetched with `gh release download` opens without asking.

After that it keeps itself up to date. When a new version is out, Foreword offers it as it starts: install it now (it downloads, installs and starts again), when you quit, or skip that version. **Settings ▸ General ▸ Updates** and **Foreword ▸ Check for Updates…** check any time. Every update is checked against its signature before it's installed.

## Run it from source

It runs on macOS (Apple Silicon first) and needs Xcode's command line tools, Rust, Node.js and [Tinymist](https://github.com/Myriad-Dreamin/tinymist), which typesets the preview.

```sh
# the tools (and xcode-select --install, if you haven't)
brew install rust node tinymist

# the app
git clone https://github.com/jgeewax/foreword.git
cd foreword
npm install
npm run app
```

Then choose **New Book**, or open one of the samples. For the assistant, Foreword uses your own OpenCode, Claude Code, Codex or Gemini CLI if you have one; otherwise pick one in Settings ▸ Assistant and click Install, then sign in once.

## Working on it

| | |
| :-- | :-- |
| [`src/`](src) | The app: React and TypeScript, with Monaco as the editor. `app/studio.ts` holds the state; `services/agent/` speaks to the assistants. |
| [`src-tauri/`](src-tauri) | The Mac side, in Rust: the window, files, Tinymist (`lsp.rs`), History (`history.rs`), Git, the assistants (`agent.rs`, `acp.rs`), printing. |
| [`src/templates/`](src/templates), [`samples/`](samples) | The book templates, and the sample books New Book offers. |
| [`fixtures/sample-book/`](fixtures/sample-book) | The book the self-tests open. |
| [`docs/decisions.md`](docs/decisions.md) | Decisions and what they were measured against. |
| [`SPEC.md`](SPEC.md), [`IDEAS.md`](IDEAS.md), [`TODO.md`](TODO.md) | What it's meant to be, what it might become, and what's next. |
| [`CHANGELOG.md`](CHANGELOG.md) | What's new in each version. |

```sh
npm run app             # run it, reloading as you edit (tauri dev)
npm test                # unit tests (Vitest)
npm run typecheck       # TypeScript
npm run check-templates # every template still compiles
npm run app:build       # the app and its DMG, with Tinymist inside
(cd src-tauri && cargo test)
```

To release a version, write its section in `CHANGELOG.md` (`## 0.3.0 · <date>`), then `npm run release -- 0.3.0`: it sets the version, tags it and pushes the tag, and the release build publishes the DMG and the update that every installed copy is offered, with that section as its notes (the app shows them under What's new). Updates are signed with the key in the `TAURI_SIGNING_PRIVATE_KEY` secret; keep its copy safe, since installed copies accept updates signed with that key only.

The self-tests drive the real app, in a second window beside yours (once `npm run app` has built it). Point one at a scratch copy of a book, name the groups to run (see `src/selftest.ts`), and it writes its results and screenshots next to `out.json`:

```sh
cp -R fixtures/sample-book /tmp/book && mkdir -p /tmp/st
cd src-tauri && FOREWORD_WORKSPACE=/tmp/book FOREWORD_SELFTEST=/tmp/st/out.json \
  FOREWORD_SELFTEST_ONLY=settings target/debug/foreword
```

<br>

<div align="center">
<sub>Made by JJ Geewax in Singapore. Foreword (called Typst Studio up to 0.3) is an independent project: it isn't made by, or affiliated with, the Typst team.</sub>
</div>
