import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import Settings from "@/components/dashboard/Settings";
import { computeTotals, money, type InvoiceItem } from "@/lib/invoice";
import { clientInvoices, issueTopupInvoices } from "@/lib/topup-invoice";

export const dynamic = "force-dynamic";

const dateFmt = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

export default async function GeneralSettingsPage() {
  const me = await getCurrentUser();
  if (!me) redirect("/dashboard/login");

  await issueTopupInvoices(me.id).catch((e) => console.error("[settings] top-up invoices", e));
  const [row, invoices] = await Promise.all([
    prisma.user.findUnique({ where: { id: me.id }, select: { createdAt: true, billingProfile: true } }),
    clientInvoices(me, 6),
  ]);
  const company = row?.billingProfile;

  // General is the profile and the invoices — the key/session data the Account
  // page needs isn't loaded here.
  return (
    <Settings
      section="general"
      user={me}
      services={[]}
      keys={{}}
      memberSince={row?.createdAt.toISOString() ?? null}
      devices={[]}
      billing={{
        saved: !!company,
        company: {
          companyName: company?.companyName ?? me.company ?? "",
          address: company?.address ?? "",
          country: company?.country ?? "",
          taxId: company?.taxId ?? "",
        },
        invoices: invoices.map((i) => ({
          id: i.id,
          href: `/invoice/${i.id}/${i.token}`,
          number: i.number,
          date: dateFmt.format(i.issueDate),
          amount: money(computeTotals((Array.isArray(i.items) ? i.items : []) as unknown as InvoiceItem[], i.taxAmount).total, i.currency),
          paid: i.status === "PAID",
        })),
      }}
    />
  );
}
