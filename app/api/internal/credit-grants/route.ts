import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { creditAgentIps, settleGrant } from "@/lib/credits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// The API server collects paid request credits here and reports what it did.
///
/// The direction matters: the API server calls us over TLS, so it knows the
/// list is really ours, and no credential that could change API keys has to
/// live on this website. We only answer its own address. Caddy replaces any
/// X-Forwarded-For a caller sends, so the last entry is the real peer. An
/// answer also needs the grant's proof (see lib/credits.ts), so the address
/// alone can never settle anything.
function fromAgent(req: Request): boolean {
  const peer = (req.headers.get("x-forwarded-for") ?? "").split(",").pop()?.trim() ?? "";
  return peer !== "" && creditAgentIps().includes(peer);
}

const notFound = () => NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });

export async function GET(req: Request) {
  if (!fromAgent(req)) return notFound();
  const grants = await prisma.creditGrant.findMany({
    where: { status: "PENDING" },
    orderBy: { createdAt: "asc" },
    take: 50,
    select: { id: true, keyHash: true, requests: true, amountCents: true },
  });
  return NextResponse.json({ grants });
}

export async function POST(req: Request) {
  if (!fromAgent(req)) return notFound();
  const body = await req.json().catch(() => null);
  const results: unknown[] = Array.isArray(body?.results) ? body.results.slice(0, 50) : [];
  let settled = 0;
  for (const r of results) {
    const x = r as { id?: unknown; ok?: unknown; proof?: unknown; totalAfter?: unknown; error?: unknown };
    if (typeof x?.id !== "string" || typeof x.ok !== "boolean" || typeof x.proof !== "string") continue;
    await settleGrant(x.id, {
      ok: x.ok,
      proof: x.proof,
      totalAfter: Number.isInteger(x.totalAfter) ? (x.totalAfter as number) : undefined,
      error: typeof x.error === "string" ? x.error : undefined,
    });
    settled++;
  }
  return NextResponse.json({ ok: true, settled });
}
