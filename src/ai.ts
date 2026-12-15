// Shared client for the Jarvis AI provider (Responses API only, stream required).
// Used by the Node gateway (server.ts) and the deployed Worker (sites/app.ts).
import type { LiveAnomaly } from './insights.ts';

export const AI_MODEL = 'gpt-6-astra';
export const AI_FALLBACK_MODEL = 'gpt-6.1-sol';

export interface AiEnv {
  ALX_JARVIS_KEY?: string;
  ALX_JARVIS_BASE_URL?: string;
}

export interface JarvisResult {
  ok: boolean;
  status: number;
  model: string;
  provider: string;
  reply?: string;
  error?: string;
}

export interface AiNewsItem {
  title?: string;
  summary?: string;
  src?: string;
  t?: string | number;
  url?: string;
}

export interface AiHistoryItem {
  role?: string;
  content?: string;
}

export interface AiRequest {
  task?: string;
  prompt?: string;
  history?: AiHistoryItem[];
  news?: AiNewsItem[];
  stream?: boolean;
  target?: string;
  key?: string;
  id?: string;
  date?: string;
  window?: number;
}

export function aiTarget(env: AiEnv): { key: string; base: string } {
  return {
    key: (env.ALX_JARVIS_KEY || '').trim(),
    base: (env.ALX_JARVIS_BASE_URL || 'https://jarvisai.to/v1').replace(/\/+$/, ''),
  };
}

interface StreamOutcome {
  ok: boolean;
  status: number;
  reply?: string;
  error?: string;
}

interface SseAccum {
  reply: string;
  doneText: string;
  streamError: string;
}

function feedSseLine(acc: SseAccum, line: string, onDelta?: (delta: string) => void): void {
  const t = line.trim();
  if (!t.startsWith('data:')) return;
  const data = t.slice(5).trim();
  if (!data || data === '[DONE]') return;
  try {
    const ev = JSON.parse(data) as {
      type?: string;
      delta?: string;
      text?: string;
      error?: { message?: string };
      response?: { error?: { message?: string }; output?: Array<{ content?: Array<{ text?: string }> }> };
    };
    if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
      acc.reply += ev.delta;
      if (onDelta) onDelta(ev.delta);
    } else if (ev.type === 'response.output_text.done' && typeof ev.text === 'string') acc.doneText += ev.text;
    else if (ev.type === 'response.failed' || ev.type === 'error') {
      acc.streamError = ev?.response?.error?.message || ev?.error?.message || 'upstream stream error';
    } else if (ev.type === 'response.completed' && !acc.reply && !acc.doneText) {
      const parts: string[] = [];
      for (const item of ev.response?.output || []) {
        for (const c of item.content || []) if (typeof c.text === 'string') parts.push(c.text);
      }
      if (parts.length) acc.doneText = parts.join('');
    }
  } catch {
    // ignore non-JSON SSE lines
  }
}

async function callResponses(
  base: string,
  key: string,
  model: string,
  input: string,
  maxTokens: number,
  onDelta?: (delta: string) => void,
): Promise<StreamOutcome> {
  const r = await fetch(`${base}/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input, max_output_tokens: maxTokens, stream: true }),
  });
  if (!r.ok) {
    const text = await r.text();
    let detail = text.slice(0, 500);
    try {
      const j = JSON.parse(text) as { error?: { message?: string } };
      if (j?.error?.message) detail = j.error.message;
    } catch {
      // keep raw text
    }
    return { ok: false, status: r.status, error: detail };
  }
  const acc: SseAccum = { reply: '', doneText: '', streamError: '' };
  if (onDelta && r.body) {
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        feedSseLine(acc, buf.slice(0, nl), onDelta);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
      }
    }
    buf += dec.decode();
    if (buf) feedSseLine(acc, buf, onDelta);
  } else {
    const text = await r.text();
    for (const line of text.split(/\r?\n/)) feedSseLine(acc, line);
  }
  const reply = acc.reply || acc.doneText;
  if (!reply && acc.streamError) return { ok: false, status: 502, error: acc.streamError };
  if (!reply) return { ok: false, status: 502, error: 'empty reply from AI provider' };
  return { ok: true, status: 200, reply: reply.trim() };
}

function shouldFallback(status: number, error: string): boolean {
  if (status === 401 || status === 403 || status === 429) return false;
  if (status === 400 || status === 404 || status === 409 || status === 503 || status === 502 || status === 500) return true;
  return /paused|unavailable|not found|unsupported|does not exist|no available|overload|try again|switch/i.test(error);
}

// Calls the Responses API with gpt-6-astra and falls back to gpt-6.1-sol if the
// requested model is paused or rejected upstream. Deltas are forwarded when onDelta is set.
async function respondWithFallback(
  env: AiEnv,
  input: string,
  maxOutputTokens: number,
  onDelta?: (delta: string) => void,
): Promise<JarvisResult> {
  const { key, base } = aiTarget(env);
  if (!key) {
    return { ok: false, status: 503, model: AI_MODEL, provider: base, error: 'ALX_JARVIS_KEY is not set' };
  }
  const models = [AI_MODEL, AI_FALLBACK_MODEL];
  let last: StreamOutcome = { ok: false, status: 502, error: 'no model attempted' };
  let usedModel = AI_MODEL;
  for (const model of models) {
    usedModel = model;
    let emitted = false;
    const cb = onDelta
      ? (d: string) => {
          emitted = true;
          onDelta(d);
        }
      : undefined;
    try {
      last = await callResponses(base, key, model, input, maxOutputTokens, cb);
    } catch (e) {
      last = { ok: false, status: 502, error: e instanceof Error ? e.message : String(e) };
    }
    if (last.ok) return { ok: true, status: 200, model, provider: base, reply: last.reply };
    if (emitted) break; // partial output was already sent; do not retry with another model
    if (!shouldFallback(last.status, last.error || '')) break;
  }
  return { ok: false, status: last.status || 502, model: usedModel, provider: base, error: last.error || 'AI request failed' };
}

export function jarvisRespond(env: AiEnv, input: string, maxOutputTokens = 1000): Promise<JarvisResult> {
  return respondWithFallback(env, input, maxOutputTokens);
}

export function jarvisRespondStream(
  env: AiEnv,
  input: string,
  maxOutputTokens: number,
  onDelta: (delta: string) => void,
): Promise<JarvisResult> {
  return respondWithFallback(env, input, maxOutputTokens, onDelta);
}

export function formatMarketRows(rows: Array<Record<string, unknown>>, generatedAt?: string): string {
  const fmt = (v: unknown, unit = ''): string => {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    return `${Number(v)}${unit ? ' ' + unit : ''}`;
  };
  const pct = (v: unknown): string => {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    const n = Number(v);
    return `${n > 0 ? '+' : ''}${n}٪`;
  };
  const lines: string[] = [];
  if (generatedAt) lines.push(`زمان تولید داده: ${generatedAt}`);
  for (const r of rows) {
    if (String(r.status) !== 'ok') {
      lines.push(`- ${r.label}: بدون داده (${r.note || 'منبع متصل نیست'})`);
      continue;
    }
    lines.push(
      `- ${r.label}${r.sub ? ' (' + r.sub + ')' : ''}: ${fmt(r.latest, String(r.unit || ''))} | تغییر ۷روزه: ${pct(r.change7)} | تغییر ۳۰روزه: ${pct(r.change30)} | منبع: ${r.src || '—'} | زمان: ${r.asOf || '—'}`,
    );
    const ex = r.extra as Record<string, unknown> | undefined;
    if (ex && ex.latest !== null && ex.latest !== undefined) {
      lines.push(
        `  ↳ ${ex.label}: ${fmt(ex.latest, String(ex.unit || ''))} | ۷روزه: ${pct(ex.change7)} | ۳۰روزه: ${pct(ex.change30)}`,
      );
    }
  }
  return lines.join('\n');
}

export function formatNewsList(items: AiNewsItem[], limit = 25): string {
  const lines: string[] = [];
  let i = 0;
  for (const n of items) {
    const title = String(n.title || '').trim();
    if (!title) continue;
    i++;
    if (i > limit) break;
    let when = '';
    if (n.t !== undefined) {
      const ms = typeof n.t === 'number' ? n.t : Date.parse(String(n.t));
      if (Number.isFinite(ms)) when = new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
    }
    const sum = String(n.summary || '').trim().replace(/\s+/g, ' ').slice(0, 280);
    lines.push(`${i}. ${when ? '[' + when + '] ' : ''}${title}${sum ? ' — ' + sum : ''}${n.src ? ' (' + n.src + ')' : ''}`);
  }
  return lines.join('\n');
}

const SYSTEM =
  'تو دستیار هوشمند «ترمینال آلومینیوم ALX» هستی؛ متخصص بازار آلومینیوم، آلومینا، بوکسیت، انرژی، نرخ ارز و ریسک‌های عرضه و ژئوپلیتیک. ' +
  'همیشه فارسی روان، دقیق و ساختاریافته پاسخ بده. فقط بر پایهٔ داده‌های ارائه‌شده و دانش عمومی بازار تحلیل کن و هرگز عدد یا قیمتی را که در داده نیست نساز. ' +
  'اگر داده‌ای موجود نیست صریح بگو. خروجی تو تحلیل اطلاعاتی است، نه توصیهٔ سرمایه‌گذاری.';

const TRANSLATE =
  'تو مترجم حرفه‌ای اخبار مالی و کالایی به فارسی هستی. عنوان و خلاصهٔ خبر زیر را دقیق و روان به فارسی ترجمه کن، اصطلاحات تخصصی را درست معادل‌سازی کن و سپس در یک خط پیامد احتمالی خبر را برای بازار آلومینیوم و آلومینا بنویس. ' +
  'قالب پاسخ را دقیقاً این‌گونه نگه دار:\nعنوان: ...\nخلاصه: ...\nپیامد: ...';

export function buildAiInput(
  body: AiRequest,
  data: { market: string; news: string },
): { task: string; input: string; maxTokens: number } {
  const rawTask = String(body.task || 'chat').toLowerCase();
  const task = ['chat', 'market', 'news', 'translate'].includes(rawTask) ? rawTask : 'chat';
  const prompt = String(body.prompt || '').trim().slice(0, 4000);

  if (task === 'translate') {
    const item = (body.news && body.news[0]) || null;
    const title = String(item?.title || prompt || '').slice(0, 2000);
    const summary = String(item?.summary || '').slice(0, 3000);
    const src = String(item?.src || '');
    const input =
      `${TRANSLATE}\n\nخبر:\nعنوان: ${title}\n${summary ? 'خلاصه: ' + summary + '\n' : ''}${src ? 'منبع: ' + src + '\n' : ''}`;
    return { task, input, maxTokens: 700 };
  }

  if (task === 'news') {
    const input =
      `${SYSTEM}\n\n` +
      `مأموریت: از میان آخرین خبرهای زیر، یک خلاصهٔ یکپارچه و تحلیل‌شده بنویس. خبرها را موضوعی گروه‌بندی کن (عرضه/آلومینا، تقاضا/چین، سیاست و تعرفه، انرژی و حمل، کلان و ارز)، خبرها و رویدادهای مهم را برجسته کن، سوگیری کلی بازار را مشخص کن و در پایان فهرست کوتاهی از موارد نیازمند پایش بده. ` +
      `فقط از همین خبرها و داده‌های بازار استفاده کن.\n\n` +
      `داده‌های زندهٔ بازار:\n${data.market || '—'}\n\n` +
      `آخرین خبرها:\n${data.news || '—'}\n` +
      `${prompt ? '\nتمرکز درخواستی کاربر: ' + prompt + '\n' : ''}\nپاسخ فارسی:`;
    return { task, input, maxTokens: 1400 };
  }

  if (task === 'market') {
    const input =
      `${SYSTEM}\n\n` +
      `مأموریت: تحلیل یکپارچهٔ وضعیت فعلی بازار را در چهار بخش بنویس: ۱) تصویر کلی ۲) تغییرات و واگرایی‌های مهم (به تغییرات ۷ و ۳۰ روزه و منبع هر شاخص اشاره کن) ۳) محرک‌ها و ریسک‌های پیشرو ۴) موارد نیازمند پایش. ` +
      `اگر ردیفی بدون داده است آن را به‌عنوان محدودیت داده ذکر کن.\n\n` +
      `داده‌های زندهٔ بازار:\n${data.market || '—'}\n` +
      `${prompt ? '\nتمرکز درخواستی کاربر: ' + prompt + '\n' : ''}\nپاسخ فارسی:`;
    return { task, input, maxTokens: 1500 };
  }

  const hist = (body.history || [])
    .filter((m) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-8)
    .map((m) => `${m.role === 'user' ? 'کاربر' : 'دستیار'}: ${String(m.content).slice(0, 1600)}`)
    .join('\n');
  const input =
    `${SYSTEM}\n\n` +
    `داده‌های زندهٔ ترمینال (منبع معتبر همین برنامه):\n${data.market || '—'}\n\n` +
    `آخرین خبرها:\n${data.news || '—'}\n\n` +
    `${hist ? 'گفتگوی قبلی:\n' + hist + '\n\n' : ''}` +
    `قواعد پاسخ داده‌محور: اگر پاسخ به مقدار، تغییر یا مقایسهٔ شاخص‌ها مربوط است، حتماً یک جدول کوچک Markdown با ستون‌های «شاخص | مقدار | تغییر ۷ روزه | تغییر ۳۰ روزه | منبع» بده و نام همان ردیف‌های دادهٔ زندهٔ بالا را ذکر کن. فقط اعداد موجود در دادهٔ بالا را بنویس و هیچ عددی نساز. اگر داده‌ای برای بخشی از پرسش نیست صریح بگو.\n\n` +
    `درخواست کاربر:\n${prompt || 'وضعیت بازار را خلاصه کن'}\n\nپاسخ فارسی:`;
  return { task, input, maxTokens: 1200 };
}

// --------------------------------------------------------------------------- explain (row / chart point)
// Both the Worker and the Node gateway pass a focus row in the same shape:
// { key, label, sub, unit, status, latest, src, asOf, change7, delta7, change30, delta30, series7, series30, extra }.

export interface ExplainResult {
  ok: boolean;
  status?: number;
  error?: string;
  input?: string;
  followups?: string[];
}

const EXPLAIN_SYSTEM =
  SYSTEM +
  ' در این حالت فقط دادهٔ ارائه‌شده را توضیح می‌دهی. هیچ عدد، قیمت، تاریخ یا درصدی که در دادهٔ ارائه‌شده نیست نساز. اگر دادهٔ لازم نیست صریح بگو.';

function pctText(v: unknown): string {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n}٪`;
}

function seriesLine(pts: unknown, markDate?: string): string {
  if (!Array.isArray(pts) || !pts.length) return '—';
  const out: string[] = [];
  for (const p of pts) {
    if (!Array.isArray(p) || p.length < 2) continue;
    const d = String(p[0]).slice(0, 10);
    const v = Number(p[1]);
    if (!Number.isFinite(v)) continue;
    out.push(`${d}: ${v}${markDate && d === markDate ? ' ← نقطهٔ انتخاب‌شده' : ''}`);
  }
  return out.join(' | ') || '—';
}

function rowBlock(row: Record<string, unknown>): string {
  const ex = row.extra as Record<string, unknown> | null | undefined;
  const unit = String(row.unit || '');
  const lines = [
    `شاخص: ${row.label ?? row.key ?? '—'}${row.sub ? ` (${row.sub})` : ''}`,
    `واحد: ${unit || '—'}`,
    `آخرین مقدار: ${row.latest ?? '—'}${unit ? ` ${unit}` : ''}`,
    `زمان داده: ${row.asOf || '—'}`,
    `منبع: ${row.src || '—'}`,
    `تغییر ۷ روزه: ${pctText(row.change7)}${row.delta7 !== null && row.delta7 !== undefined ? ` (تغییر مقدار: ${row.delta7})` : ''}`,
    `تغییر ۳۰ روزه: ${pctText(row.change30)}${row.delta30 !== null && row.delta30 !== undefined ? ` (تغییر مقدار: ${row.delta30})` : ''}`,
    `سری ۳۰ روزه (تاریخ: مقدار): ${seriesLine(row.series30)}`,
  ];
  if (row.bid !== null && row.bid !== undefined && row.ask !== null && row.ask !== undefined) {
    lines.push(`خرید / فروش: ${row.bid} / ${row.ask}`);
  }
  if (ex && ex.latest !== null && ex.latest !== undefined) {
    lines.push(
      `شاخص مکمل — ${ex.label || '—'}: آخرین ${ex.latest}${ex.unit ? ` ${ex.unit}` : ''} | تغییر ۷ روزه ${pctText(ex.change7)} | تغییر ۳۰ روزه ${pctText(ex.change30)} | منبع ${ex.src || '—'} | سری ۳۰ روزه: ${seriesLine(ex.series30)}`,
    );
  }
  return lines.join('\n');
}

// Builds a grounded Persian prompt for the selected indicator row or a selected chart point.
// The model only sees numbers from the live focus payload and news passed in by the server.
export function buildExplainInput(
  body: AiRequest,
  row: Record<string, unknown>,
  allRows: Array<Record<string, unknown>>,
  generatedAt: string | undefined,
  market: string,
  news: string,
): ExplainResult {
  if (!row || String(row.status) !== 'ok') {
    return { ok: false, status: 422, error: 'برای این شاخص دادهٔ زنده‌ای موجود نیست.' };
  }
  const label = String(row.label || row.key || body.key || body.id || 'شاخص');
  const target = String(body.target || 'row') === 'point' ? 'point' : 'row';
  const unit = String(row.unit || '');
  const focus = String(body.prompt || '').trim().slice(0, 500);
  const marketAll = formatMarketRows(allRows, generatedAt);
  const newsBlock = news
    ? `آخرین خبرها (برای زمینه؛ فقط اگر رویداد هم‌زمان یا مرتبط در همین فهرست هست به آن اشاره کن):\n${news}`
    : 'آخرین خبرها: —';
  const common =
    `داده‌های زندهٔ کل ترمینال (برای مقایسه):\n${marketAll || '—'}\n\n` +
    `${newsBlock}\n` +
    `${focus ? `\nتمرکز درخواستی کاربر: ${focus}\n` : ''}`;

  if (target === 'point') {
    const date = String(body.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return { ok: false, status: 400, error: 'تاریخ نقطهٔ انتخاب‌شده نامعتبر است.' };
    }
    const s30 = Array.isArray(row.series30) ? (row.series30 as unknown[]) : [];
    const s7 = Array.isArray(row.series7) ? (row.series7 as unknown[]) : [];
    const pick = (list: unknown[]): number => {
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        if (Array.isArray(p) && String(p[0]).slice(0, 10) === date && Number.isFinite(Number(p[1]))) return i;
      }
      return -1;
    };
    let series = s30;
    let idx = pick(s30);
    if (idx < 0) {
      series = s7;
      idx = pick(s7);
    }
    if (idx < 0) {
      return { ok: false, status: 404, error: `نقطه‌ای با تاریخ ${date} در دادهٔ زندهٔ این شاخص پیدا نشد.` };
    }
    const valAt = (i: number): number => Number((series[i] as unknown[])[1]);
    const v = valAt(idx);
    const prev = idx > 0 ? valAt(idx - 1) : null;
    const next = idx < series.length - 1 ? valAt(idx + 1) : null;
    const first = valAt(0);
    const fromFirst = first > 0 ? Number((((v - first) / first) * 100).toFixed(2)) : null;
    const prevPct = prev !== null && prev > 0 ? Number((((v - prev) / prev) * 100).toFixed(2)) : null;
    const nextPct = next !== null && v > 0 ? Number((((next - v) / v) * 100).toFixed(2)) : null;
    const vals: number[] = [];
    for (let i = 0; i < series.length; i++) {
      const x = valAt(i);
      if (Number.isFinite(x)) vals.push(x);
    }
    const hi = vals.length ? Math.max(...vals) : v;
    const lo = vals.length ? Math.min(...vals) : v;
    const pos = hi > lo ? Number((((v - lo) / (hi - lo)) * 100).toFixed(1)) : 50;
    const win = Number(body.window) === 7 ? 7 : 30;
    const block = [
      `شاخص: ${label}${row.sub ? ` (${row.sub})` : ''}`,
      `واحد: ${unit || '—'}`,
      `نقطهٔ انتخاب‌شده: تاریخ ${date}، مقدار ${v}${unit ? ` ${unit}` : ''}`,
      `تغییر نسبت به نقطهٔ قبل: ${prev !== null ? `${prev} → ${v} (${pctText(prevPct)})` : 'نقطهٔ اول بازه است'}`,
      `تغییر نسبت به نقطهٔ بعد: ${next !== null ? `${v} → ${next} (${pctText(nextPct)})` : 'آخرین نقطهٔ بازه است'}`,
      `تغییر از ابتدای بازه تا این نقطه: ${pctText(fromFirst)} (پایه: ${first})`,
      `سقف / کف بازه: ${hi} / ${lo}؛ جایگاه این نقطه در بازه: ${pos}٪`,
      `آخرین مقدار فعلی شاخص: ${row.latest ?? '—'}${unit ? ` ${unit}` : ''} | تغییر ۷ روزه ${pctText(row.change7)} | تغییر ۳۰ روزه ${pctText(row.change30)} | منبع ${row.src || '—'} | زمان ${row.asOf || '—'}`,
      `سری کامل بازه (تاریخ: مقدار): ${seriesLine(series, date)}`,
    ].join('\n');
    const input =
      `${EXPLAIN_SYSTEM}\n\n` +
      `مأموریت: به پرسش «چرا این‌جا؟» برای نقطهٔ انتخاب‌شده روی نمودار شاخص زیر پاسخ بده. ساختار پاسخ:\n` +
      `۱) این نقطه چه چیزی را نشان می‌دهد (تاریخ، مقدار، جایگاه آن در سقف و کف بازه، بازهٔ نمایش ${win} روزه)\n` +
      `۲) مسیر قیمت قبل و بعد از این نقطه بر پایهٔ سری ارائه‌شده\n` +
      `۳) اگر خبر هم‌زمان یا نزدیک در فهرست خبرها هست به آن اشاره کن؛ اگر خبر مرتبطی در داده نیست صریح بگو که رویداد هم‌زمانی در خبرها ثبت نشده و علت را قطعی نکن\n` +
      `۴) اهمیت این نقطه برای بازار آلومینیوم و آلومینا\n` +
      `۵) یک نکتهٔ کوتاه برای پایش\n` +
      `قواعد: فقط از اعداد ارائه‌شده استفاده کن. پاسخ فارسی، روان و حدود ۱۵۰ تا ۲۲۰ کلمه. توصیهٔ سرمایه‌گذاری نده.\n\n` +
      `دادهٔ نقطه و شاخص:\n${block}\n\n${common}\nپاسخ فارسی:`;
    return {
      ok: true,
      input,
      followups: [
        `روند ${label} بعد از ${date} چه بود؟`,
        `مقایسهٔ ${label} با شاخص‌های دیگر در همین بازه`,
        `اثر این حرکت ${label} بر بازار آلومینیوم چیست؟`,
      ],
    };
  }

  const block = rowBlock(row);
  const input =
    `${EXPLAIN_SYSTEM}\n\n` +
    `مأموریت: شاخص زیر را برای کاربر توضیح بده. ساختار پاسخ:\n` +
    `۱) این شاخص چیست و چه چیزی را نشان می‌دهد (کوتاه)\n` +
    `۲) وضعیت فعلی بر پایهٔ اعداد ارائه‌شده (آخرین مقدار، تغییر ۷ و ۳۰ روزه، منبع و زمان داده)\n` +
          `۳) علت تغییر ۷ و ۳۰ روزه بر پایهٔ داده (فقط بر پایهٔ داده‌ها و خبرهای ارائه‌شده؛ اگر خبر مرتبطی نیست صریح بگو)\n` +
      `۴) مقایسه با ردیف‌های دیگر ترمینال در همین بازه (کدام شاخص‌ها هم‌جهت یا واگرا حرکت کردند؛ از فهرست داده‌های زندهٔ کل ترمینال استفاده کن)\n` +
      `۵) منبع و تازگی داده (نام منبع و تاریخ/ساعت ارائه‌شده و اینکه داده کهنه است یا تازه)\n` +
      `۶) معنای آن برای بازار آلومینیوم و آلومینا\n` +
      `۷) یک نکتهٔ کوتاه برای پایش\n` +
    `قواعد: فقط از اعداد ارائه‌شده استفاده کن و هیچ عدد تازه‌ای نساز. اگر شاخص مکملی ارائه شده به آن اشاره کن. پاسخ فارسی، روان و حدود ۱۵۰ تا ۲۲۰ کلمه. توصیهٔ سرمایه‌گذاری نده.\n\n` +
    `دادهٔ شاخص هدف:\n${block}\n\n${common}\nپاسخ فارسی:`;
  return {
    ok: true,
    input,
    followups: [
      `روند ۳۰ روزهٔ ${label} را تحلیل کن`,
      `دلیل تغییر ${label} چیست؟`,
      `اثر ${label} بر حاشیهٔ ذوب و بازار آلومینیوم چیست؟`,
    ],
  };
}

const FOLLOWUPS: Record<string, string[]> = {
  market: [
    'بیشترین تغییر ۳۰ روزه مربوط به کدام شاخص است؟',
    'ریسک‌های پیشروی بازار آلومینیوم چیست؟',
    'کدام شاخص‌ها دادهٔ کافی ندارند؟',
  ],
  news: [
    'مهم‌ترین خبر امروز برای بازار آلومینیوم کدام است؟',
    'خبرها چه تصویری از عرضه و تقاضا می‌دهند؟',
    'چه خبرهایی را در روزهای بعد پیگیری کنیم؟',
  ],
  translate: [
    'پیامد این خبر برای بازار آلومینیوم و آلومینا چیست؟',
    'این خبر روی کدام شاخص‌ها اثر بیشتری دارد؟',
  ],
};

const CHAT_FOLLOWUPS = [
  'تحلیل یکپارچهٔ بازار را بده',
  'وضعیت داده‌های ترمینال را بگو',
  'ریسک‌های پیشروی بازار آلومینیوم چیست؟',
];

// Ready-to-use follow-up questions shown as buttons under each assistant reply.
export function suggestFollowups(task: string): string[] {
  return (FOLLOWUPS[task] || CHAT_FOLLOWUPS).slice();
}

// --------------------------------------------------------------------------- visual specs (chart / mindmap)
// The model returns JSON. Before anything is shown, every number and date in that JSON
// is checked against the live focus rows so the terminal never draws invented values.

export interface AiChartSeries {
  name: string;
  values: number[];
  unit?: string;
}

export interface AiChartSpec {
  type: 'chart';
  kind: 'bar' | 'line';
  title: string;
  subtitle?: string;
  unit?: string;
  labels: string[];
  series: AiChartSeries[];
  note?: string;
}

export interface AiMindmapNode {
  label: string;
  children?: AiMindmapNode[];
}

export interface AiMindmapSpec {
  type: 'mindmap';
  title: string;
  children: AiMindmapNode[];
  note?: string;
}

export function normalizeDigits(s: string): string {
  return String(s || '')
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/٫/g, '.')
    .replace(/٬/g, '');
}

function liveAllowedNumbers(rows: Array<Record<string, unknown>>): number[] {
  // 7 and 30 are the window names used across the terminal (۷ روزه / ۳۰ روزه).
  const nums: number[] = [7, 30];
  const add = (v: unknown) => {
    const n = Number(v);
    if (Number.isFinite(n)) {
      nums.push(n, -n);
    }
  };
  for (const r of rows) {
    // Numbers inside live labels (e.g. ۱۰ساله، ۳ماهه) are valid words for the model.
    const ex = r.extra as Record<string, unknown> | null | undefined;
    for (const txt of [r.label, r.sub, r.unit, ex?.label, ex?.unit]) {
      const m = normalizeDigits(String(txt ?? '')).match(/\d+(?:\.\d+)?/g);
      if (m) m.forEach(add);
    }
    if (String(r.status) !== 'ok') continue;
    for (const k of ['latest', 'change7', 'change30', 'delta7', 'delta30', 'bid', 'ask']) add(r[k]);
    for (const k of ['series7', 'series30']) {
      const arr = r[k];
      if (Array.isArray(arr)) for (const p of arr) if (Array.isArray(p)) add(p[1]);
    }
    if (ex) {
      for (const k of ['latest', 'change7', 'change30', 'delta7', 'delta30']) add(ex[k]);
      const es = ex.series30;
      if (Array.isArray(es)) for (const p of es) if (Array.isArray(p)) add(p[1]);
    }
  }
  return nums;
}

function liveAllowedDates(rows: Array<Record<string, unknown>>, generatedAt?: string): Set<string> {
  const dates = new Set<string>();
  const add = (v: unknown) => {
    const d = String(v ?? '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) dates.add(d);
  };
  add(generatedAt);
  for (const r of rows) {
    add(r.asOf);
    for (const k of ['series7', 'series30']) {
      const arr = r[k];
      if (Array.isArray(arr)) for (const p of arr) if (Array.isArray(p)) add(p[0]);
    }
    const ex = r.extra as Record<string, unknown> | null | undefined;
    if (ex) {
      add(ex.asOf);
      if (Array.isArray(ex.series30)) for (const p of ex.series30 as unknown[]) if (Array.isArray(p)) add(p[0]);
    }
  }
  return dates;
}

function isAllowedValue(x: number, allowed: number[]): boolean {
  if (!Number.isFinite(x)) return false;
  for (const v of allowed) {
    if (Math.abs(x - v) <= 0.010001) return true;
    if (x === Math.round(v) || x === Math.round(v * 10) / 10 || x === Math.round(v * 100) / 100) return true;
  }
  return false;
}

function checkGroundedText(
  text: string,
  rows: Array<Record<string, unknown>>,
  generatedAt?: string,
): { ok: boolean; error?: string } {
  if (!text) return { ok: true };
  let s = normalizeDigits(text);
  // Dates first, so their digits are not checked as standalone numbers.
  const dates = liveAllowedDates(rows, generatedAt);
  const found: string[] = [];
  s = s.replace(/\b(\d{4}-\d{2}-\d{2})\b/g, (m) => {
    found.push(m);
    return ' ';
  });
  for (const d of found) {
    if (!dates.has(d)) return { ok: false, error: `تاریخ ${d} در دادهٔ زندهٔ ترمینال نیست.` };
  }
  const nums = liveAllowedNumbers(rows);
  const re = /\d+(?:\.\d+)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const n = Number(m[0]);
    if (!isAllowedValue(n, nums)) return { ok: false, error: `عدد ${m[0]} در دادهٔ زندهٔ ترمینال نیست.` };
  }
  return { ok: true };
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const o = JSON.parse(s.slice(start, end + 1)) as unknown;
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function vizFmtPct(v: unknown): string {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n}٪`;
}

function vizSeriesText(pts: unknown): string {
  if (!Array.isArray(pts) || !pts.length) return '—';
  const out: string[] = [];
  for (const p of pts) {
    if (!Array.isArray(p) || p.length < 2) continue;
    const v = Number(p[1]);
    if (Number.isFinite(v)) out.push(`${String(p[0]).slice(0, 10)}:${v}`);
  }
  return out.join(',') || '—';
}

// Compact live data pack given to the model for chart and mind-map generation.
function vizDataPack(rows: Array<Record<string, unknown>>, generatedAt?: string): string {
  const lines: string[] = [];
  lines.push(`زمان تولید داده: ${generatedAt || '—'}`);
  const ok: string[] = [];
  const off: string[] = [];
  for (const r of rows) {
    const label = String(r.label || r.key || '—');
    if (String(r.status) !== 'ok') {
      off.push(label);
      continue;
    }
    ok.push(`- ${label}${r.sub ? ` (${r.sub})` : ''} | کلید: ${r.key || '—'} | واحد: ${r.unit || '—'} | آخرین مقدار: ${r.latest ?? '—'} | زمان: ${r.asOf || '—'} | منبع: ${r.src || '—'} | تغییر ۷ روزه: ${vizFmtPct(r.change7)} (دلتا ${r.delta7 ?? '—'}) | تغییر ۳۰ روزه: ${vizFmtPct(r.change30)} (دلتا ${r.delta30 ?? '—'})`);
    const s30 = vizSeriesText(r.series30);
    if (s30 !== '—') ok.push(`  سری ۳۰ روزه (تاریخ:مقدار): ${s30}`);
    if (r.bid !== null && r.bid !== undefined && r.ask !== null && r.ask !== undefined) {
      ok.push(`  خرید/فروش: ${r.bid} / ${r.ask}`);
    }
    const ex = r.extra as Record<string, unknown> | null | undefined;
    if (ex && ex.latest !== null && ex.latest !== undefined) {
      ok.push(`  شاخص مکمل — ${ex.label || '—'} | واحد: ${ex.unit || '—'} | آخرین: ${ex.latest} | تغییر ۷ روزه: ${vizFmtPct(ex.change7)} | تغییر ۳۰ روزه: ${vizFmtPct(ex.change30)} | سری ۳۰ روزه: ${vizSeriesText(ex.series30)}`);
    }
  }
  if (ok.length) lines.push(...ok);
  if (off.length) lines.push(`شاخص‌های بدون دادهٔ متصل: ${off.join('، ')}`);
  return lines.join('\n');
}

export function buildChartInput(
  body: AiRequest,
  rows: Array<Record<string, unknown>>,
  generatedAt?: string,
): { input: string; maxTokens: number } {
  const prompt = String(body.prompt || '').trim().slice(0, 800) || 'مقایسهٔ تغییر ۳۰ روزهٔ شاخص‌های متصل و مهم‌ترین یافته‌ها را نشان بده.';
  const input =
    `تو تولیدکنندهٔ مشخصات نمودار به قالب JSON برای ترمینال آلومینیوم هستی.\n` +
    `فقط و فقط یک شیء JSON معتبر برگردان. هیچ متن، توضیح، Markdown یا بلوک کد اضافه نکن.\n\n` +
    `ساختار مجاز:\n` +
    `{"type":"chart","kind":"bar" یا "line","title":"...","subtitle":"...","unit":"...","labels":["..."],"series":[{"name":"...","values":[عدد,...],"unit":"..."}],"note":"..."}\n\n` +
    `قواعد سخت‌گیرانه:\n` +
    `۱) kind برابر "bar" برای مقایسهٔ شاخص‌ها (آخرین مقدار یا تغییر ۷/۳۰ روزه) و "line" برای روند زمانی یک یا چند شاخص هم‌واحد است.\n` +
    `۲) همهٔ اعداد values باید عیناً از بستهٔ دادهٔ زندهٔ زیر کپی شوند؛ بدون گرد کردن و بدون ساختن هیچ عدد تازه. برای نمودار خطی، labels باید همان تاریخ‌های سری باشد (YYYY-MM-DD) و values همان مقادیر همان تاریخ‌ها به همان ترتیب.\n` +
    `۳) همهٔ سری‌های یک نمودار باید هم‌واحد باشند. برای مقایسهٔ شاخص‌های با واحد متفاوت فقط درصد تغییر (change7 یا change30) را با unit برابر "٪" نشان بده.\n` +
    `۴) حداکثر ۸ برچسب برای bar و حداکثر ۳۱ نقطه برای line؛ حداکثر ۳ سری؛ هر سری باید به اندازهٔ labels مقدار داشته باشد.\n` +
    `۵) برچسب شاخص‌ها را کوتاه بنویس (حداکثر ۴۰ نویسه). هر عددی که در title، subtitle، labels، name یا note می‌نویسی باید همان‌طور که در داده هست باشد. شماره‌گذاری و عدد اضافه ننویس.\n` +
    `۶) note یک یا دو جملهٔ کوتاه فارسی از پیام اصلی نمودار است، فقط بر پایهٔ داده.\n` +
    `۷) اگر دادهٔ کافی برای درخواست نیست، فقط این JSON را برگردان: {"type":"chart","error":"توضیح کوتاه فارسی"}\n\n` +
    `بستهٔ دادهٔ زندهٔ ترمینال:\n${vizDataPack(rows, generatedAt) || '—'}\n\n` +
    `درخواست کاربر: ${prompt}\n\nخروجی JSON:`;
  return { input, maxTokens: 1600 };
}

export function buildMindmapInput(
  body: AiRequest,
  rows: Array<Record<string, unknown>>,
  generatedAt: string | undefined,
  news: string,
): { input: string; maxTokens: number } {
  const prompt = String(body.prompt || '').trim().slice(0, 800) || 'تصویر کلی بازار آلومینیوم و محرک‌های اصلی آن را با داده‌های زنده و اخیر نشان بده.';
  const input =
    `تو تولیدکنندهٔ نقشهٔ ذهنی به قالب JSON برای ترمینال آلومینیوم هستی.\n` +
    `فقط و فقط یک شیء JSON معتبر برگردان. هیچ متن، توضیح، Markdown یا بلوک کد اضافه نکن.\n\n` +
    `ساختار مجاز:\n` +
    `{"type":"mindmap","title":"...","children":[{"label":"...","children":[{"label":"..."}]}],"note":"..."}\n\n` +
    `قواعد سخت‌گیرانه:\n` +
    `۱) ساختار درختی ساده با حداکثر ۳ سطح: ریشه (title)، ۳ تا ۵ شاخهٔ اصلی (children)، و برای هر شاخه ۲ تا ۴ زیرشاخه. زیرشاخه‌ها دیگر فرزند ندارند.\n` +
    `۲) هر label کوتاه باشد (حداکثر ۵۰ نویسه). شماره‌گذاری، بولت و علامت فهرست نگذار.\n` +
    `۳) هر عددی که در title، labelها یا note می‌نویسی باید عیناً در بستهٔ دادهٔ زندهٔ زیر باشد؛ بدون گرد کردن و بدون ساختن عدد تازه. اگر عددی در داده نیست ننویس. تاریخ را فقط به شکل YYYY-MM-DD و از تاریخ‌های موجود در داده بنویس.\n` +
    `۴) note یک یا دو جملهٔ کوتاه فارسی از پیام اصلی نقشه است، فقط بر پایهٔ داده و خبرهای ارائه‌شده.\n` +
    `۵) اگر موضوع با داده‌های موجود ارتباط ندارد، نقشهٔ کلی بازار را بساز و در note صریح بگو که داده‌ای برای آن موضوع خاص نیست.\n\n` +
    `بستهٔ دادهٔ زندهٔ ترمینال:\n${vizDataPack(rows, generatedAt) || '—'}\n\n` +
    `خبرهای اخیر (برای زمینه):\n${news || '—'}\n\n` +
    `موضوع درخواستی کاربر: ${prompt}\n\nخروجی JSON:`;
  return { input, maxTokens: 1400 };
}

export function parseChartReply(
  reply: string,
  rows: Array<Record<string, unknown>>,
  generatedAt?: string,
): { ok: true; chart: AiChartSpec } | { ok: false; error: string } {
  const o = extractJsonObject(reply);
  if (!o) return { ok: false, error: 'پاسخ مدل JSON معتبر نبود.' };
  if (typeof o.error === 'string' && !Array.isArray(o.labels)) return { ok: false, error: o.error };
  if (o.type && o.type !== 'chart') return { ok: false, error: 'نوع پاسخ chart نبود.' };
  const kind: 'bar' | 'line' = o.kind === 'line' ? 'line' : 'bar';
  const rawLabels = Array.isArray(o.labels) ? o.labels : Array.isArray(o.categories) ? o.categories : [];
  const labels = rawLabels.map((x) => String(x ?? '').trim());
  const maxLabels = kind === 'line' ? 40 : 16;
  if (labels.length < 1 || labels.length > maxLabels) return { ok: false, error: 'تعداد برچسب‌های نمودار نامعتبر است.' };
  if (labels.some((l) => !l)) return { ok: false, error: 'برچسب خالی در نمودار هست.' };
  for (const l of labels) {
    const chk = checkGroundedText(l, rows, generatedAt);
    if (!chk.ok) return { ok: false, error: chk.error || 'برچسب نامعتبر است.' };
  }
  const rawSeries = Array.isArray(o.series) ? o.series : [];
  if (!rawSeries.length || rawSeries.length > 3) return { ok: false, error: 'تعداد سری‌های نمودار نامعتبر است.' };
  const allowed = liveAllowedNumbers(rows);
  const units: string[] = [];
  const series: AiChartSeries[] = [];
  for (const rs of rawSeries) {
    const so = (rs || {}) as Record<string, unknown>;
    const name = String(so.name ?? '').trim().slice(0, 80) || 'سری';
    const nameChk = checkGroundedText(name, rows, generatedAt);
    if (!nameChk.ok) return { ok: false, error: nameChk.error || 'نام سری نامعتبر است.' };
    const rawVals = Array.isArray(so.values) ? so.values : [];
    if (rawVals.length !== labels.length) return { ok: false, error: `طول سری «${name}» با برچسب‌ها برابر نیست.` };
    const values: number[] = [];
    for (const rv of rawVals) {
      const n = typeof rv === 'number' ? rv : Number(String(rv).replace(/[,٬]/g, ''));
      if (!Number.isFinite(n)) return { ok: false, error: 'مقدار غیرعددی در سری نمودار هست.' };
      if (!isAllowedValue(n, allowed)) return { ok: false, error: `مقدار ${n} در دادهٔ زندهٔ ترمینال نیست.` };
      values.push(n);
    }
    const unit = String(so.unit ?? '').trim().slice(0, 30);
    if (unit) units.push(unit);
    series.push({ name, values, unit: unit || undefined });
  }
  if (kind === 'line' && new Set(labels).size < 2) return { ok: false, error: 'نمودار خطی به حداقل دو نقطه نیاز دارد.' };
  const normUnit = (u: string) => u.replace(/\s+/g, '').toLowerCase();
  if (new Set(units.map(normUnit)).size > 1) return { ok: false, error: 'سری‌های یک نمودار باید هم‌واحد باشند.' };
  const title = String(o.title ?? '').trim().slice(0, 120) || 'نمودار داده‌های زنده';
  const subtitle = String(o.subtitle ?? '').trim().slice(0, 160);
  const unit = String(o.unit ?? '').trim().slice(0, 30) || units[0] || '';
  const note = String(o.note ?? '').trim().slice(0, 500);
  for (const txt of [title, subtitle, unit, note]) {
    const chk = checkGroundedText(txt, rows, generatedAt);
    if (!chk.ok) return { ok: false, error: chk.error || 'متن نمودار نامعتبر است.' };
  }
  return {
    ok: true,
    chart: {
      type: 'chart',
      kind,
      title,
      subtitle: subtitle || undefined,
      unit: unit || undefined,
      labels,
      series,
      note: note || undefined,
    },
  };
}

export function parseMindmapReply(
  reply: string,
  rows: Array<Record<string, unknown>>,
  generatedAt?: string,
): { ok: true; mindmap: AiMindmapSpec } | { ok: false; error: string } {
  const o = extractJsonObject(reply);
  if (!o) return { ok: false, error: 'پاسخ مدل JSON معتبر نبود.' };
  if (typeof o.error === 'string' && !Array.isArray(o.children)) return { ok: false, error: o.error };
  if (o.type && o.type !== 'mindmap') return { ok: false, error: 'نوع پاسخ mindmap نبود.' };
  const title = String(o.title ?? '').trim().slice(0, 80);
  if (!title) return { ok: false, error: 'عنوان نقشهٔ ذهنی خالی است.' };
  const rawChildren = Array.isArray(o.children) ? o.children : [];
  if (rawChildren.length < 1 || rawChildren.length > 6) return { ok: false, error: 'تعداد شاخه‌های نقشه نامعتبر است.' };
  const note = String(o.note ?? '').trim().slice(0, 500);
  let count = 1;
  const checkLabel = (txt: string): string | null => {
    if (!txt) return 'برچسب خالی در نقشه هست.';
    if (txt.length > 90) return 'برچسب نقشه بیش از حد بلند است.';
    const chk = checkGroundedText(txt, rows, generatedAt);
    return chk.ok ? null : chk.error || 'عدد نامعتبر در نقشه هست.';
  };
  const tErr = checkLabel(title);
  if (tErr) return { ok: false, error: tErr };
  const buildNode = (raw: unknown, depth: number): { node?: AiMindmapNode; error?: string } => {
    const ro = (raw || {}) as Record<string, unknown>;
    const label = String(ro.label ?? ro.title ?? '').trim().slice(0, 90);
    const err = checkLabel(label);
    if (err) return { error: err };
    count++;
    if (count > 34) return { error: 'تعداد گره‌های نقشه بیش از حد مجاز است.' };
    const node: AiMindmapNode = { label };
    if (depth < 2 && Array.isArray(ro.children) && ro.children.length) {
      const kids: AiMindmapNode[] = [];
      for (const c of ro.children.slice(0, 6)) {
        const built = buildNode(c, depth + 1);
        if (built.error) return { error: built.error };
        if (built.node) kids.push(built.node);
      }
      if (kids.length) node.children = kids;
    }
    return { node };
  };
  const children: AiMindmapNode[] = [];
  for (const c of rawChildren) {
    const built = buildNode(c, 1);
    if (built.error) return { ok: false, error: built.error };
    if (built.node) children.push(built.node);
  }
  if (!children.length) return { ok: false, error: 'نقشهٔ ذهنی شاخه‌ای ندارد.' };
  const nErr = checkGroundedText(note, rows, generatedAt);
  if (nErr.error) return { ok: false, error: nErr.error };
  return { ok: true, mindmap: { type: 'mindmap', title, children, note: note || undefined } };
}

// Deterministic charts/mind maps built only from live rows, used if the model output cannot be validated.
export function fallbackChart(rows: Array<Record<string, unknown>>): AiChartSpec | null {
  const ok = rows
    .filter((r) => String(r.status) === 'ok' && r.change30 !== null && r.change30 !== undefined && Number.isFinite(Number(r.change30)))
    .sort((a, b) => Math.abs(Number(b.change30)) - Math.abs(Number(a.change30)))
    .slice(0, 8);
  if (!ok.length) return null;
  const short = (s: string) => (s.length > 42 ? s.slice(0, 42) + '…' : s);
  return {
    type: 'chart',
    kind: 'bar',
    title: 'تغییر ۳۰ روزهٔ شاخص‌های متصل',
    subtitle: 'مرتب‌شده بر اساس بزرگی تغییر (درصد)',
    unit: '٪',
    labels: ok.map((r) => short(String(r.label || r.key || '—'))),
    series: [{ name: 'تغییر ۳۰ روزه', values: ok.map((r) => Number(r.change30)), unit: '٪' }],
    note: 'این نمودار به‌صورت خودکار از دادهٔ زندهٔ ترمینال ساخته شد.',
  };
}

export function fallbackMindmap(rows: Array<Record<string, unknown>>): AiMindmapSpec {
  const ok = rows.filter((r) => String(r.status) === 'ok');
  const off = rows.filter((r) => String(r.status) !== 'ok');
  const gain = ok.filter((r) => Number(r.change30) > 0).sort((a, b) => Number(b.change30) - Number(a.change30))[0];
  const lose = ok.filter((r) => Number(r.change30) < 0).sort((a, b) => Number(a.change30) - Number(b.change30))[0];
  const rowLine = (r: Record<string, unknown>) =>
    `${r.label}: ${r.latest}${r.unit ? ' ' + r.unit : ''}${r.change30 !== null && r.change30 !== undefined ? ` (${Number(r.change30) > 0 ? '+' : ''}${r.change30}٪)` : ''}`;
  const children: AiMindmapNode[] = [];
  if (gain) children.push({ label: 'بیشترین افزایش ۳۰ روزه', children: [{ label: `${gain.label}: ${gain.change30}٪` }] });
  if (lose) children.push({ label: 'بیشترین کاهش ۳۰ روزه', children: [{ label: `${lose.label}: ${lose.change30}٪` }] });
  const keyRows = ok.slice(0, 4).map((r) => ({ label: rowLine(r) }));
  if (keyRows.length) children.push({ label: 'آخرین مقادیر شاخص‌های کلیدی', children: keyRows });
  if (off.length) children.push({ label: 'شاخص‌های بدون دادهٔ متصل', children: off.slice(0, 4).map((r) => ({ label: String(r.label || r.key || '—') })) });
  if (!children.length) children.push({ label: 'دادهٔ زنده‌ای برای نمایش نیست' });
  return {
    type: 'mindmap',
    title: 'بازار آلومینیوم و شاخص‌های کلیدی',
    children,
    note: 'این نقشه به‌صورت خودکار از دادهٔ زندهٔ ترمینال ساخته شد.',
  };
}

// --------------------------------------------------------------------------- smart insight tasks
// compare / anomaly / waterfall / sensitivity / scenario / brief.
// All of them are grounded in live focus rows, live margin-model values sent by the UI,
// live anomalies, and the latest news. The model is told not to invent any number.

export interface InsightResult {
  ok: boolean;
  status?: number;
  error?: string;
  input?: string;
  maxTokens?: number;
  followups?: string[];
}

export interface InsightContext {
  rows: Array<Record<string, unknown>>;
  generatedAt?: string;
  market: string;
  news: string;
  anomalies?: LiveAnomaly[];
}

export const INSIGHT_TASKS = ['compare', 'anomaly', 'waterfall', 'sensitivity', 'scenario', 'brief'];

const INSIGHT_SYSTEM =
  SYSTEM +
  ' در این حالت فقط بر پایهٔ دادهٔ ارائه‌شده تحلیل می‌کنی. هیچ عدد، قیمت، تاریخ یا درصدی که در داده یا ورودی ارائه‌شده نیست نساز و عدد جدید محاسبه نکن. اگر دادهٔ لازم نیست یا خبر مرتبطی در فهرست نیست، صریح بگو.';

function insightRowLine(r: Record<string, unknown>): string {
  const ex = r.extra as Record<string, unknown> | null | undefined;
  const parts = [
    `- ${r.label || r.key || '—'} | کلید: ${r.key || '—'} | واحد: ${r.unit || '—'} | آخرین: ${r.latest ?? '—'} | زمان: ${r.asOf || '—'} | منبع: ${r.src || '—'} | تغییر ۷ روزه: ${vizFmtPct(r.change7)} | تغییر ۳۰ روزه: ${vizFmtPct(r.change30)}`,
  ];
  if (ex && ex.latest !== null && ex.latest !== undefined) {
    parts.push(`  شاخص مکمل — ${ex.label || '—'}: ${ex.latest} ${ex.unit || ''} | تغییر ۷ روزه ${vizFmtPct(ex.change7)} | تغییر ۳۰ روزه ${vizFmtPct(ex.change30)}`);
  }
  return parts.join('\n');
}

function pairCorrText(a: Record<string, unknown>, b: Record<string, unknown>): string | null {
  const rets = (r: Record<string, unknown>): Array<[string, number]> => {
    const s = Array.isArray(r.series30) ? (r.series30 as unknown[]) : [];
    const out: Array<[string, number]> = [];
    let prev: number | null = null;
    for (const p of s) {
      if (!Array.isArray(p)) continue;
      const d = String(p[0]).slice(0, 10);
      const v = Number(p[1]);
      if (!Number.isFinite(v)) continue;
      if (prev !== null && prev > 0) out.push([d, (v - prev) / prev]);
      prev = v;
    }
    return out;
  };
  const ra = rets(a);
  const rb = rets(b);
  const mb = new Map(rb);
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [d, v] of ra) {
    if (mb.has(d)) {
      xs.push(v);
      ys.push(mb.get(d) as number);
    }
  }
  if (xs.length < 6) return null;
  const n = xs.length;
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
  const r = num / Math.sqrt(dx * dy);
  return `همبستگی بازده روزانه ${a.label} و ${b.label}: ${r.toFixed(2)} (روی ${n} روز مشترک)`;
}

function finiteOrNull(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function buildInsightInput(body: AiRequest, ctx: InsightContext): InsightResult {
  const task = String(body.task || '').toLowerCase();
  const rows = ctx.rows || [];
  const marketAll = ctx.market || vizDataPack(rows, ctx.generatedAt);
  const newsBlock = ctx.news || '—';
  const focus = String(body.prompt || '').trim().slice(0, 400);
  const focusLine = focus ? `\nتمرکز درخواستی کاربر: ${focus}\n` : '';

  if (task === 'compare') {
    const rawKeys = Array.isArray((body as unknown as Record<string, unknown>).keys)
      ? ((body as unknown as Record<string, unknown>).keys as unknown[])
      : String((body as unknown as Record<string, unknown>).keys || '').split(',');
    const keys = rawKeys.map((k) => String(k).trim()).filter(Boolean);
    const picked: Array<Record<string, unknown>> = [];
    for (const k of keys) {
      const r = rows.find((x) => String(x.key) === k);
      if (r && String(r.status) === 'ok' && !picked.some((p) => p.key === r.key)) picked.push(r);
    }
    if (picked.length < 2) return { ok: false, status: 422, error: 'برای مقایسه حداقل دو شاخص متصل انتخاب کنید.' };
    const blocks = picked.map(insightRowLine).join('\n');
    const corrLines: string[] = [];
    for (let i = 0; i < picked.length; i++) {
      for (let j = i + 1; j < picked.length; j++) {
        const c = pairCorrText(picked[i], picked[j]);
        if (c) corrLines.push(`- ${c}`);
      }
    }
    const spread = picked
      .filter((r) => r.change30 !== null && r.change30 !== undefined)
      .sort((a, b) => Number(b.change30) - Number(a.change30))
      .map((r) => `${r.label}: ${vizFmtPct(r.change30)}`);
    const input =
      `${INSIGHT_SYSTEM}\n\n` +
      `مأموریت: این شاخص‌ها را با هم مقایسه کن و دلیل هم‌جهتی یا واگرایی آن‌ها را توضیح بده. ساختار پاسخ:\n` +
      `۱) مقایسهٔ کوتاه اعداد (تغییر ۷ و ۳۰ روزه، آخرین مقدار و واحد هر شاخص)\n` +
      `۲) همبستگی و مسیر نرمال‌شده: آیا حرکت‌ها هم‌جهت بودند یا واگرا؟ (از همبستگی‌های ارائه‌شده استفاده کن)\n` +
      `۳) دلیل احتمالی واگرایی یا هم‌جهتی بر پایهٔ داده و خبرهای ارائه‌شده\n` +
      `۴) یک جمع‌بندی کوتاه برای پایش\n` +
      `قواعد: فقط از اعداد ارائه‌شده استفاده کن. اگر دلیل قطعی در داده و خبرها نیست، احتمال را با قید «محتمل» بگو. پاسخ فارسی، حدود ۱۵۰ تا ۲۲۰ کلمه. توصیهٔ سرمایه‌گذاری نده.\n\n` +
      `دادهٔ شاخص‌های انتخابی:\n${blocks}\n\n` +
      `همبستگی‌های محاسبه‌شده از سری ۳۰ روزه:\n${corrLines.join('\n') || '—'}\n\n` +
      `ترتیب تغییر ۳۰ روزه (بیشترین افزایش تا بیشترین کاهش): ${spread.join('، ') || '—'}\n\n` +
      `دادهٔ زندهٔ کل ترمینال (برای زمینه):\n${marketAll || '—'}\n\n` +
      `آخرین خبرها:\n${newsBlock}\n${focusLine}\nپاسخ فارسی:`;
    return {
      ok: true,
      input,
      maxTokens: 1100,
      followups: ['چرا این شاخص‌ها واگرا شدند؟', 'کدام شاخص در ۳۰ روز بیشترین تغییر را داشت؟'],
    };
  }

  if (task === 'anomaly') {
    const anomalies = ctx.anomalies || [];
    const b = body as unknown as Record<string, unknown>;
    const wantId = String(b.id || '');
    const wantKey = String(b.key || '');
    const wantKind = String(b.kind || '');
    const wantDate = String(b.date || '');
    const wantKey2 = String(b.key2 || '');
    let an = anomalies.find((x) => wantId && x.id === wantId);
    if (!an) an = anomalies.find((x) => x.kind === wantKind && x.key === wantKey && (!wantDate || x.date === wantDate) && (!wantKey2 || x.key2 === wantKey2));
    if (!an) an = anomalies.find((x) => x.key === wantKey && (!wantKind || x.kind === wantKind));
    if (!an) return { ok: false, status: 422, error: 'این ناهنجاری در دادهٔ زندهٔ فعلی پیدا نشد. ممکن است با به‌روزرسانی داده رفع شده باشد.' };
    const kindFa = an.kind === 'jump' ? 'پرش قیمت' : an.kind === 'corr' ? 'شکست همبستگی' : 'واگرایی بین منابع (DIV)';
    const anBlock = [
      `نوع: ${kindFa}`,
      `عنوان: ${an.title}`,
      `شاخص: ${an.label}`,
      `جزئیات محاسبه‌شده از دادهٔ زنده: ${an.detail}`,
      an.sources && an.sources.length ? `مقادیر منابع: ${an.sources.map((s) => `${s.src}: ${s.v}${s.diffPct ? ` (اختلاف ${s.diffPct}٪)` : ''}`).join(' | ')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    const input =
      `${INSIGHT_SYSTEM}\n\n` +
      `مأموریت: این ناهنجاری تشخیص‌داده‌شده در دادهٔ زندهٔ ترمینال را توضیح بده. ساختار پاسخ:\n` +
      `۱) این ناهنجاری چه چیزی را نشان می‌دهد (به عدد و تاریخ ارائه‌شده اشاره کن)\n` +
      `۲) علت احتمالی آن بر پایهٔ داده‌های دیگر ترمینال و خبرهای ارائه‌شده\n` +
      `۳) اگر خبر هم‌زمان یا مرتبطی در فهرست خبرها هست به آن اشاره کن؛ اگر نیست صریح بگو رویداد خبری هم‌زمانی در فهرست نیست و علت را قطعی نکن\n` +
      `۴) اهمیت آن برای بازار آلومینیوم و آلومینا و یک نکتهٔ کوتاه برای پایش\n` +
      `قواعد: فقط از اعداد ارائه‌شده استفاده کن؛ عدد جدید نساز. پاسخ فارسی و حدود ۱۲۰ تا ۱۸۰ کلمه. توصیهٔ سرمایه‌گذاری نده.\n\n` +
      `ناهنجاری تشخیص‌داده‌شده:\n${anBlock}\n\n` +
      `دادهٔ زندهٔ کل ترمینال:\n${marketAll || '—'}\n\n` +
      `آخرین خبرها (برای یافتن رویداد مرتبط):\n${newsBlock}\n${focusLine}\nپاسخ فارسی:`;
    return { ok: true, input, maxTokens: 900, followups: ['وضعیت کلی بازار را تحلیل کن', 'وضعیت داده‌های ترمینال را بگو'] };
  }

  if (task === 'waterfall') {
    const b = body as unknown as Record<string, unknown>;
    const raw = Array.isArray(b.components) ? (b.components as unknown[]) : [];
    const comps: Array<{ label: string; value: number }> = [];
    for (const c of raw) {
      if (!c || typeof c !== 'object') continue;
      const co = c as Record<string, unknown>;
      const val = finiteOrNull(co.value);
      const label = String(co.label || '').trim();
      if (label && val !== null) comps.push({ label: label.slice(0, 60), value: val });
    }
    if (!comps.length) return { ok: false, status: 422, error: 'اجزای آبشار حاشیه برای تحلیل در دسترس نیست.' };
    const margin = finiteOrNull(b.margin);
    const lines = comps.map((c) => `- ${c.label}: ${c.value} USD/t`).join('\n');
    const input =
      `${INSIGHT_SYSTEM}\n\n` +
      `مأموریت: این آبشار حاشیهٔ ذوب (مقادیر مدل زندهٔ F4 در ترمینال) را روایت کن. ساختار پاسخ:\n` +
      `۱) جمع‌بندی کوتاه از حاشیهٔ فعلی و اینکه از قیمت مرجع تا حاشیه چه چیزی کم یا اضافه شده است\n` +
      `۲) سهم محرک‌های اصلی (مانند آلومینا، برق/انرژی، آند، مالی و پریمیوم) بر پایهٔ همین اعداد؛ کدام‌ها بزرگ‌ترین اثر را دارند\n` +
      `۳) ارتباط این محرک‌ها با وضعیت زندهٔ بازار آلومینیوم، آلومینا و انرژی (از داده‌های زندهٔ ارائه‌شده)\n` +
      `۴) یک نکتهٔ کوتاه برای پایش\n` +
      `قواعد: فقط از اعداد همین آبشار و داده‌های زندهٔ ارائه‌شده استفاده کن. عدد جدید نساز. پاسخ فارسی و حدود ۱۲۰ تا ۱۸۰ کلمه. توصیهٔ سرمایه‌گذاری نده.\n\n` +
      `اجزای آبشار حاشیه (USD/t):\n${lines}\n` +
      `${margin !== null ? `حاشیهٔ نهایی ارائه‌شده: ${margin} USD/t\n` : ''}` +
      `${b.note ? `یادداشت ارائه‌شده: ${String(b.note).slice(0, 200)}\n` : ''}\n` +
      `دادهٔ زندهٔ بازار:\n${marketAll || '—'}\n\n` +
      `آخرین خبرها:\n${newsBlock}\n${focusLine}\nپاسخ فارسی:`;
    return { ok: true, input, maxTokens: 900, followups: ['حساسیت حاشیه را توضیح بده', 'تحلیل یکپارچهٔ بازار را بده'] };
  }

  if (task === 'sensitivity') {
    const b = body as unknown as Record<string, unknown>;
    const raw = Array.isArray(b.rows) ? (b.rows as unknown[]) : [];
    const items: Array<{ variable: string; up: number; down: number }> = [];
    for (const r of raw) {
      if (!r || typeof r !== 'object') continue;
      const ro = r as Record<string, unknown>;
      const up = finiteOrNull(ro.up);
      const down = finiteOrNull(ro.down);
      const variable = String(ro.variable || '').trim();
      if (variable && up !== null && down !== null) items.push({ variable: variable.slice(0, 80), up, down });
    }
    if (!items.length) return { ok: false, status: 422, error: 'جدول حساسیت برای تحلیل در دسترس نیست.' };
    const lines = items.map((x) => `- ${x.variable}: افزایش ← ${x.up} USD/t | کاهش ← ${x.down} USD/t`).join('\n');
    const input =
      `${INSIGHT_SYSTEM}\n\n` +
      `مأموریت: جدول حساسیت حاشیهٔ ذوب را توضیح بده. ساختار پاسخ:\n` +
      `۱) کدام متغیر بیشترین اثر را بر حاشیه دارد و چقدر (بر پایهٔ اعداد همین جدول)\n` +
      `۲) چرا همین متغیر بیشترین اثر را دارد (از ساختار هزینه/درآمد مدل حاشیه و اعداد جدول استفاده کن)\n` +
      `۳) بقیهٔ متغیرها را کوتاه مقایسه کن\n` +
      `۴) یک نکتهٔ کوتاه برای پایش\n` +
      `قواعد: فقط از اعداد جدول و داده‌های زندهٔ ارائه‌شده استفاده کن. عدد جدید نساز. پاسخ فارسی و حدود ۱۲۰ تا ۱۷۰ کلمه. توصیهٔ سرمایه‌گذاری نده.\n\n` +
      `جدول حساسیت حاشیه (USD/t؛ هر سطر یک آزمون جدا):\n${lines}\n\n` +
      `دادهٔ زندهٔ بازار:\n${marketAll || '—'}\n${focusLine}\nپاسخ فارسی:`;
    return { ok: true, input, maxTokens: 850, followups: ['روایت آبشار حاشیه را بده', 'تحلیل یکپارچهٔ بازار را بده'] };
  }

  if (task === 'scenario') {
    const b = body as unknown as Record<string, unknown>;
    const rawInputs = Array.isArray(b.inputs) ? (b.inputs as unknown[]) : [];
    const inputs: Array<{ label: string; base: number; value: number; unit: string }> = [];
    for (const it of rawInputs) {
      if (!it || typeof it !== 'object') continue;
      const io = it as Record<string, unknown>;
      const base = finiteOrNull(io.base);
      const value = finiteOrNull(io.value);
      const label = String(io.label || '').trim();
      if (label && base !== null && value !== null) inputs.push({ label: label.slice(0, 60), base, value, unit: String(io.unit || '').slice(0, 20) });
    }
    const marginBase = finiteOrNull(b.marginBase);
    const marginNew = finiteOrNull(b.marginNew);
    if (!inputs.length || marginNew === null) return { ok: false, status: 422, error: 'ورودی‌های سناریو ناقص است.' };
    const inputLines = inputs.map((x) => `- ${x.label}: پایه ${x.base}${x.unit ? ' ' + x.unit : ''} ← سناریو ${x.value}${x.unit ? ' ' + x.unit : ''}`).join('\n');
    const breakdown = String(b.breakdown || '').trim().slice(0, 1200);
    const sensitivity = String(b.sensitivity || '').trim().slice(0, 1200);
    const input =
      `${INSIGHT_SYSTEM}\n\n` +
      `مأموریت: نتیجهٔ این سناریوی تعاملی مدل حاشیهٔ ذوب (F4) را توضیح بده. ساختار پاسخ:\n` +
      `۱) مقایسهٔ حاشیهٔ سناریو با پایه (بر پایهٔ دو عدد ارائه‌شده)\n` +
      `۲) کدام تغییر ورودی بیشترین اثر را داشت و چرا (با کمک جدول حساسیت ارائه‌شده)\n` +
      `۳) ترکیب آبشار هزینه/درآمد در سناریو چگونه تغییر کرد\n` +
      `۴) یک نکتهٔ کوتاه برای پایش\n` +
      `قواعد: فقط از اعداد ارائه‌شده استفاده کن. عدد جدید نساز. پاسخ فارسی و حدود ۱۲۰ تا ۱۷۰ کلمه. توصیهٔ سرمایه‌گذاری نده.\n\n` +
      `ورودی‌های سناریو:\n${inputLines}\n\n` +
      `حاشیهٔ پایه (USD/t): ${marginBase ?? '—'}\nحاشیهٔ سناریو (USD/t): ${marginNew}\n\n` +
      `${breakdown ? `آبشار هزینه/درآمد سناریو:\n${breakdown}\n\n` : ''}` +
      `${sensitivity ? `جدول حساسیت مدل:\n${sensitivity}\n\n` : ''}` +
      `دادهٔ زندهٔ بازار:\n${marketAll || '—'}\n${focusLine}\nپاسخ فارسی:`;
    return { ok: true, input, maxTokens: 850, followups: ['روایت آبشار حاشیه را بده', 'حساسیت حاشیه را توضیح بده'] };
  }

  if (task === 'brief') {
    const b = body as unknown as Record<string, unknown>;
    const week = String(b.period || 'day') === 'week';
    const okRows = rows.filter((r) => String(r.status) === 'ok');
    const offRows = rows.filter((r) => String(r.status) !== 'ok');
    const win = week ? '۷ روزه (هفتگی)' : '۲۴ ساعت گذشته (روزانه)';
    const input =
      `${INSIGHT_SYSTEM}\n\n` +
      `مأموریت: یک خلاصهٔ ${week ? 'هفتگی' : 'روزانه'}ٔ خودکار از بازار آلومینیوم و اخبار آن بنویس. بازهٔ تمرکز: ${win}. ساختار پاسخ:\n` +
      `۱) عنوان کوتاه با تاریخ (فقط تاریخ‌های موجود در داده)\n` +
      `۲) تصویر کلی در دو یا سه جمله\n` +
      `۳) یک جدول کوچک Markdown با ستون‌های «شاخص | آخرین مقدار | تغییر ${week ? '۷ روزه' : '۷ و ۳۰ روزه'} | منبع» برای مهم‌ترین شاخص‌ها (حداکثر ۶ ردیف)\n` +
      `۴) مهم‌ترین خبرها و پیامد آن‌ها برای بازار (فقط از فهرست خبرها)\n` +
      `۵) موارد نیازمند پایش در ${week ? 'هفتهٔ' : 'روزهای'} پیش رو\n` +
      `قواعد: فقط از اعداد و خبرهای ارائه‌شده استفاده کن؛ عدد یا خبر جدید نساز. شاخص‌های بدون داده را کوتاه به‌عنوان محدودیت داده ذکر کن. پاسخ فارسی با عنوان‌های بخش‌دار و حدود ۲۰۰ تا ۳۰۰ کلمه. توصیهٔ سرمایه‌گذاری نده.\n\n` +
      `زمان تولید داده: ${ctx.generatedAt || '—'}\n\n` +
      `داده‌های زندهٔ بازار:\n${marketAll || '—'}\n\n` +
      `شاخص‌های بدون دادهٔ متصل: ${offRows.map((r) => String(r.label || r.key || '—')).join('، ') || '—'}\n` +
      `تعداد شاخص‌های متصل: ${okRows.length} از ${rows.length}\n\n` +
      `آخرین خبرها:\n${newsBlock}\n${focusLine}\nپاسخ فارسی:`;
    return {
      ok: true,
      input,
      maxTokens: 1300,
      followups: week ? ['تحلیل یکپارچهٔ بازار را بده', 'ریسک‌های پیشروی هفته چیست؟'] : ['تحلیل یکپارچهٔ بازار را بده', 'مهم‌ترین خبر امروز چیست؟'],
    };
  }

  return { ok: false, status: 400, error: 'نوع درخواست تحلیل نامعتبر است.' };
}
