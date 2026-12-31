import { transaction, type Database } from "./database.js";

export type FcmConfig =
  | { mode: "disabled" }
  | { mode: "fcm"; projectId: string; accessToken: string };

export function fcmConfig(env: NodeJS.ProcessEnv = process.env): FcmConfig {
  const mode = env.FCM_DELIVERY_MODE || "disabled";
  if (mode !== "disabled" && mode !== "fcm") {
    throw new Error("Invalid FCM delivery mode.");
  }
  if (mode === "disabled") return { mode: "disabled" };
  const projectId = env.FCM_PROJECT_ID?.trim();
  const accessToken = env.FCM_ACCESS_TOKEN?.trim();
  if (!projectId || !/^[a-z0-9-]+$/i.test(projectId) || !accessToken) {
    throw new Error("FCM delivery requires FCM_PROJECT_ID and FCM_ACCESS_TOKEN.");
  }
  return { mode: "fcm", projectId, accessToken };
}

export interface PushPayload {
  token: string;
  title: string;
  body: string;
  data: Record<string, string>;
}

const PUSH_COPY: Record<string, { title: string; body: string }> = {
  "request.submitted": { title: "Request received", body: "No place is reserved yet. Open to track status." },
  REQUESTED: { title: "Request received", body: "No place is reserved yet. Open to track status." },
  OFFER_PENDING: { title: "Revised offer received", body: "Review and respond before the offer expires." },
  PAYMENT_DUE: { title: "Place held — payment due", body: "Complete payment before the deadline to confirm." },
  PAYMENT_CHECKING: { title: "Payment proof received", body: "Awaiting finance verification." },
  CONFIRMED: { title: "Booking confirmed", body: "Open 360 Kids Activity for your booking details." },
  DECLINED: { title: "Request declined", body: "Open to explore similar upcoming sessions." },
  EXPIRED: { title: "Request expired", body: "Open to explore other available activities." },
  CANCELLED: { title: "Booking cancelled", body: "Open 360 Kids Activity for status details." },
  "booking.expired": { title: "Request expired", body: "Open to explore other available activities." },
  "payment.review_expired": { title: "Payment review update", body: "Open 360 Kids Activity for details." },
  "booking.request_reminder": { title: "Deadline approaching", body: "A booking request deadline is within 1 hour." },
  "booking.offer_reminder": { title: "Offer expires soon", body: "Respond to your revised offer within 1 hour." },
  "booking.payment_reminder": { title: "Payment due soon", body: "Submit payment details within 1 hour." },
  "booking.review_reminder": { title: "Review deadline soon", body: "Payment verification deadline is within 1 hour." },
};

async function defaultFcmSend(
  payload: PushPayload,
  config: Extract<FcmConfig, { mode: "fcm" }>,
  fetcher: typeof fetch = fetch,
): Promise<"sent" | "unregistered" | "failed"> {
  try {
    const res = await fetcher(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/messages:send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: {
            token: payload.token,
            notification: { title: payload.title, body: payload.body },
            data: payload.data,
          },
        }),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (res.ok) return "sent";
    const text = await res.text().catch(() => "");
    if (res.status === 404 || text.includes("UNREGISTERED")) return "unregistered";
    return "failed";
  } catch {
    return "failed";
  }
}

/**
 * Durable, fail-closed FCM HTTP v1 dispatcher for Flutter push notifications (D25).
 * Payloads contain zero child names, DOBs, or payment details.
 * Does nothing while FCM_DELIVERY_MODE is "disabled".
 */
export async function dispatchOutboxPush(
  db: Database,
  env: NodeJS.ProcessEnv = process.env,
  send: (
    payload: PushPayload,
    config: Extract<FcmConfig, { mode: "fcm" }>,
  ) => Promise<"sent" | "unregistered" | "failed"> = (p, c) => defaultFcmSend(p, c),
  limit = 10,
): Promise<number> {
  const cfg = fcmConfig(env);
  if (cfg.mode === "disabled") return 0;

  const claimed = await transaction(db, async (c) => {
    await c.query(`
      UPDATE app.outbox
      SET push_status='failed', push_lease_until=NULL
      WHERE push_status='sending' AND push_lease_until < now() AND push_attempts >= 5`);
    const rows = (
      await c.query(
        `WITH due AS (
           SELECT id FROM app.outbox
           WHERE (push_status IN ('pending','retry') AND push_next_attempt_at <= now())
              OR (push_status='sending' AND push_lease_until < now() AND push_attempts < 5)
           ORDER BY push_next_attempt_at, id
           FOR UPDATE SKIP LOCKED LIMIT $1
         )
         UPDATE app.outbox o
         SET push_status='sending', push_attempts=push_attempts+1, push_lease_until=now()+interval '2 minutes'
         FROM due WHERE o.id=due.id
         RETURNING o.id, o.booking_id, o.event, o.push_attempts`,
        [limit],
      )
    ).rows;
    return rows as Array<{ id: string; booking_id: string; event: string; push_attempts: number }>;
  });

  for (const row of claimed) {
    const conn = await db.connect();
    let tokens: string[] = [];
    try {
      const res = await conn.query(
        `SELECT t.token
         FROM app.bookings b
         JOIN app.push_tokens t ON t.user_id=b.parent_id AND t.active=true
         WHERE b.id=$1`,
        [row.booking_id],
      );
      tokens = res.rows.map((r) => String(r.token));
    } finally {
      conn.release();
    }

    if (!tokens.length) {
      await transaction(db, async (c) => {
        await c.query(
          `UPDATE app.outbox SET push_status='skipped', push_lease_until=NULL
           WHERE id=$1 AND push_status='sending' AND push_attempts=$2`,
          [row.id, row.push_attempts],
        );
      });
      continue;
    }

    const copy = PUSH_COPY[row.event] ?? {
      title: "Booking update",
      body: "Open 360 Kids Activity to check your booking status.",
    };
    let sentAny = false;
    const unregisteredTokens: string[] = [];
    for (const token of tokens) {
      const outcome = await send(
        {
          token,
          title: copy.title,
          body: copy.body,
          data: { bookingId: row.booking_id, event: row.event },
        },
        cfg,
      );
      if (outcome === "sent") sentAny = true;
      else if (outcome === "unregistered") unregisteredTokens.push(token);
    }

    const delaySeconds = Math.min(3600, 60 * 2 ** Math.min(row.push_attempts - 1, 5));
    await transaction(db, async (c) => {
      if (unregisteredTokens.length) {
        await c.query(
          "UPDATE app.push_tokens SET active=false, updated_at=now() WHERE token=ANY($1::text[])",
          [unregisteredTokens],
        );
      }
      await c.query(
        `UPDATE app.outbox
         SET push_status=CASE WHEN $3::boolean THEN 'sent'
                              WHEN $5::boolean THEN 'skipped'
                              WHEN push_attempts >= 5 THEN 'failed'
                              ELSE 'retry' END,
             push_sent_at=CASE WHEN $3::boolean THEN now() ELSE push_sent_at END,
             push_next_attempt_at=CASE WHEN $3::boolean OR $5::boolean OR push_attempts >= 5
                                       THEN push_next_attempt_at
                                       ELSE now()+($4::int * interval '1 second') END,
             push_lease_until=NULL
         WHERE id=$1 AND push_status='sending' AND push_attempts=$2`,
        [
          row.id,
          row.push_attempts,
          sentAny,
          delaySeconds,
          !sentAny && unregisteredTokens.length === tokens.length,
        ],
      );
    });
  }
  return claimed.length;
}
