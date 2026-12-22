import { expect, type APIRequestContext, type Page } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, test } from './helpers';

// Two columns: "system" long enough to scroll through, "UX" short. Two forks stay Ungrouped, below.
async function boardWithLongColumn(request: APIRequestContext) {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'How do I cache responses?' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Use HTTP caching.');
  const snapshot = async () =>
    (await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot;
  const main = (await snapshot()).forks[0]!;
  const summaries = Array.from({ length: 9 }, (_, index) => `Question ${index + 1}`);
  for (const summary of summaries) {
    await request.post(`/api/explorations/${explorationId}/submit`, {
      data: { forkId: main.id, globalMessage: summary, newFork: true },
    });
    await deliverAndAnswer(request, explorationId, 'Answered.');
  }
  await detachFakeSession(request);
  for (const name of ['system', 'UX']) {
    await request.post(`/api/explorations/${explorationId}/board-columns`, { data: { name } });
  }
  const { forks, exploration } = await snapshot();
  const [system, ux] = exploration.boardColumns;
  const bySummary = (summary: string) => forks.find((fork) => fork.summary === summary)!;
  for (const [index, summary] of summaries.entries()) {
    if (index >= 7) continue;
    const columnId = index < 6 ? system!.id : ux!.id;
    await request.post(`/api/forks/${bySummary(summary).id}/move`, {
      data: { columnId, afterForkId: null },
    });
  }
  return explorationId;
}

// What the page shows just under its sticky header, over the start of a column.
async function nameUnderHeader(page: Page, column: string) {
  const header = (await page.locator('.map-page > .top').boundingBox())!;
  const area = (await page.locator(`[data-column="${column}"]`).boundingBox())!;
  return page.evaluate(
    ([x, y]) => document.elementFromPoint(x!, y!)?.textContent?.trim() ?? '',
    [area.x + 24, header.y + header.height + 12],
  );
}

for (const viewport of [
  { width: 1100, height: 500 },
  { width: 400, height: 600 },
]) {
  test(`column names stay under the header until Ungrouped, at ${viewport.width} px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize(viewport);
    const explorationId = await boardWithLongColumn(request);
    await page.goto(`/e/${explorationId}/map`);
    await page.getByRole('button', { name: 'Board view' }).click();
    await expect(page.locator('[data-column="system"] .board-card')).toHaveCount(6);

    // Halfway down the long column, its name is still at the top.
    await page.locator('[data-column="system"] .board-card').nth(3).scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollBy(0, 150));
    await expect.poll(() => nameUnderHeader(page, 'system')).toBe('system');

    // Scrolled sideways, each name stays over its own column.
    await page.locator('.columns-scroll').evaluate((box) => (box.scrollLeft = box.scrollWidth));
    await expect.poll(() => nameUnderHeader(page, 'UX')).toBe('UX');
    await page.locator('.columns-scroll').evaluate((box) => (box.scrollLeft = 0));
    await expect.poll(() => nameUnderHeader(page, 'system')).toBe('system');

    // Once Ungrouped reaches the top, the names have gone with the columns. The room below lets a
    // short Ungrouped reach the top at all.
    await page.evaluate(() => {
      document.body.style.paddingBottom = '2000px';
      const heading = document.querySelector('.ungrouped-heading')!;
      const header = document.querySelector('.map-page > .top')!;
      window.scrollBy(
        0,
        heading.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 4,
      );
    });
    await expect.poll(() => nameUnderHeader(page, 'system')).not.toBe('system');

    // Back at the top, the column's own heading shows, with its actions.
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(
      page.locator('[data-column="system"]').getByRole('button', { name: 'Rename column' }),
    ).toBeVisible();
    await page
      .locator('[data-column="system"]')
      .getByRole('button', { name: 'Rename column' })
      .click();
    await expect(page.getByLabel('Column name')).toHaveValue('system');
  });
}

// Beside a fork, the map's column scrolls by itself and already starts under the banner, so the
// names stick under the map's header alone. Offline, the banner shows and would push them lower.
test('column names stay under the header of the map beside a fork', async ({
  page,
  context,
  request,
}) => {
  await page.setViewportSize({ width: 1300, height: 500 });
  const explorationId = await boardWithLongColumn(request);
  await page.goto(`/e/${explorationId}`);
  const map = page.locator('.map-column');
  await map.getByRole('button', { name: 'Board view' }).click();
  await expect(map.locator('[data-column="system"] .board-card')).toHaveCount(6);

  await context.setOffline(true);
  await expect(page.locator('.banner.offline')).toBeVisible();

  await map.evaluate((column) => column.scrollBy(0, 250));
  await expect.poll(() => nameUnderHeader(page, 'system')).toBe('system');
  await expect.poll(() => nameUnderHeader(page, 'UX')).toBe('UX');
  await context.setOffline(false);
});
