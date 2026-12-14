import { expect, type APIRequestContext } from '@playwright/test';
import {
  attachFakeSession,
  clickQuotedText,
  deliverAndAnswer,
  detachFakeSession,
  shimId,
  test,
} from './helpers';

// A chat whose answer names its own fork three ways, a note, a made-up fork and a fork of another
// chat.
async function chatWithReferences(request: APIRequestContext) {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Link things for me' } })
  ).json();
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const forkId: string = snapshot.forks[0].id;
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, { data: {} })
  ).json();
  const note = await (
    await request.post(`/api/explorations/${explorationId}/notes`, {
      data: { groupId: group.id, topic: 'Cache rules' },
    })
  ).json();
  const answer = [
    `The fork is ${forkId} and the note is ${note.id}.`,
    `As a pasted address: https://some-machine.tailnet.ts.net/e/${explorationId}/f/${forkId} and as a path: /e/${explorationId}/f/${forkId}`,
    `Not chips: \`${forkId}\`, fork_zzzzzzzzzz and /e/chat_aaaaaaaaaa/f/fork_bbbbbbbbbb.`,
    `[the plan](/e/${explorationId}/f/${forkId}) keeps its own words.`,
    `A sentence after the chips.`,
  ].join('\n\n');
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, answer);
  await detachFakeSession(request);
  return { explorationId: explorationId as string, forkId, noteId: note.id as string };
}

test('fork ids, pasted addresses and paths in an answer become chips with no domain', async ({
  page,
  request,
}) => {
  const { explorationId, forkId, noteId } = await chatWithReferences(request);
  await page.goto(`/e/${explorationId}`);
  const answer = page.locator('.message.assistant .content');
  const chips = answer.locator('a.ref-chip');
  await expect(chips).toHaveCount(4);

  // The id first, then the title.
  await expect(chips.nth(0).locator('.ref-id')).toHaveText(forkId);
  // A pasted address loses its domain, so it works from any address the app is opened on.
  for (const href of await chips.evaluateAll((all) => all.map((a) => a.getAttribute('href')))) {
    expect(href).toBe(`/e/${explorationId}`);
  }

  // Code, an id nothing has, another chat's fork and a note stay as written.
  await expect(answer.locator('code')).toHaveText(forkId);
  await expect(answer).toContainText(noteId);
  await expect(answer).toContainText('fork_zzzzzzzzzz');
  await expect(answer).toContainText('/e/chat_aaaaaaaaaa/f/fork_bbbbbbbbbb');

  // A link with the author's own words is one chip: the words stay, and the id and title follow
  // inside the same border.
  const worded = answer.locator('a.ref-worded');
  await expect(worded).toHaveCount(1);
  await expect(worded).toHaveAttribute('href', `/e/${explorationId}`);
  await expect(worded.locator('.ref-label .ref-id')).toHaveText(forkId);
  expect(await worded.evaluate((link) => link.firstChild!.textContent)).toBe('the plan');
  const [box, label] = [
    (await worded.boundingBox())!,
    (await worded.locator('.ref-label').boundingBox())!,
  ];
  expect(label.x + label.width).toBeLessThanOrEqual(box.x + box.width + 1);
  await expect(chips.nth(0).locator('.ref-label')).toHaveCSS('user-select', 'none');

  // The chip's button goes there inside the app, with no reload.
  await page.evaluate(() => ((window as unknown as { kept: boolean }).kept = true));
  await chips.nth(1).click();
  await page.getByRole('button', { name: /^Open fork_/ }).click();
  await expect(page).toHaveURL(new RegExp(`/e/${explorationId}$`));
  expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
});

test('a comment on text after a chip keeps its place, and the comment shows chips too', async ({
  page,
  request,
}) => {
  const { explorationId, forkId } = await chatWithReferences(request);
  await page.goto(`/e/${explorationId}`);
  const answer = page.locator('.message.assistant .content');
  await expect(answer.locator('a.ref-chip')).toHaveCount(4);

  await page.evaluate(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const at = node.data.indexOf('A sentence after');
      if (at === -1) continue;
      window.getSelection()!.setBaseAndExtent(node, at, node, at + 'A sentence after'.length);
      node.parentElement!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return;
    }
    throw new Error('text not found');
  });
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByPlaceholder('Your comment').fill(`Compare with ${forkId}, **please**.`);
  await page.keyboard.press('ControlOrMeta+Enter');

  // The comment's text is markdown with a chip in it.
  const card = page.locator('.comment-card', { hasText: 'Compare with' });
  await expect(card.locator('a.ref-chip .ref-id')).toHaveText(forkId);
  await expect(card.locator('strong')).toHaveText('please');
  await expect
    .poll(async () => {
      const chat = await (await request.get(`/api/explorations/${explorationId}`)).json();
      return chat.comments.map((comment: { body: string }) => comment.body);
    })
    .toEqual([`Compare with ${forkId}, **please**.`]);

  // After a reload the comment is still found in the text that follows the chips: a tap on its
  // text opens its card again.
  await page.reload();
  await expect(answer.locator('a.ref-chip')).toHaveCount(4);
  await clickQuotedText(page, 'A sentence after');
  await expect(page.locator('.comment-card', { hasText: 'Compare with' })).toBeVisible();
});

test('the same chip works from another address of the app', async ({ page, request, baseURL }) => {
  const { explorationId } = await chatWithReferences(request);
  const other = baseURL!.replace('127.0.0.1', 'localhost');
  await page.goto(`${other}/e/${explorationId}`);
  await page.locator('.message.assistant .content a.ref-chip').nth(1).click();
  await page.getByRole('button', { name: /^Open fork_/ }).click();
  await expect(page).toHaveURL(`${other}/e/${explorationId}`);
});

test('a comment on text that holds a chip quotes the id as written', async ({ page, request }) => {
  const { explorationId, forkId } = await chatWithReferences(request);
  await page.goto(`/e/${explorationId}`);
  await expect(page.locator('.message.assistant .content a.ref-chip')).toHaveCount(4);

  // From "The fork" through the chip to "is", as a reader dragging over it would.
  await page.evaluate(() => {
    const paragraph = document.querySelector('.message.assistant .content p')!;
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    const first = walker.nextNode() as Text;
    let last = first;
    while (!last.data.includes(' and the note')) last = walker.nextNode() as Text;
    window.getSelection()!.setBaseAndExtent(first, 0, last, 0);
    paragraph.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByPlaceholder('Your comment').fill('This one.');
  await page.keyboard.press('ControlOrMeta+Enter');

  await expect
    .poll(async () => {
      const chat = await (await request.get(`/api/explorations/${explorationId}`)).json();
      return chat.comments.map((comment: { quote: string }) => comment.quote);
    })
    .toEqual([`The fork is ${forkId}`]);
  await expect(page.locator('.comment-card', { hasText: 'This one.' })).toBeVisible();
});

test('a comment on a link with the author’s own words quotes those words, not the id and title', async ({
  page,
  request,
}) => {
  const { explorationId } = await chatWithReferences(request);
  await page.goto(`/e/${explorationId}`);
  const worded = page.locator('.message.assistant .content a.ref-worded');
  await expect(worded).toHaveCount(1);

  // From "the plan" on the chip through " keeps its" after it.
  await page.evaluate(() => {
    const paragraph = document.querySelector(
      '.message.assistant .content a.ref-worded',
    )!.parentElement!;
    const first = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT).nextNode() as Text;
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    let last = walker.nextNode() as Text;
    while (!last.data.includes(' keeps its own')) last = walker.nextNode() as Text;
    window.getSelection()!.setBaseAndExtent(first, 0, last, ' keeps its'.length);
    paragraph.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByPlaceholder('Your comment').fill('The words.');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect
    .poll(async () => {
      const chat = await (await request.get(`/api/explorations/${explorationId}`)).json();
      return chat.comments.map((comment: { quote: string }) => comment.quote);
    })
    .toEqual(['the plan keeps its']);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('a chip with a long title stays inside the page, with its full title in the tooltip', async ({
    page,
    request,
  }) => {
    const title =
      'Phone: fork page wider and taller than the screen, and a title that goes on and on';
    const { explorationId } = await (
      await request.post('/api/explorations', { data: { message: 'Name the fork' } })
    ).json();
    const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
    const forkId: string = snapshot.forks[0].id;
    await attachFakeSession(request, explorationId);
    await request.patch(`/api/internal/forks/${forkId}`, { data: { shimId, summary: title } });
    await deliverAndAnswer(
      request,
      explorationId,
      `Started in a new card for [the plan with some words](/e/${explorationId}/f/${forkId})\n${forkId} which is the one to watch.\n\n- the list item names ${forkId} too`,
    );
    await detachFakeSession(request);

    await page.goto(`/e/${explorationId}`);
    const chips = page.locator('.message.assistant .content a.ref-chip');
    await expect(chips).toHaveCount(3);
    // A link with words has the id and the title after them; the tooltip holds the whole title.
    await expect(chips.first().locator('.ref-title')).toHaveText(title);
    await expect(chips.first()).toHaveAttribute('title', `${forkId} ${title}`);
    // Nothing is wider than the screen, so the page has nothing to scroll sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    for (const box of await chips.evaluateAll((all) =>
      all.map((chip) => chip.getBoundingClientRect().right),
    )) {
      expect(box).toBeLessThanOrEqual(390);
    }
  });
});
