'use strict';

window.createIncidentProblems = ({ main, dialog, snapshot, acceptSnapshot, title, escape: esc, emptyState, notify, workBadge }) => {
  const D = window.IncidentData;
  const F = window.IncidentFlow;
  const statuses = { remediation: '待整改', observing: '观察中', closed: '已关闭' };
  const operations = {
    create: '新建问题单', edit: '编辑问题资料', confirm: '确认同因工单', exclude: '记录异因排除', remove: '移除判断记录',
    'add-action': '新增整改动作', 'edit-action': '编辑整改动作', 'verify-action': '记录验证结果',
    observe: '进入观察', close: '关闭问题单', recur: '记录复发并重开'
  };
  const auditLabels = { ...operations, create: '创建问题单', edit: '更新问题资料', observe: '开始观察', close: '关闭问题单' };
  const verificationLabels = { passed: '验证通过', failed: '验证未通过' };
  let route = new URLSearchParams();
  let editor = null;
  let filter = '';
  let query = '';

  const canManage = (state = snapshot()) => state.account.permissions.includes('problem.manage');
  const canEdit = (problem, state = snapshot()) => canManage(state) &&
    (state.account.role === 'admin' || state.account.id === problem.owner);
  const confirmedCount = (problem) => problem.tickets.filter(({ decision }) => decision === 'confirmed').length;
  const status = (phase) => `<span class="problem-pill phase-${phase}">${statuses[phase]}</span>`;
  const person = (id, state = snapshot()) => state.problemPeople.find((item) => item.id === id);
  const ownerName = (id, state) => F.actorLabel(person(id, state)) || '未知负责人';
  const recordOf = (uid, state = snapshot()) => state.records.find((item) => item.uid === uid);
  const ticketLabel = (record) => D.sources[record.source].short + ' · ' + D.valueOf(record, D.ID);
  const encoded = (value) => encodeURIComponent(value);
  const ticketParam = (uid) => uid ? '&ticket=' + encoded(uid) : '';
  const issueHref = (id, uid) => '#problems?problem=' + encoded(id) + ticketParam(uid);
  const openTicket = (uid, label) => `<button type="button" class="ticket-link" data-action="open-ticket" data-uid="${esc(uid)}">${esc(label)}</button>`;
  const control = (mode, label = operations[mode], target = '', primary = false, disabled = false) =>
    `<button type="button" class="button ${primary ? 'primary' : 'secondary'}" data-problem-action="${mode}"${target ? ' data-target="' + esc(target) + '"' : ''}${disabled ? ' disabled aria-describedby="problem-observe-help"' : ''}>${label}</button>`;
  const value = (label, text) => `<div><dt>${label}</dt><dd>${text ? esc(text) : '未记录'}</dd></div>`;
  const area = (key, label, text = '', required = true) =>
    `<label class="editor-field">${label}<textarea name="${key}" rows="3" maxlength="4000"${required ? ' required' : ''}>${esc(text)}</textarea></label>`;
  const dateField = (key, label, date = '', min = '') =>
    `<label class="editor-field">${label}<input name="${key}" type="date" value="${esc(date)}"${min ? ' min="' + esc(min) + '"' : ''} max="9999-12-31" required></label>`;

  function ticketPanel(record) {
    const state = snapshot();
    const decisions = state.problems.flatMap((problem) => {
      const edge = problem.tickets.find(({ uid }) => uid === record.uid);
      return edge ? [{ problem, edge }] : [];
    });
    const list = (selected, label) => selected.length ? `<h4>${label}</h4><ul class="problem-related">${selected.map(({ problem, edge }) =>
      `<li><a class="text-link" href="${issueHref(problem.id)}" data-action="problem-ticket">${esc(problem.title)}</a> ${status(problem.status)}
      <p class="problem-notes">${esc(edge.basis)}</p></li>`).join('')}</ul>` : '';
    const confirmed = decisions.filter(({ edge }) => edge.decision === 'confirmed');
    const excluded = decisions.filter(({ edge }) => edge.decision === 'excluded');
    const history = state.problems.flatMap((problem) => [...problem.history].reverse()
      .filter(({ details }) => details.ticket?.uid === record.uid).map((event) => ({ problem, event })))
      .sort((left, right) => right.event.at - left.event.at);
    const audit = history.length ? `<details class="problem-old-round"><summary>查看历史判断与复发</summary>
      <ol class="timeline problem-audit">${history.map(({ problem, event }) => `<li><span class="timeline-dot"></span><div>
        <h4>${auditLabels[event.type]}</h4><p class="timeline-meta">${esc(F.actorLabel(event.actor))} · ${F.stamp(event.at)} · 第 ${event.round} 轮</p>
        <p class="problem-notes">${esc(event.details.basis)}</p>
        <a class="text-link" href="${issueHref(problem.id)}" data-action="problem-ticket">${esc(problem.title)}</a>
        ${event.type === 'recur' ? `<a class="text-link" href="${issueHref(problem.id)}&amp;round=${event.details.previousRound}" data-action="problem-ticket">查看第 ${event.details.previousRound} 轮整改与验证</a>` : ''}
      </div></li>`).join('')}</ol></details>` : '';
    return `<section class="detail-card problem-ticket-panel" data-problem-ticket="${esc(record.uid)}"><h3>长期问题单</h3>
      ${list(confirmed, '已确认同因')}${list(excluded, '明确排除')}
      ${!decisions.length ? '<p class="quiet">暂无当前判断。</p>' : ''}${audit}
      ${canManage(state) ? `<a class="button secondary" href="#problems?ticket=${encoded(record.uid)}" data-action="problem-ticket">在问题管理中确认或排除</a>` : ''}</section>`;
  }

  function listResults() {
    const state = snapshot();
    const term = query.trim().toLocaleLowerCase();
    const results = state.problems.filter((problem) => {
      if (filter === 'mine' && problem.owner !== state.account.id &&
          !problem.actions.some((action) => action.round === problem.round && action.owner === state.account.id)) return false;
      if (Object.hasOwn(statuses, filter) && problem.status !== filter) return false;
      return !term || [problem.title, ownerName(problem.owner, state), ...problem.tickets.map(({ uid }) => {
        const ticket = recordOf(uid, state);
        return ticket ? D.valueOf(ticket, D.ID) : '';
      })].some((item) => item.toLocaleLowerCase().includes(term));
    });
    const focused = recordOf(route.get('ticket'), state);
    return results.length ? `<ul class="problem-list">${results.map((problem) => {
      const actions = problem.actions.filter((item) => item.round === problem.round);
      const outstanding = actions.filter((item) => item.verification?.outcome !== 'passed').length;
      const progress = problem.status === 'remediation' ? (actions.length ? '待验证或整改 ' + outstanding + ' 项' : '待制定整改动作')
        : problem.status === 'observing' ? '观察至 ' + problem.observation.until : '第 ' + problem.round + ' 轮已关闭';
      return `<li><a class="panel problem-list-row" href="${issueHref(problem.id, focused?.uid)}">
        <strong>${esc(problem.title)}</strong>${status(problem.status)}
        <span>${esc(ownerName(problem.owner, state))}</span><span>确认 ${confirmedCount(problem)} 单 · ${esc(progress)}</span></a></li>`;
    }).join('')}</ul>` : emptyState('没有匹配的问题单', state.problems.length ? '可以调整筛选条件。' : '确认重复故障确属同一长期问题后，可新建问题单跟踪整改。');
  }

  function listPage() {
    const focused = recordOf(route.get('ticket'));
    const context = focused
      ? `<div class="panel problem-context"><p>当前工单 ${openTicket(focused.uid, ticketLabel(focused))}。请选择一个问题单，核对证据后记录判断。</p><a class="text-link" href="#problems">取消选择工单</a></div>` : '';
    main.innerHTML = title('问题管理', '跟踪重复故障的共同根因、整改验证和复发。', canManage() ? control('create', undefined, '', true) : '') +
      context + `<section class="panel problem-filters" aria-label="问题筛选">
        <label class="editor-field">搜索问题单<input type="search" id="problem-search" placeholder="问题标题、负责人或事件 ID" value="${esc(query)}"></label>
        <label class="editor-field">问题状态<select id="problem-filter">${Object.entries({ '': '全部问题', ...statuses, mine: '我负责的问题或整改' }).map(([key, label]) =>
          `<option value="${key}"${filter === key ? ' selected' : ''}>${label}</option>`).join('')}</select></label></section>
      <div id="problem-results">${listResults()}</div>`;
  }

  function overview(problem) {
    return `<section class="panel problem-card"><div class="problem-card-heading"><h2>问题资料</h2>
      ${canEdit(problem) && problem.status === 'remediation' ? control('edit') : ''}</div>
      <dl class="problem-values">${value('问题负责人', ownerName(problem.owner))}${value('业务影响', problem.impact)}
      ${value('临时恢复办法', problem.workaround)}${value('根因证据', problem.evidence)}</dl></section>`;
  }

  function links(problem) {
    const editable = canEdit(problem);
    const renderItems = (decision) => problem.tickets.filter((item) => item.decision === decision).map((item) => {
      const record = recordOf(item.uid);
      return `<li><div class="problem-line"><div>${openTicket(record.uid, ticketLabel(record))} ${workBadge(record.work)}</div>
        ${editable ? control('remove', '移除判断', record.uid) : ''}</div>
        <p class="problem-notes">${esc(item.basis)}</p><p class="quiet">${esc(F.actorLabel(item.actor))} · ${F.stamp(item.at)}</p></li>`;
    }).join('');
    const confirmed = renderItems('confirmed');
    const excluded = renderItems('excluded');
    const actions = editable ? `<div class="problem-buttons">${control('confirm')}${control('exclude')}</div>` : '';
    return `<section class="panel problem-card"><div class="problem-card-heading"><h2>工单判断</h2>${actions}</div>
      <div class="problem-link-columns">
      ${confirmed ? `<section><h3>已确认同因 · ${confirmedCount(problem)} 单</h3><ul class="problem-related">${confirmed}</ul></section>` : '<p class="quiet">暂无同因工单。</p>'}
      ${excluded ? `<section><h3>明确排除</h3><ul class="problem-related">${excluded}</ul></section>` : ''}</div></section>`;
  }

  function actionCard(problem, action) {
    const current = action.round === problem.round && problem.status === 'remediation';
    const editable = current && canEdit(problem);
    const verifiable = current && canManage() && (editable || snapshot().account.id === action.owner);
    const verification = action.verification;
    const label = verificationLabels[verification?.outcome] ?? '待验证';
    const overdue = !verification || verification.outcome === 'failed'
      ? `<span class="problem-overdue" data-problem-due="${action.dueOn}"${action.dueOn >= F.day(F.now(snapshot())) ? ' hidden' : ''}>已超期</span>` : '';
    return `<li><div class="problem-line"><strong class="problem-notes">${esc(action.description)}</strong>
      <span class="problem-pill verification-${verification?.outcome ?? 'pending'}">${label}</span></div>
      <p class="quiet">${esc(ownerName(action.owner))} · 截止 ${action.dueOn}（北京时间） ${overdue}</p>
      <dl class="problem-values">${value('验证标准', action.criterion)}${value('验证结果', verification?.result)}</dl>
      ${verification ? `<p class="quiet">验证人 ${esc(F.actorLabel(verification.actor))} · ${F.stamp(verification.at)}</p>` : ''}
      ${editable || verifiable ? `<div class="problem-buttons">${editable ? control('edit-action', undefined, action.id) : ''}
        ${verifiable ? control('verify-action', undefined, action.id) : ''}</div>` : ''}</li>`;
  }

  function actionsPanel(problem) {
    const rounds = new Map();
    for (const action of problem.actions) {
      if (!rounds.has(action.round)) rounds.set(action.round, []);
      rounds.get(action.round).push(action);
    }
    const selected = Number(route.get('round'));
    const currentActions = rounds.get(problem.round) ?? [];
    const pending = currentActions.filter((action) => action.verification?.outcome !== 'passed').length;
    const history = [...rounds].reverse().filter(([round]) => round < problem.round).map(([round, actions]) =>
      `<details class="problem-old-round" id="problem-round-${round}"${selected === round ? ' open' : ''}>
        <summary>第 ${round} 轮整改动作 · ${actions.length} 项</summary><ul class="problem-actions">${actions.map((action) => actionCard(problem, action)).join('')}</ul></details>`);
    const summary = currentActions.length ? `${currentActions.length} 项 · ${currentActions.length - pending} 项验证通过` : '本轮还没有整改动作。';
    return `<section class="panel problem-card"><div class="problem-card-heading"><div><h2>第 ${problem.round} 轮整改</h2><p class="quiet">${summary}</p></div>
      ${canEdit(problem) && problem.status === 'remediation' ? control('add-action') : ''}</div>
      ${currentActions.length ? `<ul class="problem-actions">${currentActions.map((action) => actionCard(problem, action)).join('')}</ul>` : ''}
      ${history.join('')}</section>`;
  }

  function observation(problem) {
    if (!problem.observation) return '';
    const { from, until, plan, closure } = problem.observation;
    return `<section class="panel problem-card"><div class="problem-card-heading"><h2>观察期</h2></div>
      <dl class="problem-values">${value('开始观察（北京时间）', F.stamp(from))}${value('观察截止（含当日，北京时间）', until)}
      ${value('观察计划', plan)}${closure ? value('关闭结论', closure.result) : ''}</dl></section>`;
  }

  function auditDetails(problem, event) {
    const { details, type } = event;
    if (['create', 'edit'].includes(type)) {
      const labels = { title: '问题标题', impact: '业务影响', workaround: '临时恢复办法', evidence: '根因证据', owner: '问题负责人' };
      return `<dl class="problem-values">${Object.entries(labels).map(([key, label]) => {
        const before = key === 'owner' ? F.actorLabel(details.before?.owner) : details.before?.[key];
        const after = key === 'owner' ? F.actorLabel(details.after.owner) : details.after[key];
        if (!details.before && !after || details.before && before === after) return '';
        return value(label, details.before ? (before || '未记录') + ' → ' + (after || '未记录') : after);
      }).join('')}</dl>`;
    }
    if (details.ticket) {
      const { uid, source, eventId } = details.ticket;
      return `<p>${openTicket(uid, D.sources[source].short + ' · ' + eventId)}</p>
        <p class="problem-notes">${esc(details.basis)}</p>
        ${type === 'recur' ? `<p class="quiet">第 ${details.previousRound} 轮原状态 · ${statuses[details.previousStatus]} · 观察至 ${details.observation.until}</p>
          <a class="text-link" href="${issueHref(problem.id)}&amp;round=${details.previousRound}">查看第 ${details.previousRound} 轮整改与验证</a>` : ''}`;
    }
    if (type === 'observe') return `<p>观察至 ${details.until}（北京时间，含当日）</p><p class="problem-notes">${esc(details.plan)}</p>`;
    if (type === 'close') return `<p class="problem-notes">${esc(details.result)}</p>`;
    const before = details.before;
    const after = details.after;
    if (type === 'verify-action') return `<dl class="problem-values">${value('整改动作', after.description)}${value('验证标准', after.criterion)}
      ${value(verificationLabels[after.verification.outcome], after.verification.result)}</dl>`;
    return `<dl class="problem-values">${value('整改动作', after.description)}${value('负责人', F.actorLabel(after.owner))}
      ${value('期限', after.dueOn)}${value('验证标准', after.criterion)}
      ${before?.verification ? value('修改前验证结果', before.verification.result) : ''}</dl>`;
  }

  function timeline(problem) {
    return `<section class="panel problem-card"><div class="problem-card-heading"><h2>问题时间线</h2></div>
      <ol class="timeline problem-audit">${[...problem.history].reverse().map((event) =>
      `<li><span class="timeline-dot"></span><div><h3>${auditLabels[event.type]}</h3><p class="timeline-meta">
      ${esc(F.actorLabel(event.actor))} · ${F.stamp(event.at)} · 第 ${event.round} 轮</p>${auditDetails(problem, event)}</div></li>`).join('')}</ol></section>`;
  }

  function detailSections(problem) {
    const editable = canEdit(problem);
    const back = `<a class="button secondary" href="#problems${route.has('ticket') ? '?' + ticketParam(route.get('ticket')).slice(1) : ''}">返回问题列表</a>`;
    const today = F.day(F.now(snapshot()));
    const canClose = problem.status === 'observing' && today > problem.observation.until;
    const currentActions = problem.actions.filter((item) => item.round === problem.round);
    const outstanding = currentActions.filter((item) => item.verification?.outcome !== 'passed').length;
    let observeHelp = '';
    if (!currentActions.length) observeHelp = '请先添加整改动作并记录验证结果。';
    else if (outstanding) observeHelp = `还有 ${outstanding} 项整改待验证通过。`;
    else if (!problem.impact || !problem.workaround || !problem.evidence) observeHelp = '请补全业务影响、临时恢复办法与根因证据。';
    const phaseActions = editable ? problem.status === 'remediation'
      ? `${observeHelp ? `<p id="problem-observe-help" class="quiet">${observeHelp}</p>` : ''}
        ${control('observe', undefined, '', true, Boolean(observeHelp))}`
      : `${control('recur', undefined, '', true)}${problem.status === 'observing'
        ? `<span data-problem-close="${problem.observation.until}"${canClose ? '' : ' hidden'}>${control('close')}</span>` : ''}` : '';
    const focused = recordOf(route.get('ticket'));
    const context = focused && editable
      ? `<div class="panel problem-context"><p>当前工单 ${openTicket(focused.uid, ticketLabel(focused))}</p>
          <div class="problem-buttons">${control('confirm', undefined, focused.uid)}${control('exclude', undefined, focused.uid)}</div></div>` : '';
    return {
      heading: title(esc(problem.title), `第 ${problem.round} 轮 · 北京时间`, back),
      phase: `<div class="problem-phase">${status(problem.status)}<div class="problem-buttons">${phaseActions}</div></div>` + context,
      overview: overview(problem), tickets: links(problem), actions: actionsPanel(problem),
      observation: observation(problem), timeline: timeline(problem)
    };
  }

  function detailPage(problem) {
    const sections = detailSections(problem);
    const region = (key) => `<div data-problem-section="${key}">${sections[key]}</div>`;
    main.innerHTML = region('heading') + region('phase') + '<div id="problem-editor"></div>' +
      ['overview', 'tickets', 'actions', 'observation', 'timeline'].map(region).join('');
  }

  // Refresh only read-only regions. Editors retain their original fields, revision and pending request.
  function refreshRegion(region, markup) {
    const next = document.createElement('template');
    next.innerHTML = markup;
    for (const details of next.content.querySelectorAll('details')) {
      const previous = region.querySelector(details.id ? '#' + CSS.escape(details.id) : 'details');
      if (previous) details.open = previous.open;
    }
    const previous = Array.from(region.childNodes);
    if (previous.length === next.content.childNodes.length &&
        previous.every((node, index) => node.isEqualNode(next.content.childNodes[index]))) return;
    const focus = document.activeElement;
    let replacement;
    if (region.contains(focus)) {
      replacement = [...next.content.querySelectorAll('summary, a, button')].find((item) =>
        item.tagName === focus.tagName && item.getAttribute('href') === focus.getAttribute('href') &&
        item.closest('details')?.id === focus.closest('details')?.id &&
        (item.isEqualNode(focus) || item.tagName === 'A'));
    }
    region.replaceChildren(next.content);
    replacement?.focus({ preventScroll: true });
  }

  function refreshProblemViews() {
    const results = main.querySelector('#problem-results');
    if (results) refreshRegion(results, listResults());
    const regions = main.querySelectorAll('[data-problem-section]');
    if (regions.length) {
      const problem = snapshot().problems.find(({ id }) => id === route.get('problem'));
      if (problem) {
        const sections = detailSections(problem);
        for (const region of regions) refreshRegion(region, sections[region.dataset.problemSection]);
      }
    }
    const panel = dialog.open && dialog.querySelector('[data-problem-ticket]');
    if (panel) refreshRegion(panel.parentElement, ticketPanel(recordOf(panel.dataset.problemTicket)));
  }

  function personField(label, current = '') {
    const people = snapshot().problemPeople.filter((item) => item.assignable || item.id === current);
    return `<label class="editor-field">${label}<select name="owner" required>${people.map((item) =>
      `<option value="${esc(item.id)}"${item.id === current ? ' selected' : ''}>${esc(F.actorLabel(item))}${item.assignable ? '' : '（不可新分派）'}</option>`).join('')}</select></label>`;
  }

  function formFields(mode, problem, target) {
    const state = snapshot();
    if (mode === 'create' || mode === 'edit') {
      const item = problem ?? {};
      return `<label class="editor-field">问题标题<input name="title" maxlength="160" value="${esc(item.title ?? '')}" required></label>
        ${personField('问题负责人', item.owner ?? state.account.id)}${area('impact', '业务影响', item.impact, false)}
        ${area('workaround', '临时恢复办法', item.workaround, false)}${area('evidence', '根因证据', item.evidence, false)}`;
    }
    if (['confirm', 'exclude', 'remove', 'recur'].includes(mode)) {
      const preferred = target || route.get('ticket');
      const connected = new Set(problem.tickets.filter(({ decision }) => decision === 'confirmed').map(({ uid }) => uid));
      const tickets = [...state.records].sort((a, b) => Number(connected.has(b.uid)) - Number(connected.has(a.uid)));
      const select = mode === 'remove'
        ? `<p>${openTicket(target, ticketLabel(recordOf(target)))}</p><input type="hidden" name="ticketUid" value="${esc(target)}">`
        : `<label class="editor-field">${mode === 'recur' ? '复发对应工单' : '故障工单'}<select name="ticketUid" required><option value="">请选择工单</option>
          ${tickets.map((item) => `<option value="${esc(item.uid)}"${item.uid === preferred ? ' selected' : ''}>${esc(ticketLabel(item))}${connected.has(item.uid) ? ' · 已确认同因' : ''}</option>`).join('')}</select></label>
          <div data-problem-ticket-preview>${ticketPreview(preferred)}</div>`;
      const labels = { confirm: '同因确认依据', exclude: '异因排除依据', remove: '移除理由', recur: '复发证据与表现' };
      return select + area('basis', labels[mode]);
    }
    if (mode === 'add-action' || mode === 'edit-action') {
      const item = problem.actions.find(({ id }) => id === target) ?? {};
      return (target ? `<input type="hidden" name="actionId" value="${esc(target)}">` : '') +
        area('description', '整改动作', item.description) + personField('整改负责人', item.owner ?? problem.owner) +
        dateField('dueOn', '整改期限（北京时间）', item.dueOn) + area('criterion', '验证标准', item.criterion) +
        (item.verification ? '<p class="quiet">修改整改内容、分工、期限或标准后，该动作会重新进入待验证。</p>' : '');
    }
    if (mode === 'verify-action') {
      const item = problem.actions.find(({ id }) => id === target);
      return `<input type="hidden" name="actionId" value="${esc(target)}">
        <dl class="problem-values">${value('整改动作', item.description)}${value('验证标准', item.criterion)}</dl>
        <label class="editor-field">验证结论<select name="outcome" required><option value="">请选择</option>
          <option value="passed">验证通过</option><option value="failed">验证未通过</option></select></label>
        ${area('result', '验证结果')}`;
    }
    if (mode === 'observe') {
      const today = F.day(F.now(state));
      return dateField('until', '观察截止日期（含当日，北京时间）', '', today) + area('plan', '观察计划');
    }
    return area('result', '关闭结论');
  }

  function ticketPreview(uid) {
    const record = recordOf(uid);
    if (!record) return '';
    const time = D.getTime(record, 'start');
    return `<div class="problem-ticket-preview"><dl class="problem-values">
      ${value('故障发生时间', time)}${value('工单记录的故障根因', D.valueOf(record, D.ROOT))}</dl>
      ${openTicket(record.uid, '打开候选工单')}</div>`;
  }

  function sameSession(account, expected) {
    return account?.id === expected.id && account.sessionKey === expected.sessionKey;
  }

  function reloadSession() {
    location.reload();
  }

  async function responseBelongsToSession(account, responseAccount) {
    if (!D.sessionMatches(account) || !sameSession(snapshot().account, account) || !sameSession(responseAccount, account)) {
      reloadSession();
      return false;
    }
    // Validate a delayed response against any intervening role change or session revocation.
    const { account: current } = await D.request('session');
    if (!sameSession(current, account) || !current.permissions.includes('problem.manage')) {
      reloadSession();
      return false;
    }
    return true;
  }

  function showEditor(mode, problem, target = '') {
    const state = snapshot();
    editor = {
      mode, problemId: problem?.id, hash: location.hash, account: state.account,
      problemRevision: state.problemRevision, revision: state.revision
    };
    const text = mode === 'create' ? '创建问题单' : mode === 'edit' || mode === 'edit-action' ? '保存修改' : operations[mode];
    const markup = `<section class="panel problem-card problem-editor">${mode === 'create' ? '' : `<h2>${operations[mode]}</h2>`}
      <form id="problem-form">${formFields(mode, problem, target)}
      <p class="form-error" id="problem-error" role="alert" hidden></p>
      <div class="problem-buttons">${control('cancel', '取消')}<button class="button primary" type="submit">${text}</button>
      <button type="button" data-problem-action="reload" class="button secondary" hidden>查看最新数据</button></div></form></section>`;
    if (mode === 'create') main.innerHTML = title('新建问题单', '记录问题信息，随后核对工单和安排整改。') + markup;
    else main.querySelector('#problem-editor').innerHTML = markup;
    main.querySelector('#problem-form input:not([type=hidden]), #problem-form textarea, #problem-form select').focus();
  }

  function render() {
    if (editor?.hash === location.hash && main.querySelector('#problem-form')) {
      refreshProblemViews();
      return;
    }
    const id = route.get('problem');
    const problem = snapshot().problems.find((item) => item.id === id);
    if (!id) listPage();
    else if (problem) detailPage(problem);
    else main.innerHTML = title('未找到该问题单', '请从问题列表重新打开。', '<a class="button secondary" href="#problems">返回问题列表</a>');
  }

  function enter(params) {
    editor = null;
    route = params;
  }

  function scrollToRound() {
    const round = Number(route.get('round'));
    if (!Number.isSafeInteger(round) || round < 1) return;
    const summary = document.getElementById('problem-round-' + round)?.querySelector('summary');
    summary?.focus();
  }

  function refreshClock(at) {
    const today = F.day(at);
    for (const span of main.querySelectorAll('[data-problem-close]')) span.hidden = today <= span.dataset.problemClose;
    for (const span of main.querySelectorAll('[data-problem-due]')) span.hidden = today <= span.dataset.problemDue;
  }

  main.addEventListener('click', (event) => {
    const control = event.target.closest('[data-problem-action]');
    if (!control || editor?.waiting) return;
    const mode = control.dataset.problemAction;
    if (mode === 'cancel' || mode === 'reload') {
      editor = null;
      render();
      main.querySelector('h1')?.scrollIntoView({ block: 'nearest' });
      main.focus({ preventScroll: true });
      return;
    }
    showEditor(mode, snapshot().problems.find(({ id }) => id === route.get('problem')), control.dataset.target);
  });
  main.addEventListener('input', (event) => {
    if (event.target.id === 'problem-search') {
      query = event.target.value;
      main.querySelector('#problem-results').innerHTML = listResults();
    }
  });
  main.addEventListener('change', (event) => {
    if (event.target.id === 'problem-filter') {
      filter = event.target.value;
      main.querySelector('#problem-results').innerHTML = listResults();
    }
    if (event.target.form?.id === 'problem-form' && event.target.name === 'ticketUid') {
      main.querySelector('[data-problem-ticket-preview]').innerHTML = ticketPreview(event.target.value);
    }
  });
  main.addEventListener('submit', async (event) => {
    const form = event.target;
    if (form.id !== 'problem-form') return;
    event.preventDefault();
    const attempt = editor;
    if (!attempt || attempt.waiting || attempt.stale) return;
    if (!D.sessionMatches(attempt.account)) {
      reloadSession();
      return;
    }
    const input = Object.fromEntries(new FormData(form));
    const signature = JSON.stringify(input);
    if (signature !== attempt.signature) {
      attempt.signature = signature;
      attempt.commandId = crypto.randomUUID();
    }
    const error = form.querySelector('#problem-error');
    const controls = [...form.querySelectorAll('button, input, textarea, select')];
    const active = () => attempt === editor && location.hash === attempt.hash && main.contains(form);
    error.hidden = true;
    attempt.waiting = true;
    controls.forEach((item) => { item.disabled = true; });
    try {
      let result;
      let rejection;
      try {
        result = await D.request(attempt.problemId ? 'problems/' + attempt.problemId : 'problems', {
          operation: attempt.mode, input, revision: attempt.revision, problemRevision: attempt.problemRevision, commandId: attempt.commandId
        });
      } catch (failure) {
        rejection = failure;
      }
      const updated = result?.snapshot ?? rejection?.snapshot;
      if (updated) {
        if (!await responseBelongsToSession(attempt.account, updated.account)) return;
        if (!D.sessionMatches(attempt.account)) {
          reloadSession();
          return;
        }
        acceptSnapshot(updated);
        refreshProblemViews();
      }
      if (rejection) throw rejection;
      if (!active()) return;
      editor = null;
      if (attempt.mode === 'create') location.hash = issueHref(result.id, route.get('ticket'));
      else {
        const editingFocus = form.contains(document.activeElement) || document.activeElement === document.body;
        main.querySelector('#problem-editor').replaceChildren();
        if (editingFocus && !dialog.open) main.focus({ preventScroll: true });
      }
      notify(result.changed || result.replayed ? '问题单已保存' : '问题单没有改动');
    } catch (failure) {
      if (failure.code === 'session_changed') {
        reloadSession();
        return;
      }
      if (!active() || ['sign_in', 'password_change'].includes(failure.code)) return;
      if (!D.sessionMatches(attempt.account)) {
        reloadSession();
        return;
      }
      if (failure.code === 'stale') {
        attempt.stale = true;
        form.querySelector('[data-problem-action="reload"]').hidden = false;
      }
      error.textContent = attempt.stale ? '问题单或相关工单已更新。可先保留你填写的内容，再打开最新数据核对。' : failure.message;
      error.hidden = false;
    } finally {
      attempt.waiting = false;
      controls.forEach((item) => { item.disabled = attempt.stale && item.type === 'submit'; });
    }
  });

  return { render, enter, scrollToRound, refreshClock, ticketPanel };
};
