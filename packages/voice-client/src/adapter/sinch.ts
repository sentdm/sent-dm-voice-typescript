/// <reference lib="dom" />
import type { Call, CallClient, CallListener, CallQualityWarningEvent, SinchClient } from 'sinch-rtc';
import type { CallStats } from '../call';
import {
  CallFailedError,
  CapabilityUnsupportedError,
  MediaPermissionError,
  NetworkError,
  NotRegisteredError,
  SentVoiceError,
} from '@sentdm/voice-client-core';
import type {
  AdapterFactory,
  AdapterOptions,
  CallEvent,
  CallTarget,
  IncomingCall,
  ProviderAdapter,
} from './types';

type Sinch = typeof import('./sinch-rtc');
type StatsCall = Call & { getPeerConnectionStats(): Promise<RTCStatsReport | null> };

const environmentHost = 'ocra-euc1.api.sinch.com';
const applicationPrefix = '//rtc.sinch.com/applications/';
const answerThrottle = 1_500;

/** The application key and user id a credential names, read from its claims without verifying it. */
function credentialSubject(credential: string): { applicationKey: string; userId: string } {
  let claims: { iss?: unknown; sub?: unknown } = {};
  try {
    claims = JSON.parse(atob((credential.split('.')[1] ?? '').replace(/-/g, '+').replace(/_/g, '/'))) ?? {};
  } catch {
    // Read as empty, which Sinch refuses when the client starts.
  }
  const iss = typeof claims.iss === 'string' ? claims.iss : '';
  const sub = typeof claims.sub === 'string' ? claims.sub : '';
  return {
    applicationKey: iss.slice(applicationPrefix.length),
    userId: sub.startsWith(`${iss}/users/`) ? sub.slice(`${iss}/users/`.length) : '',
  };
}

const providerError = (error: unknown): SentVoiceError =>
  error instanceof SentVoiceError ? error : (
    new SentVoiceError({
      code: 'UNKNOWN',
      category: 'signaling',
      retriable: false,
      message: 'An unexpected calling error occurred.',
      providerDetail: error,
    })
  );

// The Sinch backend refuses a call it cannot set up with `Unable to connect call (<reason>)`, an HTTP
// failure whose only discriminator is that text. The caller gets a stable code and Sent's wording; the
// provider's reason is kept as provider detail, for telemetry.
const setupRefusal = /^Unable to connect call(?: \((.+)\))?/;
const setupRefusalMessages: Record<string, string> = {
  'destination user not found': 'The destination is not registered.',
};

const callSetupError = (error: { message: string }): SentVoiceError | undefined => {
  const match = setupRefusal.exec(error.message);
  if (!match) return undefined;
  const reason = match[1];
  const message = reason === undefined ? undefined : setupRefusalMessages[reason];
  return new CallFailedError({
    message: message ?? 'The call could not be connected.',
    providerDetail: error,
  });
};

const rethrow = (error: unknown): never => {
  throw providerError(error);
};

const guard = <T>(action: () => T): T => {
  try {
    return action();
  } catch (error) {
    return rethrow(error);
  }
};

export const loadSinchAdapter: AdapterFactory = async (options) =>
  new SinchAdapter(
    await import('./sinch-rtc').catch((error: unknown) => {
      throw new NetworkError({ message: 'The calling provider could not be loaded.', providerDetail: error });
    }),
    options,
  );

/** The members of the library's call client instance the adapter reaches, none of them typed. */
interface InviteHandler {
  instanceId?: unknown;
  onInvite?: (invite: unknown) => unknown;
}

function inviteHandler(client: SinchClient): InviteHandler | undefined {
  return (client.callClient as { getInstance?: () => InviteHandler | undefined }).getInstance?.();
}

/**
 * Keeps invites from a client that was unregistered. Its library would decline one that finds a call in
 * progress, which ends that call on the user's other devices too.
 */
function dropInvites(client: SinchClient): void {
  const instance = inviteHandler(client);
  if (typeof instance?.onInvite === 'function') instance.onInvite = () => undefined;
}

/** Whether the invite is for this browser. Every device of the user hears the invites of all of them. */
function addressedHere(invite: unknown, instanceId: unknown): boolean {
  const message = (invite as { message?: { isAddressedToInstance?: (id: unknown) => unknown } } | undefined)
    ?.message;
  return (
    typeof message?.isAddressedToInstance === 'function' && message.isAddressedToInstance(instanceId) === true
  );
}

/**
 * Cancels the update that turning push off schedules. It would take push off the instance, which the next
 * client registered for the user reuses, and that client's incoming calls would stop arriving. Terminating the
 * client cancels it too, but only once its calls have ended.
 *
 * The member reached is not typed, and `tests/adapter/sinch-rtc-internals.test.ts` checks it.
 */
function keepPushOnInstance(client: SinchClient): void {
  const { instanceController } = client as { instanceController?: { terminate?: () => void } };
  instanceController?.terminate?.();
}

/** How long an invite waits for the dialing call to end before the library gets it anyway. */
const endDialingTimeout = 2_000;

class SinchAdapter implements ProviderAdapter {
  #sinch: Sinch;
  #options: AdapterOptions;
  #client: SinchClient | undefined;
  /** The latest credential of each client, for when its library asks for one again. */
  #credentials = new WeakMap<SinchClient, string>();
  #inputDeviceId: string | undefined;
  #audio: HTMLAudioElement | undefined;
  #calls = new Map<string, Call>();
  #answerRetryAt = new Map<string, number>();
  /** Placed calls that have not connected yet, each with what to run once it has ended. */
  #dialing = new Map<string, Array<() => void>>();
  /** How many things keep each client up: its calls, the ones still being placed included. */
  #holds = new WeakMap<SinchClient, number>();
  /** Clients that were unregistered. Each is terminated, which hangs up its calls, once nothing holds it. */
  #unregistered = new WeakSet<SinchClient>();
  #incomingListeners: Array<(call: IncomingCall) => void> = [];
  #callEventListeners: Array<(event: CallEvent) => void> = [];

  constructor(sinch: Sinch, options: AdapterOptions) {
    this.#sinch = sinch;
    this.#options = options;
  }

  async register(credential: string): Promise<void> {
    if (this.#client) this.#credentials.set(this.#client, credential);
    else this.#client = await this.#start(credential).catch(rethrow);
  }

  async unregister(): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    if (client) await this.#stop(client).catch(rethrow);
  }

  async call(target: CallTarget): Promise<string> {
    const client = this.#started();
    const { callClient } = client;
    return this.#placed(
      client,
      target.kind === 'user' ? callClient.callUser(target.id) : callClient.callPhoneNumber(target.number),
    );
  }

  async joinConference(room: string): Promise<string> {
    const client = this.#started();
    return this.#placed(client, client.callClient.callConference(room));
  }

  async answer(callId: string): Promise<void> {
    const wait = (this.#answerRetryAt.get(callId) ?? 0) - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const call = this.#calls.get(callId);
    if (!call) return;
    this.#answerRetryAt.set(callId, Date.now() + answerThrottle);
    await call.answer().catch((error: unknown) => {
      throw new MediaPermissionError({ providerDetail: error });
    });
    this.#play(call);
  }

  async reject(callId: string): Promise<void> {
    return this.hangup(callId);
  }

  async hangup(callId: string): Promise<void> {
    guard(() => this.#calls.get(callId)?.hangup());
  }

  mute(callId: string, muted: boolean): void {
    const call = this.#calls.get(callId);
    if (muted) call?.mute();
    else call?.unmute();
  }

  sendDigits(callId: string, digits: string): void {
    guard(() => this.#calls.get(callId)?.sendDtmf(digits));
  }

  async getStats(callId: string): Promise<CallStats> {
    const call = this.#calls.get(callId) as StatsCall | undefined;
    const report = await call?.getPeerConnectionStats();
    const stats = { jitter: 0, packetLoss: 0, rtt: 0 };
    report?.forEach((entry) => {
      if (entry.type === 'inbound-rtp' && entry.kind === 'audio') {
        const lost = Math.max(0, entry.packetsLost ?? 0);
        const packets = lost + (entry.packetsReceived ?? 0);
        stats.jitter = (entry.jitter ?? 0) * 1000;
        stats.packetLoss = packets > 0 ? lost / packets : 0;
      } else if (entry.type === 'candidate-pair' && entry.state === 'succeeded') {
        stats.rtt = (entry.currentRoundTripTime ?? 0) * 1000;
      }
    });
    return stats;
  }

  onIncoming(listener: (call: IncomingCall) => void): void {
    this.#incomingListeners.push(listener);
  }

  onCallEvent(listener: (event: CallEvent) => void): void {
    this.#callEventListeners.push(listener);
  }

  async setInputDevice(deviceId: string): Promise<void> {
    this.#inputDeviceId = deviceId;
    if (this.#client?.isStarted()) this.#useInput(this.#client.callClient, deviceId);
  }

  async setOutputDevice(deviceId: string): Promise<void> {
    const audio = this.#playback();
    if (!('setSinkId' in audio)) {
      throw new CapabilityUnsupportedError({
        message: 'Choosing the audio output device is not supported by this browser.',
      });
    }
    await audio.setSinkId(deviceId).catch(rethrow);
  }

  async #start(credential: string): Promise<SinchClient> {
    const { applicationKey, userId } = credentialSubject(credential);
    const client = this.#sinch.Sinch.getSinchClientBuilder()
      .applicationKey(applicationKey)
      .userId(userId)
      .environmentHost(environmentHost)
      .build();
    this.#credentials.set(client, credential);
    const { url, scope } = this.#options.serviceWorker ?? {};

    try {
      await new Promise<void>((resolve, reject) => {
        client.addListener({
          onCredentialsRequired: (_, registration) =>
            void registration.register(this.#credentials.get(client) ?? credential),
          onClientStarted: ({ callClient }) => {
            callClient.addListener({ onIncomingCall: (_, call) => this.#receive(client, call) });
            if (this.#options.endDialingCallOnIncoming) this.#endDialingCallOnInvite(client);
            if (this.#inputDeviceId !== undefined) this.#useInput(callClient, this.#inputDeviceId);
            resolve();
          },
          onClientFailed: (_, error) => reject(error),
        });
        client
          .setSupportManagedPush(url, scope === undefined ? undefined : { scope })
          .then(() => client.start(), reject);
      });
    } catch (error) {
      await this.#stop(client).catch(() => {});
      throw error;
    }
    return client;
  }

  async #stop(client: SinchClient): Promise<void> {
    this.#hold(client);
    this.#unregistered.add(client);
    dropInvites(client);
    try {
      const disabled = client.disableManagedPushSupport();
      keepPushOnInstance(client);
      await disabled;
    } finally {
      this.#release(client);
    }
  }

  #hold(client: SinchClient): void {
    this.#holds.set(client, (this.#holds.get(client) ?? 0) + 1);
  }

  /** Unregistering leaves calls in progress alone, so the last of a client's calls to end terminates it. */
  #release(client: SinchClient): void {
    const holds = (this.#holds.get(client) ?? 0) - 1;
    this.#holds.set(client, holds);
    if (holds === 0 && this.#unregistered.has(client)) client.terminate();
  }

  /** Releases a client after a call, whose own outcome a client that fails to terminate must not replace. */
  #releaseAfterCall(client: SinchClient): void {
    try {
      this.#release(client);
    } catch {
      // The app unregistered this client earlier and has nothing left to do about it.
    }
  }

  #started(): SinchClient {
    if (!this.#client) throw new NotRegisteredError();
    return this.#client;
  }

  /**
   * With `endDialingCallOnIncoming`, an invite that finds only a call still dialing hangs that call up and
   * reaches the library once it has ended, so the library sees no call and announces the invite as usual.
   * Two calls never exist together: the library ends an invite that finds a call in progress. A connected
   * call, or an invite still ringing, is left alone, and the library ends the new invite as it always did.
   *
   * The members reached are not typed. When one is missing nothing is wrapped, and
   * `tests/adapter/sinch-rtc-internals.test.ts` fails first.
   */
  #endDialingCallOnInvite(client: SinchClient): void {
    const instance = inviteHandler(client);
    const onInvite = instance?.onInvite;
    if (!instance || typeof onInvite !== 'function') return;

    instance.onInvite = async (invite: unknown) => {
      if (addressedHere(invite, instance.instanceId)) await this.#endDialing();
      return this.#unregistered.has(client) ? undefined : onInvite.call(instance, invite);
    };
  }

  async #endDialing(): Promise<void> {
    if (this.#calls.size === 0 || [...this.#calls.keys()].some((callId) => !this.#dialing.has(callId)))
      return;

    const ended = [...this.#dialing].map(
      ([callId, resume]) =>
        new Promise<void>((resolve) => {
          resume.push(resolve);
          try {
            this.#calls.get(callId)?.hangup();
          } catch {
            // The call ended on its own in the meantime, and its end resolves this.
          }
        }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(ended),
      new Promise((resolve) => (timer = setTimeout(resolve, endDialingTimeout))),
    ]);
    clearTimeout(timer);
  }

  #useInput(callClient: CallClient, deviceId: string): void {
    callClient.setAudioTrackConstraints({ deviceId });
  }

  #playback(): HTMLAudioElement {
    return (this.#audio ??= this.#options.audioElement ?? new Audio());
  }

  async #placed(client: SinchClient, placing: Promise<Call>): Promise<string> {
    this.#hold(client);
    try {
      const call = await placing.catch(rethrow);
      if (!call.outgoingStream?.getAudioTracks().length) {
        guard(() => call.hangup());
        throw new MediaPermissionError();
      }
      this.#play(call);
      this.#dialing.set(call.id, []);
      return this.#track(client, call);
    } finally {
      this.#releaseAfterCall(client);
    }
  }

  #play(call: Call): void {
    const audio = this.#playback();
    audio.autoplay = true;
    audio.srcObject = call.incomingStream ?? null;
  }

  #receive(client: SinchClient, call: Call): void {
    if (this.#unregistered.has(client)) return this.#leaveRinging(client, call);
    this.#track(client, call);
    for (const listener of this.#incomingListeners) listener({ callId: call.id, from: call.remoteUserId });
  }

  /**
   * A call the library was already setting up when its client was unregistered is announced to nobody, but
   * still keeps that client up: terminating it would decline the call, on the user's other devices too.
   */
  #leaveRinging(client: SinchClient, call: Call): void {
    const listener: CallListener = {
      onCallEnded: () => {
        call.removeListener(listener);
        this.#releaseAfterCall(client);
      },
    };
    this.#hold(client);
    call.addListener(listener);
  }

  #track(client: SinchClient, call: Call): string {
    const listener: CallListener = {
      onCallProgressing: () => this.#emit({ callId: call.id, type: 'ringing' }),
      onCallAnswered: () => this.#emit({ callId: call.id, type: 'answered' }),
      onCallEstablished: () => {
        this.#dialing.delete(call.id);
        this.#emit({ callId: call.id, type: 'connected' });
      },
      onCallQualityWarningEvent: (_, warning) => {
        const event = this.#warning(call.id, warning);
        if (event) this.#emit(event);
      },
      onCallEnded: () => {
        call.removeListener(listener);
        this.#calls.delete(call.id);
        this.#answerRetryAt.delete(call.id);
        if (this.#audio && this.#audio.srcObject === call.incomingStream) this.#audio.srcObject = null;
        this.#emit(this.#ended(call));
        const ended = this.#dialing.get(call.id);
        this.#dialing.delete(call.id);
        ended?.forEach((resume) => resume());
        this.#releaseAfterCall(client);
      },
    };
    this.#hold(client);
    call.addListener(listener);
    this.#calls.set(call.id, call);
    return call.id;
  }

  #ended({ id: callId, details: { endCause, error } }: Call): CallEvent {
    const { CallEndCause, ErrorType } = this.#sinch;
    switch (endCause) {
      case CallEndCause.Denied:
        return { callId, type: 'ended', reason: 'busy' };
      case CallEndCause.NoAnswer:
      case CallEndCause.Timeout:
        return { callId, type: 'ended', reason: 'noAnswer' };
      case CallEndCause.Inactive:
        return {
          callId,
          type: 'ended',
          reason: 'failed',
          error: new NetworkError({ providerDetail: error }),
        };
      case CallEndCause.Failure:
        if (!error) return { callId, type: 'ended', reason: 'failed' };
        return {
          callId,
          type: 'ended',
          reason: 'failed',
          error:
            error.domain === ErrorType.Network ?
              new NetworkError({ providerDetail: error })
            : (callSetupError(error) ?? providerError(error)),
        };
      default:
        return { callId, type: 'ended', reason: 'completed' };
    }
  }

  #warning(callId: string, { name, type }: CallQualityWarningEvent): CallEvent | undefined {
    const cleared = type === this.#sinch.CallQualityWarningEventType.Recover;
    switch (name) {
      case 'missingMediaStream':
        return { callId, type: cleared ? 'reconnected' : 'reconnecting' };
      case 'highInboundJitter':
        return { callId, type: 'qualityWarning', warning: { metric: 'jitter', cleared } };
      case 'highInboundPacketLoss':
        return { callId, type: 'qualityWarning', warning: { metric: 'packetLoss', cleared } };
      case 'highRemoteInboundRtt':
        return { callId, type: 'qualityWarning', warning: { metric: 'rtt', cleared } };
      default:
        return undefined;
    }
  }

  #emit(event: CallEvent): void {
    for (const listener of this.#callEventListeners) listener(event);
  }
}
