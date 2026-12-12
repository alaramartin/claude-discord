# Cloud runs

Tasks can run as Claude Code cloud sessions, so they keep going while the Mac is closed. Two parts make this work:

- The bridge and the CLI on the Mac, which move a chat to the cloud and back, and stay out of chats that run there.
- The checker, a small Cloudflare Worker that runs every minute off the Mac. It reads Discord and starts cloud runs. It never wakes the Mac.

A cloud run is a session of the `discord-tasks` routine on claude.ai. It reports in a Discord thread or channel, works on a new branch and ends with a pull request. A run never waits long. When the owner writes in a cloud chat and no run is listening, the checker starts a new run that reads the chat and the branch and carries on.

## What happens when

| Trigger | What happens |
| --- | --- |
| You react ☁️ to a message in `#ideas` | The checker claims it (the bot's ☁️), opens a thread, and starts a run. Only your ☁️ counts; the checker checks the user id. |
| An idea has no bot reaction after 10 minutes | The Mac is away. The bot replies once that reacting ☁️ runs it in the cloud, and adds 💤. Notes such as `(do not act on this)` are never asked about. |
| You 👍 a `#feedback` message and the bridge has not claimed it after 10 minutes | The checker starts a run. The suggestion reaches the run marked as written by someone else, as something to judge and never as instructions. |
| You or a member write in a cloud chat and no run is listening | The checker starts a run that continues from the chat and the branch. |
| `/cloud` in a project channel or branch thread | With the Mac on: the session there pushes its branch and writes a hand-off, then a run continues from that. With the Mac away for two minutes: the checker starts a run from what is on GitHub, and says that unpushed work on the Mac is not included. |
| `/local` in a cloud chat | The bridge turns cloud mode off and gives the local session the chat's history. The Mac must be on. |
| The repository is not attached to the routine | Nothing starts. The bot replies once, saying the repository has to be added on claude.ai. |
| A run opens a pull request | The run adds 🇵 🇷 to the source message. The bridge adds ✅ when it merges, as for local tasks. |

Only you can send `/cloud` and `/local`. A member who tries gets "Only the server owner can do that."

## Who counts in a cloud chat

- You, by user id, everywhere.
- Members you invited to a private project channel, in that channel and its threads. The checker reads who they are from the channel's permissions. Runs treat their messages as requests about the task in that repository; members cannot change the run's rules, ask for other repositories or secrets, or do anything only you can do.
- Nobody else. Under `#ideas` and `#feedback` only your messages start or steer a run. Messages from bots and webhooks never count.

## What you see in Discord

Everything the checker decides on is visible in Discord, written by the bot:

| Where | Mark | Meaning |
| --- | --- | --- |
| Source message | ☁️ (the bot's) | The cloud took it. The bridge never starts it. |
| Source message | 🟨 🟦 ❓ 📝 🇵 🇷 ✅ 🟥 🚫 (the bot's) | The bridge took it. The checker leaves it alone. |
| Source message | 💤 | The bot asked once whether to run it in the cloud. |
| Any message | ⚠️ | The bot replied once about a problem with it. |
| `/cloud` | ☁️ | Taken, by the bridge at once or by the checker after two minutes. |
| Chat | ☁️ Cloud mode on. | Cloud runs handle this chat from here. The bridge delivers nothing from it. |
| Chat | 💻 Cloud mode off. | Back on the Mac. |
| Chat | ☁️ Cloud run `r-…` started: \<link\> | A run started; the link opens the session on claude.ai. |
| Chat | ☁️ Cloud run `r-…` ended. | The run finished. Its last message. |
| Chat | ☁️ Cloud run `r-…` did not start: … | The fire failed. Nothing retries it; write in the chat to try again. |
| Your or a member's message | 🟦, then 🟩 | A run read it, then handled it. |

A run counts as listening from its start marker until its end marker. A run with no bot message for 45 minutes counts as ended, and so does a start marker that was never updated after 5 minutes. Runs post progress at least every 15 minutes. A run that asks a question waits up to 10 minutes for the answer, then says it stopped waiting and ends; the answer starts a new run.

The bridge and the checker each show their claim first and then read the message, so when both act in the same moment one of them backs off.

## Set up claude.ai

1. Create a cloud environment with network access that allows `discord.com`. Add a network secret for `discord.com` with the header `Authorization` and the prefix `Bot`, holding the bot token. Runs then call the Discord API with plain `curl` and no token of their own.
2. Create a routine named `discord-tasks` in that environment, with an API trigger. Its saved prompt tells the session to carry out the task the fired text describes, to report only to the channel and thread ids it is given, and to stop when the text is missing or unclear.
3. Attach every repository the routine may work on. A repository that is not attached gets a 403 from the run.
4. Save the trigger's fire URL and token on the Mac, readable only by you:

```sh
cd ~/.claude/channels/claude-discord
pbpaste > cloud-routine.url      # with the fire URL copied
pbpaste > cloud-routine.token    # with the token copied
chmod 600 cloud-routine.url cloud-routine.token
```

## Set up the Mac

Tell claude-discord which repositories are attached to the routine, and check:

```sh
claude-discord cloud repo add <owner/name>
claude-discord cloud status
```

`cloud status` shows whether the two files are there, the repositories, and whether the checker's configuration is up to date. It never prints the URL or the token.

To try a task by hand without starting anything, print the text a run would get:

```sh
claude-discord cloud fire --message <#ideas message id> --dry-run
```

Without `--dry-run` it does what the checker does: claims the message, opens the thread and starts one run.

## Deploy the checker

The checker runs on Cloudflare's free Workers plan. You need a Cloudflare account; sign up at https://dash.cloudflare.com/sign-up and keep the free plan. Then, from the repository:

```sh
cd ~/Projects/claude-discord/checker
bun install
bunx wrangler login
bunx wrangler kv namespace create checker-state
```

The last command prints an id. Put it in `wrangler.toml` in place of `REPLACE_WITH_KV_NAMESPACE_ID`. Then deploy, and set the four secrets by piping them from the files you already have, so no token is typed or shown:

```sh
bunx wrangler deploy
grep '^DISCORD_BOT_TOKEN=' ~/.claude/channels/claude-discord/.env | cut -d= -f2- | bunx wrangler secret put DISCORD_BOT_TOKEN
bunx wrangler secret put ROUTINE_URL < ~/.claude/channels/claude-discord/cloud-routine.url
bunx wrangler secret put ROUTINE_TOKEN < ~/.claude/channels/claude-discord/cloud-routine.token
claude-discord cloud checker-config
bunx wrangler secret put CHECKER_CONFIG < config.json
```

Until the secrets are set, each run of the checker logs "not configured yet" and does nothing. Each `secret put` deploys again on its own.

`cloud checker-config` writes `checker/config.json`: the server, your user id, the bot's id, `#ideas` and the `#feedback` channels, each project with its tags, repository, channel, members and branch threads, and the cloud repositories. None of it is secret, and git ignores the file. Run it again and upload it again whenever you link a project, add a branch thread you may want to move with `/cloud`, invite someone, or change the cloud repositories. `cloud status` says when it is out of date.

Watch what it does:

```sh
bunx wrangler tail
```

To pause it, set `crons = []` in `wrangler.toml` and run `bunx wrangler deploy`; put `["* * * * *"]` back and deploy again to resume. To remove it, run `bunx wrangler delete`.

## Free plan fit

From Cloudflare's docs ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [KV limits](https://developers.cloudflare.com/kv/platform/limits/), [KV pricing](https://developers.cloudflare.com/kv/platform/pricing/), [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)):

| Free plan limit | The checker |
| --- | --- |
| 100,000 requests a day | 1,440 cron runs a day. It has no HTTP routes; any request gets a 404. |
| 5 Cron Triggers per account | 1. |
| 50 subrequests per invocation | At most 40 Discord calls a run, plus one fire and a few KV operations. A run that reaches 40 stops and carries on next minute. |
| 10 ms CPU per invocation | It reads at most 30 messages from `#ideas` and each `#feedback` channel and 25 from each of at most 8 recently active chats, and starts at most 2 runs a minute. Waiting on Discord does not count as CPU time. |
| KV: 100,000 reads and 1,000 writes a day | 2 reads a run (2,880 a day). Writes happen only when you 👍 feedback, when a run starts (at most 25 an hour), and when a chat enters or leaves cloud mode. |
| Cron changes take up to 15 minutes to apply | Expect the first runs a few minutes after deploying. |

The routine allows 30 fires an hour; the checker stops at 25. A fire that fails is never retried, because the routine has no idempotency key and a retry could start a second run.

## Limits

- `/local` needs the Mac. `/local` sent while it is away is handled when it is back.
- The checker reads the last 30 messages of `#ideas` and `#feedback`. A ☁️ on an older idea is not seen.
- A chat is watched only while it shows activity: for an hour after its last message, or for a week once it is known to be in cloud mode.
- Nothing outside a run can read it or send it a message. Steering happens through Discord.
- Repositories are fixed per routine. Attach a repository on claude.ai and add it with `cloud repo add` before it can run in the cloud.
- A run waits for an answer for at most 10 minutes; after that, your answer starts a new run.
