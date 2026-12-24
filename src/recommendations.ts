import { randomUUID } from "node:crypto";
import { type Database } from "./database.js";
import { ageOnDate, dubaiDate, possibleAges } from "./eligibility.js";
import { fail, type Actor } from "./platform.js";

export type RelaxedFilter = "area" | "category";
export type RecommendationTrigger =
  | "empty_search"
  | "declined_booking"
  | "expired_booking"
  | "cancelled_by_provider";
export type RecommendationEventType = "impression" | "click" | "booking_created";

export interface RecommendationFilters {
  category?: string;
  area?: string;
  ageMin?: number;
  ageMax?: number;
  excludeActivityId?: string;
  limit?: number;
}

export interface RecommendationItem {
  id: string;
  title: string;
  description: string;
  provider_name: string;
  category: string;
  area: string;
  min_age: number;
  max_age: number;
  price_fils: number;
  next_session_starts_at: string;
  match_tier: "exact" | "same_category" | "same_area" | "saved_interest" | "upcoming";
  relaxed_filters: RelaxedFilter[];
}

export interface RecommendationResult {
  items: RecommendationItem[];
  total: number;
  availability_note: "provider_checks_availability";
  multi_age_mismatch: boolean;
  relaxed_applied: boolean;
}

export interface ParentPreferences {
  preferred_area: string | null;
  preferred_categories: string[];
  email_recommendations_opt_in: boolean;
  push_recommendations_opt_in: boolean;
  updated_at: string | null;
}

function normalize(value?: string | null): string | null {
  const trimmed = value?.trim().toLowerCase().replace(/\s+/g, " ");
  return trimmed ? trimmed : null;
}

function computeRelaxed(
  rowCategory: string,
  rowArea: string,
  reqCategory: string | null,
  reqArea: string | null,
): RelaxedFilter[] {
  const relaxed: RelaxedFilter[] = [];
  if (reqArea && normalize(rowArea) !== reqArea) relaxed.push("area");
  if (reqCategory && normalize(rowCategory) !== reqCategory) relaxed.push("category");
  return relaxed;
}

function computeTier(
  tierRank: number,
): RecommendationItem["match_tier"] {
  if (tierRank === 0) return "exact";
  if (tierRank === 1) return "same_category";
  if (tierRank === 2) return "same_area";
  if (tierRank === 3) return "saved_interest";
  return "upcoming";
}

/**
 * Stateless, server-side rule-based recommendations over public approved listings.
 * Hard filters (published, approved provider, active subscription, future open session,
 * excludeActivityId, and age eligibility) are never relaxed.
 */
export async function recommendActivities(
  db: Database,
  filters: RecommendationFilters = {},
  actor?: Actor,
): Promise<RecommendationResult> {
  const limit = Math.min(Math.max(filters.limit ?? 6, 1), 12);
  let reqCategory = normalize(filters.category);
  let reqArea = normalize(filters.area);

  let ageMin = filters.ageMin;
  let ageMax = filters.ageMax;
  if (ageMin !== undefined && ageMax !== undefined && ageMin > ageMax) {
    fail(422, "Minimum age cannot exceed maximum age.");
  }
  if (ageMin !== undefined && ageMax === undefined) ageMax = ageMin;
  if (ageMax !== undefined && ageMin === undefined) ageMin = ageMax;

  const userId = actor && actor.role !== "public" && actor.id ? actor.id : null;

  const client = await db.connect();
  try {
    // Use optional saved parent area preference only when caller did not specify an area.
    if (userId && !reqArea) {
      const pref = (
        await client.query(
          "SELECT preferred_area FROM app.parent_preferences WHERE user_id = $1",
          [userId],
        )
      ).rows[0];
      if (pref?.preferred_area) {
        reqArea = normalize(String(pref.preferred_area));
      }
    }

    const result = await client.query(
      `WITH open_sessions AS (
         SELECT s.activity_id, MIN(s.starts_at) AS next_session_starts_at
         FROM app.sessions s
         WHERE s.cutoff_at > now() AND s.allocated < s.capacity
         GROUP BY s.activity_id
       ),
       interest_categories AS (
         SELECT DISTINCT lower(trim(a.category)) AS category
         FROM app.saved_activities sa
         JOIN app.activities a ON a.id = sa.activity_id
         WHERE $6::uuid IS NOT NULL AND sa.user_id = $6::uuid
         UNION
         SELECT DISTINCT lower(trim(cat)) AS category
         FROM app.parent_preferences pp, unnest(pp.preferred_categories) AS cat
         WHERE $6::uuid IS NOT NULL AND pp.user_id = $6::uuid
       ),
       candidates AS (
         SELECT
           a.id,
           a.title,
           a.description,
           p.name AS provider_name,
           a.category,
           a.area,
           a.min_age,
           a.max_age,
           a.price_fils,
           os.next_session_starts_at,
           CASE
             WHEN $1::text IS NOT NULL AND lower(trim(a.category)) = $1
               AND $2::text IS NOT NULL AND lower(trim(a.area)) = $2 THEN 0
             WHEN $1::text IS NOT NULL AND lower(trim(a.category)) = $1 THEN 1
             WHEN $2::text IS NOT NULL AND lower(trim(a.area)) = $2 THEN 2
             WHEN EXISTS (SELECT 1 FROM interest_categories sc WHERE sc.category = lower(trim(a.category))) THEN 3
             ELSE 4
           END AS tier_rank
         FROM app.activities a
         JOIN app.providers p ON p.id = a.provider_id
         JOIN open_sessions os ON os.activity_id = a.id
         WHERE a.published
           AND p.status = 'approved'
           AND NOT EXISTS (
             SELECT 1 FROM app.subscriptions sub
             WHERE sub.provider_id = p.id AND sub.expires_at <= now()
           )
           AND ($5::uuid IS NULL OR a.id <> $5::uuid)
           AND ($3::int IS NULL OR a.min_age <= $3)
           AND ($4::int IS NULL OR a.max_age >= $4)
       )
       SELECT
         id, title, description, provider_name, category, area,
         min_age, max_age, price_fils, next_session_starts_at, tier_rank
       FROM candidates
       ORDER BY tier_rank ASC, next_session_starts_at ASC, id ASC
       LIMIT $7`,
      [
        reqCategory,
        reqArea,
        ageMin ?? null,
        ageMax ?? null,
        filters.excludeActivityId ?? null,
        userId,
        limit,
      ],
    );

    const items: RecommendationItem[] = result.rows.map((row) => ({
      id: String(row.id),
      title: String(row.title),
      description: String(row.description),
      provider_name: String(row.provider_name),
      category: String(row.category),
      area: String(row.area),
      min_age: Number(row.min_age),
      max_age: Number(row.max_age),
      price_fils: Number(row.price_fils),
      next_session_starts_at: new Date(row.next_session_starts_at).toISOString(),
      match_tier: computeTier(Number(row.tier_rank)),
      relaxed_filters: computeRelaxed(
        String(row.category),
        String(row.area),
        normalize(filters.category),
        normalize(filters.area),
      ),
    }));

    const multiAgeMismatch =
      ageMin !== undefined &&
      ageMax !== undefined &&
      ageMin < ageMax &&
      items.length === 0;

    return {
      items,
      total: items.length,
      availability_note: "provider_checks_availability",
      multi_age_mismatch: multiAgeMismatch,
      relaxed_applied: items.some((item) => item.relaxed_filters.length > 0),
    };
  } finally {
    client.release();
  }
}

/**
 * Derive privacy-safe alternative suggestions for DECLINED, EXPIRED, or
 * provider-initiated CANCELLED bookings. Child PII is never returned.
 */
export async function alternativesForBooking(
  db: Database,
  actor: Actor,
  bookingId: string,
  limit = 6,
): Promise<RecommendationResult & { bookingId: string; state: string; trigger: RecommendationTrigger }> {
  const client = await db.connect();
  let context: {
    id: string;
    state: string;
    cancelled_by_role: string | null;
    activity_id: string;
    category: string;
    area: string;
    starts_at: string;
    ages: Array<{ birth_date: string | null; age_years: number | null; age_recorded_on: string | null }>;
  };

  try {
    const bookingRow = (
      await client.query(
        `SELECT b.id, b.state, b.cancelled_by_role, a.id AS activity_id, a.category, a.area, s.starts_at
         FROM app.bookings b
         JOIN app.sessions s ON s.id = b.session_id
         JOIN app.activities a ON a.id = s.activity_id
         WHERE b.id = $3
           AND ($2::text <> 'public' AND app.can_access_booking($1, b.id))`,
        [actor.id, actor.role, bookingId],
      )
    ).rows[0];

    if (!bookingRow) fail(404, "Booking not found.");
    const state = String(bookingRow.state);
    const cancelledByRole = bookingRow.cancelled_by_role ? String(bookingRow.cancelled_by_role) : null;
    const eligible =
      state === "DECLINED" ||
      state === "EXPIRED" ||
      (state === "CANCELLED" && cancelledByRole === "provider");

    if (!eligible) {
      fail(409, "Alternatives are only available for declined, expired, or provider-cancelled requests.");
    }

    const participantRows = (
      await client.query(
        `SELECT c.birth_date, c.age_years, c.age_recorded_on
         FROM app.participants j
         JOIN app.children c ON c.id = j.child_id
         WHERE j.booking_id = $1`,
        [bookingId],
      )
    ).rows;

    context = {
      id: String(bookingRow.id),
      state,
      cancelled_by_role: cancelledByRole,
      activity_id: String(bookingRow.activity_id),
      category: String(bookingRow.category),
      area: String(bookingRow.area),
      starts_at: new Date(bookingRow.starts_at).toISOString(),
      ages: participantRows.map((row) => ({
        birth_date: row.birth_date ? String(row.birth_date).slice(0, 10) : null,
        age_years: row.age_years === null || row.age_years === undefined ? null : Number(row.age_years),
        age_recorded_on: row.age_recorded_on ? String(row.age_recorded_on).slice(0, 10) : null,
      })),
    };
  } finally {
    client.release();
  }

  const sessionDate = new Date(`${dubaiDate(new Date(context.starts_at))}T00:00:00Z`);
  let ageMin: number | undefined;
  let ageMax: number | undefined;

  for (const child of context.ages) {
    if (child.birth_date) {
      const age = ageOnDate(new Date(`${child.birth_date}T00:00:00Z`), sessionDate);
      if (age >= 0 && age <= 18) {
        ageMin = ageMin === undefined ? age : Math.min(ageMin, age);
        ageMax = ageMax === undefined ? age : Math.max(ageMax, age);
      }
    } else if (child.age_years !== null && child.age_recorded_on) {
      const [youngest, oldest] = possibleAges(
        child.age_years,
        new Date(`${child.age_recorded_on}T00:00:00Z`),
        sessionDate,
      );
      ageMin = ageMin === undefined ? youngest : Math.min(ageMin, youngest);
      ageMax = ageMax === undefined ? oldest : Math.max(ageMax, oldest);
    }
  }

  const recs = await recommendActivities(
    db,
    {
      category: context.category,
      area: context.area,
      ageMin,
      ageMax,
      excludeActivityId: context.activity_id,
      limit,
    },
    actor,
  );

  const trigger: RecommendationTrigger =
    context.state === "EXPIRED"
      ? "expired_booking"
      : context.state === "CANCELLED"
        ? "cancelled_by_provider"
        : "declined_booking";

  return {
    bookingId: context.id,
    state: context.state,
    trigger,
    ...recs,
  };
}

export async function getPreferences(db: Database, actor: Actor): Promise<ParentPreferences> {
  const client = await db.connect();
  try {
    const row = (
      await client.query(
        `SELECT preferred_area, preferred_categories,
                email_recommendations_opt_in, push_recommendations_opt_in, updated_at
         FROM app.parent_preferences WHERE user_id = $1`,
        [actor.id],
      )
    ).rows[0];
    if (!row) {
      return {
        preferred_area: null,
        preferred_categories: [],
        email_recommendations_opt_in: false,
        push_recommendations_opt_in: false,
        updated_at: null,
      };
    }
    return {
      preferred_area: row.preferred_area ? String(row.preferred_area) : null,
      preferred_categories: Array.isArray(row.preferred_categories)
        ? row.preferred_categories.map(String)
        : [],
      email_recommendations_opt_in: Boolean(row.email_recommendations_opt_in),
      push_recommendations_opt_in: Boolean(row.push_recommendations_opt_in),
      updated_at: new Date(row.updated_at).toISOString(),
    };
  } finally {
    client.release();
  }
}

export async function updatePreferences(
  db: Database,
  actor: Actor,
  input: {
    preferredArea?: string | null;
    preferredCategories?: string[];
    emailRecommendationsOptIn?: boolean;
    pushRecommendationsOptIn?: boolean;
  },
): Promise<ParentPreferences> {
  const client = await db.connect();
  try {
    const area = input.preferredArea === undefined
      ? null
      : input.preferredArea?.trim() || null;
    const categories = [...new Set((input.preferredCategories ?? []).map((c) => c.trim()).filter(Boolean))].slice(0, 10);
    const row = (
      await client.query(
        `INSERT INTO app.parent_preferences(
           user_id, preferred_area, preferred_categories,
           email_recommendations_opt_in, push_recommendations_opt_in, updated_at
         ) VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (user_id) DO UPDATE SET
           preferred_area = EXCLUDED.preferred_area,
           preferred_categories = EXCLUDED.preferred_categories,
           email_recommendations_opt_in = EXCLUDED.email_recommendations_opt_in,
           push_recommendations_opt_in = EXCLUDED.push_recommendations_opt_in,
           updated_at = now()
         RETURNING preferred_area, preferred_categories,
                   email_recommendations_opt_in, push_recommendations_opt_in, updated_at`,
        [
          actor.id,
          area,
          categories,
          Boolean(input.emailRecommendationsOptIn),
          Boolean(input.pushRecommendationsOptIn),
        ],
      )
    ).rows[0];
    return {
      preferred_area: row.preferred_area ? String(row.preferred_area) : null,
      preferred_categories: Array.isArray(row.preferred_categories)
        ? row.preferred_categories.map(String)
        : [],
      email_recommendations_opt_in: Boolean(row.email_recommendations_opt_in),
      push_recommendations_opt_in: Boolean(row.push_recommendations_opt_in),
      updated_at: new Date(row.updated_at).toISOString(),
    };
  } finally {
    client.release();
  }
}

export async function registerPushToken(
  db: Database,
  actor: Actor,
  token: string,
  platform: "ios" | "android",
) {
  const client = await db.connect();
  try {
    const id = randomUUID();
    await client.query(
      `INSERT INTO app.push_tokens(id, user_id, token, platform, active, updated_at)
       VALUES ($1, $2, $3, $4, true, now())
       ON CONFLICT (token) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         platform = EXCLUDED.platform,
         active = true,
         updated_at = now()`,
      [id, actor.id, token.trim(), platform],
    );
    return { registered: true };
  } finally {
    client.release();
  }
}

export async function unregisterPushToken(db: Database, actor: Actor, token: string) {
  const client = await db.connect();
  try {
    await client.query(
      "UPDATE app.push_tokens SET active = false, updated_at = now() WHERE user_id = $1 AND token = $2",
      [actor.id, token.trim()],
    );
    return { unregistered: true };
  } finally {
    client.release();
  }
}

export async function recordRecommendationEvent(
  db: Database,
  input: {
    trigger: RecommendationTrigger;
    eventType: RecommendationEventType;
    activityId?: string;
    position?: number;
    relaxedFilters?: RelaxedFilter[];
  },
) {
  const client = await db.connect();
  try {
    const id = randomUUID();
    await client.query(
      `INSERT INTO app.recommendation_events(id, trigger, event_type, activity_id, position, relaxed_filters)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        id,
        input.trigger,
        input.eventType,
        input.activityId ?? null,
        input.position ?? null,
        input.relaxedFilters ?? [],
      ],
    );
    return { id, recorded: true };
  } finally {
    client.release();
  }
}
