import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/session";
import { stripe, walletConfig } from "@/lib/wallet";
import { readCreditKey, requestsFor } from "@/lib/credits";
import { autoTopupEnabled, closeCardPage } from "@/lib/auto-topup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SITE = process.env.SITE_URL ?? "https://www.fastscraping.com";
const MAX_MONTHLY_USD = 50_000;
const MIN_THRESHOLD = 100;

const fail = (error: string, status = 400) => NextResponse.json({ ok: false, error }, { status });

/// Save the rule and switch it on. Without a saved card (or to replace it) the
/// client first goes to Stripe's page; the rule turns on when they come back.
///
/// Two ways to save a card. By default Stripe checks it with a $0 request. Some
/// banks refuse that even after the client confirmed it, yet accept a normal
/// payment from the same card. For them `payFirst` takes the first top-up on
/// Stripe's page and saves the card with it.
export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) return fail("Please sign in again.", 401);
  if (!autoTopupEnabled()) return fail("Automatic top-up is not available yet.", 409);

  const cfg = walletConfig();
  const body = await req.json().catch(() => ({}));
  const keyId = typeof body?.keyId === "string" ? body.keyId : "";
  const amount = Math.round(Number(body?.amountUsd));
  const threshold = Math.round(Number(body?.threshold));
  const cap = Math.round(Number(body?.monthlyCapUsd));

  if (body?.consent !== true) return fail("Tick the box to allow automatic charges.");
  if (!Number.isFinite(amount) || amount < cfg.min || amount > cfg.max) {
    return fail(`Choose an amount between $${cfg.min} and $${cfg.max.toLocaleString("en-US")}.`);
  }
  if (!Number.isFinite(cap) || cap < amount || cap > MAX_MONTHLY_USD) {
    return fail(`The monthly limit must be between $${amount.toLocaleString("en-US")} and $${MAX_MONTHLY_USD.toLocaleString("en-US")}.`);
  }
  const link = await prisma.clientService.findFirst({ where: { id: keyId, userId: user.id }, include: { service: true } });
  if (!link) return fail("Choose an API key.");
  const info = await readCreditKey(link);
  if (info.state === "retry") return fail("The API is not answering right now. Try again in a minute.", 409);
  if (info.state === "none") return fail("This key can not be topped up automatically. Contact support.", 409);
  const bought = requestsFor(amount * 100, info.key.per1000);
  if (!Number.isFinite(threshold) || threshold < MIN_THRESHOLD || threshold > bought) {
    return fail(`Choose a low-credit level between ${MIN_THRESHOLD} and ${bought.toLocaleString("en-US")} requests.`);
  }

  // Each card setup opens a Stripe page; ten an hour is plenty.
  const recent = await prisma.auditLog.count({
    where: { actorId: user.id, action: "autotopup.save", createdAt: { gt: new Date(Date.now() - 3600_000) } },
  });
  if (recent >= 10) return fail("Too many attempts. Try again in an hour or contact support.", 429);

  let old = await prisma.autoTopup.findUnique({ where: { userId: user.id } });
  let justSaved = false;
  if (old?.setupSessionId) {
    try {
      justSaved = (await closeCardPage(old.setupSessionId)) === "saved";
    } catch (e) {
      console.error("[auto-topup] last card page is unclear", (e as Error)?.message);
      return fail("Your last card page is still being processed. Refresh this page in a minute.", 409);
    }
    if (justSaved) old = await prisma.autoTopup.findUnique({ where: { userId: user.id } });
  }
  const needCard = !old?.paymentMethodId || !old.stripeCustomerId || (body?.changeCard === true && !justSaved);

  // Never while a rule is running: it could charge the old card at the same time.
  const payFirst = needCard && body?.payFirst === true && !old?.enabled;

  let url: string | null = null;
  let setupSessionId: string | null = null;
  if (needCard) {
    const base = {
      allowed_payment_method_types: ["card" as const],
      ...(old?.stripeCustomerId ? { customer: old.stripeCustomerId } : { customer_creation: "always" as const, customer_email: user.email }),
      client_reference_id: user.id,
      cancel_url: `${SITE}/dashboard/billing?auto=cancelled`,
    };
    try {
      const s = payFirst
        ? await stripe().checkout.sessions.create({
            ...base,
            mode: "payment",
            metadata: { userId: user.id, purpose: "wallet_topup", keyId: link.id, autoSetup: "1" },
            payment_intent_data: {
              setup_future_usage: "off_session",
              metadata: { userId: user.id, purpose: "wallet_topup" },
              description: "Fastscraping wallet top-up",
            },
            line_items: [
              {
                quantity: 1,
                price_data: {
                  currency: "usd",
                  unit_amount: amount * 100,
                  product_data: { name: "Fastscraping wallet balance", description: "First top-up. The card is saved for automatic top-ups." },
                },
              },
            ],
            success_url: `${SITE}/dashboard/billing?topup=success&session_id={CHECKOUT_SESSION_ID}`,
          })
        : await stripe().checkout.sessions.create({
            ...base,
            mode: "setup",
            currency: "usd",
            metadata: { userId: user.id, purpose: "auto_topup_setup" },
            success_url: `${SITE}/dashboard/billing?auto=saved&session_id={CHECKOUT_SESSION_ID}`,
          });
      url = s.url;
      setupSessionId = s.id;
    } catch (e) {
      console.error("[auto-topup] setup session failed", (e as Error)?.message);
      return fail("Could not open the card page. Try again or contact support.", 502);
    }
  }

  const data = {
    keyId: link.id,
    thresholdRequests: threshold,
    amountCents: amount * 100,
    monthlyCapCents: cap * 100,
    consentAt: new Date(),
    setupSessionId,
    capNotifiedFor: null,
    // With a card on file it is on now; otherwise finishCardSetup turns it on.
    // Replacing a card leaves a running rule running on the old one until then.
    enabled: needCard ? Boolean(old?.enabled && old.paymentMethodId) : true,
    ...(needCard ? {} : { pausedReason: null }),
  };
  await prisma.autoTopup.upsert({ where: { userId: user.id }, create: { userId: user.id, ...data }, update: data });
  await prisma.auditLog.create({
    data: { actorId: user.id, action: "autotopup.save", target: link.id, meta: { amountUsd: amount, threshold, monthlyCapUsd: cap, consent: true, needCard, payFirst } },
  });
  return NextResponse.json({ ok: true, url });
}

/// Switch it off. `?card=1` also forgets the saved card.
export async function DELETE(req: Request) {
  const user = await getCurrentUser();
  if (!user) return fail("Please sign in again.", 401);
  const old = await prisma.autoTopup.findUnique({ where: { userId: user.id } });
  if (!old) return NextResponse.json({ ok: true });
  const forget = new URL(req.url).searchParams.get("card") === "1";
  await prisma.autoTopup.update({
    where: { userId: user.id },
    data: { enabled: false, setupSessionId: null, pausedReason: null, ...(forget ? { paymentMethodId: null, cardBrand: null, cardLast4: null } : {}) },
  });
  if (forget && old.paymentMethodId) {
    await stripe().paymentMethods.detach(old.paymentMethodId).catch((e) => console.error("[auto-topup] detach failed", (e as Error)?.message));
  }
  await prisma.auditLog.create({ data: { actorId: user.id, action: forget ? "autotopup.card_removed" : "autotopup.off", target: old.keyId } });
  return NextResponse.json({ ok: true });
}
