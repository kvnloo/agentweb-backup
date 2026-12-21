/**
 * ENG-3451: cases kbFileReadTool.test.ts does not have. Path-shaped and wrong-typed identifiers, file-name limits, every fixed error
 * text, answers whose entries are not objects, and that no upstream failure text reaches the caller. The self-call is a double.
 */
jest.mock('../httpClient', () => ({ mcpFetch: jest.fn() }));

import { mcpFetch } from '../httpClient';
import { mcpToolRegistry } from '../registry';
import { KB_FILE_READ_GUARD, kbFileReadAnswer, kbFileReadRequest } from '../kbFileReadTool';
import { KB_FILE_READ_ERRORS, KB_FILE_READ_MAX_NAME_CHARS } from '../../../routes/emmaKbFileReadRoutes';

const mockFetch = mcpFetch as jest.Mock;
const TOOL = 'read_knowledge_base_files';
const KB = '3f2b8c1e-9a4d-4e6f-8b21-0c5d7e9f1a2b';
const entry = { kb_identifier: KB, file_name: 'notes.txt' };
const context = { userId: 'user-1', sessionId: 'sess-1', apiKeyId: 'key-1', externalMcp: true };
const call = (args: unknown) => (mcpToolRegistry.getTool(TOOL) as any).execute(args, context);
const parse = (result: any) => JSON.parse(result.content[0].text);
const okFile = (extra: Record<string, unknown> = {}) => ({
  ok: true, knowledge_base_name: 'Brand KB', source: 'agentweb', content: 'hello', content_chars: 5, truncated: false, size_bytes: 5,
  modified_at: '2026-11-20T10:00:00.000Z', ...extra,
});
const LEAK = /ENOENT|\/srv\/|at Object\.|node_modules|\.ts:\d+|stack/i;

beforeEach(() => {
  mockFetch.mockReset();
  KB_FILE_READ_GUARD.reset();
});

describe('identifiers that are not ones list_knowledge_bases returns are refused before anything is called', () => {
  it.each([
    ['a relative path', '../../etc/passwd'],
    ['an absolute path', '/etc/passwd'],
    ['a file url', 'file:///etc/passwd'],
    ['an http url', 'https://example.com/kb'],
    ['a knowledge base id with a path after it', `${KB}/../other`],
    ['a knowledge base id with a space before it', ` ${KB}`],
    ['two ids', `${KB},${KB}`],
    ['a gdrive: prefix with no folder id', 'gdrive:'],
    ['a gdrive: folder id with a path', 'gdrive:abc/../def'],
    ['an unknown prefix', 's3:bucket/key'],
    ['an empty string', ''],
    ['a wildcard', '*'],
  ])('%s', async (_name, id) => {
    await expect(call({ files: [{ kb_identifier: id, file_name: 'a.txt' }] })).rejects.toThrow(/files\[0\]: kb_identifier must be an identifier from list_knowledge_bases/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['a number', 7],
    ['an array', [KB]],
    ['an object', { id: KB }],
  ])('kb_identifier that is %s', async (_name, id) => {
    await expect(call({ files: [{ kb_identifier: id, file_name: 'a.txt' }] })).rejects.toThrow(/kb_identifier must be an identifier/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('names the entry at fault, and does not repeat the value it refused', async () => {
    const secret = '../../secret-folder-name';
    const attempt = call({ files: [entry, { kb_identifier: secret, file_name: 'a.txt' }] });
    await expect(attempt).rejects.toThrow(/files\[1\]: kb_identifier/);
    await expect(attempt).rejects.not.toThrow(/secret-folder-name/);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('file names', () => {
  it.each([
    ['missing', undefined],
    ['null', null],
    ['a number', 3],
    ['an empty string', ''],
    ['spaces only', '   '],
    ['one character over the limit', 'a'.repeat(KB_FILE_READ_MAX_NAME_CHARS + 1)],
    ['a NUL character', 'a\u0000b.txt'],
    ['a newline', 'a\nb.txt'],
    ['a zero-width space', 'a\u200bb.txt'],
  ])('%s is refused before anything is called', async (_name, fileName) => {
    await expect(call({ files: [{ kb_identifier: KB, file_name: fileName }] })).rejects.toThrow(/files\[0\]: file_name is required and must be 1 to 255 characters/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('a name of exactly the limit is accepted', () => {
    const name = 'a'.repeat(KB_FILE_READ_MAX_NAME_CHARS);
    expect(kbFileReadRequest({ files: [{ kb_identifier: KB, file_name: name }] })).toEqual([{ kb_identifier: KB, file_name: name }]);
  });

  it('a name that looks like a path is sent as a name: the route matches names, it opens no path', () => {
    expect(kbFileReadRequest({ files: [{ kb_identifier: KB, file_name: '../other/notes.txt' }] })).toEqual([{ kb_identifier: KB, file_name: '../other/notes.txt' }]);
  });
});

describe('entries', () => {
  it.each([
    ['a string', 'notes.txt'],
    ['null', null],
    ['an array', [KB, 'notes.txt']],
    ['a number', 1],
  ])('an entry that is %s is refused', async (_name, bad) => {
    await expect(call({ files: [bad] })).rejects.toThrow(/files\[0\] must be an object \{kb_identifier, file_name\}/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['missing arguments', undefined],
    ['null arguments', null],
  ])('%s are refused as files missing', async (_name, args) => {
    await expect(call(args)).rejects.toThrow(/files is required/);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('the answer for a file that was not read', () => {
  it.each(Object.entries(KB_FILE_READ_ERRORS))('the fixed %s text is passed on as it is', (_class, text) => {
    const answer = kbFileReadAnswer([entry], { files: [{ ok: false, error: text }] });
    expect(answer).toStrictEqual({ files: [{ ...entry, ok: false, error: text }], read: 0, of: 1 });
  });

  it.each([
    ['a stack trace', 'Error: ENOENT: no such file\n    at Object.readFile (/srv/app/dist/kb.js:10:3)'],
    ['a fixed text with more appended', `${KB_FILE_READ_ERRORS.not_found} (owner user-2)`],
    ['an object', { message: 'boom', stack: 'at Object.x (/srv/app/a.ts:1:1)' }],
    ['nothing', undefined],
  ])('%s as the error becomes the fixed "could not be read" text', (_name, error) => {
    const file = kbFileReadAnswer([entry], { files: [{ ok: false, error }] }).files[0] as any;
    expect(file).toStrictEqual({ ...entry, ok: false, error: KB_FILE_READ_ERRORS.read_failed });
    expect(JSON.stringify(file)).not.toMatch(LEAK);
  });

  it.each([
    ['null', null],
    ['a string', 'hello'],
    ['an array', [okFile()]],
    ['a number', 5],
  ])('an answer entry that is %s is a file that could not be read', (_name, item) => {
    expect(kbFileReadAnswer([entry], { files: [item] }).files[0]).toStrictEqual({ ...entry, ok: false, error: KB_FILE_READ_ERRORS.read_failed });
  });

  it('a failed entry carries no content even when the route sent some', () => {
    const file = kbFileReadAnswer([entry], { files: [{ ...okFile(), ok: false, error: KB_FILE_READ_ERRORS.too_large }] }).files[0];
    expect(Object.keys(file).sort()).toEqual(['error', 'file_name', 'kb_identifier', 'ok']);
  });

  it('counts what was read out of what was asked, keeping the order', () => {
    const sent = [0, 1, 2].map((i) => ({ kb_identifier: KB, file_name: `f${i}.txt` }));
    const answer = kbFileReadAnswer(sent, { files: [okFile(), { ok: false, error: KB_FILE_READ_ERRORS.not_found }, okFile({ content: 'third' })] });
    expect([answer.read, answer.of]).toEqual([2, 3]);
    expect(answer.files.map((f) => [f.file_name, f.ok])).toEqual([['f0.txt', true], ['f1.txt', false], ['f2.txt', true]]);
  });
});

describe('nothing from a failed upstream call reaches the caller', () => {
  it.each([500, 502, 503, 504])('a %i with a stack trace in its body is a fixed text naming only the status', async (status) => {
    mockFetch.mockRejectedValueOnce(new Error(`API error (${status}): Error: ENOENT /srv/app/secret.json\n    at Object.read (/srv/app/dist/kb.js:10:3)`));
    const attempt = call({ files: [entry] });
    await expect(attempt).rejects.toThrow(`${TOOL}: the files could not be read (HTTP ${status}). Try again later. Nothing was changed.`);
    await expect(attempt).rejects.not.toThrow(LEAK);
  });

  it.each([
    ['a timeout', new Error('timeout of 540000ms exceeded at /srv/app/node_modules/axios/lib/core.js')],
    ['a thrown string', 'boom /srv/app'],
    ['a thrown undefined', undefined],
  ])('%s is the fixed "could not be reached" text', async (_name, thrown) => {
    mockFetch.mockRejectedValueOnce(thrown);
    const attempt = call({ files: [entry] });
    await expect(attempt).rejects.toThrow(`${TOOL}: the knowledge base service could not be reached or did not answer in time. Try again later. Nothing was changed.`);
    await expect(attempt).rejects.not.toThrow(LEAK);
  });

  it.each([
    ['null', null],
    ['a string', 'ok'],
    ['an array', [okFile()]],
  ])('an answer that is %s is refused as no answer', async (_name, answer) => {
    mockFetch.mockResolvedValueOnce(answer);
    await expect(call({ files: [entry] })).rejects.toThrow(`${TOOL}: the service gave no answer.`);
  });

  it('a refusal with no message says only that it was refused, and drops the raw error', async () => {
    mockFetch.mockResolvedValueOnce({ success: false, error: 'TypeError: x at Object.y (/srv/app/a.ts:1:1)' });
    const attempt = call({ files: [entry] });
    await expect(attempt).rejects.toThrow(`${TOOL}: the request was refused.`);
    await expect(attempt).rejects.not.toThrow(LEAK);
  });

  it('the caller\'s slot is free again after each of these failures', async () => {
    mockFetch.mockRejectedValueOnce(new Error('API error (500): x'));
    await expect(call({ files: [entry] })).rejects.toThrow(/HTTP 500/);
    mockFetch.mockResolvedValueOnce(null);
    await expect(call({ files: [entry] })).rejects.toThrow(/no answer/);
    mockFetch.mockResolvedValueOnce({ success: true, files: [okFile()] });
    expect(parse(await call({ files: [entry] }))).toMatchObject({ read: 1, of: 1 });
  });
});
