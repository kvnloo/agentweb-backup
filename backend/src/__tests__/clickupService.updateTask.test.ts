import axios from 'axios';
import { updateTask, ClickUpTaskError } from '../services/clickupService';

jest.mock('axios');
jest.mock('../services/db', () => ({ userDb: {}, orgDb: {} }));
jest.mock('../utils/crypto', () => ({ decryptPassword: jest.fn() }));
const mockGet = axios.get as jest.Mock;
const mockPost = axios.post as jest.Mock;
const mockPut = axios.put as jest.Mock;

const API = 'https://api.clickup.com/api/v2';
const schema = {
  fields: [
    { id: 'f-url', name: 'Event URL', type: 'url' },
    { id: 'f-loc', name: 'Location', type: 'short_text' },
    { id: 'f-start', name: 'Start Date', type: 'date' },
    { id: 'f-type', name: 'Type', type: 'drop_down', type_config: { options: [{ id: 'o-conf', name: 'Conference' }] } },
  ],
};
const http404 = Object.assign(new Error('nf'), { response: { status: 404, data: { err: 'Task not found', ECODE: 'ITEM_013' } } });

describe('ENG-3230 updateTask', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockGet.mockImplementation(async (url: string) => {
      if (url === `${API}/task/t1`) return { data: { id: 't1', name: 'ASCO', list: { id: 'L9' } } };
      if (url === `${API}/list/L9/field`) return { data: schema };
      throw new Error(`unexpected GET ${url}`);
    });
    mockPut.mockResolvedValue({ data: { id: 't1', name: 'ASCO 2027', url: 'https://app.clickup.com/t/t1' } });
    mockPost.mockResolvedValue({ data: {} });
  });

  it('updates status and standard fields, then each custom field against the task list schema', async () => {
    const res = await updateTask('tok', 't1', {
      name: 'ASCO 2027', status: 'Possible', priority: 2, dueDate: 1000, description: 'notes',
      customFields: { 'event url': 'https://asco.org', Location: 'Chicago', 'Start Date': '2027-05-29', Type: 'conference' },
    });

    const [putUrl, putBody] = mockPut.mock.calls[0];
    expect(putUrl).toBe(`${API}/task/t1`);
    expect(putBody).toEqual({ name: 'ASCO 2027', markdown_content: 'notes', status: 'Possible', priority: 2, due_date: 1000 });
    expect(mockPost.mock.calls.map(c => [c[0], c[1]])).toEqual([
      [`${API}/task/t1/field/f-url`, { value: 'https://asco.org' }],
      [`${API}/task/t1/field/f-loc`, { value: 'Chicago' }],
      [`${API}/task/t1/field/f-start`, { value: Date.parse('2027-05-29') }],
      [`${API}/task/t1/field/f-type`, { value: 'o-conf' }],
    ]);
    expect(res).toMatchObject({ id: 't1', name: 'ASCO 2027', url: 'https://app.clickup.com/t/t1' });
    expect(res.updatedFields).toHaveLength(9);
  });

  it('status-only update does not fetch the schema or touch custom fields', async () => {
    await updateTask('tok', 't1', { status: 'Possible' });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockPut.mock.calls[0][1]).toEqual({ status: 'Possible' });
  });

  it('rejects an unknown or invalid custom field before writing anything', async () => {
    await expect(updateTask('tok', 't1', { status: 'Possible', customFields: { Venue: 'x' } }))
      .rejects.toMatchObject({ code: 'UNKNOWN_FIELD' });
    await expect(updateTask('tok', 't1', { customFields: { 'Start Date': 'not a date' } }))
      .rejects.toMatchObject({ code: 'INVALID_VALUE' });
    expect(mockPut).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('rejects an empty update and an empty name', async () => {
    await expect(updateTask('tok', 't1', {})).rejects.toMatchObject({ code: 'INVALID_VALUE' });
    await expect(updateTask('tok', 't1', { name: '  ' })).rejects.toMatchObject({ code: 'INVALID_VALUE' });
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('maps a missing task to TASK_NOT_FOUND', async () => {
    mockPut.mockRejectedValue(http404);
    await expect(updateTask('tok', 'nope', { status: 'Possible' })).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
    mockGet.mockRejectedValue(http404);
    await expect(updateTask('tok', 'nope', { customFields: { Location: 'x' } })).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  });

  it('reports which writes landed when a later custom-field write fails', async () => {
    mockPost.mockResolvedValueOnce({ data: {} }).mockRejectedValueOnce(Object.assign(new Error('x'), { response: { status: 500, data: { err: 'boom' } } }));
    const err = await updateTask('tok', 't1', { status: 'Possible', customFields: { Location: 'Chicago', 'Event URL': 'https://a.b' } }).catch(e => e);
    expect(err).toBeInstanceOf(ClickUpTaskError);
    expect(err.code).toBe('API_ERROR');
    expect(err.message).toContain('partially applied: status, custom_field:f-loc');
  });
});
