# Let coding forks push and open pull requests on GitHub

A coding fork can clone a public repository without any credential. To push a branch and open a pull request, it needs one. This guide sets up a **GitHub App** for one repository, and optionally a **signing key** so the fork's commits show as Verified. Everything here is done by you, the owner. The App, the keys and the runner config are yours to create and edit; Claude doesn't create them for you.

How the changes then reach `main` is in [development-process.md](development-process.md).

## Why a GitHub App

- **Its key never enters a container.** The runner keeps the App's private key and signs in as the App itself. A container gets only an installation token, which GitHub ends after an hour. The runner writes a fresh one every 30 minutes, into the container's `/credentials` folder.
- **It does what a fork needs and no more.** It pushes branches over HTTPS and opens pull requests through GitHub's API, with `git` and `gh`. It has no permission to change workflows, so a fork can't weaken CI.
- **Its pull requests are its own.** They show the App as the author, so you can approve them. GitHub never lets an author approve their own pull request, so a token acting as you couldn't do this.
- **It merges only with your approval,** once the ruleset asks for one ([step 4](#4-require-your-approval-first)). The ruleset on `main`, in `.github/settings`, doesn't list the App as a bypass, so a merge then waits for CI and for you, whether the fork turned on auto-merge or calls the merge API itself.

## 1. Create the App

1. On GitHub: **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Fill it in:
   - **Name:** anything free on GitHub, such as `chat-explorer-forks`. Pull requests show it as their author.
   - **Homepage URL:** the repository's URL.
   - **Webhook:** untick **Active**.
   - **Repository permissions:**
     - **Contents:** Read and write. It pushes branches, and auto-merge needs it.
     - **Pull requests:** Read and write.
     - **Checks:** Read, and **Actions:** Read, so a fork can see CI's results.
     - **Workflows:** No access.
   - **Where can this GitHub App be installed?** Only on this account.
3. Create it, and note the **App ID** on its page.
4. **Generate a private key.** A `.pem` file downloads. Move it next to the runner's other secrets, readable by you only:

   ```sh
   mkdir -p ~/.chat-explorer/runner/secrets
   chmod 700 ~/.chat-explorer/runner/secrets
   mv ~/Downloads/<app name>.*.private-key.pem ~/.chat-explorer/runner/secrets/github-app.pem
   chmod 600 ~/.chat-explorer/runner/secrets/github-app.pem
   ```

5. **Install App** → your account → **Only select repositories** → the repository. The page you land on ends in `/installations/<number>`: that number is the **installation ID**. A token covers every repository the App is installed on, so keep it to this one.

## 2. Make a signing key (optional)

Without one, the fork's commits are unsigned. With one, git signs every commit and tag, and GitHub shows them as Verified.

1. Make a key of its own, never your personal SSH key. It has no passphrase, since nobody would be there to type one:

   ```sh
   ssh-keygen -t ed25519 -N '' -C 'chat-explorer forks signing' -f ~/.chat-explorer/runner/secrets/signing-key
   chmod 600 ~/.chat-explorer/runner/secrets/signing-key
   ```

2. On GitHub: **Settings → SSH and GPG keys → New SSH key**, with **Key type: Signing Key**, and the contents of `signing-key.pub`.
3. GitHub shows a commit as Verified only when its committer email belongs to the account the key is on. Set that name and email as `committer` below.

The key is copied into the container like the other credentials, so a fork can read it. A prompt-injected fork could then sign anything as you until you remove the key from GitHub.

## 3. Give them to the runner

Add them to `coding.credentials` in `~/.chat-explorer/runner/config.json`. Keep what's already there:

```json
{
  "coding": {
    "enabled": true,
    "credentials": [
      {
        "name": "chat-explorer push and PRs",
        "type": "github-app",
        "file": "~/.chat-explorer/runner/secrets/github-app.pem",
        "appId": 123456,
        "installationId": 7890123
      },
      {
        "name": "Commit signing",
        "type": "signing",
        "file": "~/.chat-explorer/runner/secrets/signing-key",
        "committer": { "name": "Your Name", "email": "you@example.com" }
      }
    ]
  }
}
```

- **Names:** a credential's `name` is only what the fork's settings show, so say what it gives a fork. The settings add the type, such as "GitHub App for github.com:443, api.github.com:443".
- **Hosts:** the App's credential reaches `github.com:443` and `api.github.com:443` unless you give `"hosts"`. A signing key reaches no host, so it has none.
- **The config file must be writable by you only.** The runner refuses a config that other users could change.

Then restart the daemon, so the runner reads the config again. Wait until no fork is answering first:

```sh
launchctl kickstart -k gui/$(id -u)/local.chat-explorer.daemon
```

The runner fetches the App's first token as it starts, then a fresh one every 30 minutes. If GitHub can't be reached, as when the Mac wakes before its network does, the runner tries again after 15 seconds, then waits longer each time, up to 5 minutes. A fork that starts without a usable token asks for one first, and waits up to 30 seconds. If GitHub refuses the token, or the key can't be read, the daemon's log says why, and a fork that uses the App fails with the same reason, until the config is fixed.

## 4. Require your approval first

Do this before any fork gets the App. Without it, a fork's pull request with auto-merge on would merge as soon as CI passes, and the App's token could also call the merge API directly. `.github/settings/rulesets/main.json` asks for 1 approval from a code owner, including approval of the most recent push. Apply it from `main`, if you haven't since it changed:

```sh
pnpm github:settings           # should show only what differs from GitHub
pnpm github:settings --apply
```

From then on, a pull request you open yourself needs your bypass to merge, since GitHub doesn't let you approve your own.

## 5. Give them to a fork

1. In the fork, open **Chat settings → This fork**. Coding must be on.
2. Under **Credentials**, tick **chat-explorer push and PRs**, and **Commit signing** if you made the key. A fork can use one of each.
3. Press **Restart container**. A credential reaches a container only when the container starts. The next message starts a fresh one, and the conversation continues.

## 6. Check it

Ask the fork to run these and report the output:

1. **The App works:** `gh api repos/<owner>/<repo> --jq .full_name` prints the repository's name.
2. **A pull request works:** commit something small on `fork/<fork id>/check`, push it over HTTPS, then:

   ```sh
   gh pr create --title "Check the App" --body "A check, to close." --base main
   gh pr merge --auto --merge
   ```

   The pull request shows the App as its author, with auto-merge on. With a signing key, its commit shows as Verified.
3. **It can't merge on its own:** `gh pr merge --merge` is refused until you approve.
4. **It can't change workflows:** a push that touches `.github/workflows` is refused.

Close the pull request afterwards and delete its branch.

## How forks use it

- **Push over HTTPS:** `git clone https://github.com/<owner>/<repo>.git`. git gets the token from a helper, and `gh` reads it too.
- **Push only branches named `fork/<fork id>/<topic>`,** and open pull requests with auto-merge on. Never merge or approve one: see `AGENTS.md`.

## Revoking it

- **The App:** on its page, delete its key under **Private keys**, or uninstall the App from the repository. Then remove its entry from the runner config, delete the `.pem` file, and restart the daemon. Tokens already given out end within the hour.
- **The signing key:** delete it under **Settings → SSH and GPG keys**. Commits it signed then show as unverified. Remove its entry from the runner config, delete the key files, and restart the daemon.
