'use strict';

window.createIncidentReports = ({ main, snapshot, title, icon, escape: esc, sourceOptions, emptyState, table, dayLabel, ownerName, sourceBadge, allowed, notify, compactPlot }) => {
  const D = window.IncidentData;
  const F = window.IncidentFlow;
  const R = window.IncidentReportData;
  const ranges = [7, 14, 30];
  const windows = [15, 30, 60, 120];
  const firstDay = '1900-01-01';
  const filterByPage = new Map();
  const state = { page: '', filters: null, day: '', kind: 'added', seconds: 30, focus: '', confirmed: new Map(), ignored: new Set(), groups: new Map() };
  const linkPermission = 'ticket.links';
  const bindingCookie = '__Host-incident_session_binding=';
  let pendingConfirmation;

  const at = () => F.now(snapshot());
  const today = () => F.day(at());
  const reportPath = (end, range, date) => {
    const params = new URLSearchParams({ end, range });
    if (date) params.set('day', date);
    return '#report?' + params;
  };
  const filterDefaults = (end = today(), range = 14) =>
    ({ start: D.shiftDay(end, 1 - range), end, source: '', status: '', priority: '', query: '' });
  const eligible = () => snapshot().records.filter((record) => R.matches(record, state.filters, ownerName(record.work)));
  const reportDays = () => R.summarize(eligible(), state.filters, at());
  const sourceCounts = (day) => Object.entries(D.sources).map(([key, { short }]) => `${short} ${day.bySource[key]}`).join('，');

  function chart(days, selected = '', linkFor = null) {
    const width = compactPlot.matches ? 422 : 900;
    const left = 32;
    const right = width - 27;
    const top = 16;
    const bottom = width === 422 ? 150 : 170;
    const max = Math.max(4, ...days.flatMap((day) => [day.added.length, day.closed.length]));
    const unit = Math.ceil(max / 4);
    const x = (i) => left + (right - left) * (i + 0.5) / days.length;
    const y = (n) => bottom - (bottom - top) * n / (unit * 4);
    const path = (name) => days.map((day, i) => `${i ? 'L' : 'M'} ${x(i)} ${y(day[name].length)}`).join(' ');
    const selection = days.findIndex(({ date }) => date === selected);
    const tickCount = Math.min(days.length, width === 422 ? 5 : 8);
    const labels = new Set(Array.from({ length: tickCount }, (_, i) => tickCount === 1 ? 0 : Math.round(i * (days.length - 1) / (tickCount - 1))));
    const guides = Array.from({ length: 5 }, (_, i) => {
      const value = i * unit;
      return `<line x1="${left}" x2="${right}" y1="${y(value)}" y2="${y(value)}" class="grid-line"/><text x="${left - 7}" y="${y(value) + 4}" text-anchor="end">${value}</text>`;
    }).join('');
    const tag = linkFor ? 'a' : 'button';
    return `<div class="chart-legend report-legend"><span><i class="report-key added"></i>新增工单</span><span><i class="report-key closed"></i>关单</span></div>
      <div class="plot duty-plot report-plot" role="group" aria-label="每日工单趋势，选择日期查看明细">
        <svg viewBox="0 0 ${width} ${bottom + 30}" aria-hidden="true">
          ${guides}${selection >= 0 ? `<line x1="${x(selection)}" x2="${x(selection)}" y1="${top}" y2="${bottom}" class="trend-guide"/>` : ''}
          <path d="${path('closed')}" class="trend-line green report-closed-line"/><path d="${path('added')}" class="trend-line orange"/>
          ${days.map((day, i) => {
            const same = day.added.length === day.closed.length;
            return `<circle cx="${x(i)}" cy="${y(day.closed.length)}" r="${same ? 5 : 3.4}" class="report-closed-dot"/>
              <circle cx="${x(i)}" cy="${y(day.added.length)}" r="${same ? 2 : 3}" class="trend-dot"/>${labels.has(i) ? `<text x="${x(i)}" y="${bottom + 21}" text-anchor="middle">${dayLabel(day.date)}</text>` : ''}`;
          }).join('')}
        </svg>
        <div class="trend-controls" style="left:${left / width * 100}%;right:${(width - right) / width * 100}%">
          ${days.map((day, i) => {
            const label = `${day.date}，新增 ${day.added.length} 单，关单 ${day.closed.length} 单，${sourceCounts(day)}`;
            const action = linkFor ? `href="${esc(linkFor(day.date))}"` : `type="button" data-report-action="day" data-choice="${day.date}" aria-pressed="${day.date === selected}"`;
            return `<${tag} class="trend-day" ${action} title="${label}" aria-label="${label}" style="left:${(i + .5) / days.length * 100}%;width:${100 / days.length}%"></${tag}>`;
          }).join('')}
        </div>
      </div>`;
  }

  function dashboard(end, range) {
    const path = reportPath(end, range);
    const days = R.summarize(snapshot().records, filterDefaults(end, range), at());
    return `<section class="panel trend-panel duty-trend report-dashboard" aria-labelledby="daily-ticket-title">
      <div class="panel-heading trend-heading"><div><h2 id="daily-ticket-title">每日工单趋势</h2><p>${days[0].date} 至 ${end} · 北京时间 · 单位：单</p></div>
        <a class="text-link" href="${esc(path)}">工单报表${icon('arrow', 16)}</a></div>
      ${chart(days, '', (date) => reportPath(end, range, date))}
      <p class="trend-note">新增按来源发生日，关单按实际处置记录。点击日期查看工单明细。</p></section>`;
  }

  function enter(page, params) {
    if (state.page && state.filters) filterByPage.set(state.page, state.filters);
    state.page = page;
    state.filters = filterByPage.get(page) ?? null;
    if (page === 'association') {
      const focus = params.get('ticket') || '';
      state.focus = snapshot().records.some(({ uid }) => uid === focus) ? focus : '';
    }
    if (page === 'report' && params.has('end') && params.has('range')) {
      const end = params.get('end');
      const range = Number(params.get('range'));
      if (end >= D.shiftDay(firstDay, 29) && end <= today() && D.datePart(end) === end && ranges.includes(range)) {
        state.filters = filterDefaults(end, range);
        state.day = params.get('day') || end;
        state.kind = 'added';
      }
    }
  }

  function options(values, selected, all) {
    return `<option value="">${all}</option>` + Object.entries(values).map(([key, label]) =>
      `<option value="${key}" ${key === selected ? 'selected' : ''}>${label}</option>`).join('');
  }
  function filtersMarkup() {
    const f = state.filters;
    return `<form class="panel report-filters" id="report-filters" aria-label="筛选">
      <div class="report-date-filters">
        <label>开始日期<input name="start" type="date" min="${firstDay}" max="${today()}" value="${f.start}" required></label>
        <label>结束日期<input name="end" type="date" min="${firstDay}" max="${today()}" value="${f.end}" required></label>
        <div class="range-tabs" aria-label="最近日期">${ranges.map((range) =>
          `<button type="button" data-report-action="range" data-choice="${range}" aria-pressed="${f.end === today() && f.start === D.shiftDay(f.end, 1 - range)}">${range} 天</button>`).join('')}</div>
      </div>
      <div class="filters report-field-filters">
        <label class="search-field">${icon('search', 18)}<input name="query" type="search" value="${esc(f.query)}" placeholder="搜索工单 ID、现象、负责人或集群"><span class="sr-only">搜索工单</span></label>
        <label><span class="sr-only">告警来源</span><select name="source">${sourceOptions(f.source, '全部来源')}</select></label>
        <label><span class="sr-only">工单状态</span><select name="status">${options(F.statuses, f.status, '全部工单状态')}</select></label>
        <label><span class="sr-only">优先级</span><select name="priority">${options(Object.fromEntries(Object.keys(F.priorities).map((key) => [key, key])), f.priority, '全部优先级')}</select></label>
        <button type="button" class="button secondary" data-report-action="clear">清除筛选</button>
      </div>
      <p class="form-error report-filter-error" role="alert" hidden>请选择有效的北京时间日期。日期区间需在 1 到 30 天内，且截止日期不晚于今天。</p>
    </form>`;
  }

  function detailContent(day) {
    const times = new Map(day.rows.filter((row) => state.kind === 'added' ? row.added : row.closedAt !== undefined)
      .map(({ record, occurred, closedAt }) => [record.uid, state.kind === 'added' ? occurred : R.stamp(closedAt)]));
    const eventTime = { label: state.kind === 'added' ? '来源发生时间' : '实际关单时间（北京时间）', value: (record) => times.get(record.uid) };
    return `<section class="panel queue-panel report-print-hide" id="report-detail" aria-labelledby="report-detail-title">
      <div class="panel-heading"><div><h2 id="report-detail-title">${day.date} 工单明细</h2><p>当日关单可包含较早发生的工单，可打开原工单查看处置记录。</p></div>
        <div class="range-tabs" aria-label="明细类型">
          <button type="button" data-report-action="kind" data-choice="added" aria-pressed="${state.kind === 'added'}">当日新增 ${day.added.length}</button>
          <button type="button" data-report-action="kind" data-choice="closed" aria-pressed="${state.kind === 'closed'}">当日关单 ${day.closed.length}</button>
        </div>
      </div>${table(day[state.kind].slice().sort(F.activeSort), at(), true, eventTime)}
    </section>`;
  }

  const dailyHeader = () => ['日期', ...Object.values(D.sources).map(({ short }) => short + ' 新增'), '新增合计', '关单合计'];
  const dailyRow = (day) => [day.date, ...Object.keys(D.sources).map((key) => day.bySource[key]), day.added.length, day.closed.length];
  const selectedDay = (days) => days.find(({ date }) => date === state.day) ?? days.at(-1);

  function summaryContent(days) {
    const { start, end, source, status, priority, query } = state.filters;
    const detail = [source ? D.sources[source].short : '全部来源', status ? F.statuses[status] : '全部工单状态', priority || '全部优先级'];
    if (query.trim()) detail.push('搜索：' + query.trim());
    const totals = days.reduce((result, day) => [result[0] + day.added.length, result[1] + day.closed.length], [0, 0]);
    return `<section class="panel queue-panel report-summary" aria-labelledby="report-summary-title">
      <div class="panel-heading"><div><h2 id="report-summary-title">日汇总</h2><p>${start} 至 ${end}（北京时间） · ${detail.map(esc).join(' · ')}</p></div>
      <p>新增 ${totals[0]} 单 · 关单 ${totals[1]} 单次</p></div>
      <div class="table-scroll"><table class="tickets-table report-summary-table">
      <thead><tr>${dailyHeader().map((value) => `<th scope="col">${value}</th>`).join('')}</tr></thead>
      <tbody>${days.map((day) => `<tr>${dailyRow(day).map((value, i) => i === 0
        ? `<th scope="row"><button class="ticket-link" type="button" data-report-action="day" data-choice="${value}">${value}</button></th>`
        : `<td>${value}</td>`).join('')}</tr>`).join('')}</tbody></table></div></section>`;
  }

  function reportContent() {
    const days = reportDays();
    const day = selectedDay(days);
    state.day = day.date;
    return `<section class="panel trend-panel duty-trend report-analytics">
      <div class="panel-heading trend-heading"><div><h2>每日工单趋势</h2><p>${state.filters.start} 至 ${state.filters.end} · 北京时间 · 单位：单</p></div>
      <p>${day.date} · 新增 ${day.added.length} · 关单 ${day.closed.length}</p></div>
      ${chart(days, day.date)}<p class="trend-note">所选日期新增来源 · ${sourceCounts(day)}</p>
      <p class="trend-note">新增按来源发生日。关单按实际结单日，同一工单每天最多计一次；工单重开后在另一日再结单，计入该日。筛选按当前工单状态。</p>
    </section>${detailContent(day)}${summaryContent(days)}`;
  }

  function member({ record, at: time }) {
    const eventId = D.valueOf(record, D.ID);
    return `<li><time datetime="${new Date(time).toISOString()}">${R.stamp(time)}</time>${sourceBadge(record.source)}
      <div><button type="button" class="ticket-link" data-action="open-ticket" data-uid="${esc(record.uid)}">${esc(D.valueOf(record, D.SYMPTOM) || eventId)}</button>
      <span class="ticket-id">${esc(eventId)} · ${record.work.priority} · ${F.statuses[record.work.status]}</span></div></li>`;
  }

  function associationGroup(group, active) {
    const crossSource = new Set(group.members.map(({ record }) => record.source)).size > 1;
    const actions = `<div class="heading-actions">
      <button type="button" class="button secondary" data-report-action="ignore" data-key="${esc(group.key)}">忽略</button>
      ${allowed(linkPermission) ? `<button type="button" class="button primary" data-report-action="confirm" data-key="${esc(group.key)}">确认关联</button>` : ''}</div>`;
    return `<section class="panel report-candidate" data-report-cluster="${esc(group.cluster)}">
      <div class="panel-heading"><div><h3>${esc(group.cluster)} · ${group.members.length} 单</h3><p>相差 ${group.span.toFixed(3).replace(/\.?0+$/u, '') || '0'} 秒 · 窗口 ${group.seconds} 秒${crossSource ? ' · 跨来源' : ''}</p></div>
      ${active ? actions : ''}</div><ul>${group.members.map(member).join('')}</ul></section>`;
  }
  function associationContent() {
    const excluded = new Set([...state.confirmed.values()].flatMap(({ members }) => members.map(({ record }) => record.uid)));
    const candidates = R.candidates(eligible(), state.filters, state.seconds, excluded)
      .filter(({ members }) => !state.focus || members.some(({ record }) => record.uid === state.focus));
    state.groups = new Map(candidates.filter(({ key }) => !state.ignored.has(key)).map((group) => [group.key, group]));
    const focus = snapshot().records.find(({ uid }) => uid === state.focus);
    return `<section class="panel report-association-rules">
      <div class="panel-heading"><div><h2>待确认候选 · ${state.groups.size} 组</h2><p>只使用有秒级发生时间、集群名相同的工单。每组首末时差必须在窗口内。</p>
      ${focus ? `<p>当前工单 ${esc(D.valueOf(focus, D.ID))} <button class="text-link" type="button" data-report-action="unfocus">显示全部候选</button></p>` : ''}</div>
      <div class="heading-actions"><label>时间窗口 <select id="report-window">${windows.map((n) => `<option value="${n}" ${n === state.seconds ? 'selected' : ''}>${n} 秒</option>`).join('')}</select></label>
        <button type="button" class="button secondary" data-report-action="recalculate">重算候选</button></div></div>
      <p class="trend-note">重算会恢复已忽略候选。确认结果随当前页面刷新清空；原工单、正式关联及统计保持各自记录。</p>
    </section>
    ${[...state.groups.values()].map((group) => associationGroup(group, true)).join('') || emptyState('没有符合窗口的候选', '可以调整筛选或时间窗口。')}
    <section class="panel"><div class="panel-heading"><div><h2>本次已确认 · ${state.confirmed.size} 组</h2></div></div></section>
    ${[...state.confirmed.values()].map((group) => associationGroup(group, false)).join('')}`;
  }

  function cancelConfirmation() {
    if (!pendingConfirmation) return;
    const { button } = pendingConfirmation;
    pendingConfirmation = null;
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
  function sameSession(account, attempt) {
    return account?.id === attempt.accountId && account.sessionKey === attempt.sessionKey;
  }
  function isCurrentConfirmation(attempt) {
    return pendingConfirmation === attempt && !document.hidden && window.location.href === attempt.url &&
      main.contains(attempt.button) && state.groups.get(attempt.group.key) === attempt.group &&
      sameSession(snapshot().account, attempt);
  }
  async function confirmAssociation(button) {
    const group = state.groups.get(button.dataset.key);
    const account = snapshot().account;
    if (!group || button.disabled || document.hidden || !account.sessionKey || !allowed(linkPermission)) return;
    cancelConfirmation();
    const attempt = { button, group, url: window.location.href, accountId: account.id, sessionKey: account.sessionKey };
    pendingConfirmation = attempt;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try {
      const check = async () => {
        const { account: current } = await D.request('session');
        if (!isCurrentConfirmation(attempt)) return false;
        if (sameSession(current, attempt) && !current.mustChange && current.permissions?.includes(linkPermission)) return true;
        notify('未确认关联。请检查当前登录会话和关联权限。', 'alert');
        return false;
      };
      // A delayed successful response can predate a role revocation or a cookie change.
      if (!await check() || !await check() || !isCurrentConfirmation(attempt)) return;
      // Read the browser's current binding just before committing, even if the tab never lost focus.
      const currentBinding = document.cookie.split(';').map((cookie) => cookie.trim())
        .find((cookie) => cookie.startsWith(bindingCookie));
      if (currentBinding !== bindingCookie + attempt.sessionKey) {
        notify('未确认关联。请重新登录后再试。', 'alert');
        return;
      }
      state.confirmed.set(group.key, group);
      notify('已确认本次会话内的关联');
      updateContent();
      main.querySelector('[data-report-action="recalculate"]').focus();
    } catch (error) {
      if (isCurrentConfirmation(attempt) && !['sign_in', 'session_changed', 'password_change'].includes(error.code)) {
        notify('未确认关联。' + error.message, 'alert');
      }
    } finally {
      if (pendingConfirmation === attempt) cancelConfirmation();
    }
  }

  function updateContent() {
    cancelConfirmation();
    main.querySelector('#report-content').innerHTML = state.page === 'report' ? reportContent() : associationContent();
  }
  function render(page) {
    state.page = page;
    state.filters ??= filterDefaults();
    const report = page === 'report';
    const actions = report ? `<button type="button" class="button secondary" data-report-action="download-daily">${icon('file', 17)}下载日汇总 CSV</button>
      <button type="button" class="button secondary" data-report-action="download-tickets">${icon('file', 17)}下载工单明细 CSV</button>
      <button type="button" class="button primary" data-report-action="print">打印报表</button>`
      : `<a class="button secondary" href="#tickets">返回工单列表${icon('arrow', 16)}</a>`;
    main.innerHTML = title(report ? '工单报表' : '同集群时间预关联', report
      ? '按北京时间查看每日新增、实际关单及对应工单。' : '在极窄时窗内查看可能相关的工单，由值班人员确认。', actions) + filtersMarkup() + '<div id="report-content"></div>';
    updateContent();
  }

  function applyFilters(form, dateChanged = false) {
    cancelConfirmation();
    const fields = Object.fromEntries(new FormData(form));
    if (dateChanged) {
      const { start, end } = fields;
      const valid = D.datePart(start) === start && D.datePart(end) === end && start >= firstDay && end <= today()
        && start <= end && end <= D.shiftDay(start, 29);
      form.querySelector('.report-filter-error').hidden = valid;
      for (const button of main.querySelectorAll('[data-report-action^="download-"], [data-report-action="print"]')) {
        button.disabled = !valid;
      }
      if (!valid) return;
      state.filters = fields;
      for (const button of form.querySelectorAll('[data-report-action="range"]')) {
        const range = Number(button.dataset.choice);
        button.setAttribute('aria-pressed', String(end === today() && start === D.shiftDay(end, 1 - range)));
      }
    } else {
      const { source, status, priority, query } = fields;
      Object.assign(state.filters, { source, status, priority, query });
    }
    updateContent();
  }

  function download(daily) {
    const days = reportDays();
    const rows = daily ? [dailyHeader(), ...days.map(dailyRow)] : [
      ['统计日', '工单 ID', '工单现象', '来源', '集群', '优先级', '当前工单状态', '来源发生日（北京时间）', '来源原始时间', '当日最后关单时间（北京时间）', '计为当日新增', '计为当日关单'],
      ...days.flatMap((day) => day.rows.map(({ record, occurred, added, closedAt }) => [
        day.date, D.valueOf(record, D.ID), D.valueOf(record, D.SYMPTOM), D.sources[record.source].short, R.cluster(record),
        record.work.priority, F.statuses[record.work.status], F.sourceDay(occurred), occurred,
        closedAt === undefined ? '' : R.stamp(closedAt), Number(added), Number(closedAt !== undefined)
      ]))
    ];
    const url = URL.createObjectURL(new Blob([R.csv(rows)], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${daily ? '日汇总' : '工单明细'}_${state.filters.start}_${state.filters.end}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  window.addEventListener('hashchange', cancelConfirmation);
  window.addEventListener('blur', cancelConfirmation);
  window.addEventListener('pagehide', cancelConfirmation);
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancelConfirmation(); });
  main.addEventListener('input', (event) => {
    if (event.target.matches('#report-filters [name=query]')) applyFilters(event.target.form);
  });
  main.addEventListener('submit', (event) => {
    if (event.target.id === 'report-filters') event.preventDefault();
  });
  main.addEventListener('change', (event) => {
    const t = event.target;
    if (t.id === 'report-window' && windows.includes(Number(t.value))) {
      state.seconds = Number(t.value);
      updateContent();
      main.querySelector('#report-window').focus();
    }
    if (t.form?.id === 'report-filters' && t.name !== 'query') applyFilters(t.form, t.type === 'date');
  });
  main.addEventListener('click', (event) => {
    const target = event.target.closest('[data-report-action]');
    if (!target) return;
    const { reportAction: action, choice, key } = target.dataset;
    switch (action) {
      case 'range':
      case 'clear': {
        const range = action === 'clear' ? 14 : Number(choice);
        const { start, end } = filterDefaults(today(), range);
        state.filters = action === 'clear' ? filterDefaults(end, range) : { ...state.filters, start, end };
        render(state.page);
        main.querySelector(action === 'clear' ? '[name=query]' : `[data-report-action="range"][data-choice="${range}"]`).focus();
        break;
      }
      case 'day':
        state.day = choice;
        updateContent();
        main.querySelector('#report-detail [data-report-action="kind"][aria-pressed="true"]').focus();
        break;
      case 'kind':
        state.kind = choice;
        updateContent();
        main.querySelector('#report-detail [data-report-action="kind"][aria-pressed="true"]').focus({ preventScroll: true });
        break;
      case 'download-daily':
      case 'download-tickets':
        download(action === 'download-daily');
        break;
      case 'print':
        window.print();
        break;
      case 'unfocus':
        state.focus = '';
        updateContent();
        break;
      case 'recalculate':
        state.ignored.clear();
        updateContent();
        main.querySelector('[data-report-action="recalculate"]').focus();
        break;
      case 'confirm':
        confirmAssociation(target);
        break;
      case 'ignore':
        if (!state.groups.has(key)) return;
        state.ignored.add(key);
        updateContent();
        main.querySelector('[data-report-action="recalculate"]').focus();
        break;
    }
  });
  return { dashboard, enter, render, cancelConfirmation };
};
