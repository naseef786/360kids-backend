import { randomUUID, createHash } from "node:crypto";
import { transaction, type Database, type Connection } from "./database.js";
import { ageOnDate, possibleAges, dubaiDate } from "./eligibility.js";
import type { Pagination } from "./pagination.js";
import { recordNotifications } from "./notifications.js";
import { migrationsReady } from "./migrations.js";
import { requireCapability, requireStepUp, type Capability } from "./permissions.js";
export interface Actor {
  id: string;
  role: string;
  assuranceLevel?: "aal1" | "aal2";
}
export interface CatalogFilters {
  q?: string;
  category?: string;
  area?: string;
  age?: number;
  limit?: number;
  offset?: number;
}
type BookingRequestInput = {
  sessionId: string;
  activityVersion: number;
  childIds: string[];
  policyAccepted: boolean;
};
type GuestBookingInput = Omit<BookingRequestInput, "childIds"> & {
  activityId: string;
  contactName: string;
  contactEmail: string;
  participants: Array<{ firstName: string; birthDate: string }>;
};
const bookingScope = `($2::text <> 'public' AND app.can_access_booking($1,b.id))`;
const participantAlias = (child: string) =>
  `overlay(overlay(md5(b.id::text||':'||${child}) placing '4' from 13) placing '8' from 17)::uuid`;
const projectedChildren = `CASE WHEN b.parent_id=$1 THEN b.snapshot->'children'
  WHEN app.provider_capability($1,b.provider_id,act.branch_id,'bookings.read',b.id) THEN
    (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id',${participantAlias("child.id::text")},
      'firstName',CASE WHEN b.state='CONFIRMED' THEN child.first_name ELSE 'Participant '||child.n END,
      'surname',CASE WHEN b.state='CONFIRMED' THEN child.surname ELSE NULL END,
      'age',CASE WHEN child.birth_date IS NOT NULL THEN
        EXTRACT(YEAR FROM age((COALESCE((b.offer->>'startsAt')::timestamptz,s.starts_at) AT TIME ZONE 'Asia/Dubai')::date,child.birth_date))::int
        ELSE NULL END,'eligible',true) ORDER BY child.n),'[]'::jsonb)
      FROM (SELECT x.*,row_number() OVER(ORDER BY x.id) AS n FROM app.participants j
        JOIN app.children x ON x.id=j.child_id WHERE j.booking_id=b.id
          AND (j.active OR b.state IN ('REQUESTED','OFFER_PENDING'))) child)
  ELSE '[]'::jsonb END`;
// Provider selectors use booking-scoped aliases, never reusable child-profile IDs.
const projectedOffer = `CASE WHEN b.parent_id=$1 OR b.offer IS NULL THEN b.offer
  ELSE (b.offer - 'childIds' - 'allocations') || jsonb_build_object(
    'childIds',COALESCE((SELECT jsonb_agg(${participantAlias("value")})
      FROM jsonb_array_elements_text(b.offer->'childIds')),'[]'::jsonb),
    'allocations',COALESCE((SELECT jsonb_object_agg(${participantAlias("key")},value)
      FROM jsonb_each(b.offer->'allocations')),'{}'::jsonb)) END`;
const bookingFields = `b.id,CASE WHEN b.parent_id=$1 THEN b.parent_id ELSE NULL END AS parent_id,
  b.provider_id,b.session_id,act.id AS activity_id,b.state,b.version,b.quantity,b.amount_fils,${projectedOffer} AS offer,
  b.response_due_at,b.payment_due_at,b.review_due_at,b.payment_started_at,b.held,b.created_at,
  jsonb_set(b.snapshot,'{children}',${projectedChildren}) AS snapshot`;
export function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status });
}
const uid = () => randomUUID();
function allocateFils(totalFils: number, childIds: string[]): Record<string, number> {
  const n = childIds.length;
  const base = Math.floor(totalFils / n);
  const rem = totalFils % n;
  const out: Record<string, number> = {};
  for (let i = 0; i < n; i++) out[childIds[i]] = base + (i < rem ? 1 : 0);
  return out;
}
export class Platform {
  constructor(
    readonly db: Database,
    readonly financeEnabled = false,
  ) { }
  async ready() {
    try {
      return await migrationsReady(this.db);
    } catch {
      return false;
    }
  }
  async support(a: Actor, paging: Pagination, status?: string) {
    return this.page("SELECT * FROM app.support WHERE (app.has_capability($1,'support.manage') OR owner_id=$1) AND ($2::text IS NULL OR status=$2) ORDER BY created_at DESC,id", [a.id, status ?? null], paging);
  }
  async createSupport(a: Actor, topic: string, message: string) {
    return transaction(this.db, async c => {
      const id = uid();
      await c.query("INSERT INTO app.support(id,owner_id,topic,message) VALUES($1,$2,$3,$4)", [id, a.id, topic, message]);
      await this.audit(c, a, id, "support.created");
      return { id };
    });
  }
  async requestDeletion(a: Actor) {
    return transaction(this.db, async (c) => {
      const existing = (
        await c.query(
          `SELECT id, status FROM app.support
           WHERE owner_id=$1 AND topic='Account deletion request' AND status IN ('open','in_progress')
           ORDER BY created_at DESC LIMIT 1`,
          [a.id],
        )
      ).rows[0];
      if (existing) {
        return { id: existing.id as string, status: "already_pending" as const };
      }
      const id = uid();
      await c.query(
        "INSERT INTO app.support(id,owner_id,topic,message) VALUES($1,$2,$3,$4)",
        [
          id,
          a.id,
          "Account deletion request",
          "User requested permanent deletion of account and personal profile data, subject to applicable legal/finance retention rules.",
        ],
      );
      await this.audit(c, a, id, "support.created", { kind: "account_deletion" });
      await this.audit(c, a, a.id, "account.deletion_requested", { supportId: id });
      return { id, status: "requested" as const };
    });
  }
  async createContact(input: { name: string; email: string; topic: string; message: string }, key: string) {
    const bodyHash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    return transaction(this.db, async c => {
      const id = uid();
      const result = await c.query(
        `INSERT INTO app.contact_submissions(id,request_key,body_hash,name,email,topic,message,email_status,email_next_attempt_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,'pending',now())
         ON CONFLICT(request_key) DO UPDATE SET request_key=EXCLUDED.request_key
         RETURNING id,body_hash`,
        [id, key, bodyHash, input.name, input.email, input.topic, input.message],
      );
      if (result.rows[0].body_hash !== bodyHash) fail(409, "This request key was already used for another message.");
      await c.query(`INSERT INTO app.contact_acknowledgments(contact_id) VALUES($1)
        ON CONFLICT(contact_id) DO NOTHING`, [result.rows[0].id]);
      return { id: result.rows[0].id };
    });
  }
  async contactSubmissions(a: Actor, paging: Pagination, status?: string) {
    await this.require(a, "support.manage");
    return this.page(
      `SELECT c.id,c.name,c.email,c.topic,c.message,c.status,c.email_status,c.email_attempts,
        c.email_accepted_at,c.created_at,a.status AS ack_status,a.attempts AS ack_attempts,a.accepted_at AS ack_accepted_at
       FROM app.contact_submissions c LEFT JOIN app.contact_acknowledgments a ON a.contact_id=c.id
       WHERE app.has_capability($1,'support.manage') AND ($2::text IS NULL OR c.status=$2)
       ORDER BY c.created_at DESC,c.id`,
      [a.id, status ?? null], paging,
    );
  }
  async updateContact(a: Actor, id: string, status: string) {
    return transaction(this.db, async c => {
      await requireCapability(c, a.id, "support.manage");
      const result = await c.query(
        "UPDATE app.contact_submissions SET status=$2,updated_at=now() WHERE id=$1 RETURNING id",
        [id, status],
      );
      if (!result.rows.length) fail(404, "Contact message not found.");
      await this.audit(c, a, id, "contact.updated", { status });
      return { id };
    });
  }
  async replySupport(a: Actor, id: string, status: string, reply: string) {
    return transaction(this.db, async c => {
      await requireCapability(c, a.id, "support.manage");
      const result = await c.query("UPDATE app.support SET status=$2,reply=$3,updated_at=now() WHERE id=$1 RETURNING id", [id, status, reply]);
      if (!result.rows.length) fail(404, "Support request not found.");
      await this.audit(c, a, id, "support.updated");
      return { id };
    });
  }
  async content(slug: string, a?: Actor) {
    const rows = await this.read("SELECT * FROM app.content WHERE slug=$1 AND (app.has_capability($2,'content.manage') OR published)", [slug, a?.id ?? null]);
    return rows[0] ?? null;
  }
  async saveContent(a: Actor, slug: string, body: { title: string; body: string; published: boolean; version: number }) {
    return transaction(this.db, async c => {
      await requireCapability(c, a.id, "content.manage");
      const result = await c.query(`INSERT INTO app.content(slug,title,body,published) SELECT $1,$2,$3,$4 WHERE $5=0
        ON CONFLICT(slug) DO NOTHING RETURNING *`, [slug, body.title, body.body, body.published, body.version]);
      const rows = body.version === 0 ? result.rows : (await c.query("UPDATE app.content SET title=$2,body=$3,published=$4,version=version+1,updated_at=now() WHERE slug=$1 AND version=$5 RETURNING *", [slug, body.title, body.body, body.published, body.version])).rows;
      if (!rows.length) fail(409, "This page changed. Reload before editing again.");
      await this.audit(c, a, a.id, "content.updated", { slug });
      return rows[0];
    });
  }
  async read(sql: string, params: unknown[] = []) {
    const c = await this.db.connect();
    try {
      return (await c.query(sql, params)).rows;
    } finally {
      c.release();
    }
  }
  async audit(
    c: Connection,
    a: Actor,
    subject: string,
    action: string,
    details: unknown = {},
  ) {
    const auditId = uid();
    await c.query(
      "INSERT INTO app.audit(id,actor_id,subject_id,action,details) VALUES($1,$2,$3,$4,$5)",
      [auditId, a.id, subject, action, JSON.stringify(details)],
    );
    await recordNotifications(c, auditId, subject, action);
  }
  async page(sql: string, params: unknown[], paging: Pagination) {
    const n = params.length;
    const row = (
      await this.read(
        `WITH filtered AS MATERIALIZED (${sql}) SELECT
      (SELECT count(*)::int FROM filtered) AS total,
      COALESCE((SELECT json_agg(t) FROM (SELECT * FROM filtered LIMIT $${n + 1} OFFSET $${n + 2}) t),'[]') AS items`,
        [...params, paging.pageSize, (paging.page - 1) * paging.pageSize],
      )
    )[0];
    return {
      items: row.items,
      total: row.total,
      page: paging.page,
      pageSize: paging.pageSize,
      pages: Math.ceil(row.total / paging.pageSize),
    };
  }
  async list(
    resource: string,
    a: Actor,
    paging: Pagination,
    filters: CatalogFilters & {
      scope?: string;
      providerId?: string;
      activityId?: string;
      status?: string;
      owned?: boolean;
      state?: string;
      sort?: "recent" | "due";
    } = {},
  ) {
    if (resource === "activity-reviews") {
      await this.activity(filters.activityId!);
      return this.page(
        "SELECT id,rating,comment,created_at FROM app.reviews WHERE activity_id=$1 AND status='approved' ORDER BY created_at DESC,id",
        [filters.activityId],
        paging,
      );
    }
    if (resource === "sessions") {
      await this.activity(filters.activityId!);
      return this.page(
        "SELECT id,starts_at,cutoff_at,capacity,allocated FROM app.sessions WHERE activity_id=$1 AND cutoff_at>now() ORDER BY starts_at,id",
        [filters.activityId],
        paging,
      );
    }
    if (resource === "activities")
      return this.page(
        `SELECT a.*,p.name AS provider_name,EXISTS(SELECT 1 FROM app.saved_activities saved WHERE saved.activity_id=a.id AND saved.user_id=$5::uuid) AS is_saved FROM app.activities a JOIN app.providers p ON p.id=a.provider_id
      WHERE a.published AND p.status='approved'
      AND NOT EXISTS(SELECT 1 FROM app.subscriptions sub WHERE sub.provider_id=p.id AND sub.expires_at<=now())
      AND ($1::text IS NULL OR strpos(lower(a.title||' '||a.description||' '||a.category||' '||a.area),lower($1))>0)
      AND ($2::text IS NULL OR lower(a.category)=lower($2)) AND ($3::text IS NULL OR lower(a.area)=lower($3))
      AND ($4::int IS NULL OR $4 BETWEEN a.min_age AND a.max_age) ORDER BY a.title,a.id`,
        [
          filters.q ?? null,
          filters.category ?? null,
          filters.area ?? null,
          filters.age ?? null,
          a.role === "public" ? null : a.id,
        ],
        paging,
      );
    if (resource === "children")
      return this.page(
        "SELECT id,first_name,surname,birth_date,age_years,age_recorded_on,area FROM app.children WHERE parent_id=$1 ORDER BY first_name,id",
        [a.id],
        paging,
      );
    if (resource === "bookings") {
      const orderBy =
        filters.sort === "due"
          ? `CASE WHEN b.state IN ('REQUESTED','OFFER_PENDING','PAYMENT_DUE','PAYMENT_CHECKING') THEN 0 ELSE 1 END ASC,
             CASE b.state
               WHEN 'REQUESTED' THEN b.response_due_at
               WHEN 'OFFER_PENDING' THEN (b.offer->>'expiresAt')::timestamptz
               WHEN 'PAYMENT_DUE' THEN b.payment_due_at
               WHEN 'PAYMENT_CHECKING' THEN b.review_due_at
               ELSE NULL
             END ASC NULLS LAST,
             b.created_at DESC, b.id`
          : `b.created_at DESC,b.id`;
      return this.page(
        `SELECT ${bookingFields} FROM app.bookings b JOIN app.sessions s ON s.id=b.session_id
          JOIN app.activities act ON act.id=s.activity_id WHERE ${bookingScope}
      AND ($3='all' OR ($3='parent' AND b.parent_id=$1) OR ($3='partner' AND EXISTS(SELECT 1 FROM app.sessions s JOIN app.activities a ON a.id=s.activity_id WHERE s.id=b.session_id AND app.provider_capability($1,b.provider_id,a.branch_id,'bookings.read',b.id))))
      AND ($4::text IS NULL OR b.state=$4)
      ORDER BY ${orderBy}`,
        [a.id, a.role, filters.scope ?? "all", filters.state ?? null],
        paging,
      );
    }
    if (resource === "providers")
      return this.page(
        `SELECT p.* FROM app.providers p WHERE (p.owner_id=$1 OR $2='admin' OR app.has_capability($1,'content.manage') OR
      (p.status='approved' AND EXISTS(SELECT 1 FROM app.provider_memberships m WHERE m.provider_id=p.id AND m.user_id=$1 AND m.active)))
      AND ($3::text IS NULL OR p.status=$3) AND (NOT $4::boolean OR p.owner_id=$1)
      ORDER BY p.created_at DESC,p.id`,
        [a.id, a.role, filters.status ?? null, filters.owned ?? false],
        paging,
      );
    if (resource === "saved")
      return this.page(
        `SELECT a.*,p.name AS provider_name FROM app.saved_activities x JOIN app.activities a ON a.id=x.activity_id
      JOIN app.providers p ON p.id=a.provider_id WHERE x.user_id=$1 AND a.published AND p.status='approved' ORDER BY x.created_at DESC,a.id`,
        [a.id],
        paging,
      );
    if (resource === "managed-activities")
      return this.page(
        `SELECT a.*,p.name AS provider_name FROM app.activities a JOIN app.providers p ON p.id=a.provider_id
      WHERE app.has_capability($1,'content.manage') OR app.provider_capability($1,a.provider_id,a.branch_id,'listings.draft') ORDER BY a.title,a.id`,
        [a.id],
        paging,
      );
    if (resource === "members") {
      await transaction(this.db, (c) =>
        this.requireTeamOwner(c, a, filters.providerId!),
      );
      return this.page(
        `SELECT m.user_id,m.role,m.active,p.email FROM app.provider_memberships m JOIN app.profiles p ON p.id=m.user_id
        WHERE m.provider_id=$1 AND EXISTS(SELECT 1 FROM app.providers o JOIN app.provider_memberships own ON own.provider_id=o.id
          WHERE o.id=m.provider_id AND o.owner_id=$2 AND o.status='approved' AND own.user_id=$2 AND own.role='owner' AND own.active)
        ORDER BY m.role,p.email,m.user_id`,
        [filters.providerId, a.id],
        paging,
      );
    }
    if (resource === "refunds" || resource === "subscriptions" || resource === "subscription-plans" || resource === "subscription-invoices" || resource === "payment-exceptions" || resource === "settlements") {
      await this.require(a, "payments.read");
    } else if (resource === "corrections" || resource === "reviews") {
      await this.require(a, "content.manage");
    } else {
      this.admin(a);
      // Audit details can include finance references; generic admins cannot read them.
      if (resource === "audit") await this.require(a, "payments.read");
    }
    const adminLists: Record<string, string> = {
      audit: "SELECT * FROM app.audit ORDER BY created_at DESC,id",
      refunds: "SELECT * FROM app.refunds ORDER BY status,id",
      settlements: "SELECT * FROM app.settlement_batches ORDER BY batch_date DESC,created_at DESC,id",
      "payment-exceptions": `SELECT e.id,e.booking_id,e.reason,e.status,e.resolution_outcome,
        e.resolution_reference,e.resolution_notes,e.resolved_at,e.created_at,
        p.reference,p.amount_fils,p.status AS payment_status,b.state AS booking_state
        FROM app.payment_exceptions e JOIN app.payments p ON p.id=e.payment_id
        JOIN app.bookings b ON b.id=e.booking_id ORDER BY CASE WHEN e.status='open' THEN 0 ELSE 1 END,e.created_at DESC,e.id`,
      contacts:
        "SELECT id,name,right(phone,4) AS phone_suffix,marketing,suppressed FROM app.contacts ORDER BY created_at DESC,id",
      campaigns: "SELECT * FROM app.campaigns ORDER BY created_at DESC,id",
      subscriptions:
        "SELECT s.*,p.name FROM app.subscriptions s JOIN app.providers p ON p.id=s.provider_id ORDER BY s.expires_at,s.provider_id",
      "subscription-plans":
        "SELECT * FROM app.subscription_plans ORDER BY code,created_at DESC",
      "subscription-invoices":
        `SELECT i.*,p.name AS provider_name,pl.code AS plan_code,pl.name AS plan_name,
                pl.version AS plan_version,pl.annual_price_fils,pl.tax_bps,pl.promotion_slots
         FROM app.subscription_invoices i JOIN app.providers p ON p.id=i.provider_id JOIN app.subscription_plans pl ON pl.id=i.plan_id
         ORDER BY CASE WHEN i.status='pending' THEN 0 ELSE 1 END,i.due_at,i.id`,
      corrections:
        "SELECT c.*,a.title,p.name AS provider_name FROM app.corrections c JOIN app.activities a ON a.id=c.activity_id JOIN app.providers p ON p.id=c.provider_id ORDER BY c.id",
      reviews:
        `SELECT r.id,r.booking_id,r.activity_id,a.title AS activity_title,r.rating,r.comment,r.status,r.moderation_reason,r.created_at
         FROM app.reviews r JOIN app.activities a ON a.id=r.activity_id ORDER BY CASE WHEN r.status='pending' THEN 0 ELSE 1 END,r.created_at DESC,r.id`,
    };
    if (!adminLists[resource]) fail(404, "List not found.");
    return this.page(adminLists[resource], [], paging);
  }
  admin(a: Actor) {
    if (a.role !== "admin") fail(403, "Admin access required.");
  }
  async require(a: Actor, capability: Capability) {
    return transaction(this.db, c => requireCapability(c, a.id, capability));
  }
  async me(id: string, email: string) {
    return transaction(this.db, async (c) => {
      await c.query(
        "INSERT INTO app.profiles(id,email) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET email=EXCLUDED.email",
        [id, email],
      );
      const p = (
        await c.query(
          "SELECT id,email,role,active FROM app.profiles WHERE id=$1",
          [id],
        )
      ).rows[0];
      if (!p.active) fail(403, "Account is disabled.");
      const hasPartner = (
        await c.query(
          `SELECT EXISTS(SELECT 1 FROM app.provider_memberships m JOIN app.providers p ON p.id=m.provider_id
        WHERE m.user_id=$1 AND m.active AND p.status='approved') AS allowed`,
          [id],
        )
      ).rows[0].allowed;
      const roles = ["parent"];
      if (hasPartner) roles.push("partner");
      if (p.role === "admin") roles.push("superadmin");
      const capabilities = (await c.query(`SELECT DISTINCT c.capability FROM app.platform_role_grants g JOIN app.role_capabilities c ON c.role=g.role WHERE g.user_id=$1 AND g.active ORDER BY c.capability`, [id])).rows.map(row => row.capability as string);
      return { ...p, id: p.id as string, role: p.role as string, email: p.email as string, roles, capabilities };
    });
  }
  catalog(filters: CatalogFilters = {}) {
    return this.read(
      `SELECT a.*,p.name AS provider_name
       FROM app.activities a JOIN app.providers p ON p.id=a.provider_id
       WHERE a.published AND p.status='approved'
       AND ($1::text IS NULL OR strpos(lower(a.title || ' ' || a.description || ' ' || a.category || ' ' || a.area),lower($1))>0)
       AND ($2::text IS NULL OR lower(a.category)=lower($2))
       AND ($3::text IS NULL OR lower(a.area)=lower($3))
       AND ($4::int IS NULL OR $4 BETWEEN a.min_age AND a.max_age)
       ORDER BY a.title,a.id LIMIT $5 OFFSET $6`,
      [
        filters.q ?? null,
        filters.category ?? null,
        filters.area ?? null,
        filters.age ?? null,
        filters.limit ?? 100,
        filters.offset ?? 0,
      ],
    );
  }
  async activity(id: string, actor?: Actor) {
    const result = await this.read(
      `SELECT a.*,p.name AS provider_name,EXISTS(SELECT 1 FROM app.saved_activities saved WHERE saved.activity_id=a.id AND saved.user_id=$2::uuid) AS is_saved
       FROM app.activities a JOIN app.providers p ON p.id=a.provider_id
       WHERE a.id=$1 AND a.published AND p.status='approved'`,
      [id, actor?.role === "public" ? null : actor?.id ?? null],
    );
    if (!result.length) fail(404, "Activity not found.");
    return result[0];
  }
  saved(a: Actor) {
    return this.read(
      `SELECT a.*,p.name AS provider_name FROM app.saved_activities x
      JOIN app.activities a ON a.id=x.activity_id JOIN app.providers p ON p.id=a.provider_id
      WHERE x.user_id=$1 AND a.published AND p.status='approved' ORDER BY x.created_at DESC LIMIT 200`,
      [a.id],
    );
  }
  async save(a: Actor, id: string, saved: boolean) {
    return transaction(this.db, async (c) => {
      if (saved) {
        const visible = (
          await c.query(
            `SELECT a.id FROM app.activities a JOIN app.providers p ON p.id=a.provider_id
          WHERE a.id=$1 AND a.published AND p.status='approved'`,
            [id],
          )
        ).rows[0];
        if (!visible) fail(404, "Activity not found.");
        await c.query(
          "INSERT INTO app.saved_activities(user_id,activity_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
          [a.id, id],
        );
      } else
        await c.query(
          "DELETE FROM app.saved_activities WHERE user_id=$1 AND activity_id=$2",
          [a.id, id],
        );
      return { id, saved };
    });
  }
  managedActivities(a: Actor) {
    return this.read(
      `SELECT a.*,p.name AS provider_name,COALESCE((SELECT json_agg(s ORDER BY starts_at) FROM app.sessions s WHERE s.activity_id=a.id),'[]') AS sessions
      FROM app.activities a JOIN app.providers p ON p.id=a.provider_id
      WHERE app.has_capability($1,'content.manage') OR app.provider_capability($1,a.provider_id,a.branch_id,'listings.draft') ORDER BY a.title,a.id LIMIT 200`,
      [a.id],
    );
  }
  async publishActivity(a: Actor, id: string, published: boolean) {
    return transaction(this.db, async (c) => {
      await requireCapability(c, a.id, "content.manage");
      const result = (
        await c.query(
          `UPDATE app.activities SET published=$2,version=version+1 WHERE id=$1
        AND (NOT $2 OR EXISTS(SELECT 1 FROM app.providers p WHERE p.id=provider_id AND p.status='approved')) RETURNING id,published`,
          [id, published],
        )
      ).rows[0];
      if (!result)
        fail(409, "Activity is missing or its provider is not approved.");
      await this.audit(
        c,
        a,
        id,
        published ? "activity.published" : "activity.unpublished",
      );
      return result;
    });
  }
  async updateActivity(a: Actor, id: string, b: Record<string, any>) {
    return transaction(this.db, async (c) => {
      await requireCapability(c, a.id, "content.manage");
      const result = (
        await c.query(
          `UPDATE app.activities SET title=$2,description=$3,category=$4,area=$5,min_age=$6,max_age=$7,price_fils=$8,policy=$9,version=version+1 WHERE id=$1 RETURNING id,version`,
          [
            id,
            b.title,
            b.description,
            b.category,
            b.area,
            b.minAge,
            b.maxAge,
            b.priceFils,
            b.policy,
          ],
        )
      ).rows[0];
      if (!result) fail(404, "Activity not found.");
      await this.audit(c, a, id, "activity.updated");
      return result;
    });
  }
  async addSession(
    a: Actor,
    id: string,
    b: { startsAt: string; cutoffAt: string; capacity: number },
  ) {
    if (new Date(b.cutoffAt) > new Date(b.startsAt))
      fail(422, "Request cutoff cannot be later than session start time.");
    return transaction(this.db, async (c) => {
      const activity = (
        await c.query(
          `SELECT id,
            app.has_capability($2,'content.manage') AS content,
            app.provider_capability($2,provider_id,branch_id,'listings.draft') AS draft
          FROM app.activities WHERE id=$1`,
          [id, a.id],
        )
      ).rows[0];
      if (!activity) fail(404, "Activity not found.");
      if (!activity.content && !activity.draft)
        fail(403, "Content or listing capability required.");
      const sessionId = uid();
      await c.query(
        "INSERT INTO app.sessions(id,activity_id,starts_at,cutoff_at,capacity) VALUES($1,$2,$3,$4,$5)",
        [sessionId, id, b.startsAt, b.cutoffAt, b.capacity],
      );
      await this.audit(c, a, id, "session.created", { sessionId });
      return { id: sessionId };
    });
  }
  async reviewCorrection(a: Actor, id: string, status: string, reason: string) {
    return transaction(this.db, async (c) => {
      await requireCapability(c, a.id, "content.manage");
      const result = (
        await c.query(
          "UPDATE app.corrections SET status=$2 WHERE id=$1 AND status='pending' RETURNING id",
          [id, status],
        )
      ).rows[0];
      if (!result) fail(409, "Correction is missing or already reviewed.");
      await this.audit(c, a, id, "correction." + status, { reason });
      return result;
    });
  }
  children(a: Actor) {
    return this.read(
      "SELECT id,first_name,surname,birth_date,age_years,age_recorded_on,area FROM app.children WHERE parent_id=$1 ORDER BY first_name",
      [a.id],
    );
  }
  async addChild(
    a: Actor,
    b: {
      firstName: string;
      surname?: string;
      birthDate?: string;
      ageYears?: number;
      area?: string;
    },
  ) {
    if ((b.birthDate !== undefined) === (b.ageYears !== undefined))
      fail(422, "Provide either an age or a birth date.");
    return transaction(this.db, async (c) => {
      const id = uid();
      await c.query(
        "INSERT INTO app.children(id,parent_id,first_name,surname,birth_date,age_years,age_recorded_on,area) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [
          id,
          a.id,
          b.firstName,
          b.surname ?? "",
          b.birthDate ?? null,
          b.ageYears ?? null,
          b.ageYears === undefined ? null : dubaiDate(),
          b.area ?? null,
        ],
      );
      await this.audit(c, a, id, "child.created");
      return { id };
    });
  }
  async updateChild(
    a: Actor,
    id: string,
    b: {
      firstName: string;
      surname?: string;
      birthDate?: string;
      ageYears?: number;
      area?: string;
    },
  ) {
    if ((b.birthDate !== undefined) === (b.ageYears !== undefined))
      fail(422, "Provide either an age or a birth date.");
    return transaction(this.db, async (c) => {
      const updated = (
        await c.query(
          `UPDATE app.children SET first_name=$3,surname=$4,birth_date=$5,age_years=$6,age_recorded_on=$7,area=$8
         WHERE id=$1 AND parent_id=$2 RETURNING id`,
          [
            id,
            a.id,
            b.firstName,
            b.surname ?? "",
            b.birthDate ?? null,
            b.ageYears ?? null,
            b.ageYears === undefined ? null : dubaiDate(),
            b.area ?? null,
          ],
        )
      ).rows[0];
      if (!updated) fail(404, "Child not found.");
      await this.audit(c, a, id, "child.updated");
      return updated;
    });
  }
  bookings(a: Actor, id?: string) {
    return this.read(
      `SELECT ${bookingFields},${projectedChildren} AS children,
        CASE WHEN $3::uuid IS NOT NULL AND (app.has_capability($1,'support.manage')
          OR app.provider_capability($1,b.provider_id,act.branch_id,'bookings.respond',b.id))
          THEN (SELECT json_build_object('name',g.contact_name,'email',g.contact_email)
            FROM app.guest_bookings g WHERE g.booking_id=b.id) END AS guest_contact,
        CASE WHEN b.parent_id=$1 OR app.has_capability($1,'payments.read')
          THEN (SELECT json_agg(p) FROM app.payments p WHERE p.booking_id=b.id) END AS payments,
        (SELECT json_agg(json_build_object('id',r.id,'amount_fils',r.amount_fils,'status',r.status))
          FROM app.refunds r WHERE r.booking_id=b.id) AS refunds
       FROM app.bookings b JOIN app.sessions s ON s.id=b.session_id
       JOIN app.activities act ON act.id=s.activity_id
       WHERE ${bookingScope} AND ($3::uuid IS NULL OR b.id=$3) ORDER BY b.created_at DESC,b.id LIMIT 200`,
      [a.id, a.role, id ?? null],
    );
  }
  async booking(a: Actor, id: string) {
    const result = await this.bookings(a, id);
    if (!result.length) fail(404, "Booking not found.");
    return result[0];
  }
  async command<T>(
    a: Actor,
    key: string,
    body: unknown,
    fn: (c: Connection) => Promise<T>,
    authorize?: (c: Connection) => Promise<void>,
  ): Promise<T> {
    return transaction(this.db, async (c) => {
      // Recheck resource access even when returning a previously successful command.
      if (authorize) await authorize(c);
      const hash = createHash("sha256")
        .update(JSON.stringify(body))
        .digest("hex");
      await c.query(
        "INSERT INTO app.idempotency(actor_id,key,fingerprint) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
        [a.id, key, hash],
      );
      const old = (
        await c.query(
          "SELECT * FROM app.idempotency WHERE actor_id=$1 AND key=$2 FOR UPDATE",
          [a.id, key],
        )
      ).rows[0];
      if (old.fingerprint !== hash)
        fail(409, "Idempotency key was used for a different request.");
      if (old.response) return old.response;
      const response = await fn(c);
      await c.query(
        "UPDATE app.idempotency SET response=$3 WHERE actor_id=$1 AND key=$2",
        [a.id, key, JSON.stringify(response)],
      );
      return response;
    });
  }
  private async validateEligibleChildren(
    c: Connection,
    parentId: string,
    childIds: string[],
    s: Record<string, any>,
  ) {
    const kids = (
      await c.query(
        "SELECT * FROM app.children WHERE parent_id=$1 AND NOT archived AND id=ANY($2::uuid[])",
        [parentId, childIds],
      )
    ).rows;
    if (kids.length !== childIds.length)
      fail(422, "Select children from your own account.");
    const start = new Date(dubaiDate(new Date(s.starts_at)));
    for (const k of kids) {
      if (k.birth_date) {
        const age = ageOnDate(new Date(k.birth_date), start);
        if (age < s.min_age || age > s.max_age)
          fail(422, "A selected child is outside the activity age range.");
      } else {
        const [youngest, oldest] = possibleAges(
          k.age_years,
          new Date(k.age_recorded_on),
          start,
        );
        if (oldest < s.min_age || youngest > s.max_age)
          fail(422, "A selected child is outside the activity age range.");
        if (youngest < s.min_age || oldest > s.max_age)
          fail(
            422,
            "An exact birth date is required to check this activity's age limits.",
          );
      }
    }
    return kids;
  }
  async basket(
    a: Actor,
    baseKey: string,
    items: Array<{
      clientKey: string;
      sessionId: string;
      activityVersion: number;
      childIds: string[];
      policyAccepted: true;
    }>,
  ) {
    const results: Array<
      | { clientKey: string; ok: true; id: string }
      | { clientKey: string; ok: false; status: number; message: string }
    > = [];
    for (const item of items) {
      try {
        const created = await this.request(a, `${baseKey}:${item.clientKey}`, {
          sessionId: item.sessionId,
          activityVersion: item.activityVersion,
          childIds: item.childIds,
          policyAccepted: item.policyAccepted,
        });
        results.push({ clientKey: item.clientKey, ok: true, id: created.id });
      } catch (err: unknown) {
        const code =
          typeof err === "object" && err !== null && "code" in err
            ? (err as { code?: unknown }).code
            : undefined;
        if (code === "23505") {
          results.push({
            clientKey: item.clientKey,
            ok: false,
            status: 409,
            message: "A matching active record already exists.",
          });
        } else {
          const status =
            typeof err === "object" &&
              err !== null &&
              "status" in err &&
              typeof (err as { status?: unknown }).status === "number"
              ? (err as { status: number }).status
              : 500;
          results.push({
            clientKey: item.clientKey,
            ok: false,
            status,
            message: err instanceof Error ? err.message : "Request failed.",
          });
        }
      }
    }
    return { results };
  }
  async request(
    a: Actor,
    key: string,
    b: BookingRequestInput,
  ) {
    if (!b.policyAccepted) fail(422, "Accept the cancellation policy.");
    return this.command(a, key, { op: "request", ...b }, (c) => this.createBookingRequest(c, a, b));
  }
  async requestAsGuest(key: string, input: GuestBookingInput) {
    if (!input.policyAccepted) fail(422, "Accept the cancellation policy.");
    const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    return transaction(this.db, async (c) => {
      const { contactName, contactEmail, participants } = input;
      const existing = (await c.query(
        `INSERT INTO app.guest_bookings(request_key,request_fingerprint,contact_name,contact_email)
         VALUES($1,$2,$3,$4) ON CONFLICT(request_key) DO UPDATE SET request_key=EXCLUDED.request_key
         RETURNING booking_id,request_fingerprint`,
        [key, fingerprint, contactName, contactEmail],
      )).rows[0];
      if (existing.request_fingerprint !== fingerprint)
        fail(409, "This request key was already used with different details.");
      if (existing.booking_id) return { id: existing.booking_id as string };

      await c.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [contactEmail, input.sessionId]);
      const duplicate = await c.query(
        `SELECT 1 FROM app.guest_bookings g JOIN app.participants j ON j.booking_id=g.booking_id
         JOIN app.children x ON x.id=j.child_id
         JOIN jsonb_to_recordset($3::jsonb) AS incoming("firstName" text,"birthDate" date)
           ON lower(x.first_name)=lower(incoming."firstName") AND x.birth_date=incoming."birthDate"
         WHERE g.contact_email=$1 AND j.session_id=$2 AND j.active LIMIT 1`,
        [contactEmail, input.sessionId, JSON.stringify(participants)],
      );
      if (duplicate.rows.length) fail(409, "A matching active request already exists. Use Track booking if you have its booking ID.");

      // The booking owner satisfies existing foreign keys. It has no sign-in identity.
      const a = { id: uid(), role: "guest" };
      await c.query("INSERT INTO app.profiles(id,email,active) VALUES($1,$2,false)", [a.id, `${a.id}@guest.invalid`]);
      const childIds: string[] = [];
      for (const participant of participants) {
        const id = uid();
        await c.query("INSERT INTO app.children(id,parent_id,first_name,birth_date) VALUES($1,$2,$3,$4)",
          [id, a.id, participant.firstName, participant.birthDate]);
        childIds.push(id);
      }
      const booking = await this.createBookingRequest(c, a, { ...input, childIds }, input.activityId);
      await c.query("UPDATE app.guest_bookings SET booking_id=$2 WHERE request_key=$1", [key, booking.id]);
      return booking;
    });
  }
  async trackGuestBooking(id: string, email: string) {
    const booking = (await this.read(
      `SELECT b.id,b.state,b.held,b.quantity,b.snapshot->>'title' AS title,
         b.snapshot->>'startsAt' AS "startsAt",
         CASE b.state WHEN 'REQUESTED' THEN b.response_due_at
           WHEN 'OFFER_PENDING' THEN (b.offer->>'expiresAt')::timestamptz
           WHEN 'PAYMENT_DUE' THEN b.payment_due_at
           WHEN 'PAYMENT_CHECKING' THEN b.review_due_at END AS deadline
       FROM app.guest_bookings g JOIN app.bookings b ON b.id=g.booking_id
       WHERE b.id=$1 AND g.contact_email=$2`, [id, email],
    ))[0];
    if (!booking) fail(404, "Booking not found. Check the booking ID and contact email.");
    return booking;
  }
  private async createBookingRequest(c: Connection, a: Actor, b: BookingRequestInput, activityId?: string) {
    const s = (
      await c.query(
        `SELECT s.*,a.version AS listing_version,a.title,a.price_fils,a.policy,a.provider_id,a.min_age,a.max_age,p.name AS provider_name,
          EXISTS(SELECT 1 FROM app.subscriptions sub WHERE sub.provider_id=p.id AND sub.expires_at<=now()) AS subscription_expired
         FROM app.sessions s JOIN app.activities a ON a.id=s.activity_id JOIN app.providers p ON p.id=a.provider_id
         WHERE s.id=$1 AND ($2::uuid IS NULL OR a.id=$2) AND a.published AND p.status='approved' FOR SHARE OF a,p`,
        [b.sessionId, activityId ?? null],
      )
    ).rows[0];
    if (!s || new Date(s.cutoff_at) <= new Date())
      fail(409, "This session is no longer accepting requests.");
    if (s.subscription_expired)
      fail(409, "This provider's subscription has expired.");
    if (b.activityVersion !== s.listing_version)
      fail(409, "The activity price or terms changed. Review the current listing.");
    const kids = await this.validateEligibleChildren(c, a.id, b.childIds, s);
    const id = uid(),
      due = new Date(
        Math.min(Date.now() + 86400000, new Date(s.cutoff_at).getTime()),
      );
    const snapshot = {
      listingVersion: s.listing_version,
      title: s.title,
      provider: s.provider_name,
      startsAt: s.starts_at,
      policy: s.policy,
      children: kids.map((k) => ({
        id: k.id,
        firstName: k.first_name,
        surname: k.surname,
      })),
      unitPriceFils: s.price_fils,
      currency: "AED",
    };
    await c.query(
      `INSERT INTO app.bookings(id,parent_id,provider_id,session_id,state,quantity,amount_fils,snapshot,response_due_at) VALUES($1,$2,$3,$4,'REQUESTED',$5,$6,$7,$8)`,
      [
        id,
        a.id,
        s.provider_id,
        b.sessionId,
        kids.length,
        kids.length * s.price_fils,
        JSON.stringify(snapshot),
        due,
      ],
    );
    for (const child of kids)
      await c.query(
        "INSERT INTO app.participants(booking_id,child_id,session_id) VALUES($1,$2,$3)",
        [id, child.id, b.sessionId],
      );
    await this.audit(c, a, id, "request.submitted", a.role === "guest" ? { source: "guest" } : {});
    await c.query(
      "INSERT INTO app.outbox(id,booking_id,event) VALUES($1,$2,$3)",
      [uid(), id, "request.submitted"],
    );
    return { id };
  }
  async act(
    a: Actor,
    key: string,
    id: string,
    b: {
      action: string;
      version: number;
      listingVersion?: number;
      unitPriceFils?: number;
      agreedPolicy?: string;
      policyAccepted?: true;
      reason?: string;
      amountFils?: number;
      reference?: string;
      sessionId?: string;
      childIds?: string[];
    },
  ) {
    return this.command(
      a,
      key,
      { id, ...b },
      async (c) => {
        const booking = (
          await c.query("SELECT * FROM app.bookings WHERE id=$1 FOR UPDATE", [
            id,
          ])
        ).rows[0];
        if (!booking) fail(404, "Booking not found.");
        const owner = (
          await c.query(
            `SELECT p.owner_id,p.status,m.role AS membership_role,
              app.provider_capability($2,p.id,act.branch_id,'bookings.respond',$3) AS can_respond,
              app.has_capability($2,'bookings.override') AS can_override
            FROM app.providers p
          LEFT JOIN app.provider_memberships m ON m.provider_id=p.id AND m.user_id=$2 AND m.active
          JOIN app.sessions s ON s.id=$4 JOIN app.activities act ON act.id=s.activity_id
          WHERE p.id=$1`,
            [booking.provider_id, a.id, id, booking.session_id],
          )
        ).rows[0];
        const parent = booking.parent_id === a.id,
          provider = Boolean(owner?.can_respond),
          admin = Boolean(owner?.can_override);
        if (!parent && b.action === "offer" && b.childIds) {
          const originals: string[] = (booking.snapshot?.children ?? []).map((child: { id: string }) => child.id);
          const aliases = new Map(originals.map((childId) => {
            const hex = createHash("md5").update(`${id}:${childId}`).digest("hex");
            const alias = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
            return [alias, childId];
          }));
          b = { ...b, childIds: b.childIds.map((alias) => {
            const childId = aliases.get(alias);
            if (!childId) fail(422, "Offered participants must belong to this request.");
            return childId;
          }) };
        }
        // Access, action capability and step-up were checked before idempotency lookup.
        if (b.version !== booking.version)
          fail(409, "This booking changed. Refresh before continuing.");
        let state = booking.state,
          held = booking.held,
          due = booking.payment_due_at,
          reviewDue = booking.review_due_at,
          paymentStarted = booking.payment_started_at,
          offer = booking.offer,
          amount = booking.amount_fils,
          bookingSessionId = booking.session_id,
          quantity = booking.quantity,
          snapshot = booking.snapshot,
          cancelledByRole: string | null = null;
        let session = (
          await c.query("SELECT * FROM app.sessions WHERE id=$1 FOR UPDATE", [
            booking.session_id,
          ])
        ).rows[0];
        const now = new Date();
        const cutoff = new Date(session.cutoff_at);
        const hold = async (targetSession = session, qty = quantity) => {
          const targetCutoff = new Date(targetSession.cutoff_at);
          if (owner.status !== 'approved') fail(409, "Provider is not currently accepting bookings.");
          if (targetCutoff <= now) fail(409, "Booking cutoff has passed.");
          if (targetSession.allocated + qty > targetSession.capacity)
            fail(409, "Not enough places remain.");
          await c.query(
            "UPDATE app.sessions SET allocated=allocated+$2 WHERE id=$1",
            [targetSession.id, qty],
          );
          held = true;
          due = new Date(Math.min(Date.now() + 86400000, targetCutoff.getTime()));
        };
        const heldSessionId = () =>
          booking.state === "OFFER_PENDING" && booking.offer?.sessionId
            ? booking.offer.sessionId
            : booking.session_id;
        const heldQuantity = () =>
          booking.state === "OFFER_PENDING" && Array.isArray(booking.offer?.childIds)
            ? booking.offer.childIds.length
            : booking.quantity;
        if (b.action === "accept") {
          if (!provider && !admin) fail(403, "Provider access required.");
          if (state !== "REQUESTED" || new Date(booking.response_due_at) <= now)
            fail(409, "Request is no longer actionable.");
          await hold();
          paymentStarted = now;
          state = "PAYMENT_DUE";
        } else if (b.action === "edit-request") {
          if (!parent) fail(403, "Parent access required.");
          if (state !== "REQUESTED" || new Date(booking.response_due_at) <= now)
            fail(409, "Request is no longer editable.");
          if (!b.childIds?.length) fail(422, "Select at least one child.");
          const listing = (
            await c.query(
              `SELECT s.*,a.version AS listing_version,a.title,a.price_fils,a.policy,a.min_age,a.max_age,a.published,p.status AS provider_status,p.name AS provider_name
               FROM app.sessions s JOIN app.activities a ON a.id=s.activity_id JOIN app.providers p ON p.id=a.provider_id
               WHERE s.id=$1 FOR SHARE OF a,p`,
              [booking.session_id],
            )
          ).rows[0];
          if (!listing || !listing.published || listing.provider_status !== "approved" || new Date(listing.cutoff_at) <= now)
            fail(409, "This session is no longer accepting requests.");
          if (b.listingVersion !== listing.listing_version || b.unitPriceFils !== listing.price_fils || b.agreedPolicy !== listing.policy)
            fail(409, "Activity price or terms changed. Refresh and review them before editing.");
          if (b.policyAccepted !== true)
            fail(422, "Review and accept the current activity terms before editing.");
          const kids = await this.validateEligibleChildren(c, a.id, b.childIds, listing);
          await c.query("DELETE FROM app.participants WHERE booking_id=$1", [id]);
          for (const child of kids) {
            await c.query(
              "INSERT INTO app.participants(booking_id,child_id,session_id) VALUES($1,$2,$3)",
              [id, child.id, booking.session_id],
            );
          }
          quantity = kids.length;
          amount = kids.length * listing.price_fils;
          snapshot = {
            ...snapshot,
            listingVersion: listing.listing_version,
            title: listing.title,
            provider: listing.provider_name,
            startsAt: listing.starts_at,
            policy: listing.policy,
            children: kids.map((k) => ({
              id: k.id,
              firstName: k.first_name,
              surname: k.surname,
            })),
            unitPriceFils: listing.price_fils,
            currency: "AED",
          };
        } else if (b.action === "offer") {
          if (!provider && !admin) fail(403, "Provider access required.");
          const isInitial = state === "REQUESTED" && new Date(booking.response_due_at) > now;
          const isReplace = state === "OFFER_PENDING" && offer && new Date(offer.expiresAt) > now;
          if (!isInitial && !isReplace)
            fail(409, "Request is no longer actionable.");
          if (!b.amountFils) fail(422, "Enter an offer total.");
          const originalChildIds: string[] = Array.isArray(snapshot?.children)
            ? snapshot.children.map((x: { id: string }) => x.id)
            : [];
          const offeredChildIds = b.childIds ?? originalChildIds;
          if (!offeredChildIds.length || offeredChildIds.some((cid) => !originalChildIds.includes(cid)))
            fail(422, "Offered children must belong to the original request.");
          const targetSessionId = b.sessionId ?? booking.session_id;
          if (isReplace && held) {
            await c.query(
              "UPDATE app.sessions SET allocated=allocated-$2 WHERE id=$1",
              [heldSessionId(), heldQuantity()],
            );
            held = false;
          }
          let targetSession =
            targetSessionId === booking.session_id
              ? (await c.query("SELECT * FROM app.sessions WHERE id=$1 FOR UPDATE", [targetSessionId])).rows[0]
              : (await c.query("SELECT * FROM app.sessions WHERE id=$1 FOR UPDATE", [targetSessionId])).rows[0];
          if (!targetSession || targetSession.activity_id !== session.activity_id)
            fail(422, "Offer session must belong to the same activity.");
          const actMeta = (
            await c.query("SELECT min_age,max_age FROM app.activities WHERE id=$1", [session.activity_id])
          ).rows[0];
          await this.validateEligibleChildren(c, booking.parent_id, offeredChildIds, {
            starts_at: targetSession.starts_at,
            min_age: actMeta.min_age,
            max_age: actMeta.max_age,
          });
          await hold(targetSession, offeredChildIds.length);
          due = null;
          await c.query("UPDATE app.participants SET active=false WHERE booking_id=$1", [id]);
          for (const cid of offeredChildIds) {
            await c.query(
              `INSERT INTO app.participants(booking_id,child_id,session_id,active) VALUES($1,$2,$3,true)
               ON CONFLICT(booking_id,child_id) DO UPDATE SET session_id=$3,active=true`,
              [id, cid, targetSession.id],
            );
          }
          const baseExpiry = isReplace
            ? new Date(offer.expiresAt).getTime()
            : now.getTime() + 86400000;
          offer = {
            amountFils: b.amountFils,
            reason: b.reason,
            version: booking.version + 1,
            issuedAt: now.toISOString(),
            expiresAt: new Date(Math.min(baseExpiry, new Date(targetSession.cutoff_at).getTime())).toISOString(),
            sessionId: targetSession.id,
            startsAt: targetSession.starts_at,
            childIds: offeredChildIds,
            allocations: allocateFils(b.amountFils, offeredChildIds),
          };
          state = "OFFER_PENDING";
        } else if (b.action === "accept-offer") {
          if (!parent) fail(403, "Parent approval required.");
          if (state !== "OFFER_PENDING" || !offer)
            fail(409, "No current offer.");
          const targetSessionId = offer.sessionId ?? booking.session_id;
          const targetSession =
            targetSessionId === booking.session_id
              ? session
              : (await c.query("SELECT * FROM app.sessions WHERE id=$1 FOR UPDATE", [targetSessionId])).rows[0];
          const targetCutoff = new Date(targetSession.cutoff_at);
          if (new Date(offer.expiresAt) <= now || targetCutoff <= now)
            fail(409, "Offer window is closed.");
          if (owner.status !== "approved") fail(409, "Provider is not currently accepting bookings.");
          const offeredChildIds: string[] = Array.isArray(offer.childIds)
            ? offer.childIds
            : (snapshot?.children ?? []).map((x: { id: string }) => x.id);
          const acceptedChildIds = b.childIds ?? offeredChildIds;
          if (!acceptedChildIds.length || acceptedChildIds.some((cid) => !offeredChildIds.includes(cid)))
            fail(422, "Accepted children must be a subset of the offered children.");
          const allocs: Record<string, number> =
            offer.allocations ?? allocateFils(offer.amountFils, offeredChildIds);
          amount = acceptedChildIds.reduce((sum, cid) => sum + (allocs[cid] ?? 0), 0);
          if (!held) {
            await hold(targetSession, acceptedChildIds.length);
          } else if (acceptedChildIds.length < offeredChildIds.length) {
            const unused = offeredChildIds.length - acceptedChildIds.length;
            await c.query(
              "UPDATE app.sessions SET allocated=allocated-$2 WHERE id=$1",
              [targetSession.id, unused],
            );
            await c.query(
              "UPDATE app.participants SET active=false WHERE booking_id=$1 AND NOT (child_id=ANY($2::uuid[]))",
              [id, acceptedChildIds],
            );
          }
          bookingSessionId = targetSession.id;
          quantity = acceptedChildIds.length;
          if (Array.isArray(snapshot?.children)) {
            snapshot = {
              ...snapshot,
              startsAt: targetSession.starts_at,
              children: snapshot.children.filter((x: { id: string }) => acceptedChildIds.includes(x.id)),
            };
          }
          due = new Date(Math.min(now.getTime() + 86400000, targetCutoff.getTime()));
          paymentStarted = now;
          state = "PAYMENT_DUE";
        } else if (b.action === "reject-offer") {
          if (!parent) fail(403, "Parent approval required.");
          if (state !== "OFFER_PENDING" || !offer)
            fail(409, "No current offer.");
          if (new Date(offer.expiresAt) <= now)
            fail(409, "Offer window is closed.");
          state = "CANCELLED";
        } else if (b.action === "decline") {
          if (!provider && !admin) fail(403, "Provider access required.");
          if (!["REQUESTED", "OFFER_PENDING"].includes(state) ||
            (state === "REQUESTED" && new Date(booking.response_due_at) <= now) ||
            (state === "OFFER_PENDING" && new Date(offer?.expiresAt) <= now))
            fail(409, "Request cannot be declined.");
          state = "DECLINED";
        } else if (b.action === "proof") {
          if (!parent) fail(403, "Parent access required.");
          if (!this.financeEnabled)
            fail(
              409,
              "Payment collection and verification ownership must be configured first.",
            );
          if (state !== "PAYMENT_DUE" || new Date(due) <= now)
            fail(409, "Payment window is closed.");
          if (!b.reference) fail(422, "Payment reference is required.");
          await c.query(
            "INSERT INTO app.payments(id,booking_id,amount_fils,reference,status) VALUES($1,$2,$3,$4,'submitted')",
            [uid(), id, amount, b.reference],
          );
          reviewDue = new Date(Math.min(now.getTime() + 86400000, cutoff.getTime()));
          state = "PAYMENT_CHECKING";
        } else if (b.action === "verify") {
          await requireCapability(c, a.id, "payments.verify");
          requireStepUp(a);
          if (!this.financeEnabled)
            fail(
              409,
              "Finance workflow is disabled until ownership is agreed.",
            );
          if (state !== "PAYMENT_CHECKING")
            fail(409, "No payment is awaiting review.");
          if (!reviewDue || new Date(reviewDue) <= now || cutoff <= now)
            fail(409, "Payment review window is closed.");
          await c.query(
            "UPDATE app.payments SET status='verified',verified_by=$2 WHERE booking_id=$1",
            [id, a.id],
          );
          state = "CONFIRMED";
        } else if (b.action === "cancel") {
          if (!parent && !provider && !admin) fail(403, "Booking cancellation capability required.");
          if (!b.reason) fail(422, "A cancellation reason is required.");
          if (["CANCELLED", "EXPIRED", "DECLINED"].includes(state))
            fail(409, "Booking has already ended.");
          if (
            parent &&
            !provider &&
            !admin &&
            ["CONFIRMED", "PAYMENT_CHECKING"].includes(state)
          )
            fail(
              409,
              "Contact support to apply the accepted cancellation policy.",
            );
          const paid = (
            await c.query(
              "SELECT * FROM app.payments WHERE booking_id=$1 AND status='verified'",
              [id],
            )
          ).rows[0];
          if (paid)
            await c.query(
              "INSERT INTO app.refunds(id,booking_id,amount_fils) VALUES($1,$2,$3)",
              [uid(), id, paid.amount_fils],
            );
          state = "CANCELLED";
          cancelledByRole = provider ? "provider" : admin ? "admin" : "parent";
        } else fail(422, "Unsupported action.");
        if (["CANCELLED", "DECLINED"].includes(state)) {
          if (held)
            await c.query(
              "UPDATE app.sessions SET allocated=allocated-$2 WHERE id=$1",
              [heldSessionId(), heldQuantity()],
            );
          held = false;
          await c.query(
            "UPDATE app.participants SET active=false WHERE booking_id=$1",
            [id],
          );
        }
        await c.query(
          "UPDATE app.bookings SET session_id=$2,quantity=$3,snapshot=$4,state=$5,held=$6,payment_due_at=$7,offer=$8,amount_fils=$9,review_due_at=$10,payment_started_at=$11,cancelled_by_role=COALESCE($12,cancelled_by_role),version=version+1 WHERE id=$1",
          [id, bookingSessionId, quantity, JSON.stringify(snapshot), state, held, due, offer ? JSON.stringify(offer) : null, amount, reviewDue, paymentStarted, cancelledByRole],
        );
        await this.audit(c, a, id, b.action, {
          reason: b.reason,
          previous: booking.state,
          state,
          capability: b.action === "verify" ? "payments.verify" : provider ? "bookings.respond" : admin ? "bookings.override" : "family.own",
        });
        await c.query(
          "INSERT INTO app.outbox(id,booking_id,event) VALUES($1,$2,$3)",
          [uid(), id, state],
        );
        return { id, state };
      },
      async (c) => {
        const allowed = (
          await c.query(
            `SELECT b.parent_id,app.provider_capability($1,b.provider_id,act.branch_id,'bookings.respond',b.id) AS partner_access,
              app.has_capability($1,'bookings.override') AS can_override
              FROM app.bookings b JOIN app.sessions s ON s.id=b.session_id JOIN app.activities act ON act.id=s.activity_id
              WHERE b.id=$3 AND ${bookingScope}`,
            [a.id, a.role, id],
          )
        ).rows[0];
        if (!allowed) fail(404, "Booking not found.");
        if (
          ["accept", "offer", "decline"].includes(b.action) &&
          !allowed.can_override &&
          !allowed.partner_access
        )
          fail(403, "Provider access required.");
        if (b.action === "verify") {
          await requireCapability(c, a.id, "payments.verify");
          requireStepUp(a);
        }
        if (["accept", "offer", "decline", "cancel"].includes(b.action) &&
          !allowed.partner_access && allowed.can_override && !b.reason?.trim())
          fail(422, "An override reason is required.");
        if (b.action === "cancel" && allowed.parent_id !== a.id && !allowed.partner_access && !allowed.can_override)
          fail(403, "Booking cancellation capability required.");
        if (
          ["edit-request", "accept-offer", "reject-offer", "proof"].includes(b.action) &&
          allowed.parent_id !== a.id
        )
          fail(403, "Parent access required.");
      },
    );
  }
  providers(a: Actor) {
    return this.read(
      `SELECT p.* FROM app.providers p WHERE p.owner_id=$1 OR $2='admin' OR (p.status='approved' AND EXISTS(
        SELECT 1 FROM app.provider_memberships m WHERE m.provider_id=p.id AND m.user_id=$1 AND m.active
      )) ORDER BY p.created_at DESC`,
      [a.id, a.role],
    );
  }
  private async requireTeamOwner(c: Connection, a: Actor, providerId: string) {
    const provider = (
      await c.query(
        `SELECT p.owner_id,p.status,m.role,m.active FROM app.providers p
       LEFT JOIN app.provider_memberships m ON m.provider_id=p.id AND m.user_id=$2
       WHERE p.id=$1 FOR UPDATE OF p`,
        [providerId, a.id],
      )
    ).rows[0];
    if (
      !provider ||
      !(
        provider.owner_id === a.id &&
        provider.role === "owner" &&
        provider.active &&
        provider.status === "approved"
      )
    ) {
      fail(404, "Provider not found.");
    }
  }
  async members(a: Actor, providerId: string) {
    return transaction(this.db, async (c) => {
      await this.requireTeamOwner(c, a, providerId);
      return (
        await c.query(
          `SELECT m.user_id,m.role,m.active,p.email FROM app.provider_memberships m
         JOIN app.profiles p ON p.id=m.user_id WHERE m.provider_id=$1 ORDER BY m.role,p.email,m.user_id`,
          [providerId],
        )
      ).rows;
    });
  }
  async setMember(
    a: Actor,
    providerId: string,
    userId: string,
    active: boolean,
  ) {
    return transaction(this.db, async (c) => {
      await this.requireTeamOwner(c, a, providerId);
      requireStepUp(a);
      const provider = (
        await c.query("SELECT owner_id FROM app.providers WHERE id=$1", [
          providerId,
        ])
      ).rows[0];
      if (provider.owner_id === userId)
        fail(409, "The provider owner cannot be changed through staff access.");
      const user = (
        await c.query("SELECT id,active FROM app.profiles WHERE id=$1", [
          userId,
        ])
      ).rows[0];
      if (!user || (active && !user.active))
        fail(404, "Active account not found.");
      await c.query(
        `INSERT INTO app.provider_memberships(provider_id,user_id,role,active) VALUES($1,$2,'staff',$3)
         ON CONFLICT(provider_id,user_id) DO UPDATE SET active=excluded.active`,
        [providerId, userId, active],
      );
      await this.audit(
        c,
        a,
        providerId,
        active ? "member.activated" : "member.suspended",
        { userId, role: "staff" },
      );
      return { providerId, userId, role: "staff", active };
    });
  }
  private async requireProviderOwner(c: Connection, a: Actor, providerId: string, stepUp = true) {
    const owner = (await c.query(`SELECT 1 FROM app.providers p
      JOIN app.provider_memberships m ON m.provider_id=p.id AND m.user_id=$2
      WHERE p.id=$1 AND p.owner_id=$2 AND p.status='approved'
        AND m.role='owner' AND m.active FOR UPDATE OF p`, [providerId, a.id])).rows[0];
    if (!owner) fail(404, "Provider not found.");
    if (stepUp) requireStepUp(a);
  }
  async branches(a: Actor, providerId: string, paging: Pagination, eligibleForListing = false) {
    const access = await transaction(this.db, async c => (await c.query(`SELECT
      EXISTS(SELECT 1 FROM app.providers p JOIN app.provider_memberships m
        ON m.provider_id=p.id AND m.user_id=$2 AND m.role='owner' AND m.active
        WHERE p.id=$1 AND p.owner_id=$2 AND p.status='approved') AS owner,
      app.has_capability($2,'content.manage') AS content,
      EXISTS(SELECT 1 FROM app.provider_branches b
        WHERE b.provider_id=$1 AND b.active AND app.provider_capability($2,$1,b.id,'listings.draft')) AS draft`,
      [providerId, a.id])).rows[0]);
    if (!access.owner && !access.content && !access.draft) fail(404, "Provider not found.");
    return this.page(`SELECT b.id,b.name,b.active FROM app.provider_branches b
      WHERE b.provider_id=$1
        AND (NOT $3::boolean OR b.active)
        AND ($4::boolean OR $5::boolean OR (b.active AND app.provider_capability($2,$1,b.id,'listings.draft')))
      ORDER BY b.name,b.id`, [providerId, a.id, eligibleForListing, access.owner, access.content], paging);
  }
  async createBranch(a: Actor, providerId: string, name: string) {
    return transaction(this.db, async c => {
      await this.requireProviderOwner(c, a, providerId);
      const id = uid();
      const branch = (await c.query(`INSERT INTO app.provider_branches(id,provider_id,name)
        VALUES($1,$2,$3) RETURNING id,provider_id,name,active`, [id, providerId, name.trim()])).rows[0];
      await this.audit(c, a, id, "branch.created", { providerId, name: branch.name });
      return branch;
    });
  }
  async setBranchRole(a: Actor, providerId: string, branchId: string, userId: string,
    role: "branch_manager" | "booking_staff" | "content_staff", active: boolean) {
    return transaction(this.db, async c => {
      await this.requireProviderOwner(c, a, providerId);
      const branch = (await c.query(`SELECT active FROM app.provider_branches
        WHERE provider_id=$1 AND id=$2`, [providerId, branchId])).rows[0];
      if (!branch || (active && !branch.active)) fail(404, "Active branch not found.");
      const member = active && (await c.query(`SELECT 1 FROM app.provider_memberships m
        JOIN app.profiles p ON p.id=m.user_id AND p.active
        WHERE m.provider_id=$1 AND m.user_id=$2 AND m.role='staff' AND m.active`, [providerId, userId])).rows[0];
      if (active && !member) fail(404, "Active staff member not found.");
      const changed = active
        ? await c.query(`INSERT INTO app.provider_branch_roles(provider_id,branch_id,user_id,role,active)
            VALUES($1,$2,$3,$4,true) ON CONFLICT(provider_id,branch_id,user_id,role)
            DO UPDATE SET active=true WHERE NOT app.provider_branch_roles.active RETURNING active`, [providerId, branchId, userId, role])
        : await c.query(`UPDATE app.provider_branch_roles SET active=false
            WHERE provider_id=$1 AND branch_id=$2 AND user_id=$3 AND role=$4 AND active RETURNING active`, [providerId, branchId, userId, role]);
      if (changed.rows.length) await this.audit(c, a, userId, "branch_role.changed", { providerId, branchId, role, active });
      return { providerId, branchId, userId, role, active };
    });
  }
  async setBookingAssignment(a: Actor, providerId: string, bookingId: string, userId: string, assigned: boolean) {
    return transaction(this.db, async c => {
      await this.requireProviderOwner(c, a, providerId);
      const booking = (await c.query(`SELECT act.branch_id FROM app.bookings b
        JOIN app.sessions s ON s.id=b.session_id JOIN app.activities act ON act.id=s.activity_id
        JOIN app.provider_branches branch ON branch.id=act.branch_id AND branch.provider_id=b.provider_id
        WHERE b.provider_id=$1 AND b.id=$2 FOR UPDATE OF b`, [providerId, bookingId])).rows[0];
      if (!booking) fail(404, "Booking not found.");
      const staff = assigned && (await c.query(`SELECT 1 FROM app.provider_memberships m
        JOIN app.profiles p ON p.id=m.user_id AND p.active
        JOIN app.provider_branch_roles r ON r.provider_id=m.provider_id AND r.user_id=m.user_id
        JOIN app.provider_branches branch ON branch.provider_id=r.provider_id AND branch.id=r.branch_id AND branch.active
        WHERE m.provider_id=$1 AND m.user_id=$2 AND m.role='staff' AND m.active
          AND r.branch_id=$3 AND r.role='booking_staff' AND r.active`, [providerId, userId, booking.branch_id])).rows[0];
      if (assigned && !staff) fail(404, "Active booking staff for this branch not found.");
      const changed = assigned
        ? await c.query(`INSERT INTO app.booking_staff_assignments(provider_id,booking_id,user_id)
            VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING user_id`, [providerId, bookingId, userId])
        : await c.query(`DELETE FROM app.booking_staff_assignments WHERE provider_id=$1 AND booking_id=$2 AND user_id=$3
            RETURNING user_id`, [providerId, bookingId, userId]);
      if (changed.rows.length) await this.audit(c, a, bookingId, "booking_assignment.changed", { providerId, userId, assigned });
      return { providerId, bookingId, userId, assigned };
    });
  }
  async branchRoles(a: Actor, providerId: string, branchId: string, paging: Pagination) {
    await transaction(this.db, c => this.requireProviderOwner(c, a, providerId));
    return this.page(`SELECT r.user_id,r.role,r.active,p.email FROM app.provider_branch_roles r
      JOIN app.profiles p ON p.id=r.user_id
      WHERE r.provider_id=$1 AND r.branch_id=$2 AND EXISTS(
        SELECT 1 FROM app.providers o JOIN app.provider_memberships m ON m.provider_id=o.id
        WHERE o.id=r.provider_id AND o.owner_id=$3 AND o.status='approved'
          AND m.user_id=$3 AND m.role='owner' AND m.active)
      ORDER BY p.email,r.user_id,r.role`, [providerId, branchId, a.id], paging);
  }
  async bookingAssignments(a: Actor, providerId: string, bookingId: string, paging: Pagination) {
    await transaction(this.db, c => this.requireProviderOwner(c, a, providerId));
    return this.page(`SELECT x.user_id,p.email FROM app.booking_staff_assignments x
      JOIN app.profiles p ON p.id=x.user_id
      WHERE x.provider_id=$1 AND x.booking_id=$2 AND EXISTS(
        SELECT 1 FROM app.providers o JOIN app.provider_memberships m ON m.provider_id=o.id
        WHERE o.id=x.provider_id AND o.owner_id=$3 AND o.status='approved'
          AND m.user_id=$3 AND m.role='owner' AND m.active)
      ORDER BY p.email,x.user_id`, [providerId, bookingId, a.id], paging);
  }
  async apply(
    a: Actor,
    b: {
      name: string;
      description: string;
      legalName?: string;
      tradeLicenseNumber?: string;
      businessEmail?: string;
      businessPhone?: string;
      websiteUrl?: string;
      area?: string;
      address?: string;
      contactName?: string;
      categories?: string[];
      selectedPlanId?: string;
      selectedPlanVersion?: number;
      termsAccepted?: boolean;
      requirePlanIfPublished?: boolean;
    },
    idempotencyKey?: string,
  ) {
    const execute = async (c: Connection) => {
      const publishedPlans = (
        await c.query(
          `SELECT id,code,name,version,annual_price_fils,tax_bps,promotion_slots
           FROM app.subscription_plans
           WHERE published=true
             AND annual_price_fils IS NOT NULL
             AND tax_bps IS NOT NULL
             AND promotion_slots IS NOT NULL
           ORDER BY annual_price_fils ASC, code ASC`,
        )
      ).rows;
      let selectedPlanId: string | null = null;
      let selectedPlanSnapshot: Record<string, unknown> | null = null;
      if (b.selectedPlanId) {
        const plan = publishedPlans.find((row) => row.id === b.selectedPlanId);
        if (!plan) {
          fail(409, "The selected package is no longer published. Please choose a current package.");
        }
        if (b.selectedPlanVersion !== undefined && Number(plan.version) !== b.selectedPlanVersion) {
          fail(409, "The selected package was updated since you opened this form. Please refresh and review the latest price and terms.");
        }
        const annualPriceFils = Number(plan.annual_price_fils);
        const taxBps = Number(plan.tax_bps);
        const taxFils = Math.round((annualPriceFils * taxBps) / 10000);
        selectedPlanId = plan.id;
        selectedPlanSnapshot = {
          id: plan.id,
          code: plan.code,
          name: plan.name,
          version: Number(plan.version),
          annualPriceFils,
          taxBps,
          taxFils,
          totalFils: annualPriceFils + taxFils,
          promotionSlots: Number(plan.promotion_slots),
          termMonths: 12,
          capturedAt: new Date().toISOString(),
        };
      } else if (b.requirePlanIfPublished && publishedPlans.length > 0) {
        fail(422, "Select one of the published partner packages before submitting your application.");
      }
      const id = uid();
      await c.query(
        `INSERT INTO app.providers(
           id,owner_id,name,description,
           legal_name,trade_license_number,business_email,business_phone,
           website_url,area,address,contact_name,categories,
           selected_plan_id,selected_plan_snapshot,terms_accepted_at
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          id,
          a.id,
          b.name,
          b.description,
          b.legalName ?? null,
          b.tradeLicenseNumber ?? null,
          b.businessEmail ?? null,
          b.businessPhone ?? null,
          b.websiteUrl ?? null,
          b.area ?? null,
          b.address ?? null,
          b.contactName ?? null,
          b.categories ?? [],
          selectedPlanId,
          selectedPlanSnapshot ? JSON.stringify(selectedPlanSnapshot) : null,
          b.termsAccepted ? new Date() : null,
        ],
      );
      await this.audit(c, a, id, "provider.applied", {
        selectedPlanCode: selectedPlanSnapshot?.code ?? null,
        selectedPlanVersion: selectedPlanSnapshot?.version ?? null,
        selectedPlanTotalFils: selectedPlanSnapshot?.totalFils ?? null,
      });
      await c.query(
        "INSERT INTO app.provider_memberships(provider_id,user_id,role) VALUES($1,$2,'owner')",
        [id, a.id],
      );
      await c.query("INSERT INTO app.provider_branches(id,provider_id,name) VALUES($1,$1,'Default branch')", [id]);
      return { id, selectedPlanSnapshot };
    };
    if (!idempotencyKey) return transaction(this.db, execute);
    const { requirePlanIfPublished: _ignore, ...fingerprintPayload } = b;
    void _ignore;
    return this.command(a, idempotencyKey, { op: "provider.apply", ...fingerprintPayload }, execute);
  }
  async approve(a: Actor, id: string, status: string, reason?: string) {
    this.admin(a);
    const trimmedReason = reason?.trim() || null;
    if (status !== "approved" && !trimmedReason)
      fail(422, "A review reason is required.");
    return transaction(this.db, async (c) => {
      const p = (
        await c.query(
          `UPDATE app.providers
           SET status=$2, review_reason=$3, reviewed_at=now(), reviewed_by=$4
           WHERE id=$1
           RETURNING id, status, review_reason`,
          [id, status, trimmedReason, a.id],
        )
      ).rows[0];
      if (!p) fail(404, "Provider not found.");
      if (status === "approved")
        await c.query(
          "UPDATE app.profiles SET role='provider' WHERE id=(SELECT owner_id FROM app.providers WHERE id=$1) AND role='parent'",
          [id],
        );
      await this.audit(c, a, id, "provider." + status, { reason: trimmedReason });
      return p;
    });
  }
  async createActivity(a: Actor, b: Record<string, any>, idempotencyKey?: string) {
    const branchId = b.branchId ?? b.providerId;
    const authorize = async (c: Connection) => {
      const permission = (await c.query(`SELECT app.has_capability($1,'content.manage') AS content,
        app.provider_capability($1,$2,$3,'listings.draft') AS draft,
        EXISTS(SELECT 1 FROM app.provider_branches WHERE provider_id=$2 AND id=$3 AND active) AS branch`, [a.id, b.providerId, branchId])).rows[0];
      if (!permission.branch) fail(404, "Provider branch not found.");
      if (b.published) {
        const provider = (await c.query("SELECT status FROM app.providers WHERE id=$1 FOR SHARE", [b.providerId])).rows[0];
        if (provider?.status !== 'approved') fail(409, "Only approved providers may have published activities.");
      }
      if (!permission.content) {
        if (!permission.draft) fail(403, "Approved partner listing capability required.");
        if (b.published) fail(403, "Content capability required to publish activities.");
      }
    };
    const execute = async (c: Connection) => {
      const id = uid(),
        sessionId = uid();
      await c.query(
        "INSERT INTO app.activities(id,provider_id,title,description,category,area,min_age,max_age,price_fils,policy,published,branch_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
        [
          id,
          b.providerId,
          b.title,
          b.description,
          b.category,
          b.area,
          b.minAge,
          b.maxAge,
          b.priceFils,
          b.policy,
          b.published,
          branchId,
        ],
      );
      await c.query(
        "INSERT INTO app.sessions(id,activity_id,starts_at,cutoff_at,capacity) VALUES($1,$2,$3,$4,$5)",
        [sessionId, id, b.startsAt, b.cutoffAt, b.capacity],
      );
      await this.audit(c, a, id, "activity.created");
      return { id, sessionId };
    };
    if (idempotencyKey) {
      return this.command(a, idempotencyKey, { op: "activity.create", ...b, branchId }, execute, authorize);
    }
    return transaction(this.db, async (c) => {
      await authorize(c);
      return execute(c);
    });
  }
  async operations(a: Actor) {
    this.admin(a);
    return {
      counts: (
        await this
          .read(`SELECT (SELECT count(*)::int FROM app.providers WHERE status='pending') AS pending_providers,
        (SELECT count(*)::int FROM app.activities WHERE NOT published AND app.has_capability($1,'content.manage')) AS draft_activities,
        (SELECT count(*)::int FROM app.bookings b WHERE state='REQUESTED' AND app.can_access_booking($1,b.id)) AS open_requests,
        (SELECT count(*)::int FROM app.refunds WHERE status='pending' AND app.has_capability($1,'payments.read')) AS pending_refunds`, [a.id])
      )[0],
      financeEnabled: this.financeEnabled,
      whatsappEnabled: false,
    };
  }
  async importContacts(
    a: Actor,
    rows: { phone: string; name: string }[],
    source: string,
    commit: boolean,
  ) {
    this.admin(a);
    const valid = rows.filter((r) => /^\+[1-9]\d{7,14}$/.test(r.phone));
    const unique = [...new Map(valid.map((r) => [r.phone, r])).values()];
    if (commit)
      await transaction(this.db, async (c) => {
        for (const r of unique)
          await c.query(
            "INSERT INTO app.contacts(id,phone,name,source) VALUES($1,$2,$3,$4) ON CONFLICT(phone) DO NOTHING",
            [uid(), r.phone, r.name, source],
          );
        await this.audit(c, a, a.id, "contacts.imported", {
          count: unique.length,
          source,
        });
      });
    return {
      total: rows.length,
      invalid: rows.length - valid.length,
      duplicates: valid.length - unique.length,
      valid: unique.length,
      sendingEligible: 0,
      committed: commit,
    };
  }
  async suppress(a: Actor, id: string) {
    this.admin(a);
    return transaction(this.db, async (c) => {
      const rows = (
        await c.query(
          "UPDATE app.contacts SET suppressed=true,marketing='revoked',updates='revoked' WHERE id=$1 RETURNING id",
          [id],
        )
      ).rows;
      if (!rows.length) fail(404, "Contact not found.");
      await this.audit(c, a, id, "contact.suppressed");
      return rows[0];
    });
  }
  async campaign(
    a: Actor,
    b: { name: string; template: string; language: string },
  ) {
    this.admin(a);
    return transaction(this.db, async (c) => {
      const id = uid();
      await c.query(
        "INSERT INTO app.campaigns(id,name,template,language,created_by) VALUES($1,$2,$3,$4,$5)",
        [id, b.name, b.template, b.language, a.id],
      );
      await this.audit(c, a, id, "campaign.drafted");
      return { id, status: "draft" };
    });
  }
  async resolvePaymentException(
    a: Actor,
    id: string,
    b: {
      outcome: "refund_required" | "matched_other" | "no_funds_received";
      reference?: string;
      notes: string;
    },
  ) {
    return transaction(this.db, async (c) => {
      await requireCapability(c, a.id, "payments.verify");
      requireStepUp(a);
      const ex = (
        await c.query("SELECT * FROM app.payment_exceptions WHERE id=$1 FOR UPDATE", [id])
      ).rows[0];
      if (!ex || ex.status !== "open")
        fail(409, "Payment exception is missing or already resolved.");
      const payment = (
        await c.query("SELECT * FROM app.payments WHERE id=$1", [ex.payment_id])
      ).rows[0];
      if (b.outcome === "refund_required" && payment) {
        await c.query(
          "INSERT INTO app.refunds(id,booking_id,amount_fils) VALUES($1,$2,$3) ON CONFLICT(booking_id) DO NOTHING",
          [uid(), ex.booking_id, payment.amount_fils],
        );
      }
      await c.query(
        `UPDATE app.payment_exceptions
         SET status='resolved',resolution_outcome=$2,resolution_reference=$3,resolution_notes=$4,resolved_by=$5,resolved_at=now()
         WHERE id=$1`,
        [id, b.outcome, b.reference ?? null, b.notes, a.id],
      );
      await this.audit(c, a, id, "payment_exception.resolved", {
        bookingId: ex.booking_id,
        outcome: b.outcome,
        reference: b.reference,
        capability: "payments.verify",
      });
      return { id, status: "resolved", outcome: b.outcome };
    });
  }
  async submitReview(
    a: Actor,
    bookingId: string,
    b: { rating: number; comment: string },
  ) {
    return transaction(this.db, async (c) => {
      const booking = (
        await c.query(
          `SELECT b.id,b.parent_id,b.state,s.activity_id,s.starts_at,
                  EXISTS(SELECT 1 FROM app.refunds r WHERE r.booking_id=b.id AND r.amount_fils>=b.amount_fils) AS has_full_refund
           FROM app.bookings b JOIN app.sessions s ON s.id=b.session_id
           WHERE b.id=$1`,
          [bookingId],
        )
      ).rows[0];
      if (!booking || booking.parent_id !== a.id)
        fail(404, "Booking not found.");
      if (booking.state !== "CONFIRMED")
        fail(409, "Only confirmed bookings can be reviewed.");
      if (booking.has_full_refund)
        fail(409, "Fully refunded bookings cannot be reviewed.");
      if (new Date(booking.starts_at).getTime() > Date.now())
        fail(409, "Reviews open after the session has taken place.");
      const id = uid();
      await c.query(
        `INSERT INTO app.reviews(id,booking_id,activity_id,parent_id,rating,comment)
         VALUES($1,$2,$3,$4,$5,$6)`,
        [id, bookingId, booking.activity_id, a.id, b.rating, b.comment],
      );
      await this.audit(c, a, id, "review.submitted", {
        bookingId,
        activityId: booking.activity_id,
      });
      return { id, status: "pending" };
    });
  }
  async moderateReview(
    a: Actor,
    id: string,
    b: { status: "approved" | "rejected"; reason: string },
  ) {
    return transaction(this.db, async (c) => {
      await requireCapability(c, a.id, "content.manage");
      const updated = (
        await c.query(
          `UPDATE app.reviews
           SET status=$2,moderated_by=$3,moderated_at=now(),moderation_reason=$4
           WHERE id=$1 AND status='pending' RETURNING id,activity_id`,
          [id, b.status, a.id, b.reason],
        )
      ).rows[0];
      if (!updated) fail(409, "Review is missing or already moderated.");
      await this.audit(c, a, id, "review.moderated", {
        status: b.status,
        reason: b.reason,
        capability: "content.manage",
      });
      return { id, status: b.status };
    });
  }
  async completeRefund(a: Actor, id: string, reference: string) {
    if (!this.financeEnabled) fail(409, "Finance workflow is disabled.");
    return transaction(this.db, async (c) => {
      await requireCapability(c, a.id, "refunds.complete");
      requireStepUp(a);
      const refund = (
        await c.query("SELECT * FROM app.refunds WHERE id=$1 FOR UPDATE", [id])
      ).rows[0];
      if (!refund) fail(404, "Refund not found.");
      if (refund.status === "completed") return { id, status: "completed" };
      await c.query(
        "UPDATE app.refunds SET status='completed',evidence=$2,completed_by=$3 WHERE id=$1",
        [id, reference, a.id],
      );
      await this.audit(c, a, id, "refund.completed", { reference, capability: "refunds.complete" });
      return { id, status: "completed" };
    });
  }
  async correction(a: Actor, activityId: string, message: string) {
    return transaction(this.db, async (c) => {
      const activity = (
        await c.query(
          `SELECT a.provider_id FROM app.activities a
           WHERE a.id=$1 AND app.provider_capability($2,a.provider_id,a.branch_id,'listings.draft')`,
          [activityId, a.id],
        )
      ).rows[0];
      if (!activity) fail(404, "Activity not found.");
      const id = uid();
      await c.query(
        "INSERT INTO app.corrections(id,provider_id,activity_id,message) VALUES($1,$2,$3,$4)",
        [id, activity.provider_id, activityId, message],
      );
      await this.audit(c, a, id, "correction.requested");
      return { id };
    });
  }
  async expire(batchSize = 100) {
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100)
      fail(422, "Expiry batch size must be between 1 and 100.");
    return transaction(this.db, async (c) => {
      const rows = (
        await c.query(
          `SELECT b.* FROM app.bookings b WHERE
            (b.state='REQUESTED' AND b.response_due_at<=now()) OR
            (b.state='OFFER_PENDING' AND (b.offer->>'expiresAt')::timestamptz<=now()) OR
            (b.state='PAYMENT_DUE' AND b.payment_due_at<=now()) OR
            (b.state='PAYMENT_CHECKING' AND b.review_due_at<=now())
            ORDER BY CASE b.state
              WHEN 'REQUESTED' THEN b.response_due_at
              WHEN 'OFFER_PENDING' THEN (b.offer->>'expiresAt')::timestamptz
              WHEN 'PAYMENT_DUE' THEN b.payment_due_at
              ELSE b.review_due_at END,b.id
            LIMIT $1 FOR UPDATE OF b SKIP LOCKED`,
          [batchSize],
        )
      ).rows;
      for (const b of rows) {
        const releaseSessionId =
          b.state === "OFFER_PENDING" && b.offer?.sessionId
            ? b.offer.sessionId
            : b.session_id;
        const releaseQty = b.held
          ? b.state === "OFFER_PENDING" && Array.isArray(b.offer?.childIds)
            ? b.offer.childIds.length
            : b.quantity
          : 0;
        await c.query(
          "UPDATE app.sessions SET allocated=allocated-$2 WHERE id=$1",
          [releaseSessionId, releaseQty],
        );
        await c.query(
          "UPDATE app.bookings SET state='EXPIRED',held=false,version=version+1 WHERE id=$1",
          [b.id],
        );
        await c.query(
          "UPDATE app.participants SET active=false WHERE booking_id=$1",
          [b.id],
        );
        let exceptionId: string | undefined;
        if (b.state === "PAYMENT_CHECKING") {
          const payment = (await c.query("SELECT id FROM app.payments WHERE booking_id=$1", [b.id])).rows[0];
          if (payment) {
            exceptionId = uid();
            await c.query(`INSERT INTO app.payment_exceptions(id,booking_id,payment_id,reason)
              VALUES($1,$2,$3,'review_expired') ON CONFLICT(booking_id) DO NOTHING`,
              [exceptionId, b.id, payment.id]);
          }
        }
        const event = b.state === "PAYMENT_CHECKING" ? "payment.review_expired" : "booking.expired";
        await c.query(
          "INSERT INTO app.outbox(id,booking_id,event) VALUES($1,$2,$3)",
          [uid(), b.id, event],
        );
        const auditId = uid();
        await c.query("INSERT INTO app.audit(id,subject_id,action,details) VALUES($1,$2,$3,$4)",
          [auditId, b.id, event, JSON.stringify({ source: "expiry_worker", previous: b.state, exceptionId })]);
        await recordNotifications(c, auditId, b.id, event);
      }
      return rows.length;
    });
  }
  async remind(batchSize = 100) {
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100)
      fail(422, "Reminder batch size must be between 1 and 100.");
    return transaction(this.db, async c => {
      const windows = [
        { kind: "request", state: "REQUESTED", due: "b.response_due_at", opened: "b.created_at", join: "" },
        { kind: "offer", state: "OFFER_PENDING", due: "(b.offer->>'expiresAt')::timestamptz", opened: "(b.offer->>'issuedAt')::timestamptz", join: "" },
        { kind: "payment", state: "PAYMENT_DUE", due: "b.payment_due_at", opened: "b.payment_started_at", join: "" },
        { kind: "review", state: "PAYMENT_CHECKING", due: "b.review_due_at", opened: "p.submitted_at", join: "JOIN app.payments p ON p.booking_id=b.id" },
      ] as const;
      let count = 0;
      for (const window of windows) {
        if (count >= batchSize) break;
        const rows = (await c.query(`SELECT b.id,${window.due} AS due_at FROM app.bookings b ${window.join}
          WHERE b.state=$1 AND ${window.due}>now() AND ${window.due}<=now()+interval '1 hour'
            AND ${window.due}>${window.opened}+interval '1 hour'
            AND NOT EXISTS(SELECT 1 FROM app.booking_reminders r WHERE r.booking_id=b.id AND r.kind=$2)
          ORDER BY ${window.due},b.id LIMIT $3 FOR UPDATE OF b SKIP LOCKED`,
          [window.state, window.kind, batchSize - count])).rows;
        for (const row of rows) {
          if (new Date(row.due_at) <= new Date()) continue;
          const inserted = await c.query(`INSERT INTO app.booking_reminders(booking_id,kind)
            VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING booking_id`, [row.id, window.kind]);
          if (!inserted.rows.length) continue;
          const event = `booking.${window.kind}_reminder`;
          const auditId = uid();
          await c.query("INSERT INTO app.audit(id,subject_id,action,details) VALUES($1,$2,$3,$4)",
            [auditId, row.id, event, JSON.stringify({ source: "reminder_worker", deadline: row.due_at })]);
          await recordNotifications(c, auditId, row.id, event);
          await c.query("INSERT INTO app.outbox(id,booking_id,event) VALUES($1,$2,$3)", [uid(), row.id, event]);
          count++;
        }
      }
      return count;
    });
  }
}
