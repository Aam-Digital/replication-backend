import { ConsoleLogger } from '@nestjs/common';
import * as Sentry from '@sentry/node';
import { beforeSend, normalizeLogMessage } from '../sentry.configuration';
import { SentryLogger } from './sentry-logger.service';

describe('SentryLogger', () => {
  let client: Sentry.NodeClient;
  let sentEvents: Sentry.ErrorEvent[];

  beforeEach(() => {
    jest.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation();
    jest.spyOn(ConsoleLogger.prototype, 'error').mockImplementation();
    // the SDK warns that its module hooks are unavailable under Jest
    jest.spyOn(console, 'warn').mockImplementation();

    // a real client with the SDK's default options, so events are built as in
    // production, passed through our `beforeSend` and recorded instead of sent
    sentEvents = [];
    client = new Sentry.NodeClient({
      dsn: 'https://public@sentry.example/1',
      integrations: [],
      stackParser: Sentry.defaultStackParser,
      transport: Sentry.makeNodeTransport,
      beforeSend: (event, hint) => {
        const result = beforeSend(event, hint);
        if (result) sentEvents.push(result);
        return null;
      },
    });
    Sentry.getCurrentScope().setClient(client);
    client.init();
  });

  afterEach(() => {
    Sentry.getCurrentScope().setClient(undefined);
    jest.restoreAllMocks();
  });

  async function captured(
    log: (logger: SentryLogger) => void,
  ): Promise<Sentry.ErrorEvent> {
    log(new SentryLogger());
    await client.flush();
    expect(sentEvents).toHaveLength(1);
    return sentEvents[0];
  }

  function frameFunctions(stacktrace?: Sentry.Stacktrace): string[] {
    return (stacktrace?.frames ?? []).map((frame) => frame.function ?? '');
  }

  describe.each([
    ['warn', 'warning'],
    ['error', 'error'],
  ] as const)('a message logged via %s', (method, level) => {
    const message = '_changes request slow (attempt 3)';

    // With a (synthetic) exception on the event Sentry titles the issue by the
    // top in-app frame - always `SentryLogger.captureToSentry` - instead of
    // by the message.
    it('is titled by its message rather than by the logger function', async () => {
      const event = await captured((logger) =>
        logger[method](message, { durationMs: 1234 }),
      );

      expect(event.exception).toBeUndefined();
      expect(event.message).toBe(message);
      expect(event.level).toBe(level);
    });

    it('keeps the stack trace of the log call', async () => {
      const event = await captured((logger) => logger[method](message));

      // matched by file: coverage instrumentation renames the frames' functions
      // (e.g. `SentryLogger.captureToSentry [as warn]`)
      const frames = event.threads?.values?.[0]?.stacktrace?.frames ?? [];
      expect(
        frames.some((frame) =>
          frame.filename?.endsWith('sentry-logger.service.ts'),
        ),
      ).toBe(true);
    });

    it('keeps its grouping by the normalized message', async () => {
      const event = await captured((logger) => logger[method](message));

      expect(event.fingerprint).toEqual([normalizeLogMessage(message)]);
      expect(event.extra).toBeUndefined();
    });
  });

  it('keeps a logged Error as an exception with its own type and stack trace', async () => {
    const error = new TypeError('kaboom');

    const event = await captured((logger) =>
      logger.error('Failed to fetch projects for user entity', error),
    );

    const exception = event.exception?.values?.[0];
    expect(exception?.type).toBe('TypeError');
    expect(exception?.value).toBe('kaboom');
    expect(exception?.mechanism?.synthetic).toBeFalsy();
    expect(frameFunctions(exception?.stacktrace)).not.toContain(
      'SentryLogger.captureToSentry',
    );
  });
});
