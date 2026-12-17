import { z } from "zod";
import { apiError, apiSuccess } from "@/lib/api-utils";
import { createBatchDecryptor } from "@/lib/crypto";
import { smsInboxRetention } from "@/lib/sms-inbox";
import { withPilotAccess } from "@/lib/sms-pilot";

export async function GET(request: Request) {
  return withPilotAccess(request, false, async (tx, userId) => {
    const after = z.uuid().nullable().parse(new URL(request.url).searchParams.get("after"));
    const where = { device: { userId }, receivedAt: { gte: new Date(Date.now() - smsInboxRetention) } };
    if (after && !await tx.smsInboxEvent.findFirst({ where: { ...where, id: after }, select: { id: true } })) {
      return apiError("Página não encontrada", 404);
    }
    const records = await tx.smsInboxEvent.findMany({
      where, ...(after ? { cursor: { id: after }, skip: 1 } : {}),
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }], take: 51,
      select: { id: true, messageId: true, kind: true, receivedAt: true, correspondent: true, encryptedPreview: true,
        device: { select: { label: true, proxyNode: { select: { userId: true, visibility: true, deviceModel: true } } } } },
    });
    const decryptPreview = createBatchDecryptor();
    return apiSuccess({
      events: records.slice(0, 50).map(({ encryptedPreview, device, ...record }) => {
        const proxy = device.proxyNode;
        const label = proxy?.userId === userId && proxy.visibility === "PRIVATE" ? proxy.deviceModel || device.label : device.label;
        return { ...record, device: { label }, preview: encryptedPreview ? decryptPreview(encryptedPreview) : null };
      }),
      nextCursor: records.length > 50 ? records[49].id : null,
    });
  });
}
