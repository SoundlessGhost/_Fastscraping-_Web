import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/session";
import { saveCompany } from "@/lib/topup-invoice";

export const runtime = "nodejs";

const line = (max: number, tooLong: string) =>
  z.string().max(max, tooLong).transform((v) => v.replace(/\s+/g, " ").trim());

const Body = z.object({
  companyName: line(120, "The company name is too long.").refine((v) => v.length > 0, "Enter the company name."),
  // Keeps the client's own line breaks, drops empty lines.
  address: z
    .string()
    .max(240, "The address is too long.")
    .transform((v) => v.split(/\r?\n/).map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n"))
    .refine((v) => v.length > 0, "Enter the company address."),
  country: line(60, "The country is too long.").refine((v) => v.length > 0, "Enter the country."),
  taxId: line(40, "The tax number is too long.").optional(),
});

/// The company a client wants on their invoices.
export async function POST(req: Request) {
  const me = await getCurrentUser();
  if (!me) return NextResponse.json({ ok: false, error: "Not signed in." }, { status: 401 });

  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input." }, { status: 400 });
  }
  const { companyName, address, country, taxId } = parsed.data;
  const invoices = await saveCompany(me.id, { companyName, address, country, taxId: taxId || null });
  await prisma.auditLog.create({ data: { actorId: me.id, action: "billing.company_save", target: companyName, meta: { invoices } } });
  return NextResponse.json({ ok: true, invoices });
}
