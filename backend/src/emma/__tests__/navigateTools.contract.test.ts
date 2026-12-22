import { validateAndRepairToolArgs } from '../../services/agentToolGatewayService';
import { emmaToolRegistry } from '../registry';
import '../navigateTools';

// ENG-3243: navigate_to was rejected at schema validation when the model omitted
// `destination`, even though the handler defaults it. Schema and handler must agree.
describe('navigate_to contract (ENG-3243)', () => {
  const tool = emmaToolRegistry.getTool('navigate_to')!;

  it('accepts the arg shape the model actually sends (no destination)', () => {
    const args = { platform: 'meta', reason: 'Connect your Meta account' };
    const result = validateAndRepairToolArgs({ toolName: 'navigate_to', args, inputSchema: tool.definition.inputSchema } as any);
    expect(result.status).not.toBe('invalid');
  });

  it('handler defaults the omitted destination to Connected Accounts', async () => {
    const out = await tool.execute({ platform: 'meta' } as any, {} as any);
    expect(out).toMatchObject({ type: 'navigation', path: '/settings/accounts', platform: 'meta' });
  });

});
