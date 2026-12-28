import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/session";
import { creditKeysForUser, moveToCredits } from "@/lib/credits";
import { walletBalanceCents } from "@/lib/wallet";
import { autoTopupEnabled, chargedThisMonth } from "@/lib/auto-topup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// What the billing page needs to turn money into credits: the client's keys
/// that have a price, and their automatic top-up rule.
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ ok: false, error: "Please sign in again." }, { status: 401 });
  const [keys, rule, spent, open] = await Promise.all([
    creditKeysForUser(user.id),
    prisma.autoTopup.findUnique({ where: { userId: user.id } }),
    chargedThisMonth(user.id),
    prisma.creditGrant.count({ where: { userId: user.id, status: "PENDING" } }),
  ]);
  return NextResponse.json({
    ok: true,
    keys,
    pending: open > 0,
    auto: {
      available: autoTopupEnabled(),
      spentCents: spent,
      rule: rule
        ? {
            enabled: rule.enabled,
            keyId: rule.keyId,
            threshold: rule.thresholdRequests,
            amountUsd: rule.amountCents / 100,
            monthlyCapUsd: rule.monthlyCapCents / 100,
            card: rule.paymentMethodId ? { brand: rule.cardBrand, last4: rule.cardLast4 } : null,
            pausedReason: rule.pausedReason,
          }
        : null,
    },
  });
}

/// Move the wallet balance onto a key as request credits.
export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ ok: false, error: "Please sign in again." }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  const keyId = typeof body?.keyId === "string" ? body.keyId : "";
  const cents = await walletBalanceCents(user.id);
  if (!keyId || cents <= 0) return NextResponse.json({ ok: false, error: "There is no balance to move." }, { status: 400 });

  const r = await moveToCredits({ userId: user.id, keyId, cents, actorId: user.id });
  if (r.state === "moved") return NextResponse.json({ ok: true, requests: r.requests });
  return NextResponse.json(
    {
      ok: false,
      error:
        r.state === "retry"
          ? "The API is not answering right now. Try again in a minute."
          : r.state === "none"
            ? "This key can not take credits automatically. Contact support and we will add them."
            : "Your balance just changed. Refresh the page and try again.",
    },
    { status: 409 },
  );
}
