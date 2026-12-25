import { test as base, expect, chromium } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const extensionPath = path.resolve('extension');
const fixture = await readFile(new URL('./fixtures/calendar.html', import.meta.url), 'utf8');
const test = base.extend({
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: true,
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`]
    });
    // Fulfill every request locally: no account or real calendar data is involved.
    await context.route(/^https?:\/\//, route => route.fulfill({ contentType: 'text/html', body: fixture }));
    await use(context);
    await context.close();
  },
  calendar: async ({ page, context }, use) => {
    await page.goto('https://calendar.proton.me/');
    await expect(page.locator('.pcal-copy-bar')).toBeVisible();
    const cdp = await context.newCDPSession(page);
    const worlds = [];
    cdp.on('Runtime.executionContextCreated', ({ context }) => worlds.push(context));
    await cdp.send('Runtime.enable');
    const world = worlds.find(world => world.origin.startsWith('chrome-extension://'));
    expect(world, 'Content script runs in an extension isolated world').toBeTruthy();
    const evaluate = async expression => {
      const result = await cdp.send('Runtime.evaluate', {
        contextId: world.id, expression, awaitPromise: true, returnByValue: true
      });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
      return result.result.value;
    };
    const id = await evaluate('chrome.runtime.id');
    // Stub clipboard inside the extension world, never touching the user's clipboard.
    await evaluate(`Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async text => {
      document.body.dataset.clipboard = text;
    } })`);
    await page.evaluate(() => {
      document.body.dataset.edits = '0';
      document.body.dataset.saves = '0';
      document.addEventListener('click', event => {
        if (event.target.closest('[data-testid="event-popover:edit"]')) {
          document.body.dataset.edits = String(Number(document.body.dataset.edits) + 1);
        }
      });
      document.addEventListener('submit', event => {
        event.preventDefault();
        document.body.dataset.saves = String(Number(document.body.dataset.saves) + 1);
        document.body.dataset.savedDescription = event.target.querySelector('textarea')?.value || '';
      });
    });
    await use({ page, id, evaluate });
  }
});

async function openEditor(page) {
  await page.evaluate(() => document.body.append(document.querySelector('#editor').content.cloneNode(true)));
  await page.locator('#event-description-input').focus();
}

test('linkifies URLs without altering text or nesting existing links', async ({ calendar: { page } }) => {
  const title = page.locator('.eventpopover-title');
  await expect(title.locator('a')).toHaveCount(2);
  await expect(title.locator('a').nth(1)).toHaveJSProperty('href', 'https://www.example.org/');
  await expect(title.locator('a').first()).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(title.locator('a').first()).toHaveAttribute('target', '_blank');
  await title.evaluate(element => {
    element.innerHTML = 'Read <strong>https://example.com/a_(b).</strong> <a href="https://example.org">Existing</a> javascript:alert(1)';
  });
  await expect(title.locator('strong a')).toHaveAttribute('href', 'https://example.com/a_(b)');
  await expect(title).toHaveText('Read https://example.com/a_(b). Existing javascript:alert(1)');
  await expect(title.locator('a')).toHaveCount(2);
  await expect(title.locator('a a')).toHaveCount(0);
  await page.evaluate(() => {
    window.bubbled = false;
    document.querySelector('.eventpopover').addEventListener('click', () => { window.bubbled = true; });
    const link = document.querySelector('.eventpopover-title a');
    link.addEventListener('click', event => event.preventDefault());
    link.click();
  });
  expect(await page.evaluate(() => window.bubbled)).toBe(false);
});

test('links app URLs in titles and descriptions and respects the feature toggle', async ({ calendar: { page, evaluate } }) => {
  const title = page.locator('.eventpopover-title');
  const description = page.locator('.text-pre-wrap');
  await title.evaluate(element => { element.textContent = 'Listen (plinth://playlist/).'; });
  const text = 'Play plinth://playlist/\nOpen obsidian://open?vault=Notes&file=Plans and https://example.com.';
  await description.evaluate((element, text) => {
    element.textContent = text;
    const existing = document.createElement('a');
    existing.href = 'plinth://existing/';
    existing.textContent = 'Existing';
    element.append(existing);
  }, text);
  await expect(title.locator('a')).toHaveAttribute('href', 'plinth://playlist/');
  await expect(title).toHaveText('Listen (plinth://playlist/).');
  await expect(description.locator('a')).toHaveCount(4);
  await expect(description.locator('a').nth(0)).toHaveAttribute('href', 'plinth://playlist/');
  await expect(description.locator('a').nth(1)).toHaveAttribute('href', 'obsidian://open?vault=Notes&file=Plans');
  await expect(description.locator('a').nth(2)).toHaveAttribute('target', '_blank');
  expect(await title.locator('a').getAttribute('target')).toBeNull();
  await expect(description.locator('a a')).toHaveCount(0);
  await page.getByRole('button', { name: 'Copy description', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-clipboard', text + 'Existing');
  // Exercise the link click without launching an installed application.
  await description.evaluate(element => {
    document.body.dataset.appClickBubbled = 'false';
    element.closest('.eventpopover').addEventListener('click', () => { document.body.dataset.appClickBubbled = 'true'; });
    const link = element.querySelector('a');
    link.addEventListener('click', event => {
      event.preventDefault();
      document.body.dataset.appHref = link.href;
    });
    link.click();
  });
  await expect(page.locator('body')).toHaveAttribute('data-app-href', 'plinth://playlist/');
  await expect(page.locator('body')).toHaveAttribute('data-app-click-bubbled', 'false');
  await evaluate('chrome.storage.local.set({ features: { links: false } })');
  await expect(title.locator('a')).toHaveCount(0);
  await expect(description.locator('a')).toHaveCount(1);
  await expect(description.locator('a')).toHaveAttribute('href', 'plinth://existing/');
  await evaluate('chrome.storage.local.set({ features: { links: true } })');
  await expect(title.locator('a')).toHaveCount(1);
  await expect(description.locator('a')).toHaveCount(4);
});

test('does not link executable, local-file, or browser-internal URLs', async ({ calendar: { page } }) => {
  const description = page.locator('.text-pre-wrap');
  const text = 'javascript://alert(1) JAVASCRIPT://alert(1) vbscript://run data://payload file:///tmp/example chrome://settings chrome-extension://example/page blob://example filesystem://example about://blank plinth://playlist/';
  await description.evaluate((element, text) => { element.textContent = text; }, text);
  // Wait for linkification so a pre-observer assertion cannot pass accidentally.
  await expect(description.locator('a')).toHaveCount(1);
  await expect(description.locator('a')).toHaveAttribute('href', 'plinth://playlist/');
  await expect(description).toHaveText(text);
});

test('copies fresh title, multiline description, and both', async ({ calendar: { page } }) => {
  await page.getByRole('button', { name: 'Copy title', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-clipboard', 'Planning https://example.com/notes and WWW.example.org');
  await page.getByRole('button', { name: 'Copy description', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-clipboard', 'First line\nSecond line reference');
  await page.locator('.eventpopover-title').evaluate(element => element.setAttribute('title', 'Updated title'));
  await page.getByRole('button', { name: 'Copy both', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-clipboard', 'Updated title\nFirst line\nSecond line reference');
});

test('T, D and B copy while the copy buttons are visible', async ({ calendar: { page, evaluate } }) => {
  const body = page.locator('body');
  const title = 'Planning https://example.com/notes and WWW.example.org';
  const description = 'First line\nSecond line reference';
  const clear = () => page.evaluate(() => { document.body.dataset.clipboard = 'none'; });
  const expectIgnored = async key => {
    await clear();
    await page.keyboard.press(key);
    await page.waitForTimeout(50);
    await expect(body).toHaveAttribute('data-clipboard', 'none');
  };
  for (const [key, text] of [['t', title], ['d', description], ['b', `${title}\n${description}`]]) {
    await page.keyboard.press(key);
    await expect(body).toHaveAttribute('data-clipboard', text);
  }
  await expect(page.locator('.pcal-copy-bar')).toContainText('Copied');
  await expectIgnored('Alt+t');
  await expectIgnored('Shift+T');
  await page.locator('#search').focus();
  await expectIgnored('t');
  await expect(page.locator('#search')).toHaveValue('t');
  await page.locator('#search').blur();
  await openEditor(page);
  await page.getByRole('button', { name: 'Cancel', exact: true }).focus();
  await expectIgnored('t');
  await page.locator('form').evaluate(form => form.remove());
  // Another shortcut assigned to the same key wins.
  await evaluate(`chrome.storage.local.set({ shortcuts: { edit: { key: 't', meta: false, ctrl: false, alt: false, shift: false } } })`);
  await expectIgnored('t');
  await expect(body).toHaveAttribute('data-edits', '1');
  await evaluate('chrome.storage.local.set({ shortcuts: {}, features: { copy: false } })');
  await expect(page.locator('.pcal-copy-bar')).toHaveCount(0);
  await expectIgnored('t');
});

test('D copies instead of returning while a card is open, even without a description', async ({ calendar: { page } }) => {
  const card = await page.locator('.eventpopover').evaluate(element => element.outerHTML);
  await moveOnSave(page);
  await page.evaluate(html => {
    document.body.insertAdjacentHTML('beforeend', html);
    document.querySelector('.pcal-copy-bar')?.remove();
  }, card);
  await expect(page.locator('.pcal-copy-bar')).toBeVisible();
  await page.keyboard.press('d');
  await expect(page.locator('body')).toHaveAttribute('data-clipboard', 'First line\nSecond line reference');
  await page.locator('.text-pre-wrap').evaluate(element => element.remove());
  await expect(page.getByRole('button', { name: 'Copy description' })).toBeDisabled();
  await page.keyboard.press('d');
  await page.waitForTimeout(100);
  await expect(page).toHaveURL(/\/12\/3$/);
  await page.locator('.eventpopover').evaluate(element => element.remove());
  await page.keyboard.press('d');
  await expect(page).toHaveURL(/\/11\/14\/6$/);
});

test('Option-G opens the first title link, else the first description link', async ({ calendar: { page, evaluate }, context }) => {
  const opens = async (url, press = () => page.keyboard.press('Alt+g')) => {
    const popup = context.waitForEvent('page', { timeout: 5000 });
    await press();
    const opened = await popup;
    await expect(opened).toHaveURL(url);
    await opened.close();
    await page.bringToFront();
  };
  const ignored = async () => {
    const count = context.pages().length;
    await page.keyboard.press('Alt+g');
    await page.waitForTimeout(200);
    expect(context.pages()).toHaveLength(count);
  };
  await opens('https://example.com/notes');
  // macOS reports the symbol Option + G types.
  await opens('https://example.com/notes', () => page.evaluate(() => document.body.dispatchEvent(
    new KeyboardEvent('keydown', { key: '©', code: 'KeyG', altKey: true, bubbles: true, cancelable: true }))));
  await page.locator('#search').focus();
  await ignored();
  await page.locator('#search').blur();
  await openEditor(page);
  await page.getByRole('button', { name: 'Cancel', exact: true }).focus();
  await ignored();
  await page.locator('form').evaluate(form => form.remove());
  await page.locator('.eventpopover-title').evaluate(element => { element.textContent = 'No link'; });
  await page.locator('.text-pre-wrap').evaluate(element => {
    element.innerHTML = '<a href="mailto:someone@example.com">Email</a> https://example.com/first <a href="https://example.net">reference</a>';
  });
  await opens('https://example.com/first');
  await evaluate('chrome.storage.local.set({ features: { links: false } })');
  await expect(page.locator('.text-pre-wrap a')).toHaveCount(2);
  await opens('https://example.com/first');
  await expect(page.locator('.text-pre-wrap a')).toHaveCount(2);
  await evaluate('chrome.storage.local.set({ features: { link: false } })');
  await ignored();
  await evaluate('chrome.storage.local.set({ features: {} })');
  await page.locator('.text-pre-wrap').evaluate(element => { element.textContent = 'No link'; });
  await ignored();
});

test('recovers after SPA body replacement and late descriptions without duplicating controls', async ({ calendar: { page } }) => {
  await page.locator('.eventpopover-body').evaluate(element => { element.innerHTML = '<div>Example calendar</div>'; });
  await expect(page.locator('.pcal-copy-bar')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Copy description' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Copy both' })).toBeDisabled();
  await page.locator('.eventpopover-body').evaluate(element => {
    const description = document.createElement('div');
    description.className = 'text-pre-wrap';
    description.textContent = 'Loaded later';
    element.append(description);
  });
  await expect(page.getByRole('button', { name: 'Copy description' })).toBeEnabled();
  await page.getByRole('button', { name: 'Copy both' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-clipboard', /Loaded later$/);
  await page.locator('.eventpopover-title').evaluate(element => {
    element.textContent = 'https://example.net/new';
  });
  await expect(page.locator('.eventpopover-title a')).toHaveAttribute('href', 'https://example.net/new');
  await expect(page.locator('.pcal-copy-bar')).toHaveCount(1);
  await page.evaluate(() => {
    const popover = document.querySelector('.eventpopover');
    const replacement = popover.cloneNode(true);
    replacement.querySelector('.pcal-copy-bar').remove();
    popover.replaceWith(replacement);
  });
  await expect(page.locator('.pcal-copy-bar')).toHaveCount(1);
  await page.getByRole('button', { name: 'Copy title' }).click();
  await expect(page.locator('.pcal-copy-bar')).toContainText('Copied');
});

test('clipboard failures show Failed instead of false success', async ({ calendar: { page, evaluate } }) => {
  await evaluate(`Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async () => { throw Error('denied'); } });
    document.execCommand = () => false;`);
  await page.getByRole('button', { name: 'Copy title' }).click();
  await expect(page.locator('.pcal-copy-bar')).toContainText('Failed');
  await expect(page.locator('body > textarea')).toHaveCount(0);
});

test('Command-Enter saves current description through the same form button', async ({ calendar: { page } }) => {
  await openEditor(page);
  await page.locator('#event-description-input').fill('Latest changes');
  await page.keyboard.press('Meta+Enter');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '1');
  await expect(page.locator('body')).toHaveAttribute('data-saved-description', 'Latest changes');
  await page.keyboard.press('Enter');
  await expect(page.locator('#event-description-input')).toHaveValue('Latest changes\n');
  await page.locator('#event-title-input').focus();
  await page.keyboard.press('Meta+Enter');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '1');
});

test('Enter saves the full editor from fields other than the description', async ({ calendar: { page } }) => {
  await openEditor(page);
  await page.locator('#event-guest-input').evaluate(input => input.addEventListener('keydown', event => {
    if (event.key === 'Enter') event.preventDefault();
  }));
  await page.locator('#event-guest-input').focus();
  await page.keyboard.press('Enter');
  await page.locator('#event-description-input').focus();
  await page.keyboard.press('Enter');
  await page.locator('.modal-two-footer button[type="button"]').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '0');
  await page.locator('#event-location-input').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '1');
  await page.locator('#event-title-input').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '2');
});

test('Enter saves the full editor when nothing is focused or selected', async ({ calendar: { page } }) => {
  await openEditor(page);
  await page.locator('#search').focus();
  await page.keyboard.press('Enter');
  await page.evaluate(() => {
    document.activeElement.blur();
    document.getSelection().selectAllChildren(document.querySelector('.eventpopover-title'));
  });
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '0');
  await page.evaluate(() => document.getSelection().removeAllRanges());
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '1');
  await page.evaluate(() => {
    const prompt = document.createElement('div');
    prompt.setAttribute('role', 'dialog');
    prompt.textContent = 'Update recurring event';
    document.body.append(prompt);
  });
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '1');
});

test('save ignores disabled, busy, repeated and composing shortcuts', async ({ calendar: { page } }) => {
  await openEditor(page);
  const save = page.getByTestId('create-event-modal:save');
  await save.evaluate(button => { button.disabled = true; });
  await page.keyboard.press('Meta+Enter');
  await save.evaluate(button => { button.disabled = false; button.setAttribute('aria-busy', 'true'); });
  await page.keyboard.press('Meta+Enter');
  await save.evaluate(button => button.setAttribute('aria-busy', 'false'));
  for (const extra of [{ repeat: true }, { isComposing: true }]) {
    await page.locator('#event-description-input').dispatchEvent('keydown', { key: 'Enter', metaKey: true, ...extra });
  }
  await expect(page.locator('body')).toHaveAttribute('data-saves', '0');
});

test('E edits the visible card but does not hijack typing or modified keys', async ({ calendar: { page } }) => {
  await page.locator('.eventpopover').focus();
  await page.keyboard.press('e');
  await expect(page.locator('body')).toHaveAttribute('data-edits', '1');
  await page.keyboard.press('Meta+e');
  await page.locator('#search').fill('');
  await page.keyboard.press('e');
  await expect(page.locator('#search')).toHaveValue('e');
  await page.evaluate(() => {
    const editor = document.createElement('div');
    editor.contentEditable = 'true';
    editor.id = 'rich-editor';
    document.body.append(editor);
    editor.focus();
  });
  await page.keyboard.press('e');
  await expect(page.locator('#rich-editor')).toHaveText('e');
  await expect(page.locator('body')).toHaveAttribute('data-edits', '1');
});

test('E ignores hidden/busy cards and cards behind an open modal', async ({ calendar: { page } }) => {
  const edit = page.getByTestId('event-popover:edit');
  await edit.evaluate(button => button.setAttribute('aria-busy', 'true'));
  await page.keyboard.press('e');
  await edit.evaluate(button => button.setAttribute('aria-busy', 'false'));
  await page.locator('.eventpopover').evaluate(element => { element.hidden = true; });
  await page.keyboard.press('e');
  await page.locator('.eventpopover').evaluate(element => { element.hidden = false; });
  await openEditor(page);
  await page.getByRole('button', { name: 'Cancel', exact: true }).focus();
  await page.keyboard.press('e');
  await expect(page.locator('body')).toHaveAttribute('data-edits', '0');
});

test('settings persist, update the open calendar immediately, and reset', async ({ calendar: { page, id }, context }) => {
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${id}/settings.html`);
  await expect(settings.locator('#save')).toHaveText('Cmd + Enter');
  await settings.locator('#edit').click();
  await settings.keyboard.press('Alt+x');
  await expect(settings.locator('#status')).toHaveText('Saved');
  await settings.reload();
  await expect(settings.locator('#edit')).toHaveText('Alt + X');
  await page.bringToFront();
  await page.locator('.eventpopover').focus();
  await page.keyboard.press('e');
  await expect(page.locator('body')).toHaveAttribute('data-edits', '0');
  await page.keyboard.press('Alt+x');
  await expect(page.locator('body')).toHaveAttribute('data-edits', '1');
  await settings.bringToFront();
  await settings.locator('#save').click();
  await settings.keyboard.press('Control+Enter');
  await expect(settings.locator('#status')).toHaveText('Saved');
  await page.bringToFront();
  await openEditor(page);
  await page.keyboard.press('Meta+Enter');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '0');
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '1');
  await settings.bringToFront();
  await settings.getByRole('button', { name: 'Reset shortcuts' }).click();
  await expect(settings.locator('#save')).toHaveText('Cmd + Enter');
  await expect(settings.locator('#edit')).toHaveText('E');
});

test('shortcut capture cancels and prevents duplicate bindings', async ({ calendar: { id }, context }) => {
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${id}/settings.html`);
  await settings.locator('#edit').click();
  await settings.keyboard.press('Meta+Enter');
  await expect(settings.locator('#status')).toHaveText('Already assigned');
  await settings.keyboard.press('Escape');
  await expect(settings.locator('#edit')).toHaveText('E');
});

test('settings follow light/dark mode without overflowing', async ({ calendar: { id }, context }, testInfo) => {
  const settings = await context.newPage();
  // Chrome sizes the popup to its content, up to 600px tall.
  await settings.setViewportSize({ width: 342, height: 560 });
  await settings.goto(`chrome-extension://${id}/settings.html`);
  await expect(settings.locator('#save')).toHaveText('Cmd + Enter');
  for (const mode of ['light', 'dark']) {
    await settings.emulateMedia({ colorScheme: mode });
    expect(await settings.evaluate(() => getComputedStyle(document.documentElement).backgroundColor))
      .toBe(mode === 'light' ? 'rgb(255, 255, 255)' : 'rgb(27, 24, 37)');
    expect(await settings.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await settings.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
    await settings.screenshot({ path: testInfo.outputPath(`settings-${mode}.png`) });
  }
});

test('does not inject on other sites', async ({ page }) => {
  await page.goto('https://example.org/');
  await expect(page.locator('.pcal-copy-bar')).toHaveCount(0);
  await expect(page.locator('.eventpopover-title a')).toHaveCount(0);
});

async function installDeletion(page, options = {}) {
  await page.evaluate(({ view = 'small', delay = 0, recurring = false, unrelated = false, noDelete = false }) => {
    document.body.dataset.deletes = '0';
    document.body.dataset.deleteClicks = '0';
    document.body.dataset.moreClicks = '0';
    const showConfirmation = () => {
      document.body.dataset.deleteClicks = String(Number(document.body.dataset.deleteClicks) + 1);
      setTimeout(() => {
        const dialog = document.createElement('form');
        dialog.className = 'modal-two-dialog-container';
        dialog.innerHTML = `<h1 class="modal-two-title">${unrelated ? 'Delete calendar' : recurring ? 'Delete recurring event' : 'Delete event'}</h1>
          ${recurring ? '<label><input type="radio" name="recurringType" checked>This event</label><label><input type="radio" name="recurringType">All events</label>' : ''}
          <button type="button" class="confirm-delete">Delete</button><button type="button">Cancel</button>`;
        dialog.querySelector('.confirm-delete').onclick = () => {
          document.body.dataset.deletes = String(Number(document.body.dataset.deletes) + 1);
          document.body.dataset.scope = dialog.querySelector('input:checked')?.parentElement.textContent || 'single';
          dialog.remove();
        };
        document.body.append(dialog);
      }, delay);
    };
    const full = () => {
      const fragment = document.querySelector('#editor').content.cloneNode(true);
      const form = fragment.querySelector('form');
      if (!noDelete) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Delete';
        button.onclick = showConfirmation;
        form.querySelector('.modal-two-footer').prepend(button);
      }
      document.body.append(fragment);
      form.querySelector('textarea').focus();
    };
    if (view === 'large') full();
    else if (view === 'medium') {
      document.querySelector('.eventpopover').remove();
      const card = document.createElement('div');
      card.className = 'eventpopover';
      card.tabIndex = -1;
      card.innerHTML = `<form class="form--icon-labels"><header class="eventpopover-header"></header>
        <input id="event-title-input" value="Example event"><textarea id="event-description-input"></textarea>
        <footer><button type="button" data-testid="create-event-popover:more-event-options">More options</button>
        <button type="submit" data-testid="create-event-popover:save">Save</button></footer></form>`;
      card.querySelector('[data-testid="create-event-popover:more-event-options"]').onclick = () => {
        document.body.dataset.moreClicks = String(Number(document.body.dataset.moreClicks) + 1);
        card.remove();
        setTimeout(full, delay);
      };
      document.body.append(card);
      card.querySelector('textarea').focus();
    } else {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.testid = 'event-popover:delete';
      button.textContent = 'Delete';
      button.onclick = showConfirmation;
      document.querySelector('.eventpopover-header').append(button);
      document.querySelector('.eventpopover').focus();
    }
  }, options);
}

for (const view of ['small', 'medium', 'large']) {
  test(`deletes and confirms from the ${view} event view`, async ({ calendar: { page } }) => {
    await installDeletion(page, { view, delay: 30 });
    await page.keyboard.press('Meta+d');
    await expect(page.locator('body')).toHaveAttribute('data-deletes', '1');
    await expect(page.locator('body')).toHaveAttribute('data-delete-clicks', '1');
    await expect(page.locator('body')).toHaveAttribute('data-more-clicks', view === 'medium' ? '1' : '0');
  });
}

test('save works in the medium editor too', async ({ calendar: { page } }) => {
  await installDeletion(page, { view: 'medium' });
  await page.locator('#event-description-input').fill('Compact changes');
  await page.keyboard.press('Meta+Enter');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '1');
  await expect(page.locator('body')).toHaveAttribute('data-saved-description', 'Compact changes');
});

test('deletion preserves the selected recurring-event scope', async ({ calendar: { page } }) => {
  await installDeletion(page, { recurring: true });
  await page.keyboard.press('Meta+d');
  await expect(page.locator('body')).toHaveAttribute('data-deletes', '1');
  await expect(page.locator('body')).toHaveAttribute('data-scope', 'This event');
});

test('deletion never confirms unrelated dialogs', async ({ calendar: { page } }) => {
  await installDeletion(page, { unrelated: true });
  await page.keyboard.press('Meta+d');
  await expect(page.locator('.modal-two-title')).toHaveText('Delete calendar');
  await page.keyboard.press('Meta+d');
  await expect(page.locator('body')).toHaveAttribute('data-deletes', '0');
  await expect(page.locator('body')).toHaveAttribute('data-delete-clicks', '1');
});

test('Escape cancels pending deletion and a new press can confirm explicitly', async ({ calendar: { page } }) => {
  await installDeletion(page, { delay: 200 });
  await page.keyboard.press('Meta+d');
  await page.keyboard.press('Escape');
  await expect(page.locator('.confirm-delete')).toBeVisible();
  await expect(page.locator('body')).toHaveAttribute('data-deletes', '0');
  await page.keyboard.press('Meta+d');
  await expect(page.locator('body')).toHaveAttribute('data-deletes', '1');
});

test('busy deletion and missing editor Delete never fall through to another card', async ({ calendar: { page } }) => {
  await installDeletion(page);
  await page.getByTestId('event-popover:delete').evaluate(button => button.setAttribute('aria-busy', 'true'));
  await page.keyboard.press('Meta+d');
  await expect(page.locator('body')).toHaveAttribute('data-delete-clicks', '0');
  await page.getByTestId('event-popover:delete').evaluate(button => button.setAttribute('aria-busy', 'false'));
  await installDeletion(page, { view: 'large', noDelete: true });
  await page.keyboard.press('Meta+d');
  await expect(page.locator('body')).toHaveAttribute('data-delete-clicks', '0');
});

test('repeated delete shortcut triggers only one action', async ({ calendar: { page } }) => {
  await installDeletion(page, { delay: 150 });
  await page.keyboard.press('Meta+d');
  await page.keyboard.press('Meta+d');
  await expect(page.locator('body')).toHaveAttribute('data-deletes', '1');
  await expect(page.locator('body')).toHaveAttribute('data-delete-clicks', '1');
});

test('all feature checkboxes apply immediately and persist', async ({ calendar: { page, id }, context }) => {
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${id}/settings.html`);
  await expect(settings.getByRole('checkbox')).toHaveCount(10);
  await settings.getByRole('checkbox', { name: 'Clickable links' }).uncheck();
  await expect(page.locator('.eventpopover-title a')).toHaveCount(0);
  await settings.getByRole('checkbox', { name: 'Copy buttons' }).uncheck();
  await expect(page.locator('.pcal-copy-bar')).toHaveCount(0);
  for (const name of ['Recurring buttons', 'Save shortcut', 'Edit shortcut', 'Link shortcut', 'Delete shortcut', 'Navigate shortcut', 'Return shortcut', 'Day shortcuts']) {
    await settings.getByRole('checkbox', { name, exact: true }).uncheck();
  }
  await expect(settings.locator('#save')).toBeDisabled();
  await expect(settings.locator('#edit')).toBeDisabled();
  await expect(settings.locator('#delete')).toBeDisabled();
  await expect(settings.locator('#navigate')).toBeDisabled();
  await page.bringToFront();
  await page.locator('.eventpopover').focus();
  await page.keyboard.press('e');
  await expect(page.locator('body')).toHaveAttribute('data-edits', '0');
  await openEditor(page);
  await page.keyboard.press('Meta+Enter');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '0');
  await page.reload();
  await expect(page.locator('.eventpopover')).toBeVisible();
  await expect(page.locator('.eventpopover-title a')).toHaveCount(0);
  await expect(page.locator('.pcal-copy-bar')).toHaveCount(0);
  await settings.bringToFront();
  await settings.reload();
  for (const checkbox of await settings.getByRole('checkbox').all()) await expect(checkbox).not.toBeChecked();
  await settings.getByRole('checkbox', { name: 'Clickable links' }).check();
  await expect(page.locator('.eventpopover-title a')).toHaveCount(2);
  await settings.getByRole('checkbox', { name: 'Copy buttons' }).check();
  await expect(page.locator('.pcal-copy-bar')).toHaveCount(1);
});

test('delete shortcut is configurable, toggleable, and survives older saved settings', async ({ calendar: { page, id, evaluate }, context }) => {
  await evaluate(`chrome.storage.local.set({ shortcuts: { edit: ProtonCalentterShortcuts.defaults.edit, save: ProtonCalentterShortcuts.defaults.save } })`);
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${id}/settings.html`);
  await expect(settings.locator('#delete')).toHaveText('Cmd + D');
  await settings.locator('#delete').click();
  await settings.keyboard.press('Alt+d');
  await expect(settings.locator('#status')).toHaveText('Saved');
  await page.bringToFront();
  await installDeletion(page);
  await page.keyboard.press('Alt+d');
  await expect(page.locator('body')).toHaveAttribute('data-deletes', '1');
  await settings.bringToFront();
  await settings.getByRole('checkbox', { name: 'Delete shortcut', exact: true }).uncheck();
  await expect(settings.locator('#delete')).toBeDisabled();
  await page.bringToFront();
  await page.keyboard.press('Alt+d');
  await expect(page.locator('body')).toHaveAttribute('data-deletes', '1');
});

test('pending deletion stops when the feature is disabled', async ({ calendar: { page, evaluate } }) => {
  await installDeletion(page, { delay: 200 });
  await page.keyboard.press('Meta+d');
  await evaluate(`chrome.storage.local.set({ features: { delete: false } })`);
  await expect(page.locator('.confirm-delete')).toBeVisible();
  await expect(page.locator('body')).toHaveAttribute('data-deletes', '0');
});

test('pending deletion expires instead of confirming a late dialog', async ({ calendar: { page } }) => {
  await installDeletion(page, { delay: 3200 });
  await page.keyboard.press('Meta+d');
  await expect(page.locator('.confirm-delete')).toBeVisible();
  await expect(page.locator('body')).toHaveAttribute('data-deletes', '0');
});

// Mimics Proton's React-rendered Duplicate button, its "Event deleted" notification, and the duplicate editor.
async function installUndo(page, { vevent = { uid: { value: 'synthetic' } }, duplicate = true, notify = true, delay = 0 } = {}) {
  await installDeletion(page, { delay });
  await page.evaluate(({ vevent, duplicate, notify }) => {
    document.body.dataset.duplicates = '0';
    if (duplicate) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.testid = 'event-popover:duplicate';
      button.textContent = 'Duplicate';
      button.__reactProps$synthetic = { onClick: () => {
        document.body.dataset.duplicates = String(Number(document.body.dataset.duplicates) + 1);
        document.body.append(document.querySelector('#editor').content.cloneNode(true));
      } };
      button.__reactFiber$synthetic = { memoizedProps: {}, return: {
        memoizedProps: { event: { data: { eventReadResult: { result: [{ veventComponent: vevent }] } } } }, return: null
      } };
      document.querySelector('.eventpopover-header').append(button);
    }
    if (!notify) return;
    document.addEventListener('click', event => {
      if (!event.target.closest('.confirm-delete')) return;
      document.querySelector('.eventpopover').remove();
      setTimeout(() => {
        const notification = document.createElement('div');
        notification.className = 'notification notification--success';
        notification.setAttribute('role', 'alert');
        notification.innerHTML = '<span class="notification__content">Event deleted</span>' +
          '<button type="button" class="notification__button notification__close-button" aria-label="Close">x</button>';
        notification.querySelector('.notification__close-button').onclick = () => notification.remove();
        document.body.append(notification);
      }, 30);
    });
  }, { vevent, duplicate, notify });
}

test('Undo in the deletion notification restores the event and saves it', async ({ calendar: { page } }) => {
  await installUndo(page);
  await page.keyboard.press('Meta+d');
  await expect(page.locator('body')).toHaveAttribute('data-deletes', '1');
  const undo = page.locator('.notification .pcal-undo-button');
  await expect(undo).toHaveText('Undo');
  await expect(page.locator('.notification button').first()).toHaveClass(/pcal-undo-button/);
  await undo.click();
  await expect(page.locator('body')).toHaveAttribute('data-duplicates', '1');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '1');
  await expect(page.locator('.notification')).toHaveCount(0);
  await page.locator('#event-title-input').evaluate(input => input.closest('form').remove());
  await page.keyboard.press('Meta+z');
  await expect(page.locator('body')).toHaveAttribute('data-duplicates', '1');
});

test('Command-Z restores the deleted event once, but not while typing', async ({ calendar: { page } }) => {
  await installUndo(page);
  await page.keyboard.press('Meta+d');
  await expect(page.locator('.pcal-undo-button')).toBeVisible();
  await page.locator('#search').focus();
  await page.keyboard.press('Meta+z');
  await expect(page.locator('body')).toHaveAttribute('data-duplicates', '0');
  await page.locator('#search').blur();
  await page.keyboard.press('Meta+z');
  await expect(page.locator('body')).toHaveAttribute('data-duplicates', '1');
  await expect(page.locator('body')).toHaveAttribute('data-saves', '1');
  await expect(page.locator('.pcal-undo-button')).toHaveCount(0);
  await page.locator('#event-title-input').evaluate(input => input.closest('form').remove());
  await page.keyboard.press('Meta+z');
  await expect(page.locator('body')).toHaveAttribute('data-duplicates', '1');
});

test('interrupting a restore leaves the duplicated event unsaved', async ({ calendar: { page } }) => {
  await installUndo(page);
  await page.evaluate(() => {
    const button = document.querySelector('[data-testid="event-popover:duplicate"]');
    const open = button.__reactProps$synthetic.onClick;
    button.__reactProps$synthetic.onClick = () => setTimeout(open, 300);
  });
  await page.keyboard.press('Meta+d');
  await expect(page.locator('.pcal-undo-button')).toBeVisible();
  await page.keyboard.press('Meta+z');
  await page.keyboard.press('a');
  await expect(page.locator('body')).toHaveAttribute('data-duplicates', '1');
  await expect(page.locator('#event-title-input')).toBeVisible();
  await expect(page.locator('body')).toHaveAttribute('data-saves', '0');
});

for (const [name, options] of [
  ['recurring', { vevent: { rrule: { value: { freq: 'WEEKLY' } } } }],
  ['single-occurrence', { vevent: { 'recurrence-id': { value: {} } } }],
  ['participant', { vevent: { attendee: [{ value: 'mailto:guest@example.com' }] } }],
  ['non-duplicable', { duplicate: false }]
]) {
  test(`does not offer undo for ${name} events`, async ({ calendar: { page } }) => {
    await installUndo(page, options);
    await page.keyboard.press('Meta+d');
    await expect(page.locator('.notification')).toBeVisible();
    await expect(page.locator('.pcal-undo-button')).toHaveCount(0);
    await page.keyboard.press('Meta+z');
    await expect(page.locator('body')).toHaveAttribute('data-duplicates', '0');
  });
}

test('undo waits for Proton to confirm the deletion', async ({ calendar: { page } }) => {
  await installUndo(page, { notify: false });
  await page.keyboard.press('Meta+d');
  await expect(page.locator('body')).toHaveAttribute('data-deletes', '1');
  await page.keyboard.press('Meta+z');
  await expect(page.locator('body')).toHaveAttribute('data-duplicates', '0');
});

test('undo follows the delete feature toggle', async ({ calendar: { page, evaluate } }) => {
  await installUndo(page);
  await page.keyboard.press('Meta+d');
  await expect(page.locator('.pcal-undo-button')).toBeVisible();
  await evaluate(`chrome.storage.local.set({ features: { delete: false } })`);
  await expect(page.locator('.pcal-undo-button')).toHaveCount(0);
  await page.keyboard.press('Meta+z');
  await expect(page.locator('body')).toHaveAttribute('data-duplicates', '0');
});

test('the captured event is forgotten when deletion is interrupted or undo ends', async ({ calendar: { page, evaluate } }) => {
  const restoreDirectly = () => page.evaluate(() =>
    !document.dispatchEvent(new CustomEvent('proton-calentter:undo-restore', { cancelable: true })));
  await installUndo(page, { delay: 300 });
  await page.keyboard.press('Meta+d');
  await page.keyboard.press('Escape');
  await expect(page.locator('.confirm-delete')).toBeVisible();
  expect(await restoreDirectly()).toBe(false);
  await page.locator('.confirm-delete').evaluate(button => button.closest('form').remove());
  await page.keyboard.press('Meta+d');
  await expect(page.locator('.pcal-undo-button')).toBeVisible();
  await evaluate(`chrome.storage.local.set({ features: { delete: false } })`);
  await expect(page.locator('.pcal-undo-button')).toHaveCount(0);
  expect(await restoreDirectly()).toBe(false);
  await expect(page.locator('body')).toHaveAttribute('data-duplicates', '0');
});

async function searchPreview(page, delayed = false) {
  await page.evaluate(delayed => {
    const card = document.querySelector('.eventpopover');
    const button = card.querySelector('[data-testid="event-popover:edit"]');
    button.dataset.testid = 'event-popover:open';
    button.textContent = 'Navigate to event';
    document.body.dataset.navigations = '0';
    document.addEventListener('click', event => {
      if (!event.target.closest('[data-testid="event-popover:edit"]')) return;
      if (window.ignoreNextEdit) { window.ignoreNextEdit = false; return; }
      if (!document.querySelector('#event-title-input')) {
        document.body.append(document.querySelector('#editor').content.cloneNode(true));
      }
    });
    window.finishNavigation = () => {
      const next = card.cloneNode(true);
      const edit = next.querySelector('[data-testid="event-popover:open"]');
      edit.dataset.testid = 'event-popover:edit';
      edit.textContent = 'Edit';
      card.replaceWith(next);
      next.focus();
    };
    button.onclick = () => {
      document.body.dataset.navigations = String(Number(document.body.dataset.navigations) + 1);
      if (!delayed) setTimeout(window.finishNavigation, 20);
    };
    card.focus();
  }, delayed);
}

test('E navigates from search and edits the resulting event once', async ({ calendar: { page } }) => {
  await searchPreview(page);
  await page.keyboard.press('e');
  await expect(page.locator('body')).toHaveAttribute('data-navigations', '1');
  await expect(page.locator('body')).toHaveAttribute('data-edits', '1');
});

test('Enter navigates from search without editing', async ({ calendar: { page } }) => {
  await searchPreview(page);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('event-popover:edit')).toBeVisible();
  await expect(page.locator('body')).toHaveAttribute('data-navigations', '1');
  await expect(page.locator('body')).toHaveAttribute('data-edits', '0');
});

test('search shortcuts respect typing, modifiers, busy buttons and dialogs', async ({ calendar: { page } }) => {
  await searchPreview(page, true);
  await page.keyboard.press('Meta+Enter');
  await page.locator('#search').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('e');
  await page.locator('.eventpopover').focus();
  await page.getByTestId('event-popover:open').evaluate(button => button.setAttribute('aria-busy', 'true'));
  await page.keyboard.press('e');
  await page.keyboard.press('Enter');
  await page.getByTestId('event-popover:open').evaluate(button => button.setAttribute('aria-busy', 'false'));
  await openEditor(page);
  await page.getByRole('button', { name: 'Cancel', exact: true }).focus();
  await page.keyboard.press('e');
  await expect(page.locator('body')).toHaveAttribute('data-navigations', '0');
});

for (const interruption of ['Escape', 'pointer', 'disable', 'different event', 'timeout']) {
  test(`pending search edit cancels on ${interruption}`, async ({ calendar: { page, evaluate } }) => {
    await searchPreview(page, true);
    await page.keyboard.press('e');
    if (interruption === 'Escape') await page.keyboard.press('Escape');
    if (interruption === 'pointer') await page.locator('#search').click();
    if (interruption === 'disable') await evaluate('chrome.storage.local.set({ features: { edit: false } })');
    if (interruption === 'timeout') await page.waitForTimeout(8100);
    await page.evaluate(different => {
      window.finishNavigation();
      if (different) document.querySelector('.eventpopover-title').setAttribute('title', 'Another synthetic event');
    }, interruption === 'different event');
    await page.waitForTimeout(100);
    await expect(page.locator('body')).toHaveAttribute('data-edits', '0');
  });
}

test('navigation can be disabled and rebound', async ({ calendar: { page, evaluate } }) => {
  await searchPreview(page, true);
  await evaluate('chrome.storage.local.set({ features: { navigate: false } })');
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-navigations', '0');
  await evaluate(`chrome.storage.local.set({ features: { navigate: true }, shortcuts: {
    navigate: { key: 'n', meta: false, ctrl: false, alt: true, shift: false }
  } })`);
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-navigations', '0');
  await page.keyboard.press('Alt+n');
  await expect(page.locator('body')).toHaveAttribute('data-navigations', '1');
});


test('search edit waits for a partially rendered event title', async ({ calendar: { page } }) => {
  await searchPreview(page, true);
  await page.keyboard.press('e');
  await page.evaluate(() => {
    window.finishNavigation();
    const title = document.querySelector('.eventpopover-title');
    const value = title.getAttribute('title');
    title.removeAttribute('title');
    title.textContent = '';
    setTimeout(() => { title.textContent = value; }, 250);
  });
  await expect(page.locator('body')).toHaveAttribute('data-edits', '1');
});

test('search edit retries after a visibility animation without DOM changes', async ({ calendar: { page } }) => {
  await searchPreview(page, true);
  await page.keyboard.press('e');
  await page.evaluate(() => {
    window.finishNavigation();
    const style = document.createElement('style');
    style.textContent = `@keyframes reveal-edit {
      from { visibility: hidden; } to { visibility: visible; }
    }
    [data-testid="event-popover:edit"] { animation: reveal-edit 300ms step-end forwards; }`;
    document.head.append(style);
  });
  await expect(page.locator('body')).toHaveAttribute('data-edits', '1');
});

test('search edit waits through navigation longer than three seconds', async ({ calendar: { page } }) => {
  await searchPreview(page, true);
  await page.keyboard.press('e');
  await page.evaluate(() => {
    const source = document.querySelector('.eventpopover');
    const next = source.cloneNode(true);
    next.querySelector('[data-testid="event-popover:open"]').dataset.testid = 'event-popover:edit';
    source.remove();
    setTimeout(() => { document.body.append(next); next.focus(); }, 3200);
  });
  await expect(page.locator('body')).toHaveAttribute('data-edits', '1');
});


test('search edit retries an ignored click until the editor opens, then stops', async ({ calendar: { page } }) => {
  await searchPreview(page, true);
  await page.evaluate(() => { window.ignoreNextEdit = true; });
  await page.keyboard.press('e');
  await page.evaluate(() => window.finishNavigation());
  await expect(page.locator('#event-title-input')).toBeVisible();
  await expect(page.locator('body')).toHaveAttribute('data-edits', '2');
  // Closing the successfully opened editor must not restart automatic editing.
  await page.locator('#event-title-input').evaluate(input => input.closest('form').remove());
  await page.waitForTimeout(700);
  await expect(page.locator('body')).toHaveAttribute('data-edits', '2');
});

// Mirrors Proton's recurring Prompt: controlled radios re-render asynchronously, like React state.
async function showRecurringPrompt(page, { kind = 'update', warnOn = '' } = {}) {
  await page.evaluate(({ kind, warnOn }) => {
    document.body.dataset.confirms = '0';
    document.body.dataset.hotkeys = '0';
    delete document.body.dataset.scope;
    const labels = ['This event', 'This and future events', 'All events'];
    let type = labels[0];
    const container = document.createElement('div');
    container.className = 'modal-two-dialog-container';
    container.innerHTML = `<div class="prompt-header"><h1 class="text-lg text-bold">${kind === 'delete' ? 'Delete recurring event' : 'Update recurring event'}</h1></div>
      <div class="modal-two-content"><div class="mb-4">Which event would you like to ${kind}?</div>
      ${labels.map((label, i) => `<div class="flex mb-2"><label for="recurringTypeChoice${i}" class="relative flex-nowrap">
        <input id="recurringTypeChoice${i}" type="radio" class="radio sr-only" name="recurringType"
          data-testid="${kind === 'delete' ? 'delete-recurring-popover:delete-option-radio' : 'update-recurring-popover:update-option-radio'}">
        <span class="radio-fakeradio"></span>${label}</label></div>`).join('')}</div>
      <footer class="modal-two-footer prompt-footer"><div class="flex gap-2">
        <button type="button" class="button button-medium button-solid-${kind === 'delete' ? 'danger' : 'norm'} w-full">${kind === 'delete' ? 'Delete' : 'Update'}</button>
        <button type="button" class="button button-medium button-solid-weak w-full">Cancel</button></div></footer>`;
    const content = container.querySelector('.modal-two-content');
    const radios = [...container.querySelectorAll('input')];
    const render = () => {
      radios.forEach((radio, i) => { radio.checked = labels[i] === type; });
      content.querySelector('.warning')?.remove();
      if (type === warnOn) content.insertAdjacentHTML('beforeend', '<div class="warning">Previous edits will be lost.</div>');
    };
    radios.forEach((radio, i) => radio.addEventListener('change', () => { type = labels[i]; queueMicrotask(render); }));
    const confirm = () => {
      document.body.dataset.confirms = String(Number(document.body.dataset.confirms) + 1);
      document.body.dataset.scope = type;
      container.remove();
    };
    container.querySelector('.modal-two-footer button').onclick = confirm;
    // Proton's Prompt hotkeys: Enter confirms the current scope.
    container.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      document.body.dataset.hotkeys = String(Number(document.body.dataset.hotkeys) + 1);
      confirm();
    });
    render();
    document.body.append(container);
  }, { kind, warnOn });
}

for (const kind of ['update', 'delete']) {
  test(`recurring ${kind} prompt confirms the clicked scope in one click`, async ({ calendar: { page } }) => {
    await showRecurringPrompt(page, { kind });
    const list = page.locator('.pcal-scope-list button');
    await expect(list).toHaveText(['This event', 'This and future events', 'All events']);
    await expect(page.locator('input[type="radio"]').first()).toBeHidden();
    await expect(page.getByRole('button', { name: kind === 'delete' ? 'Delete' : 'Update' })).toBeHidden();
    await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await expect(list.nth(1)).toHaveClass(new RegExp(`button-outline-${kind === 'delete' ? 'danger' : 'norm'}`));
    await list.nth(1).click();
    await expect(page.locator('body')).toHaveAttribute('data-confirms', '1');
    await expect(page.locator('body')).toHaveAttribute('data-scope', 'This and future events');
  });
}

test('a scope that reveals a warning still confirms in one click', async ({ calendar: { page } }) => {
  await showRecurringPrompt(page, { warnOn: 'All events' });
  await page.getByRole('button', { name: 'All events' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-confirms', '1');
  await expect(page.locator('body')).toHaveAttribute('data-scope', 'All events');
});

test('Enter on a scope button confirms that scope, not the prompt default', async ({ calendar: { page } }) => {
  await showRecurringPrompt(page);
  await page.getByRole('button', { name: 'All events' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-confirms', '1');
  await expect(page.locator('body')).toHaveAttribute('data-scope', 'All events');
  await expect(page.locator('body')).toHaveAttribute('data-hotkeys', '0');
});

test('delete shortcut confirms the default scope through the scope buttons', async ({ calendar: { page } }) => {
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.testid = 'event-popover:delete';
    button.textContent = 'Delete';
    button.onclick = () => document.body.dispatchEvent(new CustomEvent('show-prompt'));
    document.querySelector('.eventpopover-header').append(button);
    document.querySelector('.eventpopover').focus();
  });
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve)));
  const shown = page.evaluate(() => new Promise(resolve => document.body.addEventListener('show-prompt', resolve, { once: true })));
  await page.keyboard.press('Meta+d');
  await shown;
  await showRecurringPrompt(page, { kind: 'delete' });
  await expect(page.locator('body')).toHaveAttribute('data-confirms', '1');
  await expect(page.locator('body')).toHaveAttribute('data-scope', 'This event');
});

test('recurring buttons follow their feature toggle', async ({ calendar: { page, evaluate } }) => {
  await showRecurringPrompt(page);
  await expect(page.locator('.pcal-scope-list')).toBeVisible();
  await evaluate('chrome.storage.local.set({ features: { recurring: false } })');
  await expect(page.locator('.pcal-scope-list')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Update' })).toBeVisible();
  await expect(page.locator('label', { hasText: 'All events' })).toBeVisible();
  await evaluate('chrome.storage.local.set({ features: { recurring: true } })');
  await expect(page.locator('.pcal-scope-list')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Update' })).toBeHidden();
});

// A save that moves the event makes Proton navigate to its new date.
async function moveOnSave(page, mode = 'pushed') {
  await page.evaluate(mode => {
    // With a card open, D copies its description instead.
    document.querySelector('.eventpopover')?.remove();
    history.pushState(null, '', '/u/14/week/2026/11/14/6');
    document.body.dataset.pops = '0';
    window.addEventListener('popstate', () => { document.body.dataset.pops = String(Number(document.body.dataset.pops) + 1); });
    document.addEventListener('submit', event => {
      event.target.remove();
      setTimeout(() => history[mode === 'pushed' ? 'pushState' : 'replaceState'](null, '', '/u/14/week/2026/12/3'), 200);
    });
    document.body.append(document.querySelector('#editor').content.cloneNode(true));
  }, mode);
  await page.getByTestId('create-event-modal:save').click();
  await expect(page).toHaveURL(/\/week\/2026\/12\/3$/);
}

for (const mode of ['pushed', 'replaced']) {
  test(`D returns to the exact view a save ${mode} away from, once`, async ({ calendar: { page } }) => {
    await moveOnSave(page, mode);
    await page.keyboard.press('d');
    await expect(page).toHaveURL(/\/u\/14\/week\/2026\/11\/14\/6$/);
    await expect(page.locator('body')).toHaveAttribute('data-pops', '1');
    await page.keyboard.press('d');
    await page.waitForTimeout(100);
    await expect(page).toHaveURL(/\/week\/2026\/11\/14\/6$/);
    await expect(page.locator('body')).toHaveAttribute('data-pops', '1');
  });
}

test('D ignores navigation without a save, typing, dialogs and later navigation', async ({ calendar: { page } }) => {
  await page.evaluate(() => {
    document.querySelector('.eventpopover').remove();
    history.pushState(null, '', '/u/14/week/2026/11/14');
    history.pushState(null, '', '/u/14/week/2026/11/21');
  });
  await page.keyboard.press('d');
  await page.waitForTimeout(100);
  await expect(page).toHaveURL(/\/11\/21$/);
  await moveOnSave(page);
  await page.locator('#search').focus();
  await page.keyboard.press('d');
  await expect(page.locator('#search')).toHaveValue('d');
  await page.locator('#search').blur();
  await page.evaluate(() => {
    const prompt = document.createElement('div');
    prompt.setAttribute('role', 'dialog');
    prompt.textContent = 'Prompt';
    document.body.append(prompt);
  });
  await page.keyboard.press('d');
  await page.waitForTimeout(100);
  await expect(page).toHaveURL(/\/12\/3$/);
  await page.evaluate(() => {
    document.querySelector('[role="dialog"]').remove();
    history.pushState(null, '', '/u/14/month/2026/12/3');
  });
  await page.keyboard.press('d');
  await page.waitForTimeout(100);
  await expect(page).toHaveURL(/\/month\/2026\/12\/3$/);
});

test('return shortcut follows its feature toggle and can be rebound', async ({ calendar: { page, evaluate } }) => {
  await evaluate('chrome.storage.local.set({ features: { back: false } })');
  await moveOnSave(page);
  await page.keyboard.press('d');
  await page.waitForTimeout(100);
  await expect(page).toHaveURL(/\/12\/3$/);
  await evaluate(`chrome.storage.local.set({ features: { back: true }, shortcuts: {
    back: { key: 'b', meta: false, ctrl: false, alt: true, shift: false }
  } })`);
  await page.keyboard.press('d');
  await page.waitForTimeout(100);
  await expect(page).toHaveURL(/\/12\/3$/);
  await page.keyboard.press('Alt+b');
  await expect(page).toHaveURL(/\/11\/14\/6$/);
});

// Synthetic week header like Proton's, showing seven days starting on the given day of the month.
async function showWeek(page, first) {
  await page.evaluate(first => {
    document.querySelector('[data-testid="calendar-day-week-view:week-header"]')?.remove();
    const header = document.createElement('div');
    header.dataset.testid = 'calendar-day-week-view:week-header';
    for (let i = 0; i < 7; i++) {
      const button = document.createElement('button');
      button.innerHTML = `<span class="calendar-grid-heading-number">${new Date(Date.UTC(2026, 10, first + i)).getUTCDate()}</span>`;
      header.append(button);
    }
    document.body.append(header);
  }, first);
}

test('Shift + arrows move the week view by one day', async ({ calendar: { page, evaluate } }) => {
  await page.evaluate(() => {
    history.pushState(null, '', '/u/14/week/2026/11/22/6');
    document.body.dataset.pops = '0';
    window.addEventListener('popstate', () => { document.body.dataset.pops = String(Number(document.body.dataset.pops) + 1); });
  });
  await page.keyboard.press('Shift+ArrowRight');
  await expect(page).toHaveURL(/\/u\/14\/week\/2026\/11\/23\/6$/);
  await expect(page.locator('body')).toHaveAttribute('data-pops', '1');
  await page.evaluate(() => history.pushState(null, '', '/u/14/week/2026/12/31/3'));
  await page.keyboard.press('Shift+ArrowRight');
  await expect(page).toHaveURL(/\/week\/2027\/1\/1\/3$/);
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('Shift+ArrowLeft');
  await expect(page).toHaveURL(/\/week\/2026\/12\/30\/3$/);
  // Without a range, Proton shows the whole week containing the date.
  await showWeek(page, 22);
  await page.evaluate(() => history.pushState(null, '', '/u/14/week/2026/11/25'));
  await page.keyboard.press('Shift+ArrowLeft');
  await expect(page).toHaveURL(/\/u\/14\/week\/2026\/11\/21\/6$/);
  // The default view shows today's week.
  // The page clock does not reach the extension's isolated world, so fix its date there.
  await evaluate(`{ const RealDate = Date; globalThis.Date = class extends RealDate {
    constructor(...args) { args.length ? super(...args) : super(2026, 10, 25, 12); }
  }; }`);
  await page.evaluate(() => history.pushState(null, '', '/u/14/'));
  await page.keyboard.press('Shift+ArrowRight');
  await expect(page).toHaveURL(/\/u\/14\/week\/2026\/11\/23\/6$/);
  await page.locator('#search').focus();
  await page.keyboard.press('Shift+ArrowLeft');
  await expect(page).toHaveURL(/\/11\/23\/6$/);
  await page.locator('#search').blur();
  for (const url of ['/u/14/month/2026/12/30', '/u/14/day/2026/12/30']) {
    await page.evaluate(url => history.pushState(null, '', url), url);
    await page.keyboard.press('Shift+ArrowLeft');
    await page.waitForTimeout(100);
    await expect(page).toHaveURL(new RegExp(`${url}$`));
  }
  // A default view without a week header (such as month) is left alone.
  await page.evaluate(() => {
    document.querySelector('[data-testid="calendar-day-week-view:week-header"]').remove();
    history.pushState(null, '', '/u/14/');
  });
  await page.keyboard.press('Shift+ArrowLeft');
  await page.waitForTimeout(100);
  await expect(page).toHaveURL(/\/u\/14\/$/);
  await evaluate('chrome.storage.local.set({ features: { day: false } })');
  await page.evaluate(() => history.pushState(null, '', '/u/14/week/2026/12/30/6'));
  await page.keyboard.press('Shift+ArrowLeft');
  await page.waitForTimeout(100);
  await expect(page).toHaveURL(/\/week\/2026\/12\/30\/6$/);
});
