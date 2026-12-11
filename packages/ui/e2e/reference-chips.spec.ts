import { expect } from '@playwright/test';
import {
  attachFakeSession,
  clickQuotedText,
  deliverAndAnswer,
  detachFakeSession,
  test,
} from './helpers';

// A chat whose answer names its own fork, a note, a made-up fork and a fork of another chat.
async function chatWithReferences(request: import('@playwright/test').APIRequestContext) {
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
    `As a pasted address: https://some-machine.tailnet.ts.net/e/${explorationId}/notes#n-${note.id} and as a path: /e/${explorationId}/f/${forkId}`,
    `Not chips: \`${forkId}\`, fork_zzzzzzzzzz and /e/chat_aaaaaaaaaa/f/fork_bbbbbbbbbb.`,
    `A sentence after the chips.`,
  ].join('\n\n');
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, answer);
  await detachFakeSession(request);
  return { explorationId: explorationId as string, forkId, noteId: note.id as string };
}

test('ids, pasted addresses and paths in an answer become chips with no domain', async ({
  page,
  request,
}) => {
  const { explorationId, forkId, noteId } = await chatWithReferences(request);
  await page.goto(`/e/${explorationId}`);
  const answer = page.locator('.message.assistant .content');
  const chips = answer.locator('a.ref-chip');
  await expect(chips).toHaveCount(4);

  // The id first, then the title.
  const forkChip = chips.nth(0);
  await expect(forkChip.locator('.ref-id')).toHaveText(forkId);
  await expect(forkChip).toHaveAttribute('href', `/e/${explorationId}`);
  const noteChip = chips.nth(1);
  await expect(noteChip.locator('.ref-id')).toHaveText(noteId);
  await expect(noteChip.locator('.ref-title')).toHaveText('Cache rules');

  // A pasted address loses its domain, so it works from any address the app is opened on.
  await expect(chips.nth(2)).toHaveAttribute('href', `/e/${explorationId}/notes#n-${noteId}`);
  await expect(chips.nth(3)).toHaveAttribute('href', `/e/${explorationId}`);
  for (const href of await chips.evaluateAll((all) => all.map((a) => a.getAttribute('href')))) {
    expect(href).toMatch(/^\/e\//);
  }

  // Code, an id nothing has, and another chat's fork stay as written.
  await expect(answer.locator('code')).toHaveText(forkId);
  await expect(answer).toContainText('fork_zzzzzzzzzz');
  await expect(answer).toContainText('/e/chat_aaaaaaaaaa/f/fork_bbbbbbbbbb');

  // A click goes there inside the app, with no reload.
  await page.evaluate(() => ((window as unknown as { kept: boolean }).kept = true));
  await noteChip.click();
  await expect(page).toHaveURL(new RegExp(`/e/${explorationId}/notes#n-${noteId}$`));
  await expect(page.locator(`#n-${noteId}`)).toHaveClass(/selected/);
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
  const { explorationId, noteId } = await chatWithReferences(request);
  const other = baseURL!.replace('127.0.0.1', 'localhost');
  await page.goto(`${other}/e/${explorationId}`);
  await page.locator('.message.assistant .content a.ref-chip').nth(2).click();
  await expect(page).toHaveURL(`${other}/e/${explorationId}/notes#n-${noteId}`);
});

test('a comment on text that holds a chip quotes the id as written', async ({ page, request }) => {
  const { explorationId, forkId } = await chatWithReferences(request);
  await page.goto(`/e/${explorationId}`);
  const answer = page.locator('.message.assistant .content');
  await expect(answer.locator('a.ref-chip')).toHaveCount(4);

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

  const quote = `The fork is ${forkId}`;
  await expect
    .poll(async () => {
      const chat = await (await request.get(`/api/explorations/${explorationId}`)).json();
      return chat.comments.map((comment: { quote: string }) => comment.quote);
    })
    .toEqual([quote]);
  await expect(page.locator('.comment-card', { hasText: 'This one.' })).toBeVisible();
});
