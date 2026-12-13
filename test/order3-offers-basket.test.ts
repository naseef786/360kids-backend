import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createTestDatabase } from "./helpers.js";
import { grantFixtureRoles } from "./support/permissions.js";
import { Platform, type Actor } from "../src/platform.js";
import { createApp } from "../src/app.js";

test("Order 3: edit-request, alternate-session & subset offers, offer replacement, expiry, and independent basket", async () => {
  const { pg, db } = await createTestDatabase();
  const p = new Platform(db, true);
  const actors: Record<string, Actor> = {
    parent: { id: randomUUID(), role: "parent" },
    provider: { id: randomUUID(), role: "provider" },
    admin: { id: randomUUID(), role: "admin" },
  };
  for (const a of Object.values(actors)) {
    await p.me(a.id, "synthetic@example.invalid");
    await grantFixtureRoles(p, a);
    await p.read("UPDATE app.profiles SET role=$2 WHERE id=$1", [a.id, a.role]);
  }
  const provider = await p.apply(actors.provider, {
    name: "Synthetic Provider",
    description: "Order 3 synthetic fixture",
  });
  await p.approve(actors.admin, provider.id, "approved");

  const act = await p.createActivity(actors.admin, {
    providerId: provider.id,
    title: "Synthetic Robotics",
    description: "Synthetic Order 3 activity",
    category: "STEM",
    area: "Dubai",
    minAge: 5,
    maxAge: 14,
    priceFils: 15000,
    policy: "Synthetic policy",
    published: true,
    startsAt: "2030-06-10T10:00:00Z",
    cutoffAt: "2030-06-09T10:00:00Z",
    capacity: 4,
  });
  const s1Id = (
    await p.read("SELECT id FROM app.sessions WHERE activity_id=$1", [act.id])
  )[0].id as string;

  const s2 = await p.addSession(actors.provider, act.id, {
    startsAt: "2030-06-17T10:00:00Z",
    cutoffAt: "2030-06-16T10:00:00Z",
    capacity: 3,
  });

  const c1 = await p.addChild(actors.parent, {
    firstName: "ChildOne",
    surname: "Synthetic",
    birthDate: "2020-01-01",
  });
  const c2 = await p.addChild(actors.parent, {
    firstName: "ChildTwo",
    surname: "Synthetic",
    birthDate: "2021-01-01",
  });
  const c3 = await p.addChild(actors.parent, {
    firstName: "ChildThree",
    surname: "Synthetic",
    birthDate: "2022-06-14",
  });

  const server = createApp("http://localhost:3000", p, async (token) => {
    const actor = actors[token];
    if (!actor) throw Object.assign(new Error("Unauthorized"), { status: 401 });
    return { id: actor.id, email: "synthetic@example.invalid", emailVerified: true };
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const call = async (token: string, path: string, body: unknown, key = randomUUID()) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    // 1. Create booking for c1 only, then edit-request to [c1, c2, c3] without extending response_due_at
    const req1 = await call("parent", "/v1/bookings", {
      sessionId: s1Id,
      activityVersion: 1,
      childIds: [c1.id],
      policyAccepted: true,
    });
    assert.equal(req1.status, 201);
    const beforeEdit = await p.booking(actors.parent, req1.data.id);
    await p.read("UPDATE app.activities SET version=version+1,price_fils=16000,policy='Updated synthetic terms' WHERE id=$1", [act.id]);
    const staleAgreement = await call("parent", `/v1/bookings/${req1.data.id}/actions`, {
      action: "edit-request", version: beforeEdit.version, childIds: [c1.id, c2.id],
      listingVersion: 1, unitPriceFils: 15000, agreedPolicy: "Synthetic policy", policyAccepted: true,
    });
    assert.equal(staleAgreement.status, 409);
    const stalePolicy = await call("parent", `/v1/bookings/${req1.data.id}/actions`, {
      action: "edit-request", version: beforeEdit.version, childIds: [c1.id, c2.id],
      listingVersion: 2, unitPriceFils: 16000, agreedPolicy: "Synthetic policy", policyAccepted: true,
    });
    assert.equal(stalePolicy.status, 409);
    const missingConsent = await call("parent", `/v1/bookings/${req1.data.id}/actions`, {
      action: "edit-request", version: beforeEdit.version, childIds: [c1.id, c2.id],
      listingVersion: 2, unitPriceFils: 16000, agreedPolicy: "Updated synthetic terms",
    });
    assert.equal(missingConsent.status, 422);
    assert.equal((await p.booking(actors.parent, req1.data.id)).version, beforeEdit.version);
    await p.read("UPDATE app.activities SET version=1,price_fils=15000,policy='Synthetic policy' WHERE id=$1", [act.id]);

    const edited = await call("parent", `/v1/bookings/${req1.data.id}/actions`, {
      action: "edit-request",
      version: beforeEdit.version,
      childIds: [c1.id, c2.id, c3.id],
      listingVersion: 1,
      unitPriceFils: 15000,
      agreedPolicy: "Synthetic policy",
      policyAccepted: true,
    });
    assert.equal(edited.status, 200);
    const afterEdit = await p.booking(actors.parent, req1.data.id);
    assert.equal(afterEdit.quantity, 3);
    assert.equal(afterEdit.amount_fils, 45000);
    assert.equal(
      new Date(afterEdit.response_due_at).getTime(),
      new Date(beforeEdit.response_due_at).getTime(),
    );
    const providerProjection = await p.booking(actors.provider, req1.data.id);
    const aliasFor = (bookingId: string, childId: string) => {
      const hex = createHash("md5").update(`${bookingId}:${childId}`).digest("hex");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
    };
    const aliases = [c1, c2, c3].map(child => aliasFor(req1.data.id, child.id));
    assert.equal(providerProjection.snapshot.children.find((child: { id: string }) => child.id === aliases[2]).age, 7);
    const rawIdOffer = await call("provider", `/v1/bookings/${req1.data.id}/actions`, {
      action: "offer", version: afterEdit.version, amountFils: 25000, childIds: [c1.id],
    });
    assert.equal(rawIdOffer.status, 422);
    assert.deepEqual(
      providerProjection.snapshot.children.map((child: Record<string, unknown>) => child.id).sort(),
      [...aliases].sort(),
    );
    assert.ok(
      providerProjection.snapshot.children.every(
        (child: Record<string, unknown>) =>
          !Object.hasOwn(child, "birth_date") && !Object.hasOwn(child, "area"),
      ),
    );

    // 2. Provider issues an alternate-session + subset offer ([c1, c2] on s2)
    const offer1 = await call("provider", `/v1/bookings/${req1.data.id}/actions`, {
      action: "offer",
      version: afterEdit.version,
      amountFils: 25000,
      reason: "Move to next week for two children",
      sessionId: s2.id,
      childIds: aliases.slice(0, 2),
    });
    assert.equal(offer1.status, 200);
    assert.equal(offer1.data.state, "OFFER_PENDING");

    // s1 should remain unallocated (0); s2 should hold 2
    const s1Row = (await p.read("SELECT allocated FROM app.sessions WHERE id=$1", [s1Id]))[0];
    const s2Row = (await p.read("SELECT allocated FROM app.sessions WHERE id=$1", [s2.id]))[0];
    assert.equal(s1Row.allocated, 0);
    assert.equal(s2Row.allocated, 2);

    const afterOffer1 = await p.booking(actors.parent, req1.data.id);
    assert.equal(afterOffer1.offer.startsAt, "2030-06-17T10:00:00.000Z");
    const offeredProjection = await p.booking(actors.provider, req1.data.id);
    const providerOffer = offeredProjection.offer;
    assert.equal(offeredProjection.snapshot.children.find((child: { id: string }) => child.id === aliases[2]).age, 8);
    assert.deepEqual(providerOffer.childIds, aliases.slice(0, 2));
    assert.equal(providerOffer.allocations[aliases[0]], 12500);
    assert.ok(!JSON.stringify(providerOffer).includes(c1.id));
    const firstOfferExpiry = new Date(afterOffer1.offer.expiresAt).getTime();

    // 3. Provider replaces the live offer with [c1, c2, c3] on s2; deadline cannot extend past firstOfferExpiry
    const offer2 = await call("provider", `/v1/bookings/${req1.data.id}/actions`, {
      action: "offer",
      version: afterOffer1.version,
      amountFils: 30001,
      reason: "Include third child too",
      sessionId: s2.id,
      childIds: aliases,
    });
    assert.equal(offer2.status, 200);
    const afterOffer2 = await p.booking(actors.parent, req1.data.id);
    assert.ok(new Date(afterOffer2.offer.expiresAt).getTime() <= firstOfferExpiry);
    const s2AfterReplace = (await p.read("SELECT allocated FROM app.sessions WHERE id=$1", [s2.id]))[0];
    assert.equal(s2AfterReplace.allocated, 3);

    // 4. Parent cannot accept an unoffered/unowned child
    const badAccept = await call("parent", `/v1/bookings/${req1.data.id}/actions`, {
      action: "accept-offer",
      version: afterOffer2.version,
      childIds: [randomUUID()],
    });
    assert.equal(badAccept.status, 422);

    // 5. Parent accepts a subset [c1, c3] -> unused hold (1) is released on s2, amount recomputed from allocations
    const acceptSubset = await call("parent", `/v1/bookings/${req1.data.id}/actions`, {
      action: "accept-offer",
      version: afterOffer2.version,
      childIds: [c1.id, c3.id],
    });
    assert.equal(acceptSubset.status, 200);
    assert.equal(acceptSubset.data.state, "PAYMENT_DUE");
    const afterAccept = await p.booking(actors.parent, req1.data.id);
    assert.equal(afterAccept.session_id, s2.id);
    assert.equal(afterAccept.quantity, 2);
    // 30001 split across 3 = [10001, 10000, 10000] -> c1 + c3 = 20001
    assert.equal(afterAccept.amount_fils, 20001);
    const s2AfterAccept = (await p.read("SELECT allocated FROM app.sessions WHERE id=$1", [s2.id]))[0];
    assert.equal(s2AfterAccept.allocated, 2);
    const acceptedRoster = (await p.booking(actors.provider, req1.data.id)).snapshot.children;
    assert.equal(acceptedRoster.length, 2);
    assert.deepEqual(acceptedRoster.map((child: { id: string }) => child.id).sort(), [aliases[0], aliases[2]].sort());
    await p.act(actors.parent, randomUUID(), req1.data.id, {
      action: "proof", version: afterAccept.version, reference: "SYNTHETIC-NO-FUNDS",
    });
    const underReview = await p.booking(actors.parent, req1.data.id);
    await p.act(actors.admin, randomUUID(), req1.data.id, { action: "verify", version: underReview.version });
    const confirmedRoster = (await p.booking(actors.provider, req1.data.id)).snapshot.children;
    assert.equal(confirmedRoster.length, 2);
    assert.deepEqual(confirmedRoster.map((child: { firstName: string }) => child.firstName).sort(), ["ChildOne", "ChildThree"]);

    // 6. Independent basket: one valid item (c2 on s2) + one duplicate item (c1 already active on s2)
    const basketRes = await call("parent", "/v1/bookings/basket", {
      items: [
        {
          clientKey: "item-ok",
          sessionId: s2.id,
          activityVersion: 1,
          childIds: [c2.id],
          policyAccepted: true,
        },
        {
          clientKey: "item-dup",
          sessionId: s2.id,
          activityVersion: 1,
          childIds: [c1.id],
          policyAccepted: true,
        },
      ],
    });
    assert.equal(basketRes.status, 207);
    assert.equal(basketRes.data.results[0].ok, true);
    assert.equal(basketRes.data.results[1].ok, false);
    assert.equal(basketRes.data.results[1].status, 409);

    // 7. Expiry of an alternate-session OFFER_PENDING booking releases held capacity on offer.sessionId
    const b2Id = basketRes.data.results[0].id as string;
    const b2 = await p.booking(actors.parent, b2Id);
    await call("provider", `/v1/bookings/${b2Id}/actions`, {
      action: "offer",
      version: b2.version,
      amountFils: 12000,
      sessionId: s1Id,
      childIds: [aliasFor(b2Id, c2.id)],
    });
    assert.equal(
      (await p.read("SELECT allocated FROM app.sessions WHERE id=$1", [s1Id]))[0].allocated,
      1,
    );
    await p.read(
      "UPDATE app.bookings SET offer = jsonb_set(offer, '{expiresAt}', to_jsonb((now() - interval '1 minute')::text)) WHERE id=$1",
      [b2Id],
    );
    const expiredCount = await p.expire(10);
    assert.equal(expiredCount, 1);
    assert.equal(
      (await p.read("SELECT allocated FROM app.sessions WHERE id=$1", [s1Id]))[0].allocated,
      0,
    );
    // 8. GET /v1/bookings?scope=partner&sort=due places actionable bookings sorted by earliest deadline before terminal bookings
    const req3 = await call("parent", "/v1/bookings", {
      sessionId: s1Id,
      activityVersion: 1,
      childIds: [c2.id],
      policyAccepted: true,
    });
    assert.equal(req3.status, 201);
    const sortedRes = await fetch(
      `http://127.0.0.1:${port}/v1/bookings?scope=partner&sort=due`,
      { headers: { authorization: "Bearer provider" } },
    );
    assert.equal(sortedRes.status, 200);
    const sortedData = await sortedRes.json();
    assert.equal(sortedData.items.length, 3);
    assert.equal(sortedData.items[0].id, req3.data.id);
    assert.equal(sortedData.items[0].state, "REQUESTED");
    assert.ok(["EXPIRED", "CONFIRMED"].includes(sortedData.items[1].state));
    assert.ok(["EXPIRED", "CONFIRMED"].includes(sortedData.items[2].state));
  } finally {
    server.close();
    await pg.close();
  }
});
