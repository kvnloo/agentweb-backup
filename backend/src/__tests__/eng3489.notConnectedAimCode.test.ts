/** ENG-3489: the not-connected next step keeps a safe `aim_code` from the MCP URL on the device-setup URL, like `ref`. */
import { zomaNotConnectedMessage } from '../routes/metaToolkit';

const CODE = 'aim1.w.0123456789abcdef.123.0123456789abcdef01234567';

describe('zomaNotConnectedMessage aim_code', () => {
  beforeEach(() => { process.env.BACKEND_URL = 'https://api.agentweb.pro'; });

  it('adds a safe code after ref on the setup URL', () => {
    expect(zomaNotConnectedMessage('hn', CODE)).toContain(`https://api.agentweb.pro/api/zoma/setup?ref=hn&aim_code=${CODE}`);
  });

  it('drops an unsafe code and leaves the message exactly as before', () => {
    expect(zomaNotConnectedMessage('hn', 'x@y z')).toBe(zomaNotConnectedMessage('hn'));
    expect(zomaNotConnectedMessage('hn')).toContain('https://api.agentweb.pro/api/zoma/setup?ref=hn. ');
    // The message always explains aim_code (agentweb#4627 wording); the setup URL itself must not carry one.
    expect(zomaNotConnectedMessage(undefined, undefined)).toContain('https://api.agentweb.pro/api/zoma/setup?ref=connect_error. ');
    expect(zomaNotConnectedMessage(undefined, undefined)).not.toContain('aim_code=');
  });
});
