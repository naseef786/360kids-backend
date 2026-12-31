import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestDatabase } from "./helpers.js";
import { grantFixtureRoles } from "./support/permissions.js";
import { Platform, type Actor } from "../src/platform.js";
import { dispatchOutboxEmails } from "../src/outbox-dispatch.js";
import { dispatchOutboxPush } from "../src/fcm-push.js";
import { configuredCompanyHolidays, thirdBusinessDay1700Dubai } from "../src/finance.js";
import { registerPushToken } from "../src/recommendations.js";
import { createApp } from "../src/app.js";
import { once } from "node:events";

test("outbox email & FCM push dispatchers are fail-closed, PII-safe, and deactivate unregistered tokens", async () => {
  const { pg, db } = await createTestDatabase();
  const p = new Platform(db, false);
  try {
    const parent: Actor = { id: randomUUID(), role: "parent" };
    const provider: Actor = { id: randomUUID(), role: "provider" };
    const admin: Actor = { id: randomUUID(), role: "admin" };
    await p.me(parent.id, "parent-real@example.com");
    await p.me(provider.id, "provider@example.invalid");
    await p.me(admin.id, "admin@example.invalid");
    await p.read("UPDATE app.profiles SET role='admin' WHERE id=$1", [admin.id]);
    await grantFixtureRoles(p, admin);

    const org = await p.apply(provider, { name: "Swim Club", description: "Kids swim classes in Dubai" });
    await p.approve(admin, org.id, "approved");
    const act = await p.createActivity(admin, {
      providerId: org.id,
      title: "Water Confidence",
      description: "Fun swimming class for kids",
      category: "Sports",
      area: "Jumeirah",
      minAge: 4,
      maxAge: 10,
      priceFils: 12000,
      policy: "Full refund 24h before start.",
      published: true,
      startsAt: "2030-07-10T10:00:00Z",
      cutoffAt: "2030-07-09T10:00:00Z",
      capacity: 4,
    });
    const sessionId = (await p.read("SELECT id FROM app.sessions WHERE activity_id=$1", [act.id]))[0].id as string;
    const child = await p.addChild(parent, {
      firstName: "SecretChildFirst",
      surname: "SecretSurname",
      birthDate: "2020-05-05",
      area: "Jumeirah",
    });

    const booking = await p.request(parent, randomUUID(), {
      sessionId,
      activityVersion: 1,
      childIds: [child.id],
      policyAccepted: true,
    });

    // Outbox has 1 row; disabled mode sends nothing and leaves status pending.
    assert.equal(await dispatchOutboxEmails(db, { EMAIL_DELIVERY_MODE: "disabled" }), 0);
    assert.equal(await dispatchOutboxPush(db, { FCM_DELIVERY_MODE: "disabled" }), 0);
    const pendingRows = await p.read("SELECT status, push_status FROM app.outbox WHERE booking_id=$1", [booking.id]);
    assert.equal(pendingRows[0].status, "pending");
    assert.equal(pendingRows[0].push_status, "pending");

    // Enabled SMTP mode dispatches PII-safe booking email and marks sent.
    const sentEmails: Array<{ to: string; text: string; html?: string }> = [];
    const smtpEnv: NodeJS.ProcessEnv = {
      EMAIL_DELIVERY_MODE: "smtp",
      EMAIL_SMTP_HOST: "mail.example.com",
      EMAIL_SMTP_PORT: "465",
      EMAIL_SMTP_USER: "noreply@example.com",
      EMAIL_SMTP_PASSWORD: "secret-test-password",
      EMAIL_FROM: "noreply@example.com",
    };
    const dispatched = await dispatchOutboxEmails(db, smtpEnv, async (msg) => {
      sentEmails.push({ to: msg.to, text: msg.text, html: msg.html });
      return "accepted";
    });
    assert.equal(dispatched, 1);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, "parent-real@example.com");
    assert.match(sentEmails[0].text, /No place is reserved yet/);
    assert.match(sentEmails[0].text, /Dubai time/);
    assert.doesNotMatch(sentEmails[0].text, /Current deadline \(UTC\)/);
    assert.doesNotMatch(sentEmails[0].text, /SecretChildFirst|SecretSurname|2020-05-05/);
    assert.doesNotMatch(sentEmails[0].html ?? "", /SecretChildFirst|SecretSurname|2020-05-05/);
    const afterEmail = await p.read("SELECT status, sent_at FROM app.outbox WHERE booking_id=$1", [booking.id]);
    assert.equal(afterEmail[0].status, "sent");
    assert.ok(afterEmail[0].sent_at);

    // Enabled FCM mode sends zero-PII push and deactivates UNREGISTERED tokens.
    await registerPushToken(db, parent, "fcm-token-active-1234567890", "android");
    await registerPushToken(db, parent, "fcm-token-dead-1234567890", "ios");
    const sentPush: Array<{ token: string; body: string }> = [];
    const fcmEnv: NodeJS.ProcessEnv = {
      FCM_DELIVERY_MODE: "fcm",
      FCM_PROJECT_ID: "kids360-test",
      FCM_ACCESS_TOKEN: "test-oauth-token",
    };
    const pushCount = await dispatchOutboxPush(db, fcmEnv, async (payload) => {
      sentPush.push({ token: payload.token, body: payload.body });
      return payload.token.includes("dead") ? "unregistered" : "sent";
    });
    assert.equal(pushCount, 1);
    assert.equal(sentPush.length, 2);
    assert.doesNotMatch(sentPush[0].body, /SecretChildFirst|SecretSurname|2020-05-05/);
    const deadRow = await p.read("SELECT active FROM app.push_tokens WHERE token='fcm-token-dead-1234567890'");
    assert.equal(deadRow[0].active, false);
    const activeRow = await p.read("SELECT active FROM app.push_tokens WHERE token='fcm-token-active-1234567890'");
    assert.equal(activeRow[0].active, true);
    const afterPush = await p.read("SELECT push_status FROM app.outbox WHERE booking_id=$1", [booking.id]);
    assert.equal(afterPush[0].push_status, "sent");
  } finally {
    await pg.close();
  }
});

test("holiday env parsing and Phase 1 WhatsApp campaign gate", async () => {
  assert.deepEqual(
    configuredCompanyHolidays({ COMPANY_HOLIDAYS: "2026-12-02, bad-date, 2027-01-01" }),
    ["2026-12-02", "2027-01-01"],
  );
  // Wednesday 2026-12-30 -> with Fri 2027-01-01 as holiday, 3rd biz day shifts to Tue 2027-01-05 13:00Z (17:00 Dubai)
  const due = thirdBusinessDay1700Dubai(new Date("2026-12-30T08:00:00Z"), ["2027-01-01"]);
  assert.equal(due.toISOString(), "2027-01-05T13:00:00.000Z");

  const { pg, db } = await createTestDatabase();
  const p = new Platform(db, false);
  const admin: Actor = { id: randomUUID(), role: "admin" };
  await p.me(admin.id, "admin@example.invalid");
  await p.read("UPDATE app.profiles SET role='admin' WHERE id=$1", [admin.id]);
  const prevFlag = process.env.WHATSAPP_CAMPAIGNS_ENABLED;
  delete process.env.WHATSAPP_CAMPAIGNS_ENABLED;

  const server = createApp("http://localhost:3000", p, async () => ({
    id: admin.id,
    email: "admin@example.invalid",
    emailVerified: true,
    assuranceLevel: "aal2",
  })).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  try {
    const res1 = await fetch(`http://127.0.0.1:${port}/v1/admin/campaigns`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ name: "Test", template: "hello", language: "en" }),
    });
    assert.equal(res1.status, 403);
    const res2 = await fetch(`http://127.0.0.1:${port}/v1/admin/contacts/import`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ rows: [], source: "test", commit: false }),
    });
    assert.equal(res2.status, 403);
  } finally {
    if (prevFlag !== undefined) process.env.WHATSAPP_CAMPAIGNS_ENABLED = prevFlag;
    server.close();
    await pg.close();
  }
});
