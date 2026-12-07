import { DEFAULT_DATA_STORE_MAX_READERS, getDataConfigFromEnv } from './config.js';

describe('dataConfigMappings', () => {
  const envKey = 'DATA_STORE_MAX_READERS';
  let saved: string | undefined;

  const withMaxReaders = (value: string | undefined) => {
    if (value === undefined) {
      delete process.env[envKey];
    } else {
      process.env[envKey] = value;
    }
    return getDataConfigFromEnv();
  };

  beforeEach(() => {
    saved = process.env[envKey];
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env[envKey];
    } else {
      process.env[envKey] = saved;
    }
  });

  it('defaults DATA_STORE_MAX_READERS when unset', () => {
    expect(withMaxReaders(undefined).dataStoreMaxReaders).toEqual(DEFAULT_DATA_STORE_MAX_READERS);
  });

  it('accepts a DATA_STORE_MAX_READERS of 2 or more', () => {
    expect(withMaxReaders('2').dataStoreMaxReaders).toEqual(2);
    expect(withMaxReaders('64').dataStoreMaxReaders).toEqual(64);
  });

  it.each(['0', '1', '-3', '2.5'])('rejects DATA_STORE_MAX_READERS=%s when the config is read', value => {
    expect(() => withMaxReaders(value)).toThrow();
  });
});
