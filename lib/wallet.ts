import "server-only";
import Stripe from "stripe";
import { prisma } from "@/lib/db";
import { applyTopup } from "@/lib/credits";
import { notifyTeam } from "@/lib/billing-email";
import { usd } from "@/lib/money";

/// Prepaid wallet: clients add USD by card (Stripe Checkout) or by bank
/// transfer against an invoice. Card data never touches this server; Stripe
/// hosts the payment page and tells us about the payment through a signed
/// webhook.
///
/// Server env (all optional; card top-up stays off until both keys are set):
///   STRIPE_SECRET_KEY       restricted key (rk_...) with Checkout Sessions: Write
///   STRIPE_WEBHOOK_SECRET   whsec_... for /api/stripe/webhook
///   WALLET_MIN_USD=50       smallest card top-up
///   WALLET_MAX_USD=5000     largest card top-up (bigger amounts go by invoice)
///   WALLET_PRESETS=100,250,500,1000

export const WALLET_TOPUP_ACTION = "wallet.topup";

function int(name: string, fallback: number): number {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function walletConfig() {
  const min = int("WALLET_MIN_USD", 50);
  const max = Math.max(min, int("WALLET_MAX_USD", 5000));
  const presets = (process.env.WALLET_PRESETS ?? "100,250,500,1000")
    .split(",")
    .map((x) => Number.parseInt(x.trim(), 10))
    .filter((n) => Number.isFinite(n) && n >= min && n <= max);
  return {
    cardEnabled: !!process.env.STRIPE_SECRET_KEY && !!process.env.STRIPE_WEBHOOK_SECRET,
    min,
    max,
    presets: presets.length ? presets : [min],
  };
}

let _stripe: Stripe | null = null;
export function stripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("STRIPE_SECRET_KEY is not set");
  if (!_stripe) {
    // Tests point this at a local stand-in. Never honoured in production, so a
    // stray variable can not redirect real payments.
    const mock = process.env.NODE_ENV !== "production" ? process.env.STRIPE_MOCK_PORT : undefined;
    _stripe = new Stripe(key, {
      maxNetworkRetries: 2,
      timeout: 20000,
      ...(mock ? { host: "127.0.0.1", port: Number(mock), protocol: "http" as const } : {}),
    });
  }
  return _stripe;
}

export async function walletBalanceCents(userId: string): Promise<number> {
  const agg = await prisma.walletTxn.aggregate({ where: { userId }, _sum: { amountCents: true } });
  return agg._sum.amountCents ?? 0;
}

export { usd };

/// Credit a paid Checkout Session exactly once. Safe to call from both the
/// webhook and the success redirect: the unique stripeSessionId makes the
/// second call a no-op.
export async function creditStripeSession(session: Stripe.Checkout.Session): Promise<"credited" | "duplicate" | "skipped"> {
  if (session.payment_status !== "paid") return "skipped";
  const userId = session.metadata?.userId ?? session.client_reference_id ?? "";
  const cents = session.amount_total ?? 0;
  if (!userId || cents <= 0 || (session.currency ?? "usd").toLowerCase() !== "usd") return "skipped";
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true } });
  if (!user) return "skipped";
  const applyKeyId = session.metadata?.keyId || null;
  let txnId: string;
  try {
    const txn = await prisma.walletTxn.create({
      data: {
        userId,
        amountCents: cents,
        kind: "TOPUP",
        source: "stripe",
        stripeSessionId: session.id,
        note: `Card top-up ${typeof session.payment_intent === "string" ? session.payment_intent : ""}`.trim(),
        applyKeyId,
        applyState: applyKeyId ? "WAIT" : null,
      },
    });
    txnId = txn.id;
  } catch (e) {
    if ((e as { code?: string })?.code === "P2002") return "duplicate";
    throw e;
  }
  await prisma.auditLog.create({
    data: { actorId: userId, action: WALLET_TOPUP_ACTION, target: session.id, meta: { cents, source: "stripe" } },
  });
  // Told from here, so it goes out whoever hears of the payment first: the
  // webhook or the client's return page.
  void notifyTeam(
    `[Wallet] ${usd(cents)} card top-up · ${user.email}`,
    `${user.email} added ${usd(cents)} to their wallet by card.\nStripe session: ${session.id}\n\n${
      applyKeyId ? "Request credits are added to their API key automatically." : "It stays in the wallet. Move it onto their API key credits from Admin > Users."
    }`,
  );
  // Turn it into request credits right away. If the key's backend is slow, the
  // billing worker picks it up again within a minute.
  if (applyKeyId) void applyTopup(txnId).catch((e) => console.error("[wallet] apply failed, will retry", e));
  return "credited";
}
