import { expect, type Page } from '@playwright/test';
import {
  answeredChat,
  attachFakeSession,
  clickQuotedText,
  deliverAndAnswer,
  detachFakeSession,
  selectAnswer,
  test,
} from './helpers';

const saved = (page: Page, path: string) =>
  page.waitForResponse(
    (response) => response.url().includes(path) && response.request().method() !== 'GET',
  );

test('keeps the reply box, its fork tick and its files through a reload', async ({
  page,
  request,
}) => {
  await page.goto(`/e/${await answeredChat(request)}?view=thread`);
  const reply = page.getByPlaceholder('Reply to Claude');
  await page.locator('.reply-bar input[type=file]').setInputFiles({
    name: 'notes.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# Notes'),
  });
  await expect(page.locator('.reply-bar .file-drafts li')).not.toContainText('Uploading');
  await page.getByLabel('New fork').check();
  const save = saved(page, '/reply-draft');
  await reply.fill('Half a thought');
  await save;

  await page.reload();
  await expect(reply).toHaveValue('Half a thought');
  await expect(page.getByLabel('New fork')).toBeChecked();
  await expect(page.locator('.reply-bar .file-drafts li')).toHaveText(/notes\.md/);

  await page.getByRole('button', { name: 'Submit' }).click();
  await expect(page.locator('.queued-submission')).toBeVisible();
  await page.reload();
  await expect(reply).toHaveValue('');
  await expect(page.locator('.reply-bar .file-drafts li')).toHaveCount(0);
});

test('empties the reply box on another page once one page submits it', async ({
  page,
  browser,
  request,
}) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}?view=thread`);
  const other = await (await browser.newContext()).newPage();
  await other.goto(`/e/${explorationId}?view=thread`);
  const otherReply = other.getByPlaceholder('Reply to Claude');
  await otherReply.fill('Typed on the laptop');
  await other.locator('.reply-bar input[type=file]').setInputFiles({
    name: 'photo.png',
    mimeType: 'image/png',
    buffer: Buffer.from('not really a png'),
  });
  await expect(other.locator('.reply-bar .file-drafts li')).not.toContainText('Uploading');
  // The laptop's box keeps focus, as it does when its tab goes to the background.
  await otherReply.focus();

  const reply = page.getByPlaceholder('Reply to Claude');
  await expect(reply).toHaveValue('Typed on the laptop');
  await expect(page.locator('.reply-bar .file-drafts li')).toHaveText(/photo\.png/);
  await page.getByRole('button', { name: 'Submit' }).click();

  await expect(otherReply).toHaveValue('');
  await expect(other.locator('.reply-bar .file-drafts li')).toHaveCount(0);
  await otherReply.fill('Next thought');
  await expect(other.getByText('Could not save')).toHaveCount(0);
  await expect(reply).toHaveValue('Next thought');
  await other.context().close();
});

test('reopens an unsaved new comment in its editor, and Cancel deletes it', async ({
  page,
  request,
}) => {
  await page.goto(`/e/${await answeredChat(request)}?view=thread`);
  await selectAnswer(page);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  const created = saved(page, '/comments');
  await page.getByPlaceholder('Your comment').fill('Not finished');
  await created;

  await page.reload();
  const card = page.locator('.comment-card', { has: page.locator('textarea') });
  await expect(card.locator('textarea')).toHaveValue('Not finished');
  await expect(page.locator('.reply-bar .summary')).toHaveText('1 comment being edited');
  await expect(page.getByRole('button', { name: 'Submit' })).toBeDisabled();

  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('.comment-card')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.comment-card')).toHaveCount(0);
});

test('shows a saved comment once after its quoted text was clicked while it was written', async ({
  page,
  request,
}) => {
  await page.goto(`/e/${await answeredChat(request)}?view=thread`);
  await selectAnswer(page);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  const created = saved(page, '/comments');
  await page.getByPlaceholder('Your comment').fill('Written in two goes');
  await created;
  await clickQuotedText(page, 'Caching');
  await page.locator('.comment-editor').getByRole('button', { name: 'Save' }).click();

  await expect(page.locator('.comment-card', { hasText: 'Written in two goes' })).toHaveCount(1);
});

test('keeps an edit of a saved comment apart from its saved text until Save', async ({
  page,
  request,
}) => {
  await page.goto(`/e/${await answeredChat(request)}?view=thread`);
  await selectAnswer(page);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByPlaceholder('Your comment').fill('First version');
  await page.keyboard.press('ControlOrMeta+Enter');
  const card = page.locator('.comment-card.draft');
  await expect(card).toContainText('First version');
  await expect(page.locator('.reply-bar .summary')).toHaveText('1 comment');

  // A card fades while the cursor is near it, and the new one appears where the cursor is.
  await page.mouse.move(0, 0);
  await card.hover();
  await card.getByRole('button', { name: 'Edit' }).click();
  const edited = saved(page, '/api/comments/');
  await card.locator('textarea').fill('Second version');
  await edited;
  await page.reload();
  await expect(card.locator('textarea')).toHaveValue('Second version');
  await expect(page.locator('.reply-bar .summary')).toHaveText('1 comment being edited');

  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(card).toContainText('First version');
  await expect(page.locator('.reply-bar .summary')).toHaveText('1 comment');

  // A card fades while the cursor is near it, and the new one appears where the cursor is.
  await page.mouse.move(0, 0);
  await card.hover();
  await card.getByRole('button', { name: 'Edit' }).click();
  await card.locator('textarea').fill('Third version');
  await card.getByRole('button', { name: 'Save', exact: true }).click();
  await page.reload();
  await clickQuotedText(page, 'Caching');
  await expect(card).toContainText('Third version');
  await expect(card.locator('textarea')).toHaveCount(0);
});

test('links to a comment being edited from the reply bar', async ({ page, request }) => {
  const paragraphs = Array.from(
    { length: 30 },
    (_, index) => `Paragraph ${index + 1} of the answer.`,
  );
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Explain it at length' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, paragraphs.join('\n\n'));
  await detachFakeSession(request);
  await page.goto(`/e/${explorationId}?view=thread`);
  await page.locator('.message.assistant .content p').nth(9).scrollIntoViewIfNeeded();
  await selectAnswer(page, 9);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByPlaceholder('Your comment').fill('Still thinking');
  await page.keyboard.press('ControlOrMeta+Enter');
  const card = page.locator('.comment-card.draft');
  await card.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  await page.mouse.move(0, 0);
  await card.hover();
  await card.getByRole('button', { name: 'Edit' }).click();

  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(card.locator('textarea')).toHaveValue('Still thinking');
  await expect(card).not.toBeInViewport();

  await page
    .locator('.reply-bar .summary')
    .getByRole('link', { name: '1 comment being edited' })
    .click();
  await expect(card).toBeInViewport();
  await card.getByRole('button', { name: 'Cancel' }).click();
});

test('expands a long comment to read it whole, and offers nothing to expand on a short one', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}?view=thread`);
  const longComment = Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`).join('\n');
  await selectAnswer(page);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByPlaceholder('Your comment').fill(longComment);
  await page.keyboard.press('ControlOrMeta+Enter');

  const card = page.locator('.comment-card.draft');
  const body = card.locator('.body');
  const bodyHeight = () => body.evaluate((element) => element.clientHeight);
  const fullHeight = await body.evaluate((element) => element.scrollHeight);
  await expect(card.getByRole('button', { name: 'Expand' })).toBeVisible();
  const clippedHeight = await bodyHeight();
  expect(clippedHeight).toBeLessThan(fullHeight);

  // Expanded, the card stays in the conversation and grows to its whole text, with no scrollbar.
  const positionBefore = await card.evaluate((element) => getComputedStyle(element).position);
  await card.getByRole('button', { name: 'Expand' }).click();
  await expect(card).toHaveClass(/body-expanded/);
  await expect(card).not.toHaveClass(/(^|\s)expanded(\s|$)/);
  expect(await card.evaluate((element) => getComputedStyle(element).position)).toBe(positionBefore);
  expect(await bodyHeight()).toBeGreaterThan(clippedHeight);
  expect(
    await body.evaluate((element) => element.scrollHeight - element.clientHeight),
  ).toBeLessThanOrEqual(1);
  await card.getByRole('button', { name: 'Shrink' }).click();
  await expect(card).not.toHaveClass(/body-expanded/);
  expect(await bodyHeight()).toBe(clippedHeight);

  await card.getByRole('button', { name: 'Edit' }).click();
  await card.locator('textarea').fill('Short');
  await card.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(body).toHaveText('Short');
  await expect(card.getByRole('button', { name: 'Expand' })).toHaveCount(0);
});

for (const width of [1280, 400]) {
  test(`brings a shrunk long comment back under the header at ${width} px`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const explorationId = await answeredChat(request);
    await page.goto(`/e/${explorationId}?view=thread`);
    const longComment = Array.from({ length: 80 }, (_, index) => `Line ${index + 1}`).join('\n');
    await selectAnswer(page);
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
    await page.getByPlaceholder('Your comment').fill(longComment);
    await page.keyboard.press('ControlOrMeta+Enter');

    const card = page.locator('.comment-card.draft');
    await card.getByRole('button', { name: 'Expand' }).click();
    await expect(card).toHaveClass(/body-expanded/);
    // Room below, so the page doesn't clamp the scroll position by itself when the card shrinks.
    await card.evaluate((element) => {
      const spacer = document.createElement('div');
      spacer.style.height = '3000px';
      element.closest('.main-column')?.append(spacer);
    });
    // Read the end of the long text, with the card's top far above the header.
    await card.getByRole('button', { name: 'Shrink' }).evaluate((button) => {
      window.scrollBy(0, button.getBoundingClientRect().top - 200);
    });
    expect((await card.boundingBox())!.y).toBeLessThan(0);

    await card.getByRole('button', { name: 'Shrink' }).click();
    await expect(card).not.toHaveClass(/body-expanded/);
    const headerBottom = () =>
      page
        .locator('[data-sticky-header]')
        .evaluate((header) => header.getBoundingClientRect().bottom);
    await expect
      .poll(async () => (await card.boundingBox())!.y - (await headerBottom()))
      .toBeGreaterThanOrEqual(0);
  });
}

test('saves the reply box text as a general comment, sent with the next Submit', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}?view=thread`);
  const reply = page.getByPlaceholder('Reply to Claude');
  const saveAsComment = page.getByRole('button', { name: 'Save as comment' });
  await expect(saveAsComment).toBeDisabled();

  await reply.fill('Keep the answers short');
  await saveAsComment.click();
  await expect(reply).toHaveValue('');
  const card = page.locator('.comment-card.draft', { hasText: 'Keep the answers short' });
  await expect(card).toBeVisible();
  await expect(card.locator('.quote')).toHaveCount(0);
  await expect(page.locator('.comment-outlines path')).toHaveCount(0);
  const lastLine = (await page.locator('.message.assistant .content p').last().boundingBox())!;
  const cardBox = (await card.boundingBox())!;
  expect(cardBox.y).toBeGreaterThan(lastLine.y + lastLine.height);

  await reply.fill('Save this for later');
  await reply.press('ControlOrMeta+Shift+Enter');
  const noteCard = page.locator('.comment-card.draft', { hasText: 'Save this for later' });
  await noteCard.getByRole('button', { name: 'Save as note' }).click();
  await expect(noteCard).toHaveClass(/note/);
  await expect(page.locator('.reply-bar .summary')).toHaveText('1 note, 1 comment');

  await page.getByRole('button', { name: 'Submit' }).click();
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.locator('.queued-submission')).toBeVisible();
  await page.goto(`/e/${explorationId}/notes`);
  await expect(page.locator('.note .description')).toContainText('Save this for later');
});

test('shows and hides every draft in the text from the menu above the reply box', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Explain caching' } })
  ).json();
  await attachFakeSession(request, explorationId);
  const answer = 'Alpha paragraph here.\n\nBravo paragraph here.';
  await deliverAndAnswer(request, explorationId, answer);
  await detachFakeSession(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const message = snapshot.messages.at(-1);
  for (const [quote, startOffset] of [
    ['Alpha', 0],
    ['Bravo', 21],
  ] as const) {
    await request.post(`/api/explorations/${explorationId}/comments`, {
      data: {
        messageId: message.id,
        viewForkId: message.forkId,
        quote,
        startOffset,
        endOffset: startOffset + quote.length,
        body: `About ${quote}`,
      },
    });
  }
  await page.goto(`/e/${explorationId}?view=thread`);
  const cards = page.locator('.opened-comments .comment-card');
  await expect(page.locator('.comment-outlines path')).toHaveCount(2);
  await expect(cards).toHaveCount(0);

  await page.getByRole('button', { name: 'Drafts' }).click();
  await page.getByRole('menuitem', { name: 'Show all drafts' }).click();
  await expect(cards).toHaveText([/About Alpha/, /About Bravo/]);
  await expect(page.getByRole('menuitem')).toHaveCount(0);

  await page.getByRole('button', { name: 'Drafts' }).click();
  await page.getByRole('menuitem', { name: 'Hide all drafts' }).click();
  await expect(cards).toHaveCount(0);
  await expect(page.locator('[data-inserted]')).toHaveCount(0);
});

test('displays only the drafts, one under another, until the text is shown again', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Explain caching' } })
  ).json();
  await attachFakeSession(request, explorationId);
  const answer = 'Alpha paragraph here.\n\nMiddle paragraph here.\n\nBravo paragraph here.';
  await deliverAndAnswer(request, explorationId, answer);
  await detachFakeSession(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const message = snapshot.messages.at(-1);
  for (const quote of ['Alpha', 'Bravo']) {
    const startOffset = answer.replace(/\n\n/g, '').indexOf(quote);
    await request.post(`/api/explorations/${explorationId}/comments`, {
      data: {
        messageId: message.id,
        viewForkId: message.forkId,
        quote,
        startOffset,
        endOffset: startOffset + quote.length,
        body: `About ${quote}`,
      },
    });
  }
  await page.goto(`/e/${explorationId}?view=thread`);
  await expect(page.locator('.comment-outlines path')).toHaveCount(2);
  const cards = page.locator('.opened-comments .comment-card');
  const middle = page.getByText('Middle paragraph here.');

  await page.getByRole('button', { name: 'Drafts' }).click();
  await page.getByRole('menuitem', { name: 'Display all' }).click();
  await expect(cards).toHaveText([/About Alpha/, /About Bravo/]);
  await expect(cards.locator('.quoted')).toHaveText(['Alpha', 'Bravo']);
  await expect(middle).toBeHidden();
  await expect(page.getByText('Explain caching', { exact: true })).toBeHidden();
  const [first, second] = [await cards.nth(0).boundingBox(), await cards.nth(1).boundingBox()];
  expect(second!.y - (first!.y + first!.height)).toBeLessThan(30);

  await page.getByRole('button', { name: 'Show text' }).click();
  await expect(middle).toBeVisible();
  await expect(cards).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Drafts' })).toBeVisible();

  await page.getByRole('button', { name: 'Drafts' }).click();
  await page.getByRole('menuitem', { name: 'Display all' }).click();
  await expect(middle).toBeHidden();
  await cards.nth(1).locator('.quote').click();
  await expect(middle).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show text' })).toHaveCount(0);
});

test('offers only Display all when every draft is general', async ({ page, request }) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Explain caching' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Alpha paragraph here.');
  await detachFakeSession(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const message = snapshot.messages.at(-1);
  await request.post(`/api/explorations/${explorationId}/comments`, {
    data: {
      messageId: message.id,
      viewForkId: message.forkId,
      quote: '',
      startOffset: 0,
      endOffset: 0,
      body: 'About the whole answer',
    },
  });
  await page.goto(`/e/${explorationId}?view=thread`);

  await page.getByRole('button', { name: 'Drafts' }).click();
  await expect(page.getByRole('menuitem')).toHaveText(['Display all']);
  await page.getByRole('menuitem', { name: 'Display all' }).click();
  await expect(page.locator('.comment-card').filter({ visible: true })).toHaveText([
    /About the whole answer/,
  ]);
  await expect(page.getByText('Alpha paragraph here.')).toBeHidden();

  await page.getByRole('button', { name: 'Show text' }).click();
  await expect(page.getByText('Alpha paragraph here.')).toBeVisible();
});

test('leaves sent comments out of the drafts-only view, even when opened', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Explain caching' } })
  ).json();
  await attachFakeSession(request, explorationId);
  const answer = 'Alpha paragraph here.\n\nBravo paragraph here.';
  await deliverAndAnswer(request, explorationId, answer);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const message = snapshot.messages.at(-1);
  const comment = (quote: string, body: string) => {
    const startOffset = answer.replace(/\n\n/g, '').indexOf(quote);
    return request.post(`/api/explorations/${explorationId}/comments`, {
      data: {
        messageId: message.id,
        viewForkId: message.forkId,
        quote,
        startOffset,
        endOffset: startOffset + quote.length,
        body,
      },
    });
  };
  await comment('Alpha', 'Sent about Alpha');
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: message.forkId, globalMessage: '', newFork: false, fileIds: [] },
  });
  await deliverAndAnswer(request, explorationId, 'Answered.');
  await detachFakeSession(request);
  await comment('Bravo', 'Draft about Bravo');

  await page.goto(`/e/${explorationId}?view=thread`);
  await clickQuotedText(page, 'Alpha');
  const cards = page.locator('.comment-card');
  await expect(cards.filter({ hasText: 'Sent about Alpha' })).toBeVisible();

  await page.getByRole('button', { name: 'Drafts' }).click();
  await page.getByRole('menuitem', { name: 'Display all' }).click();
  await expect(cards.filter({ visible: true })).toHaveText([/Draft about Bravo/]);

  await page.getByRole('button', { name: 'Show text' }).click();
  await expect(cards.filter({ hasText: 'Sent about Alpha' })).toBeVisible();
});

test('opens every comment on the clicked text after its own quote', async ({ page, request }) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Explain caching' } })
  ).json();
  await attachFakeSession(request, explorationId);
  const answer = 'First sentence here. Middle sentence here. Last sentence here.';
  await deliverAndAnswer(request, explorationId, answer);
  await detachFakeSession(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const message = snapshot.messages.at(-1);
  for (const [quote, body] of [
    [answer, 'About the section'],
    ['Middle sentence here.', 'About the middle'],
  ] as const) {
    const startOffset = answer.indexOf(quote);
    await request.post(`/api/explorations/${explorationId}/comments`, {
      data: {
        messageId: message.id,
        viewForkId: message.forkId,
        quote,
        startOffset,
        endOffset: startOffset + quote.length,
        body,
      },
    });
  }
  await page.goto(`/e/${explorationId}?view=thread`);
  await clickQuotedText(page, 'Middle sentence');

  const order = await page.evaluate(() => {
    const content = document.querySelector('.message.assistant [data-anchor-root]')!;
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    const seen: string[] = [];
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent!;
      if (text.includes('Last sentence')) seen.push('last sentence');
      if (text.includes('About the middle')) seen.push('middle card');
      if (text.includes('About the section')) seen.push('section card');
    }
    return seen;
  });
  expect(order).toEqual(['middle card', 'last sentence', 'section card']);
});

test('submits only the selected drafts, and selects the left-out one again afterwards', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const message = snapshot.messages.at(-1);
  for (const body of ['Send this', 'Keep this']) {
    await request.post(`/api/explorations/${explorationId}/comments`, {
      data: {
        messageId: message.id,
        viewForkId: message.forkId,
        quote: '',
        startOffset: 0,
        endOffset: 0,
        body,
      },
    });
  }
  await page.goto(`/e/${explorationId}?view=thread`);
  const kept = page.locator('.comment-card', { hasText: 'Keep this' });
  const include = kept.getByRole('checkbox', { name: 'Include in Submit' });
  await expect(include).toBeChecked();
  const save = saved(page, '/comments/');
  await include.uncheck();
  await save;
  await expect(kept).toContainText('left out');
  await expect(page.locator('.reply-bar .summary')).toHaveText('1 comment, 1 draft left out');

  await page.getByRole('button', { name: 'Submit' }).click();
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.locator('.queued-submission')).toBeVisible();
  await expect(include).toBeChecked();
  await expect(kept).not.toContainText('left out');
  await expect(page.locator('.reply-bar .summary')).toHaveText('1 comment');

  await attachFakeSession(request, explorationId);
  const feedback = await deliverAndAnswer(request, explorationId, 'Done.');
  await detachFakeSession(request);
  const [question] = feedback.forks[0].userMessages;
  expect(question.text).toContain('Send this');
  expect(question.text).not.toContain('Keep this');
});

test('reviews the drafts with the message before sending, and lets them be left out', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const message = snapshot.messages.at(-1);
  for (const body of ['Forgotten one', 'Forgotten two']) {
    await request.post(`/api/explorations/${explorationId}/comments`, {
      data: {
        messageId: message.id,
        viewForkId: message.forkId,
        quote: '',
        startOffset: 0,
        endOffset: 0,
        body,
      },
    });
  }
  await page.goto(`/e/${explorationId}?view=thread`);
  const reply = page.getByPlaceholder('Reply to Claude');
  await reply.fill('A general message');

  const review = page.getByRole('region', { name: 'Review before sending' });
  await page.getByRole('button', { name: 'Submit' }).click();
  await expect(review.locator('.comment-card')).toHaveCount(2);
  // A comment on nothing quoted has no quote line, and Confirm is off for a moment while it counts.
  await expect(review.locator('.quote')).toHaveCount(0);
  await expect(review.locator('.confirm')).toBeDisabled();
  await expect(review.locator('.confirm')).toBeEnabled();
  await expect(review.locator('.confirm')).toHaveText('Confirm');
  // With only two cards, the buttons still sit at the bottom of the screen.
  const footer = (await review.locator('.review-actions').boundingBox())!;
  expect(footer.y + footer.height).toBeCloseTo(page.viewportSize()!.height, -1);
  await expect(review).toContainText('Forgotten one');
  await expect(review).toContainText('Forgotten two');
  // The message comes last, and the conversation and reply box give way to the review.
  await expect(review.locator('.message-card')).toContainText('A general message');
  await expect(page.locator('.message.assistant')).toBeHidden();
  await expect(reply).toBeHidden();
  await review.getByRole('button', { name: 'Cancel' }).click();
  await expect(review).toHaveCount(0);
  await expect(reply).toHaveValue('A general message');
  await expect(page.locator('.queued-submission')).toHaveCount(0);

  await page.getByRole('button', { name: 'Submit' }).click();
  const save = saved(page, '/comments/');
  await review
    .locator('.comment-card', { hasText: 'Forgotten two' })
    .getByRole('checkbox', { name: 'Include in Submit' })
    .uncheck();
  await save;
  await expect(review).toContainText('1 comment, 1 left out');
  await review.getByRole('button', { name: 'Confirm' }).click();
  await expect(review).toHaveCount(0);
  await expect(page.locator('.queued-submission')).toBeVisible();

  await attachFakeSession(request, explorationId);
  const feedback = await deliverAndAnswer(request, explorationId, 'Done.');
  await detachFakeSession(request);
  const [question] = feedback.forks[0].userMessages;
  expect(question.text).toContain('Forgotten one');
  expect(question.text).not.toContain('Forgotten two');
});

test('reviews drafts sent alone, and sends a message with no drafts at once', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const message = snapshot.messages.at(-1);
  await page.goto(`/e/${explorationId}?view=thread`);
  await page.getByPlaceholder('Reply to Claude').fill('Just a message');
  await page.getByRole('button', { name: 'Submit' }).click();
  await expect(page.getByRole('region', { name: 'Review before sending' })).toHaveCount(0);
  await expect(page.locator('.queued-submission')).toBeVisible();
  await page.locator('.queued-submission').getByRole('button', { name: 'Cancel' }).click();
  await page.getByPlaceholder('Reply to Claude').fill('');

  await request.post(`/api/explorations/${explorationId}/comments`, {
    data: {
      messageId: message.id,
      viewForkId: message.forkId,
      quote: '',
      startOffset: 0,
      endOffset: 0,
      body: 'Only a draft',
    },
  });
  await page.reload();
  await page.getByRole('button', { name: 'Submit' }).click();
  const review = page.getByRole('region', { name: 'Review before sending' });
  await expect(review).toContainText('Only a draft');
  await expect(review.locator('.message-card')).toHaveCount(0);
  await review.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.locator('.queued-submission')).toBeVisible();
});

test('leaves a sent comment in place when clicked, so its text can be selected', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const message = snapshot.messages.at(-1);
  await request.post(`/api/explorations/${explorationId}/comments`, {
    data: {
      messageId: message.id,
      viewForkId: message.forkId,
      quote: '',
      startOffset: 0,
      endOffset: 0,
      body: 'What is it used for?',
    },
  });
  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: message.forkId, globalMessage: '' },
  });
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Speed.');
  await detachFakeSession(request);

  await page.goto(`/e/${explorationId}?view=thread`);
  const sent = page.locator('.message-comments .comment-card.submitted', {
    hasText: 'What is it used for?',
  });
  const url = page.url();
  await sent.locator('.body').click();
  await expect(page).toHaveURL(url);
  await sent.locator('.body').evaluate((body) => {
    const range = document.createRange();
    const text = body.querySelector('p')!.firstChild!;
    range.setStart(text, 0);
    range.setEnd(text, 4);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.waitForTimeout(400);
  await expect(page.locator('.selection-actions')).toHaveCount(0);
  expect(await page.evaluate(() => window.getSelection()!.toString())).toBe('What');
  await expect(sent.getByRole('button', { name: 'Go to the message' })).toBeVisible();
});
