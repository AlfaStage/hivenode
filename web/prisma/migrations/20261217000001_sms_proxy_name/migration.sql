ALTER TABLE "sms_pilot_devices" ADD COLUMN "proxyNodeId" TEXT;

CREATE UNIQUE INDEX "sms_pilot_devices_proxyNodeId_key" ON "sms_pilot_devices"("proxyNodeId");

ALTER TABLE "sms_pilot_devices" ADD CONSTRAINT "sms_pilot_devices_proxyNodeId_fkey"
  FOREIGN KEY ("proxyNodeId") REFERENCES "nodes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
