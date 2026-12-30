# claude-discord

claude-discord puts your Claude Code sessions in your own Discord server. Each linked session gets a private channel, and you and the people you invite can talk to Claude there while you keep using the same session on your Mac.

It runs on macOS with Bun and the Claude Code CLI. To run your own copy, follow [SETUP.md](SETUP.md).

This is an unofficial tool. Anthropic and Discord did not make it and do not support it. It reaches sessions through parts of Claude Code that are undocumented and can change, so a Claude Code update may break it.

## What you can do

- Talk to a Claude Code session from Discord, from your phone or anywhere else.
- Link any existing session, including one open in the Claude desktop app. Its conversation so far is posted to the channel.
- Work on a project with someone else: they write in the channel, and both of you see everything Claude says.
- Branch work into a thread, where a separate Claude session works on its own copy of the code.
- See at a glance where each message is: a reaction shows whether it is waiting, being worked on or done.
- Post ideas, or let people post feedback, and get pull requests back to review later.
- Cut a channel off from Claude with one message.
- Run tasks as Claude Code cloud sessions while the Mac is closed, and move a channel's work to the cloud and back.

## How it works

One process on your Mac, the bridge, stays connected to Discord with the bot's token. For each linked session it reads the session's transcript and posts the prompts you type and Claude's turn-ending replies to the session's channel. Messages from the channel go to the session one at a time. If the session is running, in the desktop app, a terminal or the background, the message goes in through its inbox. If nothing is running and the session is a background session with a Claude Code job record, the bridge starts it again with the message as its prompt, so the Claude app's "needs input" mark clears when the turn ends. Any other session with nothing running gets one `claude -p --resume` turn. Every way, the turn is added to the same conversation.

Messages reach Claude with a label in front, such as `[Discord #site · Ana (member)] can you check the tests?`, so Claude knows who wrote what. Only Claude's final replies and files it sends are posted. Tool calls, their output and Claude's thinking stay on the Mac.

The optional cloud part adds a small Cloudflare Worker that checks Discord every minute and starts cloud runs. The details are in [docs/reference.md](docs/reference.md) and [docs/cloud.md](docs/cloud.md).

## Everyday use

**Talk to Claude.** Write in the channel. Claude's replies appear there, and so does anything you type to the same session on your Mac. Messages are handled one at a time, each as its own turn.

**Talk past Claude.** Start a message with `/aside` and it stays between the people in the channel: Claude never sees it.

**Link a session.** Say "create a Discord channel for this" in any Claude Code session, and Claude links itself and creates the channel.

**Bring someone in.** `claude-discord channel invite <their Discord username>` adds them. If they are not in your server yet, the command prints an invite link to send them. `channel remove <username>` takes them out again.

**Branch off.** Ask Claude in the channel to branch, for example "branch this into a thread and try the other approach". It opens a thread with its own Claude session in its own git worktree, and that session answers in the thread. When you say what the branch is for, it starts on that right away and the thread's first line says so.

**Close a thread.** Send `/close`, `close this thread` or `close the thread` in a branch thread or a task thread, or `/close <thread name>` in the project channel. The bot stops the thread's session, posts a short note and archives the thread. Its worktree is removed when nothing in it is uncommitted or unpushed. Otherwise the worktree stays where it is, and the note gives its path and the reason. Its local git branch is deleted when its pull request is merged or the branch is in the default branch, and kept otherwise, with the reason in the note. A closed task is marked 🚫, unless it is done or has an open pull request, which it keeps following. Send `/done` instead to mark the task done (✅) and close its thread.

**Rename a thread.** Send `/rename <new name>` in the thread, or `/rename <thread name> to <new name>` in the project channel, for example `/rename fix to closed-fix`. Only the Discord name changes. Closed threads can be renamed too and stay closed.

**Check or change the session.** Type these in the channel:

| Message | What it does |
| --- | --- |
| `/status` | Shows the session's model, effort, permission mode and where it runs. |
| `/model <name>` | Switches the model, e.g. `/model opus`. |
| `/effort <level>` | `low`, `medium`, `high`, `xhigh` or `max`. |
| `/mode <mode>` | `auto`, `edits`, `ask` or `plan`. |
| `cut off from claude` | Stops everything between the channel (and its threads) and Claude. |
| `reconnect to claude` | Turns it back on. |
| `/close`, `close this thread` | In a branch or task thread: closes it. In the channel, `/close <thread name>`. |
| `/done [note]`, `mark it done` | In a task thread: marks the task done and closes the thread. |
| `/rename <new name>` | Renames the thread it is sent in. In the channel, `/rename <thread name> to <new name>`. |
| `/cloud` | Moves the work in this channel or thread to a cloud run. |
| `/local` | Brings it back to the session on the Mac. |

Commands work with `!` as well as `/`. From your Mac, `claude-discord set model|effort|mode <value>` and `claude-discord channel off|on` do the same.

**Send Claude a file or screenshot.** Attach it to your message. The bridge downloads it and Claude opens it from the Mac.

**Get a file or screenshot.** Ask Claude for it in the channel. It posts files with `claude-discord send`.

## What the reactions mean

| Reaction | On a message in a session's channel | On an idea or feedback message |
| --- | --- | --- |
| 🟨 | waiting its turn | queued |
| 🟦 | Claude is working on it | being worked on |
| 🟩 | done | |
| 🟥 | did not get through (a note explains) | failed (the reason is in its thread) |
| ⏸️ | sent while the laptop was away; waiting for your yes or no | |
| ⏭️ | skipped | |
| ❓ | | waiting for your answer |
| 📝 | | kept as a note, nothing done |
| 🇵 🇷 | | pull request open |
| ✅ | | pull request merged, a direct change done, or marked done with `/done` |
| 🚫 | | pull request closed, the task skipped, or its thread closed before it was done |

Deleting a message that is still waiting (🟨) cancels it, and a queued idea or feedback task is dropped the same way. Deleting a message Claude is already working on (🟦) does not stop it.

A turn that runs longer than 30 seconds also gets a progress message, such as "⏳ Working for 3m 05s / Now: editing link.ts", which is deleted when the reply arrives.

## #ideas

A private channel for you and the bot, made with `claude-discord ideas create`. Write one thing to do per message, laptop open or not:

```
[notes] add "breathe" to the txt file
[site] (opus) redo the header
```

The `[tag]` names the project folder and does not need to match exactly. Without a tag, the bot looks for a project's name in the message and asks you when it finds none or more than one. `(opus)`, `(sonnet)` or `(haiku)` picks the model; Sonnet is the default (the `taskModel` setting changes it). Add `(note)` or `(not yet)` to keep a message as a note that nothing acts on, and react 👍 to it later if you change your mind.

Each idea becomes a task: a thread, its own Claude session on a new branch, and a pull request you review later. If anything is unclear (which project, what you meant, whether the project has a GitHub repository), the bot asks you in Discord with a mention, so you get a notification. Reply to its message to answer. Tasks run one at a time, oldest first. When a task needs no pull request (say the change was outside the repository), the session tells you so in the thread, and you reply `/done` or `/close`.

## #feedback

A channel anyone in your server can read and post in, made with `claude-discord feedback create`. People post bug reports and suggestions. Nothing happens until you react 👍 to a message; only your 👍 counts. The message then becomes a task like an idea, and the reactions on it show its progress through to the merge.

For people posting there: write one suggestion per message. The owner reads them and picks some to work on. A reaction from the bot on your message means it was picked up, and ✅ means the change was merged.

## When the laptop is away

The bridge only works while your Mac is on and awake. Discord keeps everything sent in the meantime. When the Mac comes back:

- Messages sent in the last five minutes are handled normally.
- Older messages in a session's channel get ⏸️, and the bot asks whether Claude should start on them. You answer `yes` or `no`, or pick some by number (`yes 2`). The people who wrote them are mentioned so they know.
- Ideas, and feedback with your 👍, are picked up without a question.

## In the cloud

With the cloud set up, tasks keep going while the Mac is closed. React ☁️ to an idea to run it as a Claude Code cloud session, or send `/cloud` in a project channel or thread to move its work there; `/local` brings it back. A small checker hosted on Cloudflare watches Discord every minute and starts the cloud runs, so the Mac is never woken. When an idea waits 10 minutes because the Mac is away, the bot asks whether to run it in the cloud.

Cloud runs report in Discord and end with a pull request. Write in their thread to steer them; a new run picks up where the last one stopped. [docs/cloud.md](docs/cloud.md) describes how they behave.

## Owner and members

You are the owner. You decide who is in each channel, and only you can change the model, effort or mode, cut a channel off or turn it back on, approve feedback, and answer the bot's questions. Only you can ask Claude to look at or control your computer, or send files from outside the project.

Only you can close or rename a thread, or move work to the cloud and back.

Members you invite can talk to Claude in that channel and its threads, ask for branches and use `/status`.

## Limits

- Without the cloud set up, your Mac has to be on, awake and online for anything to happen.
- Model, effort and mode cannot be changed from Discord while the session is open in the desktop app or a terminal. Change them there.
- When Claude needs approval for an action, you approve it in the Claude app. The bot says in the channel that it is waiting.
- It relies on internal Claude Code interfaces that a Claude Code update can change.
- Everything members ask for runs on your Claude account and usage, with the session's permissions, in your folders. Invite only people you would let type into that session.
- Only Claude's final replies are posted. Tool calls, their output and Claude's thinking stay on your Mac.
- Pull requests from tasks are not merged by the bot, but nothing technical stops a session from pushing to your default branch. Turn on branch protection on GitHub.

The full command list, settings and detailed rules are in [docs/reference.md](docs/reference.md). To set it up for yourself, see [SETUP.md](SETUP.md).
