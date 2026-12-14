// Formatting helpers for sizes and dates. Pure functions — safe to use on server & client.

/** Bytes to compact string (B/KB/MB/GB). */
export function fmtSize(bytes: number | null | undefined): string {
  if (bytes == null) return "—";
  if (bytes < 1024) return bytes + " B";
  const kb = bytes / 1024;
  if (kb < 1024) return (kb < 10 ? kb.toFixed(1) : Math.round(kb)) + " KB";
  const mb = kb / 1024;
  if (mb < 1024) return (mb < 10 ? mb.toFixed(1) : Math.round(mb)) + " MB";
  const gb = mb / 1024;
  return (gb < 10 ? gb.toFixed(2) : gb.toFixed(1)) + " GB";
}

/** DB timestamp text "YYYY-MM-DD HH:MM:SS" (UTC) → epoch ms. */
export function sqliteToMs(s: string | null | undefined): number {
  if (!s) return 0;
  // now_text() (Postgres) writes UTC without offset — append 'Z'.
  return new Date(s.replace(" ", "T") + "Z").getTime();
}

const TIME_FMT = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit" });
const DATE_FMT = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short" });
const DATE_YEAR_FMT = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

// Cache today's midnight boundary (local and UTC separately) for up to 1s so tight
// grid renders avoid constructing `new Date()` + calendar strings per card.
let _dayStamp = 0;
let _todayStart = 0;
let _yestStart = 0;
let _curYear = 0;
let _utcDayStamp = 0;
let _utcTodayStart = 0;
let _utcYestStart = 0;

function getDayBounds(nowMs: number) {
  if (nowMs - _dayStamp > 1000 || _todayStart === 0) {
    const now = new Date(nowMs);
    _curYear = now.getFullYear();
    _todayStart = new Date(_curYear, now.getMonth(), now.getDate()).getTime();
    _yestStart = _todayStart - 86400000;
    _dayStamp = nowMs;
  }
  return { todayStart: _todayStart, yestStart: _yestStart, curYear: _curYear };
}

function getUtcDayBounds(nowMs: number) {
  if (nowMs - _utcDayStamp > 1000 || _utcTodayStart === 0) {
    const now = new Date(nowMs);
    _utcTodayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    _utcYestStart = _utcTodayStart - 86400000;
    _utcDayStamp = nowMs;
  }
  return { todayStart: _utcTodayStart, yestStart: _utcYestStart };
}

export function fmtDate(ts: number): string {
  const nowMs = Date.now();
  const { todayStart, yestStart, curYear } = getDayBounds(nowMs);
  const d = new Date(ts);
  if (ts >= todayStart && ts < todayStart + 86400000) {
    return "Today, " + TIME_FMT.format(d);
  }
  if (ts >= yestStart && ts < todayStart) return "Yesterday";
  const diff = (nowMs - ts) / 86400000;
  if (diff >= 0 && diff < 7) return Math.floor(diff) + " days ago";
  return d.getFullYear() === curYear ? DATE_FMT.format(d) : DATE_YEAR_FMT.format(d);
}

export function relGroup(ts: number, utc = false): string {
  const nowMs = Date.now();
  const { todayStart, yestStart } = utc ? getUtcDayBounds(nowMs) : getDayBounds(nowMs);
  if (ts >= todayStart && ts < todayStart + 86400000) return "Today";
  if (ts >= yestStart && ts < todayStart) return "Yesterday";
  const diff = (nowMs - ts) / 86400000;
  if (diff < 7) return "This week";
  if (diff < 30) return "This month";
  return "Older";
}

/** Days remaining before purge (deleted_at + 7 days). */
export function trashDaysLeft(deletedAtMs: number): number {
  const purge = deletedAtMs + 7 * 86400000;
  return Math.max(0, Math.ceil((purge - Date.now()) / 86400000));
}

/** Format seconds into m:ss or h:mm:ss for playback badges. */
export function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}
