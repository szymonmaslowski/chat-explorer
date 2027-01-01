import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, test } from './helpers';

async function addGroup(request: APIRequestContext, explorationId: string) {
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, { data: {} })
  ).json();
  return group.id as string;
}

async function addNote(
  request: APIRequestContext,
  explorationId: string,
  data: { groupId: string; topic?: string; description?: string },
) {
  const note = await (
    await request.post(`/api/explorations/${explorationId}/notes`, { data })
  ).json();
  return note.id as string;
}

// A chat whose answer names its note by id, by a pasted address and by a link with words, a note
// with no topic, a note that names the first, and notes the page must leave as written: one that
// does not exist, one in code and one of another chat. The notes share a group, so the Notes page
// shows them together.
async function chatWithNotes(request: APIRequestContext) {
  const other = await (
    await request.post('/api/explorations', { data: { message: 'Another chat' } })
  ).json();
  const otherNoteId = await addNote(request, other.explorationId, {
    groupId: await addGroup(request, other.explorationId),
    topic: 'Elsewhere',
  });
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Name my notes' } })
  ).json();
  const groupId = await addGroup(request, explorationId);
  const noteId = await addNote(request, explorationId, {
    groupId,
    topic: 'Cache rules',
    description: 'Keep it warm.',
  });
  const untitledId = await addNote(request, explorationId, {
    groupId,
    description: 'One two three four five six seven eight',
  });
  const namingId = await addNote(request, explorationId, {
    groupId,
    topic: 'Follow-up',
    description: `Builds on ${noteId}.`,
  });
  const answer = [
    `The note is ${noteId}.`,
    `Pasted: https://some-machine.example.net/e/${explorationId}/notes#n-${noteId}`,
    `[the cache note](/e/${explorationId}/notes#n-${noteId}) keeps its words.`,
    `Untitled: ${untitledId}`,
    `Not chips: note_zzzzzzzzzz, \`${noteId}\`, ${otherNoteId} and /e/${other.explorationId}/notes#n-${otherNoteId}.`,
  ].join('\n\n');
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, answer);
  await detachFakeSession(request);
  return {
    explorationId: explorationId as string,
    noteId,
    untitledId,
    namingId,
    otherNoteId,
    otherChatId: other.explorationId as string,
  };
}

const answer = (page: Page) => page.locator('.message.assistant .content');

test('a note named by id, by a pasted address or by a link with words becomes a chip with its title', async ({
  page,
  request,
}) => {
  const { explorationId, noteId, untitledId } = await chatWithNotes(request);
  await page.goto(`/e/${explorationId}`);
  const chips = answer(page).locator('a.ref-chip');
  await expect(chips).toHaveCount(4);

  const shown = await chips.evaluateAll((all) =>
    all.map((chip) => ({
      id: chip.querySelector('.ref-id')?.textContent,
      title: chip.querySelector('.ref-title')?.textContent,
      href: chip.getAttribute('href'),
    })),
  );
  const href = `/e/${explorationId}/notes#n-${noteId}`;
  expect(shown).toEqual([
    { id: noteId, title: 'Cache rules', href },
    { id: noteId, title: 'Cache rules', href },
    { id: noteId, title: 'Cache rules', href },
    {
      id: untitledId,
      title: 'One two three four five six',
      href: `/e/${explorationId}/notes#n-${untitledId}`,
    },
  ]);
  const worded = answer(page).locator('a.ref-worded');
  expect(await worded.evaluate((link) => link.firstChild!.textContent)).toBe('the cache note');
});

test('an unknown note, a note in code and a note of another chat stay as written', async ({
  page,
  request,
}) => {
  const { explorationId, noteId, otherNoteId, otherChatId } = await chatWithNotes(request);
  await page.goto(`/e/${explorationId}`);
  const line = answer(page).locator('p', { hasText: 'Not chips' });
  await expect(answer(page).locator('a.ref-chip')).toHaveCount(4);

  await expect(line.locator('.ref-chip')).toHaveCount(0);
  await expect(line).toHaveText(
    `Not chips: note_zzzzzzzzzz, ${noteId}, ${otherNoteId} and /e/${otherChatId}/notes#n-${otherNoteId}.`,
  );
  await expect(line.locator('code')).toHaveText(noteId);
});

test('a click on a note chip opens the Notes page with that note selected', async ({
  page,
  request,
}) => {
  const { explorationId, noteId } = await chatWithNotes(request);
  await page.goto(`/e/${explorationId}`);

  await answer(page).locator('a.ref-chip').first().click();

  await expect(page).toHaveURL(`/e/${explorationId}/notes#n-${noteId}`);
  await expect(page.locator(`#n-${noteId}`)).toHaveClass(/selected/);
});

test('a note that names another note shows a chip in its description', async ({
  page,
  request,
}) => {
  const { explorationId, noteId, namingId } = await chatWithNotes(request);

  await page.goto(`/e/${explorationId}/notes`);

  const chip = page.locator(`#n-${namingId} .description a.ref-chip`);
  await expect(chip.locator('.ref-id')).toHaveText(noteId);
  await expect(chip.locator('.ref-title')).toHaveText('Cache rules');
});

test.describe('on a touch screen', () => {
  test.use({ hasTouch: true });

  test('a touch arms a note chip with its two buttons, and Open goes to the note', async ({
    page,
    request,
  }) => {
    const { explorationId, noteId } = await chatWithNotes(request);
    await page.goto(`/e/${explorationId}`);
    const chip = answer(page).locator('a.ref-chip').first();
    const url = page.url();

    await chip.locator('.ref-id').tap();

    expect(page.url()).toBe(url);
    await expect(chip).toHaveClass(/ref-armed/);
    await expect(chip.locator('.ref-actions').getByRole('button')).toHaveCount(2);
    await chip.getByRole('button', { name: new RegExp(`^Open ${noteId}`) }).tap();
    await expect(page).toHaveURL(`/e/${explorationId}/notes#n-${noteId}`);
    await expect(page.locator(`#n-${noteId}`)).toHaveClass(/selected/);
  });
});
