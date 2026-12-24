import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { createApp } from "../src/app.js";
import { Platform } from "../src/platform.js";
import { createTestDatabase } from "./helpers.js";
import { grantFixtureRoles } from "./support/permissions.js";

test("recommendations filter strictly, rank deterministically, and never expose child PII", async (t) => {
  const { db, pg } = await createTestDatabase();
  t.after(() => pg.close());
  const platform = new Platform(db);

  const admin = { id: randomUUID(), role: "admin" };
  const provider = { id: randomUUID(), role: "provider" };
  const unapprovedProvider = { id: randomUUID(), role: "provider" };
  const expiredProvider = { id: randomUUID(), role: "provider" };
  const parent = { id: randomUUID(), role: "parent" };
  const outsider = { id: randomUUID(), role: "parent" };

  for (const actor of [admin, provider, unapprovedProvider, expiredProvider, parent, outsider]) {
    await platform.me(actor.id, `${actor.id}@example.invalid`);
    await grantFixtureRoles(platform, actor);
  }

  const org = await platform.apply(provider, { name: "Active Provider", description: "Fixture" });
  await platform.approve(admin, org.id, "approved");

  const pendingOrg = await platform.apply(unapprovedProvider, { name: "Pending Provider", description: "Fixture" });
  const expiredOrg = await platform.apply(expiredProvider, { name: "Expired Sub Provider", description: "Fixture" });
  await platform.approve(admin, expiredOrg.id, "approved");

  const makeActivity = (opts: {
    providerId?: string;
    published?: boolean;
    title: string;
    category: string;
    area: string;
    minAge: number;
    maxAge: number;
    startsAt?: string;
    cutoffAt?: string;
    capacity?: number;
  }) =>
    platform.createActivity(admin, {
      providerId: opts.providerId ?? org.id,
      published: opts.published ?? true,
      title: opts.title,
      description: `Fixture description for ${opts.title}`,
      category: opts.category,
      area: opts.area,
      minAge: opts.minAge,
      maxAge: opts.maxAge,
      priceFils: 15000,
      policy: "Synthetic policy",
      startsAt: opts.startsAt ?? "2030-06-10T10:00:00Z",
      cutoffAt: opts.cutoffAt ?? "2030-06-09T10:00:00Z",
      capacity: opts.capacity ?? 5,
    });

  // Eligible activities
  const targetSportsMarina = await makeActivity({
    title: "Marina Football",
    category: "Sports",
    area: "Dubai Marina",
    minAge: 5,
    maxAge: 10,
    startsAt: "2030-06-10T10:00:00Z",
  });
  const sportsJumeirah = await makeActivity({
    title: "Jumeirah Tennis",
    category: "Sports",
    area: "Jumeirah",
    minAge: 5,
    maxAge: 10,
    startsAt: "2030-06-11T10:00:00Z",
  });
  const artsMarina = await makeActivity({
    title: "Marina Painting",
    category: "Arts",
    area: "Dubai Marina",
    minAge: 4,
    maxAge: 11,
    startsAt: "2030-06-12T10:00:00Z",
  });
  const musicDowntown = await makeActivity({
    title: "Downtown Piano",
    category: "Music",
    area: "Downtown",
    minAge: 6,
    maxAge: 12,
    startsAt: "2030-06-13T10:00:00Z",
  });
  const wideAgeLearning = await makeActivity({
    title: "All Ages Robotics",
    category: "Learning",
    area: "Al Barsha",
    minAge: 3,
    maxAge: 14,
    startsAt: "2030-06-14T10:00:00Z",
  });

  // Excluded activities (must never appear)
  await makeActivity({
    title: "Unpublished Sports",
    category: "Sports",
    area: "Dubai Marina",
    minAge: 5,
    maxAge: 10,
    published: false,
  });
  await makeActivity({
    title: "Pending Provider Sports",
    category: "Sports",
    area: "Dubai Marina",
    minAge: 5,
    maxAge: 10,
    providerId: pendingOrg.id,
    published: false,
  });
  await makeActivity({
    title: "Expired Sub Sports",
    category: "Sports",
    area: "Dubai Marina",
    minAge: 5,
    maxAge: 10,
    providerId: expiredOrg.id,
  });
  const fullActivity = await makeActivity({
    title: "Full Session Sports",
    category: "Sports",
    area: "Dubai Marina",
    minAge: 5,
    maxAge: 10,
    capacity: 1,
  });
  const c = await db.connect();
  try {
    await c.query("UPDATE app.sessions SET allocated = capacity WHERE id = $1", [fullActivity.sessionId]);
    await c.query("INSERT INTO app.subscriptions(provider_id, plan, expires_at, reference) VALUES($1, 'discover', '2020-01-01T00:00:00Z', 'EXP-2') ON CONFLICT(provider_id) DO UPDATE SET expires_at='2020-01-01T00:00:00Z'", [expiredOrg.id]);
    await c.query("INSERT INTO app.saved_activities(user_id, activity_id) VALUES($1, $2)", [parent.id, musicDowntown.id]);
  } finally {
    c.release();
  }

  // Create child & booking to test declined alternatives
  const child = await platform.addChild(parent, {
    firstName: "SecretName",
    surname: "SecretSurname",
    birthDate: "2023-01-01", // age 7 in June 2030
    area: "Dubai Marina",
  });
  const booking = await platform.request(parent, randomUUID(), {
    sessionId: targetSportsMarina.sessionId,
    activityVersion: 1,
    childIds: [child.id],
    policyAccepted: true,
  });

  const server = createApp("http://localhost:3000", platform, async (token) => {
    const actor = [admin, provider, parent, outsider].find((a) => a.id === token);
    assert.ok(actor);
    return { id: actor.id, email: `${actor.id}@example.invalid`, emailVerified: true };
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

  // 1. Guest recommendations rank exact > same_category > same_area > upcoming
  const guestRes = await fetch(`${url}/recommendations?category=Sports&area=Dubai%20Marina&ageMin=7&ageMax=7&limit=10`);
  assert.equal(guestRes.status, 200);
  const guestBody = await guestRes.json();
  assert.equal(guestBody.availability_note, "provider_checks_availability");
  assert.equal(guestBody.multi_age_mismatch, false);
  const titles = guestBody.items.map((item: { title: string }) => item.title);
  assert.deepEqual(titles, [
    "Marina Football",
    "Jumeirah Tennis",
    "Marina Painting",
    "Downtown Piano",
    "All Ages Robotics",
  ]);
  assert.deepEqual(guestBody.items[0].relaxed_filters, []);
  assert.deepEqual(guestBody.items[1].relaxed_filters, ["area"]);
  assert.deepEqual(guestBody.items[2].relaxed_filters, ["category"]);
  assert.deepEqual(guestBody.items[3].relaxed_filters, ["area", "category"]);

  // 2. Signed-in parent gets saved category prioritized above generic upcoming
  const signedRes = await fetch(
    `${url}/recommendations?category=Sports&area=Dubai%20Marina&ageMin=7&ageMax=7&excludeActivityId=${targetSportsMarina.id}`,
    { headers: { Authorization: `Bearer ${parent.id}` } },
  );
  assert.equal(signedRes.status, 200);
  const signedBody = await signedRes.json();
  const musicItem = signedBody.items.find((item: { id: string }) => item.id === musicDowntown.id);
  assert.equal(musicItem.match_tier, "saved_interest");
  assert.ok(!signedBody.items.some((item: { id: string }) => item.id === targetSportsMarina.id));

  // 3. Multi-child non-overlapping age returns empty with multi_age_mismatch=true
  const mismatchRes = await fetch(`${url}/recommendations?ageMin=1&ageMax=17`);
  assert.equal(mismatchRes.status, 200);
  const mismatchBody = await mismatchRes.json();
  assert.equal(mismatchBody.items.length, 0);
  assert.equal(mismatchBody.multi_age_mismatch, true);

  // 4. Multi-child overlapping age returns only activities covering full range
  const overlapRes = await fetch(`${url}/recommendations?ageMin=4&ageMax=11`);
  assert.equal(overlapRes.status, 200);
  const overlapBody = await overlapRes.json();
  assert.deepEqual(
    overlapBody.items.map((item: { title: string }) => item.title).sort(),
    ["All Ages Robotics", "Marina Painting"],
  );

  // 5. Invalid ageMin > ageMax returns 422
  assert.equal((await fetch(`${url}/recommendations?ageMin=10&ageMax=5`)).status, 422);

  // 6. Active REQUESTED booking cannot fetch alternatives (409)
  assert.equal(
    (await fetch(`${url}/bookings/${booking.id}/alternatives`, {
      headers: { Authorization: `Bearer ${parent.id}` },
    })).status,
    409,
  );

  // 7. Provider declines booking -> parent gets alternatives without triggering activity or child PII
  const declineRes = await fetch(`${url}/bookings/${booking.id}/actions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": randomUUID(),
      Authorization: `Bearer ${provider.id}`,
    },
    body: JSON.stringify({ action: "decline", version: 1, reason: "No capacity" }),
  });
  assert.equal(declineRes.status, 200);

  // Unauthenticated & outsider blocked
  assert.equal((await fetch(`${url}/bookings/${booking.id}/alternatives`)).status, 401);
  assert.equal(
    (await fetch(`${url}/bookings/${booking.id}/alternatives`, {
      headers: { Authorization: `Bearer ${outsider.id}` },
    })).status,
    404,
  );

  const altRes = await fetch(`${url}/bookings/${booking.id}/alternatives`, {
    headers: { Authorization: `Bearer ${parent.id}` },
  });
  assert.equal(altRes.status, 200);
  const altText = await altRes.text();
  const altBody = JSON.parse(altText);
  assert.equal(altBody.bookingId, booking.id);
  assert.equal(altBody.state, "DECLINED");
  assert.ok(altBody.items.length > 0);
  assert.ok(!altBody.items.some((item: { id: string }) => item.id === targetSportsMarina.id));
  assert.equal(altBody.items[0].title, "Jumeirah Tennis");
  // Strict PII check
  assert.ok(!altText.includes("SecretName"));
  assert.ok(!altText.includes("SecretSurname"));
  assert.ok(!altText.includes("2023-01-01"));
  assert.ok(!altText.includes(child.id));
  assert.equal(altBody.trigger, "declined_booking");

  // 8. Parent preferences default fail-closed (opt-ins false) and boost recommendations when saved
  const defaultPrefRes = await fetch(`${url}/preferences`, {
    headers: { Authorization: `Bearer ${outsider.id}` },
  });
  assert.equal(defaultPrefRes.status, 200);
  const defaultPref = await defaultPrefRes.json();
  assert.equal(defaultPref.email_recommendations_opt_in, false);
  assert.equal(defaultPref.push_recommendations_opt_in, false);
  assert.deepEqual(defaultPref.preferred_categories, []);

  const updatePrefRes = await fetch(`${url}/preferences`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${outsider.id}`,
    },
    body: JSON.stringify({
      preferredArea: "Al Barsha",
      preferredCategories: ["Learning"],
      emailRecommendationsOptIn: true,
      pushRecommendationsOptIn: true,
    }),
  });
  assert.equal(updatePrefRes.status, 200);
  const prefRecs = await (
    await fetch(`${url}/recommendations?limit=5`, {
      headers: { Authorization: `Bearer ${outsider.id}` },
    })
  ).json();
  assert.equal(prefRecs.items[0].title, "All Ages Robotics");

  // 9. Push token lifecycle (register + unregister)
  const tok = "ExponentPushToken[synthetic-device-token-12345]";
  const regRes = await fetch(`${url}/push-tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${outsider.id}` },
    body: JSON.stringify({ token: tok, platform: "ios" }),
  });
  assert.equal(regRes.status, 201);

  const { listEligibleRecommendationRecipients } = await import("../src/recommendation-dispatch.js");
  // Fail-closed by default when RECOMMENDATION_DELIVERY_MODE is not enabled
  assert.equal((await listEligibleRecommendationRecipients(db, "email", {})).length, 0);
  assert.equal((await listEligibleRecommendationRecipients(db, "push", {})).length, 0);
  // When explicitly enabled, returns only opted-in users
  const emailTargets = await listEligibleRecommendationRecipients(db, "email", {
    RECOMMENDATION_DELIVERY_MODE: "enabled",
  });
  assert.deepEqual(emailTargets.map((r) => r.userId), [outsider.id]);
  const pushTargets = await listEligibleRecommendationRecipients(db, "push", {
    RECOMMENDATION_DELIVERY_MODE: "enabled",
  });
  assert.deepEqual(pushTargets.map((r) => r.target), [tok]);

  assert.equal(
    (await fetch(`${url}/push-tokens`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${outsider.id}` },
      body: JSON.stringify({ token: tok }),
    })).status,
    200,
  );
  assert.equal(
    (await listEligibleRecommendationRecipients(db, "push", {
      RECOMMENDATION_DELIVERY_MODE: "enabled",
    })).length,
    0,
  );

  // 10. Non-PII recommendation events accept valid payloads and reject extra/PII keys
  const evtRes = await fetch(`${url}/recommendations/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      trigger: "declined_booking",
      eventType: "click",
      activityId: sportsJumeirah.id,
      position: 0,
      relaxedFilters: ["area"],
    }),
  });
  assert.equal(evtRes.status, 201);
  assert.equal(
    (await fetch(`${url}/recommendations/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        trigger: "empty_search",
        eventType: "impression",
        childName: "ShouldBeRejected",
      }),
    })).status,
    422,
  );

  // 11. Provider-initiated CANCELLED booking exposes alternatives; parent-cancelled does not
  const b2 = await platform.request(parent, randomUUID(), {
    sessionId: sportsJumeirah.sessionId,
    activityVersion: 1,
    childIds: [child.id],
    policyAccepted: true,
  });
  assert.equal(
    (await fetch(`${url}/bookings/${b2.id}/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
        Authorization: `Bearer ${provider.id}`,
      },
      body: JSON.stringify({ action: "cancel", version: 1, reason: "Coach unavailable" }),
    })).status,
    200,
  );
  const provCancelAlt = await fetch(`${url}/bookings/${b2.id}/alternatives`, {
    headers: { Authorization: `Bearer ${parent.id}` },
  });
  assert.equal(provCancelAlt.status, 200);
  assert.equal((await provCancelAlt.json()).trigger, "cancelled_by_provider");

  const b3 = await platform.request(parent, randomUUID(), {
    sessionId: artsMarina.sessionId,
    activityVersion: 1,
    childIds: [child.id],
    policyAccepted: true,
  });
  assert.equal(
    (await fetch(`${url}/bookings/${b3.id}/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
        Authorization: `Bearer ${parent.id}`,
      },
      body: JSON.stringify({ action: "cancel", version: 1, reason: "Changed plans" }),
    })).status,
    200,
  );
  assert.equal(
    (await fetch(`${url}/bookings/${b3.id}/alternatives`, {
      headers: { Authorization: `Bearer ${parent.id}` },
    })).status,
    409,
  );

  void wideAgeLearning;
});
