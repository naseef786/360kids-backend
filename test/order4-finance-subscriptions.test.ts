import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createTestDatabase } from "./helpers.js";
import { grantFixtureRoles } from "./support/permissions.js";
import { Platform, type Actor } from "../src/platform.js";
import {
  addCalendarMonths,
  computeAllocationBreakdown,
  thirdBusinessDay1700Dubai,
  vettedPaymentLink,
} from "../src/finance.js";
import { createApp } from "../src/app.js";

test("Order 4 helpers: integer-fils breakdown, vetted payment links, 3rd business day 17:00 Dubai, and leap-day 12-month renewal", () => {
  assert.deepEqual(computeAllocationBreakdown(15000, 1000, 500), {
    grossFils: 15000,
    commissionFils: 1500,
    taxFils: 75,
    netProviderFils: 13425,
  });

  assert.equal(
    vettedPaymentLink("https://pay.merchant.example/inv/123", ["pay.merchant.example"]),
    "https://pay.merchant.example/inv/123",
  );
  assert.throws(
    () => vettedPaymentLink("http://pay.merchant.example/inv/123", ["pay.merchant.example"]),
    /HTTPS/,
  );
  assert.throws(
    () => vettedPaymentLink("https://evil.example/inv/123", ["pay.merchant.example"]),
    /allowlist/,
  );

  // Thursday 2026-11-26 10:00 Dubai -> Fri (1), Mon (2), Tue (3) = 2026-12-01 17:00 Dubai (13:00 UTC)
  const due = thirdBusinessDay1700Dubai(new Date("2026-11-26T06:00:00Z"));
  assert.equal(due.toISOString(), "2026-12-01T13:00:00.000Z");

  // Leap-day start clamps to Feb 28 next year
  const leapEnd = addCalendarMonths(new Date("2028-02-29T10:00:00Z"), 12);
  assert.equal(leapEnd.toISOString(), "2029-02-28T10:00:00.000Z");
});

test("Order 4 HTTP: provider terms, weekly settlement batch, and annual subscription lifecycle", async () => {
  const { pg, db } = await createTestDatabase();
  const p = new Platform(db, true);
  const actors: Record<string, Actor> = {
    parent: { id: randomUUID(), role: "parent" },
    provider: { id: randomUUID(), role: "provider" },
    admin: { id: randomUUID(), role: "admin" },
    finance: { id: randomUUID(), role: "parent" },
  };
  for (const a of Object.values(actors)) {
    await p.me(a.id, "synthetic@example.invalid");
    await grantFixtureRoles(p, a);
    await p.read("UPDATE app.profiles SET role=$2 WHERE id=$1", [a.id, a.role]);
  }
  await p.read(
    "INSERT INTO app.platform_role_grants(user_id,role,granted_by,reason) VALUES($1,'finance',$2,'test')",
    [actors.finance.id, actors.admin.id],
  );

  const provider = await p.apply(actors.provider, {
    name: "Synthetic Provider",
    description: "Order 4 settlement & subscription test",
  });
  await p.approve(actors.admin, provider.id, "approved");
  const act = await p.createActivity(actors.admin, {
    providerId: provider.id,
    title: "Synthetic Swimming",
    description: "Synthetic swimming",
    category: "Sports",
    area: "Dubai",
    minAge: 5,
    maxAge: 14,
    priceFils: 20000,
    policy: "Synthetic policy",
    published: true,
    startsAt: "2030-08-10T10:00:00Z",
    cutoffAt: "2030-08-09T10:00:00Z",
    capacity: 4,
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
    // 1. Confirm a booking
    const b1 = await call("parent", "POST", "/v1/bookings", {
      sessionId: sId,
      activityVersion: 1,
      childIds: [child.id],
      policyAccepted: true,
    });
    await call("provider", "POST", `/v1/bookings/${b1.data.id}/actions`, { action: "accept", version: 1 });
    await call("parent", "POST", `/v1/bookings/${b1.data.id}/actions`, { action: "proof", version: 2, reference: "BANK-1" });
    await call("finance", "POST", `/v1/bookings/${b1.data.id}/actions`, { action: "verify", version: 3 });

    // Preparing settlement without provider terms fails (409)
    assert.equal(
      (await call("finance", "POST", "/v1/admin/settlements/prepare", { batchDate: "2026-12-16" })).status,
      409,
    );

    // Configure provider terms (10% commission, 5% VAT on commission) -> net = 20000 - 2000 - 100 = 17900
    assert.equal(
      (await call("finance", "PUT", `/v1/admin/providers/${provider.id}/terms`, { commissionBps: 1000, taxBps: 500 })).status,
      200,
    );

    const prep = await call("finance", "POST", "/v1/admin/settlements/prepare", { batchDate: "2026-12-16" });
    assert.equal(prep.status, 201);
    assert.equal(prep.data.totalFils, 17900);
    assert.equal(prep.data.count, 1);

    // Second prepare finds 0 unreserved bookings
    const prep2 = await call("finance", "POST", "/v1/admin/settlements/prepare", { batchDate: "2026-12-16" });
    assert.equal(prep2.data.totalFils, 0);
    assert.equal(prep2.data.count, 0);

    const exec = await call("finance", "POST", `/v1/admin/settlements/${prep.data.id}/execute`, {
      executionReference: "WPS-BATCH-2026-12-16",
    });
    assert.equal(exec.status, 200);
    assert.equal(exec.data.status, "executed");

    // 2. Annual subscription plan cannot publish without price/tax/slots
    const badPlan = await call("finance", "PUT", "/v1/admin/subscription-plans", {
      code: "spotlight",
      name: "Spotlight",
      published: true,
    });
    assert.equal(badPlan.status, 422);

    const plan = await call("finance", "PUT", "/v1/admin/subscription-plans", {
      code: "spotlight",
      name: "Spotlight",
      annualPriceFils: 120000,
      taxBps: 500,
      promotionSlots: 2,
      published: true,
    });
    assert.equal(plan.status, 200);

    const inv1 = await call("finance", "POST", "/v1/admin/subscription-invoices", {
      providerId: provider.id,
      planId: plan.data.id,
    });
    assert.equal(inv1.status, 201);
    assert.equal(inv1.data.amountFils, 126000);
    assert.equal(inv1.data.planSnapshot.annualPriceFils, 120000);
    assert.equal(inv1.data.planSnapshot.version, plan.data.version);

    // aal1 finance caller cannot issue invoices (step-up required)
    const prevAal = actors.finance.assuranceLevel;
    actors.finance.assuranceLevel = "aal1";
    const noStepUp = await call("finance", "POST", "/v1/admin/subscription-invoices", {
      providerId: provider.id,
      planId: plan.data.id,
    });
    actors.finance.assuranceLevel = prevAal;
    assert.equal(noStepUp.status, 403);

    const paid1 = await call("finance", "POST", `/v1/admin/subscription-invoices/${inv1.data.id}/verify`, {
      reference: "SUB-PAY-1",
    });
    assert.equal(paid1.status, 200);
    const firstExpiry = new Date(paid1.data.expiresAt).getTime();

    // Early renewal extends existing expiry by another 12 months
    const inv2 = await call("finance", "POST", "/v1/admin/subscription-invoices", {
      providerId: provider.id,
      planId: plan.data.id,
    });
    const paid2 = await call("finance", "POST", `/v1/admin/subscription-invoices/${inv2.data.id}/verify`, {
      reference: "SUB-PAY-2",
    });
    assert.ok(new Date(paid2.data.expiresAt).getTime() > firstExpiry);

    // 3. D10 expiry enforcement: expired subscription hides public listings and blocks new bookings, while preserving existing bookings
    await p.read(
      "UPDATE app.subscriptions SET expires_at = now() - interval '1 minute' WHERE provider_id=$1",
      [provider.id],
    );
    const pubExpired = await fetch(`http://127.0.0.1:${port}/v1/activities`);
    assert.equal((await pubExpired.json()).total, 0);
    const blockedBooking = await call("parent", "POST", "/v1/bookings", {
      sessionId: sId,
      activityVersion: 1,
      childIds: [child.id],
      policyAccepted: true,
    });
    assert.equal(blockedBooking.status, 409);
    const existingRead = await call("parent", "GET", `/v1/bookings/${b1.data.id}`);
    assert.equal(existingRead.status, 200);
  } finally {
    server.close();
    await pg.close();
  }
});
