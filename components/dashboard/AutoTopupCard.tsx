"use client";

import { useState } from "react";
import type { CreditKey } from "@/lib/credits";

export type AutoInfo = {
  available: boolean;
  spentCents: number;
  rule: {
    enabled: boolean;
    keyId: string;
    threshold: number;
    amountUsd: number;
    monthlyCapUsd: number;
    card: { brand: string | null; last4: string | null } | null;
    pausedReason: string | null;
  } | null;
};

const nf = new Intl.NumberFormat("en-US");
const digits = (v: string) => v.replace(/[^\d]/g, "").slice(0, 7);

/// Automatic top-up: a plain summary while it is on, a four-field form to set
/// it up. The card itself is only ever typed on Stripe's page.
export default function AutoTopupCard({
  info,
  keys,
  min,
  max,
  onChange,
}: {
  info: AutoInfo;
  keys: CreditKey[];
  min: number;
  max: number;
  onChange: () => Promise<void>;
}) {
  const rule = info.rule;
  const [open, setOpen] = useState(false);
  const [keyId, setKeyId] = useState(rule?.keyId ?? "");
  const [threshold, setThreshold] = useState(String(rule?.threshold ?? 5000));
  const [amount, setAmount] = useState(String(rule?.amountUsd ?? Math.max(100, min)));
  const [cap, setCap] = useState(String(rule?.monthlyCapUsd ?? 500));
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const key = keys.find((k) => k.id === keyId) ?? keys[0];
  const ruleKey = keys.find((k) => k.id === rule?.keyId);
  const card = rule?.card ? `${(rule.card.brand ?? "card").replace(/^./, (c) => c.toUpperCase())} ending ${rule.card.last4 ?? "••••"}` : null;
  const requests = key ? Math.floor((Number(amount) * 1000) / key.per1000 + 1e-6) : 0;

  async function save(changeCard = false, payFirst = false) {
    if (!consent) return setErr("Tick the box to allow automatic charges.");
    setBusy(true);
    setErr("");
    try {
      const r = await fetch("/api/billing/auto-topup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          keyId: key?.id,
          threshold: Number(threshold),
          amountUsd: Number(amount),
          monthlyCapUsd: Number(cap),
          consent,
          changeCard,
          payFirst,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || "Could not save.");
      if (d.url) {
        window.location.href = d.url;
        return;
      }
      await onChange();
      setOpen(false);
      setConsent(false);
      setBusy(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not save.");
      setBusy(false);
    }
  }

  async function stop(forgetCard: boolean) {
    setBusy(true);
    setErr("");
    const r = await fetch(`/api/billing/auto-topup${forgetCard ? "?card=1" : ""}`, { method: "DELETE" }).catch(() => null);
    if (!r?.ok) setErr("Could not switch it off. Try again.");
    await onChange();
    setBusy(false);
  }

  return (
    <div className="ap2-auto">
      <div className="ap2-auto-top">
        <h3>Automatic top-up</h3>
        <span className={`ap2-pill ${rule?.enabled ? "ap2-pill--paid" : "ap2-pill--unpaid"}`}>{rule?.enabled ? "On" : "Off"}</span>
      </div>

      {rule?.pausedReason ? (
        <div className="ap2-banner ap2-banner--warn" role="status">
          Paused: {rule.pausedReason}
        </div>
      ) : null}

      {rule?.enabled ? (
        <p>
          When {ruleKey ? <b>{ruleKey.label}</b> : "your key"} has fewer than <b>{nf.format(rule.threshold)}</b> requests left, we charge{" "}
          <b>{card ?? "your card"}</b> <b>${nf.format(rule.amountUsd)}</b> and add the credits. This month: ${nf.format(info.spentCents / 100)} of your $
          {nf.format(rule.monthlyCapUsd)} limit.
        </p>
      ) : (
        <p>Save a card once and we add credits when your key runs low.</p>
      )}

      {open && key ? (
        <>
          <div className="ap2-auto-form">
            <div className="ap2-field">
              <label htmlFor="at-key">API key</label>
              <select id="at-key" value={key.id} onChange={(e) => setKeyId(e.target.value)}>
                {keys.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.label} ({k.mask})
                  </option>
                ))}
              </select>
              <p className="ap2-note">{nf.format(key.remaining)} requests left now</p>
            </div>
            <div className="ap2-field">
              <label htmlFor="at-low">Top up when requests left are below</label>
              <input id="at-low" inputMode="numeric" value={threshold} onChange={(e) => setThreshold(digits(e.target.value))} />
            </div>
            <div className="ap2-field">
              <label htmlFor="at-amt">Add (USD)</label>
              <input id="at-amt" inputMode="numeric" value={amount} onChange={(e) => setAmount(digits(e.target.value))} />
              <p className="ap2-note">
                {nf.format(requests)} requests · ${min} to ${nf.format(max)}
              </p>
            </div>
            <div className="ap2-field">
              <label htmlFor="at-cap">Monthly limit (USD)</label>
              <input id="at-cap" inputMode="numeric" value={cap} onChange={(e) => setCap(digits(e.target.value))} />
            </div>
          </div>
          <label className="ap2-check">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            <span>
              I allow Fast Scraping LLC to charge my saved card ${nf.format(Number(amount) || 0)} each time this key has fewer than{" "}
              {nf.format(Number(threshold) || 0)} requests left, up to ${nf.format(Number(cap) || 0)} per calendar month (UTC). I can switch this off here at any
              time.
            </span>
          </label>
          <div className="ap2-row">
            <button className="ap2-btn" onClick={() => save(false)} disabled={busy || !consent}>
              {busy ? "Please wait…" : card ? "Save and turn on" : "Add card and turn on"}
            </button>
            {card ? (
              <button className="ap2-btn ap2-btn--out" onClick={() => save(true)} disabled={busy || !consent}>
                Use a different card
              </button>
            ) : null}
            {rule?.enabled ? null : (
              <button className="ap2-btn ap2-btn--out" onClick={() => save(!!card, true)} disabled={busy || !consent}>
                Pay ${nf.format(Number(amount) || 0)} now and save {card ? "a new card" : "card"}
              </button>
            )}
            <button className="ap2-link" onClick={() => setOpen(false)} disabled={busy}>
              Cancel
            </button>
          </div>
          <p className="ap2-note">
            Your card is saved by Stripe, not by us.
            {rule?.enabled ? null : (
              <>
                {" "}
                Adding a card does not charge it, but some banks decline a card that is saved without a payment. If yours does, pay the first
                top-up now: the credits are added and the card is saved with it. That first payment is on top of the monthly limit.
              </>
            )}
          </p>
        </>
      ) : (
        <div className="ap2-row">
          {keys.length > 0 ? (
            <button className={`ap2-btn ${rule?.enabled ? "ap2-btn--out" : ""}`} onClick={() => setOpen(true)} disabled={busy}>
              {rule?.enabled ? "Change" : "Set up automatic top-up"}
            </button>
          ) : null}
          {rule?.enabled ? (
            <button className="ap2-link" onClick={() => stop(false)} disabled={busy}>
              Turn off
            </button>
          ) : null}
          {card ? (
            <button className="ap2-link" onClick={() => stop(true)} disabled={busy}>
              Remove {card}
            </button>
          ) : null}
        </div>
      )}
      {err ? (
        <p className="ap2-err" role="alert">
          {err}
        </p>
      ) : null}
    </div>
  );
}
