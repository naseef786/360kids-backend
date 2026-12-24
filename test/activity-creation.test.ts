import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { createTestDatabase } from "./helpers.js";
import { Platform, type Actor } from "../src/platform.js";
import { createApp } from "../src/app.js";

test("R1/R1a: listing creation validates fields, scopes branches, enforces idempotency and gates publication", async () => {
  const { pg, db } = await createTestDatabase();
  const p = new Platform(db, true);
  const owner: Actor = { id: randomUUID(), role: "parent", assuranceLevel: "aal2" };
  const branchStaff: Actor = { id: randomUUID(), role: "parent", assuranceLevel: "aal2" };
  const outsider: Actor = { id: randomUUID(), role: "parent", assuranceLevel: "aal2" };
  const contentAdmin: Actor = { id: randomUUID(), role: "admin", assuranceLevel: "aal2" };

  let server: Server | undefined;
  try {
    for (const actor of [owner, branchStaff, outsider, contentAdmin]) {
      await p.me(actor.id, "synthetic@example.invalid");
      await p.read("UPDATE app.profiles SET role=$2 WHERE id=$1", [actor.id, actor.role]);
    }
    await p.read(
      "INSERT INTO app.platform_role_grants(user_id,role,granted_by,reason) VALUES($1,'content',$1,'Synthetic R1 test')",
      [contentAdmin.id],
    );

    const org = await p.apply(owner, {
      name: "Synthetic Studio",
      description: "Synthetic approved provider for R1.",
    });
    await p.approve(contentAdmin, org.id, "approved");
    const branchB = (await p.createBranch(owner, org.id, "Jumeirah Branch")).id;
    await p.setMember(owner, org.id, branchStaff.id, true);
    await p.setBranchRole(owner, org.id, branchB, branchStaff.id, "content_staff", true);

    const app = createApp("http://localhost:3000", p, async (token) => {
      const map: Record<string, Actor> = { owner, branchStaff, outsider, contentAdmin };
      const actor = map[token];
      if (!actor) throw new Error("Unauthorized");
      return { id: actor.id, email: "synthetic@example.invalid", assuranceLevel: "aal2" };
    });
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

    // Branch staff only sees their authorized active branch.
    const branchesRes = await fetch(`${url}/providers/${org.id}/branches?eligible=listing`, {
      headers: { Authorization: "Bearer branchStaff" },
    });
    assert.equal(branchesRes.status, 200);
    const branchesBody = await branchesRes.json();
    assert.equal(branchesBody.total, 1);
    assert.equal(branchesBody.items[0].id, branchB);

    // Rejected input (blank policy + cutoff after start) writes zero rows and returns field errors.
    const badRes = await fetch(`${url}/activities`, {
      method: "POST",
      headers: { Authorization: "Bearer branchStaff", "Content-Type": "application/json" },
      body: JSON.stringify({
        providerId: org.id,
        branchId: branchB,
        title: "Invalid Listing",
        description: "Valid description length here.",
        category: "Arts",
        area: "Jumeirah",
        minAge: 6,
        maxAge: 10,
        priceFils: 10000,
        policy: "",
        published: false,
        startsAt: "2030-06-01T10:00:00.000Z",
        cutoffAt: "2030-06-01T12:00:00.000Z",
        capacity: 10,
      }),
    });
    assert.equal(badRes.status, 422);
    const badBody = await badRes.json();
    assert.ok(badBody.fields.policy);
    assert.ok(badBody.fields.cutoffAt);
    assert.equal((await p.read("SELECT count(*)::int AS c FROM app.activities"))[0].c, 0);

    // Unauthorized user cannot create a listing.
    const validPayload = {
      providerId: org.id,
      branchId: branchB,
      title: "Branch Pottery",
      description: "Hands-on clay workshop for kids.",
      category: "Arts",
      area: "Jumeirah",
      minAge: 6,
      maxAge: 12,
      priceFils: 15000,
      policy: "Full refund up to 24 hours before session start.",
      published: false,
      startsAt: "2030-06-01T10:00:00.000Z",
      cutoffAt: "2030-05-31T20:00:00.000Z",
      capacity: 8,
    };
    const unauthRes = await fetch(`${url}/activities`, {
      method: "POST",
      headers: { Authorization: "Bearer outsider", "Content-Type": "application/json" },
      body: JSON.stringify(validPayload),
    });
    assert.equal(unauthRes.status, 403);
    assert.equal((await p.read("SELECT count(*)::int AS c FROM app.activities"))[0].c, 0);

    // Idempotent retry creates exactly 1 draft + 1 session, and conflicts on changed payload.
    const idemKey = randomUUID();
    const first = await fetch(`${url}/activities`, {
      method: "POST",
      headers: {
        Authorization: "Bearer branchStaff",
        "Content-Type": "application/json",
        "Idempotency-Key": idemKey,
      },
      body: JSON.stringify(validPayload),
    });
    assert.equal(first.status, 201);
    const firstBody = await first.json();

    const retry = await fetch(`${url}/activities`, {
      method: "POST",
      headers: {
        Authorization: "Bearer branchStaff",
        "Content-Type": "application/json",
        "Idempotency-Key": idemKey,
      },
      body: JSON.stringify(validPayload),
    });
    assert.equal(retry.status, 201);
    assert.deepEqual(await retry.json(), firstBody);
    assert.equal((await p.read("SELECT count(*)::int AS c FROM app.activities"))[0].c, 1);
    assert.equal((await p.read("SELECT count(*)::int AS c FROM app.sessions"))[0].c, 1);

    const conflict = await fetch(`${url}/activities`, {
      method: "POST",
      headers: {
        Authorization: "Bearer branchStaff",
        "Content-Type": "application/json",
        "Idempotency-Key": idemKey,
      },
      body: JSON.stringify({ ...validPayload, title: "Changed Title" }),
    });
    assert.equal(conflict.status, 409);

    // Draft is hidden from public discovery until authorized content admin publishes.
    const publicBefore = await (await fetch(`${url}/activities`)).json();
    assert.equal(publicBefore.total, 0);

    const publishRes = await fetch(`${url}/activities/${firstBody.id}/publication`, {
      method: "PUT",
      headers: { Authorization: "Bearer contentAdmin", "Content-Type": "application/json" },
      body: JSON.stringify({ published: true }),
    });
    assert.equal(publishRes.status, 200);

    const publicAfter = await (await fetch(`${url}/activities`)).json();
    assert.equal(publicAfter.total, 1);
    assert.equal(publicAfter.items[0].id, firstBody.id);
  } finally {
    const s = server;
    await new Promise<void>((resolve) => {
      if (s) s.close(() => resolve());
      else resolve();
    });
    await db.end?.();
    await pg.close();
  }
});
