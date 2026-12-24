/**
 * Opt-in integration test. Requires psql and a disposable loopback PostgreSQL
 * database: DUE_PAGINATION_TEST_DATABASE_URL=postgresql://... node scripts/test-due-pagination-postgres.mjs
 * Creates and drops a uniquely named schema. Never uses application DB settings.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { registerHooks } from 'node:module';

const url = process.env.DUE_PAGINATION_TEST_DATABASE_URL;
assert.ok(url, 'Set DUE_PAGINATION_TEST_DATABASE_URL to a disposable local PostgreSQL database');
const parsed = new URL(url);
assert.ok(['postgres:', 'postgresql:'].includes(parsed.protocol)
  && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  && parsed.pathname.length > 1
  && !parsed.search && !parsed.hash, 'Only an explicit loopback PostgreSQL database URL is allowed');

const schema = 'due_test_' + randomUUID().replaceAll('-', '');
function psql(statement) {
  const result = spawnSync('psql', ['-X', '-qAt', '--set', 'ON_ERROR_STOP=1', '--dbname', url, '-c', statement], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, PGCONNECT_TIMEOUT: '5', PGPASSWORD: parsed.password ? decodeURIComponent(parsed.password) : '' },
  });
  if (result.error || result.status !== 0) {
    throw new Error('Local psql failed: ' + (result.error?.message || result.stderr));
  }
  return result.stdout.trim();
}
const scoped = (statement) => psql(`SET search_path TO ${schema}; ${statement}`);
const literal = (value) => {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'string') return "'" + value.replaceAll("'", "''") + "'";
  throw new Error('Unsupported SQL parameter type');
};

// Replace only the Neon transport. The production loader, cursor validation,
// mapping, and SQL all execute unchanged against PostgreSQL.
globalThis.duePaginationTestQuery = async (statement, params = []) => {
  const args = params.map(literal).join(', ');
  const output = scoped(`PREPARE due_query AS
    SELECT COALESCE(json_agg(due_result), '[]'::json) FROM (${statement}) due_result;
    EXECUTE due_query(${args});`);
  return JSON.parse(output);
};
const neonModule = 'data:text/javascript,' + encodeURIComponent(
  'export function neon() { return { query: (...args) => globalThis.duePaginationTestQuery(...args) }; }'
);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@neondatabase/serverless') return { url: neonModule, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

let created = false;
try {
  psql(`CREATE SCHEMA ${schema}`);
  created = true;
  scoped(`CREATE TABLE cards (
    id text PRIMARY KEY, owner_id text NOT NULL,
    created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
    question text, link text, difficulty text, easiness_factor real,
    interval integer, repetitions integer, next_review timestamptz,
    last_review timestamptz, last_quality integer
  );
  CREATE TABLE tags (id text PRIMARY KEY, name text);
  CREATE TABLE cards_tags (card_id text, tag_id text);`);

  // Avoid consulting any configured application connection string.
  process.env.DATABASE_URL = url;
  const { loadDueCardSummaries } = await import('../lib/db.js');
  hooks.deregister();

  function seed() {
    scoped(`TRUNCATE cards_tags, tags, cards;
      INSERT INTO cards (id, owner_id, created_at, updated_at, question, link, difficulty, easiness_factor, next_review)
      SELECT 'card-' || lpad(n::text, 2, '0'), 'owner-a', '2000-01-01', '2000-01-01',
        'Graph ' || n, '', CASE WHEN n = 13 THEN 'easy' ELSE 'hard' END,
        CASE WHEN n IN (1, 2, 3) THEN NULL WHEN n IN (4, 5, 6) THEN 2.1
          WHEN n IN (7, 8) THEN 2.1000002 ELSE 2.5 END,
        CASE WHEN n <= 8 THEN NULL
          WHEN n IN (9, 10, 11) THEN '2020-01-01 00:00:00.123456+00'::timestamptz
          ELSE '2020-01-01 00:00:00.123457+00'::timestamptz END
      FROM generate_series(1, 13) n;
      INSERT INTO cards (id, owner_id, updated_at, question, difficulty, next_review)
      VALUES ('foreign', 'owner-b', '2000-01-01', 'Graph foreign', 'hard', NULL),
             ('future', 'owner-a', '2000-01-01', 'Graph future', 'hard', '2099-01-01'),
             ('other', 'owner-a', '2000-01-01', 'Other', 'medium', NULL);
      INSERT INTO tags VALUES ('tag', 'special%_tag');
      INSERT INTO cards_tags VALUES ('card-13', 'tag');`);
  }
  // Independent database ordering provides the expected result, including
  // PostgreSQL's REAL and microsecond timestamp comparison semantics.
  function expectedIds(extra = '') {
    return JSON.parse(scoped(`SELECT COALESCE(json_agg(id ORDER BY next_review ASC NULLS FIRST,
      COALESCE(easiness_factor, 2.5) ASC, id ASC), '[]'::json)
      FROM cards WHERE owner_id = 'owner-a'
      AND (next_review IS NULL OR next_review <= current_date) ${extra};`));
  }
  const ids = (page) => page.cards.map((card) => card.id);
  const options = { limit: 5, q: 'Graph', difficulty: 'hard' };
  const extra = "AND question ILIKE 'Graph%' AND difficulty = 'hard'";

  seed();
  const expected = expectedIds(extra);
  assert.equal(expected.length, 12);
  let cursor = null;
  let seen = [];
  do {
    const page = await loadDueCardSummaries('owner-a', { ...options, cursor });
    assert.equal(page.totalCount, 12);
    assert.equal(page.cards.length, Math.min(5, 12 - seen.length));
    seen.push(...ids(page));
    assert.equal(page.hasMore, seen.length < 12);
    assert.equal(Boolean(page.nextCursor), page.hasMore);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, expected);
  assert.equal(new Set(seen).size, seen.length);

  seed();
  const first = await loadDueCardSummaries('owner-a', options);
  assert.deepEqual(ids(first), expected.slice(0, 5));
  assert.ok(first.nextCursor);
  await assert.rejects(() => loadDueCardSummaries('owner-b', { ...options, cursor: first.nextCursor }));
  await assert.rejects(() => loadDueCardSummaries('owner-a', { ...options, difficulty: 'easy', cursor: first.nextCursor }));
  await assert.rejects(() => loadDueCardSummaries('owner-a', { ...options, cursor: 'invalid!' }));

  // Simulate successful reviews, an independent update, and a new insert.
  // The changed rows are outside the initial snapshot and must not shift
  // the keyset boundary. A subsequent new session can see the new card.
  const removed = expected[5];
  scoped(`UPDATE cards SET next_review = '2099-01-01', updated_at = clock_timestamp()
    WHERE id IN (${[...ids(first), removed].map(literal).join(',')});
    INSERT INTO cards (id, owner_id, updated_at, question, difficulty)
    VALUES ('new-card', 'owner-a', clock_timestamp(), 'Graph new', 'hard');`);
  seen = ids(first);
  cursor = first.nextCursor;
  while (cursor) {
    const page = await loadDueCardSummaries('owner-a', { ...options, cursor });
    assert.equal(page.totalCount, 6);
    seen.push(...ids(page));
    assert.equal(page.hasMore, seen.length < 11);
    assert.equal(Boolean(page.nextCursor), page.hasMore);
    cursor = page.nextCursor;
  }
  assert.deepEqual(seen, expected.filter((id) => id !== removed));
  assert.equal(new Set(seen).size, seen.length);
  const fresh = await loadDueCardSummaries('owner-a', options);
  assert.equal(fresh.totalCount, 7); // Six unchanged cards plus the new card.
  // Tag search must treat SQL wildcard characters literally.
  const tagPage = await loadDueCardSummaries('owner-a', { q: 'special%_tag', limit: 5 });
  assert.deepEqual(ids(tagPage), ['card-13']);
  assert.equal(tagPage.totalCount, 1);
  const empty = await loadDueCardSummaries('owner-b', { q: 'absent', limit: 5 });
  assert.deepEqual(ids(empty), []);
  assert.equal(empty.totalCount, 0);
  assert.equal(empty.hasMore, false);
  assert.equal(empty.nextCursor, null);

  seed();
  const beforeDelete = await loadDueCardSummaries('owner-a', options);
  scoped(`DELETE FROM cards WHERE owner_id = 'owner-a' AND id NOT IN (${ids(beforeDelete).map(literal).join(',')});`);
  const afterDelete = await loadDueCardSummaries('owner-a', { ...options, cursor: beforeDelete.nextCursor });
  assert.deepEqual(ids(afterDelete), []);
  assert.equal(afterDelete.totalCount, 5);
  assert.equal(afterDelete.hasMore, false);
  assert.equal(afterDelete.nextCursor, null);
  console.log('PostgreSQL due pagination regression tests passed.');
} finally {
  hooks.deregister();
  delete globalThis.duePaginationTestQuery;
  if (created) psql(`DROP SCHEMA ${schema} CASCADE`);
}
