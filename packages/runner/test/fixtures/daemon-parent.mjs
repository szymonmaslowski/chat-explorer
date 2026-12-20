// A daemon stand-in: starts the runner stand-in with a channel, as the daemon does, prints its pid,
// and is then killed outright.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const child = spawn(
  process.execPath,
  [fileURLToPath(new URL('./daemon-child.mjs', import.meta.url))],
  { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
);
child.once('spawn', () => {
  console.log(child.pid);
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), 300);
});
