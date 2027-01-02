import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, shimId, test } from './helpers';

// A chat with a fork under the main fork, a fork under that one, and so on, one for each title.
async function nestedForks(request: APIRequestContext, chatTitle: string, forkTitles: string[]) {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'How do I cache responses?' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await request.patch(`/api/internal/explorations/${explorationId}`, {
    data: { shimId, title: chatTitle },
  });
  await deliverAndAnswer(request, explorationId, 'Use HTTP caching.');
  const forks = async () =>
    ((await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot).forks;
  const mainForkId = (await forks())[0]!.id;
  const forkIds: string[] = [];
  for (const title of forkTitles) {
    const parentForkId = forkIds.at(-1) ?? mainForkId;
    await request.post(`/api/explorations/${explorationId}/submit`, {
      data: { forkId: parentForkId, globalMessage: title, newFork: true },
    });
    await deliverAndAnswer(request, explorationId, 'Answered.');
    forkIds.push((await forks()).find((fork) => fork.parentForkId === parentForkId)!.id);
  }
  await detachFakeSession(request);
  return { explorationId: explorationId as string, mainForkId, forkIds };
}

const title = (page: Page) => page.locator('.exploration-header .title');
const path = (page: Page) => page.locator('.exploration-header .fork-path');

// Where the "/" after a level's chip is drawn.
const separatorBox = (level: Locator) =>
  level.evaluate((element) => {
    const text = element.lastChild as Text;
    const range = document.createRange();
    range.setStart(text, text.data.indexOf('/'));
    range.setEnd(text, text.data.indexOf('/') + 1);
    const { top, bottom, left, right } = range.getBoundingClientRect();
    return { top, bottom, left, right };
  });

test('the main fork shows its title with no path above it', async ({ page, request }) => {
  const { explorationId, mainForkId } = await nestedForks(request, 'Caching plans', []);

  await page.goto(`/e/${explorationId}/f/${mainForkId}`);

  await expect(title(page)).toHaveText('Main');
  await expect(path(page)).toHaveCount(0);
});

test('a fork under the main fork shows the chat as its only chip', async ({ page, request }) => {
  const { explorationId, forkIds } = await nestedForks(request, 'Caching plans', ['Redis?']);

  await page.goto(`/e/${explorationId}/f/${forkIds[0]}`);

  await expect(title(page)).toHaveText('Redis?');
  const chips = path(page).locator('a.ref-chip');
  await expect(chips).toHaveCount(1);
  await expect(chips).toHaveAttribute('data-ref-kind', 'chat');
  await expect(chips).toHaveAttribute('href', `/e/${explorationId}`);
  await expect(chips.locator('.ref-label')).toHaveText(`${explorationId}Caching plans`);
  await expect(path(page).locator('.level')).toHaveText([/[^/]\s\/$/]);
});

test('a deeper fork shows a chip for the chat, then one for the fork above it', async ({
  page,
  request,
}) => {
  const { explorationId, forkIds } = await nestedForks(request, 'Caching plans', [
    'Redis?',
    'Which client?',
  ]);

  await page.goto(`/e/${explorationId}/f/${forkIds[1]}`);

  await expect(title(page)).toHaveText('Which client?');
  const chips = path(page).locator('a.ref-chip');
  await expect(chips).toHaveCount(2);
  expect(
    await chips.evaluateAll((elements) =>
      elements.map((element) => [
        element.getAttribute('data-ref-kind'),
        element.getAttribute('href'),
      ]),
    ),
  ).toEqual([
    ['chat', `/e/${explorationId}`],
    ['fork', `/e/${explorationId}/f/${forkIds[0]}`],
  ]);
  await expect(path(page).locator('.level')).toHaveText([/[^/]\s\/$/, /[^/]\s\/$/]);
  await chips.nth(1).click();
  await expect(page).toHaveURL(new RegExp(`/e/${explorationId}/f/${forkIds[0]}`));
});

test.describe('on a phone', () => {
  test.use({ hasTouch: true });

  const longTitle = (name: string) => `${name}: a title much too long for one line of a phone`;

  async function openDeepFork(page: Page, request: APIRequestContext, width: number) {
    await page.setViewportSize({ width, height: 780 });
    const { explorationId, forkIds } = await nestedForks(request, longTitle('Chat'), [
      longTitle('First'),
      'Short',
      longTitle('Third'),
      longTitle('Fourth'),
    ]);
    await page.goto(`/e/${explorationId}/f/${forkIds[3]}`);
    const levels = path(page).locator('.level');
    await expect(levels).toHaveCount(4);
    return { forkIds, levels };
  }

  const pageWidth = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth);
  const pathRight = async (page: Page) => {
    const box = (await path(page).boundingBox())!;
    return box.x + box.width;
  };

  for (const width of [360, 390]) {
    test(`every level of a long path fits the screen, at ${width} px`, async ({
      page,
      request,
    }) => {
      const { levels } = await openDeepFork(page, request, width);

      const right = await pathRight(page);
      expect(right).toBeLessThanOrEqual((await page.locator('.title-actions').boundingBox())!.x);
      for (const level of await levels.all()) {
        const chip = (await level.locator('a.ref-chip').boundingBox())!;
        const separator = await separatorBox(level);
        const separatorMiddle = (separator.top + separator.bottom) / 2;
        expect(separatorMiddle).toBeGreaterThan(chip.y);
        expect(separatorMiddle).toBeLessThan(chip.y + chip.height);
        expect(chip.x).toBeGreaterThanOrEqual(16);
        expect(separator.left).toBeGreaterThanOrEqual(chip.x + chip.width);
        expect(separator.right).toBeLessThanOrEqual(right);
      }
      expect(await pageWidth(page)).toBe(width);
    });

    test(`an armed chip in the path keeps its buttons in reach, at ${width} px`, async ({
      page,
      request,
    }) => {
      const { forkIds, levels } = await openDeepFork(page, request, width);

      // Each chip's buttons stand out of its line, and nothing in the header covers or cuts them.
      for (const level of await levels.all()) {
        await level.locator('.ref-id').tap();
        const buttons = level.locator('.ref-actions').getByRole('button');
        await expect(buttons).toHaveCount(2);
        for (const button of await buttons.all()) {
          const reached = await button.evaluate((element) => {
            const box = element.getBoundingClientRect();
            return [0.05, 0.5, 0.95].map((fraction) =>
              element.contains(
                document.elementFromPoint(box.x + box.width / 2, box.y + box.height * fraction),
              ),
            );
          });
          expect(reached).toEqual([true, true, true]);
        }
        expect((await separatorBox(level)).right).toBeLessThanOrEqual(await pathRight(page));
        expect(await pageWidth(page)).toBe(width);
      }

      await levels.nth(1).locator('.ref-id').tap();
      await levels.nth(1).getByRole('button', { name: /^Open/ }).tap();
      await expect(page).toHaveURL(new RegExp(`/f/${forkIds[0]}`));
    });
  }
});
