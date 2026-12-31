import { randomUUID } from "node:crypto";
import { transaction, type Connection, type Database } from "./database.js";
import { dubaiDate } from "./eligibility.js";
import { requireCapability, requireStepUp } from "./permissions.js";
import { fail, type Actor } from "./platform.js";

const uid = () => randomUUID();

export function computeAllocationBreakdown(
  grossFils: number,
  commissionBps: number,
  taxBps: number,
) {
  const commissionFils = Math.round((grossFils * commissionBps) / 10000);
  const taxFils = Math.round((commissionFils * taxBps) / 10000);
  const netProviderFils = grossFils - commissionFils - taxFils;
  return { grossFils, commissionFils, taxFils, netProviderFils };
}

export function vettedPaymentLink(rawUrl: string, allowedHosts: string[]): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    fail(422, "Invalid payment link URL.");
  }
  if (parsed.protocol !== "https:")
    fail(422, "Payment links must use HTTPS.");
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.map((h) => h.toLowerCase()).includes(host))
    fail(422, "Payment link hostname is not in the vetted merchant allowlist.");
  return parsed.toString();
}

export function configuredCompanyHolidays(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.COMPANY_HOLIDAYS?.trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s));
}

export function thirdBusinessDay1700Dubai(
  issuedAt: Date = new Date(),
  holidays: string[] = [],
): Date {
  const holidaySet = new Set(holidays);
  const [y, m, d] = dubaiDate(issuedAt).split("-").map(Number);
  const cursor = new Date(Date.UTC(y, m - 1, d, 13, 0, 0)); // 17:00 Asia/Dubai = 13:00 UTC
  let businessDays = 0;
  while (businessDays < 3) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const day = cursor.getUTCDay();
    const iso = cursor.toISOString().slice(0, 10);
    if (day !== 0 && day !== 6 && !holidaySet.has(iso)) {
      businessDays++;
    }
  }
  return cursor;
}

export function addCalendarMonths(from: Date, months: number): Date {
  const year = from.getUTCFullYear();
  const month = from.getUTCMonth() + months;
  const targetYear = year + Math.floor(month / 12);
  const targetMonth = ((month % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const day = Math.min(from.getUTCDate(), maxDay);
  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      day,
      from.getUTCHours(),
      from.getUTCMinutes(),
      from.getUTCSeconds(),
      from.getUTCMilliseconds(),
    ),
  );
}

export class FinanceService {
  constructor(private readonly db: Database) {}

  private async audit(
    c: Connection,
    a: Actor,
    subject: string,
    action: string,
    details: Record<string, unknown> = {},
  ) {
    await c.query(
      "INSERT INTO app.audit(id,actor_id,subject_id,action,details) VALUES($1,$2,$3,$4,$5)",
      [uid(), a.id, subject, action, JSON.stringify(details)],
    );
  }

  async setProviderTerms(
    a: Actor,
    providerId: string,
    b: { commissionBps: number; taxBps: number },
  ) {
    return transaction(this.db, async (c) => {
      await requireCapability(c, a.id, "payments.verify");
      requireStepUp(a);
      const updated = (
        await c.query(
          "UPDATE app.providers SET commission_bps=$2,tax_bps=$3 WHERE id=$1 RETURNING id,commission_bps,tax_bps",
          [providerId, b.commissionBps, b.taxBps],
        )
      ).rows[0];
      if (!updated) fail(404, "Provider not found.");
      await this.audit(c, a, providerId, "provider.terms_updated", {
        ...b,
        capability: "payments.verify",
      });
      return updated;
    });
  }

  async prepareSettlementBatch(a: Actor, batchDate: string) {
    return transaction(this.db, async (c) => {
      await requireCapability(c, a.id, "payments.verify");
      requireStepUp(a);
      const rows = (
        await c.query(
          `SELECT b.id AS booking_id, b.provider_id, b.amount_fils, p.commission_bps, p.tax_bps
           FROM app.bookings b
           JOIN app.providers p ON p.id=b.provider_id
           WHERE b.state='CONFIRMED'
             AND NOT EXISTS(SELECT 1 FROM app.refunds r WHERE r.booking_id=b.id)
             AND NOT EXISTS(SELECT 1 FROM app.ledger_entries l WHERE l.booking_id=b.id AND l.entry_type='settlement')
           FOR UPDATE OF b SKIP LOCKED`,
        )
      ).rows;
      const batchId = uid();
      let totalFils = 0;
      const entries: Array<{ bookingId: string; providerId: string; netFils: number }> = [];
      for (const r of rows) {
        if (r.commission_bps === null || r.tax_bps === null) {
          fail(409, "Provider commission and tax terms must be configured before settlement.");
        }
        const { netProviderFils } = computeAllocationBreakdown(
          r.amount_fils,
          r.commission_bps,
          r.tax_bps,
        );
        totalFils += netProviderFils;
        entries.push({ bookingId: r.booking_id, providerId: r.provider_id, netFils: netProviderFils });
      }
      await c.query(
        "INSERT INTO app.settlement_batches(id,batch_date,status,total_fils,created_by) VALUES($1,$2,'prepared',$3,$4)",
        [batchId, batchDate, totalFils, a.id],
      );
      for (const e of entries) {
        await c.query(
          `INSERT INTO app.ledger_entries(id,booking_id,provider_id,settlement_batch_id,entry_type,amount_fils,created_by)
           VALUES($1,$2,$3,$4,'settlement',$5,$6)`,
          [uid(), e.bookingId, e.providerId, batchId, e.netFils, a.id],
        );
      }
      await this.audit(c, a, batchId, "settlement.prepared", {
        batchDate,
        totalFils,
        bookingsCount: entries.length,
        capability: "payments.verify",
      });
      return { id: batchId, status: "prepared", totalFils, count: entries.length };
    });
  }

  async executeSettlementBatch(a: Actor, batchId: string, executionReference: string) {
    return transaction(this.db, async (c) => {
      await requireCapability(c, a.id, "payments.verify");
      requireStepUp(a);
      const batch = (
        await c.query("SELECT * FROM app.settlement_batches WHERE id=$1 FOR UPDATE", [batchId])
      ).rows[0];
      if (!batch || batch.status !== "prepared")
        fail(409, "Settlement batch is missing or not in prepared state.");
      await c.query(
        `UPDATE app.settlement_batches
         SET status='executed',execution_reference=$2,executed_by=$3,executed_at=now()
         WHERE id=$1`,
        [batchId, executionReference, a.id],
      );
      await this.audit(c, a, batchId, "settlement.executed", {
        executionReference,
        totalFils: batch.total_fils,
        capability: "payments.verify",
      });
      return { id: batchId, status: "executed", executionReference };
    });
  }

  async listPublishedPlans() {
    const conn = await this.db.connect();
    try {
      const rows = (
        await conn.query(
          `SELECT id, code, name, version, annual_price_fils, tax_bps, promotion_slots, published, created_at
           FROM app.subscription_plans
           WHERE published=true
             AND annual_price_fils IS NOT NULL
             AND tax_bps IS NOT NULL
             AND promotion_slots IS NOT NULL
           ORDER BY annual_price_fils ASC, code ASC`,
        )
      ).rows;
      return rows.map((row) => {
        const annualPriceFils = Number(row.annual_price_fils);
        const taxBps = Number(row.tax_bps);
        const taxFils = Math.round((annualPriceFils * taxBps) / 10000);
        return {
          ...row,
          annual_price_fils: annualPriceFils,
          tax_bps: taxBps,
          tax_fils: taxFils,
          total_fils: annualPriceFils + taxFils,
          promotion_slots: Number(row.promotion_slots),
          term_months: 12,
        };
      });
    } finally {
      conn.release();
    }
  }

  async upsertSubscriptionPlan(
    a: Actor,
    b: {
      code: "discover" | "spotlight" | "signature";
      name: string;
      annualPriceFils?: number;
      taxBps?: number;
      promotionSlots?: number;
      published?: boolean;
    },
  ) {
    return transaction(this.db, async (c) => {
      await requireCapability(c, a.id, "payments.verify");
      requireStepUp(a);
      if (
        b.published &&
        (b.annualPriceFils === undefined ||
          b.taxBps === undefined ||
          b.promotionSlots === undefined)
      ) {
        fail(422, "Annual price, tax treatment, and promotion slot limit are required before publishing a plan.");
      }
      const id = uid();
      const row = (
        await c.query(
          `INSERT INTO app.subscription_plans(id,code,name,annual_price_fils,tax_bps,promotion_slots,published)
           VALUES($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT(code) DO UPDATE SET
             name=EXCLUDED.name,
             annual_price_fils=EXCLUDED.annual_price_fils,
             tax_bps=EXCLUDED.tax_bps,
             promotion_slots=EXCLUDED.promotion_slots,
             published=EXCLUDED.published,
             version=app.subscription_plans.version+1
           RETURNING *`,
          [
            id,
            b.code,
            b.name,
            b.annualPriceFils ?? null,
            b.taxBps ?? null,
            b.promotionSlots ?? null,
            b.published ?? false,
          ],
        )
      ).rows[0];
      await this.audit(c, a, row.id, "subscription_plan.saved", {
        code: b.code,
        published: row.published,
        capability: "payments.verify",
      });
      return row;
    });
  }

  async issueSubscriptionInvoice(a: Actor, providerId: string, planId: string) {
    return transaction(this.db, async (c) => {
      await requireCapability(c, a.id, "payments.verify");
      requireStepUp(a);
      const provider = (
        await c.query("SELECT id,status FROM app.providers WHERE id=$1", [providerId])
      ).rows[0];
      if (!provider || provider.status !== "approved")
        fail(409, "Provider must be approved before issuing a subscription invoice.");
      const plan = (
        await c.query("SELECT * FROM app.subscription_plans WHERE id=$1", [planId])
      ).rows[0];
      if (
        !plan ||
        !plan.published ||
        plan.annual_price_fils === null ||
        plan.tax_bps === null ||
        plan.promotion_slots === null
      ) {
        fail(409, "Subscription plan must be published with price, tax, and slot configuration.");
      }
      const annualPriceFils = Number(plan.annual_price_fils);
      const taxBps = Number(plan.tax_bps);
      const taxFils = Math.round((annualPriceFils * taxBps) / 10000);
      const amountFils = annualPriceFils + taxFils;
      const planSnapshot = {
        id: plan.id,
        code: plan.code,
        name: plan.name,
        version: Number(plan.version),
        annualPriceFils,
        taxBps,
        taxFils,
        totalFils: amountFils,
        promotionSlots: Number(plan.promotion_slots),
        termMonths: 12,
        capturedAt: new Date().toISOString(),
      };
      const dueAt = thirdBusinessDay1700Dubai(new Date(), configuredCompanyHolidays());
      const id = uid();
      await c.query(
        `INSERT INTO app.subscription_invoices(id,provider_id,plan_id,amount_fils,due_at,status,plan_snapshot)
         VALUES($1,$2,$3,$4,$5,'pending',$6)`,
        [id, providerId, planId, amountFils, dueAt, JSON.stringify(planSnapshot)],
      );
      await this.audit(c, a, id, "subscription_invoice.issued", {
        providerId,
        planId,
        planVersion: planSnapshot.version,
        amountFils,
        dueAt: dueAt.toISOString(),
        capability: "payments.verify",
      });
      return {
        id,
        providerId,
        planId,
        amountFils,
        planSnapshot,
        dueAt: dueAt.toISOString(),
        status: "pending",
      };
    });
  }

  async verifySubscriptionInvoice(a: Actor, invoiceId: string, reference: string) {
    return transaction(this.db, async (c) => {
      await requireCapability(c, a.id, "payments.verify");
      requireStepUp(a);
      const inv = (
        await c.query("SELECT * FROM app.subscription_invoices WHERE id=$1 FOR UPDATE", [invoiceId])
      ).rows[0];
      if (!inv || inv.status !== "pending")
        fail(409, "Subscription invoice is missing or not pending.");
      const plan = (
        await c.query("SELECT code FROM app.subscription_plans WHERE id=$1", [inv.plan_id])
      ).rows[0];
      const existingSub = (
        await c.query("SELECT expires_at FROM app.subscriptions WHERE provider_id=$1 FOR UPDATE", [
          inv.provider_id,
        ])
      ).rows[0];
      const now = new Date();
      const base =
        existingSub && new Date(existingSub.expires_at) > now
          ? new Date(existingSub.expires_at)
          : now;
      const expiresAt = addCalendarMonths(base, 12);
      await c.query(
        `UPDATE app.subscription_invoices
         SET status='paid',payment_reference=$2,verified_by=$3,verified_at=now()
         WHERE id=$1`,
        [invoiceId, reference, a.id],
      );
      await c.query(
        `INSERT INTO app.subscriptions(provider_id,plan,expires_at,reference)
         VALUES($1,$2,$3,$4)
         ON CONFLICT(provider_id) DO UPDATE SET
           plan=EXCLUDED.plan,
           expires_at=EXCLUDED.expires_at,
           reference=EXCLUDED.reference`,
        [inv.provider_id, plan.code, expiresAt, reference],
      );
      await this.audit(c, a, invoiceId, "subscription_invoice.verified", {
        providerId: inv.provider_id,
        plan: plan.code,
        expiresAt: expiresAt.toISOString(),
        reference,
        capability: "payments.verify",
      });
      return {
        id: invoiceId,
        status: "paid",
        plan: plan.code,
        expiresAt: expiresAt.toISOString(),
      };
    });
  }
}
