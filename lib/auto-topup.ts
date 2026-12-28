import "server-only";
import Stripe from "stripe";
import type { AutoCharge, AutoTopup } from "@/lib/generated/prisma/client";
import { prisma } from "@/lib/db";
import { creditStripeSession, stripe, walletConfig } from "@/lib/wallet";
import { applyTopup, creditsEnabled, lockWallet, moveToCredits, readCreditKey } from "@/lib/credits";
import { notifyClient, notifyTeam } from "@/lib/billing-email";
import { issueTopupInvoices } from "@/lib/topup-invoice";
import { usd } from "@/lib/money";

/// Automatic top-up: the client saves a card once on Stripe's page and picks a
/// rule ("below 2,000 requests, add $100, never more than $500 a month"). A
/// worker in this process checks the key and charges the card when it runs low.
///
/// What stops a wrong or double charge:
///  - AutoCharge is written first; its id is Stripe's idempotency key.
///  - Nothing is charged while an earlier charge, conversion or credit grant is
///    still open, or within GAP_MS of the last charge.
///  - The client's own monthly limit, and MAX_PER_DAY as a hard stop.
///  - Any declined card switches the rule off until the client turns it on.
///  - A charge interrupted by a restart is looked up at Stripe first, and is
///    only sent if the client still has the rule switched on.
///
/// AUTO_TOPUP=1 turns the feature on (it also needs card payments and
/// CREDIT_AGENT_IPS). Anything else hides it and stops all automatic charges.

const TICK_MS = 60_000;
const GAP_MS = 10 * 60_000;
const MAX_PER_DAY = 5;
const CHARGE_GIVE_UP_MS = 60 * 60_000;
/// Longer than one Stripe call with its retries, so a call is never overtaken.
const RESUME_MS = 90_000;
const GRANT_ALERT_MS = 15 * 60_000;

export function autoTopupEnabled(): boolean {
  return process.env.AUTO_TOPUP === "1" && walletConfig().cardEnabled && creditsEnabled();
}

const monthStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));

export async function chargedThisMonth(userId: string): Promise<number> {
  const agg = await prisma.autoCharge.aggregate({
    where: { userId, status: { in: ["PENDING", "SUCCEEDED"] }, createdAt: { gte: monthStart() } },
    _sum: { amountCents: true },
  });
  return agg._sum.amountCents ?? 0;
}

/// Back from Stripe with a saved card: checked with $0 (mode "setup") or saved
/// together with a first top-up (mode "payment"). Works from the webhook and
/// from the return page; only the session we are waiting for counts, and only
/// once. For a payment, call this after creditStripeSession, so the rule never
/// runs on a balance that misses money just paid.
export async function finishCardSetup(sessionId: string): Promise<boolean> {
  const row = await prisma.autoTopup.findFirst({ where: { setupSessionId: sessionId } });
  if (!row) return false;
  const s = await stripe().checkout.sessions.retrieve(sessionId, { expand: ["setup_intent.payment_method", "payment_intent.payment_method"] });
  if (s.status !== "complete" || s.metadata?.userId !== row.userId) return false;
  const intent = s.mode === "setup" ? s.setup_intent : s.mode === "payment" ? s.payment_intent : null;
  const customer = typeof s.customer === "string" ? s.customer : s.customer?.id;
  if (!intent || typeof intent === "string" || intent.status !== "succeeded" || !customer) return false;
  if (intent.object === "payment_intent" && intent.setup_future_usage !== "off_session") return false;
  const pm = intent.payment_method;
  if (!pm || typeof pm === "string") return false;

  const done = await prisma.autoTopup.updateMany({
    where: { userId: row.userId, setupSessionId: sessionId },
    data: {
      setupSessionId: null,
      enabled: true,
      pausedReason: null,
      stripeCustomerId: customer,
      paymentMethodId: pm.id,
      cardBrand: pm.card?.brand ?? null,
      cardLast4: pm.card?.last4 ?? null,
      lastCheckedAt: null,
    },
  });
  if (done.count !== 1) return false;
  await prisma.auditLog.create({ data: { actorId: row.userId, action: "autotopup.on", target: row.keyId, meta: { card: pm.card?.last4 ?? null } } });
  // The replaced card is no longer needed; forgetting it is best effort.
  if (row.paymentMethodId && row.paymentMethodId !== pm.id) {
    await stripe().paymentMethods.detach(row.paymentMethodId).catch(() => {});
  }
  return true;
}

/// Before a new card page opens: what became of the last one? "saved" means the
/// client did finish it and we just had not heard yet, so they must not be sent
/// to pay again. "clear" means it can no longer be used. Throws when Stripe can
/// not tell, or when it was paid this very moment.
export async function closeCardPage(sessionId: string): Promise<"saved" | "clear"> {
  let s: Stripe.Checkout.Session;
  try {
    s = await stripe().checkout.sessions.retrieve(sessionId);
  } catch (e) {
    if (e instanceof Stripe.errors.StripeInvalidRequestError && e.code === "resource_missing") return "clear";
    throw e;
  }
  if (s.status === "open") {
    await stripe().checkout.sessions.expire(sessionId);
    return "clear";
  }
  if (s.status !== "complete") return "clear";
  if (s.mode === "payment") await creditStripeSession(s); // money first, as everywhere
  return (await finishCardSetup(sessionId)) ? "saved" : "clear";
}

/// Record a successful automatic payment exactly once and turn it into credits.
export async function settleCharge(chargeId: string, pi: Stripe.PaymentIntent): Promise<void> {
  if (pi.status !== "succeeded") return;
  const charge = await prisma.autoCharge.findUnique({ where: { id: chargeId }, include: { user: { select: { email: true } } } });
  if (!charge || pi.metadata?.chargeId !== charge.id || pi.currency !== "usd") return;
  const cents = pi.amount_received;
  if (cents <= 0) return;

  let txnId: string | null = null;
  try {
    txnId = await prisma.$transaction(async (tx) => {
      const txn = await tx.walletTxn.create({
        data: {
          userId: charge.userId,
          amountCents: cents,
          kind: "TOPUP",
          source: "stripe",
          stripeSessionId: pi.id,
          note: `Automatic top-up ${pi.id}`,
          applyKeyId: charge.keyId,
          applyState: "WAIT",
        },
      });
      await tx.autoCharge.update({ where: { id: charge.id }, data: { status: "SUCCEEDED", paymentIntentId: pi.id, error: null } });
      await tx.auditLog.create({ data: { actorId: charge.userId, action: "autotopup.charge", target: pi.id, meta: { cents } } });
      return txn.id;
    });
  } catch (e) {
    if ((e as { code?: string })?.code === "P2002") return; // already recorded
    throw e;
  }
  await applyTopup(txnId).catch((e) => console.error("[auto-topup] apply failed, will retry", e));
  await notifyClient(
    charge.user.email,
    `Automatic top-up: ${usd(cents)} added`,
    `Your API credits were running low, so we charged your saved card ${usd(cents)}. The credits arrive on your API key within a minute.\n\nYou can change the amount, set a different monthly limit or turn this off at any time on the billing page. The invoice is there too.`,
  );
  await notifyTeam(`[Wallet] ${usd(cents)} automatic top-up · ${charge.user.email}`, `${charge.user.email} was topped up automatically by ${usd(cents)}.\nStripe payment: ${pi.id}\n\nCredits are added to their key by the system.`);
}

/// Switch a rule off for a reason the client did not cause, and say so. Never
/// silent: they would find out only when their API stops.
async function pauseRule(rule: AutoTopup, reason: string, detail: string): Promise<void> {
  const own = await prisma.autoTopup.updateMany({ where: { userId: rule.userId, enabled: true, keyId: rule.keyId }, data: { enabled: false, pausedReason: reason } });
  if (own.count !== 1) return;
  const u = await prisma.user.findUnique({ where: { id: rule.userId }, select: { email: true } });
  if (!u) return;
  await notifyClient(u.email, "Automatic top-up is paused", `Automatic top-up is off now: ${reason}\n\nYour card was not charged. You can turn it on again on the billing page, or contact support.`);
  await notifyTeam(`[Wallet] Automatic top-up paused · ${u.email}`, detail);
}

async function failCharge(charge: AutoCharge, reason: string, detail: string): Promise<void> {
  const own = await prisma.autoCharge.updateMany({ where: { id: charge.id, status: "PENDING" }, data: { status: "FAILED", error: detail.slice(0, 200) } });
  if (own.count !== 1) return;
  await prisma.autoTopup.updateMany({ where: { userId: charge.userId }, data: { enabled: false, pausedReason: reason } });
  const u = await prisma.user.findUnique({ where: { id: charge.userId }, select: { email: true } });
  if (!u) return;
  await notifyClient(
    u.email,
    "Automatic top-up is paused",
    `We tried to top up your API credits by ${usd(charge.amountCents)}, but it did not go through: ${reason}\n\nAutomatic top-up is now off, so your card will not be tried again. To keep your API running, add balance or turn automatic top-up back on with a working card.`,
  );
  await notifyTeam(`[Wallet] Automatic top-up FAILED · ${u.email}`, `${usd(charge.amountCents)} for ${u.email} did not go through: ${detail}\nAutomatic top-up is paused for them.`);
}

/// Finish a charge whose outcome we never heard. Stripe is asked first; only if
/// it knows nothing, the rule is still on and it is recent, is it sent (again).
async function resumeCharge(charge: AutoCharge): Promise<void> {
  if (!charge.paymentIntentId) {
    const since = Math.floor(charge.createdAt.getTime() / 1000) - 300;
    const list = await stripe().paymentIntents.list({ customer: charge.customerId, created: { gte: since }, limit: 100 });
    const found = list.data.find((x) => x.metadata?.chargeId === charge.id);
    if (found) return finishCharge(charge, found);
    if (Date.now() - charge.createdAt.getTime() > CHARGE_GIVE_UP_MS) {
      return failCharge(charge, "The payment could not be started.", "Stripe has no payment for this top-up after an hour, so nothing was charged.");
    }
    const rule = await prisma.autoTopup.findUnique({ where: { userId: charge.userId }, include: { user: { select: { status: true } } } });
    if (!autoTopupEnabled() || !rule?.enabled || rule.user.status !== "ACTIVE" || rule.paymentMethodId !== charge.paymentMethodId) {
      await prisma.autoCharge.updateMany({ where: { id: charge.id, status: "PENDING" }, data: { status: "FAILED", error: "Switched off before the payment started" } });
      return;
    }
  }
  await runCharge(charge);
}

async function finishCharge(charge: AutoCharge, pi: Stripe.PaymentIntent): Promise<void> {
  if (pi.status === "succeeded") return settleCharge(charge.id, pi);
  if (pi.status === "processing") {
    await prisma.autoCharge.updateMany({ where: { id: charge.id, status: "PENDING" }, data: { paymentIntentId: pi.id } });
    return;
  }
  if (pi.status !== "canceled") await stripe().paymentIntents.cancel(pi.id).catch(() => {});
  return failCharge(charge, pi.status === "requires_action" ? "Your bank asked for a confirmation that can not be given automatically." : "The saved card was declined.", `Payment ${pi.id} is ${pi.status}`);
}

/// Take one payment. Repeating it is safe: Stripe returns the first result for
/// the same idempotency key instead of charging again.
export async function runCharge(charge: AutoCharge): Promise<void> {
  try {
    const pi = charge.paymentIntentId
      ? await stripe().paymentIntents.retrieve(charge.paymentIntentId)
      : await stripe().paymentIntents.create(
          {
            amount: charge.amountCents,
            currency: "usd",
            customer: charge.customerId,
            payment_method: charge.paymentMethodId,
            allowed_payment_method_types: ["card"],
            off_session: true,
            confirm: true,
            description: "Fastscraping automatic top-up",
            metadata: { purpose: "auto_topup", userId: charge.userId, chargeId: charge.id },
          },
          { idempotencyKey: `auto_topup_${charge.id}` },
        );
    return await finishCharge(charge, pi);
  } catch (e) {
    if (e instanceof Stripe.errors.StripeCardError) {
      const code = e.decline_code ?? e.code ?? "declined";
      const reason =
        e.code === "authentication_required"
          ? "Your bank asked for a confirmation that can not be given automatically."
          : e.code === "expired_card"
            ? "The saved card has expired."
            : "The saved card was declined.";
      return failCharge(charge, reason, `Card error: ${code}`);
    }
    if (e instanceof Stripe.errors.StripeInvalidRequestError || e instanceof Stripe.errors.StripePermissionError || e instanceof Stripe.errors.StripeAuthenticationError) {
      return failCharge(charge, "The payment could not be started. Our team is checking.", `${e.type}: ${e.code ?? ""} ${e.param ?? ""}`.trim());
    }
    console.error("[auto-topup] no answer from Stripe, will retry", (e as Error)?.message);
  }
}

async function checkRule(rule: AutoTopup): Promise<void> {
  const { userId } = rule;
  if (!rule.stripeCustomerId || !rule.paymentMethodId) return;

  const startedAt = new Date();
  // Anything still in flight means the balance we would read is out of date.
  const [openTxn, openGrant, lastCharge] = await Promise.all([
    prisma.walletTxn.count({ where: { userId, applyState: "WAIT" } }),
    prisma.creditGrant.count({ where: { userId, status: "PENDING" } }),
    prisma.autoCharge.findFirst({ where: { userId }, orderBy: { createdAt: "desc" } }),
  ]);
  if (openTxn || openGrant || lastCharge?.status === "PENDING") return;
  if (lastCharge && Date.now() - lastCharge.createdAt.getTime() < GAP_MS) return;

  const link = await prisma.clientService.findFirst({ where: { id: rule.keyId, userId }, include: { service: true } });
  const info = link ? await readCreditKey(link) : ({ state: "none" } as const);
  await prisma.autoTopup.updateMany({ where: { userId }, data: { lastCheckedAt: new Date() } });
  if (info.state === "retry") return;
  if (info.state === "none") {
    return pauseRule(rule, "The API key was removed or can not take credits any more.", "Their API key is gone, rejected, or has no price or quota any more. No card was charged.");
  }
  if (info.key.remaining >= rule.thresholdRequests) return;

  // Money already in the wallet is used before the card.
  const bal = await prisma.walletTxn.aggregate({ where: { userId }, _sum: { amountCents: true } });
  if ((bal._sum.amountCents ?? 0) < 0) {
    // New money would fill the gap instead of becoming credits.
    return pauseRule(rule, "Your wallet needs a check by our team.", `Their wallet balance is ${usd(bal._sum.amountCents ?? 0)}. Correct it from Admin > Users; no card was charged.`);
  }
  if ((bal._sum.amountCents ?? 0) >= rule.amountCents) {
    await moveToCredits({ userId, keyId: rule.keyId, cents: rule.amountCents });
    return;
  }

  const month = monthStart().toISOString().slice(0, 7);
  if ((await chargedThisMonth(userId)) + rule.amountCents > rule.monthlyCapCents) {
    const first = await prisma.autoTopup.updateMany({
      where: { userId, OR: [{ capNotifiedFor: null }, { capNotifiedFor: { not: month } }] },
      data: { capNotifiedFor: month },
    });
    if (first.count) {
      const u = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
      if (u) {
        await notifyClient(u.email, "Monthly top-up limit reached", `Your API credits are low (${info.key.remaining.toLocaleString("en-US")} requests left), but another automatic top-up would pass your monthly limit of ${usd(rule.monthlyCapCents)}.\n\nRaise the limit or add balance to keep your API running.`);
        await notifyTeam(`[Wallet] Monthly auto top-up limit reached · ${u.email}`, `${u.email} has ${info.key.remaining} requests left and reached their own limit of ${usd(rule.monthlyCapCents)}.`);
      }
    }
    return;
  }

  // Hard stop for one day. Say so once, or a busy client would run dry silently.
  const dayAgo = new Date(Date.now() - 24 * 3600_000);
  if ((await prisma.autoCharge.count({ where: { userId, createdAt: { gt: dayAgo } } })) >= MAX_PER_DAY) {
    const day = new Date().toISOString().slice(0, 10);
    const first = await prisma.autoTopup.updateMany({
      where: { userId, OR: [{ capNotifiedFor: null }, { capNotifiedFor: { not: day } }] },
      data: { capNotifiedFor: day },
    });
    if (first.count) {
      const u = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
      if (u) await notifyTeam(`[Wallet] ${MAX_PER_DAY} automatic top-ups in a day · ${u.email}`, `${u.email} used all ${MAX_PER_DAY} automatic top-ups of the last 24 hours and has ${info.key.remaining} requests left. A larger top-up amount would fit them better.`);
    }
    return;
  }

  // Re-read the rule under the lock: the client may have just switched it off.
  const charge = await prisma.$transaction(async (tx) => {
    await lockWallet(tx, userId);
    const now = await tx.autoTopup.findUnique({ where: { userId }, include: { user: { select: { status: true } } } });
    if (!now?.enabled || now.user.status !== "ACTIVE" || !now.stripeCustomerId || !now.paymentMethodId) return null;
    if (now.keyId !== rule.keyId || now.amountCents !== rule.amountCents || now.monthlyCapCents !== rule.monthlyCapCents) return null;
    const recent = await tx.autoCharge.count({
      where: { userId, OR: [{ status: "PENDING" }, { createdAt: { gt: new Date(Date.now() - GAP_MS) } }] },
    });
    const today = await tx.autoCharge.count({ where: { userId, createdAt: { gt: dayAgo } } });
    if (recent > 0 || today >= MAX_PER_DAY) return null;
    // They paid by hand while we were reading the key: look again next time.
    const newTxn = await tx.walletTxn.count({ where: { userId, OR: [{ applyState: "WAIT" }, { createdAt: { gte: startedAt } }] } });
    const newGrant = await tx.creditGrant.count({ where: { userId, OR: [{ status: "PENDING" }, { createdAt: { gte: startedAt } }] } });
    if (newTxn || newGrant) return null;
    return tx.autoCharge.create({
      data: { userId, keyId: now.keyId, amountCents: now.amountCents, customerId: now.stripeCustomerId, paymentMethodId: now.paymentMethodId },
    });
  });
  if (charge) await runCharge(charge);
}

/// A few at a time: one key on a slow backend must not hold up everyone else.
async function each<T>(items: T[], fn: (x: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(8, queue.length) }, async () => {
      for (let x = queue.shift(); x !== undefined; x = queue.shift()) await fn(x);
    }),
  );
}

/// One worker pass. Each step is on its own, so one client's problem never
/// stops the others.
export async function billingTick(): Promise<void> {
  const safe = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      console.error(`[billing-worker] ${what}`, e);
    }
  };

  if (creditsEnabled()) {
    const waiting = await prisma.walletTxn.findMany({ where: { applyState: "WAIT" }, orderBy: { createdAt: "asc" }, take: 50, select: { id: true } });
    await each(waiting, (t) => safe("apply top-up", () => applyTopup(t.id)));

    const stuck = await prisma.creditGrant.findMany({
      where: { status: "PENDING", alertedAt: null, createdAt: { lt: new Date(Date.now() - GRANT_ALERT_MS) } },
      include: { user: { select: { email: true } } },
      take: 20,
    });
    for (const g of stuck) {
      await safe("stuck grant", async () => {
        const own = await prisma.creditGrant.updateMany({ where: { id: g.id, alertedAt: null }, data: { alertedAt: new Date() } });
        if (own.count) await notifyTeam(`[Wallet] Credits are waiting · ${g.user.email}`, `${g.requests.toLocaleString("en-US")} requests for ${g.user.email} have been waiting for more than 15 minutes. The credit collector on the API server may be down (service getpc-credit).`);
      });
    }
  }

  // Charges already started are always finished, even if the feature was just
  // switched off: the money may have moved.
  if (walletConfig().cardEnabled) {
    const open = await prisma.autoCharge.findMany({ where: { status: "PENDING", updatedAt: { lt: new Date(Date.now() - RESUME_MS) } }, take: 50 });
    await each(open, (c) => safe("resume charge", () => resumeCharge(c)));
  }

  if (autoTopupEnabled()) {
    const rules = await prisma.autoTopup.findMany({ where: { enabled: true, user: { status: "ACTIVE" } } });
    await each(rules, (r) => safe("check rule", () => checkRule(r)));
  }

  // Last, and on its own: paperwork never holds up a payment.
  await safe("top-up invoices", () => issueTopupInvoices());
}

const g = globalThis as unknown as { __billingWorker?: boolean };

export function startBillingWorker(): void {
  if (g.__billingWorker) return;
  g.__billingWorker = true;
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      await billingTick();
    } catch (e) {
      console.error("[billing-worker]", e);
    } finally {
      busy = false;
    }
  };
  setInterval(run, Number(process.env.NODE_ENV !== "production" && process.env.BILLING_TICK_MS) || TICK_MS).unref();
  console.log(`[billing-worker] started (credits ${creditsEnabled() ? "on" : "off"}, auto top-up ${autoTopupEnabled() ? "on" : "off"})`);
}
