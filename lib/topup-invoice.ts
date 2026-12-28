import "server-only";
import { randomBytes } from "node:crypto";
import { prisma } from "@/lib/db";

/// Invoices for card payments. Every card top-up, by hand or automatic, gets
/// one PAID invoice made out to the client's company. The money side knows
/// nothing about this: it only writes WalletTxn rows, and whoever calls
/// issueTopupInvoices() (the billing worker each minute, the billing and
/// profile pages on load) fills in what is missing. walletTxnId is unique, so
/// two callers at once still make one invoice.

/// How long a client can still correct the company on invoices already made.
export const CORRECT_DAYS = 7;

type Company = { companyName: string; address: string; country: string; taxId: string | null };

function addressBlock(c: Company): string {
  return [c.address, c.country, c.taxId ? `Tax ID: ${c.taxId}` : null].filter(Boolean).join("\n");
}

/// Unguessable URL secret.
export const invoiceToken = () => randomBytes(18).toString("base64url");
/// Human reference, e.g. INV-8F3A2C.
export const invoiceNumber = () => `INV-${randomBytes(3).toString("hex").toUpperCase()}`;

const payDate = (d: Date) => d.toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export async function issueTopupInvoices(userId?: string): Promise<void> {
  const txns = await prisma.walletTxn.findMany({
    where: { ...(userId ? { userId } : {}), kind: "TOPUP", source: "stripe", amountCents: { gt: 0 }, invoice: { is: null } },
    orderBy: { createdAt: "asc" },
    take: 50,
    include: { user: { select: { email: true, firstName: true, lastName: true, company: true, billingProfile: true } } },
  });
  for (const t of txns) {
    const c = t.user.billingProfile;
    const person = [t.user.firstName, t.user.lastName].filter(Boolean).join(" ");
    const ref = t.stripeSessionId?.startsWith("pi_") ? t.stripeSessionId : t.note?.match(/pi_[A-Za-z0-9]+/)?.[0];
    const data = {
      userId: t.userId,
      walletTxnId: t.id,
      clientName: c?.companyName ?? (t.user.company || person || t.user.email),
      clientEmail: t.user.email,
      clientAddress: c ? addressBlock(c) : null,
      billToPending: !c,
      items: [{ description: "Prepaid API credits", quantity: 1, unitPrice: t.amountCents / 100 }],
      currency: t.currency,
      status: "PAID" as const,
      issueDate: t.createdAt,
      notes: `Paid by card on ${payDate(t.createdAt)}.${ref ? ` Payment reference: ${ref}` : ""}`,
    };
    for (let attempt = 0; ; attempt++) {
      try {
        await prisma.invoice.create({ data: { ...data, token: invoiceToken(), number: invoiceNumber() } });
        break;
      } catch (e) {
        if ((e as { code?: string })?.code !== "P2002" || attempt >= 4) throw e;
        // Someone else just made it, or (rarely) the random number was taken.
        if (await prisma.invoice.findUnique({ where: { walletTxnId: t.id }, select: { id: true } })) break;
      }
    }
  }
}

/// What a client may see: their own card invoices, and the ones an admin wrote
/// for their email address.
export function clientInvoices(user: { id: string; email: string }, take: number) {
  return prisma.invoice.findMany({
    where: { OR: [{ userId: user.id }, { clientEmail: { equals: user.email, mode: "insensitive" } }] },
    orderBy: { issueDate: "desc" },
    take,
  });
}

/// Save the company and put it on the invoices that still lack one, plus the
/// recent ones, so a typing mistake can be corrected. Older invoices stay as
/// they were issued. Invoices an admin wrote by hand are never touched.
export async function saveCompany(userId: string, c: Company): Promise<number> {
  await issueTopupInvoices(userId);
  const since = new Date(Date.now() - CORRECT_DAYS * 24 * 3600_000);
  const [, changed] = await prisma.$transaction([
    prisma.billingProfile.upsert({ where: { userId }, create: { userId, ...c }, update: c }),
    prisma.invoice.updateMany({
      where: { userId, walletTxnId: { not: null }, OR: [{ billToPending: true }, { createdAt: { gte: since } }] },
      data: { clientName: c.companyName, clientAddress: addressBlock(c), billToPending: false },
    }),
  ]);
  return changed.count;
}
