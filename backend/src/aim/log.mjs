// The event log: JSON lines, append only, in the folder the config names.
// append() never waits for the disk: it queues the line and returns. A full disk, a missing
// folder or a full queue loses rows (counted in stats), never the host app's request.
import { createHash, randomBytes } from 'node:crypto';
import nodeFs from 'node:fs';
import path from 'node:path';

const NAME = /^events-(\d{6})\.jsonl$/;
/** The sender reads a file in pieces of this size, so a run that needs a few rows does not read a whole file. */
const CHUNK = 64 * 1024;
/** A file's id is made from its first line, at most this many bytes of it. */
const HEAD_BYTES = 4096;
/** The id of a file: the length and a hash of its first line (FR-054 follow-up). Every row has its own event id, so a
 *  file made again starts with another line. The bytes of a whole first line never change, but forget blanks lines. */
const idOf = (line) => { const head = line.subarray(0, HEAD_BYTES); return `${head.length}:${createHash('sha256').update(head).digest('hex').slice(0, 16)}`; };
/** True when a file is still the one the cursor named: the same first line, or that line blanked by forget (spaces of the same length). */
const sameFile = (saved, look) => typeof saved === 'string' && !!look.id
  && (saved === look.id || (look.blank && saved.split(':')[0] === String(look.length)));
/** The id of the last line read in a file (the cursor's `ends`): the length and a hash of its last bytes, at most
 *  HEAD_BYTES. A blanked first line only matches by its length, so a file made again whose first line forget blanked
 *  could pass for the old one (SENIOR-598 LOW-1). Then this second line must match too, or the file is read from its start. */
const tailOf = (line) => idOf(line.subarray(Math.max(0, line.length - HEAD_BYTES)));
const isBlank = (line) => line.length > 0 && line.every((b) => b === 32);
/** An `ends` entry: where the last line read that is not blank ends (the byte after its newline), and its tailOf.
 *  A blank or empty line is never kept: it proves nothing, and checking one would send its file again on every run
 *  (PRR-603 MEDIUM-1). Anything else in `ends` counts as no entry. */
const ANCHOR = /^(\d{1,15}):(\d{1,4}:[0-9a-f]{16})$/;
const anchorOf = (at, line) => `${at}:${tailOf(line)}`;
const readAnchor = (s) => { const m = typeof s === 'string' ? ANCHOR.exec(s) : null; return m && Number(m[1]) > 0 ? { at: Number(m[1]), id: m[2] } : null; };
/** forget reads a file again at most this many times when it changed between the read and the writes. */
const FORGET_TRIES = 3;
/** Thrown by forget after FORGET_TRIES; `code` lets the forget command say why in its own line. */
const KEPT_CHANGING = 'The log file kept changing while rows were being removed. Run the same command again.';
/** Thrown by forget (code ELINK) when a log file that holds the account's rows is a link: it is never written through. */
export const LINKED = 'A log file links to a file outside the log folder, so forget left it unchanged.';
/** Thrown by forget (code EBUSY) when it blanked rows while a send held the lock: that send may save an older cursor. */
export const SEND_RUNNING = 'A send is still running, so forget did not finish. Wait a minute, then run the same command again.';
/** Thrown by forget (code ELOCK) when the send lock cannot be made at all. */
export const LOCK_FAILED = 'Could not lock the log files to forget safely. Try again in a minute.';
const linked = () => Object.assign(new Error(LINKED), { code: 'ELINK' });
const gone = (err) => !!err && err.code === 'ENOENT';         // deleted (retention): its rows went with it
/** A regular file with one link: the only kind of events file the log reads or writes (SEC-603 LOW-2, PRR-606 MEDIUM-1). */
const plainFile = (st) => st.isFile() && Number(st.nlink) === 1;
const sameNode = (a, b) => a.dev === b.dev && a.ino === b.ino;
/** [start, length] of each line of one account in a file's bytes. */
const spotsOf = (buf, accountRef) => {
  const spots = [];
  for (let pos = 0; pos < buf.length;) {
    let end = buf.indexOf(10, pos);
    if (end < 0) end = buf.length;
    let obj = null;
    try { obj = JSON.parse(buf.toString('utf8', pos, end)); } catch { /* blank or broken line */ }
    if (obj && obj.e && obj.e.account_ref === accountRef) spots.push([pos, end - pos]);
    pos = end + 1;
  }
  return spots;
};
/** A send lock older than this was left by a process that stopped while sending. One send takes about a minute. */
export const LOCK_STALE_MS = 15 * 60 * 1000;
const fileName = (n) => `events-${String(n).padStart(6, '0')}.jsonl`;

/** In a test run of the host app the kit writes to a folder of its own inside the log folder (SENIOR-581 L3). No sender
 *  reads it, so a later send from the log folder never sends test rows. forget blanks rows there too (SENIOR-574 M1). */
export const TEST_RUN_FOLDER = 'test-run';
export const testRunDir = (dir) => path.join(dir, TEST_RUN_FOLDER);
/** The log folder. AIM_LOG_DIR in the environment wins over log_dir in the config, so a server whose own folder is
 *  wiped on each deploy can keep its log on a disk that lasts. Only a plain folder name is taken: not empty, no
 *  control characters, not the top of a disk. Anything else is not used, and log_dir (or ./aim-log) is used instead.
 *  The log writes only its own file names inside this one folder (events-NNNNNN.jsonl, cursor.json, *.mark, send.lock),
 *  and, in a test run of the host app, in its test-run folder (testRunDir). */
export function logDir(config = {}, env = process.env) {
  const own = env && typeof env.AIM_LOG_DIR === 'string' ? env.AIM_LOG_DIR.trim() : '';
  if (own && own.length <= 1024 && !/[\x00-\x1f\x7f]/.test(own)) {
    const full = path.resolve(own);
    if (path.parse(full).root !== full) return full;
  }
  return config && typeof config.log_dir === 'string' && config.log_dir ? config.log_dir : './aim-log';
}

export function createLog({ dir, fs = nodeFs, maxBytes = 5_000_000, maxFiles = 20, maxQueue = 1000 } = {}) {
  const p = fs.promises;
  const stats = { written: 0, dropped: 0, errors: 0, bad_lines: 0 };
  const at = (name) => path.join(dir, name);
  let queue = [], busy = null, n = 0, size = 0, ready = false;
  let linkedNow = new Set();                     // the events files the last read() skipped because they are links

  const numbers = async () => (await p.readdir(dir)).map((f) => NAME.exec(f)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);

  /** The newest file and its real size, read again before each batch: another process on this folder (copies of a
   *  function, a cluster, containers on one volume) may have started a newer file. Rows added to an older file would
   *  sit behind the sender's cursor and never be sent, so each batch goes to the newest file. */
  async function open() {
    if (!ready) { await p.mkdir(dir, { recursive: true }); ready = true; }
    const all = await numbers();
    n = all.length ? all[all.length - 1] : 1;
    size = await p.lstat(at(fileName(n))).then((s) => s.size, () => 0); // a link's own size: it is never written (addTo)
  }

  /** Starts the next file; the oldest files past maxFiles are deleted (retention). */
  async function rotate() {
    n += 1; size = 0;
    const all = await numbers();
    for (const old of all.slice(0, Math.max(0, all.length + 1 - maxFiles))) await p.unlink(at(fileName(old))).catch(() => {});
  }

  /** SEC-612 MEDIUM: rows are added to an events file only when it is a plain file with one link, or not there yet:
   *  never through a link to a file elsewhere. Refused, the batch counts as lost (stats), as a full disk does, and the
   *  file it links to is left unchanged.
   *  SENIOR-612 MEDIUM: the file is opened first (O_NOFOLLOW, where the system has it), and the open file itself is then
   *  looked at before a byte is written: a plain file with one link (a hard link put in its place has two), the same file
   *  the path named before the open (when it was there), and the same file the path names now (a link put in its place
   *  where O_NOFOLLOW is missing, as on Windows, is a file of its own, not the one opened). The rows are written through
   *  that open file only, so a link put in its place after these checks gets nothing.
   *  Scope (SEC-612 MEDIUM): these checks cover the file entry only. They do not pin the log folder itself, so a folder
   *  that is replaced by a link to another folder is outside what they guard; the folder is the app's own, made by the
   *  install, and anyone who can replace it can already write to the app. Reading an events file (a first line, a last
   *  line, the rows) follows the same checks, through the same open file. */
  async function addTo(file, text) {
    const c = nodeFs.constants;
    const before = await p.lstat(file, { bigint: true }).catch((e) => { if (gone(e)) return null; throw e; });
    if (before && !plainFile(before)) throw linked();
    const h = await p.open(file, c.O_WRONLY | c.O_APPEND | c.O_CREAT | (c.O_NOFOLLOW || 0), 0o644);
    try {
      const st = await h.stat({ bigint: true });
      const now = await p.lstat(file, { bigint: true });
      if (!plainFile(st) || !plainFile(now) || !sameNode(st, now) || (before && !sameNode(st, before))) throw linked();
      await p.appendFile(h, text);
    } finally { await h.close().catch(() => {}); }
  }

  async function drain() {
    try {
      while (queue.length) {
        const lines = queue; queue = [];
        try {
          await open();
          const text = lines.join('');
          const bytes = Buffer.byteLength(text);
          if (size > 0 && size + bytes > maxBytes) await rotate();
          await addTo(at(fileName(n)), text);
          size += bytes; stats.written += lines.length;
        } catch { stats.errors += 1; stats.dropped += lines.length; }
      }
    } finally { busy = null; }
  }

  /** Queues one line. Returns false when the line was not taken. Never throws. */
  function append(obj) {
    try {
      if (queue.length >= maxQueue) { stats.dropped += 1; return false; }
      queue.push(`${JSON.stringify(obj)}\n`);
      if (!busy) busy = drain();
      return true;
    } catch { stats.errors += 1; return false; }
  }

  const flush = async () => { while (busy) await busy; };

  /** Rows after the cursor, oldest first, at most `max`. Each has `next`: the cursor just past it.
   *  The cursor says how far each file still in the folder was read (`files`), not only the newest one (FR-054). A
   *  process on this folder chooses the newest file and then adds its rows; between the two, another process may start
   *  a newer file and a send may move on to it (a copy of a function frozen after its response, a slow disk, a line
   *  that reaches the disk in two parts). Those rows land in an older file and are read on the next run, once.
   *  `n` and `offset` (the newest file read, and how far) stay, so a kit before this one reads the cursor as before.
   *  A cursor with no `files` (from such a kit) counts the files before `n` as read to their end.
   *  `ids` names each file by its first line (idOf). A file whose first line is not the one the cursor names was made
   *  again (deleted by retention, then written by a process that had chosen it): it is read from its start, however
   *  long it is now. A cursor with no id for a file (from a kit before this one) uses the older rule: a file now
   *  shorter than the cursor says was made again. A file that cannot be looked at now (a busy disk, a file in use)
   *  keeps what the cursor says and waits for the next run. A broken cursor errs toward sending rows again, never
   *  toward skipping them: the platform stores each row once. Each file is read in pieces (CHUNK), and reading stops
   *  once `max` rows are found.
   *  `ends` names, in each file, the last line read that is not blank, and where it ends (readAnchor). When a file's
   *  first line is blank (forget blanked it, now or before it was read), that line must still end there, whole, the
   *  same and not blanked; if not, the file is read from its start, which sets a new one.
   *  Only plain files with one link are read (plainFile), both when looked at and through the handle that reads: the
   *  files forget never writes. Anything else waits like a file in use, so a row forget could not blank is never sent
   *  after a forget (PRR-606 MEDIUM-1). */
  async function read(cursor, max = 1000) {
    const all = await numbers().catch(() => []);
    const plain = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
    const from = plain(cursor) && Number.isInteger(cursor.n) ? cursor : { n: 0, offset: 0 };
    const known = plain(from.files) ? from.files : null;
    const named = plain(from.ids) ? from.ids : null;
    const edges = plain(from.ends) ? from.ends : null;
    const done = {};                              // file number -> bytes read, for every file still in the folder
    const ids = {};                               // file number -> its first line's id, when it has a whole one
    const ends = {};                              // file number -> the id of the last line read in it (tailOf)
    const sizes = {};
    const wait = new Set();                       // files that could not be looked at: they keep the cursor's offset
    const kinds = {};                             // file number -> what lstat saw (a plain file)
    const links = new Set();                      // files skipped because they are links (linkedFiles)
    linkedNow = links;
    for (const k of all) {
      const was = known ? known[k] : k === from.n ? from.offset : k < from.n ? 'end' : 0;
      const saved = named && Object.hasOwn(named, k) ? named[k] : undefined;
      const edge = edges && Object.hasOwn(edges, k) ? readAnchor(edges[k]) : null;
      const full = at(fileName(k));
      let look = null, offset = 0, ok = false, end = null;
      try {
        const kind = await p.lstat(full, { bigint: true });
        if (!plainFile(kind)) { links.add(k); throw linked(); }                // a link: never read, like forget never writes it
        kinds[k] = kind;
        look = await lookAt(full, kind);
        offset = was === 'end' ? look.size : was;
        ok = Number.isSafeInteger(offset) && offset > 0 && offset <= look.size; // shorter than read: made again
        if (ok && saved !== undefined) ok = sameFile(saved, look);              // another first line: made again
        const fits = !!edge && edge.at <= offset;                               // an anchor inside the part read
        if (ok && saved !== undefined && (saved !== look.id || look.blank)) { // a blank first line proves nothing alone,
          ok = fits && (await tailAt(full, edge.at, kind)) === edge.id;         // so the last line read that was not blank
          if (ok) end = edge;                                                  // must still be where it ended, the same
        } else if (ok) {                                                       // the same first line: the file is the same
          const kept = fits && (await tailAt(full, edge.at, kind)) === edge.id; // an anchor forget blanked is dropped (SEC-603 LOW-1)
          const id = kept ? null : await tailAt(full, offset, kind);            // a cursor without one gains it (upgrade)
          end = kept ? edge : id ? { at: offset, id } : null;
        }
      } catch { look = null; /* looked at again on the next run */ }
      if (!look) {
        wait.add(k);
        done[k] = Number.isSafeInteger(was) && was > 0 ? was : 0;
        if (typeof saved === 'string') ids[k] = saved;
        if (edge) ends[k] = `${edge.at}:${edge.id}`;
        continue;
      }
      sizes[k] = look.size;
      if (look.id) ids[k] = look.id;
      done[k] = ok ? offset : 0;
      if (ok && end) ends[k] = `${end.at}:${end.id}`;
    }
    let top = Math.max(0, from.n), topOffset = done[top] !== undefined ? done[top] : Number.isSafeInteger(from.offset) ? from.offset : 0;
    const rows = [];
    for (const k of all) {
      if (wait.has(k) || done[k] >= sizes[k]) continue; // nothing new in this file, or it waits for the next run
      let h = null;
      try {
        h = await p.open(at(fileName(k)), 'r');
        const st = await h.stat({ bigint: true });
        if (!plainFile(st) || !sameNode(st, kinds[k])) { if (!plainFile(st)) links.add(k); continue; } // swapped for a link since: read on the next run
        let pos = done[k], rest = Buffer.alloc(0);       // pos: the start of `rest` in the file
        for (;;) {
          const chunk = Buffer.alloc(CHUNK);
          const { bytesRead } = await h.read(chunk, 0, CHUNK, pos + rest.length);
          if (!bytesRead) break;                         // a half-written last line waits for the next run
          rest = rest.length ? Buffer.concat([rest, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
          let cut = 0;
          for (;;) {
            const end = rest.indexOf(10, cut);
            if (end < 0) break;
            if (pos === 0 && cut === 0 && !ids[k]) ids[k] = idOf(rest.subarray(0, end)); // the first line came while reading
            const text = rest.toString('utf8', cut, end).trim();
            const piece = rest.subarray(cut, end);
            cut = end + 1;
            done[k] = pos + cut;
            if (piece.length && !isBlank(piece)) ends[k] = anchorOf(done[k], piece); // blank lines are never an anchor
            if (k >= top) { top = k; topOffset = done[k]; }
            if (!text) continue;
            let obj = null;
            try { obj = JSON.parse(text); } catch { stats.bad_lines += 1; }
            if (obj && obj.e && typeof obj.e === 'object') rows.push({ obj, next: { n: top, offset: topOffset, files: { ...done }, ids: { ...ids }, ends: { ...ends } } });
            if (rows.length >= max) return rows;
          }
          pos += cut; rest = rest.subarray(cut);
        }
      } catch { /* the rest of this file is read on the next run */ } finally { if (h) await h.close().catch(() => {}); }
    }
    return rows;
  }

  /** Opens an events file to read it, only when it is a plain file with one link (SEC-612 MEDIUM, as addTo does for the
   *  writing): the open file itself is looked at before a byte is read from it: a plain file with one link, the same file
   *  the path named before the open (`seen`, or looked at here), and the same file the path names now. A link put in its
   *  place gives no bytes: it throws, and the file waits for the next run like a file in use. Returns { h, st }. */
  async function openPlain(file, seen) {
    const c = nodeFs.constants;
    const before = seen || await p.lstat(file, { bigint: true });
    if (!plainFile(before)) throw linked();
    const h = await p.open(file, c.O_RDONLY | (c.O_NOFOLLOW || 0));
    try {
      const st = await h.stat({ bigint: true });
      const now = await p.lstat(file, { bigint: true });
      if (!plainFile(st) || !plainFile(now) || !sameNode(st, now) || !sameNode(st, before)) throw linked();
      return { h, st };
    } catch (err) { await h.close().catch(() => {}); throw err; }
  }

  /** A file's size and the id of its first line (null while that line is not whole yet), read through a checked handle. */
  async function lookAt(file, seen) {
    const { h, st } = await openPlain(file, seen);
    try {
      const size = Number(st.size);
      if (!size) return { size, id: null, blank: false, length: 0 };
      const buf = Buffer.alloc(Math.min(size, HEAD_BYTES));
      let got = 0;
      while (got < buf.length) {
        const { bytesRead } = await h.read(buf, got, buf.length - got, got);
        if (!bytesRead) break;
        got += bytesRead;
      }
      const end = buf.subarray(0, got).indexOf(10);
      if (end < 0 && got < HEAD_BYTES) return { size, id: null, blank: false, length: 0 };
      const head = buf.subarray(0, end < 0 ? got : end);
      return { size, id: idOf(head), blank: isBlank(head), length: head.length };
    } finally { await h.close().catch(() => {}); }
  }

  /** The id (tailOf) of the line that ends just before `offset`, or null when no whole line ends there or that line is
   *  blank: a blank line proves nothing, so the file is then read from its start. */
  async function tailAt(file, offset, seen) {
    const want = Math.min(offset, HEAD_BYTES + 1);   // the line's last bytes and its newline
    const { h } = await openPlain(file, seen);
    try {
      const buf = Buffer.alloc(want);
      let got = 0;
      while (got < want) {
        const { bytesRead } = await h.read(buf, got, want - got, offset - want + got);
        if (!bytesRead) break;
        got += bytesRead;
      }
      if (got < want || buf[want - 1] !== 10) return null;
      const body = buf.subarray(0, want - 1);
      const line = body.subarray(body.lastIndexOf(10) + 1);
      return line.length && !isBlank(line) ? tailOf(line) : null;
    } finally { await h.close().catch(() => {}); }
  }

  /** cursor.json is read only when it is a plain file with one link, and only through a handle that is still that
   *  file (SEC-612 MEDIUM): a link there could name a file outside the log folder and so choose which rows a send
   *  reads. Anything else counts as no cursor, like a broken one: the rows are read from their start (the platform
   *  stores each row once), and saveState then puts a plain file in its place. */
  async function loadState() {
    let h = null;
    try {
      const seen = await p.lstat(at('cursor.json'), { bigint: true });
      if (!plainFile(seen)) return {};
      h = await p.open(at('cursor.json'), 'r');
      const now = await h.stat({ bigint: true });
      if (!plainFile(now) || !sameNode(now, seen)) return {};
      return JSON.parse(await h.readFile('utf8')) || {};
    } catch { return {}; } finally { if (h) await h.close().catch(() => {}); }
  }
  /** Written to a second file first, then renamed, so a crash never leaves half a cursor. That file is made new each
   *  time ('wx': it fails if the name is there again, a link too), so a link put in its place is never written
   *  through (SEC-606 M1). The rename puts the file itself in place of cursor.json, never writing through a link there. */
  async function saveState(state) {
    await p.mkdir(dir, { recursive: true });
    await p.unlink(at('cursor.json.tmp')).catch((err) => { if (!gone(err)) throw err; });
    await p.writeFile(at('cursor.json.tmp'), JSON.stringify(state), { flag: 'wx' });
    await p.rename(at('cursor.json.tmp'), at('cursor.json'));
  }

  /** Blanks every line of one account in the local log and in its test-run folder (SENIOR-574 M1: rows written in a
   *  test run of the host app sit there). Offsets stay valid. Returns the count. Each line is blanked where it is, in
   *  the file itself: the file is never cut short or written again whole, so a sender reading it at the same time
   *  never sees it shorter (SENIOR-595 LOW-5), and rows another process adds meanwhile are kept.
   *  Retention may delete a file and a writer make it again between the read and the writes (QA-598 LOW-A). So each
   *  line is read again through the very handle that writes, with the bytes on both sides of it; only a line that is
   *  still there, the same, is blanked. If one is not, the file is read again (FORGET_TRIES times at most, then forget
   *  throws and nothing more is changed in that file). A write never lands on another row.
   *  A file or folder that is gone (retention deleted it) counts as done. Any other error in one file does not stop the
   *  others: they are all done, then forget throws the first error, so it never reports success for a file it skipped.
   *  Only plain files are touched: an events file or test-run folder that is a link (or anything else), or a file with
   *  a second hard link, is never written through, so forget never writes outside the log folder (SEC-603 LOW-2). Such
   *  a file that holds rows of the account is not skipped in silence: forget then fails (ELINK), as the rows are still
   *  on this computer (PRR-606 MEDIUM-1); a send does not read them either (read). The test-run folder is checked
   *  again after it is listed and before each write, so one swapped for a link meanwhile also fails forget (SEC-606
   *  L1). The log folder itself is the one the operator chose.
   *  The cursor then keeps no hash of a line forget blanked (SEC-603 LOW-1, scrubCursor). */
  async function forget(accountRef) {
    await flush();
    let count = 0, failed = null;
    for (const folder of [dir, testRunDir(dir)]) {
      let files = [], inPlace = async () => true;
      try {
        if (folder !== dir) {
          const seen = await p.lstat(folder, { bigint: true });
          if (!seen.isDirectory()) { await linkedFolder(folder, accountRef); continue; }
          // still that very folder, not a link put there since (SEC-606 L1); gone (ENOENT) counts as done
          inPlace = async () => { const now = await p.lstat(folder, { bigint: true }); return now.isDirectory() && sameNode(now, seen); };
        }
        const names = await p.readdir(folder);
        if (!(await inPlace())) throw linked();
        files = names.filter((f) => NAME.test(f));
      } catch (err) { if (!gone(err) && !failed) failed = err; }
      for (const file of files) {
        try { count += await forgetIn(path.join(folder, file), accountRef, inPlace); } catch (err) { if (!gone(err) && !failed) failed = err; }
      }
    }
    try { await scrubCursor(count > 0, accountRef); } catch (err) { if (!failed) failed = err; }
    if (failed) throw failed;   // every other file was done first (PRR-603 LOW-4); the caller reports a failed run
    return count;
  }

  /** True when a file that forget does not write (a link) holds rows of the account. Read only. */
  async function holds(full, accountRef) {
    let h = null;
    try {
      h = await p.open(full, nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NONBLOCK || 0)); // a pipe never makes it wait
      if (!(await h.stat()).isFile()) return false;     // a pipe, a device, a folder: no rows, never read (PRR-606 LOW)
      return spotsOf(await h.readFile(), accountRef).length > 0;
    } catch (err) {
      if (gone(err) || (err && (err.code === 'EISDIR' || err.code === 'ENXIO'))) return false;
      throw err;
    } finally { if (h) await h.close().catch(() => {}); }
  }
  /** A test-run folder that is a link (or not a folder): never written through; it fails forget when it holds rows of the account. */
  async function linkedFolder(folder, accountRef) {
    let files = [];
    try { files = (await p.readdir(folder)).filter((f) => NAME.test(f)); } catch (err) {
      if (gone(err) || (err && err.code === 'ENOTDIR')) return;
      throw err;
    }
    for (const file of files) if (await holds(path.join(folder, file), accountRef)) throw linked();
  }

  /** Takes out of cursor.json every hash of a line that is blank now (SEC-603 LOW-1), checked against the files as
   *  they are, so a forget run again also clears what an earlier one could not (PRR-606 LOW-1):
   *  - a first line's id becomes the id of the blank line now there (what the next read writes; the file still counts
   *    as the same one, and read() still asks its anchor to prove it, as before);
   *  - an anchor that no longer proves its line (blanked, or the file made again) is dropped: read() does the same with
   *    a missing anchor as with one that fails (it finds a new one, or reads the file from its start).
   *  Done under the send lock, so no send writes an older cursor over it. When forget blanked rows while a send holds
   *  the lock, that send may save a cursor it read before: forget fails (EBUSY), and running it again clears it. */
  async function scrubCursor(blanked, accountRef) {
    const removeCounts = (state) => {
      let changed = false;
      for (const [day, refs] of Object.entries(state.accountDays || {})) {
        const n = refs?.[accountRef];
        if (!Number.isSafeInteger(n) || n <= 0) continue;
        if (state.days && Number.isSafeInteger(state.days[day])) state.days[day] = Math.max(0, state.days[day] - n);
        delete refs[accountRef]; changed = true;
      }
      return changed;
    };
    const snapshot = await loadState();
    if (!blanked && !removeCounts(snapshot) && !(await scrub(snapshot))) return;  // nothing blanked now and nothing to take out
    const release = takeLock();
    if (release === null) throw Object.assign(new Error(SEND_RUNNING), { code: 'EBUSY' });
    if (release === false) throw Object.assign(new Error(LOCK_FAILED), { code: 'ELOCK' });
    try {
      const state = await loadState();
      const removed = removeCounts(state);
      if (await scrub(state) || removed) await saveState(state);
    } finally { release(); }
  }
  /** Changes `state` in place (see scrubCursor). True when it changed. A file that cannot be looked at is left alone. */
  async function scrub(state) {
    const plain = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
    const c = state && state.cursor;
    if (!plain(c)) return false;
    const ids = plain(c.ids) ? c.ids : {}, ends = plain(c.ends) ? c.ends : {};
    let changed = false;
    for (const k of new Set([...Object.keys(ids), ...Object.keys(ends)])) {
      if (!/^[1-9]\d{0,8}$/.test(k)) continue;
      const full = at(fileName(Number(k)));
      try {
        const look = await lookAt(full);
        if (Object.hasOwn(ids, k) && look.blank && ids[k] !== look.id && sameFile(ids[k], look)) { ids[k] = look.id; changed = true; }
        const a = Object.hasOwn(ends, k) ? readAnchor(ends[k]) : null;
        if (a && (await tailAt(full, a.at)) !== a.id) { delete ends[k]; changed = true; }
      } catch { /* gone or busy: read() keeps or drops it */ }
    }
    return changed;
  }

  /** Blanks the lines of one account in one file. Returns how many. */
  async function forgetIn(full, accountRef, inPlace) {
    for (let tries = 1; ; tries += 1) {
      const kind = await p.lstat(full, { bigint: true });
      if (!plainFile(kind)) {                                 // a link (symbolic or hard) or anything else: never written through (SEC-603 LOW-2)
        if (await holds(full, accountRef)) throw linked();    // but its rows are still here: not a silent ok (PRR-606 MEDIUM-1)
        return 0;
      }
      const buf = await p.readFile(full);
      const spots = spotsOf(buf, accountRef);               // [start, length] of each line to blank
      if (!spots.length) return 0;
      const h = await p.open(full, 'r+');
      try {
        const st = await h.stat({ bigint: true });          // a link is followed by open: then this is another file
        if (!(await inPlace())) throw linked();             // the test-run folder was swapped for a link (SEC-606 L1)
        let same = plainFile(st) && sameNode(st, kind);
        for (const [start, length] of spots) {             // the line, and the newline before and after it
          if (!same) break;
          const from = Math.max(0, start - 1), to = Math.min(buf.length, start + length + 1);
          const now = Buffer.alloc(to - from);
          let got = 0;
          while (got < now.length) {
            const { bytesRead } = await h.read(now, got, now.length - got, from + got);
            if (!bytesRead) break;
            got += bytesRead;
          }
          if (got < now.length || !now.equals(buf.subarray(from, to))) same = false;
        }
        if (same) {
          for (const [start, length] of spots) await h.write(Buffer.alloc(length, 32), 0, length, start);
          return spots.length;
        }
      } finally { await h.close(); }
      if (tries >= FORGET_TRIES) throw Object.assign(new Error(KEPT_CHANGING), { code: 'ECHANGED' });
    }
  }

  /** The sender's lock: send.lock in this folder, made with `wx`, so only one process on this disk sends at a time
   *  (node cluster, PM2, several containers on one volume). Returns a function that lets the lock go; null when
   *  another process holds it; false when the lock cannot be made at all (the folder cannot be written, the disk is
   *  full), which is a failure and not another send. A lock older than staleMs, or dated more than staleMs ahead (a
   *  clock that ran ahead), is left by a process that stopped while sending: it is put aside and taken. Two processes
   *  that find the same old lock: only the one that moved that very lock goes on; one that moved a new lock by
   *  mistake puts it back. Never throws. */
  function takeLock({ staleMs = LOCK_STALE_MS, now = Date.now } = {}) {
    const file = at('send.lock');
    const mine = `${process.pid}.${randomBytes(8).toString('hex')}`;
    const own = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).id === mine; } catch { return false; } };
    const release = () => { try { if (own()) fs.unlinkSync(file); } catch { /* left for the stale rule */ } };
    const make = () => {                                         // 'made', 'held' (it is there already) or 'failed'
      let fd;
      try { fs.mkdirSync(dir, { recursive: true }); } catch { return 'failed'; } // the folder's path is a file, or no right
      try { fd = fs.openSync(file, 'wx'); } catch (err) { return err && err.code === 'EEXIST' ? 'held' : 'failed'; }
      try { fs.writeSync(fd, JSON.stringify({ id: mine, at: now() })); fs.closeSync(fd); return 'made'; } catch {
        try { fs.closeSync(fd); } catch { /* closed already */ }
        try { fs.unlinkSync(file); } catch { /* the stale rule frees it */ } // a full disk: our empty lock must not block
        return 'failed';
      }
    };
    const answer = (made) => (made === 'made' ? release : made === 'failed' ? false : null);
    // only a plain file is read (SEC-612 MEDIUM): a send.lock that is a link (or anything else) is never read through,
    // so it is never taken as old and moved aside; it counts as another send, and this send waits
    const look = (f) => { try { const st = fs.lstatSync(f); return st.isFile() ? { text: fs.readFileSync(f, 'utf8'), mtime: st.mtimeMs } : null; } catch { return null; } };
    try {
      const first = make();
      if (first !== 'held') return answer(first);
      const held = look(file);
      if (!held) return answer(make());                          // let go just now
      let since = NaN;
      try { since = JSON.parse(held.text).at; } catch { /* half written: the file's own time says its age */ }
      const age = now() - (Number.isFinite(since) ? since : held.mtime);
      if (!(age > staleMs) && !(age < -staleMs)) return null;    // another process is sending
      const aside = at(`send.lock.${mine}.old`);
      try { fs.renameSync(file, aside); } catch { return null; } // another process moved it first
      const moved = look(aside);
      if (!moved || moved.text !== held.text || moved.mtime !== held.mtime) {
        try { fs.linkSync(aside, file); } catch { /* a newer lock is there already */ }
        try { fs.unlinkSync(aside); } catch { /* nothing to tidy */ }
        return null;
      }
      try { fs.unlinkSync(aside); } catch { /* nothing to tidy */ }
      return answer(make());
    } catch { return false; }
  }

  /** True the first time a name is marked in this folder, false after that or on any error. */
  function markOnce(name) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(at(`${name}.mark`), '', { flag: 'wx' });
      return true;
    } catch { return false; }
  }

  /** QA-612 item 3: the names of the events files the last read() skipped because they are links (a symbolic or a
   *  hard link), oldest first, so the install tool can say why their rows were not sent. */
  const linkedFiles = () => [...linkedNow].sort((a, b) => a - b).map(fileName);

  return { append, flush, read, loadState, saveState, forget, markOnce, takeLock, linkedFiles, stats, dir };
}
