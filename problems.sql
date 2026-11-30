CREATE TABLE problem_workspace (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    revision INTEGER NOT NULL CHECK (revision >= 0)
) STRICT;
INSERT INTO problem_workspace VALUES (1, 0);

CREATE TABLE problems (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    owner TEXT NOT NULL REFERENCES accounts(id),
    impact TEXT NOT NULL,
    workaround TEXT NOT NULL,
    evidence TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('remediation', 'observing', 'closed')),
    round INTEGER NOT NULL CHECK (round > 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    observation_json TEXT CHECK (json_valid(observation_json)),
    CHECK ((status = 'remediation') = (observation_json IS NULL))
) STRICT;

CREATE TABLE problem_tickets (
    problem_id TEXT NOT NULL REFERENCES problems(id),
    ticket_uid TEXT NOT NULL REFERENCES tickets(uid),
    decision TEXT NOT NULL CHECK (decision IN ('confirmed', 'excluded')),
    basis TEXT NOT NULL,
    at INTEGER NOT NULL,
    actor_json TEXT NOT NULL CHECK (json_valid(actor_json)),
    PRIMARY KEY (problem_id, ticket_uid)
) STRICT;

CREATE TABLE problem_actions (
    id TEXT PRIMARY KEY,
    problem_id TEXT NOT NULL REFERENCES problems(id),
    round INTEGER NOT NULL CHECK (round > 0),
    description TEXT NOT NULL,
    owner TEXT NOT NULL REFERENCES accounts(id),
    due_on TEXT NOT NULL,
    criterion TEXT NOT NULL,
    verification_json TEXT CHECK (json_valid(verification_json))
) STRICT;
CREATE INDEX problem_actions_by_problem ON problem_actions(problem_id, round);

CREATE TABLE problem_timeline (
    sequence INTEGER PRIMARY KEY,
    problem_id TEXT NOT NULL REFERENCES problems(id),
    event_json TEXT NOT NULL CHECK (json_valid(event_json))
) STRICT;
CREATE INDEX problem_timeline_by_problem ON problem_timeline(problem_id, sequence);

CREATE TABLE problem_commands (
    actor TEXT NOT NULL REFERENCES accounts(id),
    command_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    problem_id TEXT NOT NULL REFERENCES problems(id),
    PRIMARY KEY (actor, command_id)
) STRICT;
