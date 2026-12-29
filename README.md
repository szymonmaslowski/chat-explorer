# chat-explorer

Explore a Claude Code conversation as a tree in the browser. Select text in an answer and comment on it: an inline comment continues the current branch, and a fork comment starts a new one. Claude answers in the browser, and one Claude Code session serves every branch. Explorations are stored, so you can list them, reopen them, and continue them from a new session.

## Install

Requires Node 22.13 or newer, pnpm and Claude Code.

```sh
git clone <this repo> ai-chat-explorer
cd ai-chat-explorer
pnpm install
pnpm build
cd packages/cli && pnpm link --global      # puts `chat-explorer` on your PATH
```

If pnpm reports that its global bin directory is not set up, run `pnpm setup` and open a new shell first.

Then add the plugin to Claude Code, either for one session:

```sh
claude --plugin-dir /path/to/ai-chat-explorer/plugin
```

or permanently, from inside Claude Code:

```
/plugin marketplace add /path/to/ai-chat-explorer
/plugin install chat-explorer@chat-explorer
```

chat-explorer keeps everything it stores in `~/.chat-explorer/`. [docs/data-directory.md](docs/data-directory.md) lists every entry in it, what writes and reads it, which ones hold secrets, and what is safe to delete.

## Use

In a Claude Code session, run `/explore-chat`. It imports the conversation so far and opens it in the browser. Claude then waits for you there.

- **Comment:** select text in a message, or tap a paragraph, and click **Comment**. Pick **Fork** to start a new branch from it, **Note** to keep it as a note in the group you choose, or leave **Comment** to continue the current one.
- **Reply:** write in the box at the bottom. **Submit** sends your comments and message together: each fork comment becomes a new fork, and the inline comments and message become one reply in the current fork. Tick **New fork** to send the message and inline comments to a new fork instead, starting from the end of the current one. The current fork stays as it was, and a **↳ Fork** link under its last message leads to the new one.
- **Files:** paste an image, drop files on the reply box or the new-chat box, or pick them with 📎 (on the iPhone: photos, the camera or Files). Images, PDFs and text or code files, up to 10 MB each. They are stored in `~/.chat-explorer/files/`, and Claude gets their paths and opens them with its Read tool. Forks may read that folder and nothing else.
- **Unsaved text:** the reply box (with its **New fork** tick and files), a new comment and an edit of a comment are saved to the daemon as you type: a second after you stop, at least every 5 seconds, and when the page goes to the background. A reloaded page, or another device, opens them again where you left off. **Cancel** on a new comment deletes it; on an edit it goes back to the saved text. **Submit** waits until no comment of the fork is open in an editor. The new-chat box is not saved.
- **Offline:** without a connection to the daemon, comments, edits, the reply box, **Submit** and **Cancel** still work. The page shows them at once and keeps them in the browser, marked "not sent yet" and counted in the status ("Reconnecting… · 3 changes waiting"), and sends them in order once the daemon answers again, even if the page was closed meanwhile. A change the daemon refuses, for example in a fork archived meanwhile, is shown under the title. Files cannot be uploaded and chats cannot be started offline.
- **Expand:** the arrows button next to the microphone grows the reply box, or a comment being written or edited, into the free space: a comment fills the room between the header and the reply box, the reply box everything below the header. It shrinks back with the same button, and the reply box after **Submit**.
- **Queue:** if Claude is still answering, or no session is attached, your submission waits in a queue and you can cancel it.
- **Map:** the **Map** link shows the tree of forks. `[` and `]` go back and forward.
- **Notes:** the **Notes** link opens the chat's notes, in groups. Each note has a topic and a Markdown description. **+ Group** adds a group, optionally a checklist whose notes you tick, with a toggle to show unchecked notes first. **+ New note** adds a note at the top. Tap a note for Expand, Edit, Move (to another group), Delete and a handle to drag it into place. A note comment becomes a note when you submit, and Claude writes its topic. Ask Claude to "add it to notes" or to make a shopping list from an image: it can add, edit, tick, reorder and move notes, and asks you before a note is deleted.
- **Continue later:** run `/explore-chat <id>` in any session. The id is in the status bar and in `chat-explorer list`.
- **Archive:** **Archive** in the list moves an exploration to **Archived**, where it is read only. **Restore** brings it back; **Delete** hides it. A deleted exploration stays in the database until `chat-explorer purge <id>`; `chat-explorer restore <id>` brings it back as archived.
- **Archive a fork:** **Archive fork** under a fork's title hides that fork alone from the map and from the link under its parent message. The forks above and below it stay as they are, and the graph keeps an archived fork in view when a live one hangs from it. It stays reachable through **Show archived forks** on the map, read only, until **Restore**.

Press Esc in the terminal to stop Claude waiting for feedback.

You don't need a terminal session to continue. When you submit and no session is attached, chat-explorer starts Claude Code in the background to answer (see below).

## From the phone

The daemon can run Claude Code itself, so the phone only needs to reach the daemon.

1. **Run the daemon at login:** `chat-explorer service install` (macOS). It also restarts the daemon after a crash. Once it is installed, `chat-explorer start` and the plugin start the daemon through it rather than on their own, so the daemon running is always the one launchd restarts; `chat-explorer status` warns if it is not. `chat-explorer service uninstall` removes it.
2. **Reach it through Tailscale.** Install Tailscale on the Mac and the phone, signed in to the same account. On the Mac run `tailscale serve --bg 4517`. It prints an `https://<mac>.<tailnet>.ts.net` address, reachable only from your own devices. If Tailscale asks you to enable HTTPS certificates for the tailnet, do that first.
3. **Tell chat-explorer that address,** so the links Claude prints open on the phone and the daemon accepts requests from it. In `~/.chat-explorer/config.json`:

   ```json
   { "publicUrl": "https://<mac>.<tailnet>.ts.net" }
   ```

   Then restart the daemon: `chat-explorer service install` again, or `chat-explorer stop` followed by `chat-explorer start`.

4. **Keep the Mac awake on the charger:** System Settings → Battery → Options → "Prevent automatic sleeping on power adapter when the display is off". A MacBook with its lid closed still sleeps unless an external display is connected.

On the phone, open the address. Start a new exploration from the explorations page, or continue an existing one. Comments are listed under their message instead of floating over the text; tap a comment's quote (↑) to scroll to the text it quotes.

### Who answers

The runner, which the daemon starts when `runner.enabled` is set, answers forks in containers. The model picker in the status bar (Sonnet or Opus) sets the model. Running `/explore-chat <id>` in a terminal attaches that session to the chat. With the runner set up, the session answers the main fork, and the runner the others. When the runner is offline, a waiting fork offers **Answer in the terminal**, which hands that one fork to the session until it answers. Coding forks wait for the runner, since they need their container. Without the runner, the session answers every fork. [docs/runner.md](docs/runner.md) explains how the daemon and the runner work together: starting, leases, slots, memory, online and offline, stopping, and the logs.

### Dictation

Every text box has a mic button. Tap it, speak, tap it again: the Mac turns the recording into text with [whisper.cpp](https://github.com/ggml-org/whisper.cpp) on its GPU, and the text lands at the cursor. Audio never leaves your devices.

```
brew install whisper-cpp
chat-explorer dictation install
```

- `dictation install` downloads the Whisper model (`large-v3-turbo` quantised to q5_0, 574 MB) from Hugging Face into `~/.chat-explorer/models/`, checks its SHA-256, and runs Whisper once. The first run compiles GPU code, which takes about 15 seconds.
- On an M2 Max a 20-second recording takes about 1.5 seconds. Whisper uses about 800 MB of memory while it runs and nothing in between.
- The language is detected per recording. The exploration title or the quoted text goes to Whisper as a hint, which helps with technical words.
- The mic button appears once the daemon finds `whisper-cli` and the model, with no restart needed. It needs HTTPS or `127.0.0.1`, which the Tailscale address and the local address both are.
- `chat-explorer dictation uninstall` deletes the model.

### Read aloud

**Listen** next to an answer reads it aloud. Tap a paragraph, list item or code block to pick it: **Play** reads from there, **Comment** comments on the whole block. Selecting text still offers **Comment** for the selection. The player above the reply box has play/pause, 5 seconds back and forward, previous and next block, and stop. With the chain button on, the next block starts when one ends; reading stops at the end of the answer. The block being read is highlighted and kept a little above the middle of the screen. On the iPhone the lock screen controls work too.

The speed button cycles 0.8×, 0.9×, 1×, 1.1× and 1.25×, without changing the pitch, and is remembered per browser.

For a natural voice, install [Chatterbox](https://github.com/resemble-ai/chatterbox), an open-source speech model that runs on your machine:

```
chat-explorer speech install
```

- `speech install` needs Python 3.11 to 3.13 (on a Mac: `brew install python@3.13`). It creates a Python environment in `~/.chat-explorer/speech/venv`, installs `chatterbox-mlx` on Apple Silicon or `chatterbox-tts` elsewhere, downloads the Chatterbox Multilingual model (about 3 GB) from Hugging Face into `~/.chat-explorer/speech/huggingface`, and reads one sentence. It needs about 5 GB of disk.
- The daemon uses Chatterbox as soon as the install finishes, with no restart. It speaks 23 languages, Polish and English among them; an answer in any other language is read with `say`.
- Chatterbox is slower than playback (on an M2 Max, 25 seconds of speech take about 30 seconds), so the daemon renders every new answer in the background as soon as it arrives. Playing it later is instant. A block nobody rendered yet takes a few seconds before it starts, and pressing Play moves it, and then the rest of its answer, to the front of the queue.
- While the model is loaded it holds about 5 GB of memory; it stops after 10 minutes without work. It runs on the GPU.
- Rendered speech is kept in `~/.chat-explorer/speech-cache` up to 1 GB, least recently played removed first.
- To go back to the Mac voices, set `"speech": { "engine": "say" }` in `config.json` and restart the daemon. `chat-explorer speech uninstall` deletes the Python environment, the model and the rendered speech.
- Without Chatterbox the Mac reads with its own voices (`say`), in the language it detects for the answer. For a better one, download a Premium or Enhanced voice in System Settings → Accessibility → Spoken Content → System voice → Manage Voices. The best installed voice for the language is picked, from the next block on.
- Code, diagrams and tables are announced ("Code block, TypeScript, 12 lines") instead of read.
- Language detection uses macOS, so reading aloud works on a Mac only for now. Chatterbox itself also runs on Linux (on the CPU, or an NVIDIA GPU), untested.

## CLI

```
chat-explorer start                         start the daemon if it is not running
chat-explorer stop
chat-explorer status                        version, port and attached sessions
chat-explorer list [--archived|--deleted] [--json]
                                            explorations, newest first
chat-explorer open [id] [--fork <forkId>]   open the UI in the browser
chat-explorer archive|unarchive <id>
chat-explorer delete <id>                   hide it; restore <id> brings it back, archived
chat-explorer purge <id>                    delete permanently
chat-explorer service install|uninstall     run the daemon at login (macOS)
chat-explorer dictation install|uninstall   download or delete the Whisper model
```

`chat-explorer mcp` and `chat-explorer hook <name>` are used by the plugin.

## Configuration

| Variable                   | Default            |                                                       |
| -------------------------- | ------------------ | ----------------------------------------------------- |
| `CHAT_EXPLORER_PORT`       | `4517`             | Port of the local daemon                              |
| `CHAT_EXPLORER_TOOLS_PORT` | port + 1 (`4518`)  | Port where containers reach Claude's chat tools only  |
| `CHAT_EXPLORER_HOME`       | `~/.chat-explorer` | The [data directory](docs/data-directory.md)          |
| `CHAT_EXPLORER_NO_BROWSER` | unset              | When set, `/explore-chat` does not open a browser tab |
| `CHAT_EXPLORER_PUBLIC_URL` | unset              | Overrides `publicUrl` from `config.json`              |
| `CLAUDE_CONFIG_DIR`        | `~/.claude`        | Where Claude Code transcripts are found               |

`~/.chat-explorer/config.json` is read when the daemon starts. Every key is optional:

| Key            | Default    |                                                            |
| -------------- | ---------- | ---------------------------------------------------------- |
| `publicUrl`    | `null`     | Address the phone uses, e.g. a Tailscale Serve address     |
| `defaultModel` | `"sonnet"` | Model for new explorations (`"sonnet"` or `"opus"`)        |
| `dictation`    | see below  | `{ "model": "large-v3-turbo-q5_0", "language": "auto" }`   |
| `speech`       | see below  | `{ "engine": "chatterbox", "cacheMegabytes": 1024 }`       |
| `runner`       | see below  | `{ "enabled": false, "maxParallel": 5, "idleMinutes": 5 }` |

`runner.maxParallel` is how many forks the runner answers at once, each in its own container. A fork keeps its container for `runner.idleMinutes` after its last answer, so its next message starts at once. When every slot is taken, a fork that needs an answer takes the place of the fork idle longest. See [Running many forks](#running-many-forks).

### Coding forks

A fork with **Coding** switched on (Chat settings → This fork) runs in its container with Bash and file tools, in its own workspace: `~/.chat-explorer/workspaces/<chat>/<fork>`, real files you can open. The runner refuses such a fork unless its own config, `~/.chat-explorer/runner/config.json`, allows it:

```json
{ "coding": { "enabled": true } }
```

Switching coding on or off in a fork takes effect from its next message, which starts a new container and resumes the session. The image has git, an SSH client, curl, Python, make and g++ besides Node.

Git in a coding container runs with `core.checkStat = minimal`. Docker Desktop's shared folder gives a file that git deletes and writes again a new inode a moment later, and with git's full check, `git rebase` and `git checkout` then take git's own writes for local changes and stop. The minimal check still compares size and whole-second times, and a fork can set it back in its own repository. Git on the Mac keeps its own setting.

The runner's config also sets this machine's limits for coding containers. Leave a field out to keep its default:

| Field              | Default | Meaning                                                                             |
| ------------------ | ------- | ----------------------------------------------------------------------------------- |
| `memory`           | sized   | memory cap per container, such as `"8g"` or `"512m"`; see below                     |
| `processes`        | `512`   | processes per container                                                             |
| `cpus`             | all     | caps the CPUs per container, such as `6` or `1.5`; busy containers share the rest   |
| `workspaceLimitGb` | `10`    | a workspace over this shows a warning; past 1.5 times it, the run stops             |
| `minFreeGb`        | `10`    | coding runs stop when the Mac or Docker's own disk has less free, and new ones wait |

Restart the daemon after changing the file, so the runner reads it again.

**The daemon's ports.** Containers never reach the daemon's main port, where the page and every action live. They reach only a second listener, on the tools port (`CHAT_EXPLORER_TOOLS_PORT`, by default the main port + 1, so `4518`), which serves Claude's chat tools and nothing else. Each tool call there needs a token of the running job. The egress proxy forwards only those tool paths to it and refuses the main port, even when a fork's settings list it. Both ports listen on `127.0.0.1` only. A container already running when you update keeps the old address until it restarts.

**Memory.** A coding container starts while Docker has memory free for it: the runner reads the free memory in Docker's VM (`MemAvailable`, which counts file cache the kernel can drop as free) and starts the container if 2.5 GB would be free, 1.5 GB kept for the egress proxy and chat forks plus 1 GB for the new container to start. A container started in the last minute counts as using that 1 GB, since the reading may not show it yet. The caps aren't added up: a fork writing code uses a few hundred megabytes, and only commands like installs, builds and test runs grow it. So several coding forks can run at once, each with a cap of `memory`. Without it, the cap is twice an even share of what Docker can spare among `runner.maxParallel` forks, at least 4 GB and at most all of it. Only with `runner.maxParallel` 1 does a fork get all Docker can spare; with the default of 5 and 8 GB, each gets 4 GB, even when it runs alone. For a bigger build, set `memory`, such as `"6g"`. A coding fork with no room waits, shown as waiting for memory, and the runner checks again every 10 seconds and whenever a coding fork lets its container go; the page says so above the reply box before you send. If forks grow at once and Docker runs out, its kernel ends the biggest process in a coding container, usually the command that grew, never the proxy or a chat fork. To fit more, give Docker more memory in Docker Desktop's settings and restart the daemon.

**Network.** A container reaches the outside only through the egress proxy, over HTTPS, to the hosts its fork allows. Under the coding switch, tick the package registries the fork needs, each on its own (npm, PyPI, Rust's crates.io with rustup, Go modules), or list other hosts as `name:port`, one per line. A change applies to the next connection, without a new container. Addresses on your own network are refused even when a name on the list points there. Each fork's allowed and denied connections are logged in `~/.chat-explorer/runner/egress/logs/<fork>.log`.

**Model token.** The real Claude token never enters a container. The proxy stands in for the model's API and swaps the container's dummy token for the real one. A dummy works only from its own container, and only while that container runs.

**Host ceiling.** Without `allowedHosts` in the runner's config, a fork may be allowed any public host. With it, a fork may be allowed only the hosts it lists, and the runner refuses a job asking for any other. Entries are `host:port` or `*.domain:port`. An entry written as `{ "host": "git.home.lan:2222", "private": true }` may resolve to an address on your own network, which is otherwise always refused; add `"hidden": true` to keep a host out of what the backend sees and out of the proxy logs. **Never mark the Mac itself as a private host**: not `host.docker.internal`, not Docker's gateway address, and not the Mac's tailnet name or `100.64.0.0/10` address. A fork allowed one of those could reach the daemon's main port and act as you on every chat. The proxy refuses `host.docker.internal:<main port>` whatever the config says, but not the other names:

```json
{
  "coding": {
    "enabled": true,
    "allowedHosts": ["registry.npmjs.org:443", "*.githubusercontent.com:443"]
  }
}
```

**Credentials.** Git credentials live in the runner's config, never in the backend. Each one has a name, a type (`token`, `ssh-key`, `github-app` or `signing`), the file holding the secret (readable by you only: `chmod 600`) and the hosts it may be used for. A fork's settings show the names, and a fork that picks one may reach its hosts too:

```json
{
  "coding": {
    "credentials": [
      {
        "name": "GitHub token",
        "type": "token",
        "file": "~/.chat-explorer/runner/secrets/github-token",
        "hosts": ["github.com:443", "api.github.com:443"]
      },
      {
        "name": "Home git",
        "type": "ssh-key",
        "file": "~/.chat-explorer/runner/secrets/home-git-key",
        "hosts": [{ "host": "git.home.lan:2222", "private": true }],
        "knownHosts": ["[git.home.lan]:2222 ssh-ed25519 AAAA..."]
      }
    ]
  }
}
```

Git uses them by itself: a token over HTTPS through a credential helper (sent as user `x-access-token`; set `"username"` for another host, such as `"oauth2"` for GitLab), an SSH key through a generated SSH config that tunnels through the proxy. SSH checks host keys: GitHub's are built in, and for any other host the runner refuses the credential until you add its `known_hosts` line, from `ssh-keyscan -p <port> <host>` after checking the fingerprint. **Claude can read a credential it is given**, and can use it anywhere on its hosts: prefer a fine-grained token or a deploy key for one repository, never your personal SSH key. A credential marked `"hidden": true` isn't shown to the backend; type its name in the fork's settings instead.

A `github-app` credential holds a GitHub App's private key, with its `appId` and `installationId`. The key stays with the runner: a container gets an installation token that the runner replaces every 30 minutes, used by git over HTTPS and by `gh`. A `signing` credential holds an SSH key that signs every commit and tag, with an optional `committer` name and email; without one, commits are unsigned. A fork can use one of each. [docs/runner-github-credential.md](docs/runner-github-credential.md) sets both up for GitHub.

To let forks push branches and open pull requests on GitHub, follow [docs/runner-github-credential.md](docs/runner-github-credential.md): a GitHub App for one repository, and optionally a key that signs their commits.

**Restart container.** A new credential or host key reaches a fork's container when it starts. The **Restart container** button in the fork's settings lets the current container go once no answer is running; the next message starts a fresh one and the conversation continues. Anything running in the old one, such as a dev server, stops.

**Local backend only.** Coding forks run only when the backend is on this machine: its address must be loopback, and `localBackend` in the runner's config must not be `false`. A backend elsewhere needs enrolled devices first. The runner also refuses a config file other users could change.

The plan is in the note _Coding forks: build brief_.

### Running many forks

The runner answers up to `runner.maxParallel` forks at once (5 by default). To run more, raise it in `~/.chat-explorer/config.json` and give Docker the memory for it.

**How much memory.** What a fork uses depends on what it does, measured on this repository:

| A fork that is                                                    | Uses          |
| ----------------------------------------------------------------- | ------------- |
| waiting, or chatting                                              | 150 to 200 MB |
| running `pnpm install`, `pnpm build`, `pnpm typecheck` or the e2e | up to 1.2 GB  |
| running `pnpm test` (unit tests of every package at once)         | up to 1.9 GB  |

Docker needs about **1.5 GB for the proxy and chat forks, plus 2 GB for each coding fork you expect to build or test at the same time, plus 1 GB its VM keeps for itself** (24 GB set in Docker Desktop shows as 23.4 GB to the runner). They rarely all do: most of a fork's time goes to waiting for the model. For 10 forks, that's 22.5 GB: 24 GB in Docker Desktop lets all ten run their tests at once. With 8 GB, three can, and the others wait for memory (the page says so) until one finishes. Leave macOS enough for itself and your apps: on a 64 GB Mac, 24 GB for Docker is comfortable.

**Cap each coding fork.** A runaway build should fail in its own container, not push Docker to its limit while the others build. Without `coding.memory` in the runner's config, the runner sizes the cap from Docker's memory and `runner.maxParallel` (see [Memory](#coding-forks)): about 4.4 GB each for 10 forks with 24 GB, and 4 GB each with the defaults, even for a fork running alone. Set `coding.memory`, such as `"4g"`, to choose it yourself.

**The runner checks.** When the runner starts with coding on, and Docker's memory fits fewer forks building at once than `runner.maxParallel`, `runner.log` says so, with the memory Docker needs for all of them.

**Idle forks give way.** An idle fork keeps its container for `runner.idleMinutes`, 5 by default. When every slot is taken and another fork needs an answer, the runner closes the fork idle longest and starts the other in its place, so a new message waits only while no fork is idle: every fork is answering or still starting. A coding fork may then still wait for memory. A fork whose container went starts a new one with its next message and resumes the same conversation, but loses what ran in the old container, such as a dev server. [docs/runner.md](docs/runner.md#slots) has the details.

**CPU.** Containers share Docker's CPUs, all of them by default. Ten forks running tests together on 12 cores each run slower, and tests that measure time can fail by timing out. `coding.cpus` caps each container, but doesn't lower how many test workers a tool starts, so it mostly slows each run further. Leave it out unless one fork's build starves the others.

**What needs a restart:**

| Setting                                    | Where                                 | Then                                                                              |
| ------------------------------------------ | ------------------------------------- | --------------------------------------------------------------------------------- |
| Docker's memory, swap and CPUs             | Docker Desktop → Settings → Resources | Apply & restart, which ends every running fork container; then restart the daemon |
| `runner.maxParallel`, `runner.idleMinutes` | `~/.chat-explorer/config.json`        | restart the daemon                                                                |
| `coding.memory`, `coding.cpus`             | `~/.chat-explorer/runner/config.json` | restart the daemon                                                                |

The runner measures Docker's memory only when it starts, so restart the daemon after changing Docker's too. Restart it when no fork is working: a restart cuts off a running answer, which then resumes.

**The usage limit.** Every fork uses the same Claude account, so ten forks reach its usage limit about twice as fast as five. That limit, more than memory, is often what caps how many forks are worth running at once. A fork that hits it waits, and says until when.

The daemon listens on `127.0.0.1` only and rejects requests from other websites. Requests through `publicUrl` are accepted too, so anyone who can reach that address can start Claude sessions on your Mac. Keep it inside your tailnet (`tailscale serve`, not `tailscale funnel`).

## How it works

```
Claude Code session ── plugin: /explore-chat skill, post-compact hook
        │
        └─ MCP server (stdio, `chat-explorer mcp`) ── HTTP ──┐
                                                             ▼
                          daemon (127.0.0.1:4517) ── SQLite ~/.chat-explorer/chat-explorer.db
                                 │
                                 └─ Vue UI ◀── browser (SSE for updates, POST for actions)
```

- The daemon owns the data. Claude sends only new answers and summaries through MCP tools.
- `await_feedback` blocks until you submit. The plugin raises the MCP tool timeout to 24 hours, so the wait does not time out early.
- Submissions are queued and turned into messages and forks only when Claude picks them up, so an answer always lands right after the message it answers.
- After a compaction, a hook reminds Claude which exploration it is attached to.

How the parts work together is in [docs/daemon.md](docs/daemon.md) (starting and upgrading the daemon), [docs/runner.md](docs/runner.md) (the daemon and the runner), [docs/submissions.md](docs/submissions.md) (what a submit does), [docs/plugin.md](docs/plugin.md) (the plugin and Claude Code) and [docs/agent-context.md](docs/agent-context.md) (what a fork's engine is told).

## Limits

- Forks share one Claude context. Claude is told to answer each fork only from its own messages, but what it read in other forks can still influence it. Forks answered by separate subagents are planned.
- Claude Code only (CLI and the Desktop Code tab), not regular Claude Desktop chat.
- Chat forks can't touch files or run commands. Coding forks, which can, run in isolated containers.
- `service install` is macOS only.
- Dictation shows no words while you speak; the text arrives once you stop.

## Development

```sh
pnpm build                         # UI, then every package; the backend's build holds the UI
pnpm test                          # the import and offline-write checks, unit tests, and the runner's container checks
pnpm typecheck
pnpm --filter ui test:e2e          # Playwright, runs in the installed Chrome against a seeded daemon
pnpm --filter ui dev               # Vite dev server, proxies /api to the daemon
pnpm --filter @chat-explorer/backend seed   # sample exploration in CHAT_EXPLORER_HOME
pnpm --filter @chat-explorer/runner test:docker   # only the container checks; need Docker and the runner image
```

The container checks start real containers, so `pnpm test` needs Docker running and the runner image
built (start the runner once). Where Docker can't run, `CHAT_EXPLORER_DOCKER_TESTS=0` skips them;
coding fork containers set it.

The code is in packages that reach each other only along these lines, which `pnpm check:imports` enforces:

| Package            | Holds                                                                       | May import       |
| ------------------ | --------------------------------------------------------------------------- | ---------------- |
| `packages/shared`  | Protocol and chat types, markdown, speech blocks, config, the daemon client | nothing          |
| `packages/backend` | Store, API, dictation and speech, serves the web UI                         | shared           |
| `packages/runner`  | Claims forks and answers them with an engine in Docker                      | shared           |
| `packages/mcp`     | The plugin's MCP server and hooks                                           | shared           |
| `packages/cli`     | The `chat-explorer` command and the daemon around the backend               | all of the above |
| `packages/ui`      | The web UI                                                                  | shared           |

Writes from the web UI go through the outbox so they survive going offline; `pnpm check:offline-writes` enforces it. See [docs/offline-writes.md](docs/offline-writes.md). Coding agents start from [AGENTS.md](AGENTS.md).

If you linked `chat-explorer` before the split, from `packages/server`, link it again from `packages/cli` and run `chat-explorer service install` again, so the login service starts the new daemon entry.
