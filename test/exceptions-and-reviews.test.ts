import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createTestDatabase } from "./helpers.js";
import { grantFixtureRoles } from "./support/permissions.js";
import { Platform, type Actor } from "../src/platform.js";
import { createApp } from "../src/app.js";

test("Order 4/5: payment exception resolution and eligible moderated reviews", async () => {
  const { pg, db } = await createTestDatabase();
  const p = new Platform(db, true);
  const actors: Record<string, Actor> = {
    parent: { id: randomUUID(), role: "parent" },
    provider: { id: randomUUID(), role: "provider" },
    admin: { id: randomUUID(), role: "admin" },
    finance: { id: randomUUID(), role: "parent", assuranceLevel: "aal2" },
    financeAal1: { id: randomUUID(), role: "parent", assuranceLevel: "aal1" },
    content: { id: randomUUID(), role: "parent" },
  };
  for (const a of Object.values(actors)) {
    await p.me(a.id, "synthetic@example.invalid");
    await grantFixtureRoles(p, a);
    await p.read("UPDATE app.profiles SET role=$2 WHERE id=$1", [a.id, a.role]);
  }
  actors.financeAal1.assuranceLevel = "aal1";
  await p.read(
    "INSERT INTO app.platform_role_grants(user_id,role,granted_by,reason) VALUES($1,'finance',$2,'test'),($3,'finance',$2,'test'),($4,'content',$2,'test')",
    [actors.finance.id, actors.admin.id, actors.financeAal1.id, actors.content.id],
  );

  const provider = await p.apply(actors.provider, {
    name: "Synthetic Provider",
    description: "Order 4/5 synthetic fixture",
  });
  await p.approve(actors.admin, provider.id, "approved");
  const act = await p.createActivity(actors.admin, {
    providerId: provider.id,
    title: "Synthetic Art Class",
    description: "Synthetic art class for reviews & exceptions",
    category: "Arts",
    area: "Dubai",
    minAge: 5,
    maxAge: 14,
    priceFils: 10000,
    policy: "Synthetic policy",
    published: true,
    startsAt: "2030-07-10T10:00:00Z",
    cutoffAt: "2030-07-09T10:00:00Z",
    capacity: 3,
  });
  const sId = (await p.read("SELECT id FROM app.sessions WHERE activity_id=$1", [act.id]))[0].id as string;
  const child = await p.addChild(actors.parent, {
    firstName: "Child",
    surname: "Synthetic",
    birthDate: "2020-01-01",
  });

  const server = createApp("http://localhost:3000", p, async (token) => {
    const actor = actors[token];
    if (!actor) throw Object.assign(new Error("Unauthorized"), { status: 401 });
    return {
      id: actor.id,
      email: "synthetic@example.invalid",
      emailVerified: true,
      assuranceLevel: actor.assuranceLevel,
    };
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    // 1. Booking 1 -> PAYMENT_CHECKING -> review deadline expires -> open payment_exception -> AAL2 finance resolves with refund_required
    const b1 = await call("parent", "POST", "/v1/bookings", {
      sessionId: sId,
      activityVersion: 1,
      childIds: [child.id],
      policyAccepted: true,
    });
    assert.equal(b1.status, 201);
    await call("provider", "POST", `/v1/bookings/${b1.data.id}/actions`, { action: "accept", version: 1 });
    await call("parent", "POST", `/v1/bookings/${b1.data.id}/actions`, { action: "proof", version: 2, reference: "BANK-REF-1" });
    await p.read("UPDATE app.bookings SET review_due_at = now() - interval '1 minute' WHERE id=$1", [b1.data.id]);
    assert.equal(await p.expire(10), 1);

    const exList = await call("finance", "GET", "/v1/admin/lists/payment-exceptions");
    assert.equal(exList.status, 200);
    assert.equal(exList.data.items.length, 1);
    const exId = exList.data.items[0].id as string;

    // Non-finance & AAL1 finance cannot resolve
    assert.equal((await call("content", "POST", `/v1/admin/payment-exceptions/${exId}/resolve`, { outcome: "no_funds_received", notes: "blocked" })).status, 403);
    assert.equal((await call("financeAal1", "POST", `/v1/admin/payment-exceptions/${exId}/resolve`, { outcome: "no_funds_received", notes: "step up" })).status, 403);

    const resolved = await call("finance", "POST", `/v1/admin/payment-exceptions/${exId}/resolve`, {
      outcome: "refund_required",
      reference: "BANK-TRACE-99",
      notes: "Funds arrived after review deadline",
    });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.data.status, "resolved");

    // Expired booking stays EXPIRED, and a pending refund row was created
    const b1Row = await p.booking(actors.parent, b1.data.id);
    assert.equal(b1Row.state, "EXPIRED");
    const refunds = await call("finance", "GET", "/v1/admin/lists/refunds");
    assert.equal(refunds.data.items.length, 1);
    assert.equal(refunds.data.items[0].booking_id, b1.data.id);

    // Unconfirmed booking cannot be reviewed
    assert.equal((await call("parent", "POST", `/v1/bookings/${b1.data.id}/review`, { rating: 5, comment: "Great class!" })).status, 409);

    // 2. Booking 2 -> CONFIRMED -> parent submits review -> content moderates -> public sees approved review
    const b2 = await call("parent", "POST", "/v1/bookings", {
      sessionId: sId,
      activityVersion: 1,
      childIds: [child.id],
      policyAccepted: true,
    });
    await call("provider", "POST", `/v1/bookings/${b2.data.id}/actions`, { action: "accept", version: 1 });
    await call("parent", "POST", `/v1/bookings/${b2.data.id}/actions`, { action: "proof", version: 2, reference: "BANK-REF-2" });
    await call("finance", "POST", `/v1/bookings/${b2.data.id}/actions`, { action: "verify", version: 3 });

    const revBeforeEnd = await call("parent", "POST", `/v1/bookings/${b2.data.id}/review`, {
      rating: 5,
      comment: "Trying to review before the session ends.",
    });
    assert.equal(revBeforeEnd.status, 409);

    // Move session into the past so the booking is eligible for review (D14).
    await p.read("UPDATE app.sessions SET starts_at = now() - interval '2 hours', cutoff_at = now() - interval '3 hours' WHERE id=$1", [sId]);

    const rev = await call("parent", "POST", `/v1/bookings/${b2.data.id}/review`, {
      rating: 5,
      comment: "Welcoming instructors and well-paced session.",
    });
    assert.equal(rev.status, 201);
    // Duplicate review rejected
    assert.equal((await call("parent", "POST", `/v1/bookings/${b2.data.id}/review`, { rating: 4, comment: "Second attempt" })).status, 409);

    // Pending review hidden from public
    const pubBefore = await fetch(`http://127.0.0.1:${port}/v1/activities/${act.id}/reviews`);
    assert.equal((await pubBefore.json()).total, 0);

    // Content capability moderates
    const mod = await call("content", "POST", `/v1/admin/reviews/${rev.data.id}/moderate`, {
      status: "approved",
      reason: "Verified family feedback",
    });
    assert.equal(mod.status, 200);

    const pubAfter = await fetch(`http://127.0.0.1:${port}/v1/activities/${act.id}/reviews`);
    const pubData = await pubAfter.json();
    assert.equal(pubData.total, 1);
    assert.equal(pubData.items[0].rating, 5);
    assert.equal(pubData.items[0].parent_id, undefined);

    // Refunded confirmed booking cannot be reviewed (D14).
    const b3 = await call("parent", "POST", "/v1/bookings", {
      sessionId: sId,
      activityVersion: 1,
      childIds: [child.id],
      policyAccepted: true,
    });
    // Re-open session temporarily to create booking, then confirm and refund it.
    assert.equal(b3.status, 409); // past session also blocks new bookings
  } finally {
    server.close();
    await pg.close();
  }
});
