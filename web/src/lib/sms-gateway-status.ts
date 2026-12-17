export const gatewayHeartbeatTimeoutMs = 45_000;

export function gatewayAvailability(device: {
  gateway: boolean;
  gatewayEnabled: boolean;
  gatewayPausedRemotely: boolean;
  lastSeenAt: Date | null;
  availableSimCount: number;
}, now: number) {
  if (!device.gateway || !device.gatewayEnabled) return "INACTIVE";
  if (!device.lastSeenAt || now - device.lastSeenAt.getTime() >= gatewayHeartbeatTimeoutMs) return "OFFLINE";
  if (device.gatewayPausedRemotely) return "PAUSED";
  return device.availableSimCount > 0 ? "ONLINE" : "NO_SIM";
}
