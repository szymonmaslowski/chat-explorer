import { expect, type Page } from '@playwright/test';
import { openSeededExploration, test } from './helpers';

// Silence the length of `seconds`, so these tests run where no speech engine is installed.
function silentWav(seconds: number, sampleRate = 8_000) {
  const sampleCount = seconds * sampleRate;
  const wav = Buffer.alloc(44 + sampleCount * 2);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + sampleCount * 2, 4);
  wav.write('WAVEfmt ', 8, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(sampleCount * 2, 40);
  return wav;
}

async function fakeSpeechEngine(page: Page) {
  await page.route('**/api/settings', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), speech: true } });
  });
  const audio = silentWav(20);
  await page.route('**/api/speech', (route) =>
    route.fulfill({ contentType: 'audio/wav', body: audio }),
  );
}

async function openPlayer(page: Page) {
  await fakeSpeechEngine(page);
  await openSeededExploration(page);
  await page
    .locator('.message.assistant')
    .first()
    .getByRole('button', { name: 'Read aloud', exact: true })
    .click();
  const player = page.getByRole('region', { name: 'Reading aloud' });
  await expect(player.locator('.time')).not.toHaveText('Preparing…');
  return player;
}

for (const width of [320, 360, 390, 430]) {
  test.describe(`on a phone ${width} px wide`, () => {
    test.use({ viewport: { width, height: 800 }, hasTouch: true });

    test('the player fits the screen', async ({ page }) => {
      const player = await openPlayer(page);
      const overflow = await player.evaluate((section) => {
        const edge = section.getBoundingClientRect().right;
        const parts = [...section.querySelectorAll<HTMLElement>('button, .time, .block-count')];
        return {
          page: document.documentElement.scrollWidth - window.innerWidth,
          parts: parts
            .map((part) => ({
              name: part.getAttribute('aria-label') ?? part.textContent?.trim(),
              past: Math.round(part.getBoundingClientRect().right - edge),
            }))
            .filter((part) => part.past > 0),
        };
      });
      expect(overflow).toEqual({ page: 0, parts: [] });
    });
  });
}

test('restarts the current block from its start', async ({ page }) => {
  const player = await openPlayer(page);
  const slider = player.getByRole('slider');
  await player.getByRole('button', { name: 'Next block' }).click();
  await expect(player.locator('.block-count')).toHaveText('2/5');
  await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(1.5);
  await player.getByRole('button', { name: 'Pause' }).click();

  await player.getByRole('button', { name: 'Restart block' }).click();
  await expect(player.getByRole('button', { name: 'Pause' })).toBeVisible();
  await expect.poll(async () => Number(await slider.inputValue())).toBeLessThan(1);
  await expect(player.locator('.block-count')).toHaveText('2/5');
});

test('keeps skipping, speed and keep reading in one menu', async ({ page }) => {
  const player = await openPlayer(page);
  const slider = player.getByRole('slider');
  await expect(player.getByRole('button', { name: 'Reading speed' })).toHaveCount(0);
  await player.getByRole('button', { name: 'Pause' }).click();

  await player.getByRole('button', { name: 'More reading controls' }).click();
  const menu = player.getByRole('menu', { name: 'More reading controls' });
  const speed = menu.getByRole('menuitem', { name: 'Reading speed' });
  await expect(speed).toContainText('1×');
  await speed.click();
  await expect(speed).toContainText('1.1×');

  const chain = menu.getByRole('menuitemcheckbox', { name: 'Keep reading' });
  await expect(chain).toHaveAttribute('aria-checked', 'true');
  await chain.click();
  await expect(chain).toHaveAttribute('aria-checked', 'false');

  const start = Number(await slider.inputValue());
  const forward = menu.getByRole('menuitem', { name: 'Forward 5 seconds' });
  await forward.click();
  await forward.click();
  await forward.click();
  await menu.getByRole('menuitem', { name: 'Back 5 seconds' }).click();
  await expect.poll(async () => Number(await slider.inputValue())).toBeCloseTo(start + 10, 0);
  await expect(menu).toBeVisible();

  await page.locator('.message.assistant .content p').first().click();
  await expect(menu).toHaveCount(0);

  await player.getByRole('button', { name: 'More reading controls' }).click();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(player).toBeVisible();
});

test('the reading menu works from the keyboard', async ({ page }) => {
  const player = await openPlayer(page);
  const button = player.getByRole('button', { name: 'More reading controls' });
  const menu = player.getByRole('menu', { name: 'More reading controls' });

  await button.focus();
  await page.keyboard.press('Enter');
  await expect(menu.getByRole('menuitem', { name: 'Back 5 seconds' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'Forward 5 seconds' })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Keep reading' })).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(button).toBeFocused();
});
