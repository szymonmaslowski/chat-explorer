import { expect } from '@playwright/test';
import {
  answeredChat,
  attachFakeSession,
  deliverAndAnswer,
  detachFakeSession,
  test,
  showThread,
} from './helpers';
import { fakeRunner } from './coordinator-helpers';
import { checkEveryMs, seenAfterMs } from '../src/lib/read-timing';

const header = '.exploration-header';

test("switches a fork's page between its Brief and its thread", async ({ page, request }) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}?view=brief`);
  const toggle = (name: string) => page.locator(header).getByRole('button', { name });
  await expect(toggle('Show the Thread')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Brief' })).toContainText('No brief yet.');
  // The thread's parts, and the fork's own actions, belong to the Thread.
  await expect(page.getByPlaceholder('Reply to Claude')).toHaveCount(0);
  await expect(page.getByText('Caching keeps a copy of a response nearby.')).toHaveCount(0);
  await expect(page.locator(header).getByTitle('Mark this fork unread')).toHaveCount(0);
  await expect(page.locator(`${header} .fork-id code`)).toBeVisible();

  await toggle('Show the Thread').click();
  await expect(page).toHaveURL(/[?&]view=thread/);
  await expect(page.getByText('Caching keeps a copy of a response nearby.')).toBeVisible();
  await expect(page.getByPlaceholder('Reply to Claude')).toBeVisible();
  await expect(page.locator(header).getByTitle('Mark this fork unread')).toBeVisible();

  // The toggle sits right before scrolling to the bottom.
  const order = await page
    .locator(`${header} .id-row button`)
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute('aria-label') ?? button.getAttribute('title')),
    );
  expect(order.indexOf('Show the Brief') + 1).toBe(
    order.indexOf('Scroll to the bottom of the fork'),
  );
  await toggle('Show the Brief').click();
  await expect(page).toHaveURL(/[?&]view=brief/);
  await expect(page.getByRole('region', { name: 'Brief' })).toBeVisible();
});

test("shows the Brief from the agent's reply, and the next one as it arrives", async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Explain caching' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(
    request,
    explorationId,
    'A copy kept nearby.\n\n<brief>\nExplains caching to a beginner.\n</brief>',
  );
  await page.goto(`/e/${explorationId}?view=brief`);
  const brief = page.getByRole('region', { name: 'Brief' });
  await expect(brief).toContainText('Explains caching to a beginner.');

  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: (await mainForkId(request, explorationId))!, globalMessage: 'And Redis?' },
  });
  await deliverAndAnswer(
    request,
    explorationId,
    'Redis is one.\n\n<brief>\nExplains caching, now with Redis.\n</brief>',
  );
  await expect(brief).toContainText('Explains caching, now with Redis.');
  await detachFakeSession(request);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('keeps the toggle with the ID and the actions on the row under the name', async ({
    page,
    request,
  }) => {
    const explorationId = await answeredChat(request);
    await page.goto(`/e/${explorationId}?view=thread`);
    const title = page.locator(`${header} .title`);
    const toggle = page.locator(header).getByRole('button', { name: 'Show the Brief' });
    const id = page.locator(`${header} .fork-id`);
    const actions = page.locator(header).getByRole('button', { name: 'Fork actions' });
    const box = async (item: typeof title) => (await item.boundingBox())!;
    const titleBox = await box(title);
    const toggleBox = await box(toggle);
    const idBox = await box(id);
    const actionsBox = await box(actions);
    expect(idBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height - 1);
    expect(toggleBox.x + toggleBox.width).toBeLessThanOrEqual(390);
    expect(
      Math.abs(toggleBox.y + toggleBox.height / 2 - (idBox.y + idBox.height / 2)),
    ).toBeLessThan(toggleBox.height);
    expect(
      Math.abs(actionsBox.y + actionsBox.height / 2 - (idBox.y + idBox.height / 2)),
    ).toBeLessThan(actionsBox.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });
});

async function mainForkId(request: Parameters<typeof answeredChat>[0], explorationId: string) {
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  return snapshot.forks.find((fork: { parentForkId: string | null }) => !fork.parentForkId)?.id as
    string | undefined;
}

test('says when the Brief is behind, links the message it covers, and asks for a fresh one', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Explain caching' } })
  ).json();
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  const fork = `forks/${lease.forkId}`;
  const leaseId = lease.leaseId;
  await runner.call(`${fork}/session`, { leaseId, sessionId: 'e2e-brief-session' });
  const turn = async (answer: string) => {
    const { messages } = await runner.call(`${fork}/input`, { leaseId });
    const seenUpTo = messages.at(-1).id;
    await runner.call(`${fork}/turn/start`, { leaseId });
    await runner.call(`${fork}/answer`, { leaseId, content: answer, seenUpTo });
    await runner.call(`${fork}/turn/finish`, {
      leaseId,
      upToMessageId: seenUpTo,
      askedBrief: true,
    });
  };
  await turn('A copy kept nearby.\n\n<brief>\nExplains caching.\n</brief>');
  await page.goto(`/e/${explorationId}?view=brief`);
  const brief = page.getByRole('region', { name: 'Brief' });
  await expect(brief).toContainText('Explains caching.');
  await expect(brief.getByRole('status')).toHaveCount(0);

  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: lease.forkId, globalMessage: 'And Redis?' },
  });
  await turn('Redis is one, and this reply forgot its Brief.');
  const behind = brief.getByRole('status');
  await expect(behind).toContainText('it covers the thread up to the answer of');
  await expect(behind).toContainText('2 messages ago');

  await behind.getByRole('button', { name: 'Get a fresh Brief' }).click();
  await expect(behind).toContainText('Asked the fork for a fresh Brief.');
  const { briefAsk } = await runner.call(`${fork}/input`, { leaseId });
  expect(briefAsk.text).toMatch(/^Reply with only this fork's Brief/);
  await runner.call(`${fork}/turn/start`, { leaseId });
  await runner.call(`${fork}/answer`, {
    leaseId,
    content: '<brief>\nExplains caching, with Redis.\n</brief>',
    seenUpTo: briefAsk.seenUpTo,
  });
  await expect(brief).toContainText('Explains caching, with Redis.');
  await expect(brief.getByRole('status')).toHaveCount(0);

  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: lease.forkId, globalMessage: 'And Memcached?' },
  });
  await turn('Memcached too.');
  await behind.getByRole('link').click();
  await expect(page).toHaveURL(/[?&]view=thread.*#m-/);
  await expect(page.getByText('Redis is one, and this reply forgot its Brief.')).toBeVisible();
});

test('reports why a fork cannot be asked', async ({ page, request }) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}?view=brief`);
  const behind = page.getByRole('region', { name: 'Brief' }).getByRole('status');
  await behind.getByRole('button', { name: 'Write a Brief' }).click();
  await expect(behind.getByRole('alert')).toHaveText(
    'This fork has no session to ask yet: send it a message.',
  );
});

test('switching to the Thread of a long fork lands at its end', async ({ page, request }) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Question 0' } })
  ).json();
  await attachFakeSession(request, explorationId);
  const long = (round: number) =>
    Array.from({ length: 8 }, (_, line) => `Answer ${round}, paragraph ${line + 1}.`).join('\n\n');
  const forkId = (await mainForkId(request, explorationId))!;
  for (let round = 0; round < 8; round++) {
    if (round > 0) {
      await request.post(`/api/explorations/${explorationId}/submit`, {
        data: { forkId, globalMessage: `Question ${round}` },
      });
    }
    await deliverAndAnswer(request, explorationId, long(round));
  }
  await detachFakeSession(request);
  // All read, so the Thread opens at its end rather than at a first unread answer.
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  await request.post(`/api/explorations/${explorationId}/read`, {
    data: {
      messageIds: snapshot.messages
        .filter((message: { role: string }) => message.role === 'assistant')
        .map((message: { id: string }) => message.id),
    },
  });

  await page.setViewportSize({ width: 1000, height: 700 });
  await page.goto(`/e/${explorationId}`);
  await expect(page.getByRole('region', { name: 'Brief' })).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await showThread(page);
  await expect(page.getByText('Answer 7, paragraph 8.')).toBeInViewport();
  await expect(page.getByPlaceholder('Reply to Claude')).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(1000);
});

test('keeps an unread answer unread, and marked, while the page shows the Brief', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}`);
  await expect(page.getByRole('region', { name: 'Brief' })).toBeVisible();
  const header = page.locator('.exploration-header');
  await expect(header.getByRole('img', { name: 'New answer' })).toBeVisible();
  // Longer than an answer on screen takes to count as read, and one check after it.
  await page.waitForTimeout(seenAfterMs + 2 * checkEveryMs);
  const unread = async () =>
    (await (await request.get(`/api/explorations/${explorationId}`)).json()).messages.filter(
      (message: { role: string; readAt: number | null }) =>
        message.role === 'assistant' && message.readAt === null,
    ).length;
  expect(await unread()).toBe(1);
  await expect(header.getByRole('img', { name: 'New answer' })).toBeVisible();
});

test('opens each fork on the part it showed last, on this device', async ({ page, request }) => {
  const explorationId = await answeredChat(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const answer = snapshot.messages.find(
    (message: { role: string }) => message.role === 'assistant',
  );
  const child = (await (await request.post(`/api/messages/${answer.id}/fork`, { data: {} })).json())
    .id as string;

  await page.goto(`/e/${explorationId}`);
  await expect(page.getByRole('region', { name: 'Brief' })).toBeVisible();
  await showThread(page);
  await page.goto(`/e/${explorationId}/f/${child}`);
  await expect(page.getByRole('region', { name: 'Brief' })).toBeVisible();

  await page.goto(`/e/${explorationId}`);
  await expect(page.getByPlaceholder('Reply to Claude')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Brief' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByPlaceholder('Reply to Claude')).toBeVisible();
});
