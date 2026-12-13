/** ENG-3372: import-free error/page contract. No invented extractor or formatter API. */
import { ZomaNotReadyError } from '../mcp/zomaErrors';
import { ZOMA_AGENT_CONTINUES } from '../mcp/zomaPageText';

function classifyThrown(value: unknown) {
  try { throw value; } catch (error) {
    return error instanceof ZomaNotReadyError ? 'not-ready' : 'unknown';
  }
}

describe('Zoma setup refusal identity across caught inputs', () => {
  it.each(['', 'Connect Meta first.', 'Reconnect LinkedIn — then retry.', 'x'.repeat(4096)])(
    'preserves message without truncating or silently reclassifying it: %p', (message) => {
      const error = new ZomaNotReadyError(message);
      expect(error.message).toBe(message);
      // Native Error omits the separator for an empty message (ECMAScript Error#toString).
      expect(error.toString()).toBe(message ? `ZomaNotReadyError: ${message}` : 'ZomaNotReadyError');
      expect(classifyThrown(error)).toBe('not-ready');
      expect(error.stack).toContain('ZomaNotReadyError');
    },
  );
  it.each([null, undefined, 0, false, 'failure', {}, new Error('failure'), { name: 'ZomaNotReadyError' }])(
    'does not classify arbitrary thrown input as a setup refusal: %p', (value) => {
      expect(() => classifyThrown(value)).not.toThrow();
      expect(classifyThrown(value)).toBe('unknown');
    },
  );
  it('keeps native Error compatibility and message serialization explicit', () => {
    const error = new ZomaNotReadyError('Connect first');
    expect(error).toBeInstanceOf(Error);
    expect(Object.prototype.propertyIsEnumerable.call(error, 'message')).toBe(false);
    expect(JSON.parse(JSON.stringify({ name: error.name, message: error.message })))
      .toEqual({ name: 'ZomaNotReadyError', message: 'Connect first' });
  });
});

describe('shared connect-page text boundary', () => {
  it('is nonempty plain text with no HTML, script or control characters', () => {
    expect(typeof ZOMA_AGENT_CONTINUES).toBe('string');
    expect(ZOMA_AGENT_CONTINUES.trim()).toBe(ZOMA_AGENT_CONTINUES);
    expect(ZOMA_AGENT_CONTINUES.length).toBeGreaterThan(0);
    expect(ZOMA_AGENT_CONTINUES).not.toMatch(/[<>\u0000-\u001f\u007f]|javascript:/i);
  });
  it('offers both autonomous continuation and an explicit recovery instruction', () => {
    expect(ZOMA_AGENT_CONTINUES).toContain('Your agent carries on by itself.');
    expect(ZOMA_AGENT_CONTINUES).toContain('If it does not');
    expect(ZOMA_AGENT_CONTINUES).toContain('"Check my Zoma setup"');
  });
});
