/** The scope keeps what the record rules need beyond the acting role. */
import { DataScopeService } from './data-scope.service';
import type { RequestContext } from '../entities';

const ctx = { userId: 'u1', tenantId: 't1', role: 'StandardUser', jwtToken: 'j' } as RequestContext;

const resolve = (held: Record<string, unknown>) =>
  new DataScopeService({ getUserRole: jest.fn().mockResolvedValue(held) } as never, {} as never).resolveScope('u1', 'school-1', ctx);

describe('DataScopeService record readers', () => {
  it('keeps a Nurse role held beside a more senior one', async () => {
    await expect(resolve({ role: 'Counselor', roles: ['Counselor', 'Nurse'] })).resolves.toMatchObject({ role: 'Counselor', recordReaderRole: 'Nurse' });
  });

  it('adds nothing when the acting role is the reader or none is held', async () => {
    await expect(resolve({ role: 'Principal', roles: ['Principal'] })).resolves.not.toHaveProperty('recordReaderRole');
    await expect(resolve({ role: 'Counselor', roles: ['Counselor'] })).resolves.not.toHaveProperty('recordReaderRole');
  });

  it('marks a view-only grant', async () => {
    await expect(resolve({ role: 'Principal', readOnly: true })).resolves.toMatchObject({ readOnlyGrant: true });
    await expect(resolve({ role: 'Principal' })).resolves.not.toHaveProperty('readOnlyGrant');
  });
});
