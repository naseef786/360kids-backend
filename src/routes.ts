import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { Platform, fail, type Actor } from "./platform.js";
import { FinanceService } from "./finance.js";
import { paginationSchema } from "./pagination.js";
import { dubaiDate } from "./eligibility.js";
import { NotificationService } from "./notifications.js";
import { StripeCheckout } from "./stripe-checkout.js";
import {
  alternativesForBooking,
  getPreferences,
  recommendActivities,
  recordRecommendationEvent,
  registerPushToken,
  unregisterPushToken,
  updatePreferences,
} from "./recommendations.js";
const uuid = z.string().uuid();
const text = z.string().trim().min(1).max(200);
const optionalFilter = z
  .string()
  .trim()
  .max(100)
  .optional()
  .transform((value) => value || undefined);
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (s) =>
      !Number.isNaN(Date.parse(s)) &&
      new Date(s).toISOString().slice(0, 10) === s &&
      s <= dubaiDate(),
    "Invalid birth date",
  );
const childProfile = z
  .object({
    firstName: text,
    surname: text,
    birthDate: date,
    area: text,
  })
  .strict();
export type Authenticator = (
  token: string,
) => Promise<{ id: string; email: string; assuranceLevel?: "aal1" | "aal2"; emailVerified?: boolean }>;
export const authenticate: Authenticator = async (token) => {
  const origin = process.env.SUPABASE_URL,
    key = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!origin || !key) fail(503, "Supabase authentication is not configured.");
  let response: Response;
  try {
    response = await fetch(`${origin.replace(/\/$/, "")}/auth/v1/user`, {
      headers: { apikey: key, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    fail(503, "Authentication service is temporarily unavailable.");
  }
  if (response.status === 401 || response.status === 403)
    fail(401, "Please sign in again.");
  if (!response.ok)
    fail(503, "Authentication service is temporarily unavailable.");
  try {
    const user = z
      .object({
        id: uuid,
        email: z.string().email(),
        email_confirmed_at: z.string().min(1).nullable().optional(),
      })
      .parse(await response.json());
    // The exact bearer token was validated by Supabase above. Never accept AAL
    // from request JSON/headers or decode an unverified token to authorize access.
    let assuranceLevel: "aal1" | "aal2" = "aal1";
    try {
      const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
      if (claims.sub === user.id && claims.aal === "aal2") assuranceLevel = "aal2";
    } catch { /* Missing/legacy assurance fails closed for privileged actions. */ }
    return {
      id: user.id,
      email: user.email,
      assuranceLevel,
      emailVerified: Boolean(user.email_confirmed_at),
    };
  } catch {
    fail(503, "Authentication service returned an invalid response.");
  }
};
export function routes(p: Platform, auth: Authenticator = authenticate, checkout = new StripeCheckout(p.db)) {
  const finance = new FinanceService(p.db);
  const r = Router();
  // Catalogue responses may include the signed-in family's saved state.
  r.use((_q,s,next) => { s.setHeader("Cache-Control","private, no-store"); next(); });
  const catalogueActor = async (authorization?: string): Promise<Actor> => {
    if(!authorization) return {id:"",role:"public"};
    const token = authorization.match(/^Bearer (.+)$/)?.[1];
    if(!token) fail(401,"Sign in to continue.");
    const user = await auth(token);
    return p.me(user.id,user.email);
  };
  const slug = z.enum(["about","contact","faq","terms","privacy","collections","theme"]);
  r.get("/content/:slug", async(q,s) => s.json(await p.content(slug.parse(q.params.slug))));
  r.get("/subscription-plans", async (_q, s) =>
    s.json({ items: await finance.listPublishedPlans() }),
  );
  r.post("/contact", async(q,s) => {
    const body=z.object({
      name:z.string().trim().min(2).max(120),
      email:z.email().max(254),
      topic:z.enum(["general","booking","provider","account"]),
      message:z.string().trim().min(10).max(4000),
      website:z.string().max(200).default(""),
    }).strict().parse(q.body);
    const key=uuid.parse(q.headers["idempotency-key"]);
    if(body.website) { s.status(202).json({received:true}); return; }
    const {website:_website,...input}=body;
    s.status(201).json(await p.createContact(input,key));
  });
  const guestEmail = z.string().trim().toLowerCase().pipe(z.email().max(254));
  r.post("/guest-bookings", async (q, s) => {
    const body = z.object({
      contactName: z.string().trim().min(2).max(120),
      contactEmail: guestEmail,
      activityId: uuid,
      sessionId: uuid,
      activityVersion: z.number().int().positive(),
      participants: z.array(z.object({ firstName: text, birthDate: date }).strict()).min(1).max(10)
        .refine((items) => new Set(items.map((item) => `${item.firstName.toLowerCase()}\n${item.birthDate}`)).size === items.length,
          "Enter each participant once."),
      policyAccepted: z.literal(true),
    }).strict().parse(q.body);
    const key = z.string().min(16).max(128).parse(q.headers["idempotency-key"]);
    s.status(201).json(await p.requestAsGuest(key, body));
  });
  r.post("/guest-bookings/track", async (q, s) => {
    const input = z.object({ bookingId: z.string().trim().pipe(uuid), contactEmail: guestEmail })
      .strict().parse(q.body);
    s.json(await p.trackGuestBooking(input.bookingId, input.contactEmail));
  });
  r.get("/activities", async (q, s) => {
    const filters = paginationSchema
      .extend({
        q: optionalFilter,
        category: optionalFilter,
        area: optionalFilter,
        age: z.preprocess(
          (value) => (value === "" ? undefined : value),
          z.coerce.number().int().min(0).max(18).optional(),
        ),
      })
      .strict()
      .parse(q.query);
    s.json(
      await p.list("activities", await catalogueActor(q.headers.authorization), filters, filters),
    );
  });
  r.get("/recommendations", async (q, s) => {
    const parseAge = z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.coerce.number().int().min(0).max(18).optional(),
    );
    const filters = z
      .object({
        category: optionalFilter,
        area: optionalFilter,
        ageMin: parseAge,
        ageMax: parseAge,
        excludeActivityId: z.preprocess(
          (value) => (value === "" ? undefined : value),
          uuid.optional(),
        ),
        limit: z.preprocess(
          (value) => (value === "" ? undefined : value),
          z.coerce.number().int().min(1).max(12).optional(),
        ),
      })
      .strict()
      .parse(q.query);
    s.json(
      await recommendActivities(
        p.db,
        filters,
        await catalogueActor(q.headers.authorization),
      ),
    );
  });
  r.post("/recommendations/events", async (q, s) => {
    const body = z
      .object({
        trigger: z.enum([
          "empty_search",
          "declined_booking",
          "expired_booking",
          "cancelled_by_provider",
        ]),
        eventType: z.enum(["impression", "click", "booking_created"]),
        activityId: uuid.optional(),
        position: z.number().int().min(0).max(50).optional(),
        relaxedFilters: z.array(z.enum(["area", "category"])).max(2).optional(),
      })
      .strict()
      .parse(q.body);
    s.status(201).json(await recordRecommendationEvent(p.db, body));
  });
  r.get("/activities/:id", async (q, s) =>
    s.json(await p.activity(uuid.parse(q.params.id), await catalogueActor(q.headers.authorization))),
  );
  r.get("/activities/:id/sessions", async (q, s) =>
    s.json(
      await p.list(
        "sessions",
        { id: "", role: "public" },
        paginationSchema.strict().parse(q.query),
        { activityId: uuid.parse(q.params.id) },
      ),
    ),
  );
  r.get("/activities/:id/reviews", async (q, s) =>
    s.json(
      await p.list(
        "activity-reviews",
        { id: "", role: "public" },
        paginationSchema.strict().parse(q.query),
        { activityId: uuid.parse(q.params.id) },
      ),
    ),
  );
  const secure: RequestHandler = async (q, s, next) => {
    try {
      const token = q.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      if (!token) fail(401, "Sign in to continue.");
      const u = await auth(token);
      s.locals.actor = {
        ...await p.me(u.id, u.email),
        assuranceLevel:u.assuranceLevel ?? "aal1",
        emailVerified:u.emailVerified === true,
      };
      next();
    } catch (e) {
      next(e);
    }
  };
  r.use((_q, s, next) => {
    s.setHeader("Cache-Control", "no-store");
    next();
  });
  r.use(secure);
  const actor = (s: { locals: Record<string, any> }) => s.locals.actor as Actor;
  const key = (q: { headers: Record<string, unknown> }) =>
    z.string().min(8).max(128).parse(q.headers["idempotency-key"]);
  r.get("/me", (_q, s) => {
    s.json(s.locals.actor);
  });
  r.post("/me/deletion-request", async (_q, s) => {
    s.status(202).json(await p.requestDeletion(actor(s)));
  });
  const paging = (query: unknown) => paginationSchema.strict().parse(query);
  const notifications = new NotificationService(p.db);
  r.get("/preferences", async (_q, s) =>
    s.json(await getPreferences(p.db, actor(s))),
  );
  r.put("/preferences", async (q, s) => {
    const body = z
      .object({
        preferredArea: z.string().trim().max(100).nullable().optional(),
        preferredCategories: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
        emailRecommendationsOptIn: z.boolean().optional(),
        pushRecommendationsOptIn: z.boolean().optional(),
      })
      .strict()
      .parse(q.body);
    s.json(await updatePreferences(p.db, actor(s), body));
  });
  r.post("/push-tokens", async (q, s) => {
    const body = z
      .object({
        token: z.string().trim().min(10).max(256),
        platform: z.enum(["ios", "android"]),
      })
      .strict()
      .parse(q.body);
    s.status(201).json(await registerPushToken(p.db, actor(s), body.token, body.platform));
  });
  r.delete("/push-tokens", async (q, s) => {
    const body = z
      .object({ token: z.string().trim().min(10).max(256) })
      .strict()
      .parse(q.body);
    s.json(await unregisterPushToken(p.db, actor(s), body.token));
  });
  r.get("/notifications", async(q,s) => s.json(await notifications.list(actor(s),paging(q.query))));
  r.post("/notifications/read", async(q,s) => {
    const body = z.union([
      z.object({all:z.literal(true)}).strict(),
      z.object({ids:z.array(uuid).min(1).max(100)}).strict(),
    ]).parse(q.body);
    s.json(await notifications.markRead(actor(s),'all' in body ? null : body.ids));
  });
  r.get("/support", async(q,s) => {
    const query = paginationSchema.extend({status:z.enum(["open","in_progress","resolved"]).optional()}).strict().parse(q.query);
    s.json(await p.support(actor(s),query,query.status));
  });
  r.get("/admin/contact-submissions", async(q,s) => {
    const query=paginationSchema.extend({status:z.enum(["open","in_progress","resolved"]).optional()}).strict().parse(q.query);
    s.json(await p.contactSubmissions(actor(s),query,query.status));
  });
  r.put("/admin/contact-submissions/:id", async(q,s) => {
    const body=z.object({status:z.enum(["open","in_progress","resolved"])}).strict().parse(q.body);
    s.json(await p.updateContact(actor(s),uuid.parse(q.params.id),body.status));
  });
  r.post("/support", async(q,s) => {
    const body = z.object({topic:text,message:z.string().trim().min(10).max(4000)}).strict().parse(q.body);
    s.status(201).json(await p.createSupport(actor(s),body.topic,body.message));
  });
  r.put("/support/:id", async(q,s) => {
    const body = z.object({status:z.enum(["open","in_progress","resolved"]),reply:z.string().trim().min(1).max(4000)}).strict().parse(q.body);
    s.json(await p.replySupport(actor(s),uuid.parse(q.params.id),body.status,body.reply));
  });
  r.get("/manage/content/:slug", async(q,s) => {
    await p.require(actor(s),"content.manage");
    s.json(await p.content(slug.parse(q.params.slug),actor(s)));
  });
  r.put("/manage/content/:slug", async(q,s) => {
    const body = z.object({title:text,body:z.string().trim().min(1).max(12000),published:z.boolean(),version:z.number().int().nonnegative()}).strict().parse(q.body);
    s.json(await p.saveContent(actor(s),slug.parse(q.params.slug),body));
  });
  r.get("/children", async (q, s) =>
    s.json(await p.list("children", actor(s), paging(q.query))),
  );
  r.get("/saved", async (q, s) =>
    s.json(await p.list("saved", actor(s), paging(q.query))),
  );
  r.put("/saved/:id", async (q, s) =>
    s.json(
      await p.save(
        actor(s),
        uuid.parse(q.params.id),
        z.object({ saved: z.boolean() }).strict().parse(q.body).saved,
      ),
    ),
  );
  r.get("/managed-activities", async (q, s) =>
    s.json(await p.list("managed-activities", actor(s), paging(q.query))),
  );
  r.put("/activities/:id/publication", async (q, s) =>
    s.json(
      await p.publishActivity(
        actor(s),
        uuid.parse(q.params.id),
        z.object({ published: z.boolean() }).strict().parse(q.body).published,
      ),
    ),
  );
  r.put("/activities/:id", async (q, s) => {
    const body = z
      .object({
        title: text,
        description: z.string().trim().min(10).max(8000),
        category: text,
        area: text,
        minAge: z.number().int().min(0).max(18),
        maxAge: z.number().int().min(0).max(18),
        priceFils: z.number().int().positive().max(10000000),
        policy: z.string().trim().min(10).max(8000),
      })
      .strict()
      .refine((b) => b.maxAge >= b.minAge)
      .parse(q.body);
    s.json(await p.updateActivity(actor(s), uuid.parse(q.params.id), body));
  });
  r.post("/activities/:id/sessions", async (q, s) => {
    const body = z
      .object({
        startsAt: z.string().datetime(),
        cutoffAt: z.string().datetime(),
        capacity: z.number().int().min(1).max(10000),
      })
      .strict()
      .refine(
        (b) =>
          Date.parse(b.cutoffAt) > Date.now() &&
          Date.parse(b.startsAt) > Date.parse(b.cutoffAt),
      )
      .parse(q.body);
    s.status(201).json(
      await p.addSession(actor(s), uuid.parse(q.params.id), body),
    );
  });
  r.post("/admin/corrections/:id/review", async (q, s) => {
    const body = z
      .object({
        status: z.enum(["resolved", "rejected"]),
        reason: z.string().trim().min(1).max(2000),
      })
      .strict()
      .parse(q.body);
    s.json(
      await p.reviewCorrection(
        actor(s),
        uuid.parse(q.params.id),
        body.status,
        body.reason,
      ),
    );
  });
  r.post("/children", async (q, s) => {
    const b = childProfile.parse(q.body);
    s.status(201).json(await p.addChild(actor(s), b));
  });
  r.put("/children/:id", async (q, s) =>
    s.json(
      await p.updateChild(
        actor(s),
        uuid.parse(q.params.id),
        childProfile.parse(q.body),
      ),
    ),
  );
  r.get("/bookings", async (q, s) => {
    const query = paginationSchema
      .extend({
        scope: z.enum(["all", "parent", "partner"]).default("all"),
        sort: z.enum(["recent", "due"]).default("recent"),
        state: z
          .enum([
            "REQUESTED",
            "OFFER_PENDING",
            "PAYMENT_DUE",
            "PAYMENT_CHECKING",
            "CONFIRMED",
            "DECLINED",
            "EXPIRED",
            "CANCELLED",
          ])
          .optional(),
      })
      .strict()
      .parse(q.query);
    s.json(await p.list("bookings", actor(s), query, query));
  });
  r.get("/bookings/:id", async (q, s) =>
    s.json(await p.booking(actor(s), uuid.parse(q.params.id))),
  );
  r.get("/bookings/:id/alternatives", async (q, s) => {
    const query = z
      .object({
        limit: z.preprocess(
          (value) => (value === "" ? undefined : value),
          z.coerce.number().int().min(1).max(12).optional(),
        ),
      })
      .strict()
      .parse(q.query);
    s.json(
      await alternativesForBooking(
        p.db,
        actor(s),
        uuid.parse(q.params.id),
        query.limit,
      ),
    );
  });
  r.post("/bookings/:id/stripe-test/checkout", async(q,s) => {
    z.object({}).strict().parse(q.body);
    s.json(await checkout.start(actor(s),uuid.parse(q.params.id)));
  });
  r.post("/bookings/:id/stripe-test/reconcile", async(q,s) => {
    z.object({}).strict().parse(q.body);
    s.json(await checkout.reconcile(actor(s),uuid.parse(q.params.id)));
  });
  r.post("/bookings/basket", async (q, s) => {
    if (!s.locals.actor.emailVerified)
      fail(403, "Verify your email before requesting a place.");
    const item = z.object({
      clientKey: z.string().trim().min(1).max(80),
      sessionId: uuid,
      activityVersion: z.number().int().positive(),
      childIds: z
        .array(uuid)
        .min(1)
        .max(10)
        .refine((x) => new Set(x).size === x.length),
      policyAccepted: z.literal(true),
    });
    const b = z
      .object({
        items: z
          .array(item)
          .min(1)
          .max(10)
          .refine((x) => new Set(x.map((i) => i.clientKey)).size === x.length),
      })
      .parse(q.body);
    s.status(207).json(await p.basket(actor(s), key(q), b.items));
  });
  r.post("/bookings", async (q, s) => {
    if (!s.locals.actor.emailVerified)
      fail(403, "Verify your email before requesting a place.");
    const b = z
      .object({
        sessionId: uuid,
        activityVersion: z.number().int().positive(),
        childIds: z
          .array(uuid)
          .min(1)
          .max(10)
          .refine((x) => new Set(x).size === x.length),
        policyAccepted: z.literal(true),
      })
      .parse(q.body);
    s.status(201).json(await p.request(actor(s), key(q), b));
  });
  r.post("/bookings/:id/actions", async (q, s) => {
    const b = z
      .object({
        action: z.enum([
          "accept",
          "edit-request",
          "offer",
          "accept-offer",
          "reject-offer",
          "decline",
          "proof",
          "verify",
          "cancel",
        ]),
        version: z.number().int().positive(),
        listingVersion: z.number().int().positive().optional(),
        unitPriceFils: z.number().int().nonnegative().optional(),
        agreedPolicy: z.string().max(10000).optional(),
        policyAccepted: z.literal(true).optional(),
        reason: z.string().trim().min(1).max(2000).optional(),
        amountFils: z.number().int().positive().max(100000000).optional(),
        reference: z.string().trim().min(3).max(200).optional(),
        sessionId: uuid.optional(),
        childIds: z
          .array(uuid)
          .min(1)
          .max(10)
          .refine((x) => new Set(x).size === x.length)
          .optional(),
      })
      .parse(q.body);
    s.json(await p.act(actor(s), key(q), uuid.parse(q.params.id), b));
  });
  r.get("/providers", async (q, s) => {
    const query = paginationSchema
      .extend({
        status: z
          .enum(["pending", "approved", "rejected", "suspended"])
          .optional(),
        owned: z
          .enum(["true", "false"])
          .optional()
          .transform((value) => value === "true"),
      })
      .strict()
      .parse(q.query);
    s.json(await p.list("providers", actor(s), query, query));
  });
  r.get("/providers/:id/members", async (q, s) =>
    s.json(
      await p.list("members", actor(s), paging(q.query), {
        providerId: uuid.parse(q.params.id),
      }),
    ),
  );
  r.post("/providers/:id/members", async (q, s) => {
    const body = z
      .object({ userId: uuid, role: z.literal("staff"), active: z.boolean() })
      .strict()
      .parse(q.body);
    s.json(
      await p.setMember(
        actor(s),
        uuid.parse(q.params.id),
        body.userId,
        body.active,
      ),
    );
  });
  r.get("/providers/:id/branches", async (q,s) => {
    const query = paginationSchema.extend({ eligible: z.enum(["listing"]).optional() }).strict().parse(q.query);
    s.json(await p.branches(actor(s), uuid.parse(q.params.id), query, query.eligible === "listing"));
  });
  r.post("/providers/:id/branches", async (q,s) => {
    const body = z.object({name:text}).strict().parse(q.body);
    s.status(201).json(await p.createBranch(actor(s),uuid.parse(q.params.id),body.name));
  });
  r.put("/providers/:id/branches/:branchId/roles", async (q,s) => {
    const body = z.object({
      userId: uuid,
      role: z.enum(["branch_manager","booking_staff","content_staff"]),
      active: z.boolean(),
    }).strict().parse(q.body);
    s.json(await p.setBranchRole(actor(s),uuid.parse(q.params.id),uuid.parse(q.params.branchId),
      body.userId,body.role,body.active));
  });
  r.get("/providers/:id/branches/:branchId/roles", async (q,s) =>
    s.json(await p.branchRoles(actor(s),uuid.parse(q.params.id),uuid.parse(q.params.branchId),paging(q.query))));
  r.put("/providers/:id/bookings/:bookingId/assignments", async (q,s) => {
    const body = z.object({userId:uuid,assigned:z.boolean()}).strict().parse(q.body);
    s.json(await p.setBookingAssignment(actor(s),uuid.parse(q.params.id),uuid.parse(q.params.bookingId),
      body.userId,body.assigned));
  });
  r.get("/providers/:id/bookings/:bookingId/assignments", async (q,s) =>
    s.json(await p.bookingAssignments(actor(s),uuid.parse(q.params.id),uuid.parse(q.params.bookingId),paging(q.query))));
  r.post("/providers", async (q, s) => {
    const rawKey = q.headers["idempotency-key"];
    const idemKey = typeof rawKey === "string" ? z.string().min(16).max(128).parse(rawKey) : undefined;
    const websiteSchema = z
      .string()
      .trim()
      .max(300)
      .refine((value) => {
        try {
          const parsed = new URL(value);
          return parsed.protocol === "https:" || parsed.protocol === "http:";
        } catch {
          return false;
        }
      }, "Website must be a valid http:// or https:// URL.");
    const b = z
      .object({
        name: text,
        description: z.string().trim().min(10).max(4000),
        legalName: text.optional(),
        tradeLicenseNumber: z.string().trim().min(2).max(100).optional(),
        businessEmail: z.string().trim().toLowerCase().pipe(z.email().max(254)).optional(),
        businessPhone: z.string().trim().min(6).max(40).optional(),
        websiteUrl: websiteSchema.optional(),
        area: z.string().trim().min(2).max(120).optional(),
        address: z.string().trim().min(5).max(400).optional(),
        contactName: z.string().trim().min(2).max(120).optional(),
        categories: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
        selectedPlanId: uuid.optional(),
        selectedPlanVersion: z.number().int().positive().optional(),
        termsAccepted: z.boolean().optional(),
      })
      .strict()
      .parse(q.body);
    s.status(201).json(
      await p.apply(
        actor(s),
        { ...b, requirePlanIfPublished: true },
        idemKey,
      ),
    );
  });
  r.post("/providers/:id/review", async (q, s) => {
    const b = z
      .object({
        status: z.enum(["approved", "rejected", "suspended"]),
        reason: z.string().trim().min(1).max(2000).optional(),
      })
      .parse(q.body);
    s.json(
      await p.approve(actor(s), uuid.parse(q.params.id), b.status, b.reason),
    );
  });
  r.post("/activities", async (q, s) => {
    const rawKey = q.headers["idempotency-key"];
    const key = typeof rawKey === "string" ? uuid.parse(rawKey) : undefined;
    const b = z
      .object({
        providerId: uuid,
        branchId: uuid.optional(),
        title: z.string().trim().min(1, "Activity title is required.").max(200, "Activity title must be 200 characters or fewer."),
        description: z.string().trim().min(10, "Description must be at least 10 characters.").max(8000, "Description must be 8,000 characters or fewer."),
        category: z.string().trim().min(1, "Category is required.").max(200),
        area: z.string().trim().min(1, "Area is required.").max(200),
        minAge: z.number().int().min(0, "Minimum age must be 0 or higher.").max(18, "Minimum age must be 18 or lower."),
        maxAge: z.number().int().min(0, "Maximum age must be 0 or higher.").max(18, "Maximum age must be 18 or lower."),
        priceFils: z.number().int().positive("Price per child must be greater than AED 0.").max(10000000, "Price per child exceeds the maximum allowed."),
        policy: z.string().trim().min(10, "Cancellation policy must be at least 10 characters.").max(8000, "Cancellation policy must be 8,000 characters or fewer."),
        published: z.boolean(),
        startsAt: z.string().datetime({ message: "Session start time must be a valid date and time." }),
        cutoffAt: z.string().datetime({ message: "Request cutoff must be a valid date and time." }),
        capacity: z.number().int().min(1, "Places available must be at least 1.").max(10000, "Places available must be 10,000 or fewer."),
      })
      .superRefine((val, ctx) => {
        if (val.maxAge < val.minAge) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["maxAge"],
            message: "Maximum age must be at least the minimum age.",
          });
        }
        const cutoffMs = Date.parse(val.cutoffAt);
        const startsMs = Date.parse(val.startsAt);
        if (cutoffMs <= Date.now()) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["cutoffAt"],
            message: "Request cutoff must be in the future.",
          });
        }
        if (cutoffMs >= startsMs) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["cutoffAt"],
            message: "Request cutoff must be earlier than the session start time.",
          });
        }
      })
      .parse(q.body);
    s.status(201).json(await p.createActivity(actor(s), b, key));
  });
  r.post("/bookings/:id/review", async (q, s) => {
    const b = z
      .object({
        rating: z.number().int().min(1).max(5),
        comment: z.string().trim().min(5).max(1000),
      })
      .strict()
      .parse(q.body);
    s.status(201).json(await p.submitReview(actor(s), uuid.parse(q.params.id), b));
  });
  r.post("/admin/payment-exceptions/:id/resolve", async (q, s) => {
    const b = z
      .object({
        outcome: z.enum(["refund_required", "matched_other", "no_funds_received"]),
        reference: z.string().trim().min(2).max(200).optional(),
        notes: z.string().trim().min(3).max(1000),
      })
      .strict()
      .parse(q.body);
    s.json(await p.resolvePaymentException(actor(s), uuid.parse(q.params.id), b));
  });
  r.post("/admin/reviews/:id/moderate", async (q, s) => {
    const b = z
      .object({
        status: z.enum(["approved", "rejected"]),
        reason: z.string().trim().min(3).max(1000),
      })
      .strict()
      .parse(q.body);
    s.json(await p.moderateReview(actor(s), uuid.parse(q.params.id), b));
  });
  r.post("/admin/refunds/:id/complete", async (q, s) => {
    const b = z
      .object({ reference: z.string().trim().min(5).max(500) })
      .parse(q.body);
    s.json(
      await p.completeRefund(actor(s), uuid.parse(q.params.id), b.reference),
    );
  });
  r.put("/admin/providers/:id/terms", async (q, s) => {
    const b = z
      .object({
        commissionBps: z.number().int().min(0).max(10000),
        taxBps: z.number().int().min(0).max(10000),
      })
      .strict()
      .parse(q.body);
    s.json(await finance.setProviderTerms(actor(s), uuid.parse(q.params.id), b));
  });
  r.post("/admin/settlements/prepare", async (q, s) => {
    const b = z
      .object({ batchDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })
      .strict()
      .parse(q.body);
    s.status(201).json(await finance.prepareSettlementBatch(actor(s), b.batchDate));
  });
  r.post("/admin/settlements/:id/execute", async (q, s) => {
    const b = z
      .object({ executionReference: z.string().trim().min(3).max(200) })
      .strict()
      .parse(q.body);
    s.json(
      await finance.executeSettlementBatch(
        actor(s),
        uuid.parse(q.params.id),
        b.executionReference,
      ),
    );
  });
  r.put("/admin/subscription-plans", async (q, s) => {
    const b = z
      .object({
        code: z.enum(["discover", "spotlight", "signature"]),
        name: z.string().trim().min(1).max(120),
        annualPriceFils: z.number().int().positive().optional(),
        taxBps: z.number().int().min(0).max(10000).optional(),
        promotionSlots: z.number().int().min(0).optional(),
        published: z.boolean().optional(),
      })
      .strict()
      .parse(q.body);
    s.json(await finance.upsertSubscriptionPlan(actor(s), b));
  });
  r.post("/admin/subscription-invoices", async (q, s) => {
    const b = z
      .object({ providerId: uuid, planId: uuid })
      .strict()
      .parse(q.body);
    s.status(201).json(
      await finance.issueSubscriptionInvoice(actor(s), b.providerId, b.planId),
    );
  });
  r.post("/admin/subscription-invoices/:id/verify", async (q, s) => {
    const b = z
      .object({ reference: z.string().trim().min(3).max(200) })
      .strict()
      .parse(q.body);
    s.json(
      await finance.verifySubscriptionInvoice(
        actor(s),
        uuid.parse(q.params.id),
        b.reference,
      ),
    );
  });
  r.post("/activities/:id/corrections", async (q, s) => {
    const b = z
      .object({ message: z.string().trim().min(10).max(4000) })
      .parse(q.body);
    s.status(201).json(
      await p.correction(actor(s), uuid.parse(q.params.id), b.message),
    );
  });
  r.get("/admin/operations", async (_q, s) =>
    s.json(await p.operations(actor(s))),
  );
  r.get("/admin/lists/:resource", async (q, s) => {
    const resource = z
      .enum([
        "audit",
        "refunds",
        "settlements",
        "payment-exceptions",
        "contacts",
        "campaigns",
        "subscriptions",
        "subscription-plans",
        "subscription-invoices",
        "reviews",
        "corrections",
      ])
      .parse(q.params.resource);
    s.json(await p.list(resource, actor(s), paging(q.query)));
  });
  r.post("/admin/contacts/import", async (q, s) => {
    if (process.env.WHATSAPP_CAMPAIGNS_ENABLED !== "true")
      fail(403, "Bulk contact import is disabled for Phase 1.");
    const b = z
      .object({
        rows: z.array(z.object({ phone: text, name: text })).max(1000),
        source: text,
        commit: z.boolean().default(false),
      })
      .parse(q.body);
    s.json(await p.importContacts(actor(s), b.rows, b.source, b.commit));
  });
  r.post("/admin/contacts/:id/suppress", async (q, s) => {
    if (process.env.WHATSAPP_CAMPAIGNS_ENABLED !== "true")
      fail(403, "Contact suppression is disabled for Phase 1.");
    s.json(await p.suppress(actor(s), uuid.parse(q.params.id)));
  });
  r.post("/admin/campaigns", async (q, s) => {
    if (process.env.WHATSAPP_CAMPAIGNS_ENABLED !== "true")
      fail(403, "WhatsApp campaigns are disabled for Phase 1.");
    s.status(201).json(
      await p.campaign(
        actor(s),
        z
          .object({
            name: text,
            template: text,
            language: z.string().min(2).max(20),
          })
          .parse(q.body),
      ),
    );
  });
  return r;
}
