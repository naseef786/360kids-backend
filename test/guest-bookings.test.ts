import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../src/app.js";
import { Platform } from "../src/platform.js";
import { createTestDatabase } from "./helpers.js";
import { grantFixtureRoles } from "./support/permissions.js";

test("guest request and tracker share the scoped booking lifecycle without user authentication", async (t) => {
  const { db, pg } = await createTestDatabase();
  t.after(() => pg.close());
  const platform = new Platform(db);
  const admin = { id: randomUUID(), role: "admin" };
  const provider = { id: randomUUID(), role: "provider" };
  const outsider = { id: randomUUID(), role: "provider" };
  for (const actor of [admin, provider, outsider]) {
    await platform.me(actor.id, `${actor.id}@example.invalid`);
    await grantFixtureRoles(platform, actor);
  }
  const organization = await platform.apply(provider, { name: "Guest fixture", description: "Synthetic fixture" });
  await platform.approve(admin, organization.id, "approved");
  const activity = await platform.createActivity(admin, {
    providerId: organization.id, published: true, title: "Guest swimming",
    description: "Synthetic activity for guest tests", category: "Sports", area: "Dubai",
    minAge: 5, maxAge: 17, priceFils: 10000, policy: "Synthetic cancellation policy.",
    startsAt: "2030-05-01T12:00:00Z", cutoffAt: "2030-04-30T12:00:00Z", capacity: 2,
  });
  const server = createApp("http://localhost:3000", platform, async (token) => {
    const actor = [admin, provider, outsider].find((candidate) => candidate.id === token);
    assert.ok(actor);
    return { id: actor.id, email: `${actor.id}@example.invalid`, emailVerified: true };
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const call = (path: string, body?: unknown, key = randomUUID(), token?: string) => fetch(url + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": key, ...(token && { Authorization: `Bearer ${token}` }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = {
    activityId: activity.id, activityVersion: 1, sessionId: activity.sessionId,
    contactName: "Synthetic Guest", contactEmail: "guest@example.invalid",
    participants: [ { firstName: "Child A", birthDate: "2019-01-01" }, { firstName: "Child B", birthDate: "2018-06-01" } ],
    policyAccepted: true,
  };
  assert.equal((await call("/guest-bookings", { ...payload, contactEmail: "bad" })).status, 422);
  assert.equal((await call("/guest-bookings", { ...payload, policyAccepted: false })).status, 422);
  assert.equal((await call("/guest-bookings", { ...payload, activityId: randomUUID() })).status, 409);
  assert.equal((await call("/guest-bookings", { ...payload, participants: [{ firstName: "Too young", birthDate: "2026-04-01" }] })).status, 422);
  assert.equal((await platform.read("SELECT count(*)::int AS count FROM app.guest_bookings"))[0].count, 0);

  const key = randomUUID();
  const [created, replay] = await Promise.all([
    call("/guest-bookings", payload, key), call("/guest-bookings", payload, key),
  ]);
  assert.equal(created.status, 201);
  assert.equal(replay.status, 201);
  const { id } = await created.json();
  assert.deepEqual(await replay.json(), { id });
  assert.equal((await call("/guest-bookings", { ...payload, contactName: "Changed Guest" }, key)).status, 409);
  assert.equal((await call("/guest-bookings", payload)).status, 409);
  assert.equal((await platform.read("SELECT count(*)::int AS count FROM app.guest_bookings"))[0].count, 1);
  assert.equal((await platform.read("SELECT allocated FROM app.sessions WHERE id=$1", [activity.sessionId]))[0].allocated, 0);
  assert.equal((await call(`/bookings/${id}`, undefined, key, outsider.id)).status, 404);
  assert.equal((await call(`/bookings/${id}`)).status, 401);
  const booking = await (await call(`/bookings/${id}`, undefined, key, provider.id)).json();
  assert.deepEqual(booking.guest_contact, { name: "Synthetic Guest", email: "guest@example.invalid" });
  assert.equal(booking.snapshot.children[0].firstName, "Participant 1");
  assert.equal(booking.amount_fils, 20000);
  assert.equal((await platform.read("SELECT count(*)::int AS count FROM app.audit WHERE subject_id=$1 AND action='request.submitted'", [id]))[0].count, 1);
  const providerUpdates = await (await call("/notifications", undefined, key, provider.id)).json();
  assert.ok(providerUpdates.items.some((item: { subject_id: string; event: string }) => item.subject_id === id && item.event === "request.submitted"));

  const lookup = { bookingId: id, contactEmail: "GUEST@example.invalid" };
  assert.equal((await call("/guest-bookings/track", { ...lookup, contactEmail: "wrong@example.invalid" })).status, 404);
  const tracked = await call("/guest-bookings/track", lookup);
  assert.equal(tracked.status, 200);
  assert.match(tracked.headers.get("cache-control") ?? "", /no-store/);
  const status = await tracked.json();
  assert.deepEqual(Object.keys(status).sort(), ["deadline", "held", "id", "quantity", "startsAt", "state", "title"]);
  assert.equal(status.state, "REQUESTED");
  assert.equal(status.held, false);
  assert.equal(status.quantity, 2);
  const accepted = await call(`/bookings/${id}/actions`, { action: "accept", version: 1 }, randomUUID(), provider.id);
  assert.equal(accepted.status, 200);
  const updated = await (await call("/guest-bookings/track", lookup)).json();
  assert.equal(updated.state, "PAYMENT_DUE");
  assert.equal(updated.held, true);
  assert.ok(updated.deadline);
  const cancelled = await call(`/bookings/${id}/actions`, {
    action: "cancel", version: 2, reason: "Synthetic cancellation",
  }, randomUUID(), provider.id);
  assert.equal(cancelled.status, 200);
  const terminal = await (await call("/guest-bookings/track", lookup)).json();
  assert.equal(terminal.state, "CANCELLED");
  assert.equal(terminal.held, false);
  assert.equal(terminal.deadline, null);
  assert.equal((await call("/guest-bookings", payload)).status, 201);
});
