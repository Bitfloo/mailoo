import {
  arrivalEmail,
  createArrival,
  mockImap,
  sdkAnswers,
  systemOneMock,
} from '../../test-support/mail-arrival-harness.js';

vi.mock(
  '@typesafe-ai/sdk',
  async () => (await import('../../test-support/mail-arrival-harness.js')).typesafeSdkStub,
);

vi.mock('../../logging.js', () => ({
  mcpLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../safety/audit.js', () => ({
  default: { log: vi.fn().mockResolvedValue(undefined), AUDIT_LOG_PATH: '/tmp/mailoo-audit.log' },
}));

describe('MailArrival.handle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    systemOneMock.mockResolvedValue(sdkAnswers());
  });

  it.each([
    [false, ''],
    [true, 'Your'],
  ] as const)(
    'should send only the allowed content with include_body=%s',
    async (includeBody, body) => {
      const imap = mockImap();
      const attachmentNames = [{ filename: 'inv.pdf', mime: 'application/pdf' }];
      imap.getArrivalData.mockResolvedValue({
        security: { dkim: [], hasListUnsubscribe: true, hasListUnsubscribePost: false },
        bodyText: 'Your receipt is attached.',
        attachmentNames,
      });
      const arrival = await createArrival(imap, { includeBody, bodyMaxChars: 4 });
      await arrival.handle({ ...arrivalEmail('10'), uidValidity: '71' });
      const payload = systemOneMock.mock.calls[0]?.[0];
      expect({ requests: imap.getArrivalData.mock.calls, payload }).toMatchObject({
        requests: [['personal', '10', 'INBOX', { includeBody, expectedUidValidity: '71' }]],
        payload: {
          state: {
            message: { body, attachments: attachmentNames },
            auth: { hasListUnsubscribe: true },
          },
        },
      });
    },
  );

  it('should skip classification and filing when the IMAP read fails', async () => {
    const imap = mockImap();
    imap.getArrivalData.mockRejectedValue(new Error('FETCH failed'));
    const result = await (await createArrival(imap)).handle(arrivalEmail('10'));
    expect({
      result,
      requests: systemOneMock.mock.calls,
      flags: imap.setFlags.mock.calls,
      moves: imap.moveEmail.mock.calls,
    }).toEqual({
      result: { kind: 'noop', reason: 'api_error' },
      requests: [],
      flags: [],
      moves: [],
    });
  });
});
