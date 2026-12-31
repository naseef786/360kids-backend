import { transaction, type Database } from "./database.js";
import { BRAND_LOGO_CID, emailConfig, sendEmail, type EmailMessage } from "./email.js";
import { displayReference } from "./display-reference.js";

type OutboxRow = {
  id: string;
  booking_id: string;
  event: string;
  attempts: number;
};

type BookingSummary = {
  id: string;
  state: string;
  title: string;
  parent_email: string;
  guest_email: string | null;
  response_due_at: string | null;
  payment_due_at: string | null;
  review_due_at: string | null;
  offer_expires_at: string | null;
};

const EVENT_COPY: Record<string, { subject: string; headline: string; body: string }> = {
  "request.submitted": {
    subject: "Booking request received — 360 Kids Activity",
    headline: "Your request has been received",
    body: "No place is reserved yet. The provider will check availability and respond before the deadline.",
  },
  REQUESTED: {
    subject: "Booking request received — 360 Kids Activity",
    headline: "Your request has been received",
    body: "No place is reserved yet. The provider will check availability and respond before the deadline.",
  },
  OFFER_PENDING: {
    subject: "Revised offer available — 360 Kids Activity",
    headline: "You have a revised offer",
    body: "Sign in to review the proposed session and accept or decline before the offer expires.",
  },
  PAYMENT_DUE: {
    subject: "Place held — payment due soon",
    headline: "Your request was accepted",
    body: "Your place is held temporarily and is not yet confirmed. Complete payment instructions before the deadline.",
  },
  PAYMENT_CHECKING: {
    subject: "Payment proof received — under review",
    headline: "We received your payment reference",
    body: "Finance will verify funds before the review deadline. Your booking is not confirmed yet.",
  },
  CONFIRMED: {
    subject: "Booking confirmed — 360 Kids Activity",
    headline: "Your place is confirmed",
    body: "Verified payment has been recorded and your booking is confirmed. Open the app for details.",
  },
  DECLINED: {
    subject: "Booking request declined — 360 Kids Activity",
    headline: "This request could not be accepted",
    body: "No place is reserved. Open 360 Kids Activity to explore similar upcoming sessions.",
  },
  EXPIRED: {
    subject: "Booking request expired — 360 Kids Activity",
    headline: "This booking window expired",
    body: "No place is reserved. You can submit a fresh request or explore similar activities.",
  },
  CANCELLED: {
    subject: "Booking cancelled — 360 Kids Activity",
    headline: "This booking was cancelled",
    body: "No place is reserved. Any eligible refund follows the accepted cancellation policy.",
  },
  "booking.expired": {
    subject: "Booking request expired — 360 Kids Activity",
    headline: "This booking window expired",
    body: "No place is reserved. Open 360 Kids Activity to explore other sessions.",
  },
  "payment.review_expired": {
    subject: "Payment review window ended — 360 Kids Activity",
    headline: "Payment review requires follow-up",
    body: "The booking hold expired before verification completed. Our finance team has logged an exception for review.",
  },
  "booking.request_reminder": {
    subject: "Reminder: booking request awaiting response",
    headline: "Response deadline approaching",
    body: "A booking request deadline is within the next hour. Open 360 Kids Activity for status.",
  },
  "booking.offer_reminder": {
    subject: "Reminder: revised offer expires soon",
    headline: "Offer deadline approaching",
    body: "Your revised offer expires within the next hour. Open the app to accept or decline.",
  },
  "booking.payment_reminder": {
    subject: "Reminder: payment deadline approaching",
    headline: "Payment deadline within the next hour",
    body: "Your held place expires if payment details are not submitted before the deadline.",
  },
  "booking.review_reminder": {
    subject: "Reminder: payment review deadline approaching",
    headline: "Review deadline within the next hour",
    body: "A submitted payment reference is awaiting finance verification before the deadline.",
  },
};

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );
}

/** Builds a PII-safe booking email (zero child names, DOBs, or payment proof details). */
export function buildOutboxEmail(row: OutboxRow, booking: BookingSummary, to: string): EmailMessage {
  const copy = EVENT_COPY[row.event] ?? {
    subject: "Booking status update — 360 Kids Activity",
    headline: "Your booking was updated",
    body: "Sign in to 360 Kids Activity to see the latest status and next step.",
  };
  const ref = displayReference("booking", booking.id);
  const deadline =
    booking.state === "REQUESTED"
      ? booking.response_due_at
      : booking.state === "OFFER_PENDING"
        ? booking.offer_expires_at
        : booking.state === "PAYMENT_DUE"
          ? booking.payment_due_at
          : booking.state === "PAYMENT_CHECKING"
            ? booking.review_due_at
            : null;
  const deadlineLine = deadline
    ? `Current deadline (Dubai time): ${new Intl.DateTimeFormat("en-AE", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Asia/Dubai",
      }).format(new Date(deadline))}`
    : "No action deadline currently active.";
  const text = [
    copy.headline,
    copy.body,
    `Activity: ${booking.title}`,
    `Reference: ${ref}`,
    `Status: ${booking.state}`,
    deadlineLine,
    "360 Kids Activity",
  ].join("\n\n");
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#fffcf8;color:#172b3a;font-family:Arial,sans-serif">
    <div style="max-width:600px;margin:auto;background:#fff;border:1px solid #dfe6e9;border-radius:20px;overflow:hidden">
      <div style="height:9px;background:#f5a300"></div>
      <div style="padding:32px">
        <img src="cid:${BRAND_LOGO_CID}" width="96" height="96" alt="360 Kids Activity" style="display:block;width:96px;height:96px;margin:0 0 20px;border:0">
        <h1 style="margin:0 0 14px;font-size:24px;line-height:1.25">${escapeHtml(copy.headline)}</h1>
        <p style="font-size:15px;line-height:1.6">${escapeHtml(copy.body)}</p>
        <p style="padding:14px 16px;background:#e5f7f6;border-radius:12px;font-size:14px">
          <strong>Activity:</strong> ${escapeHtml(booking.title)}<br>
          <strong>Reference:</strong> ${escapeHtml(ref)}<br>
          <strong>Status:</strong> ${escapeHtml(booking.state)}<br>
          <strong>Deadline:</strong> ${escapeHtml(deadlineLine)}
        </p>
        <p style="font-size:12px;color:#52616b">For child safety, this email never includes child names, dates of birth, or payment receipts.</p>
      </div>
    </div>
  </body></html>`;
  return { to, subject: copy.subject, text, html, brandLogo: true };
}

/**
 * Durable, fail-closed booking outbox email dispatcher.
 * Never alters booking state on delivery failure (D13).
 * Does nothing while EMAIL_DELIVERY_MODE is "disabled".
 */
export async function dispatchOutboxEmails(
  db: Database,
  env: NodeJS.ProcessEnv = process.env,
  deliver: (message: EmailMessage, environment: NodeJS.ProcessEnv) => Promise<"disabled" | "accepted"> = sendEmail,
  limit = 10,
): Promise<number> {
  const config = emailConfig(env);
  if (config.mode === "disabled") return 0;

  const claimed = await transaction(db, async (c) => {
    await c.query(`
      UPDATE app.outbox
      SET status='failed', lease_until=NULL, next_attempt_at=now()
      WHERE status='sending' AND lease_until < now() AND attempts >= 5`);
    const result = await c.query(
      `WITH due AS (
         SELECT id FROM app.outbox
         WHERE (status IN ('pending','retry') AND next_attempt_at <= now())
            OR (status='sending' AND lease_until < now() AND attempts < 5)
         ORDER BY next_attempt_at, id
         FOR UPDATE SKIP LOCKED LIMIT $1
       )
       UPDATE app.outbox o
       SET status='sending', attempts=attempts+1, lease_until=now()+interval '2 minutes'
       FROM due WHERE o.id=due.id
       RETURNING o.id, o.booking_id, o.event, o.attempts`,
      [limit],
    );
    return result.rows as OutboxRow[];
  });

  for (const row of claimed) {
    const conn = await db.connect();
    let booking: BookingSummary | undefined;
    try {
      booking = (
        await conn.query(
          `SELECT b.id, b.state, COALESCE(b.snapshot->>'title','Activity') AS title,
                  p.email AS parent_email, g.contact_email AS guest_email,
                  b.response_due_at, b.payment_due_at, b.review_due_at,
                  (b.offer->>'expiresAt') AS offer_expires_at
           FROM app.bookings b
           JOIN app.profiles p ON p.id=b.parent_id
           LEFT JOIN app.guest_bookings g ON g.booking_id=b.id
           WHERE b.id=$1`,
          [row.booking_id],
        )
      ).rows[0] as BookingSummary | undefined;
    } finally {
      conn.release();
    }

    const recipient = booking?.guest_email?.trim() || booking?.parent_email?.trim() || "";
    const deliverable =
      booking &&
      recipient &&
      !recipient.endsWith(".invalid") &&
      !recipient.startsWith("guest+");

    if (!deliverable || !booking) {
      await transaction(db, async (c) => {
        await c.query(
          `UPDATE app.outbox SET status='skipped', lease_until=NULL
           WHERE id=$1 AND status='sending' AND attempts=$2`,
          [row.id, row.attempts],
        );
      });
      continue;
    }

    let accepted = false;
    try {
      accepted = (await deliver(buildOutboxEmail(row, booking, recipient), env)) === "accepted";
    } catch {
      /* Never log recipient addresses or SMTP credentials. */
    }
    const delaySeconds = Math.min(3600, 60 * 2 ** Math.min(row.attempts - 1, 5));
    await transaction(db, async (c) => {
      await c.query(
        `UPDATE app.outbox
         SET status=CASE WHEN $3::boolean THEN 'sent'
                         WHEN attempts >= 5 THEN 'failed'
                         ELSE 'retry' END,
             sent_at=CASE WHEN $3::boolean THEN now() ELSE sent_at END,
             next_attempt_at=CASE WHEN $3::boolean OR attempts >= 5 THEN next_attempt_at
                                  ELSE now()+($4::int * interval '1 second') END,
             lease_until=NULL
         WHERE id=$1 AND status='sending' AND attempts=$2`,
        [row.id, row.attempts, accepted, delaySeconds],
      );
    });
  }
  return claimed.length;
}
