CREATE TYPE "SmsInboxKind" AS ENUM ('REPLY', 'NETWORK_NOTICE');

CREATE TABLE "sms_inbox_events" (
  "id" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "messageId" TEXT,
  "kind" "SmsInboxKind" NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL,
  "correspondent" TEXT,
  "encryptedPreview" TEXT,
  CONSTRAINT "sms_inbox_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "sms_inbox_events_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "sms_pilot_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "sms_inbox_events_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "sms_pilot_messages"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "sms_inbox_events_deviceId_receivedAt_id_idx" ON "sms_inbox_events"("deviceId", "receivedAt", "id");
CREATE INDEX "sms_inbox_events_receivedAt_idx" ON "sms_inbox_events"("receivedAt");
CREATE INDEX "sms_inbox_events_messageId_idx" ON "sms_inbox_events"("messageId");
