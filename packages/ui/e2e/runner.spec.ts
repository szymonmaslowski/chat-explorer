import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type APIRequestContext } from '@playwright/test';
import { test } from './helpers';

// Plays a runner against the daemon's runner API, with the machine token the daemon made.
function fakeRunner(request: APIRequestContext) {
  const token = readFileSync(
    join(tmpdir(), 'chat-explorer-e2e', 'runner', 'machine-token'),
    'utf8',
  ).trim();
  const call = async (path: string, data: object) =>
    (
      await request.post(`/api/runner/${path}`, {
        data,
        headers: { authorization: `Bearer ${token}` },
      })
    ).json();
  return { call };
}

test('shows what the runner does in a fork, its usage, and stops it on request', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Research caching' } })
  ).json();
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  const fork = `forks/${lease.forkId}`;
  const { messages } = await runner.call(`${fork}/input`, { leaseId: lease.leaseId });
  await runner.call(`${fork}/turn/start`, { leaseId: lease.leaseId });
  for (const text of ['Searching the web for "caching"', 'Reading report.pdf']) {
    await runner.call(`${fork}/activity`, {
      leaseId: lease.leaseId,
      afterMessageId: messages[0].id,
      kind: 'tool',
      text,
    });
  }
  await runner.call(`${fork}/usage`, {
    leaseId: lease.leaseId,
    model: 'claude-sonnet-5-5',
    contextTokens: 84_000,
    contextWindow: 1_000_000,
  });

  await page.goto(`/e/${explorationId}`);
  const status = page.locator('.exploration-header .status');
  await expect(status).toHaveText('working');
  // The dot of a working fork pulses in the warning colour.
  const warning = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.background = 'var(--warning)';
    document.body.append(probe);
    const colour = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return colour;
  });
  const dot = status.locator('.dot');
  await expect(dot).toHaveCSS('background-color', warning);
  await expect(dot).toHaveCSS('animation-name', /pulse/);
  const activity = page.locator('.step-transcript');
  await expect(activity).toContainText('Working · 2 steps');
  // The newest step also shows how long it has run.
  await expect(activity.locator('li')).toHaveText([
    'Searching the web for "caching"',
    /^Reading report\.pdf · started \d+s ago$/,
  ]);
  await page.getByRole('button', { name: 'Chat settings' }).click();
  const forkSettings = page.getByRole('region', { name: 'This fork' });
  await expect(forkSettings).toContainText('Last turn: claude-sonnet-5-5');
  await expect(forkSettings).toContainText('Context: 84,000 tokens of 1,000,000 (8%)');
  await page.getByRole('button', { name: 'Chat settings' }).click();

  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  const input = await runner.call(`${fork}/input`, {
    leaseId: lease.leaseId,
    after: messages[0].id,
    waitMs: 5_000,
  });
  expect(input.stop).toBe(true);
  await runner.call(`${fork}/stopped`, { leaseId: lease.leaseId, upToMessageId: messages[0].id });
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(activity).toContainText('Worked');
  await expect(activity.locator('li')).toHaveCount(0);
  await expect(status).toHaveText('done');

  // A finished attempt's steps load when it is opened, after a fresh load of the chat.
  await page.reload();
  await expect(activity).toContainText('Worked · 2 steps');
  await activity.getByRole('button').click();
  // A finished turn has no running step, so no step shows a time.
  await expect(activity.locator('li')).toHaveText([
    'Searching the web for "caching"',
    'Reading report.pdf',
  ]);
  // The conversation numbers a turn's steps.
  await expect(activity.locator('ol')).toHaveCSS('list-style-type', 'decimal');

  // The map is about the whole chat, where one fork's state would mislead.
  await page.goto(`/e/${explorationId}/map`);
  await expect(page.locator('.fork-box')).toHaveCount(1);
  await expect(status).toHaveCount(0);
});

test('shows the steps after a mid-turn answer, or a fork made at it, in a new section below it', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Build it' } })
  ).json();
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  const fork = `forks/${lease.forkId}`;
  const { messages } = await runner.call(`${fork}/input`, { leaseId: lease.leaseId });
  await runner.call(`${fork}/turn/start`, { leaseId: lease.leaseId });
  const step = (text: string) =>
    runner.call(`${fork}/activity`, {
      leaseId: lease.leaseId,
      afterMessageId: messages[0].id,
      kind: 'tool',
      text,
    });
  await step('Cloning the repo');
  const answer = await runner.call(`${fork}/answer`, {
    leaseId: lease.leaseId,
    content: 'Started: cloned.',
    seenUpTo: messages[0].id,
  });
  await step('Editing the backend');
  await step('Running the tests');
  await request.post(`/api/messages/${answer.id}/fork`, { data: {} });
  await step('Writing the docs');

  await page.goto(`/e/${explorationId}`);
  const groups = page.locator('.step-transcript');
  await expect(groups).toHaveCount(3);
  await expect(groups.nth(0)).toContainText('Worked');
  await expect(groups.nth(0)).toContainText('1 step');
  await expect(groups.nth(1)).toContainText('Worked');
  await expect(groups.nth(2)).toContainText('Working · 1 step');
  await groups.nth(1).getByRole('button').click();
  await expect(groups.nth(1).locator('li')).toHaveText([
    'Editing the backend',
    'Running the tests',
  ]);
  const order = await page.locator('.step-transcript, .message, .reply-fork').evaluateAll((nodes) =>
    nodes.map((node) => {
      if (node.classList.contains('step-transcript')) return 'steps';
      if (node.classList.contains('reply-fork')) return 'fork';
      return node.textContent?.includes('Started: cloned.') ? 'answer' : 'question';
    }),
  );
  expect(order).toEqual(['question', 'steps', 'answer', 'steps', 'fork', 'steps']);
});

test('opens a step to what its tool call returned, once the result comes', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Run the tests' } })
  ).json();
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  const fork = `forks/${lease.forkId}`;
  const { messages } = await runner.call(`${fork}/input`, { leaseId: lease.leaseId });
  await runner.call(`${fork}/turn/start`, { leaseId: lease.leaseId });
  const step = await runner.call(`${fork}/activity`, {
    leaseId: lease.leaseId,
    afterMessageId: messages[0].id,
    kind: 'tool',
    text: 'Running pnpm test',
  });
  await page.goto(`/e/${explorationId}`);
  const steps = page.locator('.step-transcript');
  await expect(steps.locator('li')).toHaveText([/^Running pnpm test/]);

  await runner.call(`${fork}/activity/${step.id}/result`, {
    leaseId: lease.leaseId,
    text: 'Tests 12 passed',
  });
  await steps.getByRole('button', { name: 'Running pnpm test' }).click();

  await expect(steps.locator('.result')).toHaveText('Tests 12 passed');
});

test('opens and closes a step from the keyboard, saying whether it is open', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Run the tests' } })
  ).json();
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  const fork = `forks/${lease.forkId}`;
  const { messages } = await runner.call(`${fork}/input`, { leaseId: lease.leaseId });
  await runner.call(`${fork}/turn/start`, { leaseId: lease.leaseId });
  const step = await runner.call(`${fork}/activity`, {
    leaseId: lease.leaseId,
    afterMessageId: messages[0].id,
    kind: 'tool',
    text: 'Running pnpm test',
  });
  await runner.call(`${fork}/activity/${step.id}/result`, {
    leaseId: lease.leaseId,
    text: 'Tests 12 passed',
  });
  await page.goto(`/e/${explorationId}`);
  const toggle = page
    .locator('.step-transcript')
    .getByRole('button', { name: 'Running pnpm test' });
  await expect(toggle).toHaveCSS('cursor', 'pointer');

  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.step-transcript .result')).toHaveText('Tests 12 passed');
  await page.keyboard.press('Space');

  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('.step-transcript .result')).toHaveCount(0);
});

test('offers Retry on a fork whose runner failed too often', async ({ page, request }) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Fail please' } })
  ).json();
  const runner = fakeRunner(request);
  for (let attempt = 0; attempt < 3; attempt++) {
    const { lease } = await runner.call('claim', {
      runnerId: 'e2e-runner',
      explorationId,
      waitMs: 5_000,
    });
    await runner.call(`forks/${lease.forkId}/fail`, {
      leaseId: lease.leaseId,
      reason: 'Docker is not running.',
    });
  }
  await page.goto(`/e/${explorationId}`);
  const alert = page.getByRole('alert').filter({ hasText: 'Claude could not answer' });
  await expect(alert).toContainText('Docker is not running.');
  await alert.getByRole('button', { name: 'Retry' }).click();
  await expect(alert).toHaveCount(0);
});

test('says before sending when a coding fork would wait for memory, and while it waits', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Build the app' } })
  ).json();
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  await request.patch(`/api/forks/${lease.forkId}/coding`, { data: { coding: true } });
  const gigabyte = 1024 ** 3;
  const capacity = {
    memory: '6656m',
    availableBytes: Math.round(0.8 * gigabyte),
    neededBytes: 2.5 * gigabyte,
    forkIds: ['fork_0therf0rk'],
  };
  await runner.call('capacity', { capacity });

  await page.goto(`/e/${explorationId}`);
  const hint = page.locator('.coding-room');
  await expect(hint).toHaveText(
    "Docker is low on memory: 0.8 GB free, and a coding fork needs 2.5 GB to start. A message sent now waits until there's room.",
  );

  const fork = `forks/${lease.forkId}`;
  const reason = 'Docker has 0.8 GB of memory free, and a coding fork needs 2.5 GB free to start.';
  await runner.call(`${fork}/waiting-memory`, { leaseId: lease.leaseId, reason });
  await expect(page.locator('.run-status')).toContainText(
    `Waiting for memory: ${reason} It starts once Docker has room.`,
  );
  await expect(page.locator('.exploration-header .status')).toHaveText('waiting for memory');
  await expect(hint).toHaveCount(0);

  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect
    .poll(async () => (await runner.call(`${fork}/heartbeat`, { leaseId: lease.leaseId })).stop)
    .toBe(true);
  await runner.call(`${fork}/stopped`, { leaseId: lease.leaseId, upToMessageId: null });
  await expect(page.locator('.run-status')).toHaveCount(0);
  await runner.call('capacity', { capacity: null });
});

test("offers a coding fork the runner's credentials and hosts, and restarts its container", async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Push the fix' } })
  ).json();
  const runner = fakeRunner(request);
  await runner.call('capabilities', {
    capabilities: {
      coding: true,
      codingOff: null,
      allowedHosts: ['registry.npmjs.org:443', '*.githubusercontent.com:443'],
      privateHosts: [],
      credentials: [
        { name: 'GitHub token', type: 'token', hosts: ['github.com:443', 'api.github.com:443'] },
        { name: 'Forks App', type: 'github-app', hosts: ['github.com:443', 'api.github.com:443'] },
        { name: 'Signing', type: 'signing', hosts: [] },
      ],
      limits: { memory: '6656m', cpus: null, processes: 512, workspaceLimitGb: 10 },
      configHash: 'abc',
    },
  });
  const { forks } = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const forkId = forks[0].id;
  await request.patch(`/api/forks/${forkId}/coding`, { data: { coding: true } });
  const network = async () =>
    (await (await request.get(`/api/explorations/${explorationId}`)).json()).forks[0].network;

  await page.goto(`/e/${explorationId}`);
  await page.getByRole('button', { name: 'Chat settings' }).click();
  const forkSettings = page.getByRole('region', { name: 'This fork' });
  await expect(forkSettings).toContainText(
    'This runner allows registry.npmjs.org:443, *.githubusercontent.com:443.',
  );
  await expect(forkSettings.getByLabel('GitHub not allowed by this runner')).toBeVisible();
  await expect(forkSettings.getByLabel('npm', { exact: true })).toBeVisible();
  await forkSettings.getByLabel(/Other allowed hosts/).fill('github.com:443');
  await expect(forkSettings.getByRole('alert')).toHaveText(
    'Not allowed by this runner, unless it keeps them hidden: github.com:443',
  );

  await expect(forkSettings).toContainText(
    'Forks App (GitHub App for github.com:443, api.github.com:443)',
  );
  await expect(forkSettings).toContainText('Signing (commit signing key)');
  await forkSettings.getByRole('checkbox', { name: /GitHub token/ }).check();
  await expect.poll(network).toMatchObject({ credentials: ['GitHub token'] });
  await expect(forkSettings.getByRole('note')).toContainText(
    'Claude can read these credentials and use them anywhere on their hosts',
  );
  await forkSettings.getByLabel("A hidden credential's name").fill('Home git');
  await forkSettings.getByRole('button', { name: 'Add' }).click();
  await expect.poll(network).toMatchObject({ credentials: ['GitHub token', 'Home git'] });
  await expect(forkSettings).toContainText('Home git (kept hidden by the runner)');

  await forkSettings.getByRole('button', { name: 'Restart container' }).click();
  await expect(forkSettings.getByRole('status')).toHaveText(
    'No container is running. Your next message starts a fresh one.',
  );
});

test('restarts the container of a fork with coding off, while its runner holds one', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Research caching' } })
  ).json();
  const runner = fakeRunner(request);
  await page.goto(`/e/${explorationId}`);
  await page.getByRole('button', { name: 'Chat settings' }).click();
  const forkSettings = page.getByRole('region', { name: 'This fork' });
  const restart = forkSettings.getByRole('button', { name: 'Restart container' });
  await restart.click();
  await expect(forkSettings.getByRole('status')).toContainText('No container is running.');

  await runner.call('claim', { runnerId: 'e2e-runner', explorationId, waitMs: 5_000 });
  await restart.click();
  await expect(forkSettings.getByRole('status')).toContainText('closes once no answer is running');
});

test("shows a comment another fork's agent drafted, and its correction live", async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Research caching' } })
  ).json();
  const runner = fakeRunner(request);
  // A fork that only waits to start a new one is claimed empty: the claim creates the new fork,
  // and the next claim takes it, as the runner's loop does.
  const claim = async () => {
    let lease = null;
    for (let attempt = 0; attempt < 3 && !lease; attempt += 1) {
      ({ lease } = await runner.call('claim', {
        runnerId: 'e2e-runner',
        explorationId,
        waitMs: 5_000,
      }));
    }
    const { messages } = await runner.call(`forks/${lease.forkId}/input`, {
      leaseId: lease.leaseId,
    });
    return { lease, messages };
  };
  const main = await claim();
  const mainForkId = main.lease.forkId;
  const mainFork = `forks/${mainForkId}`;
  await runner.call(`${mainFork}/turn/start`, { leaseId: main.lease.leaseId });
  await runner.call(`${mainFork}/answer`, {
    leaseId: main.lease.leaseId,
    content: 'Use Redis.',
    seenUpTo: main.messages.at(-1).id,
  });
  await runner.call(`${mainFork}/turn/finish`, {
    leaseId: main.lease.leaseId,
    upToMessageId: main.messages.at(-1).id,
  });
  await runner.call(`${mainFork}/release`, { leaseId: main.lease.leaseId });
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: mainForkId, globalMessage: 'Side topic', newFork: true },
  });
  const side = await claim();
  expect(side.lease.forkId).not.toBe(mainForkId);

  const draftComment = async (toolArguments: Record<string, string>) => {
    const response = await request.post('/api/tools/mcp', {
      headers: {
        authorization: `Bearer ${side.lease.toolsToken}`,
        accept: 'application/json, text/event-stream',
      },
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'draft_comment', arguments: toolArguments },
      },
    });
    const { result } = await response.json();
    expect(result.isError).toBeFalsy();
    return JSON.parse(result.content[0].text);
  };
  const { commentId } = await draftComment({
    forkId: mainForkId,
    text: 'From the side fork: compare with Memcached.',
  });

  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  // Drafts starting with "Marker:" only show the test that the page has caught up; see below.
  const card = page.locator('.comment-card.draft').filter({ hasNotText: 'Marker:' });
  await expect(card).toContainText('From the side fork: compare with Memcached.');
  const draftedBy = card.locator('.drafted-by');
  await expect(draftedBy).toContainText('Drafted by the fork:');
  // The fork that drafted it shows as a chip: its id and title, linking to it with no domain.
  const chip = draftedBy.locator('a.ref-chip');
  await expect(chip.locator('.ref-title')).toHaveText('Side topic');
  await expect(chip.locator('.ref-id')).toHaveText(side.lease.forkId);
  await expect(chip).toHaveAttribute('href', `/e/${explorationId}/f/${side.lease.forkId}`);
  await expect(draftedBy.locator('code')).toHaveText(commentId);
  await draftedBy.getByRole('button', { name: 'Copy ID' }).click();
  await expect(draftedBy.getByRole('button', { name: 'Copied' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(commentId);

  // The fork corrects its draft by id: the open page shows the new text in the same card.
  await draftComment({ forkId: mainForkId, commentId, text: 'Compare with Valkey instead.' });
  await expect(card).toContainText('Compare with Valkey instead.');
  await expect(card).not.toContainText('Memcached');
  await expect(page.locator('.comment-card.draft')).toHaveCount(1);
  await expect(draftedBy.locator('code')).toHaveText(commentId);

  // A correction that arrives while the user edits leaves their editor alone, and the last write
  // wins: Save keeps the user's words, Cancel shows the fork's.
  const savedBody = async () => {
    const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
    return snapshot.comments.find((comment: { id: string }) => comment.id === commentId).body;
  };
  // The page gets changes in the order they're made, so once it shows a draft made after the
  // correction, it has the correction too.
  const correctWhileEditing = async (text: string) => {
    await draftComment({ forkId: mainForkId, commentId, text });
    expect(await savedBody()).toBe(text);
    await draftComment({ forkId: mainForkId, text: `Marker: after ${text}` });
    await expect(page.getByText(`Marker: after ${text}`)).toBeVisible();
  };
  const editor = card.locator('textarea');
  await card.getByRole('button', { name: 'Edit' }).click();
  await editor.fill('My own words.');
  await correctWhileEditing('Compare with Dragonfly.');
  await expect(editor).toHaveValue('My own words.');
  await card.getByRole('button', { name: 'Save' }).click();
  await expect.poll(savedBody).toBe('My own words.');
  await expect(card).toContainText('My own words.');

  await card.getByRole('button', { name: 'Edit' }).click();
  await editor.fill('Second thoughts.');
  await correctWhileEditing('Compare with KeyDB.');
  await expect(editor).toHaveValue('Second thoughts.');
  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(card).toContainText('Compare with KeyDB.');
  expect(await savedBody()).toBe('Compare with KeyDB.');
});

test("shows a runner fork's newest step and how long ago it started, live, until it answers", async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Wait for the PR checks' } })
  ).json();
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  const fork = `forks/${lease.forkId}`;
  const { messages } = await runner.call(`${fork}/input`, { leaseId: lease.leaseId });
  await runner.call(`${fork}/turn/start`, { leaseId: lease.leaseId });
  await runner.call(`${fork}/activity`, {
    leaseId: lease.leaseId,
    afterMessageId: messages[0].id,
    kind: 'tool',
    text: 'Running gh pr view 110 --json statusCheckRollup',
  });

  await page.goto(`/e/${explorationId}`);
  const current = page.locator('.step-transcript .current-step');
  await expect(current.locator('.current-text')).toHaveText(
    'Running gh pr view 110 --json statusCheckRollup',
  );
  const time = current.locator('.current-time');
  await expect(time).toHaveText(/^\s*· started \d+s ago$/);
  const first = await time.innerText();
  await expect(time).not.toHaveText(first, { timeout: 3_000 });

  await runner.call(`${fork}/answer`, {
    leaseId: lease.leaseId,
    content: 'The checks passed.',
    seenUpTo: messages[0].id,
  });
  // No step runs once the answer is out, though the turn is still open.
  await expect(page.getByText('The checks passed.')).toBeVisible();
  await expect(current).toHaveCount(0);
  await expect(page.locator('.step-transcript')).toContainText('Working · 1 step');
  await runner.call(`${fork}/turn/finish`, {
    leaseId: lease.leaseId,
    upToMessageId: messages[0].id,
  });
  // The run stays working while the daemon asks for the fork's Brief; it is done once released.
  await runner.call(`${fork}/release`, { leaseId: lease.leaseId });
  await expect(current).toHaveCount(0);
});

test("times a turn's first step by this device's clock when the clocks differ", async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Wait for the PR checks' } })
  ).json();
  // This device's clock runs 20 s ahead of the daemon's.
  await page.clock.install({ time: Date.now() + 20_000 });
  await page.goto(`/e/${explorationId}`);
  await expect(page.getByText('Wait for the PR checks')).toBeVisible();

  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  const fork = `forks/${lease.forkId}`;
  const { messages } = await runner.call(`${fork}/input`, { leaseId: lease.leaseId });
  await runner.call(`${fork}/turn/start`, { leaseId: lease.leaseId });
  await runner.call(`${fork}/activity`, {
    leaseId: lease.leaseId,
    afterMessageId: messages[0].id,
    kind: 'tool',
    text: 'Running gh pr view 110 --json statusCheckRollup',
  });

  const time = page.locator('.step-transcript .current-step .current-time');
  await expect(time).toHaveText(/^\s*· started [0-5]s ago$/);
  await runner.call(`${fork}/release`, { leaseId: lease.leaseId });
});
