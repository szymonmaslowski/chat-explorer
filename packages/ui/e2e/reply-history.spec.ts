import { expect } from '@playwright/test';
import {
  answeredChat,
  attachFakeSession,
  deliverAndAnswer,
  detachFakeSession,
  test,
} from './helpers';

test('ArrowUp brings back the messages sent in the fork, ArrowDown returns to the draft', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}`);
  const box = page.getByPlaceholder('Reply to Claude');

  await attachFakeSession(request, explorationId);
  for (const message of ['First question', 'Second question']) {
    await box.fill(message);
    await page.getByRole('button', { name: 'Submit' }).click();
    await expect(box).toHaveValue('');
    await expect(page.locator('.message', { hasText: message })).toBeVisible();
    await deliverAndAnswer(request, explorationId, `About the ${message.toLowerCase()}.`);
  }
  await detachFakeSession(request);
  await expect(page.getByText('About the second question.')).toBeVisible();

  await box.fill('Half typed');
  await box.press('ArrowUp');
  await expect(box).toHaveValue('Second question');
  await box.press('ArrowUp');
  await expect(box).toHaveValue('First question');
  await box.press('ArrowDown');
  await expect(box).toHaveValue('Second question');
  await box.press('ArrowDown');
  await expect(box).toHaveValue('Half typed');

  // On a line below the first, ArrowUp moves the caret as usual.
  await box.fill('Line one\nLine two');
  await box.press('ArrowUp');
  await expect(box).toHaveValue('Line one\nLine two');
});

test('ArrowUp also brings back a message still queued for Claude', async ({ page, request }) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}`);
  const box = page.getByPlaceholder('Reply to Claude');
  // No session is attached, so the message waits in the queue.
  await box.fill('Still waiting');
  await page.getByRole('button', { name: 'Submit' }).click();
  await expect(box).toHaveValue('');
  await expect(page.locator('.message', { hasText: 'Still waiting' })).toBeVisible();

  await box.press('ArrowUp');
  await expect(box).toHaveValue('Still waiting');
});

// One paragraph, no line breaks, long enough to wrap onto several lines on screen.
const paragraph = Array.from(
  { length: 6 },
  (_, index) =>
    `Sentence ${index + 1} of a long paragraph that wraps onto the next line on screen.`,
).join(' ');

for (const width of [1280, 390]) {
  test(`At ${width} px, the arrows move through a wrapped paragraph's lines before changing message`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width, height: 860 });
    const explorationId = await answeredChat(request);
    await page.goto(`/e/${explorationId}`);
    const box = page.getByPlaceholder('Reply to Claude');
    // No session is attached, so both messages wait in the queue and still count as sent.
    for (const message of ['Short question', paragraph]) {
      await box.fill(message);
      await page.getByRole('button', { name: 'Submit' }).click();
      await expect(box).toHaveValue('');
    }
    const caret = () => box.evaluate((element: HTMLTextAreaElement) => element.selectionStart);
    const placeCaret = (position: number) =>
      box.evaluate(
        (element: HTMLTextAreaElement, at) => element.setSelectionRange(at, at),
        position,
      );

    await box.press('ArrowUp');
    await expect(box).toHaveValue(paragraph);
    expect(await caret()).toBe(paragraph.length);

    // From the last line on screen, ArrowUp moves the caret up instead of bringing a message back.
    await box.press('ArrowUp');
    await expect(box).toHaveValue(paragraph);
    expect(await caret()).toBeLessThan(paragraph.length);
    let linesWalked = 1;
    while ((await box.inputValue()) === paragraph && linesWalked < 20) {
      await box.press('ArrowUp');
      linesWalked += 1;
    }
    await expect(box).toHaveValue('Short question');
    expect(linesWalked).toBeGreaterThan(2);

    // Going forward, the paragraph comes back with the caret at its start, and ArrowDown walks
    // down its lines; from its second-last line it still moves the caret.
    await box.press('ArrowDown');
    await expect(box).toHaveValue(paragraph);
    expect(await caret()).toBe(0);
    await placeCaret(paragraph.indexOf('Sentence 2'));
    await box.press('ArrowDown');
    await expect(box).toHaveValue(paragraph);
    expect(await caret()).toBeGreaterThan(paragraph.indexOf('Sentence 2'));
    let downPresses = 0;
    while ((await box.inputValue()) === paragraph && downPresses < 20) {
      await box.press('ArrowDown');
      downPresses += 1;
    }
    await expect(box).toHaveValue('');
  });
}

test('The first and last lines follow the box when its width changes', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}`);
  const box = page.getByPlaceholder('Reply to Claude');
  await box.fill('Sent before');
  await page.getByRole('button', { name: 'Submit' }).click();
  await expect(box).toHaveValue('');

  // A sentence that fits one line on a wide screen wraps at phone width.
  const sentence = 'A sentence that fits on one line here but wraps on a phone.';
  await box.fill(sentence);
  await page.setViewportSize({ width: 320, height: 860 });
  await box.press('ArrowUp');
  await expect(box).toHaveValue(sentence);

  await page.setViewportSize({ width: 1280, height: 860 });
  await box.press('End');
  await box.press('ArrowUp');
  await expect(box).toHaveValue('Sent before');

  // Expanded, the box is taller and wider, and a wrapped paragraph still walks its lines.
  await box.press('ArrowDown');
  await page.getByRole('button', { name: 'Expand' }).click();
  await box.fill(paragraph.repeat(2));
  await box.press('ArrowUp');
  await expect(box).toHaveValue(paragraph.repeat(2));
});

test('An empty box brings back the last message on ArrowUp', async ({ page, request }) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}`);
  const box = page.getByPlaceholder('Reply to Claude');
  await box.fill('Only message');
  await page.getByRole('button', { name: 'Submit' }).click();
  await expect(box).toHaveValue('');
  await box.press('ArrowUp');
  await expect(box).toHaveValue('Only message');
  await box.press('ArrowDown');
  await expect(box).toHaveValue('');
});
