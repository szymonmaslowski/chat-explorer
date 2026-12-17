// A runner stand-in: it watches its daemon as the runner does, and otherwise runs forever.
import { onDaemonGone } from '../../src/lifecycle.ts';

onDaemonGone(process, () => process.exit(0));
setInterval(() => {}, 1_000);
