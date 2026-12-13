import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { Platform, fail, type Actor } from "./platform.js";
import { FinanceService } from "./finance.js";
import { paginationSchema } from "./pagination.js";
import { dubaiDate } from "./eligibility.js";
import { NotificationService } from "./notifications.js";
import { StripeCheckout } from "./stripe-checkout.js";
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
  const paging = (query: unknown) => paginationSchema.strict().parse(query);
  const notifications = new NotificationService(p.db);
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
  r.get("/providers/:id/branches", async (q,s) =>
    s.json(await p.branches(actor(s),uuid.parse(q.params.id),paging(q.query))));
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
  r.post("/providers", async (q, s) =>
    s.status(201).json(
      await p.apply(
        actor(s),
        z
          .object({
            name: text,
            description: z.string().trim().min(10).max(4000),
          })
          .parse(q.body),
      ),
    ),
  );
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
    const b = z
      .object({
        providerId: uuid,
        branchId: uuid.optional(),
        title: text,
        description: z.string().min(10).max(8000),
        category: text,
        area: text,
        minAge: z.number().int().min(0).max(18),
        maxAge: z.number().int().min(0).max(18),
        priceFils: z.number().int().positive().max(10000000),
        policy: z.string().min(10).max(8000),
        published: z.boolean(),
        startsAt: z.string().datetime(),
        cutoffAt: z.string().datetime(),
        capacity: z.number().int().min(1).max(10000),
      })
      .refine(
        (b) =>
          b.maxAge >= b.minAge &&
          Date.parse(b.cutoffAt) < Date.parse(b.startsAt) &&
          Date.parse(b.cutoffAt) > Date.now(),
      )
      .parse(q.body);
    s.status(201).json(await p.createActivity(actor(s), b));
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
    const b = z
      .object({
        rows: z.array(z.object({ phone: text, name: text })).max(1000),
        source: text,
        commit: z.boolean().default(false),
      })
      .parse(q.body);
    s.json(await p.importContacts(actor(s), b.rows, b.source, b.commit));
  });
  r.post("/admin/contacts/:id/suppress", async (q, s) =>
    s.json(await p.suppress(actor(s), uuid.parse(q.params.id))),
  );
  r.post("/admin/campaigns", async (q, s) =>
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
    ),
  );
  return r;
}
