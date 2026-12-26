// Starts the egress proxy in its container: `node start-egress-proxy.mjs`. The options are JSON in
// the EGRESS_OPTIONS variable, which the runner sets when it starts the container.
import { startEgressProxy } from './egress-proxy.mjs';

await startEgressProxy(JSON.parse(process.env.EGRESS_OPTIONS));
