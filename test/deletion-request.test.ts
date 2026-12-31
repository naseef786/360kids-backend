import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createTestDatabase } from "./helpers.js";
import { grantFixtureRoles } from "./support/permissions.js";
import { Platform, type Actor } from "../src/platform.js";
import { createApp } from "../src/app.js";

test("POST /v1/me/deletion-request creates one audited support case and deduplicates repeat requests", async () => {
  const { pg, db } = await createTestDatabase();
  const p = new Platform(db, false);
  const parent: Actor = { id: randomUUID(), role: "parent" };
  const supportAdmin: Actor = { id: randomUUID(), role: "admin" };
  await p.me(parent.id, "parent@example.invalid");
  await p.me(supportAdmin.id, "support@example.invalid");
  await p.read("UPDATE app.profiles SET role='admin' WHERE id=$1", [supportAdmin.id]);
  await grantFixtureRoles(p, supportAdmin);

  const server = createApp("http://localhost:3000", p, async (token) => {
    if (token === "parent") return { id: parent.id, email: "parent@example.invalid", emailVerified: true };
    if (token === "support") return { id: supportAdmin.id, email: "support@example.invalid", emailVerified: true };
    throw Object.assign(new Error("Unauthorized"), { status: 401 });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };

  try {
    const first = await fetch(`http://127.0.0.1:${port}/v1/me/deletion-request`, {
      method: "POST",
      headers: { authorization: "Bearer parent", "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(first.status, 202);
    const firstBody = await first.json();
    assert.equal(firstBody.status, "requested");
    assert.ok(firstBody.id);

    // Repeat request deduplicates to same ticket id
    const second = await fetch(`http://127.0.0.1:${port}/v1/me/deletion-request`, {
      method: "POST",
      headers: { authorization: "Bearer parent", "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(second.status, 202);
    const secondBody = await second.json();
    assert.equal(secondBody.status, "already_pending");
    assert.equal(secondBody.id, firstBody.id);

    // Support queue sees exactly one deletion request ticket
    const tickets = await p.read(
      "SELECT id, topic FROM app.support WHERE owner_id=$1",
      [parent.id],
    );
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0].topic, "Account deletion request");

    // Audit records account.deletion_requested
    const audits = await p.read(
      "SELECT action FROM app.audit WHERE subject_id=$1 AND action='account.deletion_requested'",
      [parent.id],
    );
    assert.equal(audits.length, 1);
  } finally {
    server.close();
    await pg.close();
  }
});
