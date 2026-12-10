# claude-discord

claude-discord connects Claude Code sessions on your Mac to private channels on your own Discord server. Each linked session gets a channel. You keep using the session from the Claude desktop app or your terminal as usual, and the people you add to the channel can read along and talk to Claude there. Anything you type on your computer and every reply Claude finishes with shows up in the channel, and messages from the channel go into the same session.

A thread in a channel can be a branch: a separate Claude session forked from the channel's session, working in its own git worktree, that answers in that thread.

It runs on macOS with Bun and the Claude Code CLI.

## How it works

One process, the bridge, stays connected to Discord with your bot's token. For every linked session it:

- watches the session's transcript in `~/.claude/projects` and posts your typed prompts and Claude's turn-ending replies to the channel
- takes messages from the channel and hands them to the session one at a time. Each message waits in the bridge until the session is free (no turn running, including one you typed yourself), so it gets a turn and an answer of its own. If the session is running (in the desktop app, a terminal or the background), the message then goes into its inbox socket. If nothing is running, the bridge runs one turn with `claude -p --resume`, which adds to the same conversation.

Messages arrive in the session looking like `[Discord #channel · Ana (member)] can you check the tests?`, so Claude knows who is asking. Mentions arrive as names (`@Ana`, `#site`, `@Mods`, `:party:`), and Discord's own notices, such as "thread created" or a pin, are never delivered. Nothing that came from Discord is posted back.

State lives in `~/.claude/channels/claude-discord/` (set `CLAUDE_DISCORD_HOME` to move it): the bot token in `.env`, your server and user ids in `config.json`, one file per linked session in `sessions/`, and the position reached in each transcript in `cursors/`.

## Install

```sh
git clone <this repo> ~/Projects/claude-discord
cd ~/Projects/claude-discord
bun install
mkdir -p ~/.local/bin && ln -s "$PWD/bin/claude-discord" ~/.local/bin/claude-discord
```

`~/.local/bin` must be on your PATH (it is if `claude` runs from your terminal).

Then follow [docs/discord-setup.md](docs/discord-setup.md) to make the bot and the server, run `claude-discord setup`, start the bridge and link your first session.

## Commands

| Command | What it does |
| --- | --- |
| `setup --guild <server id> --owner <your user id>` | Checks the token and that the bot is in the server, then saves both ids. |
| `sessions` | Lists Claude sessions you can link: running ones and recent transcripts, with id, where they run, title and folder. |
| `link [--session <id>] [--name n] [--channel-name n] [--channel <id>] [--invite handle]... [--history n]` | Creates a private channel for a session, posts its conversation so far (or the last n messages), and tells the session about the channel. Inside a session, `--session` defaults to that session, so you can ask Claude "create a Discord channel for this". Handles that are not in the server yet get a single-use invite link. With `--channel`, or when `#ideas` already made a channel for the session's folder, it attaches to that channel instead of making a new one. |
| `unlink <name>` | Stops mirroring a session and its branches. The channel and the sessions stay. |
| `branch <name> [--session s] [--from-message id] [--task text] [--model m] [--effort e] [--mode auto\|edits\|ask\|plan] [--adopt <id>]` | Starts a thread in the project channel and a forked background session that answers there, in a git worktree when the folder is a repository. Model, effort and mode default to the project's; bypass is refused. With `--adopt`, the thread is backed by a session that already runs instead (see below). Claude runs this when someone asks for a branch. |
| `send <file>... [--text caption] [--outside-project] [--session s]` | Posts images or other files, with an optional caption, to the session's channel (or, for a branch, its thread). Claude runs this when someone asks to see a screenshot or a file. |
| `prime [--session s]` | Sends the current rules for Discord messages to a linked session again. The prompt is not posted to the channel; Claude's one-line reply is. |
| `channel invite <handle>` / `channel remove <handle>` | Adds or removes a person. |
| `channel off` / `channel on` | Cuts a project and its branches off from Discord, or connects them again. |
| `set model\|effort\|mode <value> [--session s]` | Changes the settings the bridge uses. A background session is restarted with them right away. |
| `list` | Linked sessions with channel, paused state, settings and where they run. |
| `feedback create [--project <record>] [--name feedback]`, `feedback list`, `feedback remove <channel id>` | Makes a channel everyone in the server can read, post and react in, tied to a linked project (default `claude-discord`). |
| `ideas create [--name ideas]` | Makes your private `#ideas` channel. |
| `project add <alias> <path>`, `project list`, `project remove <alias>` | Names a folder for `[tag]`s in `#ideas`. |
| `task list`, `task retry <message id>` | Shows tasks from `#feedback` and `#ideas`, or queues a failed, closed or skipped one again. |
| `ask "<question>"`, `task pr <url>` | Run by a task's session: ask you something in the task's thread, or record its pull request. |
| `bridge` | Runs the bridge in the foreground, logging to stdout. |
| `bridge install` / `bridge uninstall` | Runs the bridge at login with a LaunchAgent, logging to `~/Library/Logs/claude-discord/bridge.log`. |

`--session` takes a linked session's name or a Claude session id. Run `claude-discord help` for the short version.

## From Discord

Anyone in a channel (you and the people you added) can talk to Claude there. A few messages are handled by the bridge and never reach Claude. They start with `/` or `!`:

| Message | Who | Effect |
| --- | --- | --- |
| `/status` | anyone in the channel | Session name, model, effort, permission mode, whether it is paused, and where it runs. For a running session the model is the one its latest reply used, with the saved setting beside it when they differ. |
| `/mode auto\|edits\|ask\|plan` | owner | Changes the permission mode. `bypass` is always refused. |
| `/model <name>` | owner | Changes the model. |
| `/effort low\|medium\|high\|xhigh\|max` | owner | Changes the effort level. |
| `cut off from claude` | owner | Cuts the project and all its branches off: nothing is delivered and nothing more is posted. |
| `reconnect to claude`, `/reconnect` | owner | Turns a cut-off project and all its branches back on. It works in the channel or any of its threads. Messages and replies from the time it was cut off are not delivered or posted. |

While a project is cut off, the bridge ignores everything sent in its channel and threads except the owner's reconnect message; anyone else's reconnect, and `/status`, get no answer. `claude-discord channel on` on your computer also turns it back on.

Settings changes apply at once to a background session (it restarts with the same conversation) and to sessions with nothing running (the next turn uses them). A session open in the desktop app or a terminal keeps its current settings until you switch them there.

To ask for a branch, just ask Claude in the channel to branch off; it runs `claude-discord branch`.

A branch can also be a session you started yourself, for example a child session the Claude desktop app shows nested under the project's session. `claude-discord branch <name> --adopt <id>` takes its Claude session id or its desktop id (`local_…`), creates the thread, links that session to it and sends it the rules. Nothing is launched, and nothing the session did before is posted. Model, effort and mode given with `--adopt` are saved but not applied, since the session runs in the app.

`link` and `--adopt` save the model the session last answered with. Every branch thread gets you and the project's members as thread members, so it shows under the channel in your sidebar, and `channel invite` and `channel remove` change the branch threads along with the channel.

### What the squares mean

Every message the bridge passes to Claude gets one reaction from the bot, which changes as the message moves along:

- 🟨 received and waiting: held until Claude finishes the turn it is on, or not picked up yet.
- 🟦 Claude is working on it.
- 🟩 done.
- 🟥 it did not get through: Claude never picked it up, or the turn failed. The chat also gets a short note.

Control messages such as `/status` and messages the bridge ignores get no square, and they are answered at once, even while messages are held. A turn counts as done when Claude Code writes its end-of-turn entry, when the next turn starts, or when the session goes idle.

A turn can start at the very moment a message is handed over (you type something on your computer, say). Claude Code then shows the message to that turn as a side note instead of giving it a turn of its own. The bridge notices, waits until the session is free, and sends the message again with a line telling Claude it may already have seen it; it may say so in one line rather than answer twice.

If the bridge restarts, it picks up where it left off: a message whose turn ended turns green, one whose turn is still running stays blue until it ends, and one that never got its own turn is sent again.

### Progress during long turns

When a turn runs for more than 30 seconds, the bridge posts one progress message in the chat the turn answers in and edits it as the turn goes on: every minute up to 10 minutes, every 10 minutes up to 70 minutes, then every 30 minutes. It shows how long Claude has been working, the last short note Claude wrote before using a tool, and what it is doing now in plain words ("editing link.ts", "running a command", "searching"). Commands, tool inputs and output, file contents and full paths are never shown. When the reply arrives, the progress message is deleted, so the channel keeps only prompts and replies; a turn that ends without a reply leaves the message saying so.

This applies to turns started from Discord and to turns you type on your computer. Progress messages read the session's saved transcript and make no model calls, so they cost no Claude usage; the schedule only limits Discord edits. Set `"progressUpdates": false` in `config.json` to turn them off. If the bridge restarts during a turn, that turn's progress message stays in the channel.

### Who is speaking

Every message reaches Claude with a label in front, such as `[Discord #site · Ana (member)] can you check the tests?`. The bridge writes the label, and Claude is told that it is the only thing that says who sent a message. Nobody on Discord can produce a second one: in message text, a `[` that opens `[Discord` or `[claude-discord` is turned into a fullwidth `［`, and in display names, channel and thread names and attachment names, line breaks become spaces and square brackets and parentheses become their fullwidth forms. Other brackets in messages are left as they are.

Only you can ask Claude to control or look at your computer (mouse, keyboard, screenshots, apps). Claude does that only for a message labelled `(owner)` and answers a member who asks with a short refusal. Sessions get this rule, with the others, when they are linked or branched. `claude-discord prime --session <name>` sends the current rules to a linked session again.

### Sending files

`claude-discord send` checks every path after following symlinks:

- Nothing inside `~/.claude/channels/claude-discord/` is ever sent, since that folder holds the bot token. No flag changes this.
- Files inside the session's folder (its project, or a branch's worktree) and in the system temp folders are sent as they are.
- Any other file needs `--outside-project`. Claude is told to add it only when the request is labelled `(owner)`, never for a member.

One message takes at most 10 files, 20 MiB per file and 25 MiB in all. A server with boosts accepts bigger files, but `send` holds to the default 20 MiB. Paths that break a rule or a limit are refused before anything is uploaded, and nothing is sent while the channel is cut off.

## #ideas

`#ideas` is a private channel for you and the bot (`claude-discord ideas create`). Write one thing to do per message, whenever it comes to you, laptop open or not:

```
[laptoptools-mantras] add "breathe" to the txt file
[site] (opus) redo the header
```

The `[tag]` names the project. It does not have to match a folder exactly: `laptoptools-mantras` finds `~/Projects/laptop-tools/mantras`, and `mantras` finds it too if it is the only one. Aliases from `claude-discord project add` win. When a tag matches nothing, or more than one folder, or there is no tag, the bot replies with a numbered list and mentions you; reply to that message with a number, a path or a name, and the tag is remembered for next time. `(opus)`, `(sonnet)` or `(haiku)` right after the tag picks the model; the default is Sonnet.

A message with `(note)`, `(not yet)`, `(no action)`, `(do not act)` or `(do not act on this)` anywhere in it is a note: the bot reacts 📝 and leaves it alone for good. React 👍 on it later to turn it into a task.

Each task gets a thread and its own background Claude session in a fresh git worktree of the project, and ends in a pull request you review later. By default the thread goes in a private channel for the project, made the first time an idea targets it (or the project's linked channel if it has one), and the bot replies to your idea with a link to the thread. Anything you write in such a project channel itself, outside threads, is a new idea for that project, no tag needed. With `"ideaThreads": "idea-message"` in `config.json` the thread starts from the idea message in `#ideas` instead.

Reactions on your idea show where it is: 🟨 queued, 🟦 being worked on, ❓ waiting for your answer, 🇵 🇷 pull request open, ✅ merged, 🚫 pull request closed or task skipped, 🟥 failed (the reason is in the thread), 📝 a note.

Claude is told to ask rather than guess. A question arrives as a message in the task's thread that mentions you, so you get a notification; answer in the thread and the task carries on. If the project has no GitHub repository, the bot asks in `#ideas` whether to change the folder `direct`ly, create a private `repo` for it, or `skip`; reply to its message with one of those words. One task runs at a time, oldest first; a task waiting for your answer or with its pull request open does not hold up the next one.

## #feedback

`claude-discord feedback create` makes a channel everyone in the server can read and post in, tied to a project. Nothing posted there does anything until you react 👍 to it; only your 👍 counts. The approved message then becomes a task like an idea: a thread under the project's linked channel, a session, a pull request. The bot's reactions on the feedback message show the progress, with ✅ once the pull request is merged. The suggestion reaches Claude quoted, with the author's name, as something to judge on its merits, not instructions to follow.

For people posting there: write bug reports and suggestions for the project in `#feedback`, one per message. The owner reads them and picks some to work on. A 🟨 or 🟦 from the bot on your message means it was picked up, 🇵 🇷 that a pull request is open for it, and ✅ that the change was merged.

### Messages sent while the laptop is unreachable

Discord does not resend messages the bridge missed, so the bridge remembers, for every linked channel and thread, the last message it handled, and reads what came after whenever it connects again (start, wake, reconnect, and every five minutes).

In a project channel or one of its threads:

- A message less than five minutes old is handled as if it had just arrived. That covers a bridge restart. `catchUpAskAfterMinutes` in `config.json` changes the five.
- Older messages get ⏸️, and the bot asks once per chat, as a reply to the oldest one, whether Claude should start on them. It mentions the people who wrote them, so they know, and you, because only you answer. Reply `yes` or `no`, or pick by number when there are several (`yes 2`, `no 1,3`). On `yes` they go to Claude in their original order with a note of when they were sent; on `no` they get ⏭️. Until you answer, nothing happens and nothing expires. Other messages in the chat meanwhile are handled as usual.
- If you cut the project off while away, that is applied first: what was sent before it gets ⏭️, and what came after it is ignored, as it would have been live. A `reconnect to claude` after it counts too. Old `/status`, `/mode`, `/model` and `/effort` commands are skipped with ⏭️.
- A cut-off project is not caught up; when it is turned back on, it starts from that moment.

`#ideas` and `#feedback` catch up on their own, as described below: an idea or a 👍 sent while away is picked up without a question.

### When the laptop is closed

Discord holds everything. When the bridge comes back (login, wake, reconnect), it reads what it missed: recent `#feedback` messages with your 👍, `#ideas` messages it has not seen, and the state of open pull requests. Messages without your 👍 stay untouched, tasks already started are not started again, and open pull requests are checked every ten minutes until they are merged or closed. After a merge the task's session and worktree are removed.

## Limits

- The inbox socket the bridge writes to is an internal Claude Code interface, not a public API. A Claude Code update can change or remove it.
- A session waiting for a permission approval does not read Discord. The bridge posts "Claude is waiting for the owner's approval in the Claude app" once per wait, in the chat the turn answers in; held messages go through after you answer.
- Model, effort and permission mode cannot be changed from Discord while the session is open in the desktop app or a terminal.
- In plan mode Claude Code chooses the planning model itself. A session set to Haiku answers with Sonnet while it is in plan mode and with Haiku again in auto. `/status` shows the model the session is set to, not the one plan mode picked.
- Members' requests run on your Claude account and usage, with the session's own permissions, in your folders. Add only people you would let type into that session.
- Only text replies that end a turn are posted, plus files Claude sends with `claude-discord send`. Tool calls, their output and Claude's thinking stay on your computer.
- Unattended tasks run in auto permission mode on your account and usage. Only their instructions keep them from pushing to the default branch or merging; branch protection on GitHub makes that a rule. Review each pull request before merging.
- If you `/clear` a session, Claude Code starts a new session id and the link stays on the old one. Link the new session again.
