import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { differences, rulesetPlan } from './github-settings-diff.mjs';

const wantedMain = JSON.parse(
  readFileSync(new URL('../.github/settings/rulesets/main.json', import.meta.url), 'utf8'),
);

// Shaped like GitHub's answer to GET /repos/{owner}/{repo}/rulesets/{id}: extra fields, defaults
// the file leaves out, and lists in another order.
function liveMain() {
  return {
    id: 42,
    name: 'main',
    target: 'branch',
    source_type: 'Repository',
    source: 'szymonmaslowski/chat-explorer',
    enforcement: 'active',
    node_id: 'RRS_1',
    _links: { self: { href: 'https://api.github.com/…' } },
    conditions: { ref_name: { exclude: [], include: ['~DEFAULT_BRANCH'] } },
    bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'pull_request' }],
    rules: [
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: false,
          do_not_enforce_on_create: false,
          required_status_checks: [{ context: 'checks', integration_id: 15368 }],
        },
      },
      { type: 'non_fast_forward' },
      {
        type: 'pull_request',
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: true,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_review_thread_resolution: true,
          allowed_merge_methods: ['merge'],
          required_reviewers: [],
        },
      },
      { type: 'deletion' },
    ],
    created_at: '2026-11-25T10:00:00Z',
  };
}

test('a live ruleset with extra fields and another order matches its file', () => {
  assert.deepEqual(rulesetPlan([wantedMain], [liveMain()]), []);
});

test('a changed parameter is an update that names the field', () => {
  const live = liveMain();
  live.rules.find((rule) => rule.type === 'pull_request').parameters.allowed_merge_methods = [
    'merge',
    'squash',
  ];
  const [step] = rulesetPlan([wantedMain], [live]);
  assert.equal(step.action, 'update');
  assert.equal(step.id, 42);
  assert.deepEqual(step.lines, [
    'rules[pull_request].parameters.allowed_merge_methods: ["merge","squash"] → ["merge"]',
  ]);
});

test('a rule GitHub has and the file lacks is removed', () => {
  const live = liveMain();
  live.rules.push({ type: 'update', parameters: { update_allows_fetch_and_merge: false } });
  const [step] = rulesetPlan([wantedMain], [live]);
  assert.equal(step.action, 'update');
  assert.deepEqual(step.lines, ['rules[update]: present → removed']);
});

test('an extra bypass actor is removed', () => {
  const live = liveMain();
  live.bypass_actors.push({ actor_id: 99, actor_type: 'Integration', bypass_mode: 'always' });
  const [step] = rulesetPlan([wantedMain], [live]);
  assert.deepEqual(step.lines, ['bypass_actors[Integration:99]: present → removed']);
});

test('a missing ruleset is created, and one no file names is deleted unless an organisation owns it', () => {
  const stray = { id: 7, name: 'old', source_type: 'Repository' };
  const organisations = { id: 8, name: 'org-wide', source_type: 'Organization' };
  assert.deepEqual(
    rulesetPlan([wantedMain], [stray, organisations]).map(({ action, name }) => [action, name]),
    [
      ['create', 'main'],
      ['delete', 'old'],
    ],
  );
});

test('repository settings compare only the fields the file names', () => {
  const wanted = { allow_squash_merge: false, delete_branch_on_merge: true };
  const live = { name: 'chat-explorer', allow_squash_merge: true, delete_branch_on_merge: true };
  assert.deepEqual(differences(wanted, live), ['allow_squash_merge: true → false']);
});

test('a list of objects with no identity is compared at every depth, in any order', () => {
  assert.deepEqual(differences([{ key: { value: 1 } }], [{ key: { value: 1 } }]), []);
  assert.deepEqual(
    differences([{ a: 1 }, { b: { c: 2, d: 3 } }], [{ b: { d: 3, c: 2 } }, { a: 1 }]),
    [],
  );
  assert.deepEqual(differences([{ key: { value: 1 } }], [{ key: { value: 9 } }]), [
    ': [{"key":{"value":9}}] → [{"key":{"value":1}}]',
  ]);
});

test('a create lists every setting of the new ruleset, and a delete every setting it removes', () => {
  const old = {
    id: 7,
    name: 'Main Protection',
    source_type: 'Repository',
    node_id: 'RRS_7',
    enforcement: 'active',
    rules: [{ type: 'update' }, { type: 'deletion' }],
  };
  const [create, remove] = rulesetPlan([wantedMain], [old]);
  assert.equal(create.action, 'create');
  assert.ok(create.lines.includes('target: "branch"'));
  assert.ok(create.lines.includes('bypass_actors[RepositoryRole:5].bypass_mode: "pull_request"'));
  assert.ok(create.lines.includes('rules[deletion]'));
  assert.ok(
    create.lines.includes('rules[pull_request].parameters.allowed_merge_methods: ["merge"]'),
  );
  assert.ok(
    create.lines.includes(
      'rules[required_status_checks].parameters.required_status_checks[checks].integration_id: 15368',
    ),
  );
  assert.equal(remove.action, 'delete');
  assert.deepEqual(remove.lines, ['enforcement: "active"', 'rules[update]', 'rules[deletion]']);
});
