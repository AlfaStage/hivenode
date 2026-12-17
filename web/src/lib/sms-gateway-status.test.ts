import { describe, expect, it } from "vitest";
import { gatewayAvailability, gatewayHeartbeatTimeoutMs } from "./sms-gateway-status";

describe("SMS gateway availability", () => {
  const now = Date.now();
  const gateway = { gateway: true, gatewayEnabled: true, gatewayPausedRemotely: false,
    lastSeenAt: new Date(now), availableSimCount: 1 };

  it("requires a fresh heartbeat and a usable chip", () => {
    expect(gatewayAvailability(gateway, now + gatewayHeartbeatTimeoutMs - 1)).toBe("ONLINE");
    expect(gatewayAvailability(gateway, now + gatewayHeartbeatTimeoutMs)).toBe("OFFLINE");
    expect(gatewayAvailability({ ...gateway, lastSeenAt: null }, now)).toBe("OFFLINE");
    expect(gatewayAvailability({ ...gateway, availableSimCount: 0 }, now)).toBe("NO_SIM");
  });

  it("reports a pause and local deactivation separately", () => {
    const paused = { ...gateway, gatewayPausedRemotely: true };
    expect(gatewayAvailability(paused, now)).toBe("PAUSED");
    expect(gatewayAvailability(paused, now + gatewayHeartbeatTimeoutMs)).toBe("OFFLINE");
    expect(gatewayAvailability({ ...paused, gatewayEnabled: false }, now)).toBe("INACTIVE");
  });
});
