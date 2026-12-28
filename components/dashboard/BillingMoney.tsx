"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { CreditKey } from "@/lib/credits";
import WalletCard from "@/components/dashboard/WalletCard";
import AutoTopupCard, { type AutoInfo } from "@/components/dashboard/AutoTopupCard";

type Props = {
  balance: string;
  balanceCents: number;
  cardEnabled: boolean;
  min: number;
  max: number;
  presets: number[];
  email: string;
};

/// Wallet + automatic top-up. The keys and their prices come from the API
/// itself, so they load after the page instead of holding it up.
export default function BillingMoney(p: Props) {
  const router = useRouter();
  const [keys, setKeys] = useState<CreditKey[]>([]);
  const [auto, setAuto] = useState<AutoInfo | null>(null);

  const load = useCallback(async () => {
    const r = await fetch("/api/billing/credits", { cache: "no-store" }).catch(() => null);
    const d = await r?.json().catch(() => null);
    if (!d?.ok) return;
    setKeys(d.keys);
    setAuto(d.auto);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <WalletCard {...p} keys={keys} onMoved={() => router.refresh()} />
      {auto?.available && (keys.length > 0 || auto.rule) ? (
        <AutoTopupCard info={auto} keys={keys} min={p.min} max={p.max} onChange={load} />
      ) : null}
    </>
  );
}
