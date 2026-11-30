'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { RequestError, revisionOf, findTicket } = require('./commands.cjs');
const { permission } = require('./roles.cjs');
const D = require('./v2/data.js');
const F = require('./v2/workflow.js');

const commands = {
  create: ['title', 'owner', 'impact', 'workaround', 'evidence'],
  edit: ['title', 'owner', 'impact', 'workaround', 'evidence'],
  confirm: ['ticketUid', 'basis'],
  exclude: ['ticketUid', 'basis'],
  remove: ['ticketUid', 'basis'],
  'add-action': ['description', 'owner', 'dueOn', 'criterion'],
  'edit-action': ['actionId', 'description', 'owner', 'dueOn', 'criterion'],
  'verify-action': ['actionId', 'outcome', 'result'],
  observe: ['until', 'plan'],
  close: ['result'],
  recur: ['ticketUid', 'basis']
};
const ticketCommands = new Set(['confirm', 'exclude', 'remove', 'recur']);
const fields = {
  title: '问题标题', owner: '负责人', impact: '业务影响', workaround: '临时恢复办法', evidence: '根因证据',
  basis: '判断依据', description: '整改动作', dueOn: '整改期限', criterion: '验证标准',
  result: '结果', until: '观察截止日期', plan: '观察计划'
};

function problemCommand(problemId, payload) {
  const { operation, input, commandId, problemRevision } = payload ?? {};
  if (typeof operation !== 'string' || !Object.hasOwn(commands, operation) || (operation === 'create') !== !problemId) {
    throw new RequestError('请选择有效的问题单操作。');
  }
  if (typeof commandId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(commandId) ||
      !Number.isSafeInteger(problemRevision) || problemRevision < 0) {
    throw new RequestError('缺少有效的问题修订号或操作编号。');
  }
  const keys = commands[operation];
  if (input === null || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) =>
    !keys.includes(key) || typeof input[key] !== 'string' || !input[key].isWellFormed() || input[key].includes('\u0000')
  )) throw new RequestError('请提交有效的问题单字段。');
  const details = Object.fromEntries(keys.map((key) => [key, input[key]?.trim() ?? '']));
  return {
    problemId, operation, input: details, commandId, problemRevision,
    ticketRevision: ticketCommands.has(operation) ? revisionOf(payload) : null,
    fingerprint: createHash('sha256').update(JSON.stringify([problemId, operation, details])).digest('hex')
  };
}

function findProblem(state, id) {
  const problem = state.problems.find((item) => item.id === id);
  if (!problem) throw new RequestError('未找到该问题单。', 404, 'not_found');
  return problem;
}

function text(input, key, required = true, max = 4000) {
  const value = input[key];
  if ((required && !value) || value.length > max) {
    throw new RequestError(`请填写${key === 'owner' ? '有效的' : `不超过 ${max} 个字符的`}${fields[key]}。`);
  }
  return value;
}

function date(input, key) {
  const value = input[key];
  const at = Date.parse(value + 'T00:00:00Z');
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/u.test(value) || !Number.isFinite(at) ||
      new Date(at).toISOString().slice(0, 10) !== value) {
    throw new RequestError('请填写有效的' + fields[key] + '。');
  }
  return value;
}

function conflict(message) {
  throw new RequestError(message, 409, 'problem_conflict');
}

function createProblems(db, accounts) {
  const revision = db.prepare('SELECT revision AS problemRevision FROM problem_workspace WHERE singleton = 1');
  const bump = db.prepare('UPDATE problem_workspace SET revision = revision + 1 WHERE singleton = 1');
  const selectProblems = db.prepare('SELECT * FROM problems ORDER BY updated_at DESC, id');
  const selectTickets = db.prepare('SELECT * FROM problem_tickets ORDER BY at, ticket_uid');
  const selectActions = db.prepare('SELECT * FROM problem_actions ORDER BY rowid');
  const selectEvents = db.prepare('SELECT problem_id, event_json FROM problem_timeline ORDER BY sequence');
  const selectCommand = db.prepare('SELECT fingerprint, problem_id FROM problem_commands WHERE actor = ? AND command_id = ?');
  const insertCommand = db.prepare('INSERT INTO problem_commands VALUES (?, ?, ?, ?)');
  const insertProblem = db.prepare(`INSERT INTO problems VALUES (?, ?, ?, ?, ?, ?, 'remediation', 1, ?, ?, NULL)`);
  const editProblem = db.prepare('UPDATE problems SET title = ?, owner = ?, impact = ?, workaround = ?, evidence = ? WHERE id = ?');
  const updatePhase = db.prepare('UPDATE problems SET status = ?, round = ?, observation_json = ? WHERE id = ?');
  const touch = db.prepare('UPDATE problems SET updated_at = ? WHERE id = ?');
  const saveTicket = db.prepare(`INSERT INTO problem_tickets VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (problem_id, ticket_uid) DO UPDATE SET decision = excluded.decision, basis = excluded.basis,
    at = excluded.at, actor_json = excluded.actor_json`);
  const deleteTicket = db.prepare('DELETE FROM problem_tickets WHERE problem_id = ? AND ticket_uid = ?');
  const insertAction = db.prepare('INSERT INTO problem_actions VALUES (?, ?, ?, ?, ?, ?, ?, NULL)');
  const editAction = db.prepare(`UPDATE problem_actions SET description = ?, owner = ?, due_on = ?, criterion = ?,
    verification_json = NULL WHERE id = ?`);
  const verifyAction = db.prepare('UPDATE problem_actions SET verification_json = ? WHERE id = ?');
  const insertEvent = db.prepare('INSERT INTO problem_timeline (problem_id, event_json) VALUES (?, ?)');

  const decode = (value) => value === null ? null : JSON.parse(value);

  function read() {
    const problems = selectProblems.all().map((row) => ({
      id: row.id, title: row.title, owner: row.owner, impact: row.impact, workaround: row.workaround, evidence: row.evidence,
      status: row.status, round: row.round, createdAt: row.created_at, updatedAt: row.updated_at,
      observation: decode(row.observation_json), tickets: [], actions: [], history: []
    }));
    const byId = new Map(problems.map((problem) => [problem.id, problem]));
    for (const row of selectTickets.all()) {
      byId.get(row.problem_id).tickets.push({
        uid: row.ticket_uid, decision: row.decision, basis: row.basis, at: row.at, actor: decode(row.actor_json)
      });
    }
    for (const row of selectActions.all()) {
      byId.get(row.problem_id).actions.push({
        id: row.id, round: row.round, description: row.description, owner: row.owner, dueOn: row.due_on,
        criterion: row.criterion, verification: decode(row.verification_json)
      });
    }
    for (const row of selectEvents.all()) byId.get(row.problem_id).history.push(decode(row.event_json));
    return { ...revision.get(), problems };
  }

  function replay(command, account) {
    const previous = selectCommand.get(account.id, command.commandId);
    if (!previous) return null;
    if (previous.fingerprint !== command.fingerprint) {
      throw new RequestError('该操作编号已用于另一项提交。请重新打开表单。', 409, 'command_reused');
    }
    return previous.problem_id;
  }

  function apply(state, command, account, at) {
    const { problemId, operation, input, commandId, fingerprint } = command;
    const actor = account.actor;
    const problem = problemId ? findProblem(state, problemId) : null;
    const id = problemId ?? randomUUID();
    const action = problem?.actions.find((item) => item.id === input.actionId && item.round === problem.round);
    const ownsProblem = problem?.owner === account.id || account.role === 'admin';
    if (problem && !ownsProblem && !(operation === 'verify-action' && action?.owner === account.id)) {
      throw new RequestError('仅问题负责人、该动作的验证负责人或管理员可执行相应操作。', 403, 'forbidden');
    }

    const identities = accounts.people(permission.problems);
    function assignee(current) {
      const owner = text(input, 'owner', true, 120);
      const identity = identities.find((person) => person.id === owner);
      if (!identity || (owner !== current && !identity.assignable)) {
        throw new RequestError('请选择有问题管理权限的在用账号。');
      }
      return owner;
    }
    const namedOwner = (owner) => {
      const { id, displayName, username } = identities.find((person) => person.id === owner);
      return { id, displayName, username };
    };
    const problemFields = (item) => ({
      title: item.title, owner: namedOwner(item.owner), impact: item.impact,
      workaround: item.workaround, evidence: item.evidence
    });
    const actionFields = (item) => ({ ...item, owner: namedOwner(item.owner) });
    const saveDecision = (ticket, decision, basis) =>
      saveTicket.run(id, ticket.uid, decision, basis, at, JSON.stringify(actor));
    const auditTicket = (ticket) => ({ uid: ticket.uid, source: ticket.source, eventId: D.valueOf(ticket, D.ID) });

    let round = problem?.round ?? 1;
    let details;
    let changed = true;
    if (problem?.status !== 'remediation' && ['edit', 'add-action', 'edit-action', 'verify-action', 'observe'].includes(operation)) {
      conflict('当前问题单已进入观察或关闭，请先记录复发再开始新一轮整改。');
    }
    switch (operation) {
      case 'create':
      case 'edit': {
        const next = {
          title: text(input, 'title', true, 160), owner: assignee(problem?.owner), impact: text(input, 'impact', false),
          workaround: text(input, 'workaround', false), evidence: text(input, 'evidence', false)
        };
        const values = [next.title, next.owner, next.impact, next.workaround, next.evidence];
        if (!problem) insertProblem.run(id, ...values, at, at);
        else if (Object.entries(next).every(([key, value]) => problem[key] === value)) {
          changed = false;
          break;
        } else editProblem.run(...values, id);
        details = { before: problem ? problemFields(problem) : null, after: problemFields(next) };
        break;
      }
      case 'confirm':
      case 'exclude':
      case 'remove': {
        const ticket = findTicket(state, input.ticketUid);
        const previous = problem.tickets.find((item) => item.uid === ticket.uid);
        const basis = text(input, 'basis');
        const decision = operation === 'confirm' ? 'confirmed' : 'excluded';
        if (operation === 'remove') {
          if (!previous) conflict('这张工单没有需要移除的确认或排除记录。');
          deleteTicket.run(id, ticket.uid);
        } else {
          if (previous?.decision === decision && previous.basis === basis) {
            changed = false;
            break;
          }
          saveDecision(ticket, decision, basis);
        }
        details = { ticket: auditTicket(ticket), before: previous ?? null, basis };
        break;
      }
      case 'add-action':
      case 'edit-action': {
        if (operation === 'edit-action' && !action) conflict('未找到本轮整改动作。');
        const next = {
          id: action?.id ?? randomUUID(), round,
          description: text(input, 'description'), owner: assignee(action?.owner),
          dueOn: date(input, 'dueOn'), criterion: text(input, 'criterion'), verification: null
        };
        const values = [next.description, next.owner, next.dueOn, next.criterion];
        if (!action) insertAction.run(next.id, id, round, ...values);
        else if (Object.entries(next).filter(([key]) => key !== 'verification').every(([key, value]) => action[key] === value)) {
          changed = false;
          break;
        } else editAction.run(...values, action.id);
        details = { before: action ? actionFields(action) : null, after: actionFields(next) };
        break;
      }
      case 'verify-action': {
        if (!action) conflict('未找到本轮整改动作。');
        if (!['passed', 'failed'].includes(input.outcome)) throw new RequestError('请选择验证通过或未通过。');
        const result = text(input, 'result');
        if (action.verification?.outcome === input.outcome && action.verification.result === result) {
          changed = false;
          break;
        }
        const verification = { outcome: input.outcome, result, actor, at };
        verifyAction.run(JSON.stringify(verification), action.id);
        details = { before: actionFields(action), after: actionFields({ ...action, verification }) };
        break;
      }
      case 'observe': {
        const actions = problem.actions.filter((item) => item.round === round);
        if (!actions.length || actions.some((item) => item.verification?.outcome !== 'passed')) {
          conflict('本轮所有整改动作都须验证通过后才能进入观察。');
        }
        if (!problem.impact || !problem.workaround || !problem.evidence) {
          conflict('请先补全业务影响、临时恢复办法与根因证据。');
        }
        const until = date(input, 'until');
        if (until < F.day(at)) throw new RequestError('观察截止日期须为今天或之后的日期（北京时间）。');
        details = { from: at, until, plan: text(input, 'plan'), actionIds: actions.map(({ id }) => id) };
        updatePhase.run('observing', round, JSON.stringify(details), id);
        break;
      }
      case 'close': {
        if (problem.status !== 'observing') conflict('只有观察中的问题单可以关闭。');
        if (F.day(at) <= problem.observation.until) conflict('观察截止日结束后才能关闭问题单。');
        details = { at, result: text(input, 'result') };
        updatePhase.run('closed', round, JSON.stringify({ ...problem.observation, closure: details }), id);
        break;
      }
      case 'recur': {
        if (problem.status === 'remediation') conflict('问题单已在整改，尚未进入新一轮观察。');
        const ticket = findTicket(state, input.ticketUid);
        const previous = problem.tickets.find((item) => item.uid === ticket.uid);
        const basis = text(input, 'basis');
        if (previous?.decision !== 'confirmed') saveDecision(ticket, 'confirmed', basis);
        details = {
          ticket: auditTicket(ticket), before: previous ?? null, basis, previousRound: round,
          observation: problem.observation, previousStatus: problem.status
        };
        round += 1;
        updatePhase.run('remediation', round, null, id);
        break;
      }
    }
    insertCommand.run(actor.id, commandId, fingerprint, id);
    if (changed) {
      touch.run(at, id);
      insertEvent.run(id, JSON.stringify({ type: operation, at, actor, round, details }));
      bump.run();
    }
    return { id, changed };
  }

  return { read, replay, apply };
}

module.exports = { createProblems, findProblem, problemCommand };
