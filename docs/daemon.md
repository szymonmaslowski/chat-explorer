# Starting, upgrading and guarding the daemon

How the daemon starts, when a running one is replaced, how the login service keeps it up, and which requests it refuses. How the daemon and the runner work together is in [runner.md](runner.md).

## `chat-explorer start`

`ensureDaemon` (`packages/cli/src/daemon/control.ts`) asks `GET /api/health` on `127.0.0.1:<port>`, which answers `{ name: "chat-explorer", version, apiVersion, pid }`. Then:

| What answers                         | What happens                                                                             |
| ------------------------------------ | ---------------------------------------------------------------------------------------- |
| nothing                              | A daemon is started (see below), and `start` waits up to 5 s for it to answer.           |
| something other than chat-explorer   | It stops with an error that names the port and `CHAT_EXPLORER_PORT`.                     |
| a daemon of the same version         | It prints the URL and starts nothing.                                                    |
| an older daemon                      | `POST /api/shutdown`, a wait of up to 5 s for the port to free, then the new one starts. |
| a newer daemon, same `apiVersion`    | It uses that daemon.                                                                     |
| a newer daemon, another `apiVersion` | It stops: "chat-explorer was upgraded to <version>: restart this Claude session."        |

Only an older daemon is replaced. Each Claude Code session keeps the MCP server it started with until the session ends. If any difference in version replaced the daemon, a session from before an upgrade and one after it would keep replacing each other's. So a session never downgrades a daemon, and one that can't work with the newer daemon is told to restart.

`apiVersion` (`packages/shared/src/config.ts`) is the number of the contract between the daemon and the plugin's MCP server. A change that an older server can't follow must raise it.

Before it starts a daemon, `start` also checks that the tools port (`CHAT_EXPLORER_TOOLS_PORT`, the main port plus one by default) is free, and names the variable if it isn't.

Two sessions that run `start` at once can both find no daemon and both start one. There is no pidfile: binding the ports decides. A daemon that fails to bind either port gets `EADDRINUSE` and exits, and the `start`s then find the one that bound both answering. Since there are two ports, each daemon can win one and both exit; `start` then fails after its 5 s wait, and running it again starts one.

## Who starts it

- **The login service, if it is installed for this home and port** (`serviceRunsFor`, macOS only). `start` asks launchd to start it: `launchctl kickstart`, or `bootstrap` if the service was unloaded. A daemon started beside the service would hold the port, the service's own start would fail on the taken port, and the daemon left running would not be the one launchd restarts.
- **Otherwise,** `start` spawns `daemon/main.js` detached, with the port, the tools port and the home in its environment and its output appended to `daemon.log`.

## The login service

`chat-explorer service install` (macOS only) unloads an older service, stops a running daemon, writes `~/Library/LaunchAgents/local.chat-explorer.daemon.plist` and loads it. The service:

- runs the daemon when you log in, with the `PATH` of the shell that ran `install`, the home, the port, and the tools port when it isn't the default;
- sends the daemon's output to `daemon.log`;
- restarts it only after a non-zero exit (`KeepAlive` with `SuccessfulExit` false).

The daemon's exit codes decide whether launchd tries again:

| Exit | When                                                                              | launchd         |
| ---- | --------------------------------------------------------------------------------- | --------------- |
| 0    | After `POST /api/shutdown`.                                                       | leaves it alone |
| 0    | The main port is held by another chat-explorer daemon, so this one is not needed. | leaves it alone |
| 3    | The main port is held by another program.                                         | tries again     |
| 4    | The tools port is in use, by another program or by another chat-explorer daemon.  | tries again     |

The daemon binds the tools port first, and that port's handler exits with 4 at once, without asking whether a chat-explorer daemon holds it. So a daemon started while another one runs exits with 4, not 0, and launchd keeps trying again until the other one stops. Exit 0 for a running daemon is reached only when the main port fails first.

## What the daemon refuses

- **It listens on `127.0.0.1` only,** on the main port and on the tools port. Build every address from `127.0.0.1`, never `localhost`: Node's `fetch` can resolve `localhost` to `::1` first, and the daemon doesn't listen there.
- **Requests for another host.** `guardLocalRequests` (`packages/backend/src/api/guard.ts`) answers 403 to a request whose `Host` is not `127.0.0.1:<port>`, `localhost:<port>` or the host of `publicUrl`. That stops DNS rebinding.
- **Changes from another website.** A request that changes something (anything but `GET`, `HEAD` and `OPTIONS`) with an `Origin` outside those hosts gets 403.
- **Containers.** They reach only the tools port, through the egress proxy. `host.docker.internal` is never an allowed host on the main port.

## Warnings

`node:sqlite` prints an `ExperimentalWarning`. `packages/shared/src/suppress-warnings.ts` filters it, and must be imported before anything that loads `node:sqlite`, so the CLI's output stays clean.
