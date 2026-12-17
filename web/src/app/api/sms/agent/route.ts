import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-utils";
import { inboxEvents, saveSmsInboxEvents, smsInboxRules } from "@/lib/sms-inbox";
import { getAuthenticatedUser } from "@/lib/auth";
import { decrypt } from "@/lib/crypto";
import { prisma } from "@/lib/prisma";
import { gatewayConsentVersion, gatewayOptOuts, gatewaySims, optOutKnownContacts, recordGatewaySend, updateGatewaySims } from "@/lib/sms-gateway";
import {
  bindingId, bindingList, cancelPending, consentVersion, destinationFingerprint, expireMessages, hashToken,
  isAdmitted, lockOwner, opaqueToken, privateHash, realSendEnabled, reviewedDestinations, signGrant,
} from "@/lib/sms-pilot";

const eventCode = z.enum([
  "PERMISSION_REQUIRED", "SIM_UNAVAILABLE", "RADIO_OFF", "NO_SERVICE", "NETWORK_REJECTED", "NETWORK_ERROR",
  "PLATFORM_LIMIT", "PREMIUM_BLOCKED", "MODEM_ERROR", "MESSAGE_TOO_LONG", "INVOCATION_UNCERTAIN", "OPTED_OUT",
]);
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("pair"), code: z.string().regex(/^smsp_[a-f0-9]{64}$/), label: z.string().trim().min(1).max(60) }),
  z.strictObject({ action: z.literal("auto-pair"), nodeId: z.uuid(), timestamp: z.number().int().positive(),
    proof: z.string().regex(/^[a-f0-9]{64}$/), existingToken: z.string().regex(/^smsd_[a-f0-9]{64}$/).optional() }),
  z.strictObject({ action: z.literal("auto-pair-local"), token: z.string().regex(/^smsd_[a-f0-9]{64}$/), label: z.string().trim().min(1).max(60) }),
  z.strictObject({ action: z.literal("poll"), bindings: bindingList, activeBinding: bindingId.nullable(),
    consentVersion: z.literal(consentVersion).nullable() }),
  z.strictObject({ action: z.literal("gateway-sync"), sims: gatewaySims, optOuts: gatewayOptOuts,
    consentVersion: z.literal(gatewayConsentVersion) }),
  z.strictObject({ action: z.literal("pause") }),
  z.strictObject({ action: z.literal("gateway-inbox-rules") }),
  z.strictObject({ action: z.literal("gateway-inbox-events"), events: inboxEvents }),
  z.strictObject({ action: z.literal("event"), messageId: z.uuid(), version: z.number().int().min(1).max(30),
    total: z.number().int().min(0).max(3), sent: z.number().int().min(0).max(3),
    delivered: z.number().int().min(0).max(3), failed: z.number().int().min(0).max(3), code: eventCode.nullable(),
  }).refine(event => event.delivered <= event.sent && event.sent + event.failed <= event.total),
]);

export async function POST(request: Request) {
  try {
    const data = command.parse(await request.json());
    if (data.action === "auto-pair" || data.action === "auto-pair-local") {
      const profile = request.headers.has("authorization") ? await getAuthenticatedUser() : null;
      if (!profile) return apiError("Faça login para continuar", 401);
      if (data.action === "auto-pair" && Math.abs(Date.now() - data.timestamp) > 120_000) return apiError("A assinatura de vínculo expirou", 400);
      return await prisma.$transaction(async tx => {
        const owner = await lockOwner(tx, profile.userId);
        if (!isAdmitted(owner) || owner?.sessionVersion !== profile.version) return apiError("SMS Beta indisponível nesta conta", 403);
        if (data.action === "auto-pair-local") {
          const tokenHash = hashToken(data.token);
          const existing = await tx.smsPilotDevice.findUnique({ where: { tokenHash } });
          if (existing) return existing.userId === profile.userId && !existing.revokedAt
            ? apiSuccess({ id: existing.id, token: data.token }) : apiError("Vínculo de SMS indisponível", 409);
          const device = await tx.smsPilotDevice.create({ data: { userId: profile.userId, label: data.label, gateway: true, tokenHash }, select: { id: true } });
          await tx.auditLog.create({ data: { actorId: profile.userId, action: "sms_pilot.device_pair", targetId: device.id } });
          return apiSuccess({ ...device, token: data.token }, 201);
        }
        const node = await tx.node.findFirst({ where: { id: data.nodeId, userId: profile.userId, visibility: "PRIVATE", status: { not: "BLOCKED" },
          type: { in: ["BYOD", "MASTER_MOBILE"] } }, select: { id: true, deviceModel: true, tunnelSecret: true } });
        if (!node?.tunnelSecret) return apiError("Vincule este Android à conta HiveNode", 404);
        const secret = decrypt(node.tunnelSecret);
        const expected = createHmac("sha256", secret).update(`hivenode-sms-pair-v1.${node.id}.${data.timestamp}.${data.existingToken ?? ""}`).digest();
        if (!timingSafeEqual(expected, Buffer.from(data.proof, "hex"))) return apiError("Vínculo do aparelho inválido", 403);
        const linked = await tx.smsPilotDevice.findUnique({ where: { proxyNodeId: node.id } });
        if (linked && (linked.userId !== profile.userId || linked.revokedAt)) return apiError("Vínculo de SMS indisponível", 409);
        const existing = data.existingToken ? await tx.smsPilotDevice.findUnique({ where: { tokenHash: hashToken(data.existingToken) } }) : null;
        if (existing && (existing.userId !== profile.userId || existing.revokedAt || (existing.proxyNodeId && existing.proxyNodeId !== node.id) ||
            (linked && linked.id !== existing.id))) return apiError("O vínculo existente pertence a outro aparelho ou foi revogado", 409);
        if (existing && data.existingToken) {
          if (!existing.proxyNodeId || !existing.gateway) await tx.smsPilotDevice.update({ where: { id: existing.id }, data: { proxyNodeId: node.id, gateway: true } });
          return apiSuccess({ id: existing.id, token: data.existingToken });
        }
        const token = `smsd_${privateHash(["sms-device-via-proxy-v1", profile.userId, node.id, secret])}`;
        if (linked) return linked.tokenHash === hashToken(token) ? apiSuccess({ id: linked.id, token })
          : apiError("O vínculo deste gateway precisa ser revisado no painel", 409);
        const device = await tx.smsPilotDevice.create({ data: { userId: profile.userId, proxyNodeId: node.id,
          label: (node.deviceModel || "HiveNode Android").slice(0, 60), gateway: true, tokenHash: hashToken(token) }, select: { id: true } });
        await tx.auditLog.create({ data: { actorId: profile.userId, action: "sms_pilot.device_pair", targetId: device.id } });
        return apiSuccess({ ...device, token }, 201);
      });
    }
    if (data.action === "pair") {
      const profile = request.headers.has("authorization") ? await getAuthenticatedUser() : null;
      if (request.headers.has("authorization") && !profile) return apiError("Faça login para continuar", 401);
      const codeHash = hashToken(data.code);
      return await prisma.$transaction(async tx => {
        const pair = await tx.smsPilotPair.findUnique({ where: { codeHash } });
        if (!pair || (profile && profile.userId !== pair.userId)) return apiError("Código inválido ou de outra conta", 404);
        const owner = await lockOwner(tx, pair.userId);
        if (!isAdmitted(owner) || (profile && profile.version !== owner?.sessionVersion)) {
          return apiError("Código inválido ou expirado", 404);
        }
        const used = await tx.smsPilotPair.deleteMany({ where: { codeHash, expiresAt: { gt: new Date() } } });
        if (!used.count) return apiError("Código inválido ou expirado", 404);
        const token = opaqueToken("smsd_");
        const device = await tx.smsPilotDevice.create({
          data: { userId: pair.userId, label: data.label, tokenHash: hashToken(token) }, select: { id: true },
        });
        await tx.auditLog.create({ data: { actorId: pair.userId, action: "sms_pilot.device_pair", targetId: device.id } });
        return apiSuccess({ ...device, token }, 201);
      });
    }

    const authorization = request.headers.get("authorization");
    if (!authorization?.match(/^Bearer smsd_[a-f0-9]{64}$/)) return apiError("Vincule o aparelho novamente", 401);
    const agentToken = authorization.slice(7);
    const tokenHash = hashToken(agentToken);
    return await prisma.$transaction(async tx => {
      const target = await tx.smsPilotDevice.findUnique({ where: { tokenHash }, select: { id: true, userId: true } });
      if (!target) return apiError("Vincule o aparelho novamente", 401);
      const owner = await lockOwner(tx, target.userId);
      const device = await tx.smsPilotDevice.findUnique({ where: { id: target.id } });
      if (!device) return apiError("Vincule o aparelho novamente", 401);

      if (data.action === "event") {
        const message = await tx.smsPilotMessage.findFirst({ where: { id: data.messageId, deviceId: device.id } });
        if (!message || !message.grantExpiresAt) return apiError("Tentativa não encontrada", 404);
        if (data.version <= message.eventVersion) return apiSuccess({ received: true });
        if (data.sent < message.sentParts || data.delivered < message.deliveredParts || data.failed < message.failedParts ||
            (message.totalParts > 0 && data.total !== message.totalParts)) {
          return apiError("O relato anterior já contém contagens mais recentes", 409);
        }
        const allCallbacks = data.total > 0 && data.sent + data.failed === data.total;
        const state = data.code === "OPTED_OUT" && data.total === 0 ? "CANCELED"
          : data.total > 0 && data.delivered === data.total ? "DELIVERED"
          : allCallbacks && data.sent === data.total ? "SENT"
          : allCallbacks && data.sent > 0 ? "PARTIAL"
          : allCallbacks || (data.total === 0 && data.code && data.code !== "INVOCATION_UNCERTAIN") ? "FAILED"
          : data.code === "INVOCATION_UNCERTAIN" || message.state === "UNKNOWN" ||
            Date.now() - message.grantExpiresAt.getTime() >= 120_000 ? "UNKNOWN" : "AUTHORIZED";
        await tx.smsPilotMessage.update({ where: { id: message.id }, data: {
          state, sentParts: data.sent, deliveredParts: data.delivered, failedParts: data.failed,
          totalParts: data.total, errorCode: data.code, eventVersion: data.version,
        } });
        if (device.gateway && !message.sentParts && data.sent > 0 && message.destinationHash) {
          await recordGatewaySend(tx, device.userId, device.id, message.bindingId, message.destinationHash, new Date());
        }
        if (state !== message.state) await tx.auditLog.create({ data: { actorId: device.userId,
          action: "sms_pilot.agent_event", targetId: message.id, metadata: { state, version: data.version } } });
        return apiSuccess({ received: true });
      }

      if (!isAdmitted(owner) || device.revokedAt) return apiError("Aparelho ou conta sem acesso", 403);
      if (data.action === "gateway-inbox-rules" || data.action === "gateway-inbox-events") {
        if (!device.gateway || !device.gatewayEnabled) return apiError("Gateway inativo", 409);
        const now = new Date();
        if (data.action === "gateway-inbox-rules") {
          return apiSuccess({ rules: await smsInboxRules(tx, device.userId, device.id, agentToken, now) });
        }
        await saveSmsInboxEvents(tx, device.userId, device.id, data.events, now);
        return apiSuccess({ received: true });
      }
      if (data.action === "pause") {
        await tx.smsPilotDevice.update({ where: { id: device.id }, data: { consentVersion: null, selectedBinding: null,
          lastSeenAt: device.gateway ? new Date() : null, gatewayEnabled: false } });
        if (!device.gateway) await cancelPending(tx, device.userId, device.id);
        return apiSuccess({ paused: true });
      }

      const now = new Date();
      let allowedBindings: string[];
      let approved: ReturnType<typeof reviewedDestinations> = [];
      const gateway = data.action === "gateway-sync";
      if (gateway) {
        if (!device.gateway) await cancelPending(tx, device.userId, device.id);
        await updateGatewaySims(tx, device.id, device.userId, data.sims);
        await optOutKnownContacts(tx, device.userId, data.optOuts, now);
        await tx.smsPilotDevice.update({ where: { id: device.id }, data: { gateway: true, gatewayEnabled: true, lastSeenAt: now } });
        if (device.gatewayPausedRemotely) return apiSuccess({ status: "REMOTE_PAUSED", grant: null });
        allowedBindings = data.sims.map(sim => sim.id);
      } else {
        if (device.gateway) return apiSuccess({ status: "SERVICE_PAUSED", grant: null });
        const missing = (id: string | null) => id !== null && !data.bindings.some(line => line.id === id);
        const inventoryChanged = missing(device.approvedBinding) || missing(device.pendingBinding);
        await tx.smsPilotDevice.update({ where: { id: device.id }, data: {
          lastSeenAt: now, bindings: data.bindings, consentVersion: data.consentVersion, selectedBinding: data.activeBinding,
          ...(inventoryChanged ? { approvedBinding: null, approvedAt: null, pendingBinding: null,
            destinationHash: null, destinationMask: null, approvedDestinations: [] } : {}),
        } });
        if (inventoryChanged) await cancelPending(tx, device.userId, device.id);

        approved = inventoryChanged ? [] : reviewedDestinations(device);
        if (!realSendEnabled()) return apiSuccess({ status: "SERVICE_PAUSED", grant: null });
        if (!approved.length) return apiSuccess({ status: "APPROVAL_REQUIRED", grant: null });
        if (data.consentVersion !== consentVersion || !data.activeBinding || device.approvedBinding !== data.activeBinding || missing(data.activeBinding)) {
          return apiSuccess({ status: "SIM_NOT_SELECTED", grant: null });
        }
        allowedBindings = [data.activeBinding];
      }
      if (!realSendEnabled()) return apiSuccess({ status: "SERVICE_PAUSED", grant: null });
      if (!allowedBindings.length) return apiSuccess({ status: "SIM_UNAVAILABLE", grant: null });

      await expireMessages(tx, now, device.userId);
      const outstanding = await tx.smsPilotMessage.findFirst({ where: { deviceId: device.id, state: "AUTHORIZED" }, select: { id: true } });
      if (outstanding) return apiSuccess({ status: "WAITING_MODEM", grant: null });
      const message = await tx.smsPilotMessage.findFirst({
        where: { deviceId: device.id, userId: device.userId, state: "QUEUED", expiresAt: { gt: now }, bindingId: { in: allowedBindings } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      if (!message?.encryptedPayload) return apiSuccess({ status: "READY", grant: null });
      const { to, text } = z.object({ to: z.string(), text: z.string() }).parse(JSON.parse(decrypt(message.encryptedPayload)));
      const hash = destinationFingerprint(device.userId, to);
      const contact = await tx.smsGatewayContact.findUnique({
        where: { userId_destinationHash: { userId: device.userId, destinationHash: hash } }, select: { optedOutAt: true },
      });
      if (contact?.optedOutAt || (gateway ? !contact : !approved.some(item => item.hash === hash))) {
        await tx.smsPilotMessage.update({ where: { id: message.id }, data: { state: "CANCELED", encryptedPayload: null,
          ...(contact?.optedOutAt ? { errorCode: "OPTED_OUT" } : {}) } });
        return apiSuccess({ status: "READY", grant: null });
      }
      const grantExpiresAt = new Date(now.getTime() + 30_000);
      const payload = Buffer.from(JSON.stringify({ id: message.id, deviceId: device.id, bindingId: message.bindingId, to, text,
        issuedAt: now.getTime(), expiresAt: grantExpiresAt.getTime() })).toString("base64url");
      const claimed = await tx.smsPilotMessage.updateMany({
        where: { id: message.id, state: "QUEUED", expiresAt: { gt: new Date() } },
        data: { state: "AUTHORIZED", grantExpiresAt, encryptedPayload: null },
      });
      if (!claimed.count) return apiSuccess({ status: "READY", grant: null });
      await tx.auditLog.create({ data: { actorId: device.userId, action: "sms_pilot.authorize", targetId: message.id,
        metadata: { deviceId: device.id, bindingId: message.bindingId } } });
      return apiSuccess({ status: "READY", grant: { payload, signature: signGrant(agentToken, payload) } });
    });
  } catch (error) {
    return handleApiError(error);
  }
}
