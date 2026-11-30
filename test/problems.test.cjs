'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { mkdir, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const F = require('../v2/workflow.js');
const R = require('../v2/report-data.js');
const { testService, temporary, permanent } = require('./support.cjs');

const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const tomorrow = () => F.day(Date.now() + 86_400_000);
const day = () => F.day(Date.now());
const title = '调度控制器连接池耗尽';
const roots = ['连接池回收线程阻塞', '连接池回收线程阻塞', '上游 DNS 解析失败'];
const ids = ['PROBLEM-01', 'PROBLEM-02', 'PROBLEM-03'];
const remediation = '为连接回收增加超时与限流';
const criterion = '持续压测 30 分钟，连接池占用低于 70%';
const verified = '压测 35 分钟，连接池占用峰值 62%';
const recurEvidence = '同一关联工单再次告警，限流未覆盖重试分支';
const captures = process.env.AUDIT_TEST_ARTIFACTS;

function command(state, operation, input) {
  return { revision: state.revision, problemRevision: state.problemRevision, commandId: randomUUID(), operation, input };
}

async function enroll(s, admin, name, role, displayName) {
  const profile = await s.addAccount(admin, name, role, displayName);
  return { profile, session: await s.changePassword(await s.login(name, temporary)) };
}

async function seed(s, admin) {
  let snapshot = await s.workspace(admin);
  const uids = [];
  for (const [index, eventId] of ids.entries()) {
    const fields = {
      '故障事件id': eventId, '故障现象': '调度连接异常 ' + (index + 1), '故障根因': roots[index],
      '故障发生时间': day() + ' 00:00:0' + (index + 1), '资源池集群': '生产近秒样例集群'
    };
    const result = (await s.api('tickets', { revision: snapshot.revision, source: 'pd', fields }, admin.cookie, 201)).json;
    snapshot = result.snapshot;
    uids.push(result.uid);
  }
  return { snapshot, uids };
}

async function browserContext(t, width = 1440) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, headless: true,
    args: ['--disable-background-networking', '--disable-sync'] });
  t.after(() => browser.close());
  return browser.newContext({ ignoreHTTPSErrors: true, viewport: { width, height: 940 }, timezoneId: 'Asia/Shanghai', locale: 'zh-CN' });
}

async function login(page, s, username) {
  await page.goto(s.origin + '/login');
  await heading(page, '登录工作台').waitFor();
  const form = page.locator('#login-form');
  await form.locator('[name=username]').fill(username);
  await form.locator('[name=password]').fill(permanent);
  await form.locator('button[type=submit]').click();
  await heading(page, '值班工作台').waitFor();
}

async function capture(page, name) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), (await page.viewportSize()).width);
  if (!captures) return;
  await mkdir(captures, { recursive: true });
  await page.screenshot({ path: join(captures, name + '.png'), fullPage: true });
}

const details = (owner) => ({
  title, owner, impact: '调度请求排队', workaround: '切换至备用控制器', evidence: '两份线程转储的回收线程停在同一锁'
});

test('problem writes are role scoped, revision checked and replayable across a service restart', { timeout: 45_000 }, async (t) => {
  const s = await testService(t);
  const admin = await s.bootstrap();
  const { uids } = await seed(s, admin);
  const { session: reader } = await enroll(s, admin, 'reader', 'reader', '只读核对员');
  const { session: ordinary } = await enroll(s, admin, 'ordinary', 'operator', '其他操作员');
  const { role } = (await s.api('roles', { name: '长期问题处理', permissions: ['view', 'problem.manage'] }, admin.cookie, 201)).json;
  const { session: owner, profile } = await enroll(s, admin, 'problem-owner', role.id, '问题负责人');
  const { session: verifier } = await enroll(s, admin, 'problem-verifier', role.id, '整改验证员');
  let state = await s.workspace(owner);
  assert.deepEqual(state.people, []);
  assert.ok(state.problemPeople.some((person) => person.id === verifier.account.id && person.assignable));
  assert.ok(!state.problemPeople.some((person) => person.id === reader.account.id));
  const legacyTicketRevision = state.revision;
  const create = command(state, 'create', details(profile.id));
  await s.api('problems', { ...create, input: details(reader.account.id) }, owner.cookie, 400);
  await s.api('problems', create, reader.cookie, 403);
  assert.equal((await s.api('problems', undefined, reader.cookie)).json.problems.length, 0);
  const concurrent = await Promise.all([1, 2].map(() => s.request('/api/problems', { body: create, cookie: owner.cookie })));
  assert.deepEqual(concurrent.map(({ status }) => status).sort(), [200, 201]);
  assert.equal(concurrent[0].json.id, concurrent[1].json.id);
  const id = concurrent[0].json.id;
  const path = 'problems/' + id;
  state = concurrent[0].json.snapshot;
  assert.equal(state.problemRevision, 1);
  assert.equal(state.revision, legacyTicketRevision);
  assert.equal(state.problems[0].history.length, 1);
  await s.api('problems', { ...create, input: { ...create.input, title: '异名冲突' } }, owner.cookie, 409);

  const staleTicket = (await s.api(path, { ...command(state, 'confirm', { ticketUid: uids[0], basis: '已核对' }), revision: state.revision - 1 }, owner.cookie, 409)).json;
  assert.equal(staleTicket.code, 'stale');
  assert.equal(staleTicket.snapshot.problems[0].tickets.length, 0);
  await s.api(path, command(state, 'confirm', { ticketUid: uids[0], basis: '已核对' }), ordinary.cookie, 403);
  await s.api(path, command(state, 'observe', { until: tomorrow(), plan: '跟踪连接池占用' }), owner.cookie, 409);
  const written = await Promise.all(uids.slice(0, 2).map((ticketUid) =>
    s.request('/api/' + path, { body: command(state, 'confirm', { ticketUid, basis: '线程转储锁位置一致' }), cookie: owner.cookie })));
  assert.deepEqual(written.map(({ status }) => status).sort(), [200, 409]);
  assert.equal(written.find(({ status }) => status === 409).json.code, 'stale');
  state = written.find(({ status }) => status === 200).json.snapshot;

  async function change(operation, input, session = owner, expected = 200) {
    const response = await s.api(path, command(state, operation, input), session.cookie, expected);
    if (expected === 200) state = response.json.snapshot;
    return response.json;
  }

  const first = state.problems[0].tickets[0].uid;
  const second = uids.slice(0, 2).find((uid) => uid !== first);
  await change('confirm', { ticketUid: second, basis: '两张线程转储同时出现池锁阻塞' });
  await change('exclude', { ticketUid: uids[2], basis: 'DNS 故障无池锁阻塞' });
  await change('remove', { ticketUid: uids[2], basis: '撤回初评，保留修订证据' });
  const audit = (await s.api('tickets/' + uids[2], undefined, reader.cookie)).json.problems[0];
  assert.equal(audit.decision, null);
  assert.deepEqual(audit.history.map(({ type }) => type), ['exclude', 'remove']);
  await change('exclude', { ticketUid: uids[2], basis: '已补 DNS 查询日志，异因排除' });

  await change('add-action', { description: remediation, owner: verifier.account.id, dueOn: tomorrow(), criterion });
  const actionId = state.problems[0].actions[0].id;
  await change('verify-action', { actionId, outcome: 'passed', result: verified }, ordinary, 403);
  await change('verify-action', { actionId, outcome: 'failed', result: '压测峰值仍为 95%' }, verifier);
  await change('observe', { until: tomorrow(), plan: '按日跟踪连接池占用' }, owner, 409);
  await change('verify-action', { actionId, outcome: 'passed', result: verified }, verifier);
  const sameVer = await change('verify-action', { actionId, outcome: 'passed', result: verified }, verifier);
  assert.equal(sameVer.changed, false);
  await change('observe', { until: tomorrow(), plan: '按日跟踪连接池占用' });
  assert.equal(state.problems[0].status, 'observing');
  await change('close', { result: '观察完成' }, owner, 409);
  const resume = command(state, 'recur', { ticketUid: first, basis: recurEvidence });
  const reopened = (await s.api(path, resume, owner.cookie)).json.snapshot;
  assert.deepEqual(reopened.records, state.records);
  assert.deepEqual(reopened.batches, state.batches);
  const issue = reopened.problems[0];
  assert.equal(issue.round, 2);
  assert.equal(issue.status, 'remediation');
  assert.equal(issue.actions[0].verification.result, verified);
  assert.deepEqual(issue.history.at(-1).details.observation.actionIds, [actionId]);
  assert.equal(issue.history.at(-1).details.ticket.uid, first);
  assert.equal(reopened.revision, legacyTicketRevision);
  assert.equal(issue.tickets.filter(({ decision }) => decision === 'confirmed').length, 2);
  assert.equal(issue.tickets.filter(({ decision }) => decision === 'excluded').length, 1);

  await s.stop();
  await s.start();
  const current = (await s.api(path, undefined, reader.cookie)).json;
  assert.deepEqual(current.problem, issue);
  assert.equal(current.problemRevision, reopened.problemRevision);
  const replay = (await s.api(path, resume, owner.cookie)).json;
  assert.equal(replay.replayed, true);
  assert.equal(replay.snapshot.problemRevision, reopened.problemRevision);
  assert.deepEqual(replay.snapshot.problems[0], issue);
  await s.api(path, command(reopened, 'edit', details(profile.id)), reader.cookie, 403);
  assert.deepEqual((await s.workspace(admin)).records, state.records);
});

test('three near-second tickets remain independent through manual problem review, observation and recurrence', { timeout: 65_000 }, async (t) => {
  const s = await testService(t);
  const admin = await s.bootstrap();
  const { session: reader } = await enroll(s, admin, 'reader', 'reader', '只读核对员');
  const { uids } = await seed(s, admin);
  let original = await s.workspace(admin);
  for (const uid of uids) {
    for (const [operation, input] of [
      ['claim', {}], ['verify', { note: '故障工单单独验证' }], ['close', { note: '故障工单恢复并结单' }]
    ]) {
      original = (await s.api('tickets/' + uid + '/action', { revision: original.revision, operation, input }, admin.cookie)).json.snapshot;
    }
  }
  const dashboard = (await s.api('dashboard', undefined, reader.cookie)).json;
  const closeDay = F.day(original.records[0].work.history.at(-1).at);
  const range = { start: closeDay, end: closeDay };
  assert.equal(R.summarize(original.records, range, original.clock.at)[0].closed.length, 3);
  const context = await browserContext(t);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await login(page, s, 'alice');
  await page.goto(s.origin + '/v2/#association');
  await heading(page, '同集群时间预关联').waitFor();
  const candidate = page.locator('.report-candidate');
  assert.equal(await candidate.locator('li').count(), 3);
  assert.deepEqual((await s.workspace(admin)).problems, []);
  await candidate.locator('li').filter({ hasText: ids[0] }).getByRole('link', { name: '去问题管理核对' }).click();
  await heading(page, '问题管理').waitFor();
  await page.getByRole('button', { name: '新建问题单', exact: true }).click();
  const form = page.locator('#problem-form');
  for (const [name, text] of Object.entries(details(admin.account.id)).filter(([name]) => name !== 'owner')) {
    await form.locator('[name=' + name + ']').fill(text);
  }
  async function submit(button) {
    await form.getByRole('button', { name: button, exact: true }).click();
    await form.waitFor({ state: 'detached' });
  }
  await submit('创建问题单');
  await heading(page, title).waitFor();

  async function decide(mode, selected, basis) {
    await page.locator('.problem-card-heading [data-problem-action="' + mode + '"]').click();
    await form.locator('[name=ticketUid]').selectOption(selected);
    await form.locator('[name=basis]').fill(basis);
    await submit(mode === 'confirm' ? '确认同因工单' : '记录异因排除');
  }

  await decide('confirm', uids[0], '关联线程堆栈出现池锁阻塞');
  await decide('confirm', uids[1], '相同堆栈与指标对应');
  await decide('exclude', uids[2], '只有 DNS 错误，无连接池耗尽');
  await heading(page, '已确认同因 · 2 单').waitFor();
  await heading(page, '明确排除').waitFor();
  const links = page.locator('.problem-link-columns');
  assert.equal(await links.getByRole('button', { name: '内部云 PD · ' + ids[2], exact: true }).count(), 1);
  await links.getByRole('button', { name: '内部云 PD · ' + ids[0], exact: true }).click();
  const drawer = page.locator('#ticket-dialog');
  await drawer.getByRole('button', { name: '问题单', exact: true }).click();
  await drawer.getByRole('link', { name: title, exact: true }).click();
  await drawer.waitFor({ state: 'hidden' });
  await heading(page, title).waitFor();

  await page.getByRole('button', { name: '新增整改动作', exact: true }).click();
  await form.getByLabel('整改动作').fill(remediation);
  await form.getByLabel('整改期限（北京时间）').fill(tomorrow());
  await form.getByLabel('验证标准').fill(criterion);
  await submit('新增整改动作');
  assert.equal(await page.locator('.problem-phase .problem-pill').textContent(), '待整改');
  await page.setViewportSize({ width: 320, height: 900 });
  await capture(page, 'problems-01-remediation-320');
  await page.setViewportSize({ width: 1440, height: 940 });
  assert.equal(await page.locator('.problem-phase').getByRole('button', { name: '进入观察' }).isDisabled(), true);
  await page.getByText('还有 1 项整改待验证通过。', { exact: true }).waitFor();

  await page.getByRole('button', { name: '记录验证结果', exact: true }).click();
  await form.getByLabel('验证结论').selectOption('passed');
  await form.getByLabel('验证结果', { exact: true }).fill(verified);
  await submit('记录验证结果');
  await page.locator('.problem-phase').getByRole('button', { name: '进入观察' }).click();
  await form.getByLabel('观察截止日期（含当日，北京时间）').fill(tomorrow());
  await form.getByLabel('观察计划').fill('观察连接池占用与队列');
  await submit('进入观察');
  await heading(page, '观察期').waitFor();
  assert.equal(await page.locator('.problem-phase .problem-pill').textContent(), '观察中');
  await capture(page, 'problems-02-observing-1440');

  await page.getByRole('button', { name: '记录复发并重开', exact: true }).click();
  await form.getByLabel('复发对应工单').selectOption(uids[0]);
  await form.getByLabel('复发证据与表现').fill(recurEvidence);
  await submit('记录复发并重开');
  await heading(page, '第 2 轮整改').waitFor();
  assert.equal(await page.locator('.problem-phase .problem-pill').textContent(), '待整改');
  await links.getByRole('button', { name: '内部云 PD · ' + ids[0], exact: true }).click();
  await drawer.getByRole('button', { name: '问题单', exact: true }).click();
  await drawer.getByText('查看历史判断与复发', { exact: true }).click();
  await drawer.getByText(recurEvidence, { exact: true }).waitFor();
  await drawer.getByRole('link', { name: '查看第 1 轮整改与验证', exact: true }).click();
  await drawer.waitFor({ state: 'hidden' });
  await page.waitForURL((url) => url.hash.endsWith('&round=1'));
  await page.locator('#problem-round-1[open]').getByText(verified, { exact: true }).waitFor();
  await capture(page, 'problems-03-recurrence-1440');
  const finalUrl = page.url();

  await s.stop();
  await s.start();
  await login(page, s, 'reader');
  await page.goto(finalUrl);
  await heading(page, '第 2 轮整改').waitFor();
  assert.equal(await page.locator('[data-problem-action]').count(), 0);
  await page.locator('#problem-round-1').getByText(verified, { exact: true }).waitFor();
  await heading(page, '明确排除').waitFor();
  assert.equal(await page.locator('.problem-link-columns button').count(), 3);
  const after = await s.workspace(reader);
  assert.deepEqual(after.records, original.records);
  assert.deepEqual(after.links, original.links);
  assert.equal(after.revision, original.revision);
  assert.equal(R.summarize(after.records, range, after.clock.at)[0].closed.length, 3);
  assert.deepEqual((await s.api('dashboard', undefined, reader.cookie)).json.trend, dashboard.trend);
  assert.deepEqual(errors, []);
  t.diagnostic('Three tickets and three independent closures; two shared-root decisions and one exclusion; reopened with an original ticket and readable prior verification after restart.');
});

test('a delayed problem success or stale response survives only as a server fact after another tab logs in', { timeout: 55_000 }, async (t) => {
  const s = await testService(t);
  const admin = await s.bootstrap();
  await enroll(s, admin, 'reader', 'reader', '只读核对员');
  const context = await browserContext(t);
  const page = await context.newPage();
  const other = await context.newPage();
  page.setDefaultTimeout(10_000);
  other.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    new MutationObserver(() => {
      if (document.querySelector('#toast:not([hidden])')?.textContent.includes('问题单已保存')) {
        sessionStorage.setItem('problem-test-saved', 'true');
      }
      if (document.querySelector('#problem-error:not([hidden])')?.textContent.includes('问题单或相关工单已更新')) {
        sessionStorage.setItem('problem-test-stale', 'true');
      }
    }).observe(document, { childList: true, subtree: true, attributes: true });
  });
  const endpoint = s.origin + '/api/problems';
  for (const expected of [201, 409]) {
    await login(page, s, 'alice');
    await page.goto(s.origin + '/v2/#problems');
    await heading(page, '问题管理').waitFor();
    await page.getByRole('button', { name: '新建问题单', exact: true }).click();
    await page.locator('#problem-form').getByLabel('问题标题').fill('旧标签结果 ' + expected);
    if (expected === 409) {
      const state = await s.workspace(admin);
      await s.api('problems', command(state, 'create', { ...details(admin.account.id), title: '另一会话先创建' }), admin.cookie, 201);
    }

    const ready = Promise.withResolvers();
    const release = Promise.withResolvers();
    const applied = Promise.withResolvers();
    await page.route(endpoint, async (route) => {
      const response = await route.fetch();
      ready.resolve(response.status());
      await release.promise;
      try {
        await route.fulfill({ response });
      } finally {
        applied.resolve();
      }
    });
    const info = (await context.cookies()).find(({ name }) => name === '__Host-incident_session_binding');
    try {
      await page.locator('#problem-form').getByRole('button', { name: '创建问题单' }).click();
      assert.equal(await ready.promise, expected);
      // Switch identities through the ordinary sign-in form in a second tab.
      await login(other, s, 'reader');
      assert.notEqual((await context.cookies()).find(({ name }) => name === info.name).value, info.value);
      release.resolve();
      await applied.promise;
      await page.waitForFunction(() => document.querySelector('#account-name')?.textContent === '只读核对员');
      assert.equal(await page.locator('#navigation #account-manage').count(), 0);
      assert.equal(await page.locator('[data-problem-action="create"]').count(), 0);
      assert.equal(await page.evaluate(() => sessionStorage.getItem('problem-test-saved')), null);
      assert.equal(await page.evaluate(() => sessionStorage.getItem('problem-test-stale')), null);
    } finally {
      release.resolve();
      await page.unroute(endpoint);
    }
  }
  const state = await s.workspace(admin);
  assert.deepEqual(state.problems.map((problem) => problem.title).sort(), ['另一会话先创建', '旧标签结果 201']);
  assert.deepEqual(state.problems.map((problem) => problem.history[0].actor.username), ['alice', 'alice']);
});

test('owners can backfill and correct ticket judgments both during observation and after closure', { timeout: 55_000 }, async (t) => {
  const s = await testService(t);
  let admin = await s.bootstrap();
  const { uids } = await seed(s, admin);
  let baseline = await s.workspace(admin);
  for (const [operation, input] of [['claim', {}], ['verify', { note: '业务已恢复' }], ['close', { note: '独立结单' }]]) {
    baseline = (await s.api('tickets/' + uids[1] + '/action', { operation, input, revision: baseline.revision }, admin.cookie)).json.snapshot;
  }
  const { id, snapshot } = (await s.api('problems', command(baseline, 'create', details(admin.account.id)), admin.cookie, 201)).json;
  let state = snapshot;
  const path = 'problems/' + id;
  async function change(operation, input) {
    state = (await s.api(path, command(state, operation, input), admin.cookie)).json.snapshot;
  }
  await change('confirm', { ticketUid: uids[0], basis: roots[0] });
  await change('add-action', { description: remediation, owner: admin.account.id, dueOn: day(), criterion });
  const actionId = state.problems[0].actions[0].id;
  await change('verify-action', { actionId, outcome: 'passed', result: verified });
  await change('observe', { until: day(), plan: '记录每班压测结果' });
  const actions = state.problems[0].actions;
  const history = state.problems[0].history;
  const context = await browserContext(t);
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  for (const phase of ['observing', 'closed']) {
    if (phase === 'closed') {
      // Only this synthetic service advances beyond the inclusive observation day.
      await s.stop();
      const clock = join(s.directory, 'advance-clock.cjs');
      await writeFile(clock, 'const now = Date.now; Date.now = () => now() + 86400000;');
      await s.start(s.filename, ['--require', clock]);
      admin = await s.login('alice', permanent);
      await change('close', { result: '截止日已过，各班次均已核实' });
    }
    const observation = state.problems[0].observation;
    await login(page, s, 'alice');
    await page.goto(s.origin + '/v2/#problems?problem=' + id + '&ticket=' + uids[1]);
    await heading(page, title).waitFor();
    const card = page.locator('.problem-card').filter({ has: heading(page, '工单判断') });
    for (const [mode, ticketUid, basis] of [
      ['confirm', uids[1], '补录第二张已结单工单'], ['exclude', uids[2], '近时异因'],
      ['exclude', uids[1], '复核初评'], ['remove', uids[1], '撤回初评'], ['confirm', uids[1], '核对归档转储后确认同因']
    ]) {
      const control = mode === 'remove'
        ? card.locator('[data-problem-action=remove][data-target="' + ticketUid + '"]')
        : card.locator('[data-problem-action="' + mode + '"]');
      await control.click();
      const form = page.locator('#problem-form');
      if (mode !== 'remove') {
        assert.equal(await form.locator('[name=ticketUid]').inputValue(), uids[1]);
        await form.locator('[name=ticketUid]').selectOption(ticketUid);
      }
      const reason = phase + ' ' + basis;
      await form.locator('[name=basis]').fill(reason);
      await form.locator('[type=submit]').click();
      await form.waitFor({ state: 'detached' });
      const reverse = (await s.api('tickets/' + ticketUid, undefined, admin.cookie)).json.problems[0];
      assert.deepEqual([reverse.history.at(-1).type, reverse.history.at(-1).details.basis], [mode, reason]);
      assert.equal(reverse.decision?.decision ?? null, { confirm: 'confirmed', exclude: 'excluded', remove: null }[mode]);
    }
    state = await s.workspace(admin);
    const issue = state.problems[0];
    assert.deepEqual([issue.status, issue.round, issue.observation, issue.actions], [phase, 1, observation, actions]);
    assert.deepEqual(issue.history.slice(0, history.length), history);
    assert.equal(issue.history.some(({ type }) => type === 'recur'), false);
    assert.deepEqual([state.revision, state.records], [baseline.revision, baseline.records]);
    assert.deepEqual(issue.tickets.filter((edge) => edge.decision === 'confirmed').map(({ uid }) => uid).sort(), uids.slice(0, 2).sort());
    assert.equal(issue.tickets.find(({ uid }) => uid === uids[2]).decision, 'excluded');
    await s.api(path, command(state, 'verify-action', { actionId, outcome: 'failed', result: '修改历史整改' }), admin.cookie, 409);
  }
  const previous = state.problems[0];
  await change('recur', { ticketUid: uids[1], basis: recurEvidence });
  const issue = state.problems[0];
  assert.deepEqual([issue.status, issue.round, issue.actions, issue.history.at(-1).details.observation],
    ['remediation', 2, actions, previous.observation]);
  assert.deepEqual(state.records, baseline.records);
});

for (const expected of [200, 409]) {
  test('returned problem detail and ticket history follow a delayed ' + expected + ' without replacing another draft', { timeout: 35_000 }, async (t) => {
    const s = await testService(t);
    const admin = await s.bootstrap();
    const { uids, snapshot } = await seed(s, admin);
    const { id, snapshot: created } = (await s.api('problems', command(snapshot, 'create', details(admin.account.id)), admin.cookie, 201)).json;
    const path = 'problems/' + id;
    const ticketUid = uids[0];
    const oldBasis = '旧排除依据';
    const basis = '归档堆栈显示同一个锁';
    let state = (await s.api(path, command(created, 'exclude', { ticketUid, basis: oldBasis }), admin.cookie)).json.snapshot;
    const context = await browserContext(t);
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    await login(page, s, 'alice');
    const detailURL = s.origin + '/v2/#problems?problem=' + id;
    await page.goto(detailURL);
    await page.getByRole('button', { name: '确认同因工单', exact: true }).click();
    const form = page.locator('#problem-form');
    await form.locator('[name=ticketUid]').selectOption(ticketUid);
    await form.locator('[name=basis]').fill(expected === 200 ? basis : '旧表单中的初稿');
    if (expected === 409) {
      state = (await s.api(path, command(state, 'confirm', { ticketUid, basis }), admin.cookie)).json.snapshot;
    }
    const endpoint = s.origin + '/api/' + path;
    const committed = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(() => release.resolve());
    await page.route(endpoint, async (route) => {
      const response = await route.fetch();
      committed.resolve(response.status());
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await form.locator('[type=submit]').click();
    assert.equal(await committed.promise, expected);
    // Return via another module so the new editor has the same URL but a different lifetime.
    await page.getByRole('link', { name: '值班工作台', exact: true }).click();
    await heading(page, '值班工作台').waitFor();
    await page.goBack();
    const links = page.locator('.problem-link-columns');
    await links.getByText(oldBasis, { exact: true }).waitFor();
    await page.getByRole('button', { name: '编辑问题资料' }).click();
    const draft = form.locator('[name=evidence]');
    await draft.fill('仍在核对的数据，不得丢失');
    const drawer = page.locator('#ticket-dialog');
    if (expected === 409) {
      await links.getByRole('button', { name: '内部云 PD · ' + ids[0] }).click();
      await drawer.getByRole('button', { name: '问题单', exact: true }).click();
      await drawer.getByText('查看历史判断与复发', { exact: true }).click();
      await drawer.locator('details[open]').getByText(oldBasis, { exact: true }).waitFor();
    }
    release.resolve();
    await links.getByText(basis, { exact: true }).waitFor();
    await page.locator('.problem-audit').first().getByText(basis, { exact: true }).waitFor();
    if (expected === 409) {
      await drawer.getByRole('heading', { name: '已确认同因' }).waitFor();
      await drawer.locator('details[open]').getByText(basis, { exact: true }).waitFor();
      assert.equal(await drawer.locator('summary').evaluate((node) => node === document.activeElement), true);
      await drawer.getByRole('button', { name: '完成查看' }).click();
    } else {
      assert.equal(await draft.evaluate((node) => node === document.activeElement), true);
    }
    assert.equal(page.url(), detailURL);
    assert.equal(await page.locator('#toast').isVisible(), false);
    assert.equal(await form.locator('#problem-error').isVisible(), false);
    assert.equal(await draft.inputValue(), '仍在核对的数据，不得丢失');
    // The new draft was opened on the old revision and must retain that conflict protection.
    await form.locator('[type=submit]').click();
    await form.getByText(/问题单或相关工单已更新/u).waitFor();
    assert.equal(await draft.inputValue(), '仍在核对的数据，不得丢失');
    state = await s.workspace(admin);
    assert.equal(state.problems[0].evidence, details(admin.account.id).evidence);
    assert.equal(state.problems[0].tickets[0].basis, basis);
  });
}

test('late saved evidence refreshes the returned overview while a second submission is in flight', { timeout: 35_000 }, async (t) => {
  const s = await testService(t);
  const admin = await s.bootstrap();
  const { id } = (await s.api('problems', command(await s.workspace(admin), 'create', details(admin.account.id)), admin.cookie, 201)).json;
  const page = await (await browserContext(t)).newPage();
  page.setDefaultTimeout(7000);
  await login(page, s, 'alice');
  const url = s.origin + '/v2/#problems?problem=' + id;
  const endpoint = s.origin + '/api/problems/' + id;
  await page.goto(url);
  const arrivals = [Promise.withResolvers(), Promise.withResolvers()];
  const releases = [Promise.withResolvers(), Promise.withResolvers()];
  t.after(() => releases.forEach((gate) => gate.resolve()));
  let count = 0;
  await page.route(endpoint, async (route) => {
    const index = count++;
    const response = await route.fetch();
    arrivals[index].resolve(response.status());
    await releases[index].promise;
    await route.fulfill({ response });
  });
  const form = page.locator('#problem-form');
  const saved = '控制器归档转储中的等待栈已核实';
  const pending = '另一个尚未提交成功的验证说明';
  async function submitEvidence(text) {
    await page.getByRole('button', { name: '编辑问题资料' }).click();
    await form.locator('[name=evidence]').fill(text);
    await form.locator('[type=submit]').click();
  }
  await submitEvidence(saved);
  assert.equal(await arrivals[0].promise, 200);
  await page.getByRole('link', { name: '返回问题列表' }).click();
  await page.getByRole('link', { name: new RegExp(title) }).click();
  await submitEvidence(pending);
  assert.equal(await arrivals[1].promise, 409);
  releases[0].resolve();
  await page.locator('[data-problem-section=overview]').getByText(saved, { exact: true }).waitFor();
  await page.locator('.problem-audit').getByText(details(admin.account.id).evidence + ' → ' + saved, { exact: true }).waitFor();
  assert.equal(await form.locator('[name=evidence]').inputValue(), pending);
  assert.equal(await form.locator('[type=submit]').isDisabled(), true);
  assert.equal(await page.locator('#toast').isVisible(), false);
  releases[1].resolve();
  await form.getByText(/问题单或相关工单已更新/u).waitFor();
  assert.equal(page.url(), url);
  await form.getByRole('button', { name: '查看最新数据' }).click();
  await page.getByRole('button', { name: '编辑问题资料' }).click();
  assert.equal(await form.locator('[name=evidence]').inputValue(), saved);
});
