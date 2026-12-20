// How the runner process ends. Kept free of the package's other modules, so a test can run it in a
// process of its own.

export interface ShutdownOptions {
  // Lets the forks go cleanly: engines end their turns, and their leases are given back.
  stop: () => Promise<void>;
  // Ends every engine at once. Their leases expire, and the forks resume on the next runner.
  forceStop: () => void;
  exit: (code: number) => void;
  // A stop that waits on a backend or an engine that never answers must not keep the process
  // alive, or it outlives its daemon and keeps claiming forks.
  deadlineMs: number;
  log: (message: string) => void;
}

// The one way the runner ends, whatever asked for it. Asking again changes nothing: the deadline
// set by the first ask still holds.
export function shutdownOnce(options: ShutdownOptions) {
  let asked = false;
  return (reason: string) => {
    if (asked) return;
    asked = true;
    options.log(`Runner stopping: ${reason}`);
    const deadline = setTimeout(() => {
      options.log(`Runner: the stop took over ${options.deadlineMs / 1000} s, so it is forced.`);
      options.forceStop();
      options.exit(1);
    }, options.deadlineMs);
    options.stop().then(
      () => {
        clearTimeout(deadline);
        options.exit(0);
      },
      (error: unknown) => {
        clearTimeout(deadline);
        options.log(`Runner: the stop failed: ${error instanceof Error ? error.message : error}`);
        options.forceStop();
        options.exit(1);
      },
    );
  };
}

// The daemon starts the runner with a channel to itself. The system closes it when the daemon's
// process ends, however it ends, even killed outright, so the runner never outlives its daemon.
// Returns whether there is such a channel: a runner started by hand has none.
export function onDaemonGone(runnerProcess: NodeJS.Process, onGone: () => void) {
  if (!runnerProcess.channel) return false;
  // The channel alone must not keep the runner alive.
  runnerProcess.channel.unref();
  runnerProcess.once('disconnect', onGone);
  return true;
}
