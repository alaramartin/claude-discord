# Discord setup

This walks through everything once, from an empty Discord account to a session talking in a channel. It takes about ten minutes.

## 1. Create the server

In Discord, click the **+** at the bottom of the server list, choose **Create My Own**, then **For me and my friends**, and give it a name. You are its owner.

## 2. Create the application and the bot

1. Go to https://discord.com/developers/applications and click **New Application**. Name it (the name is what people see as the bot), accept the terms and create it.
2. Open **Installation** in the left menu. Set **Install Link** to **None** and click **Save Changes**. Discord refuses to make the bot private while a default install link is set.
3. Open **Bot** in the left menu.
4. Click **Reset Token**, confirm, and copy the token. You only see it once. Keep it for step 7.
5. Turn off **Public Bot**, so only you can add it to servers.
6. Under **Privileged Gateway Intents**, turn on **Message Content Intent**. Without it the bot sees messages with no text.
7. Leave **Server Members Intent** off. Turn it on only if `claude-discord channel invite <handle>` later fails with a permissions error when looking people up.
8. Click **Save Changes**.

If you turned off Public Bot first and saving failed with "Private application cannot have a default authorization link", the Installation tab stays locked while the Bot page has unsaved changes. Click **Reset** on the unsaved-changes bar (or switch Public Bot back on), then do step 2 and come back.

## 3. Invite the bot to your server

1. Open **OAuth2**, then **URL Generator**. The bot is added with the URL it generates, so the Installation tab's link (set to None above) is unused.
2. Under **Scopes**, tick **bot**.
3. Under **Bot Permissions**, tick exactly these:
   - View Channels
   - Send Messages
   - Send Messages in Threads
   - Create Public Threads
   - Read Message History
   - Attach Files
   - Add Reactions
   - Manage Channels
   - Manage Roles
   - Manage Threads (to lock threads it closes, and to rename closed ones)
   - Create Invite
4. Copy the generated URL at the bottom, open it in your browser, pick your server and click **Authorize**.

## 4. Keep channels private by default

In your server, open **Server Settings**, then **Roles**, then **@everyone**. Under **Permissions**, turn off **View Channels** and save. People then see only the channels they are added to. claude-discord also creates every channel as private, so this is a second layer.

Move the bot's role above any roles you give your friends (Server Settings, Roles, drag it up), so it can manage the channels it creates.

## 5. Copy the two ids

1. In Discord, open **User Settings**, then **Advanced**, and turn on **Developer Mode**.
2. Right-click your server's icon and choose **Copy Server ID**.
3. Right-click your own name (in the member list or on any message you sent) and choose **Copy User ID**.

## 6. Install claude-discord

```sh
cd ~/Projects/claude-discord
bun install
mkdir -p ~/.local/bin && ln -s "$PWD/bin/claude-discord" ~/.local/bin/claude-discord
```

`~/.local/bin` must be on your PATH (it is if `claude` runs from your terminal).

## 7. Save the token

```sh
mkdir -p ~/.claude/channels/claude-discord
chmod 700 ~/.claude/channels/claude-discord
printf 'DISCORD_BOT_TOKEN=%s\n' 'paste-the-token-here' > ~/.claude/channels/claude-discord/.env
chmod 600 ~/.claude/channels/claude-discord/.env
```

## 8. Run setup

```sh
claude-discord setup --guild <server id> --owner <your user id>
```

It checks the token, checks that the bot is in that server, and saves the ids.

## 9. Start the bridge

To try it in a terminal:

```sh
claude-discord bridge
```

To have it run at every login instead:

```sh
claude-discord bridge install
```

The log is at `~/Library/Logs/claude-discord/bridge.log`. `claude-discord bridge uninstall` removes it again.

## 10. Link a first session

The easiest way is from inside the session: in the Claude desktop app or a terminal session, ask Claude "create a Discord channel for this session and invite @friend". Claude runs `claude-discord link --invite friend`.

From a terminal you can pick any session:

```sh
claude-discord sessions
claude-discord link --session <session id> --invite friend
```

The new channel shows the conversation so far, and Claude posts a line saying it is connected. If your friend is not in the server yet, the command prints a single-use invite link. Send it to them, and once they have joined run:

```sh
claude-discord channel invite friend --session <name>
```
