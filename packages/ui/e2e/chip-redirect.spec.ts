import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { attachFakeSession, clickQuotedText, detachFakeSession, shimId, test } from './helpers';

// A chat whose answer has a chip in its first paragraph, under a comment that covers it, and a
// link to the first message of the chat with the author's own words.
async function chatWithChip(request: APIRequestContext) {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Link things for me' } })
  ).json();
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const forkId: string = snapshot.forks[0].id;
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, { data: {} })
  ).json();
  await request.post(`/api/explorations/${explorationId}/notes`, {
    data: { groupId: group.id, topic: 'Chip note', description: `See ${forkId} for more.` },
  });
  const first = `The fork is ${forkId}`;
  await attachFakeSession(request, explorationId);
  const feedback = await (
    await request.post(`/api/internal/explorations/${explorationId}/feedback`, {
      data: { shimId, waitMs: 1_000 },
    })
  ).json();
  const [{ forkId: answeringForkId, userMessages }] = feedback.forks;
  const firstMessageId: string = userMessages[0].id;
  await request.post(`/api/internal/forks/${answeringForkId}/messages`, {
    data: {
      shimId,
      inReplyTo: firstMessageId,
      content: `${first} and nothing else.\n\n[the question](/e/${explorationId}/f/${forkId}#m-${firstMessageId}) is above.`,
    },
  });
  await detachFakeSession(request);
  const answer = (
    await (await request.get(`/api/explorations/${explorationId}`)).json()
  ).messages.at(-1);
  await request.post(`/api/explorations/${explorationId}/comments`, {
    data: {
      messageId: answer.id,
      viewForkId: answer.forkId,
      quote: first,
      startOffset: 0,
      endOffset: first.length,
      body: `About this fork. Compare with ${forkId}.`,
    },
  });
  return { explorationId: explorationId as string, forkId, firstMessageId };
}

const content = (page: Page) => page.locator('.message.assistant .content');

test.describe('with a mouse or the keyboard', () => {
  test('a click on a chip opens it at once, with no reload', async ({ page, request }) => {
    const { explorationId, firstMessageId } = await chatWithChip(request);
    await page.goto(`/e/${explorationId}`);
    // The link with words goes to a message of the chat, so the address shows the click.
    const worded = content(page).locator('a.ref-worded');
    await expect(worded).toBeVisible();
    await page.evaluate(() => ((window as unknown as { kept: boolean }).kept = true));
    await worded.click();
    await expect(page).toHaveURL(`/e/${explorationId}#m-${firstMessageId}`);
    expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
    // Nothing is armed, and the section shows no buttons for it.
    await expect(page.getByRole('button', { name: /^Open/ })).toHaveCount(0);
    await expect(worded).not.toHaveClass(/ref-armed/);
  });

  test('Enter on a focused chip opens it', async ({ page, request }) => {
    const { explorationId, firstMessageId } = await chatWithChip(request);
    await page.goto(`/e/${explorationId}`);
    const worded = content(page).locator('a.ref-worded');
    await worded.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`/e/${explorationId}#m-${firstMessageId}`);
    await expect(page.getByRole('button', { name: /^Open/ })).toHaveCount(0);
  });

  test('Ctrl+click on a chip is left to the browser: it opens in a new tab and arms nothing', async ({
    page,
    request,
    context,
  }) => {
    const { explorationId } = await chatWithChip(request);
    await page.goto(`/e/${explorationId}`);
    const chip = content(page).locator('a.ref-chip').first();
    const opened = context.waitForEvent('page');
    await chip.locator('.ref-id').click({ modifiers: ['Control'] });
    const tab = await opened;
    await tab.waitForLoadState();
    expect(new URL(tab.url()).pathname).toBe(`/e/${explorationId}`);
    await expect(page.getByRole('button', { name: /^Open fork_/ })).toHaveCount(0);
    await expect(chip).not.toHaveClass(/ref-armed/);
  });
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true });

  test('a touch on a chip goes nowhere, and shows the section’s buttons and comments, and buttons inside the chip', async ({
    page,
    request,
  }) => {
    const { explorationId, forkId } = await chatWithChip(request);
    await page.goto(`/e/${explorationId}`);
    const chip = content(page).locator('a.ref-chip').first();
    await expect(chip).toBeVisible();
    const url = page.url();
    await page.evaluate(() => ((window as unknown as { kept: boolean }).kept = true));

    await chip.locator('.ref-id').tap();
    // Nothing opened: the same page, with no reload.
    expect(page.url()).toBe(url);
    expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
    // The touch was a touch on the section too: its buttons and the comment attached to it show.
    const buttons = page.locator('.selection-actions');
    await expect(buttons.getByRole('button', { name: 'Copy this block' })).toBeVisible();
    await expect(buttons.getByRole('button', { name: 'Comment', exact: true })).toBeVisible();
    await expect(page.locator('.comment-card', { hasText: 'About this fork.' })).toBeVisible();
    // The chip's own buttons are not among them: they are inside the chip, at its right end.
    await expect(buttons.getByRole('button', { name: /^Open/ })).toHaveCount(0);
    const open = page.getByRole('button', { name: new RegExp(`^Open ${forkId}`) });
    await expect(open).toBeVisible();
    await expect(chip).toHaveClass(/ref-armed/);
    const actions = chip.locator('.ref-actions');
    await expect(actions.getByRole('button')).toHaveCount(2);
    await expect
      .poll(async () => {
        const [chipBox, actionsBox] = [(await chip.boundingBox())!, (await actions.boundingBox())!];
        return (
          actionsBox.x >= chipBox.x &&
          actionsBox.x + actionsBox.width <= chipBox.x + chipBox.width + 1 &&
          actionsBox.y >= chipBox.y - 1 &&
          actionsBox.y + actionsBox.height <= chipBox.y + chipBox.height + 1
        );
      })
      .toBe(true);

    // Only that button goes there.
    await open.tap();
    await expect(page).toHaveURL(`/e/${explorationId}`);
    await expect(open).toHaveCount(0);
  });

  test('the button of an armed chip goes on a second touch, on another block, and on Escape', async ({
    page,
    request,
  }) => {
    const { explorationId, forkId } = await chatWithChip(request);
    await page.goto(`/e/${explorationId}`);
    const chip = content(page).locator('a.ref-chip').first();
    const open = page.getByRole('button', { name: new RegExp(`^Open ${forkId}`) });

    await chip.locator('.ref-id').tap();
    await expect(open).toBeVisible();
    await chip.locator('.ref-id').tap();
    await expect(open).toHaveCount(0);
    await expect(chip).not.toHaveClass(/ref-armed/);

    await chip.locator('.ref-id').tap();
    await expect(open).toBeVisible();
    await content(page).getByText('is above.').tap();
    await expect(open).toHaveCount(0);

    await chip.locator('.ref-id').tap();
    await expect(open).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(open).toHaveCount(0);
    await expect(chip).toBeFocused();
  });

  test('a worded chip opens the message it links to, from its button', async ({
    page,
    request,
  }) => {
    const { explorationId, firstMessageId } = await chatWithChip(request);
    await page.goto(`/e/${explorationId}`);
    await content(page).locator('a.ref-worded').tap();
    await expect(page).toHaveURL(`/e/${explorationId}`);
    await page.getByRole('button', { name: /^Open fork_/ }).tap();
    await expect(page).toHaveURL(`/e/${explorationId}#m-${firstMessageId}`);
  });

  test('in a note, a touch on a chip opens the note and shows the buttons of its block, and the chip’s buttons inside the chip', async ({
    page,
    request,
  }) => {
    const { explorationId, forkId } = await chatWithChip(request);
    await page.goto(`/e/${explorationId}/notes`);
    const chip = page.locator('.note .description a.ref-chip').first();
    await expect(chip).toBeVisible();
    await chip.locator('.ref-id').tap();
    await expect(page).toHaveURL(`/e/${explorationId}/notes`);
    const buttons = page.locator('.block-actions');
    await expect(buttons.getByRole('button', { name: 'Copy as a quote' })).toBeVisible();
    await expect(buttons.getByRole('button', { name: /^Open/ })).toHaveCount(0);
    const open = page.getByRole('button', { name: new RegExp(`^Open ${forkId}`) });
    await expect(open).toBeVisible();
    await expect
      .poll(async () => {
        const [chipBox, openBox] = [(await chip.boundingBox())!, (await open.boundingBox())!];
        const middle = openBox.y + openBox.height / 2;
        return (
          openBox.x >= chipBox.x &&
          openBox.x + openBox.width <= chipBox.x + chipBox.width + 1 &&
          middle >= chipBox.y &&
          middle <= chipBox.y + chipBox.height
        );
      })
      .toBe(true);
    await open.tap();
    await expect(page).toHaveURL(`/e/${explorationId}`);
  });

  test('in a comment, a touch on a chip shows only its own buttons, and no section buttons', async ({
    page,
    request,
  }) => {
    const { explorationId, forkId } = await chatWithChip(request);
    await page.goto(`/e/${explorationId}`);
    // Open the comment's card by tapping its text, then touch the chip in the card's text.
    await clickQuotedText(page, 'The fork is');
    const card = page.locator('.comment-card', { hasText: 'Compare with' });
    const chip = card.locator('a.ref-chip');
    await expect(chip).toBeVisible();
    // The tap picked the block too: let it go, so a bar showing later can only come from the chip.
    await clickQuotedText(page, 'The fork is');
    await expect(page.locator('.selection-actions')).toHaveCount(0);
    await expect(card).toBeVisible();
    const url = page.url();
    await chip.locator('.ref-id').tap();
    expect(page.url()).toBe(url);
    const go = chip.getByRole('button', { name: new RegExp(`^Open ${forkId}`) });
    await expect(go).toBeVisible();
    // A comment has no sections: no bar of block buttons shows, only the chip's own buttons.
    await expect(page.locator('.selection-actions')).toHaveCount(0);
    const chipButtons = chip.locator('.ref-actions').getByRole('button');
    await expect(chipButtons).toHaveCount(2);
    // The card's text is cut after its last line, but not through the buttons: each one answers a
    // touch at its top, middle and bottom.
    for (const button of await chipButtons.all()) {
      const box = (await button.boundingBox())!;
      for (const fraction of [0.1, 0.5, 0.9]) {
        expect(
          await page.evaluate(
            ([x, y]) => document.elementFromPoint(x!, y!)?.closest('button')?.className,
            [box.x + box.width / 2, box.y + box.height * fraction],
          ),
        ).toMatch(/ref-action/);
      }
    }
    await page.keyboard.press('Escape');
    await expect(go).toHaveCount(0);
  });
});

test.describe('on a touch screen that also has a trackpad', () => {
  test.use({ hasTouch: true, isMobile: true });

  // Some browsers send a plain mouse event for a click, so the pointer of the press decides, not
  // the device's main pointer, which stays a touch screen.
  test('a click with no pointer of its own follows the pointer that pressed', async ({
    page,
    request,
  }) => {
    const { explorationId, firstMessageId } = await chatWithChip(request);
    await page.goto(`/e/${explorationId}`);
    const worded = content(page).locator('a.ref-worded');
    const click = (pointerType: string) =>
      worded.evaluate((link, type) => {
        link.dispatchEvent(new PointerEvent('pointerdown', { pointerType: type, bubbles: true }));
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
      }, pointerType);

    await click('touch');
    await expect(page.getByRole('button', { name: /^Open fork_/ })).toBeVisible();
    await expect(page).toHaveURL(`/e/${explorationId}`);

    await click('mouse');
    await expect(page).toHaveURL(`/e/${explorationId}#m-${firstMessageId}`);
    await expect(page.getByRole('button', { name: /^Open fork_/ })).toHaveCount(0);
  });
});
