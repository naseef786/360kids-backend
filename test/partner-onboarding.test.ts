import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createTestDatabase } from "./helpers.js";
import { grantFixtureRoles } from "./support/permissions.js";
import { Platform, type Actor } from "../src/platform.js";
import { createApp } from "../src/app.js";

test("Partner onboarding & published package selection snapshot, version guard, idempotency, and tenant isolation", async () => {
  const { pg, db } = await createTestDatabase();
  const p = new Platform(db, true);
  const actors: Record<string, Actor> = {
    applicant: { id: randomUUID(), role: "parent" },
    otherParent: { id: randomUUID(), role: "parent" },
    admin: { id: randomUUID(), role: "admin" },
    finance: { id: randomUUID(), role: "parent" },
  };
  for (const [k, a] of Object.entries(actors)) {
    await p.me(a.id, `${k}@example.invalid`);
    await grantFixtureRoles(p, a);
    await p.read("UPDATE app.profiles SET role=$2 WHERE id=$1", [a.id, a.role]);
  }
  await p.read(
    "INSERT INTO app.platform_role_grants(user_id,role,granted_by,reason) VALUES($1,'finance',$2,'test')",
    [actors.finance.id, actors.admin.id],
  );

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
  const call = async (token: string | null, method: string, path: string, body?: unknown, idemKey?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (idemKey) headers["idempotency-key"] = idemKey;
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    // 1. Public list is empty when no plans are published.
    const emptyPlans = await call(null, "GET", "/v1/subscription-plans");
    assert.equal(emptyPlans.status, 200);
    assert.equal(emptyPlans.data.items.length, 0);

    // 2. Draft plan is NOT exposed publicly; published plan IS exposed with tax & total.
    await call("finance", "PUT", "/v1/admin/subscription-plans", {
      code: "signature",
      name: "Signature Annual",
      annualPriceFils: 500000,
      taxBps: 500,
      promotionSlots: 5,
      published: false,
    });
    const pubDiscover = await call("finance", "PUT", "/v1/admin/subscription-plans", {
      code: "discover",
      name: "Discover Annual",
      annualPriceFils: 120000,
      taxBps: 500,
      promotionSlots: 0,
      published: true,
    });
    assert.equal(pubDiscover.status, 200);

    const visiblePlans = await call(null, "GET", "/v1/subscription-plans");
    assert.equal(visiblePlans.status, 200);
    assert.equal(visiblePlans.data.items.length, 1);
    assert.equal(visiblePlans.data.items[0].code, "discover");
    assert.equal(visiblePlans.data.items[0].tax_fils, 6000);
    assert.equal(visiblePlans.data.items[0].total_fils, 126000);
    assert.equal(visiblePlans.data.items[0].term_months, 12);

    const plan = visiblePlans.data.items[0];

    // 3. Submitting without a selected plan when published plans exist returns 422.
    const missingPlan = await call("applicant", "POST", "/v1/providers", {
      name: "Al Wasl Arts",
      description: "Creative arts workshops for children in Dubai.",
    });
    assert.equal(missingPlan.status, 422);

    // 4. Stale version check returns 409 after plan is repriced/updated.
    const repriced = await call("finance", "PUT", "/v1/admin/subscription-plans", {
      code: "discover",
      name: "Discover Annual Updated",
      annualPriceFils: 150000,
      taxBps: 500,
      promotionSlots: 1,
      published: true,
    });
    assert.equal(repriced.status, 200);
    assert.equal(repriced.data.version, plan.version + 1);

    const staleApply = await call("applicant", "POST", "/v1/providers", {
      name: "Al Wasl Arts",
      description: "Creative arts workshops for children in Dubai.",
      selectedPlanId: plan.id,
      selectedPlanVersion: plan.version,
    });
    assert.equal(staleApply.status, 409);

    // 5. Valid application with business details, current plan version, and idempotency key.
    const idem = randomUUID();
    const payload = {
      name: "Al Wasl Arts",
      legalName: "Al Wasl Arts LLC",
      tradeLicenseNumber: "DED-123456",
      businessEmail: "ops@alwasl-arts.example.invalid",
      businessPhone: "+971501234567",
      websiteUrl: "https://alwasl-arts.example.invalid",
      area: "Al Wasl",
      address: "Villa 12, Al Wasl Road, Dubai",
      contactName: "Nadia Al Hashimi",
      categories: ["Arts", "Crafts"],
      description: "Creative arts workshops for children aged 4 to 12 in Dubai.",
      selectedPlanId: repriced.data.id,
      selectedPlanVersion: repriced.data.version,
      termsAccepted: true,
    };
    const created = await call("applicant", "POST", "/v1/providers", payload, idem);
    assert.equal(created.status, 201);
    assert.equal(created.data.selectedPlanSnapshot.code, "discover");
    assert.equal(created.data.selectedPlanSnapshot.version, repriced.data.version);
    assert.equal(created.data.selectedPlanSnapshot.annualPriceFils, 150000);
    assert.equal(created.data.selectedPlanSnapshot.taxFils, 7500);
    assert.equal(created.data.selectedPlanSnapshot.totalFils, 157500);
    assert.equal(created.data.selectedPlanSnapshot.promotionSlots, 1);

    // Repeat tap with same idempotency key returns same record.
    const replay = await call("applicant", "POST", "/v1/providers", payload, idem);
    assert.equal(replay.status, 201);
    assert.equal(replay.data.id, created.data.id);

    // 6. Tenant isolation: unrelated parent cannot see pending application.
    const otherList = await call("otherParent", "GET", "/v1/providers");
    assert.equal(otherList.status, 200);
    assert.equal(otherList.data.total, 0);

    // 7. Admin sees full business fields + immutable plan snapshot even if plan later changes again.
    await call("finance", "PUT", "/v1/admin/subscription-plans", {
      code: "discover",
      name: "Discover v3",
      annualPriceFils: 200000,
      taxBps: 500,
      promotionSlots: 0,
      published: true,
    });
    const adminList = await call("admin", "GET", "/v1/providers?status=pending");
    assert.equal(adminList.status, 200);
    assert.equal(adminList.data.total, 1);
    const appRow = adminList.data.items[0];
    assert.equal(appRow.legal_name, "Al Wasl Arts LLC");
    assert.equal(appRow.trade_license_number, "DED-123456");
    assert.equal(appRow.selected_plan_snapshot.annualPriceFils, 150000);
    assert.equal(appRow.selected_plan_snapshot.version, repriced.data.version);

    // 8. Admin rejects with reason -> persisted and visible to applicant.
    const rejected = await call("admin", "POST", `/v1/providers/${created.data.id}/review`, {
      status: "rejected",
      reason: "Trade license copy needs renewal date confirmation.",
    });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.data.review_reason, "Trade license copy needs renewal date confirmation.");
    const applicantList = await call("applicant", "GET", "/v1/providers");
    assert.equal(applicantList.data.items[0].status, "rejected");
    assert.equal(applicantList.data.items[0].review_reason, "Trade license copy needs renewal date confirmation.");
  } finally {
    server.close();
    await pg.close();
  }
});
