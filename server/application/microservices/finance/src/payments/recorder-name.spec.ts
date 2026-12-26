import { recorderName } from './recorder-name';

const ID = 'a1b2c3d4-1234-5678-9abc-def012345678';
const context = {} as never;
const identity = (answer: () => Promise<string | null>) => ({ getUserDisplayName: jest.fn(answer) });

describe('recorderName', () => {
  it('names the user who entered the payment', async () => {
    await expect(recorderName(identity(async () => ' Ramesh Adhikari '), ID, context)).resolves.toBe('Ramesh Adhikari');
  });

  it.each([
    ['no name on the user', async () => null],
    ['identity unreachable', async () => { throw new Error('down'); }],
  ])('is empty, never the id, with %s', async (_label, answer) => {
    await expect(recorderName(identity(answer), ID, context)).resolves.toBe('');
  });

  it('keeps a name stored on an old row without a lookup', async () => {
    const client = identity(async () => null);
    await expect(recorderName(client, 'Sita Thapa', context)).resolves.toBe('Sita Thapa');
    expect(client.getUserDisplayName).not.toHaveBeenCalled();
  });

  it('is empty when the row records nobody', async () => {
    await expect(recorderName(identity(async () => null), null, context)).resolves.toBe('');
  });
});
