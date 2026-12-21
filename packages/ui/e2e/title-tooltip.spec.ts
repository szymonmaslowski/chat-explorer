import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, shimId, test } from './helpers';

const longQuestion =
  'There is a problem with scroll position when I have some draft comments and I go back to the page';

// The daemon names a new fork after its first message, cut to 80 characters.
const longTitle = `${longQuestion.slice(0, 79)}…`;

async function chatWithLongAndShortForks(request: APIRequestContext) {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'How do I cache responses?' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Use HTTP caching.');
  const forks = async () =>
    ((await (await request.get(`/api/explorations/${explorationId}`)).json()) as Snapshot).forks;
  const [main] = await forks();
  for (const message of [longQuestion, 'Redis?']) {
    await request.post(`/api/explorations/${explorationId}/submit`, {
      data: { forkId: main!.id, globalMessage: message, newFork: true },
    });
    await deliverAndAnswer(request, explorationId, 'Answered.');
  }
  const all = await forks();
  return {
    explorationId,
    long: all.find((fork) => fork.summary === longTitle)!,
    short: all.find((fork) => fork.summary === 'Redis?')!,
  };
}

const renameFork = (request: APIRequestContext, forkId: string, summary: string) =>
  request.patch(`/api/internal/forks/${forkId}`, { data: { shimId, summary } });

// Moves the pointer off and back on, so the title is checked for the layout as it is now.
async function hover(page: Page, element: Locator) {
  await page.mouse.move(0, 0);
  await element.hover();
}

const cardTitle = (page: Page, forkId: string) =>
  page.locator(`.board-card[data-fork-id="${forkId}"] .summary`);

for (const view of ['Board view', 'Graph view'] as const) {
  test(`${view}: a cut-off fork title shows all of it on hover, a short one shows nothing`, async ({
    page,
    request,
  }) => {
    const { explorationId, long, short } = await chatWithLongAndShortForks(request);
    await page.goto(`/e/${explorationId}/map`);
    await page.getByRole('button', { name: view }).click();

    const longCardTitle = cardTitle(page, long.id);
    await hover(page, longCardTitle);
    await expect(longCardTitle).toHaveAttribute('title', longTitle);

    const shortCardTitle = cardTitle(page, short.id);
    await hover(page, shortCardTitle);
    await expect(shortCardTitle).not.toHaveAttribute('title');

    // A rename to a title that fits drops the tooltip.
    await renameFork(request, long.id, 'Scrolling');
    await expect(longCardTitle).toHaveText('Scrolling');
    await hover(page, longCardTitle);
    await expect(longCardTitle).not.toHaveAttribute('title');

    // The card still opens its fork with one click.
    await longCardTitle.click();
    await expect(page).toHaveURL(new RegExp(`/f/${long.id}$`));
    await detachFakeSession(request);
  });
}

test('the fork page header shows a cut-off title on hover, and follows the width', async ({
  page,
  request,
}) => {
  const { explorationId, long } = await chatWithLongAndShortForks(request);
  await detachFakeSession(request);
  // The name has the header's row to itself, so a narrow phone is what cuts this title.
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(`/e/${explorationId}/f/${long.id}?view=thread`);

  const title = page.locator('h1.title');
  await expect(title).toHaveText(longTitle);
  await hover(page, title);
  await expect(title).toHaveAttribute('title', longTitle);

  // Wide enough for the whole title on two lines: nothing is cut, so no tooltip.
  await page.setViewportSize({ width: 1100, height: 700 });
  await hover(page, title);
  await expect(title).not.toHaveAttribute('title');
});
