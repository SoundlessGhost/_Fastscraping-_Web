"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";

export type CompanyInfo = { companyName: string; address: string; country: string; taxId: string };
export type InvoiceRow = { id: string; href: string; number: string; date: string; amount: string; paid: boolean };

/// Profile page: the company printed on invoices, and the latest invoices.
export default function CompanyDetails({ company, saved, invoices }: { company: CompanyInfo; saved: boolean; invoices: InvoiceRow[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/billing/company", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.fromEntries(["companyName", "address", "country", "taxId"].map((k) => [k, String(fd.get(k) ?? "")]))),
      });
      const body = await res.json().catch(() => ({}));
      setMsg(res.ok ? { ok: true, text: body.invoices ? "Saved. Your recent invoices now show these details." : "Saved. Your next invoices will show these details." } : { ok: false, text: body.error ?? "Could not save." });
      if (res.ok) router.refresh();
    } catch {
      setMsg({ ok: false, text: "Network error." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <section className="set-sec" id="company">
        <h2 className="set-sec-h">
          Company details <small>printed on your invoices</small>
        </h2>
        <form onSubmit={save}>
          <div className="set-row">
            <label className="set-row-l" htmlFor="companyName">Company name</label>
            <div className="set-row-c">
              <input id="companyName" name="companyName" className="cn-in" required maxLength={120} autoComplete="organization" defaultValue={company.companyName} disabled={busy} />
            </div>
          </div>
          <div className="set-row">
            <label className="set-row-l" htmlFor="address">Address</label>
            <div className="set-row-c">
              <textarea id="address" name="address" className="cn-in" required rows={3} maxLength={240} autoComplete="street-address" placeholder={"Street and number\nPostal code and city"} defaultValue={company.address} disabled={busy} />
            </div>
          </div>
          <div className="set-row">
            <label className="set-row-l" htmlFor="country">Country</label>
            <div className="set-row-c">
              <input id="country" name="country" className="cn-in" required maxLength={60} autoComplete="country-name" defaultValue={company.country} disabled={busy} />
            </div>
          </div>
          <div className="set-row">
            <label className="set-row-l" htmlFor="taxId">
              <span>VAT or tax number</span>
              <small>optional</small>
            </label>
            <div className="set-row-c">
              <input id="taxId" name="taxId" className="cn-in" maxLength={40} defaultValue={company.taxId} disabled={busy} />
            </div>
          </div>
          <div className="set-act">
            <button className="btn btn-ghost st-btn" disabled={busy}>{busy ? "Saving…" : saved ? "Save changes" : "Save company"}</button>
            {msg && <p className={msg.ok ? "st-ok" : "cn-err"} role="status">{msg.text}</p>}
          </div>
        </form>
      </section>

      <section className="set-sec" id="invoices">
        <h2 className="set-sec-h">
          Invoices <small>one for every card payment</small>
        </h2>
        {invoices.length === 0 ? (
          <p className="st-lock">No invoices yet. After a card payment, the invoice appears here.</p>
        ) : (
          <div className="set-table">
            <div className="set-tr set-tr--head">
              <span>Invoice</span>
              <span>Date</span>
              <span>Amount</span>
              <span>Status</span>
            </div>
            {invoices.map((i) => (
              <div className="set-tr" key={i.id}>
                <a className="set-td-dev" href={i.href} target="_blank" rel="noopener">{i.number}</a>
                <span>{i.date}</span>
                <span>{i.amount}</span>
                <span>{i.paid ? "Paid" : "Unpaid"}</span>
              </div>
            ))}
          </div>
        )}
        <p className="cn-note">
          <Link href="/dashboard/billing#inv-h">All invoices and payments →</Link>
        </p>
      </section>
    </>
  );
}
