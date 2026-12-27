// node --test backend/scripts/prepush/logic.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ZERO,
  parsePushLine,
  isBackendPath,
  resolveBaseSha,
  classifyChangedFiles,
  selectJestSuites,
  evaluateListTestsResult,
  parseDiffRaw,
  mergeStatusByPathAcrossRefs,
  findForeignBackendRefs,
  basesForDeletedPaths,
  distinctBasesForDeletedPaths,
  pathsForBase,
  checkNodeVersion,
  REQUIRED_NODE_MAJOR,
  jestWorkerCount,
} from './logic.mjs';

test('parsePushLine: normal branch push', () => {
  const line = 'refs/heads/swarm/eng-1 abc123 refs/heads/swarm/eng-1 def456';
  assert.deepEqual(parsePushLine(line), {
    localRef: 'refs/heads/swarm/eng-1',
    localSha: 'abc123',
    remoteRef: 'refs/heads/swarm/eng-1',
    remoteSha: 'def456',
  });
});

test('parsePushLine: delete (localSha is all zeros) is skipped', () => {
  const line = `refs/heads/old-branch ${ZERO} refs/heads/old-branch abc123`;
  assert.equal(parsePushLine(line), null);
});

test('parsePushLine: non-branch ref (tag) is skipped', () => {
  const line = 'refs/tags/v1.0.0 abc123 refs/tags/v1.0.0 000000';
  assert.equal(parsePushLine(line), null);
});

// Git passes the source as typed, so these are the exact lines it sends (ENG-3512).
test('parsePushLine: pushing HEAD to a branch is checked', () => {
  const line = `HEAD abc123 refs/heads/swarm/eng-1 ${ZERO}`;
  assert.deepEqual(parsePushLine(line), {
    localRef: 'HEAD',
    localSha: 'abc123',
    remoteRef: 'refs/heads/swarm/eng-1',
    remoteSha: ZERO,
  });
});

test('parsePushLine: pushing a commit SHA to a branch is checked', () => {
  assert.equal(parsePushLine('abc123 abc123 refs/heads/swarm/eng-1 def456')?.localSha, 'abc123');
});

test('parsePushLine: deleting a branch is skipped as git reports it', () => {
  assert.equal(parsePushLine(`(delete) ${ZERO} refs/heads/old-branch abc123`), null);
});

test('parsePushLine: HEAD pushed to a tag is skipped', () => {
  assert.equal(parsePushLine(`HEAD abc123 refs/tags/v1.0.0 ${ZERO}`), null);
});

test('parsePushLine: blank/malformed line is skipped', () => {
  assert.equal(parsePushLine(''), null);
  assert.equal(parsePushLine('   '), null);
  assert.equal(parsePushLine('refs/heads/x abc123'), null); // only 2 fields
});

test('parsePushLine: new branch on remote (remoteSha is zero) still parses', () => {
  const line = `refs/heads/new-branch abc123 refs/heads/new-branch ${ZERO}`;
  const parsed = parsePushLine(line);
  assert.equal(parsed.remoteSha, ZERO);
  assert.equal(parsed.localSha, 'abc123');
});

test('isBackendPath: matches backend/, tests.yml, eb-deploy.sh', () => {
  assert.equal(isBackendPath('backend/src/foo.ts'), true);
  assert.equal(isBackendPath('.github/workflows/tests.yml'), true);
  assert.equal(isBackendPath('.github/scripts/eb-deploy.sh'), true);
});

test('isBackendPath: does not match portal/landing/unrelated files', () => {
  assert.equal(isBackendPath('agentweb-customer-portal/src/App.tsx'), false);
  assert.equal(isBackendPath('README.md'), false);
  assert.equal(isBackendPath('.github/workflows/deploy.yml'), false); // only tests.yml is named
});

// `ancestors[x]` lists x and every commit before it, newest first.
const mergeBaseFrom = (ancestors) => (a, b) => ancestors[a].find((c) => ancestors[b].includes(c)) ?? null;
const noParent = () => { throw new Error('should not be called'); };

test('resolveBaseSha: a push that takes in nothing from main diffs from the known remote SHA', () => {
  const ancestors = { 'origin/main': ['m2', 'm1'], m1: ['m1'], remote: ['remote', 'm1'], local: ['local', 'remote', 'm1'] };
  const base = resolveBaseSha({ remoteSha: 'remote', localSha: 'local' }, { commitExists: () => true, mergeBase: mergeBaseFrom(ancestors), parentOf: noParent });
  assert.equal(base, 'remote');
});

test('resolveBaseSha: a push that merges newer main in diffs from that main commit (ENG-3541)', () => {
  const ancestors = { 'origin/main': ['m2', 'm1'], m2: ['m2', 'm1'], remote: ['remote', 'm1'], local: ['local', 'm2', 'remote', 'm1'] };
  const base = resolveBaseSha({ remoteSha: 'remote', localSha: 'local' }, { commitExists: () => true, mergeBase: mergeBaseFrom(ancestors), parentOf: noParent });
  assert.equal(base, 'm2');
});

test('resolveBaseSha: known remote SHA with no history shared with main diffs from itself', () => {
  const base = resolveBaseSha({ remoteSha: 'remote', localSha: 'local' }, { commitExists: () => true, mergeBase: () => null, parentOf: noParent });
  assert.equal(base, 'remote');
});

test('resolveBaseSha: new branch (ZERO remote) falls back to merge-base with origin/main', () => {
  const base = resolveBaseSha(
    { remoteSha: ZERO, localSha: 'local456' },
    { commitExists: () => { throw new Error('should not be called on ZERO'); }, mergeBase: (a, b) => (a === 'origin/main' && b === 'local456' ? 'mb789' : null), parentOf: () => { throw new Error('should not be called'); } }
  );
  assert.equal(base, 'mb789');
});

test('resolveBaseSha: unknown/unreachable remote SHA falls back to merge-base', () => {
  const base = resolveBaseSha(
    { remoteSha: 'stale-force-pushed-away', localSha: 'local456' },
    { commitExists: () => false, mergeBase: () => 'mb789', parentOf: () => { throw new Error('should not be called'); } }
  );
  assert.equal(base, 'mb789');
});

test('resolveBaseSha: no shared history falls back to parent of local SHA', () => {
  const base = resolveBaseSha(
    { remoteSha: ZERO, localSha: 'local456' },
    { commitExists: () => false, mergeBase: () => null, parentOf: (sha) => `${sha}~1` }
  );
  assert.equal(base, 'local456~1');
});

test('classifyChangedFiles: splits test files from non-test source files', () => {
  const { srcChanged, testChanged, nonTestChanged } = classifyChangedFiles([
    'backend/src/services/fooService.ts',
    'backend/src/services/__tests__/fooService.test.ts',
    'backend/src/__tests__/e2e/skip.test.ts', // still matches the __tests__ regex — counted as a test file
    'backend/package.json', // not under src/ — excluded from srcChanged entirely
  ]);
  assert.deepEqual(testChanged.sort(), [
    'backend/src/__tests__/e2e/skip.test.ts',
    'backend/src/services/__tests__/fooService.test.ts',
  ]);
  assert.ok(nonTestChanged.includes('backend/src/services/fooService.ts'));
  assert.ok(!nonTestChanged.includes('backend/src/services/__tests__/fooService.test.ts'));
  assert.ok(!srcChanged.includes('backend/package.json'));
});

test('classifyChangedFiles: a .d.ts declaration file counts as non-test source (endsWith(".ts") matches it)', () => {
  const { nonTestChanged } = classifyChangedFiles(['backend/src/types.d.ts']);
  assert.deepEqual(nonTestChanged, ['backend/src/types.d.ts']);
});

test('selectJestSuites: no non-test source changes -> only directly changed test files run', () => {
  const { suites, capped } = selectJestSuites({
    testChanged: ['backend/src/a.test.ts'],
    relatedSuites: null,
    nonTestChanged: [],
    cap: 150,
  });
  assert.deepEqual(suites, ['backend/src/a.test.ts']);
  assert.equal(capped, false);
});

test('selectJestSuites: related set under cap is fully included', () => {
  const { suites, capped } = selectJestSuites({
    testChanged: [],
    relatedSuites: ['backend/src/services/__tests__/fooService.test.ts', 'backend/src/services/__tests__/barService.test.ts'],
    nonTestChanged: ['backend/src/services/fooService.ts'],
    cap: 150,
  });
  assert.equal(suites.length, 2);
  assert.equal(capped, false);
});

test('selectJestSuites: related set OVER cap (hub file) falls back to name-matched suites only', () => {
  const related = Array.from({ length: 200 }, (_, i) => `backend/src/services/__tests__/other${i}.test.ts`);
  related.push('backend/src/services/__tests__/agentModeService.test.ts');
  related.push('backend/src/services/__tests__/agentModeService-extra.test.ts');
  const { suites, capped, namedMatched } = selectJestSuites({
    testChanged: [],
    relatedSuites: related,
    nonTestChanged: ['backend/src/services/agentModeService.ts'],
    cap: 150,
  });
  assert.equal(capped, true);
  assert.equal(namedMatched.length, 2);
  assert.deepEqual(suites.sort(), [
    'backend/src/services/__tests__/agentModeService-extra.test.ts',
    'backend/src/services/__tests__/agentModeService.test.ts',
  ]);
  assert.equal(suites.length, 200 - 198); // none of the 200 unrelated "other*" suites survive the cap
});

test('selectJestSuites: directly-changed test files always survive the cap, even for a hub file', () => {
  const related = Array.from({ length: 200 }, (_, i) => `backend/src/services/__tests__/other${i}.test.ts`);
  const { suites } = selectJestSuites({
    testChanged: ['backend/src/services/__tests__/agentModeService.test.ts'],
    relatedSuites: related,
    nonTestChanged: ['backend/src/services/agentModeService.ts'],
    cap: 150,
  });
  assert.ok(suites.includes('backend/src/services/__tests__/agentModeService.test.ts'));
});

// ENG-1277 / Greptile finding: a failed or timed-out `jest --listTests --findRelatedTests`
// must fail loud, never be read as "zero related tests" (which would let an unverified
// push through as if it were safely covered).

test('evaluateListTestsResult: exit 0 with real output -> ok, parsed suites', () => {
  const result = evaluateListTestsResult({
    error: null,
    status: 0,
    stdout: '/repo/backend/src/__tests__/fooService.test.ts\n/repo/backend/src/__tests__/barService.test.ts\n',
  });
  assert.deepEqual(result, {
    ok: true,
    suites: [
      '/repo/backend/src/__tests__/fooService.test.ts',
      '/repo/backend/src/__tests__/barService.test.ts',
    ],
  });
});

test('evaluateListTestsResult: exit 0 with EMPTY output -> ok, zero suites (a genuine "nothing related", not a failure)', () => {
  const result = evaluateListTestsResult({ error: null, status: 0, stdout: '' });
  assert.deepEqual(result, { ok: true, suites: [] });
});

test('evaluateListTestsResult: non-zero exit -> NOT ok, even if stdout happens to be empty', () => {
  const result = evaluateListTestsResult({ error: null, status: 1, stdout: '' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'nonzero-exit');
  assert.equal(result.status, 1);
});

test('evaluateListTestsResult: ETIMEDOUT -> NOT ok, regardless of status/stdout', () => {
  const result = evaluateListTestsResult({
    error: { code: 'ETIMEDOUT' },
    status: null,
    stdout: '',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'timeout');
});

test('evaluateListTestsResult: a spurious non-.test.ts line in stdout is filtered out, not treated as a suite', () => {
  const result = evaluateListTestsResult({
    error: null,
    status: 0,
    stdout: '/repo/backend/src/__tests__/fooService.test.ts\nsome warning line\n',
  });
  assert.deepEqual(result.suites, ['/repo/backend/src/__tests__/fooService.test.ts']);
});

// ENG-1277 / Greptile P1 #3, #5: classification must come from git (this parser),
// never from the filesystem — an uncommitted file sitting at a git-deleted path
// must not be able to make that path look "still there" — and must carry the
// blob hash, not just a status letter, so two refs that both show `M` on a path
// but leave different content there can still be told apart.

test('parseDiffRaw: parses Added/Modified/Deleted raw lines with blob hashes', () => {
  const out = [
    ':000000 100644 0000000000000000000000000000000000000000 aaa1111 A\tbackend/src/newFile.ts',
    ':100644 100644 bbb2222 bbb3333 M\tbackend/src/changed.ts',
    ':100644 000000 ccc4444 0000000000000000000000000000000000000000 D\tbackend/src/removed.ts',
    '',
  ].join('\n');
  assert.deepEqual(parseDiffRaw(out), {
    'backend/src/newFile.ts': { status: 'A', blob: 'aaa1111' },
    'backend/src/changed.ts': { status: 'M', blob: 'bbb3333' },
    'backend/src/removed.ts': { status: 'D', blob: '0000000000000000000000000000000000000000' },
  });
});

test('parseDiffRaw: empty output -> empty map', () => {
  assert.deepEqual(parseDiffRaw(''), {});
  assert.deepEqual(parseDiffRaw(null), {});
});

test('parseDiffRaw: non-raw lines (blank, or anything not starting with ":") are skipped', () => {
  const out = ':000000 100644 0000000000000000000000000000000000000000 aaa1111 A\tbackend/src/a.ts\n\nsome unrelated line\n';
  assert.deepEqual(parseDiffRaw(out), { 'backend/src/a.ts': { status: 'A', blob: 'aaa1111' } });
});

test('parseDiffRaw: a path containing a tab character is preserved after the first tab', () => {
  // Pathological but shouldn't corrupt parsing: only the FIRST tab separates the meta columns from the path.
  const out = ':100644 100644 bbb2222 bbb3333 M\tbackend/src/weird\tname.ts';
  assert.deepEqual(parseDiffRaw(out), { 'backend/src/weird\tname.ts': { status: 'M', blob: 'bbb3333' } });
});

// ENG-1277 / Greptile P1 #4, #5: a single `git push` can push multiple refs at
// once; their per-ref {status, blob} maps must never be merged via silent
// last-write-wins, and matching STATUS letters alone must not be read as
// agreement — the blob hash is the real proof two refs produce the same content.

test('mergeStatusByPathAcrossRefs: single ref, no conflicts possible -> ok', () => {
  const result = mergeStatusByPathAcrossRefs([
    { 'backend/src/a.ts': { status: 'M', blob: 'aaa' }, 'backend/src/b.ts': { status: 'D', blob: ZERO } },
  ]);
  assert.deepEqual(result, { ok: true, statusByPath: { 'backend/src/a.ts': 'M', 'backend/src/b.ts': 'D' } });
});

test('mergeStatusByPathAcrossRefs: two refs touching disjoint paths -> ok, union', () => {
  const result = mergeStatusByPathAcrossRefs([
    { 'backend/src/a.ts': { status: 'M', blob: 'aaa' } },
    { 'backend/src/b.ts': { status: 'D', blob: ZERO } },
  ]);
  assert.deepEqual(result, { ok: true, statusByPath: { 'backend/src/a.ts': 'M', 'backend/src/b.ts': 'D' } });
});

test('mergeStatusByPathAcrossRefs: two refs agreeing on the same path/status/blob -> ok, not a conflict', () => {
  const result = mergeStatusByPathAcrossRefs([
    { 'backend/src/a.ts': { status: 'M', blob: 'aaa' } },
    { 'backend/src/a.ts': { status: 'M', blob: 'aaa' } },
  ]);
  assert.deepEqual(result, { ok: true, statusByPath: { 'backend/src/a.ts': 'M' } });
});

test('mergeStatusByPathAcrossRefs: two refs assigning DIFFERENT statuses to the same path -> refused, not silently merged', () => {
  const result = mergeStatusByPathAcrossRefs([
    { 'backend/src/a.ts': { status: 'M', blob: 'aaa' }, 'backend/src/shared.ts': { status: 'D', blob: ZERO } },
    { 'backend/src/shared.ts': { status: 'M', blob: 'ddd' }, 'backend/src/c.ts': { status: 'A', blob: 'ccc' } },
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.conflictingPaths, ['backend/src/shared.ts']);
});

test('mergeStatusByPathAcrossRefs: SAME status but DIFFERENT blob on the same path -> refused (Greptile P1 #5 — this is the case a status-only compare would miss)', () => {
  const result = mergeStatusByPathAcrossRefs([
    { 'backend/src/shared.ts': { status: 'M', blob: 'version-one' } },
    { 'backend/src/shared.ts': { status: 'M', blob: 'version-two' } },
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.conflictingPaths, ['backend/src/shared.ts']);
});

test('mergeStatusByPathAcrossRefs: two refs that both DELETE the same path trivially agree (both blobs are the zero hash)', () => {
  const result = mergeStatusByPathAcrossRefs([
    { 'backend/src/gone.ts': { status: 'D', blob: ZERO } },
    { 'backend/src/gone.ts': { status: 'D', blob: ZERO } },
  ]);
  assert.deepEqual(result, { ok: true, statusByPath: { 'backend/src/gone.ts': 'D' } });
});

test('mergeStatusByPathAcrossRefs: three refs, only one conflicting path is reported, not the whole set', () => {
  const result = mergeStatusByPathAcrossRefs([
    { 'backend/src/a.ts': { status: 'M', blob: 'a1' }, 'backend/src/x.ts': { status: 'D', blob: ZERO } },
    { 'backend/src/b.ts': { status: 'A', blob: 'b1' }, 'backend/src/x.ts': { status: 'D', blob: ZERO } },
    { 'backend/src/c.ts': { status: 'M', blob: 'c1' }, 'backend/src/x.ts': { status: 'M', blob: 'x1' } },
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.conflictingPaths, ['backend/src/x.ts']);
});

test('mergeStatusByPathAcrossRefs: no refs -> ok, empty map', () => {
  assert.deepEqual(mergeStatusByPathAcrossRefs([]), { ok: true, statusByPath: {} });
});

// ENG-1277 / Greptile round 5b: tsc/jest only ever see the checked-out working
// tree — a pushed ref that isn't HEAD can never actually be verified by them,
// even alone (no second ref required), even when it touches a path the
// checked-out ref doesn't touch at all.

test('findForeignBackendRefs: the checked-out ref (localSha === HEAD) is never flagged', () => {
  const refs = [{ localRef: 'refs/heads/main', localSha: 'head-sha' }];
  const perRefMaps = [{ 'backend/src/a.ts': { status: 'M', blob: 'x' } }];
  assert.deepEqual(findForeignBackendRefs(refs, perRefMaps, 'head-sha'), []);
});

test('findForeignBackendRefs: a SOLO non-checked-out ref touching backend/ is flagged — no second ref needed', () => {
  const refs = [{ localRef: 'refs/heads/branch-b', localSha: 'branch-b-sha' }];
  const perRefMaps = [{ 'backend/src/a.ts': { status: 'M', blob: 'x' } }];
  assert.deepEqual(findForeignBackendRefs(refs, perRefMaps, 'head-sha'), ['refs/heads/branch-b']);
});

test('findForeignBackendRefs: a non-checked-out ref touching only NON-backend paths is not flagged', () => {
  const refs = [{ localRef: 'refs/heads/branch-b', localSha: 'branch-b-sha' }];
  const perRefMaps = [{ 'README.md': { status: 'M', blob: 'x' } }];
  assert.deepEqual(findForeignBackendRefs(refs, perRefMaps, 'head-sha'), []);
});

test('findForeignBackendRefs: mixed push — checked-out ref ok, non-checked-out ref on a DISJOINT backend path flagged', () => {
  const refs = [
    { localRef: 'refs/heads/main', localSha: 'head-sha' },
    { localRef: 'refs/heads/branch-b', localSha: 'branch-b-sha' },
  ];
  const perRefMaps = [
    { 'backend/src/a.ts': { status: 'M', blob: 'x' } },
    { 'backend/src/b.ts': { status: 'A', blob: 'y' } },
  ];
  assert.deepEqual(findForeignBackendRefs(refs, perRefMaps, 'head-sha'), ['refs/heads/branch-b']);
});

test('findForeignBackendRefs: multiple non-checked-out refs are all flagged, not just the first', () => {
  const refs = [
    { localRef: 'refs/heads/branch-b', localSha: 'b-sha' },
    { localRef: 'refs/heads/branch-c', localSha: 'c-sha' },
  ];
  const perRefMaps = [
    { 'backend/src/b.ts': { status: 'M', blob: 'x' } },
    { 'backend/src/c.ts': { status: 'M', blob: 'y' } },
  ];
  assert.deepEqual(findForeignBackendRefs(refs, perRefMaps, 'head-sha'), ['refs/heads/branch-b', 'refs/heads/branch-c']);
});

test('findForeignBackendRefs: no refs -> empty', () => {
  assert.deepEqual(findForeignBackendRefs([], [], 'head-sha'), []);
});

// ENG-1277 / Greptile P1: "wrong base restores deleted source" — a deleted
// path's candidate bases must come ONLY from the ref(s) that actually
// reported it deleted, never from an unrelated ref's base in the same push.

test('basesForDeletedPaths: single ref, one deletion -> that ref\'s base only', () => {
  const perRefMaps = [{ 'backend/src/a.ts': { status: 'D', blob: ZERO } }];
  assert.deepEqual(basesForDeletedPaths(['base-1'], perRefMaps), { 'backend/src/a.ts': ['base-1'] });
});

test('basesForDeletedPaths: non-deletion statuses (A/M) are excluded entirely', () => {
  const perRefMaps = [{ 'backend/src/a.ts': { status: 'M', blob: 'x' }, 'backend/src/b.ts': { status: 'A', blob: 'y' } }];
  assert.deepEqual(basesForDeletedPaths(['base-1'], perRefMaps), {});
});

test('basesForDeletedPaths: an unrelated ref that never touches a path never contributes a base for it', () => {
  const perRefMaps = [
    { 'backend/src/a.ts': { status: 'D', blob: ZERO } },        // ref 0: deletes a.ts
    { 'README.md': { status: 'M', blob: 'z' } },                 // ref 1: docs-only, unrelated to a.ts
  ];
  assert.deepEqual(basesForDeletedPaths(['base-0', 'base-1'], perRefMaps), { 'backend/src/a.ts': ['base-0'] });
});

test('basesForDeletedPaths: two refs that both delete the same path contribute BOTH their bases', () => {
  const perRefMaps = [
    { 'backend/src/a.ts': { status: 'D', blob: ZERO } },
    { 'backend/src/a.ts': { status: 'D', blob: ZERO } },
  ];
  assert.deepEqual(basesForDeletedPaths(['base-0', 'base-1'], perRefMaps), { 'backend/src/a.ts': ['base-0', 'base-1'] });
});

test('basesForDeletedPaths: the same base appearing twice for one path is deduped', () => {
  const perRefMaps = [
    { 'backend/src/a.ts': { status: 'D', blob: ZERO } },
    { 'backend/src/a.ts': { status: 'D', blob: ZERO } },
  ];
  assert.deepEqual(basesForDeletedPaths(['shared-base', 'shared-base'], perRefMaps), { 'backend/src/a.ts': ['shared-base'] });
});

test('basesForDeletedPaths: no refs -> empty object', () => {
  assert.deepEqual(basesForDeletedPaths([], []), {});
});

// distinctBasesForDeletedPaths / pathsForBase: base-coherent discovery
// (ENG-1277 / Greptile "extra version pass mixes bases across paths" — the
// unit of one discovery pass must be "one base, every deleted path", never
// "one path, one of its versions", which can mix path A's content from base
// 1 with path B's content from base 2 in the same pass — a combination that
// existed in no real commit).

test('distinctBasesForDeletedPaths: single base, single path', () => {
  const basesForPath = { 'backend/src/a.ts': ['base-1'] };
  assert.deepEqual(distinctBasesForDeletedPaths(['src/a.ts'], basesForPath), ['base-1']);
});

test('distinctBasesForDeletedPaths: two paths sharing one base -> that base once', () => {
  const basesForPath = { 'backend/src/a.ts': ['base-1'], 'backend/src/b.ts': ['base-1'] };
  assert.deepEqual(distinctBasesForDeletedPaths(['src/a.ts', 'src/b.ts'], basesForPath), ['base-1']);
});

test('distinctBasesForDeletedPaths: two paths with genuinely different bases -> both, no duplicates', () => {
  const basesForPath = { 'backend/src/a.ts': ['base-1'], 'backend/src/b.ts': ['base-2'] };
  assert.deepEqual(distinctBasesForDeletedPaths(['src/a.ts', 'src/b.ts'], basesForPath), ['base-1', 'base-2']);
});

test('distinctBasesForDeletedPaths: a base wholly unrelated to any deletion never appears', () => {
  // basesForPath only ever contains bases that actually reported a deletion
  // (that's basesForDeletedPaths's job) — a docs-only ref's base in the same
  // multi-ref push simply never shows up here, so it costs no wasted pass.
  const basesForPath = { 'backend/src/a.ts': ['base-1'] };
  assert.deepEqual(distinctBasesForDeletedPaths(['src/a.ts'], basesForPath), ['base-1']);
});

test('distinctBasesForDeletedPaths: no deleted paths -> no bases', () => {
  assert.deepEqual(distinctBasesForDeletedPaths([], {}), []);
});

test('pathsForBase: a path this base reported deleted is recoverable', () => {
  const basesForPath = { 'backend/src/a.ts': ['base-1'] };
  assert.deepEqual(pathsForBase('base-1', ['src/a.ts'], basesForPath), { recoverable: ['src/a.ts'], absent: [] });
});

test('pathsForBase: a path this base never reported deleted is absent, not recoverable', () => {
  const basesForPath = { 'backend/src/a.ts': ['base-2'] };
  assert.deepEqual(pathsForBase('base-1', ['src/a.ts'], basesForPath), { recoverable: [], absent: ['src/a.ts'] });
});

test('pathsForBase: mixed paths split correctly for the same base pass — the core bug this fixes', () => {
  // path A existed on both base-1 and base-2 (deleted relative to both);
  // path B was only added after base-1 diverged, so only base-2's ref
  // reports it deleted. A pass for base-1 must recover A but leave B
  // absent — never fabricate B's content from base-2 in a base-1 pass.
  const basesForPath = { 'backend/src/a.ts': ['base-1', 'base-2'], 'backend/src/b.ts': ['base-2'] };
  assert.deepEqual(pathsForBase('base-1', ['src/a.ts', 'src/b.ts'], basesForPath), {
    recoverable: ['src/a.ts'],
    absent: ['src/b.ts'],
  });
  assert.deepEqual(pathsForBase('base-2', ['src/a.ts', 'src/b.ts'], basesForPath), {
    recoverable: ['src/a.ts', 'src/b.ts'],
    absent: [],
  });
});

test('pathsForBase: no candidate bases at all for a path -> always absent', () => {
  assert.deepEqual(pathsForBase('base-1', ['src/a.ts'], {}), { recoverable: [], absent: ['src/a.ts'] });
});

test('checkNodeVersion: CI major or newer passes', () => {
  assert.equal(REQUIRED_NODE_MAJOR, 22);
  for (const v of ['22.0.0', '22.23.3', '24.1.0']) assert.deepEqual(checkNodeVersion(v), { ok: true, major: Number(v.split('.')[0]), message: '' });
});

test('checkNodeVersion: an older node is refused with the instruction to switch', () => {
  const r = checkNodeVersion('18.19.1');
  assert.equal(r.ok, false);
  assert.equal(r.major, 18);
  assert.match(r.message, /v18\.19\.1/);
  assert.match(r.message, /nvm use 22/); // the fix is named
  assert.equal(checkNodeVersion('21.9.0').ok, false); // one short of the CI major
});

test('checkNodeVersion: an unreadable version fails closed, and the required major can be overridden', () => {
  for (const v of ['', undefined, null, 'x.y']) {
    const r = checkNodeVersion(v);
    assert.equal(r.ok, false);
    assert.equal(r.major, null);
    assert.match(r.message, /unknown version/);
  }
  assert.equal(checkNodeVersion('20.0.0', 20).ok, true);
});

const GB = 1024 ** 3;

test('jestWorkerCount: memory limits the workers on Atem (16 cores, 9.7 GB)', () => {
  assert.equal(jestWorkerCount({ cores: 16, totalBytes: 9.7 * GB, availableBytes: 6 * GB }), 3);
});

test('jestWorkerCount: fewer under a memory limit, as in a 4 GB background command on Atem', () => {
  assert.equal(jestWorkerCount({ cores: 16, totalBytes: 9.7 * GB, availableBytes: 3.98 * GB }), 2);
});

test('jestWorkerCount: with plenty of memory it is half the cores', () => {
  assert.equal(jestWorkerCount({ cores: 16, totalBytes: 64 * GB, availableBytes: 40 * GB }), 8);
  assert.equal(jestWorkerCount({ cores: 10, totalBytes: 16 * GB }), 5); // a Mac: no available figure
});

test('jestWorkerCount: never below one worker', () => {
  assert.equal(jestWorkerCount({ cores: 1, totalBytes: 64 * GB }), 1);
  assert.equal(jestWorkerCount({ cores: 16, totalBytes: 9.7 * GB, availableBytes: 0.5 * GB }), 1);
});
