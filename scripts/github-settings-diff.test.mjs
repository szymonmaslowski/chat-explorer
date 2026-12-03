import assert from 'node:assert/strict';
import { test } from 'node:test';
import { differences, formatLine, rulesetPlan } from './github-settings-diff.mjs';

const text = (lines) => lines.map((line) => formatLine(line));

// A ruleset as a file in .github/settings would hold it. Kept here rather than read from the real
// file, so a change to the repository's settings never needs a change to these tests.
const wantedMain = {
  name: 'main',
  target: 'branch',
  enforcement: 'active',
  conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
  bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'pull_request' }],
  rules: [
    { type: 'deletion' },
    { type: 'non_fast_forward' },
    {
      type: 'pull_request',
      parameters: {
        required_approving_review_count: 1,
        dismiss_stale_reviews_on_push: true,
        require_code_owner_review: true,
        require_last_push_approval: true,
        required_review_thread_resolution: true,
        allowed_merge_methods: ['merge'],
      },
    },
    {
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: false,
        required_status_checks: [{ context: 'checks', integration_id: 15368 }],
      },
    },
  ],
};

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
          required_approving_review_count: 1,
          dismiss_stale_reviews_on_push: true,
          require_code_owner_review: true,
          require_last_push_approval: true,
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
  assert.deepEqual(text(step.lines), [
    '~ rules[pull_request].parameters.allowed_merge_methods: ["merge","squash"] → ["merge"]',
  ]);
});

test('a rule GitHub has and the file lacks is removed', () => {
  const live = liveMain();
  live.rules.push({ type: 'update', parameters: { update_allows_fetch_and_merge: false } });
  const [step] = rulesetPlan([wantedMain], [live]);
  assert.equal(step.action, 'update');
  assert.deepEqual(text(step.lines), [
    '- rules[update].parameters.update_allows_fetch_and_merge: false',
  ]);
});

test('an extra bypass actor is removed', () => {
  const live = liveMain();
  live.bypass_actors.push({ actor_id: 99, actor_type: 'Integration', bypass_mode: 'always' });
  const [step] = rulesetPlan([wantedMain], [live]);
  assert.deepEqual(text(step.lines), ['- bypass_actors[Integration:99].bypass_mode: "always"']);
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
  assert.deepEqual(text(differences(wanted, live)), ['~ allow_squash_merge: true → false']);
});

test('a list of objects with no identity is compared at every depth, in any order', () => {
  assert.deepEqual(differences([{ key: { value: 1 } }], [{ key: { value: 1 } }]), []);
  assert.deepEqual(
    differences([{ a: 1 }, { b: { c: 2, d: 3 } }], [{ b: { d: 3, c: 2 } }, { a: 1 }]),
    [],
  );
  assert.deepEqual(text(differences([{ key: { value: 1 } }], [{ key: { value: 9 } }])), [
    '~ : [{"key":{"value":9}}] → [{"key":{"value":1}}]',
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
  const createLines = text(create.lines);
  assert.equal(create.action, 'create');
  assert.ok(createLines.includes('+ target: "branch"'));
  assert.ok(createLines.includes('+ bypass_actors[RepositoryRole:5].bypass_mode: "pull_request"'));
  assert.ok(createLines.includes('+ rules[deletion]'));
  assert.ok(
    createLines.includes('+ rules[pull_request].parameters.allowed_merge_methods: ["merge"]'),
  );
  assert.ok(
    createLines.includes(
      '+ rules[required_status_checks].parameters.required_status_checks[checks].integration_id: 15368',
    ),
  );
  assert.equal(remove.action, 'delete');
  assert.deepEqual(text(remove.lines), [
    '- enforcement: "active"',
    '- rules[update]',
    '- rules[deletion]',
  ]);
});

test('colours: an added line green, a removed one red, and a change old red and new green', () => {
  const paint = {
    red: (value) => `<red>${value}</red>`,
    green: (value) => `<green>${value}</green>`,
  };
  assert.equal(
    formatLine({ kind: 'add', path: 'rules[deletion]' }, paint),
    '<green>+ rules[deletion]</green>',
  );
  assert.equal(
    formatLine({ kind: 'remove', path: 'enforcement', value: 'active' }, paint),
    '<red>- enforcement: "active"</red>',
  );
  assert.equal(
    formatLine({ kind: 'change', path: 'allow_squash_merge', from: true, to: false }, paint),
    '~ allow_squash_merge: <red>true</red> → <green>false</green>',
  );
});

test("a field GitHub doesn't report is added, not changed from undefined", () => {
  assert.deepEqual(text(differences({ allow_auto_merge: true }, {})), ['+ allow_auto_merge: true']);
});
