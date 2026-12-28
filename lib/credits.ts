import "server-only";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@/lib/generated/prisma/client";
import { prisma } from "@/lib/db";
import { decryptSecret, maskSecret } from "@/lib/crypto";
import { fetchServiceUsage } from "@/lib/services/usage";
import { notifyClient, notifyTeam } from "@/lib/billing-email";
import { usd } from "@/lib/money";

/// Wallet money -> request credits.
///
/// The price per 1,000 lives on the API key at its backend, next to its quota,
/// so this file never decides a price: it asks. A key without a price stays
/// manual, exactly as before.
///
/// Moving money is one database transaction (wallet entry + CreditGrant). The
/// key's backend then collects the grant from /api/internal/credit-grants,
/// raises the quota once, and confirms. Nothing here holds a backend admin
/// credential. The confirmation carries HMAC(API key, grant id): only the real
/// backend and this site know the client's key, so nobody else can settle one.

/// Conversion needs the backend's collector to be allowed in; until its address
/// is configured everything stays manual.
export function creditsEnabled(): boolean {
  return creditAgentIps().length > 0;
}

export function creditAgentIps(): string[] {
  return (process.env.CREDIT_AGENT_IPS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
}

export type CreditKey = {
  id: string;
  label: string;
  service: string;
  mask: string;
  per1000: number;
  /// What the backend still lets this key do (its own quota counter).
  remaining: number;
};

/// Services whose API server runs the credit collector. A key anywhere else can
/// show a price too, but nobody would add the credits.
const CREDIT_SERVICES = new Set(["shopee-pdp-compose-get-pc"]);

type LinkWithService = Prisma.ClientServiceGetPayload<{ include: { service: true } }>;

export function requestsFor(cents: number, per1000: number): number {
  return per1000 > 0 ? Math.floor((cents * 10) / per1000 + 1e-6) : 0;
}

/// Ask the backend about one key. "none" = this key cannot take credits by
/// itself (no price, no quota, or switched off); "retry" = no usable answer now.
export async function readCreditKey(
  link: LinkWithService,
): Promise<{ state: "ok"; key: CreditKey; apiKey: string } | { state: "none" } | { state: "retry" }> {
  if (link.status !== "ACTIVE" || !CREDIT_SERVICES.has(link.service.slug)) return { state: "none" };
  if (link.service.status !== "ACTIVE") return { state: "retry" }; // paused by us, not by the client
  let apiKey: string;
  try {
    apiKey = decryptSecret(link.apiKeyEnc);
  } catch {
    return { state: "none" };
  }
  const r = await fetchServiceUsage(link.service, apiKey, 1);
  if (!r.ok) return { state: r.reason === "unauthorized" ? "none" : "retry" };
  const { pricing, keyInfo } = r.data;
  const quota = ((r.data.raw ?? {}) as { credits?: { total?: unknown; used?: unknown; unlimited?: unknown } }).credits;
  if (!pricing || !(pricing.per1000 > 0) || pricing.currency !== "USD" || keyInfo?.isActive === false) return { state: "none" };
  if (!quota || quota.unlimited === true || typeof quota.total !== "number" || typeof quota.used !== "number") return { state: "none" };
  return {
    state: "ok",
    apiKey,
    key: {
      id: link.id,
      label: link.label ?? "Key",
      service: link.service.name,
      mask: maskSecret(apiKey),
      per1000: pricing.per1000,
      remaining: Math.max(0, quota.total - quota.used),
    },
  };
}

export async function creditKeysForUser(userId: string): Promise<CreditKey[]> {
  if (!creditsEnabled()) return [];
  const links = await prisma.clientService.findMany({
    where: { userId, status: "ACTIVE", service: { status: "ACTIVE", slug: { in: [...CREDIT_SERVICES] } } },
    include: { service: true },
    orderBy: { createdAt: "asc" },
  });
  const visible = links.filter((l) => (l.service.capabilities as { hidden?: unknown } | null)?.hidden !== true);
  const all = await Promise.all(visible.map((l) => readCreditKey(l)));
  return all.flatMap((r) => (r.state === "ok" ? [r.key] : []));
}

/// Everything that reads a balance and then spends it takes this lock first, so
/// two requests can never spend the same dollar.
export async function lockWallet(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"wallet:" + userId}))`;
}

export type MoveResult =
  | { state: "moved"; requests: number; label: string }
  | { state: "none" | "retry" | "short" | "done" };

/// Move `cents` from the wallet onto a key. With `txnId`, the money of that one
/// top-up is moved and the top-up is marked DONE in the same transaction, which
/// is what makes a repeated webhook or worker pass harmless.
export async function moveToCredits(opts: { userId: string; keyId: string; cents: number; txnId?: string; actorId?: string }): Promise<MoveResult> {
  if (!creditsEnabled()) return { state: "none" };
  const link = await prisma.clientService.findFirst({ where: { id: opts.keyId, userId: opts.userId }, include: { service: true } });
  if (!link) return { state: "none" };
  const info = await readCreditKey(link);
  if (info.state !== "ok") return { state: info.state };

  const { key, apiKey } = info;
  const grantId = randomUUID();
  const requests = requestsFor(opts.cents, key.per1000);
  if (requests < 1) return { state: "none" };

  return prisma.$transaction(async (tx): Promise<MoveResult> => {
    await lockWallet(tx, opts.userId);
    if (opts.txnId) {
      const own = await tx.walletTxn.updateMany({ where: { id: opts.txnId, applyState: "WAIT" }, data: { applyState: "DONE" } });
      if (own.count !== 1) return { state: "done" };
    }
    const bal = await tx.walletTxn.aggregate({ where: { userId: opts.userId }, _sum: { amountCents: true } });
    if ((bal._sum.amountCents ?? 0) < opts.cents) {
      // The money was already used some other way: nothing left to convert.
      if (opts.txnId) await tx.walletTxn.update({ where: { id: opts.txnId }, data: { applyState: "SKIP" } });
      return { state: "short" };
    }
    await tx.walletTxn.create({
      data: {
        userId: opts.userId,
        amountCents: -opts.cents,
        kind: "ADJUST",
        source: "credits",
        note: `${requests.toLocaleString("en-US")} requests on "${key.label}" at ${usd(Math.round(key.per1000 * 100))} per 1,000`,
        actorId: opts.actorId ?? null,
      },
    });
    const grant = await tx.creditGrant.create({
      data: {
        id: grantId,
        userId: opts.userId,
        keyId: key.id,
        keyHash: createHash("sha256").update(apiKey).digest("hex"),
        proof: createHmac("sha256", apiKey).update(grantId).digest("hex"),
        requests,
        amountCents: opts.cents,
        per1000: key.per1000,
      },
    });
    await tx.auditLog.create({
      data: { actorId: opts.userId, action: "wallet.to_credits", target: grant.id, meta: { cents: opts.cents, requests, keyId: key.id } },
    });
    return { state: "moved", requests, label: key.label };
  });
}

/// How long a paid top-up keeps trying before a person has to look at it.
const APPLY_GIVE_UP_MS = 24 * 3600_000;

/// Convert one waiting top-up. Safe to call as often as you like.
export async function applyTopup(txnId: string): Promise<void> {
  const t = await prisma.walletTxn.findUnique({ where: { id: txnId } });
  if (!t || t.applyState !== "WAIT" || !t.applyKeyId) return;
  const r = await moveToCredits({ userId: t.userId, keyId: t.applyKeyId, cents: t.amountCents, txnId: t.id });
  if (r.state === "short") {
    const u = await prisma.user.findUnique({ where: { id: t.userId }, select: { email: true } });
    await notifyTeam(`[Wallet] ${usd(t.amountCents)} needs a check · ${u?.email ?? "unknown"}`, `${u?.email ?? "A client"} paid ${usd(t.amountCents)}, but their wallet balance is lower than that, so no API credits were added. Check the wallet from Admin > Users.`);
    return;
  }
  const tooOld = Date.now() - t.createdAt.getTime() > APPLY_GIVE_UP_MS;
  if (r.state !== "none" && !(r.state === "retry" && tooOld)) return;
  const own = await prisma.walletTxn.updateMany({ where: { id: t.id, applyState: "WAIT" }, data: { applyState: "SKIP" } });
  if (own.count === 1) {
    const u = await prisma.user.findUnique({ where: { id: t.userId }, select: { email: true } });
    await notifyTeam(
      `[Wallet] ${usd(t.amountCents)} needs a manual move · ${u?.email ?? "unknown"}`,
      `${usd(t.amountCents)} from ${u?.email ?? "a client"} is in the wallet but could not be turned into API credits by itself (the key has no price or quota, or was removed).\n\nMove it from Admin > Users.`,
    );
  }
}

/// The backend's answer for one grant. Only a PENDING grant can change, so a
/// repeated answer does nothing.
export async function settleGrant(id: string, res: { ok: boolean; proof: string; totalAfter?: number; error?: string }): Promise<void> {
  const grant = await prisma.creditGrant.findUnique({ where: { id }, include: { user: { select: { email: true } } } });
  if (!grant || grant.status !== "PENDING") return;
  const a = Buffer.from(res.proof);
  const b = Buffer.from(grant.proof);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    console.error("[credits] answer without a valid proof ignored", id);
    return;
  }
  if (res.ok) {
    await prisma.creditGrant.updateMany({
      where: { id, status: "PENDING" },
      data: { status: "APPLIED", totalAfter: res.totalAfter ?? null, settledAt: new Date() },
    });
    return;
  }
  const error = (res.error ?? "rejected").slice(0, 200);
  const returned = await prisma.$transaction(async (tx) => {
    const own = await tx.creditGrant.updateMany({ where: { id, status: "PENDING" }, data: { status: "FAILED", error, settledAt: new Date() } });
    if (own.count !== 1) return false;
    await tx.walletTxn.create({
      data: { userId: grant.userId, amountCents: grant.amountCents, kind: "ADJUST", source: "credits", note: "Returned to wallet: credits could not be added" },
    });
    // Do not keep charging a card for a key that cannot receive credits.
    const paused = await tx.autoTopup.updateMany({
      where: { userId: grant.userId, keyId: grant.keyId, enabled: true },
      data: { enabled: false, pausedReason: "Credits could not be added to this key. Our team is checking." },
    });
    return { paused: paused.count > 0 };
  });
  if (returned) {
    await notifyClient(
      grant.user.email,
      "Your payment is safe in your wallet",
      `We could not add ${grant.requests.toLocaleString("en-US")} requests to your API key, so ${usd(grant.amountCents)} is back in your wallet.${returned.paused ? " Automatic top-up is paused." : ""}\n\nOur team is checking and will write to you.`,
    );
    await notifyTeam(
      `[Wallet] Credits were NOT added · ${grant.user.email}`,
      `${grant.requests.toLocaleString("en-US")} requests (${usd(grant.amountCents)}) could not be added to the key of ${grant.user.email}: ${error}\n\nThe money is back in their wallet. Move it from Admin > Users.`,
    );
  }
}
