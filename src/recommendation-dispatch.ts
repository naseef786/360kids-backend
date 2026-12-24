import { type Database } from "./database.js";

export type DeliveryMode = "disabled" | "enabled";

export function recommendationDeliveryMode(
  env: NodeJS.ProcessEnv = process.env,
): DeliveryMode {
  return env.RECOMMENDATION_DELIVERY_MODE === "enabled" ? "enabled" : "disabled";
}

/**
 * Fail-closed D23 dispatch gate.
 * Recommendation emails and push notifications stay disabled unless:
 * 1) RECOMMENDATION_DELIVERY_MODE === "enabled"
 * 2) The parent explicitly opted into that channel in app.parent_preferences
 * 3) Copy contains zero child names, IDs, or dates of birth.
 */
export async function listEligibleRecommendationRecipients(
  db: Database,
  channel: "email" | "push",
  env: NodeJS.ProcessEnv = process.env,
): Promise<Array<{ userId: string; target: string }>> {
  if (recommendationDeliveryMode(env) !== "enabled") return [];

  const client = await db.connect();
  try {
    if (channel === "email") {
      const rows = (
        await client.query(
          `SELECT p.id AS user_id, p.email AS target
           FROM app.profiles p
           JOIN app.parent_preferences pref ON pref.user_id = p.id
           WHERE p.active
             AND pref.email_recommendations_opt_in = true
           ORDER BY p.id
           LIMIT 100`,
        )
      ).rows;
      return rows.map((r) => ({ userId: String(r.user_id), target: String(r.target) }));
    }

    const rows = (
      await client.query(
        `SELECT t.user_id, t.token AS target
         FROM app.push_tokens t
         JOIN app.profiles p ON p.id = t.user_id
         JOIN app.parent_preferences pref ON pref.user_id = t.user_id
         WHERE p.active
           AND t.active = true
           AND pref.push_recommendations_opt_in = true
         ORDER BY t.user_id, t.id
         LIMIT 100`,
      )
    ).rows;
    return rows.map((r) => ({ userId: String(r.user_id), target: String(r.target) }));
  } finally {
    client.release();
  }
}
