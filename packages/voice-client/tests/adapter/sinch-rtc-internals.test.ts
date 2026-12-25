import { CallClientInstance } from 'sinch-rtc/npm/src/calling/CallClientInstance';
import { DefaultSinchClient } from 'sinch-rtc/npm/src/DefaultSinchClient';
import { DefaultCall } from 'sinch-rtc/npm/src/calling/DefaultCall';
import { DefaultCallClient } from 'sinch-rtc/npm/src/calling/DefaultCallClient';

/**
 * With `incomingCalls.endDialingCall`, the adapter wraps the invite handler of the provider's library and
 * reads two things the handler itself reads. None of it is part of the library's typed surface, so it is
 * checked here against the pinned library: an upgrade that moves any of it fails this test, where the
 * adapter would only go back to never ending a dialing call.
 */
describe('the parts of sinch-rtc the adapter reaches into', () => {
  const instance = CallClientInstance.prototype as unknown as Record<string, unknown>;

  test('the call client hands out its instance, which has the invite handler', () => {
    expect(typeof (DefaultCallClient.prototype as unknown as Record<string, unknown>)['getInstance']).toBe(
      'function',
    );
    expect(typeof instance['onInvite']).toBe('function');
  });

  test('the invite handler is called through the instance, so a wrapped one is the one that runs', () => {
    expect(String(CallClientInstance)).toContain('this.onInvite(');
  });

  test('the handler ignores an invite for another instance, then ends one that finds a call in progress', () => {
    const source = String(instance['onInvite']);
    const addressed = source.indexOf('message.isAddressedToInstance(this.instanceId)');
    const asked = source.indexOf('this.hasActiveCall()');

    expect(addressed).toBeGreaterThan(-1);
    expect(asked).toBeGreaterThan(addressed);
    expect(source).toContain('terminateDueToOngoingCall');
    expect(String(CallClientInstance)).toContain('this.instanceId = instanceId');
  });

  test('calls share one signaling subscription, which the last of them to end cancels', () => {
    expect(String(CallClientInstance)).toMatch(
      /onCallEnded:[\s\S]{0,400}if \(!this\.hasActiveCall\(\)\)\s+this\.cancelSubscription\(\)/,
    );
  });

  test('terminating the client hangs up its calls, so the adapter waits for the last one to end', () => {
    const client = DefaultSinchClient.prototype as unknown as Record<string, unknown>;
    expect(String(client['terminate'])).toContain('this.stop()');
    expect(String(client['stop'])).toContain('this.defaultCallClient.terminateActiveCalls()');
  });

  describe('turning push off', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      Object.assign(globalThis, { localStorage: { getItem: () => null, setItem() {}, removeItem() {} } });
    });
    afterEach(() => {
      jest.useRealTimers();
      Reflect.deleteProperty(globalThis, 'localStorage');
    });

    const turnPushOff = () => {
      const client = new DefaultSinchClient({
        applicationKey: 'key',
        userId: 'user',
        baseUrl: 'https://provider.example',
        mediaManager: {} as never,
      });
      const { instanceController } = client as unknown as {
        instanceController: {
          terminate(): void;
          toggleCapability(capability: string, enabled: boolean): void;
          updateInstance(): Promise<void>;
        };
      };
      instanceController.toggleCapability('push.4', true);
      jest.runAllTimers();
      const updateInstance = jest.spyOn(instanceController, 'updateInstance').mockResolvedValue();
      void client.disableManagedPushSupport();
      return { instanceController, updateInstance };
    };

    test('updates the instance a moment later, which the next client for the user reuses', () => {
      const { updateInstance } = turnPushOff();
      jest.runAllTimers();
      expect(updateInstance).toHaveBeenCalledTimes(1);
    });

    test('leaves the instance alone once its controller is terminated', () => {
      const { instanceController, updateInstance } = turnPushOff();
      instanceController.terminate();
      jest.runAllTimers();
      expect(updateInstance).not.toHaveBeenCalled();
    });
  });
});

/** The digits `sendDigits()` takes are the ones the library takes, so its rule is checked here too. */
describe('the digits sinch-rtc takes', () => {
  const send = (digits: string) => {
    const insertDtmf = jest.fn(async () => true);
    DefaultCall.prototype.sendDtmf.call({ peerConnectionClient: { insertDtmf } } as never, digits);
    return insertDtmf;
  };

  test('a comma is a pause, handed to the browser with the digits around it', () => {
    expect(send('1,2#')).toHaveBeenCalledWith('1,2#');
  });

  test('anything else is refused', () => {
    expect(() => send('12x')).toThrow('Invalid DTMF keys');
  });
});
