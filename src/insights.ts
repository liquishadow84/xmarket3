// Live-data anomaly detection for the terminal: price jumps, correlation breaks,
// and source divergence (the same DIV rule used by the live graph).
// Every anomaly is computed only from the live focus rows and the quote snapshot.

export interface LiveAnomaly {
  id: string;
  kind: 'jump' | 'corr' | 'div';
  severity: 'high' | 'medium';
  key: string;
  key2?: string;
  date?: string;
  label: string;
  title: string;
  detail: string;
  pct?: number;
  value?: number;
  sources?: Array<{ src: string; v: number; diffPct: number }>;
}

interface RowLike {
  key?: unknown;
  label?: unknown;
  unit?: unknown;
  status?: unknown;
  series30?: unknown;
  latest?: unknown;
}

interface QuoteLike {
  v?: unknown;
  ts?: unknown;
  src?: unknown;
  cad?: unknown;
}

const INST_LABELS: Record<string, string> = {
  LME_3M: 'فیوچرز آلومینیوم لندن (۳ماهه)',
  LME_CASH: 'قیمت روز آلومینیوم لندن (نقدی)',
  LME_STOCK: 'حجم آلومینیوم عرضه‌شدهٔ روز (LME)',
  SHFE_AO: 'فیوچرز آلومینای شانگهای',
  UST10: 'بازده اوراق ۱۰سالهٔ آمریکا',
  US_FFR: 'نرخ بهرهٔ آمریکا',
  USDCNY: 'نرخ ارز USD/CNY',
  EURUSD: 'نرخ ارز EUR/USD',
  DXY: 'شاخص دلار',
  BRENT: 'نفت برنت',
};

function seriesOf(row: RowLike): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  if (!Array.isArray(row.series30)) return out;
  for (const p of row.series30) {
    if (!Array.isArray(p) || p.length < 2) continue;
    const d = String(p[0]).slice(0, 10);
    const v = Number(p[1]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(v)) out.push([d, v]);
  }
  return out;
}

function dailyReturns(pts: Array<[string, number]>): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1][1];
    const b = pts[i][1];
    if (a > 0) out.push([pts[i][0], (b - a) / a]);
  }
  return out;
}

function corr(a: Array<[string, number]>, b: Array<[string, number]>): { r: number; n: number } | null {
  const mb = new Map(b.map((x) => [x[0], x[1]]));
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [d, v] of a) {
    if (mb.has(d)) {
      xs.push(v);
      ys.push(mb.get(d) as number);
    }
  }
  const n = xs.length;
  if (n < 5) return null;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    dx += (xs[i] - mx) ** 2;
    dy += (ys[i] - my) ** 2;
  }
  if (!dx || !dy) return null;
  return { r: num / Math.sqrt(dx * dy), n };
}

const fmt = (n: number, d = 2): string => {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  const s = Math.abs(v) >= 1000 ? v.toFixed(0) : v.toFixed(d);
  return s;
};

export function detectAnomalies(
  rows: Array<Record<string, unknown>>,
  snapshot: Record<string, Record<string, QuoteLike>> | null | undefined,
  instruments?: Record<string, { unit?: string; freq?: string }>,
): LiveAnomaly[] {
  const out: LiveAnomaly[] = [];
  const ok = (rows as unknown as RowLike[]).filter(
    (r) => r && String(r.status) === 'ok' && Array.isArray(r.series30) && (r.series30 as unknown[]).length >= 3,
  );
  // shfe_ao_offer mirrors shfe_ao (same underlying series), keep one row per series.
  const unique = ok.filter((r) => String(r.key) !== 'shfe_ao_offer');
  const labelOf = (r: RowLike): string => String(r.label || r.key || '—');

  // 1) Price jumps: largest daily move in the 30-day series above max(2.5%, 2.2 sigma).
  const jumps: LiveAnomaly[] = [];
  for (const r of unique) {
    const pts = seriesOf(r);
    if (pts.length < 5) continue;
    const rets = dailyReturns(pts);
    const vals = rets.map((x) => x[1]);
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) * (b - mean), 0) / vals.length);
    const thr = Math.max(2.5, 2.2 * sd);
    let best: { date: string; pct: number; prev: number; val: number } | null = null;
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1][1];
      const val = pts[i][1];
      if (!(prev > 0)) continue;
      const pct = ((val - prev) / prev) * 100;
      if (Math.abs(pct) >= thr && (!best || Math.abs(pct) > Math.abs(best.pct))) {
        best = { date: pts[i][0], pct, prev, val };
      }
    }
    if (!best) continue;
    const unit = String(r.unit || '');
    const dir = best.pct >= 0 ? 'افزایش' : 'کاهش';
    const p = Number(best.pct.toFixed(2));
    jumps.push({
      id: `jump_${String(r.key)}_${best.date}`,
      kind: 'jump',
      severity: Math.abs(p) >= 5 ? 'high' : 'medium',
      key: String(r.key),
      date: best.date,
      label: labelOf(r),
      title: `پرش قیمت: ${labelOf(r)}`,
      detail: `${dir} روزانهٔ ${p > 0 ? '+' : ''}${p}٪ در ${best.date} (از ${fmt(best.prev)} به ${fmt(best.val)} ${unit}). آستانهٔ تشخیص ${thr.toFixed(1)}٪ (نوسان معمول روزانه ${sd.toFixed(2)}٪).`,
      pct: p,
      value: best.val,
    });
  }
  jumps.sort((a, b) => Math.abs(b.pct || 0) - Math.abs(a.pct || 0));
  out.push(...jumps.slice(0, 3));

  // 2) Correlation break: strong 30-day co-movement that weakens or flips in the last 10 sessions.
  const retsByKey = new Map<string, Array<[string, number]>>();
  for (const r of unique) retsByKey.set(String(r.key), dailyReturns(seriesOf(r)));
  const keys = Array.from(retsByKey.keys());
  const breaks: Array<{ a: RowLike; b: RowLike; full: number; last: number; drop: number }> = [];
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      const a = retsByKey.get(keys[i]) || [];
      const b = retsByKey.get(keys[j]) || [];
      const full = corr(a, b);
      if (!full || full.n < 10) continue;
      const last = corr(a.slice(-10), b.slice(-10));
      if (!last || last.n < 6) continue;
      const drop = Math.abs(full.r - last.r);
      const weakOrFlip = Math.abs(last.r) < 0.3 || full.r * last.r < 0;
      if (Math.abs(full.r) >= 0.35 && weakOrFlip && drop >= 0.35) {
        const ra = unique.find((r) => String(r.key) === keys[i]) as RowLike;
        const rb = unique.find((r) => String(r.key) === keys[j]) as RowLike;
        breaks.push({ a: ra, b: rb, full: full.r, last: last.r, drop });
      }
    }
  }
  breaks.sort((x, y) => y.drop - x.drop);
  for (const b of breaks.slice(0, 2)) {
    out.push({
      id: `corr_${String(b.a.key)}_${String(b.b.key)}`,
      kind: 'corr',
      severity: b.full * b.last < 0 ? 'high' : 'medium',
      key: String(b.a.key),
      key2: String(b.b.key),
      label: `${labelOf(b.a)} ↔ ${labelOf(b.b)}`,
      title: `شکست همبستگی: ${labelOf(b.a)} و ${labelOf(b.b)}`,
      detail: `همبستگی بازده روزانه در ۳۰ روز ${b.full.toFixed(2)} بود و در ۱۰ جلسهٔ آخر به ${b.last.toFixed(2)} رسید (تغییر ${b.drop.toFixed(2)}).`,
    });
  }

  // 3) Source divergence (DIV): same rule as the live graph.
  //    Latest quote is the reference; older-but-fresh quotes from other sources are compared.
  if (snapshot) {
    for (const [id, per] of Object.entries(snapshot)) {
      if (!per || typeof per !== 'object') continue;
      const list: Array<{ src: string; v: number; ts: number; cad: string }> = [];
      for (const [src, q] of Object.entries(per)) {
        if (!q || typeof q !== 'object') continue;
        const v = Number(q.v);
        if (!Number.isFinite(v)) continue;
        const ts = Date.parse(String(q.ts ?? '')) || 0;
        list.push({ src, v, ts, cad: String(q.cad || '') });
      }
      if (list.length < 2) continue;
      list.sort((x, y) => y.ts - x.ts);
      const best = list[0];
      const unit = String(instruments?.[id]?.unit || '');
      const freq = String(instruments?.[id]?.freq || '');
      const tol = unit === '%' ? 2 : freq === 'rt' || best.cad === 'rt' ? 0.6 : 1.5;
      const divs: Array<{ src: string; v: number; diffPct: number }> = [];
      for (let k = 1; k < list.length; k++) {
        const q = list[k];
        if (q.src === best.src) continue;
        if (best.ts && q.ts && Math.abs(best.ts - q.ts) > 24 * 3600_000) continue;
        if (Math.abs(best.v) < 1e-9) continue;
        const diffPct = (Math.abs(q.v - best.v) / Math.abs(best.v)) * 100;
        if (diffPct > tol) divs.push({ src: q.src, v: q.v, diffPct: Number(diffPct.toFixed(2)) });
      }
      if (!divs.length) continue;
      const row = (rows as unknown as RowLike[]).find((r) => String(r.key) === id || String(r.key) === id.toLowerCase());
      const label = row ? labelOf(row) : INST_LABELS[id] || id;
      divs.sort((x, y) => y.diffPct - x.diffPct);
      out.push({
        id: `div_${id}`,
        kind: 'div',
        severity: 'medium',
        key: id,
        label,
        title: `واگرایی بین منابع (DIV): ${label}`,
        detail: `منبع مرجع ${best.src} مقدار ${fmt(best.v)} را گزارش کرده؛ ${divs.map((d) => `${d.src}: ${fmt(d.v)} (اختلاف ${d.diffPct}٪)`).join('، ')}. آستانهٔ واگرایی ${tol}٪ است.`,
        value: best.v,
        sources: [{ src: best.src, v: best.v, diffPct: 0 }, ...divs],
      });
    }
  }

  return out;
}
