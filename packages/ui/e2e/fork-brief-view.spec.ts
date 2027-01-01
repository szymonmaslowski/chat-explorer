import { expect } from '@playwright/test';
import {
  answeredChat,
  attachFakeSession,
  deliverAndAnswer,
  detachFakeSession,
  test,
  showThread,
  pageScrollTop,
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
  // The thread's parts and scrolling to the bottom belong to the Thread; the fork's own actions
  // stay.
  await expect(page.getByPlaceholder('Reply to Claude')).toHaveCount(0);
  await expect(page.getByText('Caching keeps a copy of a response nearby.')).toHaveCount(0);
  await expect(page.locator(header).getByTitle('Scroll to the bottom of the fork')).toHaveCount(0);
  await expect(
    page.locator(header).getByTitle(/^Mark (this fork unread|every answer in this fork read)$/),
  ).toBeVisible();

  await toggle('Show the Thread').click();
  await expect(page).toHaveURL(/[?&]view=thread/);
  await expect(page.getByText('Caching keeps a copy of a response nearby.')).toBeVisible();
  await expect(page.getByPlaceholder('Reply to Claude')).toBeVisible();
  await expect(page.locator(header).getByTitle('Mark this fork unread')).toBeVisible();

  // From the right: the fork's actions, the toggle, then scrolling to the bottom.
  const order = await page
    .locator(`${header} .title-actions button`)
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute('aria-label') ?? button.getAttribute('title')),
    );
  expect(order.indexOf('Scroll to the bottom of the fork') + 1).toBe(
    order.indexOf('Show the Brief'),
  );
  expect(order.indexOf('Show the Brief')).toBeLessThan(order.indexOf('Mark this fork unread'));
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

  test('keeps the name on the left and three buttons on its right, the ID in the menu', async ({
    page,
    request,
  }) => {
    const explorationId = await answeredChat(request);
    await page.goto(`/e/${explorationId}`);
    const title = page.locator(`${header} .title`);
    const button = (name: string) => page.locator(header).getByRole('button', { name });
    const buttons = page.locator(
      `${header} .title-actions > button, ${header} .fork-actions > button`,
    );
    await expect(buttons).toHaveCount(3);
    const labels = await buttons.evaluateAll((all) =>
      all.map((one) => one.getAttribute('aria-label') ?? one.getAttribute('title')),
    );
    expect(labels).toEqual(['Scroll to the bottom of the fork', 'Show the Brief', 'Fork actions']);
    const titleBox = (await title.boundingBox())!;
    for (const name of ['Show the Brief', 'Fork actions']) {
      const box = (await button(name).boundingBox())!;
      expect(box.x).toBeGreaterThan(titleBox.x + titleBox.width);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(box.y).toBeLessThan(titleBox.y + titleBox.height);
    }
    await expect(page.locator(`${header} code`)).toHaveCount(0);
    await button('Fork actions').click();
    await expect(
      page.getByRole('menu', { name: 'Fork actions' }).getByRole('menuitem', { name: /^Copy ID/ }),
    ).toBeVisible();
    await page.keyboard.press('Escape');

    // The Brief keeps the toggle and the menu, without scrolling to the bottom.
    await button('Show the Brief').click();
    await expect(buttons).toHaveCount(2);
    await expect(button('Show the Thread')).toBeVisible();
    await expect(button('Fork actions')).toBeVisible();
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
  await page.goto(`/e/${explorationId}?view=brief`);
  await expect(page.getByRole('region', { name: 'Brief' })).toBeVisible();
  expect(await pageScrollTop(page)).toBe(0);
  await showThread(page);
  await expect(page.getByText('Answer 7, paragraph 8.')).toBeInViewport();
  await expect(page.getByPlaceholder('Reply to Claude')).toBeInViewport();
  expect(await pageScrollTop(page)).toBeGreaterThan(1000);
});

test('keeps an unread answer unread, and marked, while the page shows the Brief', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}?view=brief`);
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

test('opens a fork on its Thread, and its Brief only on demand, not remembered', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}`);
  await expect(page.getByPlaceholder('Reply to Claude')).toBeVisible();
  await page.locator(header).getByRole('button', { name: 'Show the Brief' }).click();
  await expect(page.getByRole('region', { name: 'Brief' })).toBeVisible();
  await page.goto('/');
  await page.goto(`/e/${explorationId}`);
  await expect(page.getByPlaceholder('Reply to Claude')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Brief' })).toHaveCount(0);
  // A link that names the Brief opens it.
  await page.goto(`/e/${explorationId}?view=brief`);
  await expect(page.getByRole('region', { name: 'Brief' })).toBeVisible();
});

test('shows the Brief as markdown, with chips that open what they name', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const answer = snapshot.messages.find(
    (message: { role: string }) => message.role === 'assistant',
  );
  const child = (await (await request.post(`/api/messages/${answer.id}/fork`, { data: {} })).json())
    .id as string;
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: answer.forkId, globalMessage: 'Sum it up' },
  });
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(
    request,
    explorationId,
    `Done.\n\n<brief>\n**Caching** for beginners:\n\n- what a cache is\n- when it goes stale\n\nThe side question lives in ${child}.\n</brief>`,
  );
  await detachFakeSession(request);

  await page.goto(`/e/${explorationId}?view=brief`);
  const brief = page.getByRole('region', { name: 'Brief' });
  await expect(brief.locator('strong')).toHaveText('Caching');
  await expect(brief.locator('li')).toHaveText(['what a cache is', 'when it goes stale']);
  const chip = brief.locator('a.ref-chip');
  await expect(chip).toHaveCount(1);
  await chip.click();
  await expect(page).toHaveURL(`/e/${explorationId}/f/${child}`);
});

test('says when the Brief was written, apart from when it was last confirmed', async ({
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
  await runner.call(`${fork}/session`, { leaseId, sessionId: 'e2e-written-session' });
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
  const ask = (text: string) =>
    request.post(`/api/explorations/${explorationId}/submit`, {
      data: { forkId: lease.forkId, globalMessage: text },
    });
  await turn('A copy kept nearby.\n\n<brief>\nExplains caching.\n</brief>');
  await page.goto(`/e/${explorationId}?view=brief`);
  const written = page.getByRole('region', { name: 'Brief' }).locator('.written');
  await expect(written).toHaveText(/^\s*Written .+ · just now\s+· 0 messages since\s*$/);
  await expect(written.locator('.confirmed')).toHaveCount(0);

  // Two more turns that only confirm it: the written time and message stay.
  await ask('And Redis?');
  await turn('Redis is one.\n\n<brief-unchanged/>');
  await ask('And a CDN?');
  await turn('A CDN is another.\n\n<brief-unchanged/>');
  await expect(written).toContainText('4 messages since');
  await expect(written.locator('.confirmed')).toContainText('Last confirmed unchanged');

  // The written time links to the answer that wrote it, in the thread.
  await written.getByRole('link').click();
  await expect(page).toHaveURL(/[?&]view=thread.*#m-/);
  await expect(page.getByText('A copy kept nearby.')).toBeInViewport();
});

test('moves the Brief with the answer that wrote it when the fork splits before it', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  const forkId = await mainForkId(request, explorationId);
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId, globalMessage: 'And Redis?' },
  });
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(
    request,
    explorationId,
    'Redis is one.\n\n<brief>\nExplains Redis.\n</brief>',
  );
  await detachFakeSession(request);
  // Split at the question before that answer: both move to a new fork, and the Brief with them.
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const question = snapshot.messages.at(-2);
  expect(question.role).toBe('user');
  const split = await request.post(`/api/messages/${question.id}/split`, { data: {} });
  const newForkId: string = (await split.json()).fork.id;

  await page.goto(`/e/${explorationId}/f/${newForkId}?view=brief`);
  const brief = page.getByRole('region', { name: 'Brief' });
  await expect(brief).toContainText('Explains Redis.');
  await expect(brief.locator('.written').getByRole('link')).toHaveCount(1);
  await page.goto(`/e/${explorationId}?view=brief`);
  await expect(brief).toContainText('No brief yet.');
});

test('keeps when the Brief was written at the top while a long Brief scrolls', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 600 });
  const explorationId = await answeredChat(request);
  const forkId = await mainForkId(request, explorationId);
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId, globalMessage: 'And Redis?' },
  });
  const items = Array.from({ length: 60 }, (_, index) => `- Point ${index + 1} of the Brief.`);
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(
    request,
    explorationId,
    `Redis is one.\n\n<brief>\n**Goal:** explain caching.\n\n${items.join('\n')}\n</brief>`,
  );
  await detachFakeSession(request);

  await page.goto(`/e/${explorationId}?view=brief`);
  const brief = page.getByRole('region', { name: 'Brief' });
  const written = brief.locator('.written');
  await expect(written).toContainText('Written');
  await expect(brief.getByText('Point 60 of the Brief.')).not.toBeInViewport();
  await page.locator('.scroll-area').evaluate((area) => area.scrollTo(0, area.scrollHeight));
  await expect(brief.getByText('Point 60 of the Brief.')).toBeInViewport();
  await expect(brief.getByText('Point 1 of the Brief.', { exact: true })).not.toBeInViewport();
  await expect(written).toBeInViewport();
});

test('shows a reply to the Brief ask that was too long folded, and asks again saying so', async ({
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
  await runner.call(`${fork}/session`, { leaseId, sessionId: 'e2e-too-long-session' });
  const { messages } = await runner.call(`${fork}/input`, { leaseId });
  const seenUpTo = messages.at(-1).id;
  await runner.call(`${fork}/turn/start`, { leaseId });
  await runner.call(`${fork}/answer`, { leaseId, content: 'A copy kept nearby.', seenUpTo });
  await runner.call(`${fork}/turn/finish`, { leaseId, upToMessageId: seenUpTo, askedBrief: true });

  await page.goto(`/e/${explorationId}?view=brief`);
  const brief = page.getByRole('region', { name: 'Brief' });
  await expect(brief).toContainText('No brief yet.');
  const askAndReply = async (...replies: string[]) => {
    await brief.getByRole('button', { name: 'Write a Brief' }).click();
    await expect(brief).toContainText('Asked the fork for a fresh Brief.');
    const { briefAsk } = await runner.call(`${fork}/input`, { leaseId });
    await runner.call(`${fork}/turn/start`, { leaseId });
    for (const content of replies) {
      await runner.call(`${fork}/answer`, {
        leaseId,
        content,
        seenUpTo: briefAsk.seenUpTo,
        briefOnly: true,
      });
      await runner.call(`${fork}/turn/finish`, {
        leaseId,
        upToMessageId: briefAsk.seenUpTo,
        askedBrief: true,
      });
    }
    return briefAsk.text as string;
  };
  const long = (length: number) => `**Goal:** explain caching. ${'x'.repeat(length - 27)}`;
  await askAndReply(`<brief>\n${long(3_415)}\n</brief>`, `<brief>\n${long(3_100)}\n</brief>`);

  const folded = brief.locator('.brief-too-long');
  await expect(folded.locator('summary')).toHaveText(
    'Brief too long, not saved (3,100 of 3,000 characters)',
  );
  await folded.locator('summary').click();
  await expect(folded).toContainText('Goal: explain caching.');
  await expect(brief).toContainText('No brief yet.');

  // Asked again, the fork hears how long its last Brief was; a short one replaces the folded one.
  const ask = await askAndReply('<brief>\nExplains caching.\n</brief>');
  expect(ask).toMatch(/^Your Brief was 3,100 characters, over the 3,000 limit/);
  await expect(brief).toContainText('Explains caching.');
  await expect(folded).toHaveCount(0);
});
