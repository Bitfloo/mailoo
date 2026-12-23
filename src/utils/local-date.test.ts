import parseLocalDate from './local-date.js';

describe('parseLocalDate', () => {
  beforeEach(() => {
    // In UTC a UTC midnight is also a local one, so the shifted day would not show.
    vi.stubEnv('TZ', 'America/New_York');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('should read a date without a time as local midnight', () => {
    expect(parseLocalDate('2026-02-20', 'due').toISOString()).toBe('2026-02-20T05:00:00.000Z');
  });

  it('should read a date without a time as the last second of the day when asked for its end', () => {
    expect(parseLocalDate('2026-02-20', 'to', 'end').toISOString()).toBe(
      '2026-02-21T04:59:59.000Z',
    );
  });

  it.each([
    ['no offset', '2026-02-20T10:00:00', '2026-02-20T15:00:00.000Z'],
    ['UTC', '2026-02-20T10:00:00Z', '2026-02-20T10:00:00.000Z'],
    ['an offset', '2026-02-20T10:00:00+01:00', '2026-02-20T09:00:00.000Z'],
  ])('should keep the time of a timestamp with %s when asked for the end', (_, value, instant) => {
    expect(parseLocalDate(value, 'to', 'end').toISOString()).toBe(instant);
  });

  it.each(['tomorrow 5pm', '2026-13-01', '2026-02-30'])(
    'should throw an error that names the field and the value when given %s',
    (value) => {
      expect(() => parseLocalDate(value, 'due')).toThrow(`Invalid due date "${value}"`);
    },
  );
});
