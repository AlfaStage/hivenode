// @vitest-environment node
import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encrypt } from "@/lib/crypto";
import { hashToken } from "@/lib/sms-pilot";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), transaction: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthenticatedUser: mocks.auth }));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: mocks.transaction } }));

const userId = randomUUID();
const nodeId = randomUUID();
const deviceId = randomUUID();
const secret = "test-only-proxy-secret";
const token = `smsd_${"47".repeat(32)}`;
const tx = {
  $queryRaw: vi.fn(), node: { findFirst: vi.fn() }, auditLog: { create: vi.fn() },
  smsPilotDevice: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
};

function pairRequest(body: object) {
  return POST(new Request("https://hivenode.example/api/sms/agent", {
    method: "POST", headers: { Authorization: "Bearer test-session", "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
}

function proxyProof(existingToken = "") {
  const timestamp = Date.now();
  return { action: "auto-pair", nodeId, timestamp, existingToken: existingToken || undefined,
    proof: createHmac("sha256", secret).update(`hivenode-sms-pair-v1.${nodeId}.${timestamp}.${existingToken}`).digest("hex") };
}

describe("Vínculo do SMS no login", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("ENCRYPTION_KEY", "test-sms-auto-pair-encryption-key-of-32-characters");
    vi.stubEnv("SMS_PILOT_LOOKUP_KEY", "13".repeat(32));
    mocks.auth.mockResolvedValue({ userId, version: 2 });
    mocks.transaction.mockImplementation(callback => callback(tx));
    tx.$queryRaw.mockResolvedValue([{ role: "CUSTOMER", disabled: false, sessionVersion: 2, smsBetaAccess: true }]);
    tx.node.findFirst.mockResolvedValue({ id: nodeId, deviceModel: "Filial", tunnelSecret: encrypt(secret) });
    tx.smsPilotDevice.create.mockResolvedValue({ id: deviceId });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("recupera o mesmo vínculo ao repetir o login com o Proxy", async () => {
    const response = await pairRequest(proxyProof());
    expect(response.status).toBe(201);
    const { data } = await response.json();
    tx.smsPilotDevice.findUnique.mockResolvedValue({ id: deviceId, userId, tokenHash: hashToken(data.token), revokedAt: null });
    expect((await (await pairRequest(proxyProof())).json()).data).toEqual(data);
    expect(tx.smsPilotDevice.create).toHaveBeenCalledOnce();
  });

  it("preserva a credencial do gateway legado ao adotar o nome do Proxy", async () => {
    tx.smsPilotDevice.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: deviceId, userId, revokedAt: null, proxyNodeId: null });
    expect((await (await pairRequest(proxyProof(token))).json()).data).toEqual({ id: deviceId, token });
    expect(tx.smsPilotDevice.update).toHaveBeenCalledWith({ where: { id: deviceId }, data: { proxyNodeId: nodeId, gateway: true } });
    expect(tx.smsPilotDevice.create).not.toHaveBeenCalled();
  });

  it("recusa assinatura inválida e vínculo revogado", async () => {
    expect((await pairRequest({ ...proxyProof(), proof: "00".repeat(32) })).status).toBe(403);
    tx.smsPilotDevice.findUnique.mockResolvedValue({ id: deviceId, userId, revokedAt: new Date() });
    expect((await pairRequest(proxyProof())).status).toBe(409);
    expect(tx.smsPilotDevice.create).not.toHaveBeenCalled();
  });

  it("vincula uma conta liberada que usa somente SMS", async () => {
    expect((await pairRequest({ action: "auto-pair-local", token, label: "Android" })).status).toBe(201);
    expect(tx.node.findFirst).not.toHaveBeenCalled();
    expect(tx.smsPilotDevice.create).toHaveBeenCalledWith({ data: { userId, tokenHash: hashToken(token), gateway: true, label: "Android" }, select: { id: true } });
  });
});
