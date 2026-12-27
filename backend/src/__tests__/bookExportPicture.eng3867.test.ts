/**
 * ENG-3867: the PDF export of a book never requests a picture from an address inside our own network. DNS and the HTTP client are mocked;
 * the guard is real. The pictures in a book's text go through the same function as the cover; `marked` can't be imported in jest.
 */
const mockGet = jest.fn();
const mockPut = jest.fn();
const mockBook = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: unknown[]) => mockGet(...a) } }));
jest.mock('dns/promises', () => ({ lookup: async (host: string) => [{ address: host.startsWith('inside') ? '10.0.0.5' : host === 'localhost' ? '127.0.0.1' : /^\d/.test(host) ? host : '93.184.216.34', family: 4 }] }));
jest.mock('aws-sdk', () => ({ S3: jest.fn(() => ({ putObject: (a: unknown) => ({ promise: async () => mockPut(a) }) })) }));
jest.mock('../services/bookDb', () => ({ PREDEFINED_GENRES: [], bookDb: { getBookById: (...a: unknown[]) => mockBook(...a), updateBook: jest.fn() } }));
jest.mock('../services/bookContentDb', () => ({ bookContentDb: { getAllBookContents: async () => [] } }));

import sharp from 'sharp';
import { exportBook } from '../controllers/books';

let png: Buffer;
beforeAll(async () => { png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).png().toBuffer(); });
beforeEach(() => { mockGet.mockReset(); mockPut.mockReset(); });

/** Exports a book with this cover and says whether the PDF holds a picture. */
const exportWithCover = async (coverImageUrl: string) => {
  mockBook.mockResolvedValue({ bookId: 'b1', title: 'My book', language: 'en', sections: [], coverImageUrl });
  const res: any = { json: jest.fn(), status: jest.fn().mockReturnThis() };
  await exportBook({ user: { userId: 'u1' }, params: { bookId: 'b1' }, body: {} } as any, res);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  const pdf: Buffer = mockPut.mock.calls[0][0].Body;
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  return pdf.includes('/Subtype /Image');
};

it.each(['http://169.254.169.254/latest/meta-data/', 'http://localhost:6379/', 'https://inside.example.com/a.png'])('finishes the PDF without requesting %s', async (url) => {
  expect(await exportWithCover(url)).toBe(false);
  expect(mockGet).not.toHaveBeenCalled();
});

it('finishes the PDF without following a redirect to one', async () => {
  mockGet.mockResolvedValue({ status: 302, headers: { location: 'http://169.254.169.254/' }, data: '' });
  expect(await exportWithCover('https://example.com/a.png')).toBe(false);
  expect(mockGet).toHaveBeenCalledTimes(1);
});

it('puts a public picture in the PDF, and an inline one', async () => {
  mockGet.mockResolvedValue({ status: 200, headers: { 'content-type': 'image/png' }, data: png });
  expect(await exportWithCover('https://example.com/a.png')).toBe(true);
  mockPut.mockReset();
  expect(await exportWithCover(`data:image/png;base64,${png.toString('base64')}`)).toBe(true);
  expect(mockGet).toHaveBeenCalledTimes(1);
});
