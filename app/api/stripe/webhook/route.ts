import { NextResponse } from "next/server";
import type Stripe from "stripe";
import { creditStripeSession, stripe } from "@/lib/wallet";
import { finishCardSetup, settleCharge } from "@/lib/auto-topup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// Stripe calls this after a payment. The signature check proves the event came
/// from Stripe, so nobody can credit a wallet by posting here themselves.
export async function POST(req: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !process.env.STRIPE_SECRET_KEY) return NextResponse.json({ error: "not configured" }, { status: 503 });

  const sig = req.headers.get("stripe-signature") ?? "";
  const raw = await req.text();
  let event: Stripe.Event;
  try {
    event = stripe().webhooks.constructEvent(raw, sig, secret);
  } catch {
    return NextResponse.json({ error: "bad signature" }, { status: 400 });
  }

  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.metadata?.purpose === "auto_topup_setup") {
      await finishCardSetup(session.id);
      return NextResponse.json({ received: true });
    }
    if (session.metadata?.purpose !== "wallet_topup") return NextResponse.json({ received: true });
    await creditStripeSession(session);
    // The money is recorded. If saving the card fails here, Stripe sends the
    // event again; crediting it twice is impossible.
    if (session.metadata.autoSetup === "1") await finishCardSetup(session.id);
  }

  // Normally the worker has already recorded this from Stripe's direct answer;
  // this covers a restart in between. Recording twice is impossible.
  if (event.type === "payment_intent.succeeded") {
    const pi = event.data.object as Stripe.PaymentIntent;
    if (pi.metadata?.purpose === "auto_topup" && pi.metadata.chargeId) await settleCharge(pi.metadata.chargeId, pi);
  }

  return NextResponse.json({ received: true });
}
