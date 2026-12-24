import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestDatabase } from "./helpers.js";
import { Platform, type Actor } from "../src/platform.js";

test("R5: concurrent last-seat acceptances serialize in PostgreSQL and only one wins", async () => {
  const { pg, db } = await createTestDatabase();
  const p1 = new Platform(db, true);
  const p2 = new Platform(db, true);

  const owner: Actor = { id: randomUUID(), role: "parent", assuranceLevel: "aal2" };
  const admin: Actor = { id: randomUUID(), role: "admin", assuranceLevel: "aal2" };
  const familyA: Actor = { id: randomUUID(), role: "parent", assuranceLevel: "aal2" };
  const familyB: Actor = { id: randomUUID(), role: "parent", assuranceLevel: "aal2" };

  try {
    for (const actor of [owner, admin, familyA, familyB]) {
      await p1.me(actor.id, "synthetic@example.invalid");
      await p1.read("UPDATE app.profiles SET role=$2 WHERE id=$1", [actor.id, actor.role]);
    }
    await p1.read(
      "INSERT INTO app.platform_role_grants(user_id,role,granted_by,reason) VALUES($1,'content',$1,'Synthetic R5 concurrency')",
      [admin.id],
    );

    const org = await p1.apply(owner, {
      name: "Synthetic Concurrency Club",
      description: "Synthetic provider for last-seat concurrency.",
    });
    await p1.approve(admin, org.id, "approved");

    const { id: activityId, sessionId } = await p1.createActivity(owner, {
      providerId: org.id,
      title: "Last Seat Workshop",
      description: "Single-seat concurrency test activity.",
      category: "Arts",
      area: "Dubai",
      minAge: 5,
      maxAge: 12,
      priceFils: 10000,
      policy: "Full refund up to 24 hours before session start.",
      published: false,
      startsAt: "2030-07-01T10:00:00.000Z",
      cutoffAt: "2030-06-30T10:00:00.000Z",
      capacity: 1,
    });
    await p1.publishActivity(admin, activityId, true);

    const childA = (await p1.addChild(familyA, {
      firstName: "ChildA",
      surname: "Test",
      birthDate: "2022-01-01",
      area: "Dubai",
    })).id;
    const childB = (await p1.addChild(familyB, {
      firstName: "ChildB",
      surname: "Test",
      birthDate: "2022-02-01",
      area: "Dubai",
    })).id;

    const reqA = await p1.request(familyA, randomUUID(), {
      sessionId,
      activityVersion: 2,
      childIds: [childA],
      policyAccepted: true,
    });
    const reqB = await p2.request(familyB, randomUUID(), {
      sessionId,
      activityVersion: 2,
      childIds: [childB],
      policyAccepted: true,
    });

    const results = await Promise.allSettled([
      p1.act(owner, randomUUID(), reqA.id, { action: "accept", version: 1 }),
      p2.act(owner, randomUUID(), reqB.id, { action: "accept", version: 1 }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);

    const sessionRow = (await p1.read("SELECT allocated, capacity FROM app.sessions WHERE id=$1", [sessionId]))[0];
    assert.equal(sessionRow.allocated, 1);
    assert.equal(sessionRow.capacity, 1);

    const states = await p1.read(
      "SELECT state FROM app.bookings WHERE session_id=$1 ORDER BY state",
      [sessionId],
    );
    assert.deepEqual(
      states.map((r) => r.state),
      ["PAYMENT_DUE", "REQUESTED"],
    );
  } finally {
    await db.end?.();
    await pg.close();
  }
});
