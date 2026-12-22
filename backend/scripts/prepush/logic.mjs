// Pure decision logic for the pre-push hook (see ../ci-prepush.mjs, ENG-1277).
// No process I/O here — this module exists so the branching that decides what runs
// pre-push can be unit-tested without spawning git/tsc/jest. logic.test.mjs covers it.

export const ZERO = '0000000000000000000000000000000000000000';
/** The Node major CI runs (tests.yml `node-version: '22'`). Older Nodes make jest fail with errors that say nothing about the code (e.g. the ES-modules VM API). */
export const REQUIRED_NODE_MAJOR = 22;

/**
 * Whether `version` (e.g. process.versions.node) is new enough to trust a local tsc/jest result.
 * Returns { ok, major, message }; `message` is the instruction to print when not ok.
 */
export function checkNodeVersion(version, required = REQUIRED_NODE_MAJOR) {
  const major = Number.parseInt(String(version ?? '').split('.')[0], 10);
  if (Number.isInteger(major) && major >= required) return { ok: true, major, message: '' };
  const shown = Number.isInteger(major) ? `v${version}` : `an unknown version (${JSON.stringify(version)})`;
  return {
    ok: false,
    major: Number.isInteger(major) ? major : null,
    message: `this shell runs node ${shown}, but CI runs node ${required} and the checks here fail on older Nodes with errors that are not about your code. Put node ${required} on PATH (for example: nvm use ${required}) and push again.`,
  };
}

export const BACKEND_PREFIXES = ['backend/', '.github/workflows/tests.yml', '.github/scripts/eb-deploy.sh'];

/**
 * Parse one line of the "<local-ref> <local-sha> <remote-ref> <remote-sha>" stdin
 * git feeds a pre-push hook. Returns null for a delete (localSha === ZERO), a push to
 * anything but a branch (tags etc.), or a malformed/blank line. The remote ref decides:
 * git passes the local one as typed, so `git push origin HEAD` arrives as `HEAD` (ENG-3512).
 */
export function parsePushLine(line) {
  const parts = (line || '').trim().split(/\s+/);
  if (parts.length !== 4) return null;
  const [localRef, localSha, remoteRef, remoteSha] = parts;
  if (!localRef || !localSha || localSha === ZERO) return null;
  if (!remoteRef.startsWith('refs/heads/')) return null;
  return { localRef, localSha, remoteRef, remoteSha };
}

/** Does a repo-root-relative path count as a "backend changed" file for this hook? */
export function isBackendPath(filePath, prefixes = BACKEND_PREFIXES) {
  return prefixes.some((p) => filePath.startsWith(p));
}

/**
 * Parse `git diff --no-renames --raw --diff-filter=AMD <a>..<b>` output — lines of
 * the form `:<old-mode> <new-mode> <old-blob> <new-blob> <status><TAB>path` — into
 * a {path: {status, blob}} map. `blob` is the NEW blob's SHA (all-zeros for a
 * deletion, matching git's own convention — two refs that both delete the same
 * path trivially produce the same all-zero blob, so they correctly never conflict
 * without any special-casing). This is the single source of truth for "is this
 * path part of the push, as what kind of change, and resulting in what content"
 * (Greptile P1 #3 and #5, ENG-1277 pre-push hook):
 *   - #3: the caller previously asked the FILESYSTEM (`existsSync`) whether a path
 *     was deleted, which answers a different question than whether the pushed
 *     COMMIT deletes it — an uncommitted file sitting at the same path made
 *     `existsSync` say "still exists" for a path git says is gone.
 *   - #5: a plain status letter (`M`) is not enough to tell whether two refs that
 *     both "modify" the same path actually agree — they could produce entirely
 *     different content while both showing `M`. The blob hash is git's own
 *     content-addressed proof of exactly what a ref leaves at that path; two refs
 *     agree on a path if and only if they produce the same blob there.
 * `--no-renames` guarantees every line is a plain single-path record (a rename
 * becomes an independent D + A rather than one R entry spanning two paths), so
 * parsing never special-cases a two-path line — treating a rename's old path as
 * deleted and its new path as added is exactly the semantics this hook wants.
 */
export function parseDiffRaw(output) {
  const result = {};
  for (const line of (output || '').split('\n')) {
    if (!line || line[0] !== ':') continue;
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const meta = line.slice(1, tab).trim().split(/\s+/);
    if (meta.length < 5) continue;
    const [, , , newBlob, status] = meta;
    result[line.slice(tab + 1)] = { status: status[0], blob: newBlob };
  }
  return result;
}

/**
 * Merge the per-ref {path: {status, blob}} maps from `changedFilesForRefs` (one
 * map per pushed ref — a single `git push` can push several refs at once) into a
 * single {path: status} map, detecting when the SAME path resolves to a DIFFERENT
 * status OR a DIFFERENT resulting blob across different refs (Greptile P1 #4 and
 * #5, ENG-1277 pre-push hook). This hook verifies against ONE shared working
 * tree — it cannot check two different versions of the same path at once — so a
 * plain last-write-wins merge (the original `Object.assign`) would silently apply
 * whichever ref happened to be processed last to BOTH refs' verification: failing
 * a valid push because a path one ref modified looks deleted per the other ref,
 * discovering related tests from stale content instead of the actually-changed
 * content, or — the narrower #5 case — accepting two refs that both show `M` on a
 * path while actually producing different content, since a status-only compare
 * can't tell those apart. Comparing the blob hash closes that gap: two refs that
 * genuinely agree on a path always produce the identical blob for it. Returns
 * `{ok:false, conflictingPaths}` rather than guessing, so the caller can fail loud
 * instead of silently picking a version.
 */
export function mergeStatusByPathAcrossRefs(perRefMaps) {
  const seenByPath = {};
  for (const map of perRefMaps) {
    for (const [p, entry] of Object.entries(map)) {
      (seenByPath[p] ??= new Map()).set(`${entry.status}:${entry.blob}`, entry.status);
    }
  }
  const conflictingPaths = Object.keys(seenByPath).filter((p) => seenByPath[p].size > 1);
  if (conflictingPaths.length) return { ok: false, conflictingPaths };
  const statusByPath = {};
  for (const p of Object.keys(seenByPath)) statusByPath[p] = [...seenByPath[p].values()][0];
  return { ok: true, statusByPath };
}

/**
 * For each path some ref reports Deleted, record ONLY the base(s) of the
 * ref(s) that actually reported that deletion (Greptile P1, ENG-1277 pre-push
 * hook: "wrong base restores deleted source"). `materializeDeletedForDiscovery`
 * previously tried every base from the WHOLE push (a flat Set, one entry per
 * pushed ref) for every deleted path, in Set-iteration order, and took the
 * first `git show <base>:<path>` that succeeded. In a multi-ref push where a
 * ref unrelated to a given deletion (e.g. a docs-only ref) happens to have
 * its OWN base resolve to a totally different commit that coincidentally also
 * has a file at that same path, that unrelated base could be tried first and
 * "win" — recovering the wrong historical content and making
 * `--findRelatedTests` resolve the wrong import graph, potentially missing
 * suites that actually cover the real deletion. Scoping candidate bases to
 * only the refs that actually deleted a given path closes that gap.
 */
export function basesForDeletedPaths(refBases, perRefMaps) {
  const result = {};
  perRefMaps.forEach((map, i) => {
    for (const [p, entry] of Object.entries(map)) {
      if (entry.status === 'D') {
        (result[p] ??= []).push(refBases[i]);
      }
    }
  });
  for (const p of Object.keys(result)) result[p] = [...new Set(result[p])];
  return result;
}

/**
 * The distinct set of bases a coherent-snapshot discovery pass must run
 * against — every base that reported AT LEAST ONE of the given deleted
 * paths deleted (Greptile, ENG-1277 pre-push hook: "extra version pass
 * mixes bases across paths"). A multi-ref push (`git push origin HEAD:a
 * HEAD:b`) can resolve `a` and `b` to different bases; since every deleted
 * path shares the SAME local commit across refs, the only real per-ref
 * divergence is which base recovers a given path's pre-deletion content —
 * so the unit of one discovery pass must be "one base, every deleted path",
 * never "one path, one of its versions" (the old shape, which could mix
 * path A's content from base 1 with path B's content from base 2 in the
 * same pass — a combination that existed in no real commit). See
 * `pathsForBase`'s doc comment for how a single pass decides, per path,
 * whether this base can recover it. Restricted to only the bases that are
 * actually a candidate for one of `deletedRelPaths` (not every base in the
 * push) so a base wholly unrelated to any deletion (e.g. a docs-only ref's
 * base in the same multi-ref push) never costs a wasted pass.
 */
export function distinctBasesForDeletedPaths(deletedRelPaths, basesForPath) {
  const fullPaths = deletedRelPaths.map((relPath) => `backend/${relPath}`);
  return [...new Set(fullPaths.flatMap((fp) => basesForPath[fp] || []))];
}

/**
 * For ONE base and a list of deleted paths, split them into `recoverable`
 * (this base's ref reported the path deleted, so `git show base:path`
 * should succeed with real pre-deletion content) and `absent` (this base
 * never reported it deleted — predates its addition there, or simply
 * irrelevant to that ref — so a coherent snapshot at this base has no
 * content for it and the caller must leave/make it absent, never carry
 * over stale content a DIFFERENT base's pass wrote). See
 * `distinctBasesForDeletedPaths`'s doc comment for the full story. Pure —
 * the actual `git show` I/O and file writes stay in ci-prepush.mjs.
 */
export function pathsForBase(base, deletedRelPaths, basesForPath) {
  const recoverable = [];
  const absent = [];
  for (const relPath of deletedRelPaths) {
    const candidateBases = basesForPath[`backend/${relPath}`] || [];
    (candidateBases.includes(base) ? recoverable : absent).push(relPath);
  }
  return { recoverable, absent };
}

/**
 * Identify pushed refs that are NOT the currently checked-out HEAD but still
 * touch a backend path (Greptile finding, ENG-1277 pre-push hook, round 5b,
 * ci-prepush.mjs:88-90). tsc/jest in this hook always run against the CURRENT
 * WORKING TREE on disk, which reflects only whatever branch is actually
 * checked out — `git diff` can compute a ref's changes without checking it
 * out, but tsc/jest cannot verify content they never see. A single
 * `git push origin branch-B` while sitting on a different branch is enough to
 * hit this (no second ref needed): branch-B's diff is computed correctly, but
 * whatever tsc/jest actually read at each of branch-B's changed paths is
 * whatever the CHECKED-OUT branch has there instead — a different version of
 * the same path, or nothing at all if the path doesn't exist on the checked-
 * out branch. The hook cannot safely verify a ref it cannot check out, so it
 * refuses rather than silently passing on the wrong tree.
 */
export function findForeignBackendRefs(refs, perRefMaps, currentHeadSha, prefixes = BACKEND_PREFIXES) {
  return refs
    .filter((r, i) => r.localSha !== currentHeadSha && Object.keys(perRefMaps[i] || {}).some((p) => isBackendPath(p, prefixes)))
    .map((r) => r.localRef);
}

/**
 * Decide the base SHA to diff a ref against.
 *   - A known remote SHA (already on the remote, commitExists(remoteSha) true) diffs from itself,
 *     unless the push takes in newer main. Then the base is the merge-base with origin/main, so the
 *     files main changed do not count and all of the branch's own changes are tested again (ENG-3541).
 *   - A new branch (remoteSha === ZERO) or an unknown/unreachable remote SHA (force-pushed history,
 *     a shallow clone that never fetched it) falls back to the merge-base with origin/main.
 *   - If even that fails (e.g. no shared history — degenerate/test repo), diffs against the parent
 *     of the local SHA so the hook still runs on *something* rather than throwing.
 * `commitExists` / `mergeBase` / `parentOf` are injected so this is testable without real git.
 */
export function resolveBaseSha({ remoteSha, localSha }, { commitExists, mergeBase, parentOf }) {
  const mb = mergeBase('origin/main', localSha);
  if (remoteSha && remoteSha !== ZERO && commitExists(remoteSha)) {
    const takesInMain = mb && mergeBase(mb, remoteSha) !== mb;
    return takesInMain ? mb : remoteSha;
  }
  if (mb) return mb;
  return parentOf(localSha);
}

/**
 * Split changed backend files into: test files (already .test.ts under __tests__) and
 * non-test source files (candidates for --findRelatedTests).
 */
export function classifyChangedFiles(backendFiles) {
  const srcChanged = backendFiles.filter((f) => f.startsWith('backend/src/') && f.endsWith('.ts'));
  const testChanged = srcChanged.filter((f) => /__tests__\/.*\.test\.ts$/.test(f));
  const nonTestChanged = srcChanged.filter((f) => !/__tests__\//.test(f));
  return { srcChanged, testChanged, nonTestChanged };
}

/**
 * Pick the jest suites to run pre-push: directly changed .test.ts files, plus
 * findRelatedTests(changed src) UNLESS the related set exceeds `cap` (a hub file like
 * agentModeService.ts relates roughly half the suite — see ENG-129, the autofix runner hit the
 * same wall and dropped findRelatedTests for the same reason). Above the cap, fall back to
 * suites whose basename matches one of the changed files' stems (services/fooService.ts names
 * fooService.test.ts), which is where a broken change shows up first, and report the cap hit so
 * the caller can log it — CI still runs the full suite on the ready-flip regardless.
 */
export function selectJestSuites({ testChanged, relatedSuites, nonTestChanged, cap }) {
  const suites = new Set(testChanged);
  if (!nonTestChanged.length || !relatedSuites) return { suites: [...suites], capped: false, namedMatched: [] };
  if (relatedSuites.length <= cap) {
    relatedSuites.forEach((s) => suites.add(s));
    return { suites: [...suites], capped: false, namedMatched: [] };
  }
  const stems = nonTestChanged.map((f) => basenameNoExt(f).toLowerCase());
  const namedMatched = relatedSuites.filter((s) => {
    const b = basenameOf(s).toLowerCase();
    return stems.some((st) => b.startsWith(`${st}.`) || b.startsWith(`${st}-`) || b === `${st}.test.ts`);
  });
  namedMatched.forEach((s) => suites.add(s));
  return { suites: [...suites], capped: true, namedMatched };
}

/**
 * Classify the result of `jest --listTests --findRelatedTests <files>` (a spawnSync
 * result shape: {error, status, stdout}). Distinguishes "genuinely nothing related"
 * (exit 0, possibly empty stdout — verified live: jest exits 0 even for a file with
 * zero related tests) from "jest could not answer" (non-zero exit, or a timeout
 * surfaced as `error.code === 'ETIMEDOUT'`), which must fail loud rather than be
 * silently read as an empty — and therefore trivially safe — related set (Greptile
 * review on ENG-1277's pre-push hook PR: a failed/timed-out discovery previously fell
 * through to "empty successful output", one of two reported verification bypasses).
 */
export function evaluateListTestsResult({ error, status, stdout }) {
  if (error && error.code === 'ETIMEDOUT') {
    return { ok: false, reason: 'timeout' };
  }
  if (status !== 0) {
    return { ok: false, reason: 'nonzero-exit', status };
  }
  const suites = (stdout || '').split('\n').filter((l) => l.endsWith('.test.ts'));
  return { ok: true, suites };
}

/** A jest worker on this backend can grow to about 1.55 GB (measured on Atem, ENG-3547). */
const JEST_WORKER_BYTES = 1.6 * 1024 ** 3;

/**
 * How many jest workers fit here: half the cores, as before, but never more than fit in half of the
 * machine's memory or in the memory this process may still use. Atem has 16 cores and 9.7 GB, and its
 * agents' background commands may use only 4 GB. Half the cores started 8 workers there; the kernel
 * killed some of them, which failed the push although no test had failed (ENG-3547).
 *
 * `availableBytes` is optional: on macOS the figure leaves out memory the system can reclaim, so it is
 * far too low to use.
 */
export function jestWorkerCount({ cores, totalBytes, availableBytes = Infinity }) {
  const byCores = Math.floor(cores / 2);
  const byMemory = Math.floor(Math.min(totalBytes / 2, availableBytes) / JEST_WORKER_BYTES);
  return Math.max(1, Math.min(byCores, byMemory));
}

function basenameOf(p) {
  const i = p.lastIndexOf('/');
  return i === -1 ? p : p.slice(i + 1);
}
function basenameNoExt(p) {
  const b = basenameOf(p);
  return b.endsWith('.ts') ? b.slice(0, -3) : b;
}
