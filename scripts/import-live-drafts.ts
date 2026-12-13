import "dotenv/config";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { database, transaction } from "../src/database.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extractPath = path.resolve(__dirname, "../../docs/live-site-extract.json");

const raw = JSON.parse(await readFile(extractPath, "utf8")) as {
  courses: Array<{
    title: string;
    shortDescription: string;
    description: string;
    priceFils: number;
    categories: string[];
  }>;
};

const db = database();
try {
  const result = await transaction(db, async (c) => {
    const provider = (
      await c.query("SELECT id FROM app.providers WHERE status='approved' ORDER BY created_at ASC LIMIT 1")
    ).rows[0];
    if (!provider) {
      throw new Error("No approved provider exists to own draft imported activities.");
    }
    const branch = (
      await c.query(
        "SELECT id FROM app.provider_branches WHERE provider_id=$1 AND active ORDER BY id ASC LIMIT 1",
        [provider.id],
      )
    ).rows[0];
    const branchId = branch?.id ?? provider.id;
    let inserted = 0;
    let skipped = 0;
    for (const course of raw.courses) {
      const existing = (
        await c.query("SELECT id FROM app.activities WHERE lower(title)=lower($1) LIMIT 1", [course.title])
      ).rows[0];
      if (existing) {
        skipped++;
        continue;
      }
      const description =
        course.description || course.shortDescription || "Draft imported from 360kidsactivity.com for review.";
      const category = course.categories[0] || "Activities";
      // Price must be positive per schema; unpriced courses get 10000 fils placeholder in UNPUBLISHED draft only.
      const priceFils = course.priceFils > 0 ? course.priceFils : 10000;
      await c.query(
        `INSERT INTO app.activities(id,provider_id,branch_id,title,description,category,area,min_age,max_age,price_fils,policy,published)
         VALUES($1,$2,$3,$4,$5,$6,'Dubai',0,16,$7,'Pending verified provider policy and schedule.',false)`,
        [randomUUID(), provider.id, branchId, course.title.slice(0, 200), description.slice(0, 4000), category.slice(0, 100), priceFils],
      );
      inserted++;
    }
    return { inserted, skipped };
  });
  console.log(`Draft import complete (published=false, no sessions invented): ${result.inserted} inserted, ${result.skipped} skipped.`);
} finally {
  await db.end?.();
}
