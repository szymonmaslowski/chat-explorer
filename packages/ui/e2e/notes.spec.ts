import { expect, type APIRequestContext, type Page } from '@playwright/test';
import {
  answeredChat,
  attachFakeSession,
  chooseCommentType,
  detachFakeSession,
  selectAnswer,
  test,
} from './helpers';

async function newChat(request: APIRequestContext) {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Plan the week' } })
  ).json();
  return explorationId as string;
}

async function addNote(page: Page, topic: string, description = '') {
  await page.getByRole('button', { name: '+ New note' }).click();
  await page.getByLabel('Topic').fill(topic);
  await page.getByLabel('Topic').press('Enter');
  await expect(page.getByLabel('Description')).toBeFocused();
  if (description) await page.getByLabel('Description').fill(description);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
}

const topics = (page: Page) => page.locator('.note .topic');

test('adds, edits and deletes notes, starting the General group', async ({ page, request }) => {
  const explorationId = await newChat(request);
  await page.goto(`/e/${explorationId}?view=thread`);
  await page.getByRole('link', { name: 'Notes' }).click();
  await expect(page).toHaveURL(`/e/${explorationId}/notes`);
  await expect(page.getByText('No notes yet.')).toBeVisible();

  await page.getByRole('button', { name: '+ New note' }).click();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel' }).click();

  await addNote(page, 'Milk', 'Two litres, **1.5%**');
  await expect(page.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true');
  await expect(topics(page)).toHaveText(['Milk']);
  await expect(page.locator('.note .description strong')).toHaveText('1.5%');

  await page.getByRole('button', { name: '+ New note' }).click();
  await page.getByLabel('Description').fill('Only a description');
  await page.getByLabel('Description').press('Meta+Enter');
  await expect(topics(page)).toHaveText(['Milk', 'Preparing topic…']);

  await page.locator('.note', { hasText: 'Milk' }).click();
  await page.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Topic').fill('Oat milk');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(topics(page)).toHaveText(['Oat milk', 'Preparing topic…']);

  const oatMilk = page.locator('.note', { hasText: 'Oat milk' });
  await oatMilk.click();
  await expect(oatMilk).toHaveClass(/selected/);
  await oatMilk.locator('.topic').click();
  await expect(oatMilk).not.toHaveClass(/selected/);
  await oatMilk.click();
  await page.mouse.click(10, 650);
  await expect(oatMilk).toHaveClass(/expanded/);
  const closeBox = (await oatMilk.getByRole('button', { name: 'Close' }).boundingBox())!;
  const noteBox = (await oatMilk.boundingBox())!;
  expect(closeBox.x + closeBox.width).toBeGreaterThan(noteBox.x + noteBox.width - 24);
  expect(closeBox.y).toBeLessThan(noteBox.y + 24);
  await oatMilk.getByRole('button', { name: 'Close' }).click();
  await expect(oatMilk).not.toHaveClass(/selected/);
  await expect(oatMilk.getByRole('button', { name: 'Close' })).toHaveCount(0);
  await oatMilk.click();
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(topics(page)).toHaveText(['Preparing topic…']);

  await page.reload();
  await expect(topics(page)).toHaveText(['Preparing topic…']);
});

test('creates groups, moves notes between them and deletes a group', async ({ page, request }) => {
  const explorationId = await newChat(request);
  await page.goto(`/e/${explorationId}/notes`);
  await addNote(page, 'Bread');
  await addNote(page, 'Eggs');

  await page.getByRole('button', { name: 'New group' }).click();
  await expect(page.getByLabel('Name')).toHaveAttribute('placeholder', 'Group 2');
  await page.getByLabel('Name').fill('Shopping');
  await page.getByLabel('Checklist').check();
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('tab', { name: 'Shopping' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByText('No notes yet.')).toBeVisible();

  await page.getByRole('tab', { name: 'General' }).click();
  await page.locator('.note', { hasText: 'Bread' }).click();
  await page.getByRole('button', { name: 'Move' }).click();
  await page.getByRole('menuitem', { name: 'Shopping' }).click();
  await expect(topics(page)).toHaveText(['Eggs']);

  await page.locator('.note', { hasText: 'Eggs' }).click();
  await page.getByRole('button', { name: 'Move' }).click();
  await page.getByRole('menuitem', { name: 'New group…' }).click();
  await expect(page.getByRole('tab', { name: 'Group 3' })).toBeVisible();
  await expect(page.getByText('No notes yet.')).toBeVisible();

  await page.getByRole('tab', { name: /Shopping/ }).click();
  await expect(topics(page)).toHaveText(['Bread']);
  await page.getByRole('tab', { name: /Shopping/ }).click();
  await page.getByRole('button', { name: 'Edit group' }).click();
  await page.getByLabel('Name').fill('Groceries');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('tab', { name: /Groceries/ })).toBeVisible();

  await page.getByRole('tab', { name: /Groceries/ }).click();
  await page.getByRole('button', { name: 'Delete group' }).click();
  await page.getByRole('button', { name: 'Confirm' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Delete "Groceries" and its 1 note?');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('tab', { name: /Groceries/ })).toBeVisible();

  await page.getByRole('button', { name: 'Delete group' }).click();
  await page.getByRole('button', { name: 'Confirm' }).click();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('tab')).toHaveText(['General', 'Group 3']);
  await expect(page.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true');
});

test('shows notes added on another device', async ({ page, browser, request }) => {
  const explorationId = await newChat(request);
  await page.goto(`/e/${explorationId}/notes`);
  await expect(page.getByText('No notes yet.')).toBeVisible();

  const other = await (await browser.newContext()).newPage();
  await other.goto(`/e/${explorationId}/notes`);
  await addNote(other, 'From the phone');
  await expect(topics(page)).toHaveText(['From the phone']);
  await other.context().close();
});

test('opens a note from a link', async ({ page, request }) => {
  const explorationId = await newChat(request);
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, { data: {} })
  ).json();
  await request.post(`/api/explorations/${explorationId}/note-groups`, {
    data: { name: 'Other' },
  });
  const note = await (
    await request.post(`/api/explorations/${explorationId}/notes`, {
      data: { groupId: group.id, topic: 'Linked' },
    })
  ).json();
  await page.goto(`/e/${explorationId}/notes?group=missing#n-${note.id}`);
  await expect(page.locator(`#n-${note.id}`)).toHaveClass(/selected/);
});

test('opens a related note from a link in another note', async ({ page, request }) => {
  const explorationId = await newChat(request);
  const [first, second] = await Promise.all(
    ['General', 'Other'].map(async (name) =>
      (
        await request.post(`/api/explorations/${explorationId}/note-groups`, { data: { name } })
      ).json(),
    ),
  );
  const linked = await (
    await request.post(`/api/explorations/${explorationId}/notes`, {
      data: { groupId: first.id, topic: 'Linked' },
    })
  ).json();
  await request.post(`/api/explorations/${explorationId}/notes`, {
    data: {
      groupId: second.id,
      topic: 'Mentions it',
      description: `See [Linked](#n-${linked.id})`,
    },
  });
  await page.goto(`/e/${explorationId}/notes?group=${second.id}`);
  await page.getByRole('link', { name: 'Linked' }).click();
  await expect(page.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator(`#n-${linked.id}`)).toHaveClass(/selected/);
});

test('copies the id of a selected note', async ({ page, context, request }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const explorationId = await newChat(request);
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, { data: {} })
  ).json();
  const note = await (
    await request.post(`/api/explorations/${explorationId}/notes`, {
      data: { groupId: group.id, topic: 'Discuss me' },
    })
  ).json();
  await page.goto(`/e/${explorationId}/notes`);
  await expect(page.locator('.note-meta')).toHaveCount(0);
  await page.getByText('Discuss me').click();
  await expect(page.locator('.note-meta code')).toHaveText(note.id);
  await page.getByRole('button', { name: 'Copy ID' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(note.id);
  await expect(page.locator(`#n-${note.id}`)).toHaveClass(/selected/);
});

test('ticks checklist notes, sorts them and drags them into place', async ({
  page,
  context,
  request,
}) => {
  const explorationId = await newChat(request);
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, {
      data: { name: 'Shopping', checklist: true },
    })
  ).json();
  for (const topic of ['Lemon', 'Milk', 'Chocolate']) {
    await request.post(`/api/explorations/${explorationId}/notes`, {
      data: { groupId: group.id, topic, description: topic === 'Lemon' ? 'Two, unwaxed.' : '' },
    });
  }
  await page.goto(`/e/${explorationId}/notes`);
  await expect(topics(page)).toHaveText(['Lemon', 'Milk', 'Chocolate']);

  const lemon = page.locator('.note', { hasText: 'Lemon' });
  await lemon.click();
  await expect(lemon).not.toHaveClass(/expanded/);
  await lemon.getByRole('button', { name: 'Expand' }).click();
  await expect(lemon).toHaveClass(/expanded/);

  await page.locator('.note', { hasText: 'Milk' }).click();
  await page.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(page.locator('.note', { hasText: 'Milk' })).toHaveClass(/checked/);
  await expect(page.locator('.note', { hasText: 'Milk' })).not.toHaveClass(/selected/);
  await page.getByRole('button', { name: 'Unchecked first' }).click();
  await expect(topics(page)).toHaveText(['Lemon', 'Chocolate', 'Milk']);
  await page.reload();
  await expect(topics(page)).toHaveText(['Lemon', 'Chocolate', 'Milk']);
  await page.getByRole('button', { name: 'Original order' }).click();
  await expect(topics(page)).toHaveText(['Lemon', 'Milk', 'Chocolate']);

  await page.locator('.note', { hasText: 'Chocolate' }).click();
  const handle = page.getByRole('button', { name: 'Drag to reorder' });
  const box = (await handle.boundingBox())!;
  const top = (await page.locator('.note', { hasText: 'Lemon' }).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, top.y + 4, { steps: 8 });
  await expect(page.locator('.drop-line')).toBeVisible();
  await page.mouse.up();
  await expect(topics(page)).toHaveText(['Chocolate', 'Lemon', 'Milk']);
  await page.reload();
  await expect(topics(page)).toHaveText(['Chocolate', 'Lemon', 'Milk']);

  await context.setOffline(true);
  await page.locator('.note', { hasText: 'Lemon' }).click();
  await page.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(page.locator('.note', { hasText: 'Lemon' })).toContainText('not sent yet');
  await context.setOffline(false);
  await expect(page.locator('.note', { hasText: 'Lemon' })).not.toContainText('not sent yet', {
    timeout: 10_000,
  });
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  expect(
    snapshot.notes
      .filter((each: { checked: boolean }) => each.checked)
      .map((each: { topic: string }) => each.topic),
  ).toEqual(expect.arrayContaining(['Lemon', 'Milk']));
});

test('turns a note comment into a note on Submit', async ({ page, request }) => {
  const explorationId = await answeredChat(request);
  await request.post(`/api/explorations/${explorationId}/note-groups`, {
    data: { name: 'Facts' },
  });
  await request.post(`/api/explorations/${explorationId}/note-groups`, {
    data: { name: 'Backlog' },
  });
  await page.goto(`/e/${explorationId}?view=thread`);
  await selectAnswer(page);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await chooseCommentType(page.locator('.comment-editor'), 'Note');
  await page.getByLabel('Note group').selectOption({ label: 'Backlog' });
  await page.getByPlaceholder('Your comment').fill('Check this later');
  await page.keyboard.press('ControlOrMeta+Enter');

  const card = page.locator('.comment-card.note');
  await expect(card).toContainText('Note');
  await expect(page.locator('.reply-bar .summary')).toHaveText('1 note');
  await page.getByRole('button', { name: 'Submit' }).click();
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(card).toContainText('saved');
  await expect(page.locator('.queued-submission')).toHaveCount(0);

  await card.getByRole('button', { name: 'Open the note' }).click();
  await expect(page).toHaveURL(new RegExp(`/e/${explorationId}/notes\\?group=.*#n-`));
  await expect(page.getByRole('tab', { name: 'Backlog' })).toHaveAttribute('aria-selected', 'true');
  const note = page.locator('.note.selected');
  await expect(note.locator('.topic')).toHaveText('Preparing topic…');
  await expect(note.locator('.description')).toContainText('Check this later');
});

test('makes the new group a note comment asks for only on Submit', async ({ page, request }) => {
  const explorationId = await answeredChat(request);
  await request.post(`/api/explorations/${explorationId}/note-groups`, {
    data: { name: 'Facts' },
  });
  const groupNames = async () =>
    (await (await request.get(`/api/explorations/${explorationId}`)).json()).noteGroups.map(
      (group: { name: string }) => group.name,
    );
  await page.goto(`/e/${explorationId}?view=thread`);
  await selectAnswer(page);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await chooseCommentType(page.locator('.comment-editor'), 'Note');
  await expect(page.getByLabel('Note group')).toHaveValue(/.+/);
  await page.getByLabel('Note group').selectOption({ label: 'Group 2 (new)' });
  await page.getByPlaceholder('Your comment').fill('In a group of its own');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.locator('.reply-bar .summary')).toHaveText('1 note');
  expect(await groupNames()).toEqual(['Facts']);

  await page.getByRole('button', { name: 'Submit' }).click();
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.locator('.comment-card.note')).toContainText('saved');
  expect(await groupNames()).toEqual(['Facts', 'Group 2']);
});

test('shows the topic Claude writes, and deletes a note once its request is approved', async ({
  page,
  request,
}) => {
  const explorationId = await newChat(request);
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, { data: {} })
  ).json();
  const create = async (body: object) =>
    (
      await request.post(`/api/explorations/${explorationId}/notes`, {
        data: { groupId: group.id, ...body },
      })
    ).json();
  const unnamed = await create({ description: 'Bread for the weekend' });
  const doomed = await create({ topic: 'Old idea' });
  await create({ topic: 'Keeper' });
  await page.goto(`/e/${explorationId}/notes`);
  await expect(topics(page)).toHaveText(['Preparing topic…', 'Old idea', 'Keeper']);

  await attachFakeSession(request, explorationId);
  const asClaude = (tool: string, args: object) =>
    request.post(`/api/internal/explorations/${explorationId}/requests`, {
      data: { shimId: 'e2e-shim', tool, args },
    });
  // The topic of a note the user saved without one is written at once.
  await request.post(`/api/internal/notes/${unnamed.id}/topic`, {
    data: { shimId: 'e2e-shim', topic: 'Bread' },
  });
  await expect(topics(page)).toHaveText(['Bread', 'Old idea', 'Keeper']);
  // A deletion waits for the user's approval on a card in the main fork.
  await asClaude('request_note_deletion', { noteId: doomed.id });
  await detachFakeSession(request);
  await expect(topics(page)).toHaveText(['Bread', 'Old idea', 'Keeper']);
  await expect(page.locator('.deletion-notice')).toHaveCount(0);

  await page.goto(`/e/${explorationId}?view=thread`);
  const card = page.locator('.request-card.waiting');
  await expect(card).toContainText('Delete note "Old idea"');
  await card.getByRole('button', { name: 'Approve 1' }).click();
  await card.getByRole('button', { name: 'Sure?' }).click();
  await expect(page.locator('.request-card')).toContainText('Approved 1 of 1');
  await page.goto(`/e/${explorationId}/notes`);
  await expect(topics(page)).toHaveText(['Bread', 'Keeper']);
});

test(
  'reads an expanded note aloud, from the start or from a tapped block',
  { tag: '@speech' },
  async ({ page, request }) => {
    const explorationId = await newChat(request);
    const group = await (
      await request.post(`/api/explorations/${explorationId}/note-groups`, { data: {} })
    ).json();
    const note = await (
      await request.post(`/api/explorations/${explorationId}/notes`, {
        data: {
          groupId: group.id,
          topic: 'Read me',
          description: 'First paragraph.\n\nSecond paragraph.\n\nThird paragraph.',
        },
      })
    ).json();
    await page.goto(`/e/${explorationId}/notes`);
    const item = page.locator(`#n-${note.id}`);
    const player = page.getByRole('region', { name: 'Reading aloud' });
    const paragraph = (text: string) => item.locator('.description p', { hasText: text });

    await item.click();
    await expect(item.getByRole('button', { name: 'Expand' })).toHaveCount(0);
    await item.getByRole('button', { name: 'Listen' }).click();
    await expect(player.locator('.block-count')).toHaveText('1/3');
    await expect(paragraph('First')).toHaveClass(/speaking/);
    await expect(item.getByRole('button', { name: 'Pause' }).first()).toBeVisible();

    await paragraph('Third').click();
    await expect(item).toHaveClass(/selected/);
    await expect(paragraph('Third')).toHaveClass(/picked/);
    await item.getByRole('button', { name: 'Read aloud from here' }).click();
    await expect(player.locator('.block-count')).toHaveText('3/3');
    await expect(paragraph('Third')).toHaveClass(/speaking/);

    await player.getByRole('button', { name: 'Pause' }).click();
    await expect(item).toHaveClass(/selected/);
    await page.getByRole('link', { name: 'Chat', exact: true }).click();
    await expect(player).toHaveCount(0);
  },
);

test(
  'copies a tapped block or a selection of a note as a quote naming the note',
  { tag: '@speech' },
  async ({ page, context, request }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const explorationId = await newChat(request);
    const group = await (
      await request.post(`/api/explorations/${explorationId}/note-groups`, { data: {} })
    ).json();
    const note = await (
      await request.post(`/api/explorations/${explorationId}/notes`, {
        data: {
          groupId: group.id,
          topic: 'Quote me',
          description: 'First paragraph.\n\nSecond paragraph with **bold** words.',
        },
      })
    ).json();
    await page.goto(`/e/${explorationId}/notes`);
    const item = page.locator(`#n-${note.id}`);
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

    await item.click();
    await item.locator('.description p', { hasText: 'Second' }).click();
    await item.getByRole('button', { name: 'Copy as a quote' }).click();
    await expect(item.getByRole('button', { name: 'Copied' })).toBeVisible();
    await expect
      .poll(clipboard)
      .toBe(`From the note "Quote me" (id ${note.id}):\n\n> Second paragraph with bold words.`);

    await item.locator('.description p', { hasText: 'First' }).evaluate((paragraph) => {
      const range = document.createRange();
      range.setStart(paragraph.firstChild!, 6);
      range.setEnd(paragraph.firstChild!, 15);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
    });
    const first = (await item.locator('.description p', { hasText: 'First' }).boundingBox())!;
    const copyButton = (await item.getByRole('button', { name: 'Copy as a quote' }).boundingBox())!;
    const playButton = (await item
      .getByRole('button', { name: 'Read aloud from here' })
      .boundingBox())!;
    expect(copyButton.y).toBeGreaterThanOrEqual(first.y + first.height);
    expect(playButton.y).toBe(copyButton.y);
    expect(playButton.x).toBeGreaterThan(copyButton.x);
    await item.getByRole('button', { name: 'Copy as a quote' }).click();
    await expect.poll(clipboard).toBe(`From the note "Quote me" (id ${note.id}):\n\n> paragraph`);
  },
);

test('starts a fork about a note from the note', { tag: '@speech' }, async ({ page, request }) => {
  const explorationId = await answeredChat(request);
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, { data: {} })
  ).json();
  const note = await (
    await request.post(`/api/explorations/${explorationId}/notes`, {
      data: { groupId: group.id, topic: 'Cache headers' },
    })
  ).json();
  await page.goto(`/e/${explorationId}/notes`);
  const item = page.locator(`#n-${note.id}`);
  await item.click();
  await item.getByRole('button', { name: 'New fork' }).click();
  const message = item.getByRole('textbox', { name: 'Message for the new fork' });
  await expect(message).toBeFocused();
  await expect(item.getByRole('button', { name: 'Create fork' })).toBeDisabled();
  await message.fill('Which headers should we send?');
  await expect(item.getByRole('button', { name: 'Listen' })).toBeVisible();
  await expect(item).toHaveClass(/selected/);
  await item.getByRole('button', { name: 'Create fork' }).click();
  await expect(page).toHaveURL(new RegExp(`/e/${explorationId}/f/fork_[a-z0-9]+\\?view=thread$`));
  const forkId = new URL(page.url()).pathname.split('/').at(-1);
  await expect(page.locator('.queued-submission')).toContainText('Queued');
  await expect(page.locator('.queued-submission')).not.toContainText('as a new fork');

  await expect
    .poll(async () => {
      const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
      return snapshot.queuedSubmissions.map(
        (submission: { forkId: string; globalMessage: string }) => [
          submission.forkId,
          submission.globalMessage,
        ],
      );
    })
    .toEqual([
      [
        forkId,
        `Regarding note [Cache headers](/e/${explorationId}/notes#n-${note.id}) (id \`${note.id}\`):\n\nWhich headers should we send?`,
      ],
    ]);
  await page.getByRole('link', { name: 'Chat', exact: true }).click();
  await expect(page.locator('.fork-box')).toHaveCount(2);
});

test('drops a dragged note where the finger is, with the note faded in its place', async ({
  page,
  request,
}) => {
  const explorationId = await newChat(request);
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, { data: {} })
  ).json();
  for (const topic of ['First', 'Second', 'Third']) {
    await request.post(`/api/explorations/${explorationId}/notes`, {
      data: {
        groupId: group.id,
        topic,
        description: topic === 'First' ? Array(6).fill('A long line.').join('\n\n') : '',
      },
    });
  }
  await page.goto(`/e/${explorationId}/notes`);
  await expect(topics(page)).toHaveText(['First', 'Second', 'Third']);
  const first = page.locator('.note', { hasText: 'First' });
  await first.click();
  const handle = (await first.getByRole('button', { name: 'Drag to reorder' }).boundingBox())!;
  const second = (await page.locator('.note', { hasText: 'Second' }).boundingBox())!;
  const x = handle.x + handle.width / 2;

  await page.mouse.move(x, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, handle.y + 40, { steps: 4 });
  await expect(first).toHaveCSS('opacity', '0.3');
  const overItself = (await page.locator('.drop-line').boundingBox())!;
  expect(Math.abs(overItself.y - (handle.y + 40))).toBeLessThan(4);

  const target = second.y + second.height * 0.75;
  await page.mouse.move(x, target, { steps: 8 });
  const line = (await page.locator('.drop-line').boundingBox())!;
  expect(Math.abs(line.y - (second.y + second.height))).toBeLessThan(12);
  await page.mouse.up();
  await expect(topics(page)).toHaveText(['Second', 'First', 'Third']);
});

test('shows every group in expanded mode and drags one to the start', async ({ page, request }) => {
  const explorationId = await newChat(request);
  for (const name of ['Shopping', 'Work', 'Ideas']) {
    await request.post(`/api/explorations/${explorationId}/note-groups`, { data: { name } });
  }
  const chips = page.getByRole('tab');
  await page.goto(`/e/${explorationId}/notes`);
  await expect(chips).toHaveText(['Shopping', 'Work', 'Ideas']);
  await expect(page.getByRole('button', { name: /^Drag .* to reorder$/ })).toHaveCount(0);

  await page.getByRole('button', { name: 'Show all groups' }).click();
  const handle = page.getByRole('button', { name: 'Drag Ideas to reorder' });
  const box = (await handle.boundingBox())!;
  const top = (await chips.first().boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, top.y + 2, { steps: 8 });
  await expect(page.locator('.group-strip .drop-line')).toBeVisible();
  await page.mouse.up();
  await expect(chips).toHaveText(['Ideas', 'Shopping', 'Work']);

  await page.reload();
  await expect(chips).toHaveText(['Ideas', 'Shopping', 'Work']);
  await expect(page.getByRole('button', { name: 'Show all groups' })).toBeVisible();
});

test('shows categories as sections that fold, rename and hide, keeping their place', async ({
  page,
  request,
}) => {
  const explorationId = await newChat(request);
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, {
      data: { name: 'Shopping' },
    })
  ).json();
  const ids: Record<string, string> = {};
  for (const [topic, category] of [
    ['Milk', 'Dairy'],
    ['Apple', 'Fruit'],
    ['Cheese', 'Dairy'],
    ['Bread', undefined],
  ] as const) {
    const created = await (
      await request.post(`/api/explorations/${explorationId}/notes`, {
        data: { groupId: group.id, topic, category },
      })
    ).json();
    ids[topic] = created.id;
  }
  await request.post(`/api/notes/${ids.Milk}/reorder`, { data: { afterNoteId: null } });
  const headings = page.locator('.category-heading .name');

  await page.goto(`/e/${explorationId}/notes`);
  await expect(headings).toHaveText(['Dairy', 'Fruit']);
  await expect(topics(page)).toHaveText(['Bread', 'Milk', 'Cheese', 'Apple']);

  await page.getByRole('button', { name: 'Hide category Dairy' }).click();
  await expect(topics(page)).toHaveText(['Bread', 'Apple']);
  await page.reload();
  await expect(topics(page)).toHaveText(['Bread', 'Apple']);
  await page.getByRole('button', { name: 'Show category Dairy' }).click();

  await page.getByRole('button', { name: '+ New note' }).click();
  await page.getByLabel('Topic').fill('Yoghurt');
  await page.getByLabel('Category', { exact: true }).fill('Dairy');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(headings).toHaveText(['Dairy', 'Fruit']);
  await expect(topics(page)).toHaveText(['Bread', 'Milk', 'Cheese', 'Yoghurt', 'Apple']);

  await page
    .locator('.category-heading', { hasText: 'Dairy' })
    .getByRole('button', {
      name: 'Rename',
    })
    .click();
  await page.getByLabel('Category name').fill('Nabiał');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(headings).toHaveText(['Nabiał', 'Fruit']);
  await expect(topics(page)).toHaveText(['Bread', 'Milk', 'Cheese', 'Yoghurt', 'Apple']);
  await page.reload();
  await expect(headings).toHaveText(['Nabiał', 'Fruit']);
  await expect(topics(page)).toHaveText(['Bread', 'Milk', 'Cheese', 'Yoghurt', 'Apple']);

  await page.locator('.note', { hasText: 'Yoghurt' }).click();
  const handle = page.getByRole('button', { name: 'Drag to reorder' });
  const box = (await handle.boundingBox())!;
  const top = (await page.locator('.note', { hasText: 'Milk' }).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, top.y + 4, { steps: 8 });
  await expect(page.locator('.drop-line')).toBeVisible();
  await page.mouse.up();
  await expect(topics(page)).toHaveText(['Bread', 'Yoghurt', 'Milk', 'Cheese', 'Apple']);
  await expect(headings).toHaveText(['Nabiał', 'Fruit']);

  await page.getByRole('button', { name: 'Hide categories' }).click();
  await expect(headings).toHaveCount(0);
  await expect(topics(page)).toHaveText(['Yoghurt', 'Milk', 'Cheese', 'Apple', 'Bread']);
  await page.reload();
  await expect(headings).toHaveCount(0);
  await page.getByRole('button', { name: 'Hide categories' }).click();
  await expect(headings).toHaveText(['Nabiał', 'Fruit']);
});

test('adds a note inside a category from its own button, and folds from anywhere on its row', async ({
  page,
  request,
}) => {
  const explorationId = await newChat(request);
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, {
      data: { name: 'Shopping' },
    })
  ).json();
  for (const [topic, category] of [
    ['Milk', 'Dairy'],
    ['Apple', 'Fruit'],
    ['Bread', undefined],
  ] as const) {
    await request.post(`/api/explorations/${explorationId}/notes`, {
      data: { groupId: group.id, topic, category },
    });
  }

  await page.goto(`/e/${explorationId}/notes`);
  await expect(topics(page)).toHaveText(['Bread', 'Milk', 'Apple']);
  await expect(page.getByRole('button', { name: '+ New note' })).toHaveCount(1);

  await page.getByRole('button', { name: 'New note in Fruit' }).click();
  await expect(page.getByLabel('Category', { exact: true })).toHaveValue('Fruit');
  await page.getByLabel('Topic').fill('Pear');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(topics(page)).toHaveText(['Bread', 'Milk', 'Apple', 'Pear']);
  await page.reload();
  await expect(topics(page)).toHaveText(['Bread', 'Milk', 'Apple', 'Pear']);

  const fruit = page.getByRole('button', { name: 'Hide category Fruit' });
  const row = (await fruit.boundingBox())!;
  await page.mouse.click(row.x + row.width - 8, row.y + row.height / 2);
  await expect(topics(page)).toHaveText(['Bread', 'Milk']);
  await expect(page.getByRole('button', { name: 'New note in Fruit' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show category Fruit' }).click();
  await expect(topics(page)).toHaveText(['Bread', 'Milk', 'Apple', 'Pear']);
});

test('a note draft shows its group, and the group can change while editing', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  for (const name of ['Facts', 'Backlog']) {
    await request.post(`/api/explorations/${explorationId}/note-groups`, { data: { name } });
  }
  await page.goto(`/e/${explorationId}?view=thread`);
  await selectAnswer(page);
  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await chooseCommentType(page.locator('.comment-editor'), 'Note');
  await page.getByPlaceholder('Your comment').fill('Check this later');
  await page.keyboard.press('ControlOrMeta+Enter');

  const card = page.locator('.comment-card.note.draft');
  await expect(card.getByLabel('Note group')).toHaveCount(0);
  const shown = await card.locator('.group-field .value').innerText();
  await card.getByRole('button', { name: 'Edit' }).click();
  const other = shown.includes('Backlog') ? 'Facts' : 'Backlog';
  await card.getByLabel('Note group').selectOption({ label: other });
  await card.getByRole('button', { name: 'Save' }).click();
  await expect(card.locator('.group-field .value')).toHaveText(other);
});

test.describe('on a wide screen', () => {
  test.use({ viewport: { width: 1700, height: 900 } });

  test('an expanded note editor stays inside the notes column, beside the chats list', async ({
    page,
    request,
  }) => {
    const explorationId = await newChat(request);
    await page.goto(`/e/${explorationId}/notes`);
    await expect(page.locator('.chats-column')).toBeVisible();
    await page.getByRole('button', { name: '+ New note' }).click();
    await page.getByLabel('Topic').fill('A long note');
    await page.locator('.note-editor').getByRole('button', { name: 'Expand' }).click();

    const column = (await page.locator('.main-column').boundingBox())!;
    const box = (await page.locator('.note-editor').boundingBox())!;
    expect(column.x).toBeGreaterThan(0);
    expect(box.x).toBeGreaterThanOrEqual(column.x - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(column.x + column.width + 1);
  });
});
