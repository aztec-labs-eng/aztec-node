import { DateProvider } from '@aztec-labs/foundation/timer';
import { mock } from 'jest-mock-extended';

import { type CreateAutomineSequencerArgs, createAutomineSequencer } from './automine_factory.js';

describe('createAutomineSequencer', () => {
  it('refuses a date provider it cannot warp', async () => {
    const args = mock<CreateAutomineSequencerArgs>({ dateProvider: new DateProvider() });

    await expect(createAutomineSequencer(args)).rejects.toThrow(/requires a TestDateProvider/);
  });
});
