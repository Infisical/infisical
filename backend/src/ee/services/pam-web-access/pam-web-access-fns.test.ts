import { EventBusServiceEvents, TEventBusEvent, TEventBusSubscriber } from "../event-bus/event-bus-types";
import { createSessionTerminationRegistry } from "./pam-web-access-fns";

const fakeEventBus = () => {
  let subscriber: TEventBusSubscriber | null = null;
  return {
    subscribe: (type: EventBusServiceEvents, callback: TEventBusSubscriber) => {
      expect(type).toBe(EventBusServiceEvents.PamSessionTerminated);
      subscriber = callback;
      return () => {};
    },
    publish: (payload: unknown) => {
      void subscriber?.({
        type: EventBusServiceEvents.PamSessionTerminated,
        timestamp: new Date().toISOString(),
        sourceContainer: "other",
        payload
      } as TEventBusEvent);
    }
  };
};

const sessionId = "6f1f5bfa-4d8e-4b1f-9a8e-2f5c3c1d7a10";
const otherSessionId = "0b6a2e2c-1f7d-4f4b-8d6e-5a9c7e3b2d11";

describe("createSessionTerminationRegistry", () => {
  test("ends the socket registered for the terminated session and no other", () => {
    const bus = fakeEventBus();
    const registry = createSessionTerminationRegistry(bus);
    const ended = vi.fn();
    const untouched = vi.fn();
    registry.register(sessionId, ended);
    registry.register(otherSessionId, untouched);

    bus.publish({ sessionId });

    expect(ended).toHaveBeenCalledOnce();
    expect(untouched).not.toHaveBeenCalled();
  });

  test("ignores a session that was unregistered when its socket closed", () => {
    const bus = fakeEventBus();
    const registry = createSessionTerminationRegistry(bus);
    const ended = vi.fn();
    const unregister = registry.register(sessionId, ended);
    unregister();

    bus.publish({ sessionId });

    expect(ended).not.toHaveBeenCalled();
  });

  test("keeps a newer socket's handler when an older one for the same session unregisters", () => {
    const bus = fakeEventBus();
    const registry = createSessionTerminationRegistry(bus);
    const older = vi.fn();
    const newer = vi.fn();
    const unregisterOlder = registry.register(sessionId, older);
    registry.register(sessionId, newer);
    unregisterOlder();

    bus.publish({ sessionId });

    expect(newer).toHaveBeenCalledOnce();
    expect(older).not.toHaveBeenCalled();
  });

  test("ignores a payload that names no session", () => {
    const bus = fakeEventBus();
    const registry = createSessionTerminationRegistry(bus);
    const ended = vi.fn();
    registry.register(sessionId, ended);

    bus.publish({ session: sessionId });
    bus.publish("not an object");

    expect(ended).not.toHaveBeenCalled();
  });
});
