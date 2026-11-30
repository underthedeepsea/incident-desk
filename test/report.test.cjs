'use strict';

const assert = require('node:assert/strict');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { testService, temporary, permanent } = require('./support.cjs');
const XLSX = require('xlsx');

const dayFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
const dayOf = (instant, offset = 0) => dayFormat.format(instant + offset * 86_400_000);
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const draft = (page, cluster = '值班计算集群') => page.locator(`.report-candidate[data-report-cluster="${cluster}"]`).first();
const reportActions = (page, action, choice) => page.locator(`[data-report-action="${action}"]${choice ? `[data-choice="${choice}"]` : ''}`);
const menu = (page) => page.locator('#navigation a').allTextContents();
const screenshots = process.env.AUDIT_TEST_ARTIFACTS;

const bindingName = '__Host-incident_session_binding';

async function watchConfirmation(page) {
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.querySelector('#toast:not([hidden])')?.textContent.includes('已确认本次会话内的关联') ||
          [...document.querySelectorAll('h2')].some((h) => /本次已确认 · [1-9]/u.test(h.textContent))) {
        sessionStorage.setItem('report-test-confirmed', 'true');
      }
    }).observe(document, { childList: true, subtree: true, attributes: true });
  });
}

async function seed(s, admin) {
  let { revision, clock } = await s.workspace(admin);
  const before = dayOf(clock.at, -2);
  const after = dayOf(clock.at, -1);
  const symptom = '=RPT(),"系统告警"\n详情下一行';
  async function create(source, id, started, cluster, text = '待核对告警') {
    const hybrid = source === 'hybrid';
    const fields = {
      '故障事件id': id, '故障现象': text,
      [hybrid ? '故障发生时间（告警时间）' : '故障发生时间']: started,
      [hybrid ? '集群名称（ARMS）' : '资源池集群']: cluster
    };
    const { uid, snapshot } = (await s.api('tickets', { source, fields, revision }, admin.cookie, 201)).json;
    revision = snapshot.revision;
    return uid;
  }
  const pd = await create('pd', 'RPT-PD', before + ' 23:59:50', '值班计算集群', symptom);
  const arms = await create('hybrid', 'RPT-ARMS', before + 'T16:00:14Z', '值班计算集群');
  await create('gpu', 'RPT-GPU', after + ' 00:00:25+08:00', '值班计算集群');
  await create('pd', 'RPT-MINUTE', after + ' 00:00', '值班计算集群');
  const other = await create('gpu', 'RPT-OTHER', after + ' 00:00:15', '其他集群');
  let closeDay;
  for (const [operation, input] of [
    ['claim', {}], ['impact', { priority: 'P1', impact: '样例业务' }], ['verify', { note: '样例复测' }],
    ['close', { note: '首次结单' }], ['reopen', { note: '再次处理' }],
    ['verify', { note: '重新复测' }], ['close', { note: '再次结单' }]
  ]) {
    const { snapshot } = (await s.api(`tickets/${pd}/action`, { revision, operation, input }, admin.cookie)).json;
    revision = snapshot.revision;
    if (operation === 'close') {
      const record = snapshot.records.find(({ uid }) => uid === pd);
      const day = dayOf(record.work.history.at(-1).at);
      closeDay ??= day;
      assert.equal(day, closeDay);
    }
  }
  return { pd, arms, other, before, after, closeDay, symptom, revision };
}

async function openBrowser(t, width = 1440) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, headless: true,
    args: ['--disable-background-networking', '--disable-sync'] });
  t.after(() => browser.close());
  const context = await browser.newContext({
    ignoreHTTPSErrors: true, acceptDownloads: true, viewport: { width, height: 940 },
    timezoneId: 'Asia/Shanghai', locale: 'zh-CN'
  });
  const page = await context.newPage();
  page.setDefaultTimeout(9_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.diagnostic('Chromium ' + browser.version());
  return { page, context, errors };
}

async function login(page, username, first = false) {
  await heading(page, '登录工作台').waitFor();
  await page.locator('#login-form [name=username]').fill(username);
  await page.locator('#login-form [name=password]').fill(first ? temporary : permanent);
  await page.locator('#login-form button[type=submit]').click();
  if (first) {
    await heading(page, '更改密码').waitFor();
    assert.equal(page.url().split('?')[1], 'password=1&next=report');
    await page.locator('#password-form [name=currentPassword]').fill(temporary);
    await page.locator('#password-form [name=password]').fill(permanent);
    await page.locator('#password-form [name=confirmation]').fill(permanent);
    await page.locator('#password-form button[type=submit]').click();
  }
}

async function capture(page, name) {
  if (!screenshots) return;
  await mkdir(screenshots, { recursive: true });
  await page.screenshot({ path: join(screenshots, name + '.png'), fullPage: true });
}

async function gridGeometry(page) {
  return page.evaluate(() => {
    const box = ({ left, right, top, bottom, width }) => ({ left, right, top, bottom, width });
    const rect = (selector) => box(document.querySelector(selector).getBoundingClientRect());
    return {
      scrollWidth: document.documentElement.scrollWidth,
      cards: [...document.querySelectorAll('.duty-metric')].map((node) => box(node.getBoundingClientRect())),
      table: rect('.duty-queue-layout > .queue-panel'),
      side: rect('.duty-queue-layout > .duty-side'),
      focus: rect('.duty-side > .focus-card'),
      sla: rect('.duty-side > .sla-summary')
    };
  });
}

async function csvFrom(page, kind) {
  const [download] = await Promise.all([page.waitForEvent('download'), reportActions(page, 'download-' + kind).click()]);
  const text = await readFile(await download.path(), 'utf8');
  assert.equal(text.codePointAt(0), 0xfeff);
  assert.ok(text.endsWith('\r\n'));
  const { Sheets, SheetNames } = XLSX.read(text.slice(1), { type: 'string', raw: true, FS: ',' });
  return XLSX.utils.sheet_to_json(Sheets[SheetNames[0]], { header: 1, raw: true, defval: '' });
}

test('production HTTPS report, dashboard grid, drill-down, filtered CSVs and print', { timeout: 65_000 }, async (t) => {
  const s = await testService(t);
  const admin = await s.bootstrap();
  const fixture = await seed(s, admin);
  await s.addAccount(admin, 'report-reader', 'reader', '报表只读');
  const reportUrl = s.origin + '/v2/report';
  const anon = await s.request('/v2/report');
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.location, '/login?next=report');
  const wrongHost = await s.request('/v2/report', { headers: { Host: 'example.invalid' } });
  assert.equal(wrongHost.status, 403);
  const wrongOrigin = await s.request('/v2/report', { headers: { Origin: 'https://example.invalid' } });
  assert.equal(wrongOrigin.status, 403);
  const protectedReport = await s.request('/v2/report', { cookie: admin.cookie });
  assert.equal(protectedReport.status, 200);
  assert.match(protectedReport.headers['content-security-policy'], /script-src 'self'/u);
  assert.equal(protectedReport.headers['strict-transport-security'], 'max-age=31536000');
  for (const [asset, type] of [['report-data.js', 'text/javascript'], ['reports.js', 'text/javascript'], ['reports.css', 'text/css']]) {
    const result = await s.request('/v2/' + asset);
    assert.equal(result.status, 200);
    assert.match(result.headers['content-type'], new RegExp('^' + type, 'u'));
    assert.equal(result.headers['cache-control'], 'no-store');
  }

  const { page, context, errors } = await openBrowser(t);
  await page.goto(reportUrl);
  assert.equal(page.url(), s.origin + '/login?next=report');
  await login(page, 'report-reader', true);
  await heading(page, '工单报表').waitFor();
  assert.equal(page.url(), reportUrl);
  assert.deepEqual(await menu(page), ['值班工作台', '工单列表', '问题管理', '导入批次']);
  const cookie = (await context.cookies()).find(({ name }) => name === '__Host-incident_session');
  assert.deepEqual([cookie.secure, cookie.httpOnly, cookie.sameSite], [true, true, 'Strict']);
  assert.equal((await context.request.get(s.origin + '/accounts')).status(), 403);

  await page.locator('#navigation a[href="#dashboard"]').click();
  await heading(page, '值班工作台').waitFor();
  assert.equal(await page.locator('.page-heading a[href="#import"]').count(), 0);
  assert.equal(await page.locator('.report-dashboard svg .trend-line').count(), 2);
  assert.equal(await page.locator('#trend-plot .trend-line').count(), 3);
  const positions = {};
  const close = (left, right) => assert.ok(Math.abs(left - right) <= 0.05, `${left} != ${right}`);
  for (const width of [1440, 1280, 1171, 1170, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 940 });
    const grid = await gridGeometry(page);
    positions[width] = grid;
    const { cards, table, side, focus, sla, scrollWidth } = grid;
    assert.equal(scrollWidth, width, 'dashboard overflow at ' + width);
    if (width > 1170) {
      for (const card of cards) close(card.width, cards[0].width);
      for (let index = 1; index < cards.length; index++) close(cards[index].left - cards[index - 1].right, 12);
      close(table.left, cards[0].left);
      close(table.right, cards[2].right);
      close(side.left, cards[3].left);
      close(side.right, cards[3].right);
      close(table.top, side.top);
      close(table.bottom, side.bottom);
      close(focus.left, side.left);
      close(focus.right, side.right);
      close(sla.left, side.left);
      close(sla.right, side.right);
      close(sla.bottom, side.bottom);
    } else {
      close(table.left, side.left);
      close(table.right, side.right);
      assert.ok(side.top >= table.bottom, 'stacked queues at ' + width);
      close(focus.top, sla.top);
    }
    if ([1440, 1171, 390].includes(width)) await capture(page, 'report-release-dashboard-' + width);
  }
  if (screenshots) await writeFile(join(screenshots, 'report-release-grid.json'), JSON.stringify(positions, null, 2) + '\n');
  t.diagnostic('dashboard aligned at 1440/1280/1171; stacked at 1170/768/390/320');

  await page.setViewportSize({ width: 1440, height: 940 });
  await page.locator(`.report-dashboard .trend-day[aria-label^="${fixture.before}"]`).press('Enter');
  await heading(page, '工单报表').waitFor();
  await heading(page, fixture.before + ' 工单明细').waitFor();
  assert.match(await page.locator('#report-detail').innerText(), /RPT-PD/u);
  await page.getByRole('button', { name: '查看工单 RPT-PD' }).click();
  await page.locator('#ticket-dialog[open]').waitFor();
  await page.getByRole('button', { name: '关闭工单' }).click();
  await heading(page, '日汇总').waitFor();
  const cells = async (day) => page.locator('.report-summary-table tbody tr').filter({ hasText: day }).locator('td').allTextContents();
  assert.deepEqual(await cells(fixture.before), ['1', '0', '0', '1', '0']);
  assert.deepEqual(await cells(fixture.after), ['1', '1', '2', '4', '0']);
  assert.deepEqual(await cells(fixture.closeDay), ['0', '0', '0', '0', '1']);
  assert.equal(await page.locator('.report-analytics svg .trend-line').count(), 2);
  for (const range of [7, 30, 14]) {
    await reportActions(page, 'range', range).click();
    assert.equal(await page.locator('.report-summary-table tbody tr').count(), range);
    assert.equal(await page.locator('.report-analytics svg circle').count(), range * 2);
  }
  for (const width of [768, 390, 320]) {
    await page.setViewportSize({ width, height: 940 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, 'report overflow at ' + width);
    if (width === 390) await capture(page, 'report-release-report-390');
  }
  await page.setViewportSize({ width: 1440, height: 940 });
  const form = page.locator('#report-filters');
  await form.locator('[name=start]').fill(fixture.after);
  await form.locator('[name=end]').fill(fixture.before);
  assert.equal(await form.getByRole('alert').isVisible(), true);
  assert.equal(await reportActions(page, 'download-daily').isDisabled(), true);
  await reportActions(page, 'clear').click();
  await form.locator('[name=source]').selectOption('pd');
  await form.locator('[name=status]').selectOption('closed');
  await form.locator('[name=priority]').selectOption('P1');
  await form.locator('[name=query]').fill('RPT-PD');
  assert.deepEqual(await cells(fixture.after), ['0', '0', '0', '0', '0']);
  await page.locator('#report-detail').getByRole('button', { name: '当日关单 1' }).click();
  assert.match(await page.locator('#report-detail').innerText(), /RPT-PD/u);
  const detail = await csvFrom(page, 'tickets');
  const daily = await csvFrom(page, 'daily');
  assert.deepEqual(detail.slice(1).map((row) => [row[0], row[1], row[2], row[8], ...row.slice(10)]), [
    [fixture.before, 'RPT-PD', "'" + fixture.symptom, fixture.before + ' 23:59:50', '1', '0'],
    [fixture.closeDay, 'RPT-PD', "'" + fixture.symptom, fixture.before + ' 23:59:50', '0', '1']
  ]);
  assert.match(detail[2][9], new RegExp('^' + fixture.closeDay + ' ', 'u'));
  assert.deepEqual(daily.find(([day]) => day === fixture.closeDay).slice(1), ['0', '0', '0', '0', '1']);
  await page.evaluate(() => { window.print = () => { document.body.dataset.reportPrint = 'true'; }; });
  await reportActions(page, 'print').click();
  assert.equal(await page.locator('body').getAttribute('data-report-print'), 'true');
  await page.emulateMedia({ media: 'print' });
  assert.equal(await page.locator('.report-summary').isVisible(), true);
  assert.equal(await page.locator('#navigation').isVisible(), false);
  await page.emulateMedia({ media: null });
  await capture(page, 'report-release-filtered-report-1440');
  await page.locator('#navigation a[href="#tickets"]').click();
  await page.locator('#ticket-priority').selectOption('P1');
  assert.deepEqual(await page.locator('#ticket-results .ticket-id').allTextContents(), ['RPT-PD']);
  assert.deepEqual(errors, []);
});

test('production time suggestions are local, session-bound and reject late permissions', { timeout: 65_000 }, async (t) => {
  const s = await testService(t);
  const admin = await s.bootstrap();
  const fixture = await seed(s, admin);
  const role = (await s.api('roles', { name: '验收关联', permissions: ['view', 'ticket.links'] }, admin.cookie, 201)).json.role;
  await s.addAccount(admin, 'report-linker', role.id, '关联验收');
  const formalLinks = `tickets/${fixture.pd}/links`;
  await s.api(formalLinks, { revision: fixture.revision, target: fixture.other, remove: false }, admin.cookie);
  const original = await s.workspace(admin);
  const observedDb = await readFile(s.filename);
  const { page, context, errors } = await openBrowser(t);
  await watchConfirmation(page);
  await page.goto(s.origin + '/v2/report');
  await login(page, 'report-linker', true);
  await heading(page, '工单报表').waitFor();
  await page.locator('#navigation a[href="#tickets"]').click();
  await page.getByRole('button', { name: '查看工单 RPT-PD' }).click();
  await page.locator('#ticket-dialog').getByRole('button', { name: '关联工单', exact: true }).click();
  await page.getByRole('link', { name: '查看同集群时间预关联' }).click();
  await heading(page, '同集群时间预关联').waitFor();
  assert.match(await page.locator('.report-association-rules').innerText(), /当前工单 RPT-PD/u);
  assert.deepEqual(await draft(page).locator('.ticket-id').allTextContents(), ['RPT-PD · P1 · 已关闭', 'RPT-ARMS · P3 · 待认领']);
  assert.match(await draft(page).innerText(), /相差 24 秒/u);
  await page.locator('#report-window').selectOption('60');
  assert.equal(await draft(page).locator('li').count(), 3);
  assert.match(await draft(page).innerText(), /相差 35 秒/u);
  await page.locator('#report-window').selectOption('30');
  await draft(page).getByRole('button', { name: '确认关联' }).click();
  await heading(page, '本次已确认 · 1 组').waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('report-test-confirmed')), 'true');
  const afterConfirmation = await s.workspace(admin);
  assert.deepEqual(afterConfirmation.records, original.records);
  assert.deepEqual(afterConfirmation.links, original.links);
  assert.equal(afterConfirmation.revision, original.revision);
  assert.deepEqual(await readFile(s.filename), observedDb);
  await capture(page, 'report-release-local-confirmation-1440');

  await page.reload();
  await heading(page, '本次已确认 · 0 组').waitFor();
  await page.evaluate(() => sessionStorage.removeItem('report-test-confirmed'));
  const sessionPath = s.origin + '/api/session';
  const seen = [];
  const first = Promise.withResolvers();
  const continueFirst = Promise.withResolvers();
  const firstDelivered = Promise.withResolvers();
  await page.route(sessionPath, async (route) => {
    const response = await route.fetch();
    seen.push({ status: response.status(), binding: route.request().headers()['x-incident-session'] });
    if (seen.length === 1) {
      first.resolve();
      await continueFirst.promise;
      await route.fulfill({ response });
      firstDelivered.resolve();
    } else {
      await route.fulfill({ response });
    }
  });
  try {
    await draft(page).getByRole('button', { name: '确认关联' }).click();
    await first.promise;
    await page.locator('#report-window').selectOption('60');
    continueFirst.resolve();
    await firstDelivered.promise;
    await heading(page, '本次已确认 · 0 组').waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.getItem('report-test-confirmed')), null);
  } finally {
    continueFirst.resolve();
    await page.unroute(sessionPath);
  }
  assert.deepEqual(seen.map(({ status }) => status), [200]);
  assert.ok(seen[0].binding);

  await page.reload();
  await heading(page, '本次已确认 · 0 组').waitFor();
  const firstSuccess = Promise.withResolvers();
  const continueRevoke = Promise.withResolvers();
  const lastResult = Promise.withResolvers();
  const lastResponse = Promise.withResolvers();
  const responses = [];
  await page.route(sessionPath, async (route) => {
    const response = await route.fetch();
    responses.push({ status: response.status(), binding: route.request().headers()['x-incident-session'] });
    if (responses.length === 1) {
      firstSuccess.resolve();
      await continueRevoke.promise;
    } else {
      lastResult.resolve(response.status());
      await lastResponse.promise;
    }
    await route.fulfill({ response });
  });
  try {
    await draft(page).getByRole('button', { name: '确认关联' }).click();
    await firstSuccess.promise;
    await s.api('roles/' + role.id, { name: role.name, revision: role.revision, permissions: ['view'] }, admin.cookie);
    continueRevoke.resolve();
    assert.equal(await lastResult.promise, 401);
    await heading(page, '本次已确认 · 0 组').waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.getItem('report-test-confirmed')), null);
    lastResponse.resolve();
    await heading(page, '登录工作台').waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.getItem('report-test-confirmed')), null);
  } finally {
    continueRevoke.resolve();
    lastResponse.resolve();
    await page.unroute(sessionPath);
  }
  assert.deepEqual(responses.map(({ status }) => status), [200, 401]);
  assert.ok(responses[0].binding);
  assert.equal(responses[0].binding, responses[1].binding);
  await login(page, 'report-linker');
  await heading(page, '值班工作台').waitFor();
  await page.goto(s.origin + '/v2/#association');
  await heading(page, '同集群时间预关联').waitFor();
  assert.equal(await draft(page).getByRole('button', { name: '确认关联' }).count(), 0);
  const denied = await context.request.post(s.origin + '/api/' + formalLinks, {
    headers: { Origin: s.origin }, data: { revision: original.revision, target: fixture.arms, remove: false }
  });
  assert.equal(denied.status(), 403);
  const after = await s.workspace(admin);
  assert.deepEqual(after.records, original.records);
  assert.deepEqual(after.links, original.links);
  assert.equal(after.revision, original.revision);
  assert.deepEqual(errors, []);
  t.diagnostic('late window response discarded; live same-session permission reads returned 200 then 401; no confirmation or workspace mutation');
});

test('an old terminal response cannot confirm after the browser has switched sessions', { timeout: 65_000 }, async (t) => {
  const s = await testService(t);
  const admin = await s.bootstrap();
  await seed(s, admin);
  await s.addAccount(admin, 'session-linker', 'operator', '关联账号');
  await s.addAccount(admin, 'session-reader', 'reader', '只读账号');
  await s.changePassword(await s.login('session-reader', temporary));
  const original = await s.workspace(admin);
  const { page, context, errors } = await openBrowser(t);
  await watchConfirmation(page);
  const loginEndpoint = s.origin + '/api/session/login';
  const sessionEndpoint = s.origin + '/api/session';
  const noSuccess = async () => {
    await heading(page, '本次已确认 · 0 组').waitFor();
    assert.equal(await page.evaluate(() => sessionStorage.getItem('report-test-confirmed')), null);
  };
  async function startAssociation(first = false) {
    await page.goto(s.origin + (first ? '/v2/report' : '/login?next=report'));
    await login(page, 'session-linker', first);
    await heading(page, '工单报表').waitFor();
    await page.goto(s.origin + '/v2/#association');
    await noSuccess();
  }
  const confirm = () => draft(page).getByRole('button', { name: '确认关联' }).click();
  await startAssociation(true);
  const binding = (await context.cookies()).find(({ name }) => name === bindingName);
  assert.deepEqual([binding.path, binding.secure, binding.httpOnly, binding.sameSite], ['/', true, false, 'Strict']);
  const current = await context.request.get(sessionEndpoint);
  assert.equal(binding.value, (await current.json()).account.sessionKey);
  assert.equal((await s.request('/api/session', { cookie: bindingName + '=' + binding.value })).status, 401);
  assert.equal((await s.request('/api/session', { cookie: '__Host-incident_session=' + binding.value })).status, 401);
  const cookieText = await page.evaluate(() => document.cookie);
  assert.ok(cookieText.includes(bindingName + '='));
  assert.doesNotMatch(cookieText, /(?:^|; )__Host-incident_session=/u);

  await page.route(sessionEndpoint, (route) => route.abort(), { times: 1 });
  await confirm();
  await page.getByRole('status').getByText(/无法连接工作台/u).waitFor();
  await noSuccess();

  // The previous release's bearer still opens pages, and only the new confirmation needs a fresh login.
  await context.clearCookies({ name: bindingName });
  await page.reload();
  await heading(page, '同集群时间预关联').waitFor();
  await confirm();
  await page.getByRole('status').getByText('未确认关联。请重新登录后再试。').waitFor();
  await noSuccess();
  const legacy = await context.request.get(sessionEndpoint);
  assert.equal(legacy.status(), 200);
  assert.equal(legacy.headers()['set-cookie'], undefined);
  await page.locator('.account-menu summary').click();
  await page.getByRole('button', { name: '退出登录' }).click();
  await heading(page, '登录工作台').waitFor();

  for (const mode of ['api', 'login form']) {
    await startAssociation();
    const activeBinding = (await context.cookies()).find(({ name }) => name === bindingName).value;
    const finishLogin = Promise.withResolvers();
    const loginHeld = Promise.withResolvers();
    let other;
    if (mode === 'login form') {
      other = await context.newPage();
      await other.route(loginEndpoint, async (route) => {
        loginHeld.resolve();
        await finishLogin.promise;
        await route.continue();
      });
      await other.goto(s.origin + '/login');
      await login(other, 'session-reader');
      await loginHeld.promise;
    }
    await page.bringToFront();
    await page.reload();
    await noSuccess();
    const statuses = [];
    const terminal = Promise.withResolvers();
    const deliver = Promise.withResolvers();
    await page.route(sessionEndpoint, async (route) => {
      const response = await route.fetch();
      statuses.push(response.status());
      if (statuses.length === 2) {
        terminal.resolve();
        await deliver.promise;
      }
      await route.fulfill({ response });
    });
    try {
      await confirm();
      await terminal.promise;
      if (other) {
        finishLogin.resolve();
        await heading(other, '值班工作台').waitFor();
      } else {
        const response = await context.request.post(loginEndpoint, {
          headers: { Origin: s.origin }, data: { username: 'session-reader', password: permanent }
        });
        assert.equal(response.status(), 200);
        assert.equal(response.headers()['cache-control'], 'no-store');
      }
      const live = await context.request.get(sessionEndpoint);
      assert.deepEqual((await live.json()).account.permissions, ['view']);
      assert.notEqual((await context.cookies()).find(({ name }) => name === bindingName).value, activeBinding);
      assert.deepEqual(await page.evaluate(() => [document.hidden, document.hasFocus()]), [false, true]);
      deliver.resolve();
      await page.getByRole('status').getByText('未确认关联。请重新登录后再试。').waitFor();
      await noSuccess();
      assert.deepEqual(statuses, [200, 200]);
      t.diagnostic(mode + ' changed the browser owner before the old terminal 200; no confirmation');
    } finally {
      finishLogin.resolve();
      deliver.resolve();
      await page.unroute(sessionEndpoint);
      await other?.close();
    }
  }

  const logout = await context.request.post(s.origin + '/api/session/logout', { headers: { Origin: s.origin }, data: {} });
  assert.equal(logout.status(), 200);
  for (const name of ['__Host-incident_session', bindingName]) {
    assert.equal((await context.cookies()).some((item) => item.name === name), false);
  }
  assert.equal((await context.request.get(sessionEndpoint)).status(), 401);
  const after = await s.workspace(admin);
  assert.deepEqual([after.records, after.links, after.revision], [original.records, original.links, original.revision]);
  assert.deepEqual(errors, []);
});
