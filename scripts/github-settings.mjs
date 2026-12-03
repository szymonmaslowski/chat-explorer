// Makes the repository's settings and rulesets on GitHub match the files in .github/settings.
//   node scripts/github-settings.mjs          shows what differs, and exits 1 if anything does
//   node scripts/github-settings.mjs --apply  changes GitHub to match the files
// The files are the whole list of rulesets: one GitHub has and no file names gets deleted.
// It needs an admin token: GITHUB_TOKEN, or the GitHub CLI's login. Only the owner runs it, never a
// workflow, so no workflow ever holds the power to loosen main's protection.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { differences, rulesetPlan } from './github-settings-diff.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const settingsPath = join(root, '.github', 'settings');
const apply = process.argv.includes('--apply');

function repositoryName() {
  const url = execFileSync('git', ['remote', 'get-url', 'origin'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  const match = url.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
  if (!match) throw new Error(`origin is not a GitHub repository: ${url}`);
  return match[1];
}

function token() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
  } catch {
    throw new Error('No token: set GITHUB_TOKEN, or log in with `gh auth login`.');
  }
}

const authorisation = `Bearer ${token()}`;
const repository = repositoryName();

async function github(method, path, body) {
  const response = await fetch(`https://api.github.com/repos/${repository}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: authorisation,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  }
  return response.status === 204 ? undefined : response.json();
}

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const wantedRepository = readJson(join(settingsPath, 'repository.json'));
const rulesetsPath = join(settingsPath, 'rulesets');
const wantedRulesets = readdirSync(rulesetsPath)
  .filter((file) => file.endsWith('.json'))
  .map((file) => readJson(join(rulesetsPath, file)));

const liveRepository = await github('GET', '');
const repositoryLines = differences(wantedRepository, liveRepository);

// The list leaves out the rules, so each ruleset is read on its own. Rulesets an organisation
// owns appear only with includes_parents, which stays off: this script never touches them.
const liveSummaries = await github('GET', '/rulesets');
const liveRulesets = await Promise.all(
  liveSummaries.map((summary) => github('GET', `/rulesets/${summary.id}`)),
);
const steps = rulesetPlan(wantedRulesets, liveRulesets);

if (!repositoryLines.length && !steps.length) {
  console.log(`${repository}: GitHub matches .github/settings.`);
  process.exit(0);
}

console.log(`${repository}:`);
if (repositoryLines.length) {
  console.log('  repository settings');
  for (const line of repositoryLines) console.log(`    ${line}`);
}
for (const step of steps) {
  console.log(`  ruleset "${step.name}": ${step.action}`);
  for (const line of step.lines ?? []) console.log(`    ${line}`);
}

if (!apply) {
  console.log('\nNothing changed. Run with --apply to make GitHub match the files.');
  process.exit(1);
}

if (repositoryLines.length) await github('PATCH', '', wantedRepository);
for (const step of steps) {
  if (step.action === 'create') await github('POST', '/rulesets', step.ruleset);
  if (step.action === 'update') await github('PUT', `/rulesets/${step.id}`, step.ruleset);
  if (step.action === 'delete') await github('DELETE', `/rulesets/${step.id}`);
}
console.log('\nApplied.');
