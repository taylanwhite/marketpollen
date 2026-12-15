// Run from web with Playwright available. No API calls leave the isolated browser context.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { build } = require('esbuild');
async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('Timed out: ' + predicate);
    await new Promise((r) => setTimeout(r, 35));
  }
}
async function test() {
  const bundle = await build({
    stdin: {
      contents: `
      import * as q from './src/utils/offlineQueue';
      import * as db from './src/utils/idb';
      import {clearLocalUserData} from './src/utils/clearLocalData';
      import {OfflineProvider} from './src/contexts/OfflineContext';
      import {OfflineIndicator} from './src/components/OfflineIndicator';
      import {ThemeProvider} from '@mui/material/styles';
      import theme from './src/theme';
      import {createRoot} from 'react-dom/client';
      import {MemoryRouter} from 'react-router-dom';
      import {TermsGate} from './src/components/legal/TermsGate';
      Object.assign(window, {q, db, clearLocalUserData, owner:'a', mockToken:'fixture', changes:0});
      q.subscribe(()=>window.changes++);
      q.setOfflineTokenGetter(async()=>window.mockToken);
      const root = createRoot(document.getElementById('root'));
      window.renderScreen = failed => root.render(<ThemeProvider theme={theme}><MemoryRouter><OfflineProvider>
        {failed ? <TermsGate><div>App</div></TermsGate> : <OfflineIndicator />}
      </OfflineProvider></MemoryRouter></ThemeProvider>);
      window.renderScreen(false);
    `,
      loader: 'tsx',
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'fixture',
        setup(b) {
          b.onResolve({ filter: /contexts\/AuthContext$/ }, () => ({ path: 'user', namespace: 'mock' }));
          b.onResolve({ filter: /^@clerk\/react$/ }, () => ({ path: 'clerk', namespace: 'mock' }));
          b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
            contents:
              'export const useAuth=()=>({userId:window.owner,isSignedIn:true}); export const useClerk=()=>({})',
          }));
        },
      },
    ],
  });
  const browser = await chromium.launch({ executablePath: process.env.BROWSER_PATH });
  try {
    const ctx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const requests = [],
      errors = [];
    let mode = 'ok';
    await ctx.route('**/*', async (route) => {
      const req = route.request(),
        path = new URL(req.url()).pathname;
      if (path === '/')
        return route.fulfill({
          contentType: 'text/html',
          body: '<div id="root" style="display:flex;justify-content:flex-end;padding:12px"></div>',
        });
      if (path === '/api/health') return route.fulfill({ json: { ok: true, ts: Date.now() } });
      const data = req.postDataJSON();
      const id = data?.id ?? path.split('/').pop();
      requests.push([id, req.headers()['x-outbox-owner']]);
      if (mode === '401') return route.fulfill({ status: 401, json: { error: 'Unauthorized' } });
      if (mode === 'html') return route.fulfill({ contentType: 'text/html', body: '<html>Login</html>' });
      if (mode === 'blocked' && id === 'bad')
        return route.fulfill({ status: 404, json: { error: 'Store not found' } });
      if (mode === 'slow') await new Promise((r) => setTimeout(r, 200));
      return route.fulfill({
        json: { id, savedVisitId: mode === 'incomplete' ? undefined : data?.visitChange?.visit.id },
      });
    });
    async function open() {
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto('https://app.test/');
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      return page;
    }
    const page = await open();
    const batch = (ids) =>
      page.evaluate(
        (ids) =>
          q.saveBatch(
            ids.map((id) => ({
              method: 'POST',
              url: '/api/contacts?storeId=s',
              body: { id },
              label: 'New contact ' + id,
            })),
          ),
        ids,
      );
    const pending = () => page.evaluate(async () => (await db.outboxAll()).length);
    const retry = () => page.evaluate(() => q.retryAll());
    await page.evaluate(() => q.setOfflineUser('a', true));
    await page.waitForTimeout(100);
    mode = '401';
    await batch(Array.from({ length: 87 }, (_, i) => 'row' + i));
    assert.equal(requests.length, 1);
    assert.equal(await pending(), 87);
    async function popup(label, expected, name) {
      await page.getByText(label, { exact: true }).click({ timeout: 3000 });
      await page.getByText(expected).first().waitFor({ timeout: 2500 });
      await page.waitForTimeout(250);
      const fits = await page.evaluate(() => {
        const r = document.querySelector('.MuiPopover-paper').getBoundingClientRect();
        const b = [...document.querySelectorAll('button')]
          .find((b) => b.textContent.includes('Retry now'))
          ?.getBoundingClientRect();
        return (
          r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && (!b || b.bottom <= innerHeight)
        );
      });
      assert.ok(fits, 'Popup fits: ' + name);
      if (process.env.SCREEN_DIR)
        await page.screenshot({ path: process.env.SCREEN_DIR + '/' + name + '.png' });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);
    }
    await popup('Sign in', 'Sync paused', 'phone-login');
    mode = 'ok';
    await retry();
    assert.equal(await pending(), 0);
    assert.equal(requests.length, 88);
    await page.evaluate(() => (window.mockToken = null));
    await batch(['no-login']);
    assert.equal(await pending(), 1);
    assert.equal(requests.length, 88);
    await page.evaluate(() => (window.mockToken = 'fixture'));
    mode = 'html';
    await retry();
    assert.equal(await pending(), 1);
    mode = 'ok';
    await retry();
    assert.equal(await pending(), 0);
    // Persist the entire chain even if the tab closes, and don't lose the
    // draft if the local transaction fails partway through.
    const rollback = await page.evaluate(async () => {
      await db.draftPut('visit:a:s', { note: 'unfinished' });
      try {
        await db.outboxAddBatch([{ id: 'same' }, { id: 'same' }], 'visit:a:s');
      } catch {}
      return [(await db.draftGet('visit:a:s')).note, await db.outboxCount()];
    });
    assert.deepEqual(rollback, ['unfinished', 0]);
    const savedBefore = requests.length;
    await ctx.setOffline(true);
    await page.waitForFunction(() => !q.getIsOnline());
    await page.evaluate(() =>
      q.saveBatch(
        [
          { method: 'POST', url: '/api/contacts?storeId=s', body: { id: 'offline' } },
          {
            method: 'PATCH',
            url: '/api/contacts/offline',
            body: { visitChange: { action: 'add', visit: { id: 'visit1' } } },
          },
          { method: 'POST', url: '/api/calendar-events', body: { id: 'followup', contactId: 'offline' } },
        ],
        'a',
        'visit:a:s',
      ),
    );
    assert.equal(await pending(), 3);
    assert.equal(await page.evaluate(() => db.draftGet('visit:a:s')), null);
    assert.equal(requests.length, savedBefore);
    mode = 'incomplete';
    await ctx.setOffline(false);
    await until(() => page.evaluate(async () => (await db.outboxAll())[0]?.attempts === 1));
    assert.equal(await pending(), 2);
    assert.equal(requests.length, savedBefore + 2);
    mode = 'ok';
    await retry();
    assert.equal(await pending(), 0);
    mode = 'blocked';
    const start = requests.length;
    await page.evaluate(() =>
      q.saveBatch([
        { method: 'POST', url: '/api/contacts?storeId=s', body: { id: 'bad' }, label: 'New contact' },
        { method: 'PATCH', url: '/api/contacts/bad', body: {}, label: 'Log visit' },
        {
          method: 'POST',
          url: '/api/calendar-events',
          body: { id: 'event', contactId: 'bad' },
          label: 'Schedule follow-up',
        },
        { method: 'POST', url: '/api/contacts', body: { id: 'independent' } },
      ]),
    );
    assert.deepEqual(
      requests.slice(start).map(([id]) => id),
      ['bad', 'independent'],
    );
    assert.equal(await pending(), 3);
    await popup('3 not sent', 'Store not found', 'phone-blocked');
    const before = await page.evaluate(() => window.changes);
    await page.evaluate(async () => {
      await q.pingNow();
      await q.pingNow();
    });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.changes), before);
    await page.evaluate(async () => {
      q.setOfflineUser(null);
      await clearLocalUserData();
      window.owner = 'b';
      q.setOfflineUser('b', true);
      await q.retryAll();
    });
    assert.equal(await pending(), 3);
    assert.ok(requests.every(([, owner]) => owner === 'a'));
    await popup('3 not sent', 'another account', 'phone-owner');
    async function accountFailure() {
      await page.evaluate(() => window.renderScreen(true));
      const button = page.getByRole('button', { name: 'Retry', exact: true });
      await button.waitFor({ timeout: 3000 });
      assert.ok(await button.isVisible());
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.evaluate(() => window.renderScreen(false));
    }
    await accountFailure();
    await page.setViewportSize({ width: 1280, height: 800 });
    await accountFailure();
    await popup('3 not sent', 'another account', 'desktop-owner');
    mode = 'slow';
    const other = await open();
    const n = requests.length;
    await Promise.all(
      [page, other].map((p) =>
        p.evaluate(async () => {
          window.owner = 'a';
          q.setOfflineUser('a', true);
          await q.retryAll();
        }),
      ),
    );
    await page.waitForFunction(() => q.getPendingCount() === 0, null, { timeout: 4000 });
    assert.deepEqual(
      requests.slice(n).map(([id]) => id),
      ['bad', 'bad', 'event'],
    );
    assert.equal(await pending(), 0);
    await other.close();
    await page.evaluate(async () => {
      q.setOfflineUser(null);
      await db.outboxAddBatch([
        { method: 'POST', url: '/api/contacts', id: 'legacy', body: { id: 'old' } },
        {
          method: 'PATCH',
          url: '/api/contacts/old',
          id: 'legacyVisit',
          body: { reachouts: [{ id: 'reach-123', createdBy: 'a' }] },
        },
        { method: 'PATCH', url: '/api/contacts/private', id: 'unknown', label: 'Private name', body: {} },
      ]);
    });
    mode = 'ok';
    const next = await open();
    const beforeAccess = requests.length;
    await next.evaluate(async () => {
      q.setOfflineUser('a');
      await q.retryAll();
    });
    assert.equal(requests.length, beforeAccess);
    await next.evaluate(() => q.setOfflineUser('a', true));
    await next.waitForFunction(() => q.getPendingCount() === 1, null, { timeout: 4000 });
    assert.deepEqual(await next.evaluate(async () => (await db.outboxAll()).map((e) => e.id)), ['unknown']);
    const fallback = await open();
    await fallback.evaluate(async () => {
      Object.defineProperty(navigator, 'locks', { value: undefined });
      q.setOfflineUser('a', true);
      await q.enqueueOrSend({ method: 'POST', url: '/api/contacts', body: { id: 'fallback' } });
    });
    await until(() => fallback.evaluate(async () => (await db.outboxCount()) === 1));
    assert.equal(requests.at(-1)[0], 'fallback');
    assert.deepEqual(errors, []);
    console.log(
      'PASS: 375px + desktop, 87 writes, unauthorized, no token, HTML, dependencies, idle heartbeat, account isolation, sign-out, two tabs, legacy recovery',
    );
  } finally {
    await browser.close();
  }
}
test().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
