"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { regionColor, regionName } from "@/lib/regions";
import { platformLabel, type ServiceNode, type ServiceConnection } from "@/lib/services/taxonomy";
import { projectRegion, type NormalizedUsage } from "@/lib/services/usage";
import RangeCalendar, { type DateRange } from "@/components/dashboard/RangeCalendar";
import AddKeyDialog from "@/components/dashboard/AddKeyDialog";
import { useConfirm } from "@/components/ui/Confirm";

// Usage for one service, drawn from the normalised shape — so a new backend
// only needs an adapter, never a new chart.
//
// We fetch once at the widest range and slice locally. The backend recomputes
// nothing per interval (its totals are interval-independent and `daily` is just
// truncated), so asking again for 7 days would buy exactly the rows we already
// hold — and cost a round trip. Switching ranges is therefore instant.

const nf = new Intl.NumberFormat("en-US");
const RANGES = [
  { v: 1, l: "24h" },
  { v: 3, l: "3d" },
  { v: 7, l: "7d" },
  { v: 30, l: "30d" },
];
const WIDEST = 30;
/// The backend answers in ~1s now, so a 30s poll still feels live without
/// stacking (one request at a time, and only while the tab is visible). If many
/// clients ever watch at once, each refresh is still a real DB scan on the
/// orchestrator — raise this or add caching then.
const REFRESH_MS = 30_000;   // was 10 s; each refresh is a real usage query on the orchestrator (Khalid 2026-10-19)

const VBW = 900;
const VBH = 300;
const PADL = 44;
const PADR = 16;
const PADT = 18;
const PADB = 34;
const plotH = VBH - PADT - PADB;
const plotW = VBW - PADL - PADR;

const shortDate = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

const longDate = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

const fmtAxis = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v % 1000 === 0 ? 0 : 1)}k` : String(v));

const dimLabel = (k: string) => regionName(k);
const dimColor = (k: string) => regionColor(k);

/// Compact label for the region switcher. Six full country names will not fit on
/// one row, and the switcher sits above the stat strip where width is tight —
/// the chart legend and each button's tooltip still carry the full name.
const shortRegion = (k: string) => (k.length <= 3 ? k : k.slice(0, 3)).toUpperCase();

const todayUTC = () => new Date().toISOString().slice(0, 10);

/// Dashboard timezone (Shopdora 2026-10-18: their business day is UTC+8). The
/// backend buckets days, "today" and the month breakdown in whatever IANA zone
/// we pass, so every figure on the page follows this one choice. Remembered per
/// browser. "UTC" sends nothing and keeps the old behaviour.
const TZ_KEY = "fs.usage.tz";
const TZ_OPTIONS = [
  "UTC",
  "Asia/Taipei",
  "Asia/Shanghai",
  "Asia/Hong_Kong",
  "Asia/Singapore",
  "Asia/Kuala_Lumpur",
  "Asia/Jakarta",
  "Asia/Bangkok",
  "Asia/Ho_Chi_Minh",
  "Asia/Manila",
  "Asia/Dhaka",
  "Asia/Kolkata",
  "Europe/London",
  "Europe/Berlin",
  "America/New_York",
  "America/Sao_Paulo",
];
const isValidTz = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
/// "UTC+8" for Asia/Taipei, "UTC-3" for São Paulo; "" where the browser cannot say.
const tzOffsetLabel = (tz: string) => {
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "shortOffset" })
      .formatToParts(new Date())
      .find((p) => p.type === "timeZoneName")?.value;
    return (part ?? "").replace("GMT", "UTC");
  } catch {
    return "";
  }
};
const tzLabel = (tz: string) => (tz === "UTC" ? "UTC" : `${tz.replace(/_/g, " ")} (${tzOffsetLabel(tz) || tz})`);
const tzShort = (tz: string) => (tz === "UTC" ? "UTC" : tzOffsetLabel(tz) || tz);
/// YYYY-MM-DD of "now" in that zone — the backend's idea of today.
const todayIn = (tz: string) => {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return todayUTC();
  }
};
const readStoredTz = () => {
  try {
    const v = localStorage.getItem(TZ_KEY);
    if (v && isValidTz(v)) return v;
  } catch {
    /* private mode etc. */
  }
  return "UTC";
};

/// Every YYYY-MM-DD from start to end inclusive (UTC) — the custom-range chart
/// reads these straight out of `byDate`, so no extra fetch is needed.
function datesBetween(start: string, end: string): string[] {
  const out: string[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (d <= last) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

const fmtAgo = (sec: number) =>
  sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.round(sec / 60)}m` : `${Math.round(sec / 3600)}h`;

type Point = { date: string; total: number; by: Record<string, number> };
type Tip = { x: number; y: number; day: Point } | null;

function Spinner({ label }: { label?: string }) {
  return (
    <div className="su-spin" role="status" aria-live="polite">
      <span className="su-spin-ring" />
      {label && <span className="su-spin-l">{label}</span>}
    </div>
  );
}

const ChevronGlyph = (
  <svg className="su-keysw-cx" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m6 9 6 6 6-6" />
  </svg>
);
const CheckGlyph = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);
const TrashGlyph = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m2 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
  </svg>
);

/// The key switcher: one client can hold several keys per service, each with its
/// own usage on the backend. This picks which key's numbers the page shows, and
/// is where they add or remove keys. Selection lives in the URL (?k=), so it is
/// shareable and survives a refresh; switching is a real navigation that refeeds
/// the page with the chosen key.
function KeySwitcher({
  slug,
  serviceTitle,
  connections,
  selectedKeyId,
  // Big, highlighted, centred treatment for the top-of-page selector.
  prominent = false,
}: {
  slug: string;
  serviceTitle: string;
  connections: ServiceConnection[];
  selectedKeyId?: string;
  prominent?: boolean;
}) {
  const router = useRouter();
  const confirm = useConfirm();
  const [open, setOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const current = connections.find((c) => c.id === selectedKeyId) ?? connections[0];
  const keyLabel = (c: ServiceConnection) => c.label || c.keyMask || "Key";

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const select = (id: string) => {
    setOpen(false);
    if (id === current?.id) return;
    router.push(`/dashboard/s/${slug}?k=${id}`);
  };

  const add = () => {
    setOpen(false);
    setAddOpen(true);
  };

  const remove = async (id: string, label: string | null) => {
    const ok = await confirm({
      title: `Remove the key "${label || "this key"}"?`,
      body: "Its usage stays on the backend — you just stop seeing it here.",
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await fetch(`/api/services/${slug}/connect?k=${id}`, { method: "DELETE" }).catch(() => {});
      setOpen(false);
      // Drop a possibly-stale ?k= and reload server data (remaining keys, or the
      // connect screen if that was the last one).
      router.replace(`/dashboard/s/${slug}`);
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`su-keysw ${prominent ? "su-keysw--big" : ""}`} ref={wrapRef}>
      <span className="su-keysw-l">Key</span>
      <button type="button" className="su-keysw-btn" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {prominent ? (
          // The face is just the label + chevron; the key names live inside the
          // dropdown, so which key is active shows there (a check), not here.
          <span className="su-keysw-val">
            <span className="su-keysw-cardlabel">Set another API key</span>
            {ChevronGlyph}
          </span>
        ) : (
          <span className="su-keysw-val">
            <span className={`su-keysw-dot ${current?.lastError ? "is-bad" : "is-ok"}`} />
            <span className="su-keysw-name">{current ? keyLabel(current) : "—"}</span>
            {ChevronGlyph}
          </span>
        )}
      </button>

      {open && (
        <div className="su-keysw-menu" role="menu">
          {connections.map((c) => (
            <div key={c.id} className={`su-keysw-item ${c.id === current?.id ? "on" : ""}`}>
              <button type="button" className="su-keysw-pick" onClick={() => select(c.id)} role="menuitem">
                <span className={`su-keysw-dot ${c.lastError ? "is-bad" : "is-ok"}`} />
                <span className="su-keysw-itxt">
                  <b>{keyLabel(c)}</b>
                  <span className="su-keysw-mask">
                    {c.keyMask}
                    {c.lastError ? " · key rejected" : ""}
                  </span>
                </span>
                {c.id === current?.id && <span className="su-keysw-check">{CheckGlyph}</span>}
              </button>
              <button
                type="button"
                className="su-keysw-rm"
                title="Remove this key"
                aria-label={`Remove ${keyLabel(c)}`}
                disabled={busy}
                onClick={() => remove(c.id, c.label)}
              >
                {TrashGlyph}
              </button>
            </div>
          ))}
          <button type="button" className="su-keysw-add" onClick={add}>
            <span aria-hidden="true">＋</span> Add key
          </button>
        </div>
      )}

      {addOpen && (
        <AddKeyDialog
          slug={slug}
          serviceTitle={serviceTitle}
          onClose={() => setAddOpen(false)}
          onAdded={(id) => {
            setAddOpen(false);
            if (id) router.push(`/dashboard/s/${slug}?k=${id}`);
            router.refresh();
          }}
        />
      )}
    </div>
  );
}

export default function ServiceUsage({
  service,
  title,
  // Where to fetch the widest window from. Omitted on the signed-in client's own
  // dashboard; the admin view-as passes a per-user endpoint instead. Same
  // response shape either way, so everything below is unchanged.
  usageUrl,
  // Every key this client has on the service, and which one is being shown. The
  // switcher swaps `selectedKeyId` via the URL; changing it refeeds the page.
  connections = [],
  selectedKeyId,
}: {
  service: ServiceNode;
  title: string;
  usageUrl?: string;
  connections?: ServiceConnection[];
  selectedKeyId?: string;
}) {
  // The export route resolves the *signed-in* user's own key, so it would answer
  // for the admin rather than the client being viewed — hide it in view-as.
  const isViewAs = Boolean(usageUrl);
  const keyQuery = !isViewAs && selectedKeyId ? `&k=${selectedKeyId}` : "";
  // Timezone the backend buckets days in. Starts as UTC on the server render and
  // picks up the remembered choice after mount, so hydration never mismatches.
  const [tz, setTz] = useState("UTC");
  useEffect(() => {
    setTz(readStoredTz());
  }, []);
  const changeTz = useCallback((next: string) => {
    const v = isValidTz(next) ? next : "UTC";
    setTz(v);
    try {
      localStorage.setItem(TZ_KEY, v);
    } catch {
      /* ignore */
    }
  }, []);
  // The browser's own zone joins the list when it is not already there.
  const tzChoices = useMemo(() => {
    let mine = "";
    try {
      mine = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
    } catch {
      /* ignore */
    }
    const extra = [mine, tz].filter((z) => z && !TZ_OPTIONS.includes(z) && isValidTz(z));
    return [...TZ_OPTIONS, ...Array.from(new Set(extra))];
  }, [tz]);
  const tzQuery = tz !== "UTC" ? `&tz=${encodeURIComponent(tz)}` : "";
  const feedUrl = usageUrl
    ? `${usageUrl}${tzQuery ? (usageUrl.includes("?") ? "&" : "?") + tzQuery.slice(1) : ""}`
    : `/api/services/${service.slug}/usage?interval=${WIDEST}${keyQuery}${tzQuery}`;

  const [range, setRange] = useState(7);
  // Which marketplace the page is showing. null = all of them, which is the
  // stacked view. Only offered when the backend splits by region at all.
  const [region, setRegion] = useState<string | null>(null);
  // A custom [start,end] window overrides the preset ranges when set.
  const [customRange, setCustomRange] = useState<DateRange | null>(null);
  const [calOpen, setCalOpen] = useState(false);
  const [dayCalOpen, setDayCalOpen] = useState(false);
  const [usage, setUsage] = useState<NormalizedUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [ago, setAgo] = useState(0);
  const [tip, setTip] = useState<Tip>(null);
  const [downloading, setDownloading] = useState(false);
  const [dlError, setDlError] = useState<string | null>(null);
  const inFlight = useRef(false);

  const load = useCallback(
    async (mode: "first" | "refresh") => {
      // The backend walks every job row for this key, so a call is expensive.
      // Never let two run at once.
      if (inFlight.current) return;
      inFlight.current = true;
      if (mode === "first") setLoading(true);
      else setRefreshing(true);

      try {
        const r = await fetch(feedUrl, { cache: "no-store" });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) {
          // A refresh that fails leaves the numbers we already have on screen —
          // stale data beats an empty page.
          if (mode === "first") setUsage(null);
          setError(body.message ?? "Could not load usage.");
          return;
        }
        setUsage(body.usage);
        setError(null);
        setUpdatedAt(Date.now());
      } catch {
        setError("Network error.");
      } finally {
        inFlight.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    },
    [feedUrl],
  );

  useEffect(() => {
    setUsage(null);
    setUpdatedAt(null);
    load("first");
  }, [service.slug, load]);

  // Keep the numbers current without anyone pressing anything. Two rules keep
  // this from hammering the backend: only while the tab is actually being
  // looked at, and one request at a time.
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === "visible") load("refresh");
    };
    const id = window.setInterval(tick, REFRESH_MS);

    // Coming back to a tab that sat in the background: catch up immediately
    // rather than waiting out the rest of the interval.
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (!updatedAt || Date.now() - updatedAt > REFRESH_MS) load("refresh");
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, updatedAt]);

  // Drives the "updated Ns ago" label.
  useEffect(() => {
    if (!updatedAt) return;
    const id = window.setInterval(() => setAgo(Math.round((Date.now() - updatedAt) / 1000)), 1000);
    setAgo(0);
    return () => window.clearInterval(id);
  }, [updatedAt]);

  // Every region this key has ever touched, busiest first — the switcher's
  // options. Read from `regions` rather than the visible days so a market stays
  // selectable on a week it happened to be quiet.
  const regionKeys = useMemo(() => {
    if (!usage?.regions) return [];
    const keys = Object.entries(usage.regions)
      .filter(([, t]) => t.lifetime > 0)
      .sort((a, b) => b[1].lifetime - a[1].lifetime)
      .map(([k]) => k);
    // One market is not a choice — don't put a switcher on a single-region service.
    return keys.length > 1 ? keys : [];
  }, [usage]);

  // A selected region became empty (or the service stopped splitting): fall back
  // to all, rather than leaving the page filtered to something with no data.
  useEffect(() => {
    if (region && !regionKeys.includes(region)) setRegion(null);
  }, [region, regionKeys]);

  // The page renders from this, not from `usage` — one marketplace's slice when
  // a region is picked, the whole key otherwise. Traffic only: credits, limits
  // and job health are reported per key, so they keep reading `usage` below.
  // The export route runs the same projection, so the sheet can't disagree with
  // what is on screen.
  const view = useMemo(() => (usage ? projectRegion(usage, region) : null), [usage, region]);

  const all = useMemo(() => view?.daily ?? [], [view]);
  const days = useMemo(() => {
    // A custom range reads day-by-day straight out of byDate; presets slice the
    // loaded daily window.
    if (customRange && view) {
      return datesBetween(customRange.start, customRange.end).map((date) => {
        const e = view.byDate[date];
        return { date, total: e?.total ?? 0, by: e?.by ?? {} };
      });
    }
    return all.length > range ? all.slice(-range) : all;
  }, [all, range, customRange, view]);

  // Only regions with traffic *in the visible range* get a colour and a legend
  // slot — otherwise a quiet month shows a legend of things that aren't there.
  const dims = useMemo(() => {
    const seen: string[] = [];
    for (const d of days) for (const k of Object.keys(d.by)) if (!seen.includes(k)) seen.push(k);
    return seen;
  }, [days]);

  // Estimated spend, computed on the same basis as the "Used" credit figure
  // (the backend's billable requests), so the two can never disagree.
  // Falls back to lifetime requests for a backend that reports no credits.
  const cost = useMemo(() => {
    const price = usage?.pricing;
    if (!usage || !view || !price) return null;
    // Follows whatever traffic is on screen: the key's billed total normally, or
    // the selected market's own requests when the page is filtered to one —
    // credits are a key-level quota and can't answer for a single region.
    const billed = region ? view.totals.lifetime : (usage.credits?.used ?? usage.totals.lifetime);
    const code = /^[A-Z]{3}$/.test(price.currency) ? price.currency : "USD";
    const money = (n: number) =>
      new Intl.NumberFormat("en-US", { style: "currency", currency: code }).format(n);
    return { amount: money((billed / 1000) * price.per1000), rate: money(price.per1000) };
  }, [usage, view, region]);

  // Downloads exactly what is on screen: the same first/last dates the chart is
  // drawing, and the same region it is filtered to — so "what you see is what
  // you get" holds for the region switcher too, not just the date range.
  //
  // The region also goes in the filename. Two sheets for the same week that
  // differ only in market would otherwise land in Downloads under one name, and
  // the second silently becomes "… (1)" with no way to tell them apart.
  const download = useCallback(async () => {
    if (downloading || days.length === 0) return;
    setDownloading(true);
    setDlError(null);

    const from = days[0]!.date;
    const to = days[days.length - 1]!.date;
    const q = new URLSearchParams({ from, to });
    if (region) q.set("region", region);
    if (tz !== "UTC") q.set("tz", tz);
    // Download the same key that is on screen.
    if (selectedKeyId) q.set("k", selectedKeyId);
    try {
      const r = await fetch(`/api/services/${service.slug}/usage/export?${q}`, {
        cache: "no-store",
      });
      if (!r.ok) {
        setDlError("Download failed.");
        return;
      }
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `fastscraping-${service.slug}${region ? `-${region}` : ""}-usage-${from}_${to}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setDlError("Download failed.");
    } finally {
      setDownloading(false);
    }
  }, [downloading, days, service.slug, region, selectedKeyId, tz]);

  // Per-item history: one CSV row per billed job for the dates on screen. The
  // file can be large, so the browser downloads it directly from our route
  // (which streams it from the service) instead of holding it in memory here.
  const ledger = service.kind === "shopee-usage";
  const ledgerDays = days.length;
  const downloadItems = useCallback(() => {
    if (!ledger || ledgerDays === 0 || ledgerDays > 31) return;
    const q = new URLSearchParams({ from: days[0]!.date, to: days[days.length - 1]!.date });
    if (selectedKeyId) q.set("k", selectedKeyId);
    if (tz !== "UTC") q.set("tz", tz);
    const a = document.createElement("a");
    a.href = `/api/services/${service.slug}/billing-csv?${q}`;
    a.target = "_blank";
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [ledger, ledgerDays, days, service.slug, selectedKeyId, tz]);

  const top = Math.max(1, ...days.map((d) => d.total));
  const yOf = (v: number) => PADT + plotH - (v / top) * plotH;
  const colW = days.length ? plotW / days.length : 0;
  const barW = Math.max(3, Math.min(30, colW * 0.6));
  const lblStep = Math.max(1, Math.ceil(days.length / 8));
  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => ({ v: Math.round(top * f), y: yOf(top * f) }));

  const rangeTotal = days.reduce((s, d) => s + d.total, 0);
  const avg = days.length ? rangeTotal / days.length : 0;
  const avgTxt = `avg ${fmtAxis(Math.round(avg))}`;
  const busiest = days.reduce<Point | null>((b, d) => (!b || d.total > b.total ? d : b), null);

  // The heaviest days in view, biggest first — quiet days are not interesting
  // here, so they never make the list. A service with no Job-health card hands
  // the whole right column to this panel, so we fill it with more days rather
  // than leave the list floating in the empty space.
  const busiestDays = useMemo(() => {
    const ranked = days.filter((d) => d.total > 0).sort((a, b) => b.total - a.total);
    return ranked.slice(0, usage?.jobs ? 5 : 8);
  }, [days, usage?.jobs]);
  const today = todayIn(tz);

  // Date picker: the backend reports this month and last day-by-day, on top of
  // the daily window — so offer exactly the span we hold figures for.
  const [pickedDate, setPickedDate] = useState<string>(today);
  const known = useMemo(() => Object.keys(view?.byDate ?? {}).sort(), [view]);
  // The span the calendar may offer: from our earliest figure to today (never a
  // future day, even though byDate zero-fills the rest of the current month).
  const calBounds = useMemo(() => {
    if (!known.length) return { min: today, max: today };
    const last = known[known.length - 1];
    return { min: known[0], max: last < today ? last : today };
  }, [known, today]);
  const picked = view?.byDate[pickedDate] ?? null;

  const credits = usage?.credits ?? null;
  const limits = usage?.limits ?? null;
  const jobs = usage?.jobs ?? null;

  // Does the billable-jobs figure track lifetime? For Shopee/ANA it does: they
  // keep every job, and the request meter only logs delivered (= billable)
  // requests, so jobs.billable ≈ totals.lifetime. Temu prunes its jobs table to
  // a short rolling window (checked live: it held only the last ~30 min, a few
  // hundred rows, while api_usage kept the full ~950k since first request), so
  // there jobs.billable is a recent snapshot, not the lifetime request count. We
  // only let the billable figure stand in for Lifetime, or call it "what you're
  // charged for", when it actually tracks the meter (ratio near 1); when it is a
  // small recent window (ratio ≈ 0) we show the real meter and drop the per-job
  // billing language.
  const billableTracksLifetime =
    jobs?.billable != null &&
    view != null &&
    view.totals.lifetime > 0 &&
    jobs.billable >= view.totals.lifetime * 0.5;

  // Job-health headline figures. Shopee/ANA keep every job, so jobs.billable is
  // the all-time completed/delivered count and the card reads straight from the
  // jobs table. Temu prunes its jobs table to a short recent window, so its
  // all-time delivered count lives in the request meter instead: there Completed
  // (and Success, since Temu has no "not found") tracks Lifetime — the figure the
  // client is billed for and the Lifetime card shows — and the total is that plus
  // the failures/pending still visible in the recent window, so the cells and the
  // success rate still add up.
  const jobHealth = (() => {
    if (!jobs) return null;
    const notFound = jobs.notFound ?? 0;
    const failed = jobs.failed ?? 0;
    const pending = jobs.pending ?? 0;
    const completed = billableTracksLifetime
      ? (jobs.billable ?? jobs.completed)
      : (view?.totals.lifetime ?? jobs.completed);
    const total = billableTracksLifetime ? jobs.total : completed + failed + pending;
    return {
      completed,
      // Only take not-found jobs out where the backend counts them as completed.
      success: jobs.notFoundBilled ? Math.max(0, completed - notFound) : completed,
      notFound,
      failed,
      total,
      pct: total ? (completed / total) * 100 : 0,
    };
  })();

  // "Yesterday" reads straight from byDate (the daily window always holds it).
  const yesterday = useMemo(() => {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }, [today]);
  const yesterdayTotal = view?.byDate[yesterday]?.total ?? 0;

  // A cleaner header: the technical path (platform · region) becomes a small
  // uppercase eyebrow, and the big title is the full service name + "Usage".
  const platLabel = platformLabel(service.platform);
  const displayName = service.name;
  const eyebrow = [
    displayName.toLowerCase() === platLabel.toLowerCase() ? null : platLabel,
    service.region ? regionName(service.region) : null,
    // skip the endpoint when the title already contains it (e.g. "pdp" in "PDP (get_pc)")
    service.endpoint && !displayName.toLowerCase().includes(service.endpoint.toLowerCase())
      ? service.endpoint
      : null,
  ]
    .filter(Boolean)
    .join("  ");

  return (
    <>
      <div className={`ds-head ${!isViewAs && connections.length > 0 ? "ds-head--key" : ""}`}>
        <div className="ds-head-main">
          {eyebrow && <p className="su-eyebrow">{eyebrow}</p>}
          <h1 className="dash-title">
            {displayName} <em>Usage</em>
          </h1>
          <p className="dash-meta">
            owner <b>{usage?.owner ?? "—"}</b> · all times{" "}
            <select
              className="su-tz"
              value={tz}
              onChange={(e) => changeTz(e.target.value)}
              title="Timezone for days, today and the month breakdown"
              aria-label="Dashboard timezone"
            >
              {tzChoices.map((z) => (
                <option key={z} value={z}>
                  {tzLabel(z)}
                </option>
              ))}
            </select>
            {updatedAt && (
              <>
                {" · "}
                <span className="su-live" title="Refreshes on its own every minute">
                  <i className={refreshing ? "is-busy" : ""} />
                  {refreshing ? "updating…" : ago < 5 ? "just now" : `updated ${fmtAgo(ago)} ago`}
                </span>
              </>
            )}
          </p>
        </div>

        {/* Key selector — styled like a stat card, centred in the header. Hidden
            in the admin view-as, which is pinned to one user's own key. */}
        {!isViewAs && connections.length > 0 && (
          <KeySwitcher
            slug={service.slug}
            serviceTitle={title}
            connections={connections}
            selectedKeyId={selectedKeyId}
            prominent
          />
        )}

        {/* Region switcher stays top-right — only for a backend that splits by
            region, and only when there is more than one to switch between. */}
        {regionKeys.length > 0 && (
          <div className="su-controls">
            <div className="su-regions">
              <span className="su-regions-l">Region</span>
              <div className="dash-seg su-regseg">
                <button
                  className={region === null ? "on" : ""}
                  onClick={() => setRegion(null)}
                  title="Every marketplace, stacked"
                >
                  All
                </button>
                {regionKeys.map((code) => (
                  <button
                    key={code}
                    className={region === code ? "on" : ""}
                    onClick={() => setRegion(code)}
                    title={dimLabel(code)}
                  >
                    {/* The chart's colour for this market, so the button and its
                        band in the stack read as the same thing. */}
                    <i className="su-regdot" style={{ background: dimColor(code) }} aria-hidden="true" />
                    {shortRegion(code)}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {error && (
        <div className="su-error">
          <b>{error}</b>
          <span>If your key changed, remove it in Settings and add the new one.</span>
        </div>
      )}

      {/* STAT STRIP */}
      <div className={`dash-stats${cost ? " dash-stats--6" : ""}`}>
        <div className="dash-stat">
          <div className="dash-stat-k">Today</div>
          <div className="dash-stat-v">{view ? nf.format(view.totals.today) : "—"}</div>
          <div className="dash-stat-s">req so far · {tzShort(tz)}</div>
        </div>
        <div className="dash-stat">
          <div className="dash-stat-k">Yesterday</div>
          <div className="dash-stat-v">{view ? nf.format(yesterdayTotal) : "—"}</div>
          <div className="dash-stat-s">full day · {tzShort(tz)}</div>
        </div>
        <div className="dash-stat">
          <div className="dash-stat-k">Last 7 days</div>
          <div className="dash-stat-v">{view ? nf.format(view.totals.last7) : "—"}</div>
          <div className="dash-stat-s">avg {view ? nf.format(Math.round(view.totals.last7 / 7)) : "0"} / day</div>
        </div>
        <div className="dash-stat">
          <div className="dash-stat-k">This month</div>
          <div className="dash-stat-v">{view ? nf.format(view.totals.thisMonth) : "—"}</div>
          <div className="dash-stat-s">rolling 30 days</div>
        </div>
        {/* The dark treatment marks the end of the strip, so it belongs to
            whichever card is last — cost when priced, Lifetime otherwise. */}
        <div className={`dash-stat${cost ? "" : " dash-stat--dark"}`}>
          <div className="dash-stat-k">Lifetime</div>
          {/* When the billable-jobs figure tracks lifetime (Shopee/ANA), show it
              so Lifetime and Job-health "completed" agree — the request meter
              only drifts from it by a handful of in-flight jobs, and the charged
              figure is the honest one. When it doesn't (Temu prunes old jobs, so
              its jobs count is a small recent window), keep the real request
              meter — otherwise Lifetime would read a few hundred next to 950k
              Used. A single-region view has no per-region job split, so it keeps
              the region's request total. */}
          <div className="dash-stat-v">
            {view
              ? nf.format(!region && billableTracksLifetime && jobs ? (jobs.billable ?? jobs.completed) : view.totals.lifetime)
              : "—"}
          </div>
          <div className="dash-stat-s">
            {/* Lifetime next to what the key is allowed in total, so a client
                reads "used X of Y" in one place. */}
            {!region && credits && !credits.unlimited && credits.total
              ? `of ${nf.format(credits.total)} allowed · ${Math.round(((credits.used ?? 0) / credits.total) * 100)}% used`
              : "since first req"}
          </div>
        </div>
        {/* Only when a rate is configured — better no card than a confident $0. */}
        {cost && (
          <div className="dash-stat dash-stat--dark">
            <div className="dash-stat-k">Estimated cost</div>
            <div className="dash-stat-v">{cost.amount}</div>
            <div className="dash-stat-s">{cost.rate} per 1,000 req</div>
          </div>
        )}
      </div>

      {/* CREDITS — only when the backend reports them */}
      {credits && (
        <div className="su-credits">
          {/* Reads the way the maths runs: bought, spent, left. */}
          <div className="su-credit">
            <span className="su-credit-k">Purchased</span>
            <span className="su-credit-v">
              {credits.unlimited ? "—" : credits.total !== null ? nf.format(credits.total) : "—"}
            </span>
          </div>
          <div className="su-credit">
            <span className="su-credit-k">Used</span>
            <span className="su-credit-v">{credits.used !== null ? nf.format(credits.used) : "—"}</span>
          </div>
          <div className="su-credit">
            <span className="su-credit-k">Credits remaining</span>
            <span className={`su-credit-v ${credits.unlimited ? "is-unl" : ""}`}>
              {credits.unlimited ? "Unlimited" : credits.remaining !== null ? nf.format(credits.remaining) : "—"}
            </span>
          </div>
          {!credits.unlimited && credits.total ? (
            <div className="su-credit-bar">
              <span
                style={{ width: `${Math.min(100, Math.max(0, ((credits.used ?? 0) / credits.total) * 100))}%` }}
              />
            </div>
          ) : null}
          {limits && (
            <div className="su-limits">
              {limits.perMinute !== null && <span>{nf.format(limits.perMinute)} / min</span>}
              {limits.perHour !== null && <span>{nf.format(limits.perHour)} / hour</span>}
              {limits.perDay !== null && <span>{nf.format(limits.perDay)} / day</span>}
              {limits.concurrency !== null && <span>{limits.concurrency} concurrent</span>}
            </div>
          )}
          <div className="su-ask">
            Need a different breakdown, such as per region, per hour or per shop?{" "}
            <a href="/dashboard/support?topic=Something%20else">Tell us</a> and we will add it to your report.
          </div>
        </div>
      )}

      <div className="dash-grid">
        {/* CHART */}
        <div className="dash-card su-chartcard">
          <div className="dash-card-h">
            <div className="dash-card-t">
              Traffic overview{" "}
              <small>
                {nf.format(rangeTotal)} requests over {days.length} day{days.length === 1 ? "" : "s"} ·{" "}
                {nf.format(Math.round(avg))} / day average
              </small>
            </div>
            <div className="su-range">
              <div className="dash-seg">
                {RANGES.map((it) => (
                  <button
                    key={it.v}
                    className={!customRange && range === it.v ? "on" : ""}
                    onClick={() => {
                      setRange(it.v);
                      setCustomRange(null);
                      setCalOpen(false);
                    }}
                  >
                    {it.l}
                  </button>
                ))}
                <button
                  className={`su-seg-custom${customRange ? " on" : ""}`}
                  onClick={() => setCalOpen((o) => !o)}
                  title="Pick a custom date range"
                >
                  {customRange ? `${shortDate(customRange.start)} – ${shortDate(customRange.end)}` : "Custom"}
                </button>
              </div>

              {!isViewAs && (
                <button
                  className="su-dl"
                  onClick={download}
                  disabled={downloading || loading || days.length === 0}
                  title="Download this range as an Excel file"
                >
                  <svg className="su-dl-ic" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path
                      d="M8 2v8m0 0L5 7m3 3 3-3M3 12v1a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  {downloading ? "Preparing…" : "Download"}
                </button>
              )}
              {!isViewAs && ledger && (
                <button
                  className="su-dl"
                  onClick={downloadItems}
                  disabled={loading || ledgerDays === 0 || ledgerDays > 31}
                  title={
                    ledgerDays > 31
                      ? "Item history covers up to 31 days. Pick a shorter range."
                      : "One row per billed request: job ID, region, shop ID, item ID, time and result"
                  }
                >
                  <svg className="su-dl-ic" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path
                      d="M8 2v8m0 0L5 7m3 3 3-3M3 12v1a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  Item history (CSV)
                </button>
              )}
              {dlError && <span className="su-dl-err">{dlError}</span>}
              {calOpen && (
                <>
                  <div className="su-cal-scrim" onClick={() => setCalOpen(false)} aria-hidden="true" />
                  <div className="su-cal-pop">
                    <RangeCalendar
                      min={calBounds.min}
                      max={calBounds.max}
                      value={customRange}
                      onApply={(r) => {
                        setCustomRange(r);
                        setCalOpen(false);
                      }}
                      onClose={() => setCalOpen(false)}
                    />
                  </div>
                </>
              )}
            </div>
          </div>

          <div className="dash-chart su-chart">
            {loading ? (
              <Spinner label="loading usage…" />
            ) : rangeTotal === 0 ? (
              <div className="su-nodata">
                <b>No requests in this range</b>
                <span>pick a longer range, or check back once jobs run</span>
              </div>
            ) : (
              <svg viewBox={`0 0 ${VBW} ${VBH}`} preserveAspectRatio="none" onMouseLeave={() => setTip(null)}>
                {/* horizontal grid + y labels */}
                {grid.map((g, i) => (
                  <g key={i}>
                    <line
                      x1={PADL}
                      x2={VBW - PADR}
                      y1={g.y}
                      y2={g.y}
                      stroke="rgba(19,22,19,0.07)"
                      strokeWidth={1}
                    />
                    <text
                      x={PADL - 10}
                      y={g.y + 3}
                      textAnchor="end"
                      fontSize="9.5"
                      fontWeight="500"
                      fontFamily="var(--font-mono)"
                      fill="#5b5676"
                    >
                      {fmtAxis(g.v)}
                    </text>
                  </g>
                ))}

                {days.map((d, i) => {
                  const cx = PADL + colW * (i + 0.5);
                  const isToday = d.date === today;
                  const isTip = tip?.day.date === d.date;
                  let acc = 0;

                  return (
                    <g key={d.date}>
                      {/* hover band, drawn under the bar */}
                      {isTip && (
                        <rect
                          x={cx - colW / 2}
                          y={PADT}
                          width={colW}
                          height={plotH}
                          fill="rgba(19,22,19,0.045)"
                          rx={3}
                        />
                      )}

                      {/* zero days still get a mark, so "nothing happened" reads
                          as a fact rather than a gap in the chart */}
                      {d.total === 0 ? (
                        <line
                          x1={cx - barW / 2}
                          x2={cx + barW / 2}
                          y1={PADT + plotH}
                          y2={PADT + plotH}
                          stroke="#d9d5ec"
                          strokeWidth={2}
                          strokeLinecap="round"
                        />
                      ) : (
                        (dims.length ? dims : ["_"]).map((c) => {
                          const v = c === "_" ? d.total : (d.by[c] ?? 0);
                          if (v <= 0) return null;
                          const h = (v / top) * plotH;
                          const y = yOf(acc + v);
                          acc += v;
                          return (
                            <rect
                              key={c}
                              x={cx - barW / 2}
                              y={y}
                              width={barW}
                              height={Math.max(1.5, h)}
                              fill={c === "_" ? "#4b3fa3" : dimColor(c)}
                              rx={2}
                              opacity={isTip ? 1 : 0.92}
                            />
                          );
                        })
                      )}

                      {/* full-height hit area */}
                      <rect
                        x={cx - colW / 2}
                        y={PADT}
                        width={colW}
                        height={plotH}
                        fill="transparent"
                        onMouseMove={(e) => setTip({ x: e.clientX, y: e.clientY, day: d })}
                      />

                      {(days.length - 1 - i) % lblStep === 0 ? (
                        <text
                          x={cx}
                          y={VBH - 12}
                          textAnchor="middle"
                          fontSize="9.5"
                          fontWeight={isToday ? 700 : 500}
                          fontFamily="var(--font-mono)"
                          fill={isToday ? "#16131f" : "#5b5676"}
                        >
                          {isToday ? "today" : shortDate(d.date)}
                        </text>
                      ) : null}
                    </g>
                  );
                })}

                {/* busiest day gets its number, so the peak is readable without hovering */}
                {busiest && busiest.total > 0 && days.length > 2 && (
                  <text
                    x={PADL + colW * (days.indexOf(busiest) + 0.5)}
                    y={yOf(busiest.total) - 7}
                    textAnchor="middle"
                    fontSize="10"
                    fontWeight="600"
                    fontFamily="var(--font-mono)"
                    fill="#16131f"
                  >
                    {nf.format(busiest.total)}
                  </text>
                )}

                {/* average line — drawn AFTER the bars so a busy day never hides
                    it, with a light plate behind the label so it stays legible
                    where the line crosses a tall bar */}
                {avg > 0 && days.length > 1 && (
                  <g>
                    <line
                      x1={PADL}
                      x2={VBW - PADR}
                      y1={yOf(avg)}
                      y2={yOf(avg)}
                      stroke="#16131f"
                      strokeWidth={1}
                      strokeDasharray="3 4"
                      opacity={0.55}
                    />
                    <rect
                      x={VBW - PADR - avgTxt.length * 5.4 - 6}
                      y={yOf(avg) - 16}
                      width={avgTxt.length * 5.4 + 8}
                      height={13}
                      fill="#ffffff"
                      opacity={0.85}
                      rx={3}
                    />
                    <text
                      x={VBW - PADR - 2}
                      y={yOf(avg) - 6}
                      textAnchor="end"
                      fontSize="9"
                      fontWeight="600"
                      fontFamily="var(--font-mono)"
                      fill="#16131f"
                    >
                      {avgTxt}
                    </text>
                  </g>
                )}

                {/* baseline */}
                <line
                  x1={PADL}
                  x2={VBW - PADR}
                  y1={PADT + plotH}
                  y2={PADT + plotH}
                  stroke="rgba(19,22,19,0.18)"
                  strokeWidth={1}
                />
              </svg>
            )}
          </div>

          {tip && (
            <div className="dash-tip" style={{ left: tip.x, top: tip.y }}>
              {longDate(tip.day.date)}
              {Object.entries(tip.day.by).map(([k, v]) => (
                <div key={k}>
                  {dimLabel(k)} <b>{nf.format(v)}</b>
                </div>
              ))}
              <div>
                total <b>{nf.format(tip.day.total)}</b>
              </div>
            </div>
          )}
        </div>

        {/* RIGHT COLUMN */}
        <div className="dash-col">
          {loading && !usage ? (
            <div className="dash-card su-sidecard">
              <Spinner />
            </div>
          ) : (
            <>
              {jobs && jobHealth && (
                <div className="dash-card">
                  <div className="dash-card-h">
                    <div className="dash-card-t">Job health</div>
                  </div>
                  <div className="dash-health-row">
                    <div className="dash-health-cell">
                      <div className="dash-health-v ok">{nf.format(jobHealth.completed)}</div>
                      <div className="dash-health-l">completed</div>
                    </div>
                    <div className="dash-health-cell">
                      {/* Where not-found jobs are billed (ANA), `completed`
                          already counts them, so pure success = completed − not
                          found. Temu has none. Shopee bills them in Taiwan only,
                          as a completed job, so there success = completed. */}
                      <div className="dash-health-v">
                        {nf.format(jobHealth.success)}
                      </div>
                      <div className="dash-health-l">success</div>
                    </div>
                    {jobs.notFound !== null && (
                      <div className="dash-health-cell">
                        <div className="dash-health-v">{nf.format(jobHealth.notFound)}</div>
                        <div className="dash-health-l">not found</div>
                      </div>
                    )}
                    <div className="dash-health-cell">
                      <div className="dash-health-v bad">{nf.format(jobHealth.failed)}</div>
                      <div className="dash-health-l">failed</div>
                    </div>
                  </div>
                  <div className="dash-meter">
                    <span className="m-ok" style={{ width: jobHealth.total ? `${(jobHealth.completed / jobHealth.total) * 100}%` : "0%" }} />
                    <span className="m-bad" style={{ width: jobHealth.total ? `${(jobHealth.failed / jobHealth.total) * 100}%` : "0%" }} />
                  </div>
                  <div className="dash-meter-s">
                    {jobHealth.total ? (
                      <>
                        <span className="su-succ">{jobHealth.pct.toFixed(1)}%</span> success
                      </>
                    ) : (
                      "no jobs yet"
                    )}{" "}
                    · {nf.format(jobHealth.total)} total
                    {jobs.billable !== null && <> · {nf.format(jobHealth.completed)} billable</>}
                  </div>
                  {jobs.billable !== null && (
                    <div className="su-billnote">
                      {jobs.notFoundBilled ? (
                        <>Completed = success + not found — the jobs you&apos;re charged for. Failed and pending jobs aren&apos;t.</>
                      ) : (
                        <>
                          You&apos;re charged for completed jobs, including products that are sold out, unavailable or removed.
                          In Taiwan that includes products that are not found; in other markets those are free. Failed and
                          pending jobs are always free.
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="dash-card su-topcard">
                <div className="dash-card-h">
                  <div className="dash-card-t">
                    Top usage <small>busiest days in this range</small>
                  </div>
                </div>
                {busiestDays.length === 0 ? (
                  <div className="dash-empty">
                    <div className="dash-empty-t">No activity yet</div>
                    <div className="dash-empty-s">your busiest days will show up here</div>
                  </div>
                ) : (
                  <div className="su-top">
                    {busiestDays.map((d, i) => (
                      <div
                        className="su-top-row"
                        key={d.date}
                        title={Object.entries(d.by)
                          .sort((a, b) => b[1] - a[1])
                          .map(([k, v]) => `${dimLabel(k)} ${nf.format(v)}`)
                          .join(" · ")}
                      >
                        <span className="su-top-rank">{i + 1}</span>
                        <span className="su-top-date">{shortDate(d.date)}</span>
                        <span className="su-top-bar">
                          <span style={{ width: `${(d.total / busiestDays[0].total) * 100}%` }} />
                        </span>
                        <span className="su-top-n">{nf.format(d.total)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* DAY BREAKDOWN — full width under the grid */}
      {usage && (
        <div className="dash-card su-day">
          <div className="dash-card-h">
            <div className="dash-card-t">
              Day breakdown <small>requests on a specific date ({tzShort(tz)})</small>
            </div>
            <div className="su-daypick">
              <button type="button" className="su-date" onClick={() => setDayCalOpen((o) => !o)}>
                {longDate(pickedDate)}
              </button>
              {dayCalOpen && (
                <>
                  <div className="su-cal-scrim" onClick={() => setDayCalOpen(false)} aria-hidden="true" />
                  <div className="su-cal-pop su-cal-pop--up">
                    <RangeCalendar
                      single
                      min={calBounds.min}
                      max={calBounds.max}
                      value={{ start: pickedDate, end: pickedDate }}
                      onApply={(r) => {
                        setPickedDate(r.start);
                        setDayCalOpen(false);
                      }}
                      onClose={() => setDayCalOpen(false)}
                    />
                  </div>
                </>
              )}
            </div>
          </div>

          <div className="su-day-body">
            <div className="su-day-n">
              <span className="su-day-v">{nf.format(picked?.total ?? 0)}</span>
              <span className="su-day-s">
                requests on <b>{pickedDate}</b>
                {!picked && " · no figures held for this date"}
                {picked && picked.total === 0 && " · no activity"}
              </span>
            </div>

            {picked && picked.total > 0 && (
              <div className="su-day-split">
                {Object.entries(picked.by)
                  .sort((a, b) => b[1] - a[1])
                  .map(([k, v]) => (
                    <span className="su-day-chip" key={k}>
                      <i style={{ background: dimColor(k) }} />
                      {dimLabel(k)} <b>{nf.format(v)}</b>
                    </span>
                  ))}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
