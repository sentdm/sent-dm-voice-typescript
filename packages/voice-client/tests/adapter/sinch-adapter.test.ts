import { loadSinchAdapter } from '@sentdm/voice-client/adapter/sinch';
import type {
  AdapterOptions,
  CallEvent,
  CallTarget,
  ProviderAdapter,
} from '@sentdm/voice-client/adapter/types';
import {
  CapabilityUnsupportedError,
  MediaPermissionError,
  SentVoiceError,
} from '@sentdm/voice-client/errors';
import { providerDetailOf } from '@sentdm/voice-client-core';
import { prefix, providerCredential } from '../../../voice-client-core/tests/voice-token';
import { describeSharedAdapterTests } from './shared-adapter-tests';
import {
  CallEndCause,
  CallQualityWarningEventType,
  ErrorType,
  FakeAudio,
  FakeCall,
  SinchError,
  calls,
  clients,
  failures,
  type FakeClient,
} from './sinch-rtc';

jest.mock('sinch-rtc', () => jest.requireActual('./sinch-rtc'));

Object.assign(globalThis, { Audio: FakeAudio });

const phone: CallTarget = { kind: 'number', number: '+38349111222' };
const unmapped = { code: 'UNKNOWN', category: 'signaling', retriable: false };
const networkFailure = new SinchError('ICE failed to connect', 3002, ErrorType.Network);
const httpFailure = new SinchError('Internal error', 500, ErrorType.Http);
const notRegistered = new SinchError(
  'Unable to connect call (destination user not found)',
  500,
  ErrorType.Http,
);
const otherRefusal = new SinchError(
  'Unable to connect call (some reason the SDK has not met)',
  500,
  ErrorType.Http,
);

const lastClient = () => clients[clients.length - 1]!;
const rejection = (operation: Promise<unknown>): Promise<SentVoiceError> =>
  operation.then(
    () => {
      throw new Error('The operation did not reject.');
    },
    (error: unknown) => error as SentVoiceError,
  );
const lastAudio = () => FakeAudio.created[FakeAudio.created.length - 1]!;

describeSharedAdapterTests(
  'SinchAdapter',
  () => loadSinchAdapter({}),
  (_, from) => lastClient().callClient.receiveCall(from),
);

describe('SinchAdapter', () => {
  let adapter: ProviderAdapter;
  let events: CallEvent[];

  const load = async (options: AdapterOptions = {}) => {
    adapter = await loadSinchAdapter(options);
    adapter.onCallEvent((event) => events.push(event));
  };

  beforeEach(async () => {
    events = [];
    await load();
  });

  afterEach(() => jest.useRealTimers());

  test.each<[string, AdapterOptions['serviceWorker'], FakeClient['push']]>([
    ['the default service worker', undefined, [undefined, undefined]],
    [
      'a service worker served elsewhere',
      { url: '/voice/sw.js', scope: '/voice/' },
      ['/voice/sw.js', { scope: '/voice/' }],
    ],
  ])(
    'register starts a client for the token user with %s enabling incoming calls',
    async (_, serviceWorker, push) => {
      await load({ serviceWorker });
      const credential = providerCredential();

      await adapter.register(credential);

      expect(lastClient()).toMatchObject({
        settings: {
          applicationKey: '0bb6f5e2-5ad1-4c3b-8b1b-5a0c1d2e3f40',
          userId: `${prefix}_agent-42`,
          environmentHost: 'ocra-euc1.api.sinch.com',
        },
        push,
        log: ['setSupportManagedPush', 'start'],
        credentials: [credential],
      });
    },
  );

  test('register while registered keeps the client and answers its next credential request with the new token', async () => {
    const credential = providerCredential();
    await adapter.register(credential);
    const client = lastClient();
    const refreshed = providerCredential({ 'sent:number': '+38349333444' });

    await adapter.register(refreshed);
    client.requestCredentials();

    expect(lastClient()).toBe(client);
    expect(client.log).toEqual(['setSupportManagedPush', 'start']);
    expect(client.credentials).toEqual([credential, refreshed]);
  });

  test.each<[string, () => Error, string[]]>([
    [
      'the client fails to start',
      () => {
        const failure = new SinchError('Unable to create instance!');
        failures.start.push(failure);
        return failure;
      },
      ['setSupportManagedPush', 'start', 'disableManagedPushSupport', 'terminate'],
    ],
    [
      'incoming calls cannot be enabled',
      () => {
        const failure = new Error('Unable to register ServiceWorker: sw.js');
        failures.push.push(failure);
        return failure;
      },
      ['setSupportManagedPush', 'disableManagedPushSupport', 'terminate'],
    ],
  ])('when %s, register rejects with the raw error kept and tears the client down', async (_, fail, log) => {
    const failure = fail();

    const error = await rejection(adapter.register(providerCredential()));
    expect(error).toMatchObject(unmapped);
    expect(providerDetailOf(error)).toBe(failure);
    expect(lastClient().log).toEqual(log);

    await adapter.register(providerCredential());
    expect(lastClient().isStarted()).toBe(true);
  });

  test('unregister stops incoming-call pushes and terminates the client', async () => {
    await adapter.register(providerCredential());

    await adapter.unregister();

    expect(lastClient().log).toEqual([
      'setSupportManagedPush',
      'start',
      'disableManagedPushSupport',
      'terminate',
    ]);
  });

  test('unregister leaves a live call alone, and terminates the client once that call has ended', async () => {
    await adapter.register(providerCredential());
    const client = lastClient();
    const callId = await adapter.call(phone);
    calls.get(callId)!.establish();

    await adapter.unregister();
    expect(client.log).toEqual(['setSupportManagedPush', 'start', 'disableManagedPushSupport']);
    expect(events).toEqual([{ callId, type: 'connected' }]);

    calls.get(callId)!.end(CallEndCause.HungUp);
    expect(client.log).toEqual(['setSupportManagedPush', 'start', 'disableManagedPushSupport', 'terminate']);
    expect(events).toEqual([
      { callId, type: 'connected' },
      { callId, type: 'ended', reason: 'completed' },
    ]);
  });

  test('unregister leaves a call that is still being placed alone', async () => {
    await adapter.register(providerCredential());
    const client = lastClient();
    const placing = adapter.call(phone);

    await adapter.unregister();
    const callId = await placing;
    expect(client.log).not.toContain('terminate');
    expect(events).toEqual([]);

    await adapter.hangup(callId);
    expect(client.log).toContain('terminate');
  });

  test('unregister terminates the client when the call being placed fails', async () => {
    await adapter.register(providerCredential());
    const client = lastClient();
    let fail!: (error: Error) => void;
    jest
      .spyOn(client.callClient, 'callPhoneNumber')
      .mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const placing = rejection(adapter.call(phone));

    await adapter.unregister();
    expect(client.log).not.toContain('terminate');

    fail(new Error('No call'));
    await placing;
    expect(client.log).toContain('terminate');
  });

  test('registering again during a call leaves the new client running when that call ends', async () => {
    await adapter.register(providerCredential());
    const first = lastClient();
    const callId = await adapter.call(phone);
    await adapter.unregister();
    await adapter.register(providerCredential());
    const second = lastClient();

    calls.get(callId)!.end(CallEndCause.HungUp);
    expect(first.log).toContain('terminate');
    expect(second).not.toBe(first);
    expect(second.isStarted()).toBe(true);
  });

  test('unregister during a call leaves push on the instance, which registering again reuses', async () => {
    jest.useFakeTimers();
    await adapter.register(providerCredential());
    const client = lastClient();
    await adapter.call(phone);

    await adapter.unregister();
    jest.advanceTimersByTime(1_000);

    expect(client.log).toEqual(['setSupportManagedPush', 'start', 'disableManagedPushSupport']);
  });

  test('a client that was unregistered is terminated when its own calls end, whatever the next one is doing', async () => {
    await adapter.register(providerCredential());
    const first = lastClient();
    const firstCall = calls.get(await adapter.call(phone))!;
    await adapter.unregister();
    await adapter.register(providerCredential());
    const second = lastClient();
    const secondCall = second.callClient.receiveCall(`${prefix}_ben`);

    firstCall.end(CallEndCause.HungUp);
    expect(first.log).toContain('terminate');
    expect(second.log).not.toContain('terminate');
    expect(secondCall.details.endCause).toBe(CallEndCause.None);
  });

  test('a client that was unregistered announces no call, and does not decline one either', async () => {
    const incoming: string[] = [];
    adapter.onIncoming(({ callId }) => incoming.push(callId));
    await adapter.register(providerCredential());
    const first = lastClient();
    let fail!: (error: Error) => void;
    jest
      .spyOn(first.callClient, 'callPhoneNumber')
      .mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const placing = rejection(adapter.call(phone));
    await adapter.unregister();
    await adapter.register(providerCredential());

    // The library was already setting this one up when the client was unregistered.
    const ringing = new FakeCall('inbound', `${prefix}_ben`);
    first.callClient.getInstance().calls.push(ringing);
    first.callClient.getInstance().announce(ringing);
    expect(incoming).toEqual([]);

    fail(new Error('No call'));
    await placing;
    expect(ringing.details.endCause).toBe(CallEndCause.None);
    expect(first.log).not.toContain('terminate');

    ringing.end(CallEndCause.Canceled);
    expect(events).toEqual([]);
    expect(first.log).toContain('terminate');
  });

  test.each([false, true])(
    'an invite never reaches the library of a client that was unregistered, which would decline it (endDialingCallOnIncoming: %s)',
    async (endDialingCallOnIncoming) => {
      const incoming: string[] = [];
      await load({ endDialingCallOnIncoming });
      adapter.onIncoming(({ callId }) => incoming.push(callId));
      await adapter.register(providerCredential());
      const first = lastClient();
      const live = calls.get(await adapter.call(phone))!;
      live.establish();
      await adapter.unregister();
      await adapter.register(providerCredential());

      await first.callClient.invite(`${prefix}_ben`);
      expect(first.callClient.getInstance().invites).toEqual([]);
      expect(incoming).toEqual([]);

      const announced = await lastClient().callClient.invite(`${prefix}_ben`);
      expect(incoming).toEqual([announced!.id]);
      expect(live.details.endCause).toBe(CallEndCause.None);
    },
  );

  test('a client that was unregistered keeps its own credential when another user registers', async () => {
    const own = providerCredential();
    await adapter.register(own);
    const first = lastClient();
    await adapter.call(phone);
    await adapter.unregister();
    const next = providerCredential({ 'sent:number': '+38349333444' });
    await adapter.register(next);

    first.requestCredentials();
    lastClient().requestCredentials();

    expect(first.credentials).toEqual([own, own]);
    expect(lastClient().credentials).toEqual([next, next]);
  });

  test('a client that fails to terminate leaves the outcome of its last call alone', async () => {
    const failing = async () => {
      await adapter.register(providerCredential());
      jest.spyOn(lastClient(), 'terminate').mockImplementation(() => {
        throw new Error('Not terminated');
      });
      return lastClient();
    };

    const client = await failing();
    const call = calls.get(await adapter.call(phone))!;
    await adapter.unregister();
    expect(() => call.end(CallEndCause.HungUp)).not.toThrow();
    expect(events).toEqual([{ callId: call.id, type: 'ended', reason: 'completed' }]);
    expect(client.terminate).toHaveBeenCalledTimes(1);

    (await failing()).callClient.microphoneDenied = true;
    const placing = rejection(adapter.call(phone));
    await adapter.unregister();
    expect(await placing).toBeInstanceOf(MediaPermissionError);
    expect(lastClient().terminate).toHaveBeenCalledTimes(1);
  });

  test('unregister with no call left rejects when the client fails to terminate', async () => {
    await adapter.register(providerCredential());
    const failure = new Error('Not terminated');
    jest.spyOn(lastClient(), 'terminate').mockImplementation(() => {
      throw failure;
    });

    const error = await rejection(adapter.unregister());
    expect(error).toMatchObject(unmapped);
    expect(providerDetailOf(error)).toBe(failure);
  });

  test.each<[string, (adapter: ProviderAdapter) => Promise<string>, { method: string; destination: string }]>(
    [
      [
        'a user',
        (adapter) => adapter.call({ kind: 'user', id: `${prefix}_ben` }),
        { method: 'callUser', destination: `${prefix}_ben` },
      ],
      [
        'a phone number',
        (adapter) => adapter.call(phone),
        { method: 'callPhoneNumber', destination: phone.number },
      ],
      [
        'a conference room',
        (adapter) => adapter.joinConference(`${prefix}_daily-standup`),
        { method: 'callConference', destination: `${prefix}_daily-standup` },
      ],
    ],
  )('a call to %s is placed with the matching provider call', async (_, place, placed) => {
    await adapter.register(providerCredential());

    const callId = await place(adapter);

    expect(lastClient().callClient.placed).toEqual([placed]);
    expect(calls.get(callId)?.remoteUserId).toBe(placed.destination);
  });

  test('provider progress, answer and establishment arrive as ringing, answered and connected', async () => {
    await adapter.register(providerCredential());
    const callId = await adapter.call(phone);
    const call = calls.get(callId)!;

    call.progress();
    call.answerRemotely();
    call.establish();
    call.end(CallEndCause.HungUp);

    expect(events).toEqual([
      { callId, type: 'ringing' },
      { callId, type: 'answered' },
      { callId, type: 'connected' },
      { callId, type: 'ended', reason: 'completed' },
    ]);
  });

  test('provider warnings arrive as reconnecting and reconnected for missing media, and as quality warnings for jitter, packet loss and round-trip time', async () => {
    await adapter.register(providerCredential());
    const callId = await adapter.call(phone);
    const call = calls.get(callId)!;
    const { Trigger, Recover } = CallQualityWarningEventType;

    call.warn('missingMediaStream', Trigger);
    call.warn('missingMediaStream', Recover);
    call.warn('highInboundJitter', Trigger);
    call.warn('highInboundPacketLoss', Trigger);
    call.warn('highRemoteInboundRtt', Trigger);
    call.warn('highRemoteInboundRtt', Recover);
    call.warn('zeroInboundAudioLevel', Trigger);

    expect(events).toEqual([
      { callId, type: 'reconnecting' },
      { callId, type: 'reconnected' },
      { callId, type: 'qualityWarning', warning: { metric: 'jitter', cleared: false } },
      { callId, type: 'qualityWarning', warning: { metric: 'packetLoss', cleared: false } },
      { callId, type: 'qualityWarning', warning: { metric: 'rtt', cleared: false } },
      { callId, type: 'qualityWarning', warning: { metric: 'rtt', cleared: true } },
    ]);
  });

  test.each<[string, CallEndCause, SinchError | undefined, object]>([
    ['HungUp', CallEndCause.HungUp, undefined, { reason: 'completed' }],
    ['Canceled', CallEndCause.Canceled, undefined, { reason: 'completed' }],
    ['OtherDeviceAnswered', CallEndCause.OtherDeviceAnswered, undefined, { reason: 'completed' }],
    ['Denied', CallEndCause.Denied, undefined, { reason: 'busy' }],
    ['NoAnswer', CallEndCause.NoAnswer, undefined, { reason: 'noAnswer' }],
    ['Timeout', CallEndCause.Timeout, undefined, { reason: 'noAnswer' }],
    ['Failure without an error', CallEndCause.Failure, undefined, { reason: 'failed' }],
    [
      'Failure on the network',
      CallEndCause.Failure,
      networkFailure,
      { reason: 'failed', error: expect.objectContaining({ code: 'NETWORK' }) },
    ],
    [
      'Failure the backend refused: destination not registered',
      CallEndCause.Failure,
      notRegistered,
      {
        reason: 'failed',
        error: expect.objectContaining({
          code: 'CALL_FAILED',
          message: 'The destination is not registered.',
        }),
      },
    ],
    [
      'Failure the backend refused for a reason without its own message',
      CallEndCause.Failure,
      otherRefusal,
      {
        reason: 'failed',
        error: expect.objectContaining({
          code: 'CALL_FAILED',
          message: 'The call could not be connected.',
        }),
      },
    ],
    [
      'Failure without a mapping',
      CallEndCause.Failure,
      httpFailure,
      { reason: 'failed', error: expect.objectContaining(unmapped) },
    ],
    [
      'Inactive',
      CallEndCause.Inactive,
      undefined,
      { reason: 'failed', error: expect.objectContaining({ code: 'NETWORK' }) },
    ],
  ])(
    'a call the provider ends with %s ends as mapped, keeping the raw error',
    async (_, endCause, error, ended) => {
      await adapter.register(providerCredential());
      const callId = await adapter.call(phone);

      calls.get(callId)!.end(endCause, error);

      expect(events).toEqual([{ callId, type: 'ended', ...ended }]);
      const [event] = events as Array<Extract<CallEvent, { type: 'ended' }>>;
      expect(event?.error && providerDetailOf(event.error)).toBe(error);
    },
  );

  test('an answer that cannot get the microphone rejects with MediaPermissionError', async () => {
    await adapter.register(providerCredential());
    const call = lastClient().callClient.receiveCall(`${prefix}_ben`);
    const refused = new Error(
      'Could not get media tracks. Make sure you have granted required media permissions.',
    );
    call.answerFailure = refused;

    const error = await rejection(adapter.answer(call.id));

    expect(error).toBeInstanceOf(MediaPermissionError);
    expect(providerDetailOf(error)).toBe(refused);
  });

  test('an answer retried within 1.5 s of a failed one waits until the provider accepts it again', async () => {
    jest.useFakeTimers();
    await adapter.register(providerCredential());
    const call = lastClient().callClient.receiveCall(`${prefix}_ben`);
    const answer = jest.spyOn(call, 'answer');
    call.answerFailure = new Error('Could not get media tracks.');
    await expect(adapter.answer(call.id)).rejects.toBeInstanceOf(MediaPermissionError);
    call.answerFailure = undefined;

    const answering = adapter.answer(call.id);
    await jest.advanceTimersByTimeAsync(1_499);
    expect(answer).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await answering;

    expect(answer).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      { callId: call.id, type: 'answered' },
      { callId: call.id, type: 'connected' },
    ]);
  });

  test('a placed call that could not open the microphone is hung up and rejected with MediaPermissionError', async () => {
    await adapter.register(providerCredential());
    lastClient().callClient.microphoneDenied = true;

    await expect(adapter.call(phone)).rejects.toBeInstanceOf(MediaPermissionError);

    const call = [...calls.values()].pop()!;
    expect(call.details.endCause).toBe(CallEndCause.Canceled);
    expect(events).toEqual([]);
  });

  test('a call that has ended is not touched again, since the provider throws on a second hangup', async () => {
    await adapter.register(providerCredential());
    const call = lastClient().callClient.receiveCall(`${prefix}_ben`);
    call.end(CallEndCause.Canceled);

    await expect(adapter.hangup(call.id)).resolves.toBeUndefined();
    await expect(adapter.answer(call.id)).resolves.toBeUndefined();
    expect(events).toEqual([{ callId: call.id, type: 'ended', reason: 'completed' }]);
  });

  test('mute and sendDigits reach the provider call, and an error it throws keeps the raw error', async () => {
    await adapter.register(providerCredential());
    const callId = await adapter.call(phone);
    const call = calls.get(callId)!;
    const mute = jest.spyOn(call, 'mute');
    const unmute = jest.spyOn(call, 'unmute');
    const sendDtmf = jest.spyOn(call, 'sendDtmf');

    adapter.mute(callId, true);
    adapter.mute(callId, false);
    adapter.sendDigits(callId, '1#');
    let thrown: unknown;
    try {
      adapter.sendDigits(callId, '12x');
    } catch (error) {
      thrown = error;
    }

    expect(mute).toHaveBeenCalledTimes(1);
    expect(unmute).toHaveBeenCalledTimes(1);
    expect(sendDtmf).toHaveBeenCalledWith('1#');
    expect(thrown).toBeInstanceOf(SentVoiceError);
    expect(thrown).toMatchObject(unmapped);
    expect(providerDetailOf(thrown as SentVoiceError)).toBeInstanceOf(Error);
  });

  test('a comma in the digits, a pause, reaches the provider call', async () => {
    await adapter.register(providerCredential());
    const callId = await adapter.call(phone);
    const sendDtmf = jest.spyOn(calls.get(callId)!, 'sendDtmf');

    expect(() => adapter.sendDigits(callId, '1,2')).not.toThrow();
    expect(sendDtmf).toHaveBeenCalledWith('1,2');
  });

  test('getStats reads audio jitter, packet loss and round-trip time from the peer connection', async () => {
    await adapter.register(providerCredential());
    const callId = await adapter.call(phone);
    await expect(adapter.getStats(callId)).resolves.toEqual({ jitter: 0, packetLoss: 0, rtt: 0 });

    calls.get(callId)!.stats = new Map<string, object>([
      ['audio', { type: 'inbound-rtp', kind: 'audio', jitter: 0.012, packetsLost: 5, packetsReceived: 495 }],
      ['video', { type: 'inbound-rtp', kind: 'video', jitter: 0.5, packetsLost: 50, packetsReceived: 50 }],
      ['failed pair', { type: 'candidate-pair', state: 'failed', currentRoundTripTime: 2 }],
      ['pair', { type: 'candidate-pair', state: 'succeeded', currentRoundTripTime: 0.18 }],
    ]) as unknown as RTCStatsReport;

    await expect(adapter.getStats(callId)).resolves.toEqual({ jitter: 12, packetLoss: 0.01, rtt: 180 });
  });

  test('a placed call plays through an element the SDK creates, until the call ends', async () => {
    await adapter.register(providerCredential());
    const callId = await adapter.call(phone);
    const call = calls.get(callId)!;
    const audio = lastAudio();

    expect(audio).toMatchObject({ autoplay: true, srcObject: call.incomingStream });
    call.end(CallEndCause.HungUp);
    expect(audio.srcObject).toBeNull();
  });

  test('an incoming call plays through the element the app gives once it is answered', async () => {
    const element = new FakeAudio();
    await load({ audioElement: element as unknown as HTMLAudioElement });
    await adapter.register(providerCredential());
    const call = lastClient().callClient.receiveCall(`${prefix}_ben`);
    expect(element.srcObject).toBeNull();

    await adapter.answer(call.id);

    expect(element).toMatchObject({ autoplay: true, srcObject: call.incomingStream });
  });

  describe('a call that arrives while a placed call is still dialing', () => {
    const incoming: string[] = [];

    const register = async (options: AdapterOptions) => {
      await load(options);
      incoming.length = 0;
      adapter.onIncoming(({ callId }) => incoming.push(callId));
      await adapter.register(providerCredential());
    };

    test('is ended by the provider and announced to nobody unless the app asked for it', async () => {
      await register({});
      const placed = calls.get(await adapter.call(phone))!;

      const invite = await lastClient().callClient.invite(`${prefix}_ben`);

      expect(incoming).toEqual([]);
      expect(invite!.details.endCause).toBe(CallEndCause.Canceled);
      expect(placed.details.endCause).toBe(CallEndCause.None);
    });

    test('ends the dialing call first and is then announced, so the two never exist together', async () => {
      await register({ endDialingCallOnIncoming: true });
      const placed = calls.get(await adapter.call(phone))!;
      const instance = lastClient().callClient.getInstance();

      const arriving = lastClient().callClient.invite(`${prefix}_ben`);
      // The dial is hung up at once; the provider has not seen the invite yet.
      expect(placed.details.endCause).toBe(CallEndCause.Canceled);
      expect(instance.invites).toEqual([]);
      const invite = await arriving;

      expect(incoming).toEqual([invite!.id]);
      expect(invite!.details.endCause).toBe(CallEndCause.None);
      expect(events.map(({ callId, type }) => [callId, type])).toEqual([[placed.id, 'ended']]);
    });

    test('leaves a call that has connected alone, and the provider ends the new one as before', async () => {
      await register({ endDialingCallOnIncoming: true });
      const placed = calls.get(await adapter.call(phone))!;
      placed.establish();

      const invite = await lastClient().callClient.invite(`${prefix}_ben`);

      expect(placed.details.endCause).toBe(CallEndCause.None);
      expect(incoming).toEqual([]);
      expect(invite!.details.endCause).toBe(CallEndCause.Canceled);
    });

    test('leaves the dialing call alone when the client was unregistered', async () => {
      await register({ endDialingCallOnIncoming: true });
      const placed = calls.get(await adapter.call(phone))!;
      await adapter.unregister();

      await lastClient().callClient.invite(`${prefix}_ben`);

      expect(placed.details.endCause).toBe(CallEndCause.None);
      expect(incoming).toEqual([]);
    });

    test('is dropped when the client is unregistered while the dialing call ends', async () => {
      await register({ endDialingCallOnIncoming: true });
      await adapter.call(phone);
      const { callClient } = lastClient();

      const arriving = callClient.invite(`${prefix}_ben`);
      await adapter.unregister();
      await arriving;

      expect(callClient.getInstance().invites).toEqual([]);
      expect(incoming).toEqual([]);
    });

    test("leaves the dialing call alone when the invite is for another of the user's devices", async () => {
      await register({ endDialingCallOnIncoming: true });
      const placed = calls.get(await adapter.call(phone))!;

      const invite = await lastClient().callClient.invite(`${prefix}_ben`, 'instance-2');

      expect(invite).toBeUndefined();
      expect(placed.details.endCause).toBe(CallEndCause.None);
      expect(incoming).toEqual([]);
    });
  });

  test('setOutputDevice routes playback to the device, and is unsupported where the browser cannot', async () => {
    const element = new FakeAudio();
    await load({ audioElement: element as unknown as HTMLAudioElement });
    await adapter.setOutputDevice('speaker-id');
    expect(element.sinkId).toBe('speaker-id');

    await load({ audioElement: { autoplay: false, srcObject: null } as unknown as HTMLAudioElement });
    await expect(adapter.setOutputDevice('speaker-id')).rejects.toBeInstanceOf(CapabilityUnsupportedError);
  });

  test('an input device chosen before register applies once the client starts, and at once afterwards', async () => {
    await adapter.setInputDevice('microphone-id');
    await adapter.register(providerCredential());
    expect(lastClient().callClient.constraints).toEqual({ deviceId: 'microphone-id' });

    await adapter.setInputDevice('headset-id');
    expect(lastClient().callClient.constraints).toEqual({ deviceId: 'headset-id' });
  });
});
