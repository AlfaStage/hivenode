import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID, randomBytes, createHmac } from "node:crypto";
import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import path from "node:path";
import { createRequire } from "node:module";

import "./test-env";

const base = "http://127.0.0.1:3100";
const children: ChildProcess[] = [];
const outputTail: string[] = [];
const sockets: net.Socket[] = [];
const require = createRequire(import.meta.url);
const WebSocket = require("../../hivedocker/node_modules/ws");
const devices: InstanceType<typeof WebSocket>[] = [];
let checks = 0;
function check(name: string) { console.log(`PASS ${++checks}: ${name}`); }
function launch(command: string, args: string[], cwd: string) {
  const child = spawn(command, args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", data => { if (process.env.TEST_VERBOSE) process.stdout.write(data); });
  child.stderr?.on("data", data => { if (process.env.TEST_VERBOSE) process.stderr.write(data); });
  child.on("error", error => { outputTail.push(String(error)); });
  child.on("exit", code => { if (code) outputTail.push(command + " exited with " + code); });
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", data => {
    outputTail.push(data.toString()); if (outputTail.length > 100) outputTail.shift();
  });
  children.push(child); return child;
}
async function waitHealth(url: string) {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(url, { signal: AbortSignal.timeout(2000) })).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error(`Health timeout: ${url}\n${outputTail.join("")}`);
}
async function request(route: string, method = "GET", body?: unknown, token?: string, expected = 200, headers?: Record<string, string>) {
  const response = await fetch(base + route, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json();
  assert.equal(response.status, expected, `${method} ${route}: ${JSON.stringify(result)}`);
  return result.data;
}
async function readBytes(socket: net.Socket, length: number): Promise<Buffer> {
  const parts: Buffer[] = []; let size = 0;
  while (size < length) {
    const data = socket.read(length - size) as Buffer | null;
    if (data) { parts.push(data); size += data.length; }
    else { await Promise.race([once(socket, "readable"), new Promise((_, reject) => setTimeout(() => reject(new Error("Socket timeout")), 15000).unref())]); }
  }
  return Buffer.concat(parts);
}
async function proxyConnect(user: string, password: string, success = true) {
  const socket = net.connect(11000, "127.0.0.1"); sockets.push(socket); await once(socket, "connect");
  socket.write(Buffer.from([5, 1, 2])); assert.deepEqual(await readBytes(socket, 2), Buffer.from([5, 2]));
  socket.write(Buffer.concat([Buffer.from([1, user.length]), Buffer.from(user), Buffer.from([password.length]), Buffer.from(password)]));
  assert.deepEqual(await readBytes(socket, 2), Buffer.from([1, success ? 0 : 1]));
  if (!success) { socket.destroy(); return socket; }
  const host = Buffer.from("example.org");
  socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([1, 187])]));
  assert.equal((await readBytes(socket, 10))[1], 0);
  return socket;
}
async function device(node: { id: string }, secret: string, marker: string) {
  const timestamp = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", secret).update(`${node.id}:${timestamp}`).digest("hex");
  const ws = new WebSocket(`ws://127.0.0.1:11001/tunnel?nodeId=${node.id}&ts=${timestamp}&sig=${sig}`);
  devices.push(ws); await once(ws, "open");
  ws.on("message", (data: Buffer, binary: boolean) => {
    if (binary) {
      const length = data[0];
      ws.send(Buffer.concat([data.subarray(0, 1 + length), Buffer.from(marker), data.subarray(1 + length)]));
    } else {
      const message = JSON.parse(data.toString());
      if (message.type === "DIAL") {
        assert.equal(message.host, "example.org:443");
        ws.send(JSON.stringify({ type: "DIAL_OK", connId: message.connId }));
      }
    }
  });
  return ws;
}

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { hashPassword, generatePasswordResetToken, generateToken } = await import("../src/lib/auth");
  const { processPaymentEvent } = await import("../src/lib/payment-events");
  try {
    launch(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--port", "3100", "--hostname", "127.0.0.1"], process.cwd());
    await waitHealth(base + "/api/health");
    launch("go", ["run", "./cmd/broker"], path.resolve("../broker"));
    await waitHealth("http://127.0.0.1:11001/health");
    const run = randomUUID().slice(0, 8);
    const password = "Local-Test-Password-123!";
    const a = await request("/api/auth/register", "POST", { email: `${run}-a@alfastage.com.br`, password }, undefined, 201);
    const b = await request("/api/auth/register", "POST", { email: `${run}-b@example.com`, password }, undefined, 201);
    assert.equal(a.user.role, "CUSTOMER"); check("public registration never grants admin");
    const denied = await fetch(base + "/api/admin", { headers: { Authorization: `Bearer ${a.token}` } }); assert.equal(denied.status, 403);
    assert.equal((await fetch(base + "/api/clean")).status, 410); check("admin data and retired reset endpoint protected");
    await request("/api/admin/settings", "GET", undefined, a.token, 403);
    await request("/api/admin/nodes/" + randomUUID(), "PUT", { status: "BLOCKED" }, a.token, 403);
    await request("/api/admin/users/" + randomUUID(), "DELETE", undefined, a.token, 403);
    check("administrative mutation endpoints preserve HTTP authorization semantics");
    const admin = await prisma.user.create({ data: { email: `${run}-admin@example.com`, passwordHash: await hashPassword(password), role: "ADMIN" } });
    const login = await request("/api/auth/login", "POST", { email: admin.email, password });
    const pilot = "/api/sms/pilot";
    const sms = pilot + "/messages";
    const agent = "/api/sms/agent";
    const adminUser = `/api/admin/users/${a.user.id}`;
    await request(sms, "GET", undefined, undefined, 401);
    await request(sms, "GET", undefined, a.token, 404);
    await request(sms, "GET", undefined, login.token);
    await request(adminUser, "PATCH", { smsBetaAccess: true }, a.token, 403);
    await request(adminUser, "PATCH", { smsBetaAccess: true }, login.token, 403, { Origin: "https://example.com" });
    await request(adminUser, "PATCH", { smsBetaAccess: true }, login.token);
    const deviceToken = await generateToken(a.user.id, "CUSTOMER", undefined, 0, "device");
    await request(sms, "GET", undefined, deviceToken, 404);
    check("SMS beta grants require an admin and never elevate device tokens");

    const { encrypt } = await import("../src/lib/crypto");
    const pairSecret = randomBytes(32).toString("hex");
    const linkedProxy = await prisma.node.create({ data: { userId: a.user.id, type: "BYOD", visibility: "PRIVATE",
      deviceModel: "Android da filial", tunnelSecret: encrypt(pairSecret) } });
    const timestamp = Date.now();
    const autoPair = { action: "auto-pair", nodeId: linkedProxy.id, timestamp,
      proof: createHmac("sha256", pairSecret).update(`hivenode-sms-pair-v1.${linkedProxy.id}.${timestamp}.`).digest("hex") };
    await request(agent, "POST", { ...autoPair, proof: "00".repeat(32) }, deviceToken, 403);
    const autoGateway = await request(agent, "POST", autoPair, deviceToken, 201);
    assert.deepEqual(await request(agent, "POST", autoPair, deviceToken), autoGateway);
    await prisma.node.update({ where: { id: linkedProxy.id }, data: { deviceModel: "Android da filial renomeado" } });
    const overviewBefore = await request(pilot, "GET", undefined, a.token);
    assert.equal(overviewBefore.devices.find((item: { id: string }) => item.id === autoGateway.id)?.label, "Android da filial renomeado");
    await request(pilot, "POST", { action: "revoke-device", deviceId: autoGateway.id }, a.token);
    await request(agent, "POST", autoPair, deviceToken, 409);
    await prisma.node.delete({ where: { id: linkedProxy.id } });
    const localPair = { action: "auto-pair-local", token: `smsd_${randomBytes(32).toString("hex")}`, label: "Android somente SMS" };
    const localGateway = await request(agent, "POST", localPair, deviceToken, 201);
    assert.deepEqual(await request(agent, "POST", localPair, deviceToken), localGateway);
    await request(pilot, "POST", { action: "revoke-device", deviceId: localGateway.id }, a.token);
    await request(agent, "POST", localPair, deviceToken, 409);
    check("SMS login pairs once with Proxy or SMS-only credentials, follows renames and respects revocation");

    const pair = await request(pilot, "POST", { action: "pair" }, a.token, 201);
    const node = await request(agent, "POST", { action: "pair", code: pair.code, label: "Integração HTTP SMS" }, undefined, 201);
    await request(agent, "POST", { action: "pair", code: pair.code, label: "Segundo aparelho" }, undefined, 404);
    await request(sms, "GET", undefined, node.token, 401);
    const bindingId = randomUUID();
    const secondBinding = randomUUID();
    const consentVersion = "pilot-br-1";
    const status = { action: "poll", bindings: [
      { id: bindingId, slot: 0, label: "Linha de teste 1" }, { id: secondBinding, slot: 1, label: "Linha de teste 2" },
    ], activeBinding: bindingId, consentVersion };
    const smsPayload = { deviceId: node.id, destination: "+5511999999999", text: "Integração isolada sem modem" };
    await request(sms, "POST", smsPayload, a.token, 403, { "Idempotency-Key": randomUUID() });
    await request(agent, "POST", status, node.token);
    const approval = { action: "request-approval", deviceId: node.id, bindingId, destination: smsPayload.destination,
      verifiedByOwner: true, consentVersion };
    await request(pilot, "POST", { ...approval, bindingId: secondBinding }, a.token, 409);
    await request(pilot, "POST", approval, a.token, 201);
    const review = await request(pilot + "/admin", "GET", undefined, login.token);
    const currentReview = review.pending.find((item: { id: string }) => item.id === node.id);
    const approve = { action: "approve", deviceId: node.id, bindingId, carrierReviewed: true, approvalToken: currentReview.approvalToken };
    await request(pilot + "/admin", "POST", approve, a.token, 403);
    await request(pilot + "/admin", "POST", { ...approve, carrierReviewed: false }, login.token, 400);
    await request(pilot + "/admin", "POST", { ...approve, approvalToken: "00".repeat(32) }, login.token, 409);
    await request(pilot + "/admin", "POST", approve, login.token);
    await request(sms, "POST", { ...smsPayload, destination: "+5511888888888" }, a.token, 403, { "Idempotency-Key": randomUUID() });
    check("SMS agent credentials are separate and approval fixes one selected SIM and a reviewed destination");

    const apiKey = await request(pilot, "POST", { action: "issue-key" }, a.token, 201);
    await request(pilot, "POST", { action: "pair" }, apiKey.token, 401);
    const smsHeaders = { "Idempotency-Key": randomUUID() };
    const queued = await request(sms, "POST", smsPayload, a.token, 202, smsHeaders);
    const replay = await request(sms, "POST", smsPayload, apiKey.token, 200, smsHeaders);
    assert.equal(replay.message.id, queued.message.id);
    assert.equal(queued.message.maskedDestination, "+55 •••• 9999");
    assert(!JSON.stringify(queued).includes(smsPayload.text));
    await request(sms, "POST", { ...smsPayload, text: "Alteração" }, a.token, 409, smsHeaders);
    await request(`/api/admin/users/${b.user.id}`, "PATCH", { smsBetaAccess: true }, login.token);
    assert.deepEqual((await request(sms, "GET", undefined, b.token)).messages, []);
    await request(sms, "PATCH", { id: queued.message.id, action: "cancel" }, b.token, 404);
    assert.equal((await request(agent, "POST", { ...status, activeBinding: secondBinding }, node.token)).grant, null);
    const attempts = await Promise.all(Array.from({ length: 3 }, () => request(agent, "POST", status, node.token)));
    const grants = attempts.flatMap(attempt => attempt.grant ? [attempt.grant] : []);
    assert.equal(grants.length, 1);
    const [grant] = grants;
    assert.equal(grant.signature, createHmac("sha256", node.token).update("hivenode-sms-grant-v1." + grant.payload).digest("hex"));
    assert.equal(JSON.parse(Buffer.from(grant.payload, "base64url").toString()).bindingId, bindingId);
    assert.equal((await prisma.smsPilotMessage.findUnique({ where: { id: queued.message.id } }))?.encryptedPayload, null);
    await request(sms, "PATCH", { id: queued.message.id, action: "cancel" }, a.token, 409);
    check("SMS queue isolates accounts, deduplicates requests and issues exactly one signed grant");

    await prisma.smsPilotMessage.update({ where: { id: queued.message.id }, data: { grantExpiresAt: new Date(Date.now() - 121_000) } });
    const timedOut = await request(sms + "?id=" + queued.message.id, "GET", undefined, apiKey.token);
    assert.equal(timedOut.message.state, "UNKNOWN");
    assert.equal((await request(agent, "POST", status, node.token)).grant, null);
    const event = { action: "event", messageId: queued.message.id, version: 1, total: 1,
      sent: 1, delivered: 0, failed: 0, code: null };
    await request(agent, "POST", event, node.token);
    await request(agent, "POST", event, node.token);
    assert.equal((await request(sms + "?id=" + queued.message.id, "GET", undefined, apiKey.token)).message.state, "SENT");
    await request(agent, "POST", { ...event, version: 2, delivered: 1 }, node.token);
    assert.equal((await request(sms + "?id=" + queued.message.id, "GET", undefined, apiKey.token)).message.state, "DELIVERED");
    check("SMS receipt protocol reconciles ambiguous timeouts without retrying a modem invocation");

    const beforeSwap = await request(sms, "POST", smsPayload, a.token, 202, { "Idempotency-Key": randomUUID() });
    const afterSwap = { ...status, bindings: [status.bindings[1]], activeBinding: secondBinding };
    assert.equal((await request(agent, "POST", afterSwap, node.token)).grant, null);
    assert.equal((await request(sms + "?id=" + beforeSwap.message.id, "GET", undefined, a.token)).message.state, "CANCELED");
    await request(sms, "POST", smsPayload, a.token, 403, { "Idempotency-Key": randomUUID() });
    await request(pilot, "POST", { ...approval, bindingId: secondBinding }, a.token, 201);
    const replacementReview = (await request(pilot + "/admin", "GET", undefined, login.token)).pending
      .find((item: { id: string }) => item.id === node.id);
    await request(pilot + "/admin", "POST", { ...approve, bindingId: secondBinding, approvalToken: replacementReview.approvalToken }, login.token);
    check("SMS SIM removal cancels the queue and requires renewed review for the replacement");

    const gatewayPair = await request(pilot, "POST", { action: "pair" }, a.token, 201);
    const gateway = await request(agent, "POST", { action: "pair", code: gatewayPair.code, label: "Gateway remoto" }, deviceToken, 201);
    const gatewaySim = randomUUID();
    const heartbeat = { action: "gateway-sync", consentVersion: "gateway-br-1", optOuts: [],
      sims: [{ id: gatewaySim, slot: 0, label: "SIM teste remoto", phoneNumber: null }] };
    const gatewayMessage = { simId: gatewaySim, destination: "+5511888888888", text: "Teste isolado de pausa", consentConfirmed: true };
    const remotePause = { action: "set-gateway-pause", deviceId: gateway.id, paused: true };
    await request(agent, "POST", heartbeat, gateway.token);
    const remoteQueued = await request(sms, "POST", gatewayMessage, apiKey.token, 202, { "Idempotency-Key": randomUUID() });
    await request(pilot, "POST", remotePause, b.token, 404);
    await request(pilot, "POST", remotePause, apiKey.token, 401);
    await request(pilot, "POST", remotePause, a.token);
    await request(sms, "POST", gatewayMessage, apiKey.token, 409, { "Idempotency-Key": randomUUID() });
    assert.deepEqual(await request(agent, "POST", heartbeat, gateway.token), { status: "REMOTE_PAUSED", grant: null });
    const pausedSim = (await request(pilot, "GET", undefined, apiKey.token)).sims.find((sim: { simId: string }) => sim.simId === gatewaySim);
    assert.equal(pausedSim.enabled, false);
    assert.equal(pausedSim.online, true);
    await request(agent, "POST", { action: "pause" }, gateway.token);
    await request(pilot, "POST", { ...remotePause, paused: false }, a.token);
    await request(sms, "POST", gatewayMessage, apiKey.token, 409, { "Idempotency-Key": randomUUID() });
    const resumed = await request(agent, "POST", heartbeat, gateway.token);
    assert(resumed.grant);
    assert.equal(JSON.parse(Buffer.from(resumed.grant.payload, "base64url").toString()).id, remoteQueued.message.id);
    assert.equal((await request(agent, "POST", heartbeat, gateway.token)).grant, null);
    check("SMS remote pause preserves local pause, tenant boundaries and exactly one queue grant after resuming");

    await request(agent, "POST", { ...event, messageId: remoteQueued.message.id }, gateway.token);
    const rules = (await request(agent, "POST", { action: "gateway-inbox-rules" }, gateway.token)).rules;
    assert.deepEqual(rules.map((rule: { id: string }) => rule.id), [remoteQueued.message.id]);
    assert.match(rules[0].addressKey, /^[a-f0-9]{64}$/);
    assert(!JSON.stringify(rules).includes(gatewayMessage.destination));
    const inbox = pilot + "/inbox";
    const replyId = randomUUID();
    const noticeId = randomUUID();
    const anchorId = remoteQueued.message.id;
    const receivedAt = Date.now();
    const inboxBatch = { action: "gateway-inbox-events", events: [
      { id: replyId, anchorId, simId: gatewaySim, linked: true, receivedAt, kind: "REPLY", text: "Recebi, obrigado. Pedido 123456" },
      { id: noticeId, anchorId, simId: gatewaySim, linked: false, receivedAt, kind: "NETWORK_NOTICE" },
      { id: randomUUID(), anchorId, simId: gatewaySim, linked: true, receivedAt, kind: "REPLY", text: "Seu código de verificação: 123456" },
      { id: randomUUID(), anchorId: queued.message.id, simId: gatewaySim, linked: true, receivedAt, kind: "REPLY", text: "Outro aparelho" },
      { id: randomUUID(), anchorId, simId: randomUUID(), linked: true, receivedAt, kind: "REPLY", text: "Outro chip" },
    ] };
    await request(agent, "POST", inboxBatch, gateway.token);
    await request(agent, "POST", inboxBatch, gateway.token);
    await request(inbox, "GET", undefined, apiKey.token, 401);
    assert.deepEqual((await request(inbox, "GET", undefined, b.token)).events, []);
    const synchronized = (await request(inbox, "GET", undefined, a.token)).events as
      { id: string; messageId: string | null; preview: string | null; correspondent: string | null }[];
    assert.equal(synchronized.length, 2);
    assert.equal(synchronized.find(item => item.id === replyId)?.preview, "Recebi, obrigado. Pedido [número]");
    assert.equal(synchronized.find(item => item.id === replyId)?.messageId, anchorId);
    assert.equal(synchronized.find(item => item.id === noticeId)?.messageId, null);
    assert.equal(synchronized.find(item => item.id === noticeId)?.correspondent, null);
    const storedReply = await prisma.smsInboxEvent.findUniqueOrThrow({ where: { id: replyId } });
    assert(storedReply.encryptedPreview && !storedReply.encryptedPreview.includes("obrigado"));
    check("SMS inbox scopes matches to the originating device, masks and encrypts replies, and keeps ambiguous notices unlinked");

    const pending = await request(sms, "POST", smsPayload, a.token, 202, { "Idempotency-Key": randomUUID() });
    await request(adminUser, "PATCH", { smsBetaAccess: false }, login.token);
    await request(agent, "POST", status, node.token, 403);
    await request(sms, "GET", undefined, a.token, 404);
    await request(sms, "GET", undefined, apiKey.token, 401);
    assert.equal((await prisma.smsPilotMessage.findUnique({ where: { id: pending.message.id } }))?.state, "CANCELED");
    assert.deepEqual((await prisma.auditLog.findMany({ where: { actorId: admin.id, targetId: a.user.id, action: { startsWith: "sms_beta." } }, orderBy: { createdAt: "asc" } })).map(event => event.action),
      ["sms_beta.grant", "sms_beta.revoke"]);
    check("SMS revocation cancels the pending queue and revokes agent and API credentials with audit");
    const plan = await prisma.plan.create({ data: { slug: `${run}-private`, name: "Local test fleet", category: "PRIVATE_FLEET", maxDevices: 2, maxProxies: 4, priceInCents: 1000, isRecurring: true } });
    for (const user of [a.user, b.user]) await prisma.subscription.create({ data: { userId: user.id, planId: plan.id, planType: "STARTER", planCategory: "PRIVATE_FLEET", currentPeriodEnd: new Date(Date.now() + 86400000) } });
    const pairing = await request("/api/auth/device-code/generate", "POST", { type: "miner" });
    await request("/api/auth/device-code/poll", "POST", { deviceCode: pairing.deviceCode });
    await request("/api/auth/device-code/approve", "POST", { userCode: pairing.userCode }, a.token, 404);
    await request(`/api/admin/users/${a.user.id}`, "PATCH", { minerBetaAccess: true }, a.token, 403);
    await request(`/api/admin/users/${a.user.id}`, "PATCH", { minerBetaAccess: true }, login.token);
    await request("/api/auth/device-code/approve", "POST", { userCode: pairing.userCode }, a.token);
    await request("/api/auth/device-code/approve", "POST", { userCode: pairing.userCode }, a.token, 409);
    const polls = await Promise.all(Array.from({ length: 4 }, () => fetch(base + "/api/auth/device-code/poll", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deviceCode: pairing.deviceCode }),
    })));
    assert.equal(polls.filter(response => response.ok).length, 1);
    check("device approval cannot be overwritten and concurrent polling consumes the code once");
    await request("/api/auth/qr-link?type=miner", "GET", undefined, b.token, 404);
    await request("/api/nodes", "POST", { deviceName: "Public supplier", visibility: "PUBLIC" }, b.token, 403);
    check("private beta permissions are per customer and enforced for Miner pairing and node registration");
    const plans = await request("/api/plans"); assert(plans.plans.some((p: { id: string }) => p.id === plan.id)); check("customers can read commercial plans");
    const na = await request("/api/nodes", "POST", { deviceName: "A", visibility: "PRIVATE", installationId: `${run}-installation-a` }, a.token);
    const nb = await request("/api/nodes", "POST", { deviceName: "B", visibility: "PRIVATE", installationId: `${run}-installation-b` }, b.token);
    const again = await request("/api/nodes", "POST", { deviceName: "A", visibility: "PRIVATE", installationId: `${run}-installation-a` }, a.token);
    assert.equal(again.node.id, na.node.id); check("device registration is idempotent");
    await request("/api/proxies", "POST", { nodeId: nb.node.id, proxyUser: `${run}-stolen`, proxyPass: password }, a.token, 403); check("cross-tenant proxy creation rejected");
    const proxy = await request("/api/proxies", "POST", { nodeId: na.node.id, proxyUser: `${run}-proxy`, proxyPass: password }, a.token, 201);
    await device(nb.node, nb.tunnelSecret, "B:"); await device(na.node, na.tunnelSecret, "A:");
    await Promise.all(Array.from({ length: 4 }, async () => {
      const socket = await proxyConnect(proxy.proxy.proxyUser, password); socket.write("hello");
      assert.equal((await readBytes(socket, 7)).toString(), "A:hello"); socket.destroy();
    }));
    check("concurrent SOCKS5 streams route exclusively to authorized device; DNS name preserved");
    const credentials = await request("/api/proxies", "GET", undefined, a.token);
    assert.equal(credentials.proxies[0].proxyPass, password); check("copied proxy password is usable, not bcrypt hash");
    const rotated = await request(`/api/proxies/${proxy.proxy.id}/rotate`, "POST", {}, a.token);
    await proxyConnect(proxy.proxy.proxyUser, password, false);
    const fresh = await proxyConnect(proxy.proxy.proxyUser, rotated.proxyPass); fresh.write("ok"); assert.equal((await readBytes(fresh, 4)).toString(), "A:ok"); fresh.destroy(); check("rotation rejects old password and accepts new password");
    await request(`/api/admin/proxies/${proxy.proxy.id}`, "PUT", { status: "BLOCKED" }, login.token);
    await proxyConnect(proxy.proxy.proxyUser, rotated.proxyPass, false); check("administrative block stops real access");
    const reset = await generatePasswordResetToken(a.user.id);
    await request("/api/auth/me", "GET", undefined, reset, 401); check("password-reset JWT cannot act as session");
    const qr = await request("/api/auth/qr-link", "GET", undefined, login.token);
    const qrLogin = await request("/api/auth/qr-login", "POST", { linkToken: qr.linkToken });
    await request("/api/admin", "GET", undefined, qrLogin.token, 403);
    await request("/api/auth/qr-login", "POST", { linkToken: qr.linkToken }, undefined, 401); check("pairing token single use and device session cannot administer");
    await prisma.user.update({ where: { id: b.user.id }, data: { hivePoints: 500 } });
    const redemptions = await Promise.all(Array.from({ length: 5 }, () => fetch(base + "/api/billing/redeem-points", { method: "POST", headers: { Authorization: `Bearer ${b.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ pointsToRedeem: 500 }) })));
    assert.equal(redemptions.filter(r => r.ok).length, 1);
    const balance = await prisma.user.findUniqueOrThrow({ where: { id: b.user.id } }); assert.equal(balance.hivePoints, 0); assert.equal(balance.balanceGB, 1); check("concurrent redemption never overspends points");
    const publicNode = await request("/api/nodes", "POST", { deviceName: "Public supplier", visibility: "PUBLIC", installationId: run + "-public" }, a.token);
    const metered = await request("/api/proxies", "POST", { nodeId: publicNode.node.id, proxyUser: run + "-metered", proxyPass: password }, b.token, 201);
    const usageEvent = { id: randomUUID(), proxyId: metered.proxy.id, nodeId: publicNode.node.id, bytesRx: 524288, bytesTx: 524288 };
    await Promise.all(Array.from({ length: 4 }, () => request("/api/internal/usage", "POST", usageEvent, process.env.BROKER_INTERNAL_SECRET)));
    const consumer = await prisma.user.findUniqueOrThrow({ where: { id: b.user.id } });
    const supplier = await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } });
    assert.equal(consumer.balanceGB, 1 - 1 / 1024);
    assert.equal(supplier.hivePoints, 100 / 1024);
    assert.equal(await prisma.usageEvent.count({ where: { id: usageEvent.id } }), 1);
    check("replayed metered traffic debits the consumer and rewards the supplier exactly once");
    const subscription = await prisma.subscription.create({ data: { userId: b.user.id, planId: plan.id, planType: "STARTER", status: "PENDING", currentPeriodEnd: new Date(), abacatePaySubId: `subs-${run}` } });
    for (const month of [1, 2]) {
      const event = { id: `evt-${run}-${month}`, event: "subscription.renewed", data: { subscription: { id: subscription.abacatePaySubId, amount: 1000 }, payment: { id: `charge-${run}-${month}`, paidAmount: 1000, updatedAt: `2026-0${month}-01T00:00:00Z` } } };
      await processPaymentEvent(event); await processPaymentEvent(event);
    }
    assert.equal(await prisma.payment.count({ where: { abacateSubId: subscription.abacatePaySubId } }), 2); check("multiple renewals recorded once each");
    const usage = await prisma.usageEvent.findMany({ where: { proxyId: proxy.proxy.id } }); assert(usage.length > 0);
    const measured = await prisma.proxyCredential.findUniqueOrThrow({ where: { id: proxy.proxy.id } });
    // The SOCKS client receives four 7-byte replies and one 4-byte reply.
    // It sends four 5-byte requests and one 2-byte request.
    assert.equal(measured.totalBytesRx, BigInt(32));
    assert.equal(measured.totalBytesTx, BigInt(22));
    check("proxy consumption persisted with exact per-credential byte totals");
    console.log(`LOCAL INTEGRATION: ${checks} checks passed`);
  } finally {
    for (const ws of devices) ws.terminate(); for (const socket of sockets) socket.destroy();
    for (const child of children) {
      if (child.pid && process.platform === "win32") spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else child.kill("SIGTERM");
    }
    await prisma.$disconnect();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
