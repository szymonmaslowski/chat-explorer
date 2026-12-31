import { join } from 'node:path';
import type { ClaudeEnginePaths } from './claude-engine.js';

// Where the engine keeps each fork's folders and the egress proxy's, under the runner's folder,
// with the uploads and workspaces from the daemon's config. The runner and the factory backfill,
// which reads the phases' sessions on the host, both find them here.
export const runnerEnginePaths = (paths: {
  runnerPath: string;
  filesPath: string;
  workspacesPath: string;
}): ClaudeEnginePaths => ({
  forksPath: join(paths.runnerPath, 'forks'),
  filesPath: paths.filesPath,
  workspacesPath: paths.workspacesPath,
  egressPath: join(paths.runnerPath, 'egress'),
});
