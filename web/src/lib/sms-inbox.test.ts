// @vitest-environment node
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decrypt } from "@/lib/crypto";
import { inboxAddressKey, inboxEvents, replyPreview, saveSmsInboxEvents } from "@/lib/sms-inbox";

afterEach(() => vi.unstubAllEnvs());

describe("SMS inbox", () => {
  it("filters authentication texts and redacts identifiers in related replies", () => {
    expect(replyPreview("Seu código de verificação é ABCD")).toBeNull();
    expect(replyPreview("Código de acesso: WXYZ")).toBeNull();
    expect(replyPreview("Sim. Ref 123456 e contato nome@example.com, veja https://example.com/privado"))
      .toBe("Sim. Ref [número] e contato [e-mail], veja [link]");
  });

  it("uses different address keys for the same number on different devices", () => {
    const number = "+5511999999999";
    expect(inboxAddressKey("own-agent", number)).toMatch(/^[0-9a-f]{64}$/);
    expect(inboxAddressKey("own-agent", number)).not.toBe(inboxAddressKey("other-agent", number));
  });

  it("accepts matching chip replies, drops protected or unrelated content and leaves uncertain alerts unlinked", async () => {
    vi.stubEnv("ENCRYPTION_KEY", "local-sms-test-encryption-key-at-least-32-characters");
    const now = new Date("2026-12-17T12:00:00Z");
    const deviceId = randomUUID();
    const userId = randomUUID();
    const anchorId = randomUUID();
    const simId = randomUUID();
    const findMany = vi.fn().mockResolvedValue([{
      id: anchorId,
      bindingId: simId,
      grantExpiresAt: new Date(now.getTime() - 60_000),
      sentParts: 1,
      maskedDestination: "+55 •••• 9999",
    }]);
    const createMany = vi.fn().mockResolvedValue({ count: 2 });
    const tx = { smsPilotMessage: { findMany }, smsInboxEvent: { createMany } } as unknown as Prisma.TransactionClient;
    const base = { anchorId, simId, linked: true, receivedAt: now.getTime() - 10_000 };
    const replyId = randomUUID();
    const alertId = randomUUID();
    const inputs = inboxEvents.parse([
      { ...base, id: replyId, kind: "REPLY", text: "Confirmado 1234" },
      { ...base, id: alertId, kind: "NETWORK_NOTICE", linked: false },
      { ...base, id: randomUUID(), kind: "REPLY", text: "Sua senha é ABCD" },
      { ...base, id: randomUUID(), kind: "REPLY", text: "Outro chip", simId: randomUUID() },
      { ...base, id: randomUUID(), kind: "REPLY", text: "Fora da conta", anchorId: randomUUID() },
      { ...base, id: randomUUID(), kind: "REPLY", text: "Antes do envio", receivedAt: now.getTime() - 100_000 },
    ]);
    await saveSmsInboxEvents(tx, userId, deviceId, inputs, now);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId, deviceId }) }));
    expect(createMany).toHaveBeenCalledOnce();
    const [write] = createMany.mock.calls[0];
    expect(write.skipDuplicates).toBe(true);
    expect(write.data).toHaveLength(2);
    expect(write.data[0]).toMatchObject({ id: replyId, deviceId, messageId: anchorId, correspondent: "+55 •••• 9999" });
    expect(decrypt(write.data[0].encryptedPreview)).toBe("Confirmado [número]");
    expect(write.data[1]).toMatchObject({ id: alertId, deviceId, messageId: null, correspondent: null, encryptedPreview: null });
  });
});
