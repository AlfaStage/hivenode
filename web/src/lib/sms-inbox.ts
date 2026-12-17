import { createHmac } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { createBatchDecryptor, encrypt } from "@/lib/crypto";

export const smsInboxRetention = 30 * 86_400_000;
const grantDuration = 30_000;
const noticeWindow = 15 * 60_000;

const common = { id: z.uuid(), anchorId: z.uuid(), simId: z.uuid(), receivedAt: z.number().int().positive(), linked: z.boolean() };
export const inboxEvents = z.array(z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("REPLY"), text: z.string().trim().min(1).max(320) }),
  z.strictObject({ ...common, kind: z.literal("NETWORK_NOTICE") }),
])).max(25);

export function inboxAddressKey(agentToken: string, number: string) {
  return createHmac("sha256", agentToken).update("hivenode-sms-inbox-v1." + number).digest("hex");
}

export function replyPreview(text: string): string | null {
  const normalized = text.normalize("NFD").replace(/\p{M}/gu, "");
  if (/\b(otp|pin|senha|password|2fa|pix|token|passcode|verificacao|verification|autenticacao|authentication|codigo de seguranca|codigo de acesso)\b/iu.test(normalized)) return null;
  const sanitized = text.replace(/(?:https?:\/\/|www\.)\S+/giu, "[link]")
    .replace(/\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/giu, "[e-mail]")
    .replace(/(?:\d[ .()-]?){3,}\d/gu, "[número]").trim();
  return sanitized || null;
}

export async function smsInboxRules(tx: Prisma.TransactionClient, userId: string, deviceId: string, agentToken: string, now: Date) {
  const attempts = await tx.smsPilotMessage.findMany({
    where: { userId, deviceId, grantExpiresAt: { gte: new Date(now.getTime() - smsInboxRetention) }, destinationHash: { not: null } },
    select: { id: true, bindingId: true, destinationHash: true, grantExpiresAt: true, sentParts: true },
    orderBy: { grantExpiresAt: "desc" },
  });
  if (!attempts.length) return [];
  const contacts = await tx.smsGatewayContact.findMany({
    where: { userId, encryptedNumber: { not: null } },
    select: { destinationHash: true, encryptedNumber: true },
  });
  const numbers = new Map(contacts.map(contact => [contact.destinationHash, contact.encryptedNumber]));
  const hashes = new Map<string, string>();
  const decryptNumber = createBatchDecryptor();
  return attempts.flatMap(attempt => {
    if (!attempt.destinationHash || !attempt.grantExpiresAt) return [];
    let key = hashes.get(attempt.destinationHash);
    if (!key) {
      const encrypted = numbers.get(attempt.destinationHash);
      if (!encrypted) return [];
      const number = decryptNumber(encrypted);
      if (!number) return [];
      key = inboxAddressKey(agentToken, number);
      hashes.set(attempt.destinationHash, key);
    }
    return [{ id: attempt.id, simId: attempt.bindingId, addressKey: key, at: attempt.grantExpiresAt.getTime() - grantDuration,
      sent: attempt.sentParts > 0 }];
  });
}

export async function saveSmsInboxEvents(
  tx: Prisma.TransactionClient, userId: string, deviceId: string, events: z.infer<typeof inboxEvents>, now: Date,
) {
  const anchors = await tx.smsPilotMessage.findMany({
    where: { userId, deviceId, id: { in: events.map(event => event.anchorId) } },
    select: { id: true, bindingId: true, grantExpiresAt: true, sentParts: true, maskedDestination: true },
  });
  const byId = new Map(anchors.map(anchor => [anchor.id, anchor]));
  const accepted = events.flatMap(event => {
    const anchor = byId.get(event.anchorId);
    if (!anchor?.grantExpiresAt || anchor.bindingId !== event.simId) return [];
    const elapsed = event.receivedAt - (anchor.grantExpiresAt.getTime() - grantDuration);
    if (elapsed < 0 || elapsed > smsInboxRetention || event.receivedAt > now.getTime() ||
        now.getTime() - event.receivedAt > smsInboxRetention ||
        (event.kind === "REPLY" && !anchor.sentParts) ||
        (event.kind === "NETWORK_NOTICE" && !event.linked && elapsed > noticeWindow)) return [];
    const preview = event.kind === "REPLY" ? replyPreview(event.text) : null;
    if (event.kind === "REPLY" && !preview) return [];
    return [{
      id: event.id, deviceId, receivedAt: new Date(event.receivedAt), kind: event.kind,
      messageId: event.linked ? anchor.id : null,
      correspondent: event.kind === "REPLY" || event.linked ? anchor.maskedDestination : null,
      encryptedPreview: preview ? encrypt(preview) : null,
    }];
  });
  if (accepted.length) await tx.smsInboxEvent.createMany({ data: accepted, skipDuplicates: true });
}
