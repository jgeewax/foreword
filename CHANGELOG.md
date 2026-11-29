# Changelog

What's new in each version of Foreword (called Typst Studio up to 0.3.0). The release build uses each version's section as its release notes, which the app's update dialog shows under What's new.

## 0.14.0 · 29 November 2026

### Reports

- **Report mode, for questions bigger than a passage.** "What's working in this chapter, and what isn't?", "compare this chapter's structure to chapter 3", "look through my contents", "how consistent are my chapters?": Report gives back a report, with a verdict, what's working, what isn't and what to change, each with the places that show it and a step to take. It changes nothing in the book. Choose it last in the mode menu or type /report, and Auto picks it when you ask for a report, compare chapters, or ask how a chapter or the book is working.
- **Counted by Foreword.** The numbers in a report are Foreword's own, never the assistant's guess: each chapter's words, sections, code blocks, figures, tables and TODOs, and the book's own elements (an exercise, a listing, a definition box…), beside the book's median and each part's average.
- **A tab of its own.** A report opens in a tab: its findings as cards (a place opens the file at its line; a step goes to the mode it names, or leaves a TODO), *By the numbers* with a bar for each chapter grouped by part, *Run again*, and the book's earlier reports. Each is kept in the book's folder, in `.foreword/reports`, with the numbers as they were. With no report yet, the tab shows the book by the numbers and questions to start from. View ▸ Reports, or Open Reports in the command palette.
- **A report on the whole book reads every chapter.** For a question about the whole book, each chapter is read on its own first, three at a time, and the report is written from what each reading found. The chat shows how far it's got and about how long is left, with a chip for each chapter that fills as it's read. *Write it now* writes the report from the chapters read so far. A question about one chapter, or two side by side, reads only those.
- **Faster readings.** By default the chapters are read by a faster model from the same assistant, and the report is written with more thought. Settings ▸ Assistant ▸ Reports on the whole book chooses what reads the chapters (a faster model, the conversation's, or one you name), how hard it thinks, and how hard the report is thought about.

### The assistant

- **Chat mode: just talk.** For a conversation with nothing in particular to get done, about the book or anything else: plain words, no cards, and no steering back to the manuscript. If you ask for something another mode does, it says so and offers it. After Ask in the mode menu, or type /chat. Auto picks it for small talk ("thanks!"), when you ask to just chat, and for a message that doesn't ask for anything, which used to get an answer card.

### Fixes

- A raw block that opens partway through a line, as in `#listing[` followed by a code fence, no longer hides the rest of the chapter's headings from Contents and the path bar.
- In full screen on macOS 26, a book's window shows its title beside the window's buttons, as other Mac apps do, rather than in the middle of the bar.

## 0.13.1 · 27 November 2026

### The assistant

- **Choose how it talks with you.** Settings ▸ Assistant has a new section, *How it talks with you*, with a style for every book: **Balanced** (Foreword's usual), **Concise** (the answer or the change first, with no preamble or recap), **Candid** (says plainly what isn't working, and skips the praise), **Encouraging** (starts with what's working, then the one or two things to do next) or **Explains** (the why behind each change and each piece of Typst). For one book, say it in your own words in `AGENT_STYLE.md` in the book's folder: it adds to the style, and wins where they differ. *Write one* starts it with suggestions to pick from. Or tell the assistant ("be more concise from now on") and it changes the setting. A change applies from your next message, and the chat says so. It changes how the assistant talks with you, never how it writes your book.
- **Try again, on another model or effort.** A reply that didn't finish says *Try again* at its foot, in words. Beside it, on the last reply, a menu sends the same message on another model or effort, which the chat then keeps for the messages after it. Try again sends the message as it went: its words, files and passages, in its mode, whatever is selected or attached now.
- **Options go where your message says.** When the message names a place ("At line 501, add a sentence…", as a Discuss direction can), the options go there, even with a passage still selected from the discussion. An option that goes in at the start of a line goes in as lines of its own, without running into the paragraph after it.

### Books

- **New Book in a folder you choose.** *Change…* under Location now picks the book's folder itself, one you have or one you make with New Folder, and the book's files go right in it. Without a choice, the book gets a new folder named after its title, as before. A folder with things in it already says what's there and offers to make a new folder in it instead, and nothing of yours is ever replaced. Papers work the same way.

### Fixes

- When Antigravity had no capacity for its model, the error showed as its answer, with Done. It now shows as a failed reply, with Try again.
- The marks on lines the assistant changed leave out the blank lines around a change, and a removal is marked on the next line with text rather than on a blank one.

## 0.13.0 · 24 November 2026

### To do

- **A To do tab.** Your TODOs open in a tab of their own, beside the text they're in. **Chapter** shows the TODOs of the chapter you're writing in (or another you pick), by section, and **Book** shows the whole book's, by chapter, each with the line of the book it's next to. TODO and FIXME above the list, and a filter, narrow it down. Beside the list is the chapter itself, at the TODO you picked, with its bar: ask the assistant to do it, or mark it Done, without leaving the tab. What you type there goes in the file. ↑ and ↓ move through the list, and Return opens the TODO in its file's tab. A TODO you mark done stays in the list, struck through, with Undo, until you leave the tab.
- **Ways in.** *Open in a Tab* at the top of the sidebar's To do, *Show in To Do Tab* on a TODO's right-click, View ▸ To Do, or the count of TODOs in the status bar. A TODO's bar offers *This chapter's 5*, which opens the tab at that chapter, and the command palette has Next TODO in This Chapter and Previous TODO in This Chapter.

### The assistant

- **Like this, but…** Beside *More like this*, each option has *Like this, but…*: say what's wrong with it or what to change, press Return, and the new options start from that one with your change made. A later *More like this* keeps your change in mind.
- **Options marks its pick.** When there's more than one option, the assistant marks the one it would pick, *My pick*, and says why, as Discuss does with its ways forward.
- **An option goes where it was meant to.** Talk about a passage without selecting it, ask for options, and *Use this* replaces that passage, wherever your cursor is by then. The card says which lines it replaces. If the assistant doesn't say where an option goes and you hadn't selected anything, the card offers Copy, and says why, instead of putting it at the cursor.

### Writing the book

- **Rename a label in the whole book (F2).** Put the cursor on a label or a reference to it (`<intro>` or `@intro`) and press F2, or right-click and choose Rename Label…. Type the new name and press Return, and every reference to it, in every file of the book, changes with it. As with Replace All, History keeps a version from before, and the message that says what changed has Undo. A label on two things is renamed only where you are, which tells them apart.
- **See where a label is used (⇧F12).** Find All References shows every place the book names a label, the label itself included, in a panel over the text. On a citation, it shows its entry in the bibliography too.
- **Sections in files of their own.** The + at the top of Files is a menu now: a new chapter after the last one, a new section (or subsection) inside the heading you're in, the selected lines moved to a file of their own, a new file or a new folder. A new section's file goes beside its chapter's other parts, named as they are, and starts with its heading and the imports it needs; it's included at the end of the section it's in. *Move Selection to a New File* (on the +, the editor's right-click and the command palette) moves the lines to a file named after their first heading, and an include takes their place. In a paper, it's New Section and New Subsection.
- **A tidier file tree.** Files line up under their folder, and a line runs down from an open folder past what's in it: the folder of the file you're in always, the others while the pointer is over the tree.

### The preview

- **Any Typst file on its own.** After Book and Chapter, **Other** lists the Typst files that aren't part of the book, such as the cover or a page you're trying out. Pick one and the preview shows it alone, and keeps showing it while you edit other files, until you go back to Book. *Show in Preview* on a file's or a tab's right-click does the same. The book remembers it, it follows the file when you rename it, and the preview's right-click exports it to a PDF of its own; Export PDF still exports the book.

### Fixes

- After an Xcode update, until its licence was agreed to again, Source Control could say a book had no repository, and History stopped keeping versions. Foreword now uses another Git on your Mac while Xcode's won't run, and if Git doesn't answer, Source Control says so and shows what it said. Settings ▸ Tools shows which Git is in use.
- Going to another task while Options was finishing, then coming back, showed its options as plain text, without *Use this*, and *More like this* could say it couldn't find the passage. The options keep their cards and buttons now, and any that finished while you were away go where their reply says.
- The note under a revised passage ("Revised", "3 options are in the chat") goes when you click anywhere else, as it does when you type.

## 0.12.1 · 23 November 2026

### The preview

- **Each window shows what you chose in it.** Choosing **Book** or **Chapter** above the preview in one window no longer switches the preview in your other windows too. Each book keeps its own choice, and opens again showing what it showed when you left it. The choice is no longer in Settings: it's the Book and Chapter buttons above the preview (and Show Only This Chapter or Show the Whole Book in the command palette).

### Books and windows

- **File → Open Recent.** Your recent books, newest first, are in the File menu under Open Book…, by where they are on your Mac. Choose one to open it in the window in front, or to bring forward the window that already has it. *More…* (⌃R) searches them all, and *Clear Recently Opened…* empties the list here and in the Dock, after asking.

## 0.12.0 · 22 November 2026

### The assistant

- **Auto picks the mode for you.** Auto is the first choice in the mode menu (and /auto), and it's where the chat starts. As you type, Foreword works out which mode the message fits, and the mode button shows it ("✦ Auto · Review", in that mode's colour). Only a request to change the text goes in Write; a question, or anything it can't place, goes in a mode that can't change the book. Your message shows the mode it went in beside its time; hover over it to see why. A button that asks in a mode of its own leaves the chat in Auto, and choosing a mode from the menu takes you out of it. Auto runs on your usual assistant, model and effort, so pinned modes don't apply in it.
- **Review, a new mode.** Ask Review to read a passage for anything you like, or pick one of the usual things (proofreading, clarity, what it could do without, the facts, your style guide). It gives a verdict, then a change for each problem, which you make from its card or skip. Nothing in the book changes until you choose. It's on the selection bar beside Revise, Options and Ask, and in /review, and the empty chat's proofread runs in it.
- **Each mode gives one kind of answer.** Ask answers and changes nothing: no changes to make, no Go ahead. When it notices a problem, it offers to look at it in Review. Discuss reads first, gives its honest view, asks what would settle the question, and ends with *Ways forward*: a card for each direction, its favourite marked, that you can take to Write (*Write it*) or to Options.
- **Ask about a change.** Right-click lines the assistant changed and choose *Ask About This Change…*, or click *Ask* beside a file in a History version. The change goes with your next message, in Ask, along with what was asked for when it was made and what the assistant said, when Foreword has them. It waits above the message box, where a click shows its lines.
- **Name a book file with @.** Type @ in the message box for a list of the book's files and folders, the open ones first. Keep typing to narrow it by path or by a chapter's heading; Tab or Return picks, and a folder opens onto its files. The files you name go with the message for the assistant to open, and in the chat each one is a link to its file. A reference such as `@fig-plot` that isn't a file stays as you typed it.
- **TODOs from the chapter you're in.** The empty chat's *From your TODOs* offers the open file's TODOs first, then the rest of its chapter's, then the book's.

### Back where you left off

- **A book opens as you left it, even after a crash.** Quit, force quit, a crash or the Mac restarting: open the book again and it's as if you never closed it. Its tabs, the file in front, where you were in each file, the sidebar, what the preview showed and where, the chat's task and the message you were half-way through writing all come back. Anything typed and not saved is kept within a second, and comes back as unsaved changes; if the file changed on disk in the meantime, that change is merged in. The chat is kept as each reply comes in, and shows as soon as the book opens. A reply cut off part-way says so, and Resume carries on.
- **Every window comes back.** After a quit, a crash or a force quit, Foreword opens each window you had, with its book, where it was on the screen (or where a new window would go, if its screen is gone). A window you close yourself stays closed.
- **New Window and your recent books from the Dock.** Right-click Foreword in the Dock. A book opens in a window of its own, or brings forward the window that has it.

### Source Control and the file tree

- **Start a repository.** Source Control is always down the left now. For a book that isn't in Git, it offers *Initialize Repository*, which starts one in the book's folder and commits nothing until you do. The first time you publish, push or sync with no remote, it asks you for one. Without Git on the Mac, it says so and points you to Settings ▸ Tools.
- **The file tree shows each file's kind and its changes.** Each file has its type's icon, as on the tabs. In a Git repository, a changed file's name and letter take Git's colours (M changed, U new, A added, R renamed, ! conflict), and each folder with a change inside it has a dot; its tooltip says how many files changed.
- **Editing in a diff has the editor's tools.** When you edit a file in its diff, the selection bar, a TODO's bar, spelling, the right-click menu, review comments, ▶ Run and ⌘-click are all there, as in the editor.

### Settings

- **Say a colour in words.** Under the swatches for the book's colour and the assistant's marks, type the colour you want: "brighter pink", "a bit darker", "bluish green", "more like the sea", "#2f6fde". The colour changes as you type. Return keeps it, and Return again goes a step further; Esc puts back the colour from before. The note under the box says how it read your words.
- **See the book's colour as it'll look.** Settings no longer dims the window while you choose the book's colour, so the title bar, the icons down the left and the status bar show it as it really is.

### Fixes

- An option or a change whose new text had a block of code in it lost the code: only the words before it went in, and the code fell into the note below. The whole of it goes in now.
- With two windows open, a book opened in one could drop off the other's recent books. Each window keeps the whole list now.

## 0.11.0 · 19 November 2026

### Source Control and History

- **Edit the file in its diff.** When a diff shows a file as it is now (its uncommitted changes in Source Control, or *Compare with now* in History), you can type in its new text in **Lines**, and you're changing the file: undo and ⌘S work as in the editor, and a ● shows until you save. Changes you make in the editor are in the diff when you come back to it. Staged changes, commits and History's earlier versions stay read-only. After you stage, commit or save, the list of changes updates where it is.

### The assistant

- **Buttons ask in the right mode.** *Fix This Error*, a TODO's *Ask the assistant to do it*, *Resolve with* on a passage changed two ways at once, *Ask the assistant to fix them* on failing code examples, and asking for a comment's change now go in Write mode (or Figures, if the chat is there), whatever mode the chat was left in. A fix asked for after some Options no longer comes back as more options. The suggestions in an empty chat go in their own mode: the questions and the proofread in Ask, the outline in Discuss. If a reply in another mode is still running, the request waits for it, and the chat says so.
- **More ways to do a TODO.** A TODO's bar has a ▾ beside *Ask the assistant to do it*: ask about it in Ask, talk it through in Discuss, or draw it in Figures. Right-click a TODO in the editor or the To do list for the same choices, under *Other Ways with the Assistant*. A request made in a mode other than Write says its mode in the chat.
- **More like this remembers what you asked for.** It sends what you asked the options for again (the selection bar's request, or what you wrote with the passage selected, and anything you added after), so the new options still aim at it, even in a long chat or after you switch assistants.
- **The answer comes first on Ask's card.** *Where in the book* and *Why* fold to a line each, shut until you click one, so the answer isn't pushed up out of sight. A chart comes right under the answer.
- **A quieter mark when the chat carries over.** After you switch assistants, the message that took the chat with it has a small mark beside its time. Hover over it to see what happened.

### Fixes

- After switching assistants, the last Options reply lost its *Use this*, *More like this* and *Copy* buttons and showed as plain text. It keeps them now.

## 0.10.0 · 14 November 2026

### The assistant

- **Attach files to a message.** Drop pictures, PDFs or other files on the chat, paste a screenshot or a copied picture into the message box (⌘V), pick them with the paperclip beside /, or drag a file or folder from the book's file tree. While you drag, the chat is outlined in the mode's colour, and it says *Drop to attach* once the files are over it. Before you send, each one shows in the message box, a picture as a picture and a file with its size, with a × to take it off. Once sent, they stay on your message, and a click opens one. A message can be files alone. Every assistant can open them, pictures included. Each file is copied into the book, in a folder of Foreword's own that's kept out of Git and out of the file tree.
- **Switching mode keeps your assistant and model.** The chat has one usual assistant, model and effort, whatever the mode. Before, each mode kept whatever was last used in it, so trying a model once in Write made it Write's for good. To give a mode its own, say Ask on Claude Code at low effort, **pin** it: from the mode menu, with /pin, or from the selection bar. Leaving a pinned mode brings your usual ones back, and the chat says so whenever a switch changes what runs. After this update nothing is pinned, and what you last used in Write is your usual one.
- **The selection bar shows what each request runs on.** Beside Revise, Options and Ask's buttons, the assistant, model and effort the request will use. Click it to choose others there, as under the message box, or to pin the mode.
- **Ask a question in Write mode and get an answer.** "Do you think this analogy works?" gets the assistant's view in its first sentence, an honest yes when the text works, two or three other ways to put it, and at most one change you can make with *Make this change*. Nothing in the book changes that turn. A request, even one put as a question ("can you tighten this?"), is still made.
- **Rewrites that edit as an editor would.** Asked to rewrite or tighten a passage, the assistant can reorder, join, split or cut sentences, rather than rewording each one where it stands, while keeping what the passage says and how you sound. It goes as deep as you ask: a proofread fixes mistakes and nothing more. In Options, each version takes a different editor's approach.
- **Make this change takes words out too.** When an answer's change only cuts something (a heading, a sentence), *Make this change* now works: it takes the words out, without leaving a doubled blank line, and Show and Undo work on it as on any other change.

### The preview

- **A chapter's length.** With **Chapter** chosen above the preview, its header says how many pages the chapter has ("ch. 13 · 29 pages"), and the status bar gives its pages and words.
- **References to other chapters read as in the book.** In the Chapter view, a reference to a figure, table, listing, equation or heading in another chapter shows what it reads as in the whole book, in grey: "Figure 9.7", "Chapter 8", "page 217". The chapter also follows changes to other chapters made outside the editor, such as the assistant's.

### Fixes

- Claude Code ran the first message after a mode switch at its own effort, not the one chosen under the message box. It keeps your effort now.
- A mode's command with words after it, such as /write make it shorter, switched mode and dropped the words. It sends them now.
- In a narrow assistant pane, the model's name could vanish from under the message box. It stays, and the words around it give way first.

## 0.9.1 · 11 November 2026

### The preview

- **Chapter shows just the chapter.** With **Chapter** chosen above the preview, you see only the chapter you're in, from its first page: no title page, contents, part pages, blank pages or index around it. It keeps its number, its running heads and the book's look, and its list of references comes with it when it cites something.

### The assistant

- **An option that cuts shows what it cuts.** When one of the Options takes the passage out altogether, its card shows the passage struck through, with *Cuts the whole passage* above it, and its button says *Cut it*.

### Fixes

- *Add to Dictionary* on a possessive, such as "Axler's", left the squiggle where it was. It learns the name now, and its possessive with it.
- A label on an equation that follows a line ending in a colon ("we then have:") wasn't found: ⌘-click on a reference to it went nowhere, and a chapter shown alone that referred to it stopped the preview.

## 0.9.0 · 3 November 2026

### The assistant

- **It sees your pages.** The assistant can look at the pages as they're typeset now, as the preview shows them, along with the book's outline (the page each heading lands on), the problems the editor has marked, and your open comments. It looks before and after a change to how the pages look, so it notices a figure that landed two pages late, a table running off the page, or a heading left alone at the foot of one.
- **Briefed for a book, not for code.** Claude Code, Codex, OpenCode and Gemini CLI start a task with Foreword's own instructions, written for working on a book with its author, in place of their makers' instructions for writing software. Your book's own instructions come after. Antigravity gets Foreword's added to its own.
- **Options: as many as you like, and More like this.** Choose how many versions Options writes, one to five, beside Options under the message box or in the selection bar's Options card (three until you change it). Each option has **More like this**: when one is close but not quite there, it writes that many again, starting from that one and taking it further, as often as you like. Nothing goes into your text until you pick one.
- **Make all the changes at once.** When Ask's answer card has two or more changes, *Make all 3 changes* at the top of *What I'd change* makes them all, each as *Make this change* would. ⌘Z takes back a file's changes in one step, and each change's own Undo still works. Any it can't find in your text go to Write mode together.
- **New task at the top.** A + in the assistant pane's header starts a new task, where Claude Code has it. The New task above the message box stays.
- **The Revise box grows as you type.** In the bar under a selection, a long request wraps onto more lines, up to about eight, rather than scrolling out of sight. ⏎ sends, and ⇧⏎ starts a new line. The card is as wide as the editor's text, so beside the preview it's no longer cut off at the edge.
- **Reading and changing outside the book are two settings.** Settings ▸ Permissions has *Read files outside this book* and *Change files outside this book*, so the assistant can look in your other folders without asking and still show you each change there first. Your setting from before applies to both.

### Your assistant

- **Foreword uses the assistant you have**: OpenCode, Claude Code, Codex or Gemini CLI, when it's new enough. If you don't have one, **Install** (in the chat or in Settings ▸ Assistant) puts in Foreword's own copy, fetched from its maker. It goes in Foreword's own folder, nothing else on your Mac changes, and you don't need Homebrew. Foreword keeps its copy up to date as Foreword updates.
- **Used the OpenCode that came with Foreword?** Foreword no longer comes with an assistant inside, so after this update the chat says OpenCode isn't installed yet. Click **Install** once, and your accounts and models in OpenCode carry over.
- **The first time you open Foreword**, it picks an assistant your Mac already has, and the Welcome screen says how the one you chose stands.

### Source Control

- **Source Control works as VS Code's.** **Discard Changes** (↶) on a file, or *Discard All Changes*, puts it back as it was last committed; a new file goes to the Trash. It asks first, and History keeps the book as it was, so you can always get it back.
- **More ways to commit.** Commit's menu has *Commit (Amend)*, *Commit & Push*, *Commit & Sync* and *Undo Last Commit*, which puts the change and its message back to commit again. With nothing to commit, the button is **Sync Changes**, with how many to pull and push, or **Publish Branch**.
- **Branches.** The branch shows in Source Control's header and at the left of the status bar; click it to switch to another branch or start a new one. There's also *Fetch*, a *Merge Changes* group for conflicts, and *Add to .gitignore*, *Reveal in Finder* and *Copy Path* on a file.

### Fixes

- Claude Code keeps its notes about your book in a folder of its own outside the book, so every look there asked you first. That folder counts as the book's own now.
- *Add to Dictionary* sometimes did nothing, and the squiggle stayed, when a check came in while the suggestions were open. It works every time now, and the word's squiggles go at once.
- Spelling suggestions and other pop-ups near the editor's right edge were partly hidden under the preview. They stay inside the editor now.

## 0.8.2 · 24 October 2026

### The assistant

- **Switch assistants halfway through a task.** Choosing another assistant is like choosing another model: the chat stays where it is, and the task carries on. Start with Claude Code, switch to Codex, and Codex gets the conversation so far with your next message. Switch back, and Claude Code picks up its own conversation, told only what was said since.
- **Every task in one list.** The Tasks view and the menu at the top of the assistant pane list all your tasks, whichever assistant they were with, and a task opens with the assistant you're using now.

## 0.8.1 · 24 October 2026

### The assistant

- **Ask mode answers as a card.** It starts by giving your question back as it understood it, so you see at once whether it took you right, and *Not quite?* lets you say it again. When a question could mean two things, it answers the likelier one and offers the other: *Or did you mean…?*, with *Answer that instead*. Then the answer, in a sentence or two, and how sure it is (certain, fairly sure, or a guess) with what it checked.
- **The places that show it, quoted from your book.** Each place it points to is quoted from your own text, the words you asked about marked, and pinned on a map of the chapter; click one to go there. Its reasoning follows, then what it would change, word by word: *Make this change* makes it in your text (⌘Z undoes it), and *Go ahead* still makes them all. Under the card, a follow-up or two to ask next, one click each.
- **Charts in the chat.** When numbers compare, such as how long each chapter is or how often a name comes up, the assistant can draw them as bars, the ones it means in colour. Rest the pointer on a bar for its value.

## 0.8.0 · 24 October 2026

### Spelling and grammar

- **Spelling and grammar as you type, as Word does it.** A red squiggle under a misspelling and a blue one under a grammar slip. Click it, or right-click, for suggestions; a fix is one ⌘Z. It's all checked on your Mac: no AI, and nothing is sent anywhere. Your sentences, headings, captions and footnotes are checked; maths, labels and settings aren't. Comments and the names in code are spelled too, so `tmie_zone` suggests `time_zone`. The word you're typing waits until you've finished it. ⌘; goes to the next mistake, and the status bar counts them.
- **Your book's own words.** *Add to Book Dictionary* keeps a name like Utterson with the book, for everyone who works on it; *Add to My Dictionary* keeps a word for all your books. *Ignore* lasts too, kept with the book, for that one sentence: the same words elsewhere are still checked. Settings ▸ This book ▸ Spelling lists what you've ignored, each with *See again*.
- **Other languages.** A passage marked as French, say (*Set Language* on the right-click menu), is checked with the Mac's own French dictionary, one of the forty or so it comes with. In English the Mac's dictionary is a second opinion, so a word you've taught your Mac in another app isn't flagged here. A book checked as American but spelled the British way ("colour", "theatre") is offered British English, once.
- **A Spelling view for the whole book** (Edit ▸ Show Spelling and Grammar, ⇧⌘;). Every word the dictionary doesn't know, listed once with how often it comes up, the most frequent first, so a character's name goes into the book's dictionary in one click. Then the grammar, chapter by chapter. A click goes to the mistake.
- **Settings ▸ Spelling & Grammar** turns each check on or off, sets the language for books that don't say, skips words in capitals or with numbers in them, and has your dictionary and every grammar rule.

### The assistant

- **A Tasks view in the sidebar**, after History, with an amber badge when a task needs you. Tasks are listed as Needs you, At work, Open and Done (by day, then by month), and each says what's happening, or the mode it ran in and the chapters it changed. A click opens the task in the assistant pane and folds out what it changed, as a version in History does. Search them, show just *This chapter*'s, and mark done the open tasks that haven't moved in two weeks.
- **Ask about a selection in your own words.** In the bar under a selection, Explain gives way to **Ask**: type what you want to know, or pick one of the usual questions (Explain it, Is it clear?, Check the facts, What's weakest?, Does it fit?, and Against my style guide when the book has one). It's answered in Ask mode, so a question never changes the book. *Ask in chat* is now **Add to chat** (⌘I), and it leaves the mode as it is.
- **Options stay with their passage.** *Use this* puts an option where the passage is now, even if you've moved the cursor, selected something else, or written above it since you asked. If you've changed the passage itself, the card shows your changes and offers *New options for it as it is*, *Replace mine anyway*, or *Cancel*. A follow-up such as "shorter", with nothing selected, is about the same passage.

### The editor

- **⌘-click a reference to go to what it points to.** Hold ⌘ over `@ch:vectors` and it's underlined as a link, showing the heading, figure or table it points to; ⌘-click opens that chapter at the spot. It works whether the preview shows the whole book or one chapter. A citation opens the bibliography at its entry.
- **A reference that points nowhere no longer stops the preview.** Mistype `@ch:vectrs` and it shows on the page in red, while the rest of the book carries on typesetting. The editor underlines it and suggests the right one: "Did you mean @ch:vectors?". Click the red reference on the page to find it in your text. Export PDF asks first when a reference points nowhere.
- **A TODO's bar stays up while the cursor is on its line**, so *Ask the assistant to do it* and *Done* are there as you arrow onto it, not only under the pointer. Escape puts it away.

### The sidebar

- **Contents keeps up with you.** In a subsection, the section it belongs to is lit. Switch to another chapter and the list scrolls to it.

### Fixes

- History takes far less room on your Mac. It now tidies its saved versions away once a day.

## 0.7.0 · 24 October 2026

### The assistant

- **A bar under what you select: Revise, Options, Explain, Comment, Ask in chat.** Select a passage, in the text or in the pages, and a bar comes up under it, each button in the colour of what it does. **Revise** and **Options** open a box to say how, with the usual requests a click away: Tighten, Proofread, Clearer, Simpler words, Expand, and Match my style guide when the book has one. A note under the passage follows the request, *Revising…* with Stop, then *Revised −11 words* with Undo and Show change, the words it changed. **Explain** puts the passage in plain words and changes nothing, **Comment** leaves a comment, and **Ask in chat** (⌘I) takes the passage to the chat with the cursor in the box. Over a Typst error, **Fix error** comes first. The bar sits under the end of the selection, so it never covers what you're reading, and it takes the place of the Comment bubble.
- **Places in a reply are links to the editor.** When the assistant points to a line, as `chapters/one.typ:42` or "one.typ, lines 42–48", a click puts the cursor on that line, or selects the lines. A file's name written as `code` opens the file. Only the book's own files are links, so "10:30" never is.
- **Each mode keeps its own assistant, model and effort.** Discuss with Claude Code and Write with Codex, say: choosing a mode brings back what you last used in it, and the mode menu shows each one's. When the chat moves to another assistant this way, it's given the turns it hasn't seen.
- **Foreword's icon and name** sit over the assistant's welcome in a new chat.

### The editor

- **⌘-click a name to go to where it's defined, as in VS Code.** Hold ⌘ over `#key-idea`, or anything else the book defines, and it's underlined as a link, with its definition and the comments above it under the pointer. ⌘-click opens its file at the definition. Typst's own functions, like `#figure`, are part of Typst, so they aren't links.
- **⌘-click a file's name to open it.** The same goes for a name in quotes: `#include "chapters/one.typ"`, `image("figures/map.png")`, a bibliography. With ⌘ held it's underlined, and the pointer shows how the file starts. A Typst file opens in its tab; a picture or PDF opens in Preview. Pictures open in Preview from Files too, where before they couldn't be opened.
- **Rest the pointer on a TODO for what you can do with it.** Over a `// TODO` or `FIXME` comment, or a `#todo`, a small bar offers *Ask the assistant to do it* (*to fix it* for a FIXME), *Done*, and *All 12 TODOs* when there are others. Right-clicking the line offers the first two.
- **⌘Z takes back Done on its own.** Before, it took back the TODO along with what you'd typed just before. The same goes for every change Foreword makes to an open file, like a review comment put back.

### Fixes

- Codex named nearly every task "Typst book editing assistant", after Foreword's instructions. It names them after what you asked now, like "Clarify Typst eigenvector derivation".
- New task (the button, ⌘T or `/new`) and Done left the cursor nowhere. They put it in the message box now, ready to type.

## 0.6.0 · 23 October 2026

### The assistant

- **Formulas in the chat are set in your book's own notation.** The chat drew `$…$` formulas and Typst blocks, but set each one on its own, so a formula using the book's own functions (`$#mmat("R")_90^2$`, `#trythis`) showed as code. Now they're set with what the book's files import, as the book sets them: `#mmat` comes out bold and upright, and `#trythis` is the book's own box. The same goes for review comments, What changed and Options. An equation on lines of its own (`$ … $`) is drawn as one, centred, and a Typst block wraps at the chat's width like a paragraph.
- **Options shows each version as it would print.** Beside *Pick one to replace…* are two tabs, **Text** and **Preview**. Preview sets each option as a paragraph, as wide as its card, with emphasis, bold and maths as they'd print, so you can compare the three as text. Foreword remembers your choice.
- **A button's message shows what you asked for, not the brief behind it.** Write it, Go ahead, Fix This Error, Explain This, a TODO, Fix all, Interview me and the rest still send the assistant its full instructions. In the chat, your message shows the request as a step, "Explain this passage · in plain words", with what it's about a line each: the error, the TODO, each comment, each question and your answer. Your own messages show as you wrote them. The same goes for a conversation you open again later, History's name for the turn ("Agent: Write it") and a task's name.
- **"Always allow" for code it writes on the spot.** A command like `uv run python -c "…"` had no "always", since the code is new every time. Now it offers *Any Python code it writes, through uv*. A `>` inside quoted code is code, not writing a file, so `print(a > b)` no longer asks for that. And a rule you make in Settings or in Your rules answers a card that's already waiting on it.

### The window

- **Light or dark, as you choose.** Settings ▸ General ▸ Appearance ▸ Theme is *As the Mac is* (as before), *Light* or *Dark*, and the palette has all three. Before, Foreword was light only when the Mac was.
- **Dividers you can grab.** Each divider between the panes is a 4 px band in the title bar's colour, as in VS Code: the book's colour when it has one, lit as you point at it. It takes a press 6 px either side; before, it was a 1 px line, and a press just beside it on the editor's side also jumped the text.
- **One click is enough in a window that isn't in front.** With another app in front, or another Foreword window, the first click on a button (say, *Always allow* on a card that was waiting for you) only brought the window forward, and it took a second click to press it. Now one click does both, in the preview too.

### The preview

- **A click in the preview puts the source level with the click.** The editor scrolls so the line you clicked is at the height you clicked it, so your eye doesn't have to look for it. Before, it moved only when the line was off screen.

### The sidebar

- **Contents opens where you are.** Working in chapter 17, opening Contents scrolls the list so the section you're in sits in the middle.
- **Source Control's file names get the row.** A row's buttons take no room until you point at it, as in VS Code. In a narrow sidebar a name showed as "ch1…" beside empty space; now it shows whole.

### The editor

- **Formatting leaves one blank line at most in a row**, and none at the start or end of the file. Typst prints any number of blank lines as one paragraph break, so the book looks the same. Raw text and `/* comments */` keep theirs.

### Fixes

- With one chapter shown, a reference written `#ref(<label>)` to another chapter stopped the preview with "label does not exist". It shows in grey now, as `@label` did.
- The style guide's templates dialog cut its preview off on the right.

## 0.5.0 · 22 October 2026

### The assistant

- **Discuss mode, in place of Plan.** Plan answered every message with an outline, even a question that wasn't settled yet, like "should this be two volumes?". Discuss weighs it with you: two or three real directions, what each costs, and which it would pick. It argues against a weaker idea, points to the book's own lines, and keeps its turns short. **Write it** first says what you agreed, then writes it. `/plan` still works, as Discuss.
- **The assistant offers another mode** when one would suit what you asked, such as a question of direction asked in Write. Under its reply, *How should it go on?* offers two ways, each saying what it would do: *Talk it through* in Discuss, or carry on as you are. A pick switches the mode and goes on.
- **Done and New task sit on top of the message box**, beside the reply you've just read and the box you type in, with the context meter at the right. They stay put, and Done is greyed until there's something to finish. When a chat grows long, New task turns blue: long chats get slower. ⌘T starts a new task and ⇧⌘D marks this one done.
- **Slash commands anywhere in a message:** type / after a space ("rewrite this /options") and pick one. It runs, and the rest of your message stays in the box, ready to send in the new mode.
- **Revise the style guide** (Style guide ▸ Revise…, the palette, or Settings ▸ This book): say what should change ("less formal", "never use semicolons"), and the assistant changes just that in `WRITING_STYLE.md`, keeping every other line word for word. What you say after a draft, redraft or interview changes the guide the same way, rather than writing it all again.

### The preview

- **Show only the chapter you're in**, for a long book's speed: **Chapter** in the Book | Chapter | Cover switch above the preview, or Settings ▸ General ▸ Preview ▸ Shows. In a 743-page book, a keystroke took about half a second to show, and up to 5 seconds when it moved text onto another page; with the chapter alone it shows in under a tenth of a second. The book's own setup still applies, the chapter keeps its number, and a reference to another chapter shows in grey instead of stopping the preview. Open another chapter and the preview goes there.
- **A click in the preview rings the spot in the editor**, as a click in the editor rings it in the pages.

### The editor

- **⌘Z undoes your typing a step at a time again**, and ⇧⌘Z redoes it. Before, ⌘Z took out a run of recent typing all at once, then did nothing more.
- **Typing `_` `*` `$` `(` over a selection wraps it**, as in VS Code: `_word_`, `*word*`, `$word$`, `(word)`, and the same for `[` `{` `"` and backticks. The word stays selected.
- **Emphasis and strong text are italic and bold** in the editor, as in VS Code: `_word_` and `*word*` look like what they'll print.

### Contents

- **Collapse all and Expand all**, as in VS Code's Outline: fold every chapter down to its title to see just the chapters. A folded chapter is lit while you're anywhere in it, and what's folded stays folded while another view shows.

### Fixes

- Switching what the preview shows could fail with "tinymist exited during initialize".
- The text dialog's multi-line form sends on Return, as the chat does.

## 0.4.0 · 21 October 2026

**Typst Studio is now Foreword.** The name was taken by other projects, and the app is for writing a book, whatever it's set in. Your copy updates as before and keeps its books, settings and History. A book's settings move to their new names (`.foreword.json`, `.foreword/`) the first time it's opened. In Applications the app keeps its old file name until you rename it or download Foreword again.

### The assistant

- **Ask mode**, after Write: questions and talking things over, answered in the chat, with nothing changed or written anywhere. When you want what you discussed made, **Go ahead** switches to Write and makes it.
- **Plan answers in the chat.** Every mode is Foreword's own now, as Options always was. Claude Code used to go into its own plan mode, which could write the plan to a file outside the book and leave only a card in the chat. **Write it** still writes what you planned.
- **A command says what it runs** before you allow it ("lint.py, a Python script in this book"), with the command part by part, what each part is, and what it reaches beyond the book: the internet, files outside it, deleting.
- **Your "always" rules are yours, and can be undone.** *Always allow* offers rules from narrow to broad (exactly this command, the script with any arguments, any Python script), says what the broad ones would let in, and keeps the one you choose for this task, this book or every book. A command a rule let through says which rule; remove it there, in the permissions menu's **Your rules**, or in Settings. Before, an "always" went into Claude Code's or Codex's own settings, for every project, where Foreword couldn't show it or take it back.
- **The assistant's own steps in words:** its to-do list, a task handed to a helper, a skill, a tool from an MCP server, never a name like "exitplanmode (*)".
- **A welcome for each new task:** a greeting, your TODOs, and four things to try, with the style guide's offer in a quiet card below them.

### The preview

- **A long book keeps its place.** Back from another desktop or a sleeping screen, a long book's preview could start again at page 1: macOS had closed it for using too much memory (8 GB for a 739-page book). Now it keeps only the pages near the ones in view drawn (528 MB for that book), and whenever it reloads, it goes back to where you were. To keep every page drawn, use Settings ▸ General ▸ Preview ▸ Pages kept drawn.
- **The preview follows a diff** as it follows the editor: a click or an arrow key in What changed (History's, Source Control's or a file's) scrolls the pages there, on either side.

### Books that include their chapters in code

- **A chapter included in code**, as `#book-chapter(include "chapters/ch01.typ")` or `include` inside `#{ … }`, is a chapter everywhere now. Contents lists and numbers it, a reflowing EPUB starts a new part at it, and **New Chapter** adds the next one after the last, named like the others (`ch26_…` beside `ch25_…`). A preface or afterword without numbered headings doesn't push the chapter numbers up.

### The window

- **The status bar is VS Code's:** line icons in place of coloured dots, the book's items at the left and the session's at the right. It keeps its full size when you zoom out, clear of the window's rounded corners, and in a narrow window the file's name shortens instead of running into the rest.
- **The badges on the icons down the side** are at full strength, and 99+ stays inside the bar.

### Fixes

- A newline or a lone `&` in a command line could carry a second command past one you'd allowed. Each command on a line is checked on its own now.
- The assistant could edit the book's Foreword settings or its `.claude/` settings, and so give itself rules. Those edits always ask now.

## 0.3.0 · 19 October 2026

### Finding your way

- **Search the whole book** (⇧⌘F, or the new Search view): words or a pattern, matching case or whole words, in every chapter at once, open ones as they are in the editor. Results sit under each chapter's name in reading order and follow your edits; a click opens the chapter with the match selected. **Replace All** asks first, and History keeps the book as it was.
- **Contents:** the book's chapters in order, numbered as the book numbers them, each with its sections and about how many words. The heading you're in is lit, and a click goes anywhere.
- **Go to File numbers chapters** ("17. The Harbour"), and typing the number finds it. A prologue without a numbered heading doesn't push the rest up one.
- **A tour for someone new:** a minute's look around the window, one part at a time. It offers itself the first time you open a book; Help ▸ Take the Tour runs it again.
- **The icons down the side say what they're for** in a card when you hover them, and each has a shape of its own now, with small count badges that don't cover it.

### The window

- **A colour for each book**, as VS Code's Peacock gives a folder: the title bar, the icons down the side and the status bar wear it, so a glance tells one book's window from another. Choose it in Settings ▸ This book ▸ Colour (or Surprise me). A book with a Peacock colour in its VS Code settings wears that one already.
- **The title bar's search box is VS Code's size**, and like VS Code's title bar it doesn't shrink when you zoom out.
- **The assistant's conversations stay in the assistant pane.** The Conversations view is gone; its list is the task menu at the top of the pane (View ▸ Assistant Tasks), and while the pane is hidden a dot on its button says when a task needs you.

### History

- **History is a timeline:** each version a dot on a line from now back to the start, coloured by who made it (you, the assistant's purple ✦, a version you named), with how much it changed. A click shows what it changed, and its files and what you can do with it (compare with now, undo the assistant's changes, restore) fold out beneath. No more "What changed" button.
- **What changed** shows a file's actions (Open, Side by side, Restore) as one quiet line, never as tall buttons in a narrow pane.

### Fixes

- The To do view's rows keep their height under the pointer; the circle marks a TODO done.
- A line of maths starting with "=" is no longer taken for a heading.
- Icons that appeared down the side while you worked could stay invisible.

## 0.2.0 · 19 October 2026

### The assistant

- **Questions in a panel.** When the assistant needs you to decide something, it asks in a panel where you type: a choice by its number, several at once, yes or no, or your own words, one question at a time, with a review before you send. It works with every assistant.
- **Effort, beside the model.** Choose how hard the model thinks: Claude Code's effort, Codex's reasoning effort, or an OpenCode model's variants. It's kept for each model, and `/effort high` sets it from the message box.
- **Ask it to change Typst Studio.** "Switch me to Claude Code with its default model", "make the text bigger", "put a ruler at 80": the assistant does it with Typst Studio's own tools. A new permission, *Change Typst Studio's settings* (Allow, Ask or Never), says whether it asks you first. It can't change what it may do: that's yours, in Settings.
- **See who's working.** "Claude is thinking…", "Codex is writing…", words that change while it waits, a tip once a turn runs long, and a small animation for each step.
- **Options asks if you're done** once you've picked an option, and keeps your pick in the version it saves.

### Your writing style guide

- **Interview me.** Answer a few rounds of questions about your book, with answers to pick from, and the assistant writes the guide from them. It's the first choice while a book is short.
- **Templates to start from:** classic fiction, a friendly textbook, a picture book, a research paper, rules and reference, a programming book, or blank. Each is shown beside the guide its sample book has.
- **Draft from my chapters** no longer asks about the guide itself, and runs as a task of its own; the guide opens in the editor when it's written.
- **Redraft…** when the guide isn't quite right. The rules you wrote or changed yourself stay.
- **It learns from your rewrites.** Drafting looks in History for the assistant's passages you rewrote by hand, and turns what they have in common into rules ("use, not utilize").

### Books

- **Export EPUB** for Apple Books, Kobo, Google Play and Kindle (which takes EPUB now; MOBI is gone). Reflowing text for prose; every page exactly as typeset for picture books, papers and books full of math. It picks for you, says what didn't carry over, and every sample's EPUB passes epubcheck.
- **Picture books set their words on the pictures:** full-page and two-page pictures out to the bleed, words on a soft panel, and sound words drawn on the picture. The sample is now *Luca's Wonderful Brain*.

### Editing

- **Long lines:** wrap at the edge, at a column, or not at all, with rulers at the columns you choose (Settings ▸ Editor).
- A click in the preview puts the text near the top of the editor, with what follows in view.
- History's versions show that they fold out: a chevron, the files they changed under a guide line, and what a click opens.

### Fixes

- Check for updates, and a version you skipped, are remembered across launches.
- Typst Studio needs macOS 13 or later, and says so on an older Mac instead of opening a broken window.

## 0.1.0 · 18 October 2026

The first release.
