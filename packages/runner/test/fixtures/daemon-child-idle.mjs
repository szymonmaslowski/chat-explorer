// A runner stand-in with nothing left to do: only the watch on its daemon's channel remains, which
// must not keep it alive.
import { onDaemonGone } from '../../src/lifecycle.ts';

onDaemonGone(process, () => process.exit(3));
