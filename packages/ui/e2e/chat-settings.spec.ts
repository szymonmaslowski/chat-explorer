import { expect } from '@playwright/test';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, test } from './helpers';

test('opens a chat on the page its settings name, and shows the fork model there', async ({
  page,
  context,
  request,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'How do I cache?' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Use HTTP caching.');
  await detachFakeSession(request);

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Chats' })).toHaveCount(0);
  const chat = page.locator('.exploration').filter({ hasText: explorationId });
  await chat.getByRole('link').first().click();
  await expect(page).toHaveURL(`/e/${explorationId}`);

  const settings = page.getByRole('region', { name: 'Chat settings' });
  await expect(settings).toHaveCount(0);
  await page.getByRole('button', { name: 'Chat settings' }).click();
  // A page of its own, in place of the conversation and the reply box.
  await expect(page).toHaveURL(new RegExp(`/e/${explorationId}/f/fork_\\w+/settings$`));
  await expect(page.locator('.reply-bar')).toHaveCount(0);
  await expect(page.locator('.message')).toHaveCount(0);
  await expect(settings.getByRole('region', { name: 'This chat' }).locator('code')).toHaveText(
    explorationId,
  );
  await expect(settings.locator('.build-version')).toContainText(
    /App version: (unknown|[0-9a-f]{7,}(-dirty)?)$/,
  );
  await settings.getByRole('button', { name: 'Copy Chat ID' }).click();
  await expect(settings.getByRole('button', { name: 'Copied' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(explorationId);
  const forkSettings = settings.getByRole('region', { name: 'This fork' });
  await expect(forkSettings).toContainText('Model:');
  const { forks } = await (await request.get(`/api/explorations/${explorationId}`)).json();
  await expect(forkSettings.locator('code')).toHaveText(forks[0].id);
  await expect(forkSettings.getByRole('button', { name: 'Copy Fork ID' })).toBeVisible();
  // The fork follows the chat's model until it picks its own.
  const model = forkSettings.getByLabel('Model of this fork');
  await expect(model.locator('option:checked')).toHaveText("The chat's (Sonnet)");
  const forkModel = async () =>
    (await (await request.get(`/api/explorations/${explorationId}`)).json()).forks[0].model;
  await model.selectOption('Opus');
  await expect.poll(forkModel).toBe('opus');
  await page.reload();
  await expect(model).toHaveValue('opus');
  await model.selectOption("The chat's (Sonnet)");
  await expect.poll(forkModel).toBeNull();
  await expect(settings.getByLabel("Hears about the chat's other forks")).toBeChecked();
  const coding = settings.getByRole('checkbox', { name: /Coding:/ });
  await expect(coding).not.toBeChecked();
  await coding.check();
  await expect(forkSettings).toContainText('Takes effect from your next message');
  await expect
    .poll(
      async () =>
        (await (await request.get(`/api/explorations/${explorationId}`)).json()).forks[0].coding,
    )
    .toBe(true);
  const network = async () =>
    (await (await request.get(`/api/explorations/${explorationId}`)).json()).forks[0].network;
  await forkSettings.getByLabel('Rust: crates.io and rustup').check();
  await expect.poll(network).toMatchObject({ registries: ['rust'] });
  await forkSettings.getByLabel('npm', { exact: true }).check();
  await expect.poll(network).toMatchObject({ registries: ['rust', 'npm'] });
  await forkSettings.getByLabel('Rust: crates.io and rustup').uncheck();
  await expect.poll(network).toMatchObject({ registries: ['npm'] });
  await forkSettings.getByLabel('GitHub', { exact: true }).check();
  await expect.poll(network).toMatchObject({ registries: ['npm', 'github'] });
  await forkSettings.getByLabel('GitHub', { exact: true }).uncheck();
  await expect.poll(network).toMatchObject({ registries: ['npm'] });
  // The hosts a box allows are listed on a tap, without ticking the box.
  await forkSettings.getByRole('button', { name: 'Hosts for github' }).click();
  await expect(forkSettings.getByRole('list')).toHaveText(/github\.com:443\s*api\.github\.com:443/);
  await expect(forkSettings.getByLabel('GitHub', { exact: true })).not.toBeChecked();
  await page.keyboard.press('Escape');
  await expect(forkSettings.getByRole('list')).toHaveCount(0);
  // A second tap closes it, and a tap elsewhere does too, where a tapped button takes no focus.
  const githubInfo = forkSettings.getByRole('button', { name: 'Hosts for github' });
  await githubInfo.click();
  await githubInfo.click();
  await expect(forkSettings.getByRole('list')).toHaveCount(0);
  await githubInfo.click();
  await forkSettings.getByRole('button', { name: 'Hosts for npm' }).click();
  await expect(forkSettings.getByRole('list')).toHaveCount(1);
  // A press that moves no focus, as on iOS Safari, where a tapped button takes none.
  await page.evaluate(() =>
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })),
  );
  await expect(forkSettings.getByRole('list')).toHaveCount(0);
  // On a very narrow screen the list stays on the screen.
  const originalViewport = page.viewportSize()!;
  await page.setViewportSize({ width: 200, height: 780 });
  await forkSettings.getByRole('button', { name: 'Hosts for rust' }).click();
  const box = await forkSettings.getByRole('list').boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(200);
  await page.keyboard.press('Escape');
  await page.setViewportSize(originalViewport);
  const hosts = forkSettings.getByLabel(/Other allowed hosts/);
  await hosts.fill('GitHub.com:443\n192.168.1.1:22');
  await expect(forkSettings.getByRole('alert')).toHaveText('Not a host and port: 192.168.1.1:22');
  await expect(forkSettings.getByRole('button', { name: 'Save hosts' })).toBeDisabled();
  await hosts.fill('GitHub.com:443\n\ngit.example.com:2222');
  await forkSettings.getByRole('button', { name: 'Save hosts' }).click();
  await expect.poll(network).toEqual({
    hosts: ['github.com:443', 'git.example.com:2222'],
    registries: ['npm'],
    credentials: [],
  });
  await expect(forkSettings.getByRole('button', { name: 'Save hosts' })).toHaveCount(0);
  await settings.getByLabel('Default page').selectOption('notes');
  await page.getByRole('button', { name: 'Chat settings' }).click();
  await expect(page).toHaveURL(`/e/${explorationId}`);
  await expect(page.locator('.reply-bar')).toBeVisible();

  await page.getByRole('link', { name: 'Chats' }).click();
  await expect(page).toHaveURL('/');
  await chat.getByRole('link').first().click();
  await expect(page).toHaveURL(`/e/${explorationId}/notes`);

  await page.getByRole('button', { name: 'Chat settings' }).click();
  await expect(settings.getByLabel('Default page')).toHaveValue('notes');
  await expect(settings.getByRole('region', { name: 'This fork' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Chat', exact: true }).click();
  await expect(page).toHaveURL(`/e/${explorationId}/map`);
});

test("puts the open fork's own settings above the chat's", async ({ page, request }) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'How do I cache?' } })
  ).json();
  const settings = page.getByRole('region', { name: 'Chat settings' });
  const cardHeadings = settings.locator(':scope > .card > h2');

  await page.goto(`/e/${explorationId}`);
  await page.getByRole('button', { name: 'Chat settings' }).click();
  await expect(cardHeadings).toHaveText(['This fork', 'Requests', 'This chat', 'This device']);

  // Opened with no fork, the panel starts with the chat.
  await page.goto(`/e/${explorationId}/notes`);
  await page.getByRole('button', { name: 'Chat settings' }).click();
  await expect(cardHeadings).toHaveText(['This chat', 'This device']);
});

test('marks a coding fork next to its id, on the graph and on the board', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'How do I cache?' } })
  ).json();
  await page.goto(`/e/${explorationId}/map`);
  await expect(page.locator('.fork-box')).toHaveCount(1);
  await expect(page.getByRole('img', { name: 'Coding fork' })).toHaveCount(0);

  const { forks } = await (await request.get(`/api/explorations/${explorationId}`)).json();
  await request.patch(`/api/forks/${forks[0].id}/coding`, { data: { coding: true } });
  await expect(page.locator('.fork-box').getByRole('img', { name: 'Coding fork' })).toBeVisible();
  await page.getByRole('button', { name: 'Board view' }).click();
  await expect(
    page.locator('.main-row .board-card').getByRole('img', { name: 'Coding fork' }),
  ).toBeVisible();
});
