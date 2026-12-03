'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { checkSchema } = require('../database.cjs');
const { createStore } = require('../store.cjs');
const { problemCommand } = require('../problems.cjs');

test('problem mutations return a fresh complete snapshot without reading the ticket domain twice', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  checkSchema(db, { initialize: true });
  const actor = { id: 'actor', username: 'fixture', displayName: 'fixture' };
  db.prepare("INSERT INTO accounts (id, username, display_name, role, password_hash, active, must_change) VALUES (?, ?, ?, 'admin', '', 1, 0)")
    .run(actor.id, actor.username, actor.displayName);
  const add = db.prepare("INSERT INTO tickets VALUES (?, ?, 'pd', ?, ?, 'pending', NULL, 'P3', '', 1, 1)");
  const log = db.prepare('INSERT INTO timeline VALUES (?, ?, ?)');
  for (let i = 0; i < 24; i++) {
    const uid = 'ticket-' + i;
    add.run(uid, i, uid, JSON.stringify({ '故障事件id': uid }));
    for (let j = 0; j < 4; j++) log.run(uid, j, JSON.stringify({ type: 'note', at: j, note: uid }));
  }
  db.exec(`INSERT INTO links VALUES (NULL, 'ticket-0', 'ticket-1', 1);
    INSERT INTO batches VALUES (NULL, 'one', '{"id":"one"}');`);

  // Count rows returned by real SQLite statement reads, not timings or query plans.
  const limits = { tickets: 24, timeline: 96, links: 1, batches: 1 };
  const counts = new Map();
  const measured = {
    exec: db.exec.bind(db),
    prepare(sql) {
      const statement = db.prepare(sql);
      const table = /\bFROM\s+(tickets|timeline|links|batches)\b/iu.exec(sql)?.[1];
      if (!table) return statement;
      return {
        all(...args) {
          const rows = statement.all(...args);
          counts.set(table, (counts.get(table) || 0) + rows.length);
          return rows;
        },
        get: statement.get.bind(statement),
        run: statement.run.bind(statement)
      };
    }
  };
  const accounts = { context: () => ({ ...actor, actor, role: 'admin' }), people: () => [{ ...actor, assignable: true }] };
  const store = createStore(measured, accounts);
  const fresh = () => store.view('fixture', 'view', (state) => state);
  const expectedTickets = fresh();
  let problemId;
  let problemRevision = 0;
  for (const [operation, input] of [
    ['create', { title: 'fixture', owner: actor.id }],
    ['confirm', { ticketUid: 'ticket-1', basis: 'fixture link' }]
  ]) {
    counts.clear();
    const command = problemCommand(problemId, { operation, input, revision: 0, problemRevision, commandId: randomUUID() });
    const { id, changed, state } = store.changeProblem('fixture', command);
    const returned = Object.fromEntries(counts);
    assert.equal(changed, true);
    assert.equal(state.problemRevision, ++problemRevision);
    problemId = id;
    assert.equal(state.problems[0].id, problemId);
    assert.equal(state.problems[0].history.at(-1).type, operation);
    if (operation === 'confirm') assert.equal(state.problems[0].tickets[0].uid, 'ticket-1');
    assert.deepEqual(state, fresh());
    for (const key of ['records', 'links', 'batches', 'revision', 'clockAt']) {
      assert.deepEqual(state[key], expectedTickets[key]);
    }
    t.diagnostic(operation + ' SQLite rows from ticket-domain list statements: ' + JSON.stringify(returned));
    for (const [key, max] of Object.entries(limits)) {
      assert.ok((returned[key] || 0) <= max, key + ': read ' + returned[key] + ' rows; only ' + max + ' stored');
    }
  }
});
