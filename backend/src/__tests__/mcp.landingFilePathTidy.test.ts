/** ENG-2840: the file routes accept only plain repository paths, so the tools rewrite "./x", "/x" and "a\\b" and change nothing else. */
const mockFetch = jest.fn(async (_request: any) => ({}));
jest.mock('../mcp/server/httpClient', () => ({ ...jest.requireActual('../mcp/server/httpClient'), mcpFetch: (request: any) => mockFetch(request) }));

import { mcpToolRegistry } from '../mcp/server/mcpServerCore';
import '../mcp/server/apiTools';

const owner = { userId: 'owner-1', agentUserId: 'owner-1', isInternal: true };
const SENT: Array<[string, (filePath: string) => Record<string, unknown>, (request: any) => string]> = [
  ['read_landing_page_file', (file_path) => ({ page_id: 'p', file_path }), (r) => new URL(r.path, 'http://x').searchParams.get('path')!],
  ['edit_landing_page_file', (file_path) => ({ page_id: 'p', file_path, content: 'c' }), (r) => r.body.file_path],
  ['update_landing_page_files', (path) => ({ page_id: 'p', files: [{ path, content: 'c' }] }), (r) => r.body.files[0].file_path],
];

beforeEach(() => mockFetch.mockClear());

describe.each(SENT)('%s', (tool, args, sentPath) => {
  it.each([
    ['./app/page.tsx', 'app/page.tsx'],
    ['/app/page.tsx', 'app/page.tsx'],
    ['.//./app/[...slug]/page.tsx', 'app/[...slug]/page.tsx'],
    ['app/page.tsx', 'app/page.tsx'],
    ['app\\page.tsx', 'app/page.tsx'],
    ['.\\app\\page.tsx', 'app/page.tsx'],
    ['..\\other\\page.tsx', '../other/page.tsx'],
    ['../other/page.tsx', '../other/page.tsx'],
    ['./../page.tsx', '../page.tsx'],
    ['.env.example', '.env.example'],
    ['.github/x.yml', '.github/x.yml'],
  ])('sends %s as %s', async (given, sent) => {
    await mcpToolRegistry.execute(tool, args(given), owner);
    expect(sentPath(mockFetch.mock.calls[0][0])).toBe(sent);
  });
});
