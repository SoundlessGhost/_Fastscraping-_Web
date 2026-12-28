"use client";

import { useState } from "react";
import type { CreditKey } from "@/lib/credits";

type Props = {
  balance: string;
  cardEnabled: boolean;
  min: number;
  max: number;
  presets: number[];
  email: string;
  /// Keys the money can become request credits on. Empty = it stays in the wallet.
  keys?: CreditKey[];
  balanceCents?: number;
  onMoved?: () => void;
};

/// Wallet balance + "Add balance". Card payments go to Stripe's hosted page;
/// bank transfers become an invoice request to the team.
export default function WalletCard({ balance, cardEnabled, min, max, presets, email, keys = [], balanceCents = 0, onMoved }: Props) {
  const [amount, setAmount] = useState<number>(presets[1] ?? presets[0] ?? min);
  const [custom, setCustom] = useState("");
  const [mode, setMode] = useState<"card" | "bank">(cardEnabled ? "card" : "bank");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [sent, setSent] = useState(false);
  const [company, setCompany] = useState("");
  // "" = the default (first key); "wallet" = leave the money in the wallet.
  const [target, setTarget] = useState("");
  const [moving, setMoving] = useState(false);
  const [moved, setMoved] = useState("");
  const key = target === "wallet" ? undefined : (keys.find((k) => k.id === target) ?? keys[0]);
  const requests = (usdAmount: number, k: CreditKey) => Math.floor((usdAmount * 1000) / k.per1000 + 1e-6).toLocaleString("en-US");

  const value = custom ? Math.round(Number(custom)) : amount;
  const valid = Number.isFinite(value) && value >= min && (mode === "bank" || value <= max);

  async function payByCard() {
    if (!valid) return setErr(`Choose an amount between $${min} and $${max.toLocaleString("en-US")}.`);
    setBusy(true);
    setErr("");
    try {
      const r = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountUsd: value, keyId: key?.id }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.url) throw new Error(d.error || "Could not open the payment page.");
      window.location.href = d.url;
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not open the payment page.");
      setBusy(false);
    }
  }

  async function moveBalance() {
    if (!key) return;
    setMoving(true);
    setErr("");
    try {
      const r = await fetch("/api/billing/credits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keyId: key.id }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || "Could not move the balance.");
      setMoved(`${Number(d.requests).toLocaleString("en-US")} requests are on their way to "${key.label}". This takes up to a minute.`);
      onMoved?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not move the balance.");
    } finally {
      setMoving(false);
    }
  }

  async function requestInvoice() {
    if (!Number.isFinite(value) || value < min) return setErr(`The smallest top-up is $${min}.`);
    setBusy(true);
    setErr("");
    try {
      const r = await fetch("/api/support", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topic: "Bank transfer or invoice",
          message: `Please send an invoice to add $${value.toLocaleString("en-US")} to my wallet by bank transfer.${
            company.trim() ? `\nBill to: ${company.trim()}` : ""
          }`,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || "Could not send the request.");
      setSent(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not send the request.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ap2-wallet">
      <div className="ap2-wallet-bal">
        <span className="ap2-wallet-k">Wallet balance</span>
        <span className="ap2-wallet-v">{balance}</span>
        {key && balanceCents > 0 && !moved ? (
          <button className="ap2-btn ap2-btn--out" onClick={moveBalance} disabled={moving}>
            {moving ? "Moving…" : `Turn into ${requests(balanceCents / 100, key)} requests`}
          </button>
        ) : null}
        {moved ? <span className="ap2-note">{moved}</span> : null}
        <span className="ap2-note">
          {keys.length > 0
            ? "Card payments become request credits on your API key within a minute."
            : "Prepaid USD. We move it onto your API keys as request credits at your agreed rate."}
        </span>
      </div>

      <div className="ap2-wallet-add">
        <div className="ap2-seg" role="tablist" aria-label="Payment method">
          <button role="tab" aria-selected={mode === "card"} className={mode === "card" ? "is-on" : ""} onClick={() => setMode("card")}>
            Card
          </button>
          <button role="tab" aria-selected={mode === "bank"} className={mode === "bank" ? "is-on" : ""} onClick={() => setMode("bank")}>
            Bank transfer / invoice
          </button>
        </div>

        {sent ? (
          <p className="ap2-ok">Request sent. We email an invoice with bank details to {email}, usually the same day.</p>
        ) : (
          <>
            <div className="ap2-amts">
              {presets.map((p) => (
                <button
                  key={p}
                  className={`ap2-amt ${!custom && amount === p ? "is-on" : ""}`}
                  onClick={() => {
                    setAmount(p);
                    setCustom("");
                  }}
                >
                  ${p.toLocaleString("en-US")}
                </button>
              ))}
              <label className="ap2-amt ap2-amt--in">
                <span>$</span>
                <input
                  inputMode="numeric"
                  placeholder="Other"
                  value={custom}
                  onChange={(e) => setCustom(e.target.value.replace(/[^\d]/g, "").slice(0, 6))}
                  aria-label="Custom amount in USD"
                />
              </label>
            </div>

            {mode === "card" ? (
              cardEnabled ? (
                <>
                  {keys.length > 0 ? (
                    <div className="ap2-field">
                      <label htmlFor="wl-key">Add to</label>
                      <select id="wl-key" value={target === "wallet" ? "wallet" : (key?.id ?? "")} onChange={(e) => setTarget(e.target.value)}>
                        {keys.map((k) => (
                          <option key={k.id} value={k.id}>
                            {k.label} ({k.mask})
                          </option>
                        ))}
                        <option value="wallet">Keep it in my wallet</option>
                      </select>
                      {key && valid ? (
                        <p className="ap2-note">
                          ${value.toLocaleString("en-US")} = {requests(value, key)} requests (${key.per1000.toFixed(2)} per 1,000)
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                  <button className="ap2-btn" onClick={payByCard} disabled={busy || !valid}>
                    {busy ? "Opening secure checkout…" : `Add $${(valid ? value : 0).toLocaleString("en-US")} by card`}
                  </button>
                  <p className="ap2-note">
                    Secure payment by Stripe. Visa, Mastercard, Amex and more. Card top-ups from ${min} to ${max.toLocaleString("en-US")}; larger amounts by invoice.
                  </p>
                </>
              ) : (
                <p className="ap2-note">Card payments open soon. Use bank transfer / invoice for now.</p>
              )
            ) : (
              <>
                <div className="ap2-field">
                  <label htmlFor="wl-co">Bill to (company name and address, optional)</label>
                  <input id="wl-co" value={company} onChange={(e) => setCompany(e.target.value.slice(0, 200))} />
                </div>
                <button className="ap2-btn" onClick={requestInvoice} disabled={busy}>
                  {busy ? "Sending…" : `Request an invoice for $${(Number.isFinite(value) ? value : 0).toLocaleString("en-US")}`}
                </button>
                <p className="ap2-note">For wire, ACH or local bank transfer. The balance is added when the payment arrives.</p>
              </>
            )}
          </>
        )}
        {err ? (
          <p className="ap2-err" role="alert">
            {err}
          </p>
        ) : null}
      </div>
    </div>
  );
}
