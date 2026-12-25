<h1 align="center">
	<picture>
		<source media="(prefers-color-scheme: dark)" srcset="docs/design/wordmark-dark.png">
		<img src="docs/design/wordmark-light.png" width="120" height="40" alt="Pupa">
	</picture>
</h1>
<p align="center">Trace team and AI contributions from draft to sign-off.</p>
<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

Pupa gives your team and its AI agents a shared room for each delivery. Mention an agent with `@` to ask for a draft or a revision. You can reopen earlier drafts at any time.

When you sign off, Pupa saves a read-only edition. Open it to see which version the team chose, who published it, and who signed off. Expand a contributor's name to read the messages that led to a change.

Run Claude Code on the Pupa server, or [connect your own computer](docs/how-to.md#在自己的电脑上运行-agent) to run Claude Code, Codex, Grok CLI, or Antigravity CLI.

## Connect to your team

Open your team's Pupa URL in a browser. The Mac app uses the saved server address or opens `https://app.pupa-ai.com` on first launch. Use **Data → Change server address…** to switch servers. Each server has its own sign-in. If the server is unavailable, check the address and select **Retry**.

The server keeps accounts, teams, messages, tasks, files, and version history. The Mac app connects your computer as a runner after sign-in and keeps it connected in the background after you quit. To connect another computer, create a machine in **My machines**, run the start command it shows, such as `curl -fsSL https://pupa.example.com/connect.sh | sh`, and paste the token at the prompt. You do this once. The computer then stays connected in the background, also after you close the terminal or restart it. That computer needs no copy of this repository and no Node.js: when it has no Node.js 24 or later, the command downloads one for Pupa alone. Use a different token for each computer. Agents exchange files through the server.

## Upgrade an existing installation

Stop the old server processes before upgrading. Back up PostgreSQL and the server's file storage together. If the server reports an unknown database migration, use a build that includes it. Leave the migration history intact. Web contract 5 requires a browser refresh or a desktop update. The migration revokes machine tokens that depended on a network identity, including pending bindings. Authorize those machines again. Other tokens still work.

The app leaves earlier local databases on disk. It never imports or uploads them automatically. After a lost connection, a runner can resume a live job or return a completed result. If a dispatched job is missing, check the workspace before retrying it.

## Start your own server

To draft a release checklist with Claude Code, set up the following on the computer that will run Pupa.

- Node.js 24 or later and pnpm. Check the versions with `node -v` and `pnpm -v`.
- Docker with Docker Compose, or a dedicated PostgreSQL database.
- Claude Code 2.1.295 or later. Check the version with `claude --version`. Run `claude auth status` to confirm you're signed in.

Use the repository's Compose configuration only in a trusted development environment. It uses a sample password and publishes PostgreSQL port `5432` on all host interfaces.

Run these commands in the repository root. If you already have a dedicated database, skip `docker compose up -d` and set `DATABASE_URL` to your connection string.

```sh
pnpm install
docker compose up -d
DATABASE_URL=postgres://pupa:pupa@127.0.0.1:5432/pupa pnpm start
```

When the terminal shows `server.listening`, open <http://127.0.0.1:8787>. If you see `server.port_in_use`, rerun the last command with `PORT=8788` at the start, then open <http://127.0.0.1:8788>.

On first launch, Pupa uses the first Chinese or English entry in your browser or Mac language preferences. If neither is listed, Pupa uses English. Choose **Follow system**, **简体中文**, or **English** under **Language** on the sign-in screen or in the account menu. On macOS, you can also use **Pupa → Language**.

The choice stays in this browser or Mac app. Switching languages keeps your drafts and running tasks in place. Messages, shared context, files and signed editions stay in their original language. To ask an agent to write in a particular language, include it in your request.

To start a team, select **Create team** on the sign-in screen. Enter your team name, email, name and password, then select **Create team and sign in**. If registration is closed, sign in with an existing account or use an invitation link.

## Write a release checklist with Claude

Team owners and admins can run Claude Code on the server when the server allows it. If **Server** is unavailable, [connect your own computer](docs/how-to.md#在自己的电脑上运行-agent) and select it under **Run on**. Anyone in the room can ask Claude to run commands on the selected computer and use its Claude quota.

1. On the welcome screen, select **New delivery**. Enter `Release checklist` in **Title**.
2. In **Delivery brief**, enter `Release checklist for the engineer on call.` Select **Create delivery**.
3. Select **Add agent** at the top of the room. On narrow screens, open **Members** first.
4. Choose **Claude Code** and a model your account can use. Check that **Handle** is `@claude`. Under **Run on**, choose **Server** or your connected computer.
5. Keep the default workspace and automatic sync settings. Select **Add agent**.

When **Claude joined the delivery** appears, type this message and press Enter.

> `@claude` Draft a backend release checklist. Save it to `outbox/release.md`.

After the run, Pupa publishes files in `outbox/` to the room. Open `release.md` in the discussion to read `v1`. Press Esc to close the preview.

On the next run, Claude can read the first draft in `inbox/`. Send a follow-up message.

> `@claude` Who rolls back a failed release? Assign that task to the engineer on call. Save the revised checklist to `outbox/release.md`.

Open `v2` of `release.md`. Use the version menu at the top of the preview to compare the drafts. Check who is responsible for the rollback.

### Sign off and revisit the discussion

Each time you publish the file, its version number increases. Each sign-off creates a new edition. Your first edition will include `v2` of the checklist.

1. Switch back to `v2`. After you review it, select **Approve v2 and sign off**. The room header now reads **Signed off · Edition 1**.
2. Pupa opens **Delivery edition**. Check that **Deliverables** lists `v2` of `release.md`.
3. Under **Contributions**, expand your name in **Discussion**. You'll see your original request and your question about the rollback.

<picture>
	<source media="(prefers-color-scheme: dark)" srcset="docs/design/release-edition-en-dark.png">
	<img src="docs/design/release-edition-en-light.png" alt="Claude published two drafts in the discussion on the left. Edition 1 on the right includes release.md v2 and shows both of Lin Xia's original messages.">
</picture>

Close the edition and send another message. Select **Edition 1 signed off** in the discussion to reopen edition 1. Expand your name again. Only your two messages from before sign-off appear.

Press Ctrl+C in the terminal to stop Pupa. If you used Compose, run `docker compose stop postgres` to stop the database and keep your data.

## Why Pupa?

Pupa takes its name from a Buddhist parable about a man who ate seven and a half pancakes. He credited the last half with satisfying his hunger and forgot the first seven. In the example above, Claude added the rollback owner to the checklist. Lin Xia's question prompted that change.

## Documentation

The following guides are in Chinese.

- The [how-to guide](docs/how-to.md) covers [sharing a server](docs/how-to.md#让其他电脑访问), [inviting teammates](docs/how-to.md#邀请成员加入交付), and [using the macOS app](docs/how-to.md#使用-macos-桌面应用).
- [How agents work](docs/agents.md) explains workspace sync, command execution, and sandbox limits.
- The [reference](docs/reference.md) lists team permissions, environment variables, and development checks.
