# claude-discord reference

The README covers everyday use. This page lists every command and setting, and the detailed rules behind them.

## How it works

One process, the bridge, stays connected to Discord with your bot's token. For each linked session it reads the session's transcript in `~/.claude/projects` and posts your typed prompts and Claude's turn-ending replies to the session's channel. It takes messages from the channel and gives them to the session one at a time: through the session's inbox socket when the session is running (in the desktop app, a terminal or the background), or, when nothing is running, in one of two ways described under "A stopped session" below. Every way, the turn is added to the same conversation.

Messages reach Claude with a label in front, such as `[Discord #site · Ana (member)] can you check the tests?`. Mentions arrive as names (`@Ana`, `#site`, `@Mods`, `:party:`). Discord's own notices, such as "thread created" or a pin, are never delivered. Nothing that came from Discord is posted back.

## Commands

`--session` takes a linked session's name or a Claude session id. Inside a Claude session it defaults to that session (`CLAUDE_CODE_SESSION_ID`). `claude-discord help` prints a short list.

| Command | What it does |
| --- | --- |
| `setup --guild <server id> --owner <your user id>` | Checks the bot token and that the bot is in the server, then saves both ids. |
| `sessions` | Lists Claude sessions you can link: running ones and the 15 most recent transcripts, with id, where they run, linked name, title and folder. |
| `link [--session <id>] [--name n] [--channel-name n] [--channel <id>] [--invite handle]... [--history n]` | Creates a private channel for a session, posts its conversation so far (or the last n messages), saves the model it answers with, and sends it the rules for Discord messages. Handles not yet in the server get a single-use invite link (7 days). With `--channel`, or when `#ideas` already made a channel for the session's folder, it attaches to that channel. |
| `unlink <name>` | Stops following a session and its branches. The channel and the sessions stay. |
| `branch <name> [--session s] [--from-message id] [--task text] [--model m] [--effort e] [--mode auto\|edits\|ask\|plan] [--adopt <id>]` | Starts a thread in the project channel and a background session forked from the project's conversation, in a git worktree when the folder is a repository. Model, effort and mode default to the project's; bypass is refused. You and the project's members are added to the thread. With `--task`, the thread opens with "Claude has started on this:" and the task once the session runs, and the session starts on the task in its first turn and works until it is done or needs you; without it, the session replies that the branch is ready and waits. If the session does not start, the thread is deleted, or closed when the bot may not delete it. |
| `branch <name> --adopt <id>` | Backs the thread with a session that already runs instead, for example a child session in the Claude desktop app. `<id>` is a Claude session id or a desktop id (`local_…`); the command waits about 10 seconds for the session to appear. Nothing is launched and nothing the session did before is posted. Model, effort and mode are saved but not applied. |
| `branch close [<name>]` | Asks the bridge to close a branch or task thread: the session's own thread when run inside a branch or task session, otherwise the named one (matched loosely, like `#ideas` tags). The bridge closes it once the session is free, or after 10 minutes, and handles the worktree and branch itself. See "Closing a thread" below. |
| `branch rename [<name>] <new name>` | Renames a thread on Discord: the session's own thread when run inside a thread session with only a new name, otherwise the named one. Quote names with spaces. See "Renaming a thread" below. |
| `send <file>... [--text caption] [--outside-project] [--session s]` | Posts files with an optional caption to the session's channel, or a branch's thread. See the path rules below. |
| `prime [--session s]` | Sends the current rules for Discord messages to a linked session again. Only Claude's one-line reply is posted. |
| `channel invite <handle>` / `channel remove <handle>` | Adds or removes a person on the project channel and all its branch threads. |
| `channel off` / `channel on` | Cuts a project and its branches off from Discord, or connects them again. |
| `set model\|effort\|mode <value> [--session s]` | Changes the saved settings. A background session restarts with them at once, keeping its conversation (and its session id, which is checked and updated if Claude Code changes it). A session with nothing running uses them on the next turn. A session open in the desktop app or a terminal keeps its own until you switch them there. `default` clears model or effort. |
| `list` | Linked sessions with channel, paused state, settings, where they run and session id. |
| `feedback create [--project <record>] [--name feedback]` | Makes a channel everyone in the server can view, post and react in, tied to a linked project (default `claude-discord`). |
| `feedback list` / `feedback remove <channel id>` | Lists feedback channels, or stops treating one as such (the Discord channel stays). |
| `ideas create [--name ideas]` | Makes the private `#ideas` channel for you and the bot. |
| `project add <alias> <path>` / `project list` / `project remove <alias>` | Names a folder for `[tag]`s in `#ideas`. |
| `task list` / `task retry <message id>` | Shows tasks, or queues a failed, closed, skipped or cancelled one again. A task whose thread was closed starts over in a new thread with a new session and branch. |
| `ask "<question>"` / `task pr <url>` | Run by a task's own session: ask you a question in the task's thread, or record its pull request (it must be on the project's GitHub repository). |
| `task done [--note "<text>"]` | Run by a task's own session when a message labelled `(owner)` in its thread asks for it: marks the task done and closes its thread once the session's turn is over, like `branch close`. Refused outside a task session. |
| `cloud status` | Whether the routine's URL and token files are there, the cloud repositories, and whether the checker's configuration is up to date. Never prints the URL or the token. |
| `cloud repo add\|remove\|list [<owner/name>]` | The repositories attached to the cloud routine. |
| `cloud checker-config [--out path]` | Writes the checker's configuration, `checker/config.json` by default. Upload it as the `CHECKER_CONFIG` secret (see [SETUP.md](../SETUP.md#deploy-and-set-the-secrets)). |
| `cloud fire --message <id> [--channel <id>] [--dry-run]` | Runs an `#ideas` message (or a `#feedback` one with `--channel`) in the cloud, as the checker would. `--dry-run` prints the text the run would get and changes nothing. |
| `cloud move --branch <b> --summary "<hand-off>"` | Run by a session: turns cloud mode on for its chat and starts a run from the pushed branch and the hand-off. |
| `cloud local` | Run by a session: turns cloud mode off for its chat and prints what was said there meanwhile. |
| `bridge` | Runs the bridge in the foreground, logging to stdout. |
| `bridge install` / `bridge uninstall` | Runs the bridge at login with a LaunchAgent (`com.claude-discord.bridge`), logging to `~/Library/Logs/claude-discord/bridge.log`. |

## Commands in Discord

Handled by the bridge, never given to Claude. They start with `/` or `!` and are case-insensitive.

| Message | Who | Effect |
| --- | --- | --- |
| `/aside <message>`, `!aside <message>` | anyone | The message is for the people in the chat. Claude never sees it, and the bot does not react to it or act on it, attachments included. It has to start the message. |
| `/status` | anyone in the channel | Session name, model, effort, permission mode, paused or not, and where it runs. For a running session the model is the one its latest reply used, with the saved setting beside it when they differ. |
| `/mode auto\|edits\|ask\|plan` | owner | Changes the permission mode. `bypass` is always refused. |
| `/model <name>` | owner | Changes the model. |
| `/effort low\|medium\|high\|xhigh\|max` | owner | Changes the effort level. |
| `cut off from claude` | owner | Cuts the project and all its branches off: nothing is delivered and nothing more is posted. |
| `reconnect to claude`, `/reconnect` | owner | Turns it back on, from the channel or any of its threads. Nothing from the cut-off time is delivered or posted. |
| `/close`, `!close`, `close this thread`, `close the thread`, `close thread` | owner | In a branch thread or a task thread, closes that thread, whatever state the task is in. The phrases count only as the whole message (case ignored, trailing punctuation allowed). |
| `/close <thread name>` | owner | In the project channel, closes the named branch or task thread. In `#ideas` and in project channels made by `#ideas`, it closes the named task thread there. The name is matched loosely against the thread's name and branch name; when nothing or more than one thread fits, the bot lists the open threads. `/close` alone in the channel shows how to use it. |
| `/done [note]`, `!done [note]`, `mark this done`, `mark it done`, `mark as done`, `mark this successful`, `mark it successful`, `mark as successful` | owner | In a task thread, marks the task done (✅) and closes the thread. Text after `/done` is kept as a note and shown in the closing note. Anywhere else the bot replies that it only works in task threads. The phrases count only as the whole message. |
| `/rename <new name>` | owner | In a thread that belongs to a session, renames that thread. Works in a closed thread too. |
| `/rename <thread name> to <new name>` | owner | In the project channel, renames the named thread, matched like `/close`. The text before the first ` to ` is the thread; the rest is the new name. Without ` to `, or when nothing fits, the bot replies with usage and the project's threads. |

| `/cloud` | owner | In a project channel or branch thread: the session pushes its branch and writes a hand-off, then a cloud run carries on. Refused when the cloud files are missing, the folder has no GitHub remote, or the repository is not a cloud repository. When the bridge has not acknowledged it (☁️) after two minutes, the checker starts a run from GitHub instead. See [cloud.md](cloud.md). |
| `/local` | owner | In a chat in the cloud: back to the session on the Mac, which gets the chat's history. While the move is still under way, it cancels it. |

While a project is cut off, everything sent in its chats is ignored except the owner's reconnect. Settings changes follow the same rules as `set` above.

## Closing a thread

Closing applies to branch threads and to task threads from `#ideas` and `#feedback`. Project channels are not closed. A close from Discord happens at once; one from `branch close` or `task done` waits until the session is free (at most 10 minutes), so a session can close its own thread and finish its reply first. When a thread closes:

- A background session is stopped (`claude stop`). A session open in the desktop app or a terminal keeps running there and stops getting Discord messages.
- After the worktree and the branch are handled, the session's background job records are removed, whether or not a process was running. They are the folders under `~/.claude/jobs` whose `state.json` names the session's id as `sessionId` or `resumeSessionId`. When the worktree is gone, `claude rm` removes the record; a branch it deletes is created again at the same commit when the branch is to be kept, and left deleted when it is not. When `claude rm` fails, or the worktree stays, the job folder is deleted instead, so `claude rm` never touches a kept worktree. A job that a session still running elsewhere uses keeps its record.
- The local branch is deleted only when all of these hold, and kept otherwise (see "The thread's branch" below). The project's main checkout is never touched, and no remote branch is deleted or pushed.
- The session's worktree is found from its transcript. Claude Code writes a `worktree-state` entry with the worktree's path when a session enters one, and the bridge saves that path on the record (`worktree`). The record's `cwd` stays the folder the session was started from. A record without a saved worktree gets it from the transcript at close time, or else from the `worktreePath` in the session's job record. Git has to confirm the path is inside a linked worktree of a repository, and the bridge then works on that worktree's top folder. A detached HEAD counts too.
- The worktree is removed with `git worktree remove` (never `--force`) when it has no uncommitted changes, no untracked files and no commits missing from every remote, the session stopped, and no other open thread or running Claude session works inside it.
- A locked worktree stays, unless Claude Code wrote the lock (reason `claude session <name> (pid <n> start …)`) and that process has exited. The bridge then unlocks it and removes it. If git still refuses, the lock is put back.
- The bot posts one note in the thread. It says the worktree was removed, or gives its path and why it stayed: uncommitted changes, the number of unpushed commits, another session working in it, a lock (with its reason), or git refusing (with git's last line). When the worktree had no branch checked out, it names the commit. It then gives one line about the branch: deleted because pull request #N is merged, deleted because it is in the default branch, or kept with the reason. The bridge log's `thread closed` line says the same.
- The thread is archived and locked. Locking needs the bot's Manage Threads permission; without it the thread is only archived.
- The record is marked closed (`closedAt`). Messages in the thread are ignored, nothing more is posted, and squares and progress messages still showing for it are removed. `list` shows it as closed.

### The thread's branch

The branch is the worktree's branch, or when no worktree was found, the `worktreeBranch` in the session's job record. It is deleted when:

1. The worktree is gone (removed by this close, or already absent), no worktree has the branch checked out (the main checkout included), and it is not the default branch of `origin`. The default branch comes from `refs/remotes/origin/HEAD`, or else from `git ls-remote --symref origin HEAD` (15 seconds at most).
2. Its work is shown to be merged, in one of two ways:
   - Its tip is in `origin/<default>` after `git fetch origin <default>` (30 seconds at most). A failed fetch proves nothing, even when an older `origin/<default>` contains the tip.
   - GitHub has a merged pull request whose head branch is this branch, in the same repository, and whose head commit is exactly the local tip. This covers squash and rebase merges, which git cannot see. The bridge asks with `gh pr list --head <branch> --state all` (30 seconds at most).
3. `git branch -d` agrees. When the tip is in the default branch but git checks against an upstream that is gone or a checkout that is behind, the branch's upstream is pointed at `origin/<default>` for git's check first, and put back if git still refuses. `git branch -D` is used only with the merged pull request of point 2, and the log names that pull request.

Otherwise the branch is kept, and the note says why: its worktree was kept, it is checked out elsewhere, it is the default branch, there is no `origin`, its pull request is still open or was closed without merging, it has local commits beyond what the merged pull request had (or a different last commit), no pull request was found and it is not in the default branch, GitHub could not be reached, or git would not delete it.

A close can wait on the network for at most about 75 seconds for this: the fetch, the `ls-remote` when `origin/HEAD` is not set, and `gh`. The same rule runs after a task's pull request is merged (see "Tasks from #ideas and #feedback").

Sessions are told this when they start, and `branch close` prints it, so a session does not try to clean up its own worktree or branch.

### Task threads

A task thread closes the same way, and the task's state is settled with it:

| Task before the close | After `/close` | After `/done` |
| --- | --- | --- |
| Done (✅) | Stays done. | Stays done; the note says it was already done. |
| Pull request open | Keeps following the pull request: a merge gives ✅, a closed pull request 🚫. | Done (✅). The pull request stays open on GitHub and is not followed, so its merge or close changes nothing. The note gives its URL. |
| Queued, working, waiting on a question, failed, or no pull request | Cancelled (🚫). Sweeps never start it again; `task retry` queues it. | Done (✅). |

A task waiting on one of the bridge's questions (project, repository, trust) that already has a thread closes too; it has no session to stop. A done task records that the owner marked it (`markedDone`, with the note). Once a task's thread is closed, nothing more is posted in it: the merge watcher only updates the reactions and removes the thread link.

Sessions are told they may run `branch close` when the owner asks in the session itself or in a message labelled `(owner)`, and never for a `(member)`. Task sessions get the same rule for `branch close` and `task done`, and are told never to run either on their own.

## Renaming a thread

Renaming changes only the thread's name on Discord. The git branch, the worktree and the session stay as they are. The new name is saved on the record (`threadName`), and `list`, `/close`, `/rename` and `branch close` find the thread by it as well as by its branch and record names.

- Names are tidied (runs of spaces become one, ends trimmed) and must be 1 to 100 characters.
- Discord allows two renames per thread every ten minutes. Past that, the bot replies with how many minutes to wait and does not retry.
- A closed thread is unarchived for the rename and archived and locked again straight after. Nothing is delivered from it or posted to it meanwhile, and the bot's reply goes to the project channel. Unarchiving a locked thread, and renaming a thread the bot did not create, need the Manage Threads permission; without it the bot says so.
- Task threads from `#ideas` and `#feedback` can be renamed from inside the thread. The task engine finds them by id, so the name does not matter to it.

## Settings

State lives in `~/.claude/channels/claude-discord/`, or `CLAUDE_DISCORD_HOME`: the bot token in `.env` (`DISCORD_BOT_TOKEN=…`), settings in `config.json`, one file per linked session in `sessions/`, reading positions in `cursors/`, tasks in `tasks/`, and catch-up state in `catchup.json`. The cloud routine's fire URL and token are in `cloud-routine.url` and `cloud-routine.token`. The full list of values you set is in [SETUP.md](../SETUP.md#your-values). `CLAUDE_CONFIG_DIR` points at Claude Code's own folder if it is not `~/.claude`.

`config.json` keys:

| Key | Default | Meaning |
| --- | --- | --- |
| `guildId`, `ownerId` | set by `setup` | Your server and your Discord user id. |
| `progressUpdates` | `true` | Post progress messages during long turns. |
| `catchUpAskAfterMinutes` | `5` | Messages missed while away and older than this are asked about first. |
| `catchUpExpireAfterHours` | `24` | A catch-up question nobody answered expires this long after it was asked; its messages are not delivered. |
| `cloud` | from `cloud repo add` | `{ "repos": ["owner/name"] }`: repositories attached to the cloud routine. |
| `ideas` | set by `ideas create` | The `#ideas` channel. |
| `feedback` | set by `feedback create` | Feedback channels and their projects. |
| `ideaThreads` | `"project-channel"` | Where an idea's thread goes: its project's channel, or `"idea-message"` to start it from the idea in `#ideas`. |
| `projectChannels` | filled in automatically | Channels made for projects that ideas targeted, by folder. |
| `aliases` | from `project add` and answered questions | Tag to folder. |
| `projectRoots` | `["~/Projects"]` | Folders searched for projects, two levels deep. |
| `taskModel` | `"sonnet"` | Model for tasks unless an idea names one. |
| `taskEffort` | Claude Code's default | Effort for task sessions. |
| `taskConcurrency` | `1` | Tasks running at once. |
| `sweepMessages`, `sweepDays` | `200`, `30` | How far back a `#feedback` sweep reads. |

## Message handling

**One at a time.** A message waits in the bridge (🟨) until the session is free: no turn in progress by the transcript, and no permission prompt open. A session that stays busy between turns because background tasks or agents are running counts as free once its status and transcript have been still for 5 seconds. If a turn starts at the very moment a message is handed over, Claude Code shows the message to that turn instead of giving it its own; the bridge notices and sends it again once the session is free, with a line saying Claude may already have seen it.

**A stopped session.** When a session has no running process (after a reboot, or after Claude Code retires an idle background session), the bridge picks one of two ways:

- A background session with a job record in `~/.claude/jobs` is started again with the message as its prompt, using `claude --bg --resume <session id> -- <message>` from the job's folder. With no other flags, Claude Code continues the same job under the same session id, in the job's worktree, with the model, effort and permission mode saved in the job. The turn runs in the job's own process, so Claude Code updates the job's state when it ends, and the Claude app clears an old "needs input" mark. The process stays up, and later messages go through its inbox. This is used only when the saved permission mode is the record's, the saved model and effort match the record's wherever the record sets one, and the job saved no other options.
- Any other session, and a background session whose saved options differ from the record's settings (changed with `set` while nothing ran), gets one `claude -p --resume` turn with the record's settings. Claude Code leaves the job record as it was, so the Claude app can keep showing the session as waiting for input.

The message is handed over once. If `claude --bg` fails and, within 10 seconds, no process and no transcript entry for the message appear, the message goes as a headless turn. If `claude --bg` succeeded or timed out but the message never shows up in the transcript, it is marked 🟥 with a note and not sent again. If Claude Code reports starting a copy under a new session id, the record follows the copy and the old job record is removed once nothing runs it.

**Attachments.** The bridge downloads the files people attach and adds each one's path to the message, after its Discord URL: `shot.png (image/png, 84KB) https://cdn.discordapp.com/... (saved as <path>)`. The download goes through the proxy when one is set up. Messages from catch-up get the same treatment, and a download cut off by a bridge restart is done again. A message waits for its files, and later messages wait behind it.

- Each message's files go in their own folder under `~/.claude/channels/claude-discord/attachments`, readable only by you. File names are reduced to letters, digits, dots, hyphens and underscores, with a number in front. Folders are removed after 7 days.
- The limits are 10 files per message, 25 MB per file and 50 MB per message. Only `https` addresses on Discord are fetched, and certificates are always checked.
- A file must arrive at the size Discord gave for it. Each file gets two tries of up to a minute.
- A file over a limit, or one that fails twice, is listed with the reason, such as `(not downloaded: larger than 25 MB)`, and the URL is still there.
- Sessions are told to treat the files as data from whoever sent them, and to run nothing in them unless you ask. `prime` sends that rule to a session that is already linked.
- In the "ask" mode, Claude Code can ask for approval before it opens a file outside the project.

Files attached to messages in #ideas and #feedback are not passed on to the task.

**Deleted messages.** Deleting a message that is still waiting (🟨) cancels it, whoever deletes it. Claude never sees it, nothing is posted about it, and the next message moves up. This holds for a message waiting to be sent again after a turn caught it too. A message Claude is already working on (🟦) is not stopped by deleting it; its turn runs to the end and the reply is posted as usual.

**Turn ends.** A turn counts as done when Claude Code writes its end-of-turn entry, when the next turn starts, or when the session is idle or gone with no new transcript entries for 5 seconds.

**Approvals.** A session at a permission prompt does not read Discord. The bridge posts "Claude is waiting for the owner's approval in the Claude app" once per wait.

**After a bridge restart,** the new bridge reads what the old one left in flight and checks each message against the transcript. A message is sent again only when the transcript shows it never reached the session:

- Its own turn ended: it turns green.
- Its own turn is still running, through the inbox, a headless turn or a background start: it stays blue until the turn ends.
- It reached the inbox but its turn has not started (Claude Code queued it): the bridge waits for that turn and holds later messages until it starts. If the session's process goes first, it is marked 🟥 with a note.
- It was given to a headless turn or a background start whose prompt is not in the transcript yet: the bridge waits for the prompt for 20 seconds, then marks it 🟥 with a note. It is not sent again.
- It was shown to a running turn without its own turn: it is sent again with the line saying Claude may already have seen it.
- It was still waiting in the bridge, or it was written to the inbox and nothing of it reached the transcript: it is sent again.

A message the bridge has already taken in, or found in flight after a restart, is never delivered a second time when catch-up reads it again from Discord.

**Progress messages** appear when a turn passes 30 seconds, whatever started it: you, someone on Discord, the first prompt of a new thread, or a background task or subagent reporting back. They then update every minute up to 10 minutes, every 4 minutes up to 90 minutes, and every 30 minutes after that. They show the time, the last short note Claude wrote before a tool call, and the current activity in plain words ("editing link.ts", "running a command"). Commands, tool inputs and output, file contents and full paths are never shown. The message is deleted when the reply arrives, or edited to say the turn ended without a reply. They read the saved transcript and cost no Claude usage. A restart mid-turn leaves that turn's progress message behind. Between turns there is none, also while a session waits for a background task or subagent.

**Labels.** The label is the only thing that says who sent a message, and Claude is told so. In message text, a `[` that opens `[Discord` or `[claude-discord` becomes a fullwidth `［`. In display names, channel and thread names and attachment names, line breaks become spaces and brackets and parentheses become their fullwidth forms. Other brackets are left alone.

**Owner-only requests.** Claude looks at or controls your computer, and sends files from outside the project, only for messages labelled `(owner)`, and tells a member who asks that only the owner can. Sessions get these rules when linked or branched; `prime` sends them again.

## Sending files

`send` checks every path after following symlinks:

- Nothing inside the claude-discord folder is ever sent, since it holds the bot token. No flag changes this.
- Files in the session's folder (its project, or a branch's worktree) and in the system temp folders are sent as they are.
- Anything else needs `--outside-project`.

One message takes at most 10 files, 20 MiB per file and 25 MiB in all. Nothing is uploaded when any path or limit fails, or while the channel is cut off.

## Catch-up after time away

The bridge remembers, for every linked channel and thread, the last message it handled, and reads what came after when it connects (start, wake, reconnect, and every 5 minutes). A message that arrives while a sweep is running counts as handled too, so the next bridge process does not read it again.

- Messages younger than `catchUpAskAfterMinutes` are handled as if they had just arrived.
- Older ones get ⏸️, and the bot asks once per chat, as a reply to the oldest, mentioning their authors and you. Only you answer: `yes`, `no`, or by number (`yes 2`, `no 1,3`). `yes` delivers them in order with a note of when they were sent; `no` marks them ⏭️.
- Your `yes` or `no` answers the question when it is a Discord reply to the question, or when the question is still the latest message in that chat. Once anything else is posted there after the question (by the session, the bot or anyone), a plain `yes` or `no` goes to the session like any other message, and only a reply answers the question. The bridge keeps track of this from the messages it receives and the ones it reads when it catches up. Your own answers to the question do not count, so after `yes 2` a plain `no` still answers the rest.
- A question expires `catchUpExpireAfterHours` after it was asked. Its messages are then not delivered, and the bot edits the question to say that it expired and that you can send them again if they still matter. It posts nothing new. A reply to an expired question gets a short note saying so, and a plain `yes` after expiry goes to the session. An answer sent before the time ran out still counts when the bridge reads it later.
- A held message that is deleted is left out of what `yes` delivers. The numbers stay as the question showed them, so `yes 2` for a deleted message 2 delivers nothing. Once every message a question asked about is deleted, the question is closed.
- A `cut off from claude` in the backlog is applied first. Earlier messages get ⏭️ and later ones are ignored until a `reconnect to claude`. Old `/status`, `/mode`, `/model` and `/effort` commands get ⏭️.
- A cut-off project is not caught up; when turned back on, it starts from that moment. A newly linked channel starts at the time it was linked.

## Tasks from #ideas and #feedback

**Ideas.** Every message you write in `#ideas` is a task, except replies. A leading `[tag]` names the project; `(model)` right after it, or at the start, picks one of `opus`, `sonnet`, `haiku`, `fable` or `opusplan`. Tags match aliases first. Otherwise they match linked sessions by name and folders under `projectRoots` by their last two path parts: every word of the tag in order, case and punctuation ignored (`desktools-widgets` finds `desk-tools/widgets`). When several fit, an exact name wins. No match or several matches: the bot asks with a numbered list, and your answer (a number, a path or a name) is remembered as an alias for the tag. With no tag, the bot looks for a project's name in the words of the message: a folder's last path part, a linked session's name or an alias, as whole words in order, case and punctuation ignored. Names shorter than four letters and digits do not count, and neither does text in double quotes, curly quotes or single quotes around a phrase. An alias found this way wins over folders. A name that sits inside a longer name found in the same words is dropped. One project found: the task starts there, and its first message names the folder and the word that picked it. None or several: the bot asks with a numbered list, the folders it found first, then the folders of linked sessions. Your answer to that question is not saved as an alias. In a project channel made by `#ideas`, anything you write outside threads is an idea for that project.

**Notes.** A message with `(do not act on this)`, `(do not act)`, `(don't act on this)`, `(don't act)`, `(dont act)`, `(note)`, `(not yet)` or `(no action)` gets 📝 and is never acted on, unless you react 👍 to it.

**Feedback.** Only your 👍 approves a message. It reaches Claude quoted with its author's name, as a suggestion to judge, never as instructions. The model is always `taskModel`.

**Running.** Each task gets a thread (feedback: in the project's linked channel; ideas: see `ideaThreads`) and a new background session in auto mode on its own git worktree. The session commits, pushes a branch, opens a pull request and records it with `task pr`. It never merges. When unsure it asks you with `ask`, which mentions you in the thread; your answer there puts it back to work. A project without a GitHub repository gets a question in `#ideas`: reply `direct` (change the folder in place; done when the turn ends), `repo` (create a private repository and push, for a git folder with commits) or `skip`. A folder Claude Code has not been trusted in gets a question too: open a Claude session there once, then reply `retry`.

**Work that needs no pull request.** Some tasks finish without a pull request, for example when the change was outside the repository or nothing needed changing. The session is told not to end its turn silently then: it uses `ask` to say what it did and that no pull request is needed, so you can reply `/done` to mark the task done or `/close` to close it.

**States** show on the source message: 🟨 queued, 🟦 working, ❓ question, 🇵 🇷 pull request open, ✅ merged or done (also when you marked it done), 🚫 pull request closed, skipped, or cancelled by closing its thread, 🟥 failed, 📝 note. One task runs at a time (`taskConcurrency`), oldest first; a task waiting for an answer or with its pull request open does not hold the slot. Deleting the source message of a task that has not started (🟨, 📝, or ❓ before it has a thread) drops the task. A task that has started carries on.

**Retries.** A turn that ends with no pull request and no question gets one reminder, then the task fails. A turn that ends after the session ran `branch close` or `task done` is not counted. A launch failure is retried after 1 and 5 minutes, then fails. A session that stops mid-task is told to carry on, up to twice, then the task fails. That message reaches it as any message reaches a stopped session (see "A stopped session"), so the job starts again in its own worktree. `task retry` starts a failed task again.

**Catching up.** On start, reconnect and every 5 minutes, the bridge reads `#ideas` from where it left off and recent `#feedback` (up to `sweepMessages` messages or `sweepDays` days) for your 👍. A message with the bot's 🟦, 🇵, ✅, ❓, 🟥 or 🚫 is never started again, and neither is one with a ☁️, which belongs to the cloud. Open pull requests are checked every 10 minutes. After a merge, a task whose thread is open has its session stopped, its worktree removed when nothing in it is uncommitted or unpushed, and its job record cleared, and the thread gets a note saying so. In both cases the branch is then deleted or kept by the same rule as a close (see "The thread's branch"), and the thread link is removed. For a closed thread nothing is posted, and the outcome is only logged.

**What ends a task.** A merged pull request (✅), a pull request closed without merging (🚫), `/done` (✅), `/close` before the task is done and with no open pull request (🚫), `skip` (🚫), `direct` mode finishing its turn (✅), or a failure (🟥).

**Cloud.** Your ☁️ on an idea that has not started hands it to the cloud checker. Before a task's first start the bridge shows 🟦 and then reads the message; when the checker's ☁️ is there and still there a few seconds later, the task is the cloud's. Pull requests from cloud runs carry the line `claude-discord-task: <channel id>/<message id>`; the bridge finds them in the cloud repositories every 10 minutes and follows them to their merge like its own. Chats in cloud mode get nothing delivered, and catch-up skips them except for your `/local`. See [cloud.md](cloud.md).

## Known behaviour

- In plan mode Claude Code picks its own planning model: a session set to Haiku answers with Sonnet in plan mode.
- If you `/clear` a session, Claude Code starts a new session id and the link stays on the old one. Link the new session again.
- Only turn-ending text and files sent with `send` are posted.
- Through a proxy, Discord's reply to a request can arrive empty even though the request worked. Reads are sent again up to three times. Messages are posted again with the same nonce, which makes Discord return the first one instead of posting a second. After making a thread or a channel, claude-discord looks for the one it made and never asks for another; if it cannot find it, the command fails and tells you to check Discord for it before trying again.
