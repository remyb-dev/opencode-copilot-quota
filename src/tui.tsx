/**
 * opencode-copilot-quota
 *
 * Shows the GitHub Copilot premium quota in the opencode session sidebar.
 *
 * One module, two hosts:
 * - opencode 1.x loads `default.tui(api, options)`   (TUI plugin API v1)
 * - opencode 2.x loads `default.setup(context)`      (CLI plugin API v2)
 * Each loader ignores the other's key, so the same file works on both.
 */
import type { TuiPlugin, TuiPluginModule, TuiHostSlotMap } from "@opencode-ai/plugin/tui"
import type { BoxRenderable, Renderable, RGBA } from "@opentui/core"
import { useTerminalDimensions, type JSX } from "@opentui/solid"
import { createEffect, createSignal, on, onCleanup, Show, type Accessor } from "solid-js"
import { existsSync } from "fs"
import { mkdir, readFile, rename, writeFile } from "fs/promises"
import { homedir } from "os"
import { dirname, isAbsolute, join } from "path"

const PLUGIN_ID = "copilot-quota"

/* -------------------------------------------------------------------------- */
/* Options                                                                    */
/* -------------------------------------------------------------------------- */

type Language = "en" | "fr"

type Options = {
  /** Periodic refresh interval, in minutes (default: 5) */
  refreshMinutes: number
  /** Minimum delay between two fetches triggered by session activity, in seconds (default: 30) */
  minGapSeconds: number
  /** UI language (default: auto-detected from LANG / Intl, fallback "en") */
  language: Language
  /** Sidebar slot order on opencode 1.x, lower = higher in the sidebar (default: 50) */
  order: number
  /**
   * Worked days of the week, as ISO weekday numbers: 1 = Monday … 7 = Sunday (0 is also
   * accepted for Sunday). Default: every day. E.g. [1, 2, 3, 4, 5] = Monday to Friday.
   * Only worked days count for the usage rate, the daily budget and the projection.
   * Stored as JS `Date#getDay()` values (0 = Sunday … 6 = Saturday).
   */
  workDays: ReadonlySet<number>
  /**
   * Show a one-line summary in the status line at the very bottom (left of the session
   * context/cost details) whenever the session sidebar is hidden (default: true).
   */
  bottomBar: boolean
  /**
   * GitHub host to query, for GitHub Enterprise (e.g. "cagip.ghe.com" or "https://cagip.ghe.com").
   * Default: the `enterpriseUrl` stored by opencode with the Copilot credentials, else github.com.
   */
  enterpriseUrl?: string
}

const ALL_DAYS: ReadonlySet<number> = new Set([0, 1, 2, 3, 4, 5, 6])

function parseWorkDays(v: unknown): ReadonlySet<number> {
  if (!Array.isArray(v)) return ALL_DAYS
  const days = new Set<number>()
  for (const d of v) {
    if (typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 7) days.add(d % 7)
  }
  return days.size > 0 ? days : ALL_DAYS
}

function detectLanguage(): Language {
  const candidates = [
    process.env.LC_ALL,
    process.env.LC_MESSAGES,
    process.env.LANG,
    Intl.DateTimeFormat().resolvedOptions().locale,
  ]
  for (const c of candidates) {
    if (!c || c.startsWith("C") || c === "POSIX") continue
    return c.toLowerCase().startsWith("fr") ? "fr" : "en"
  }
  return "en"
}

function resolveOptions(raw: Readonly<Record<string, unknown>> | undefined): Options {
  const num = (v: unknown, def: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : def)
  const lang = raw?.language === "fr" || raw?.language === "en" ? (raw.language as Language) : detectLanguage()
  return {
    refreshMinutes: num(raw?.refreshMinutes, 5),
    minGapSeconds: num(raw?.minGapSeconds, 30),
    language: lang,
    order: num(raw?.order, 50),
    workDays: parseWorkDays(raw?.workDays),
    bottomBar: raw?.bottomBar !== false,
    enterpriseUrl: typeof raw?.enterpriseUrl === "string" && raw.enterpriseUrl.trim() ? raw.enterpriseUrl : undefined,
  }
}

/* -------------------------------------------------------------------------- */
/* i18n                                                                       */
/* -------------------------------------------------------------------------- */

const MESSAGES = {
  en: {
    locale: "en-US",
    loading: "Loading…",
    noAuth: "Not connected to github-copilot (run /connect)",
    noQuota: "Premium quota not found",
    unlimited: "Unlimited",
    remaining: (pct: number) => `remaining (${pct}%)`,
    reset: "Reset",
    days: "d",
    workDays: "wd",
    budget: "Budget/day",
    usage: "Usage/day",
    budgetWork: "Budget/workday",
    usageWork: "Usage/workday",
    runout: (d: number) => `Runs out in ~${d} d at current pace`,
    projection: "End-of-month projection",
    overage: "Overage",
    perDay: "/d",
    perWorkDay: "/wd",
    compactBudget: "budget",
    compactUsage: "usage",
    today: "Today",
    compactToday: "today",
  },
  fr: {
    locale: "fr-FR",
    loading: "Chargement…",
    noAuth: "Pas de connexion github-copilot (/connect)",
    noQuota: "Quota premium introuvable",
    unlimited: "Illimité",
    remaining: (pct: number) => `restants (${pct}%)`,
    reset: "Reset",
    days: "j",
    workDays: "j ouvrés",
    budget: "Budget/jour",
    usage: "Conso/jour",
    budgetWork: "Budget/j ouvré",
    usageWork: "Conso/j ouvré",
    runout: (d: number) => `Épuisé dans ~${d} j au rythme actuel`,
    projection: "Projection fin de mois",
    overage: "Dépassement",
    perDay: "/j",
    perWorkDay: "/j ouvré",
    compactBudget: "budget",
    compactUsage: "conso",
    today: "Aujourd'hui",
    compactToday: "auj.",
  },
} as const

type Messages = (typeof MESSAGES)[Language]

/* -------------------------------------------------------------------------- */
/* Copilot token                                                              */
/* -------------------------------------------------------------------------- */

const COPILOT_IDS = ["github-copilot", "github-copilot-enterprise"]

function dataDir() {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(base, "opencode")
}

type Credential = {
  token: string
  /** GitHub Enterprise host the token belongs to, as stored by opencode (e.g. "cagip.ghe.com"). */
  enterpriseUrl?: string
}

function credentialFrom(value: any, token: unknown): Credential | undefined {
  if (typeof token !== "string" || !token) return undefined
  const enterpriseUrl = typeof value?.enterpriseUrl === "string" && value.enterpriseUrl ? value.enterpriseUrl : undefined
  return { token, enterpriseUrl }
}

/** opencode 1.x: credentials live in `<data>/auth.json`. */
async function credentialFromAuthFile(): Promise<Credential | undefined> {
  try {
    const auth = JSON.parse(await readFile(join(dataDir(), "auth.json"), "utf8"))
    for (const id of COPILOT_IDS) {
      const entry = auth?.[id]
      const credential = credentialFrom(entry, entry?.refresh || entry?.access || entry?.key)
      if (credential) return credential
    }
  } catch {}
  return undefined
}

/** opencode 2.x: credentials live in the `credential` table of `<data>/opencode.db`. */
async function credentialFromDatabase(): Promise<Credential | undefined> {
  const configured = process.env.OPENCODE_DB
  const file = configured ? (isAbsolute(configured) ? configured : join(dataDir(), configured)) : join(dataDir(), "opencode.db")
  if (!existsSync(file)) return undefined
  let sqlite: any
  try {
    // @ts-ignore -- Bun-only module (opencode runs on Bun); no types needed
    sqlite = await import("bun:sqlite")
  } catch {
    return undefined
  }
  let db: any
  try {
    db = new sqlite.Database(file, { readonly: true })
    const table = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'credential'").get()
    if (!table) return undefined
    const placeholders = COPILOT_IDS.map(() => "?").join(", ")
    const rows: Array<{ value: string }> = db
      .query(
        `SELECT value FROM credential WHERE integration_id IN (${placeholders}) ORDER BY active DESC, time_updated DESC`,
      )
      .all(...COPILOT_IDS)
    for (const row of rows) {
      const value = typeof row.value === "string" ? JSON.parse(row.value) : row.value
      const credential = credentialFrom(value, value?.type === "oauth" ? value.refresh || value.access : value?.key)
      if (credential) return credential
    }
  } catch {
  } finally {
    try {
      db?.close()
    } catch {}
  }
  return undefined
}

async function readCredential(preferDatabase: boolean): Promise<Credential | undefined> {
  const env = process.env.COPILOT_QUOTA_TOKEN
  if (env) return { token: env }
  const sources = preferDatabase
    ? [credentialFromDatabase, credentialFromAuthFile]
    : [credentialFromAuthFile, credentialFromDatabase]
  for (const source of sources) {
    const credential = await source()
    if (credential) return credential
  }
  return undefined
}

/**
 * REST API base URL for a GitHub host, as used by opencode's Copilot auth:
 * github.com -> https://api.github.com, cagip.ghe.com -> https://api.cagip.ghe.com.
 * Accepts a bare host or a URL ("https://cagip.ghe.com/").
 */
function apiBaseUrl(host: string | undefined) {
  const domain = (host ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/^api\./i, "")
    .toLowerCase()
  return `https://api.${domain || "github.com"}`
}

/* -------------------------------------------------------------------------- */
/* Copilot API                                                                */
/* -------------------------------------------------------------------------- */

type Quota = {
  entitlement: number
  remaining: number
  used: number
  percentRemaining: number
  unlimited: boolean
  overageCount: number
  resetAt: Date
  plan?: string
  /** Credits consumed since local midnight, when it could be tracked (see trackToday). */
  usedToday?: number
}

class QuotaError extends Error {
  constructor(
    public code: "noAuth" | "noQuota" | "http",
    message?: string,
  ) {
    super(message ?? code)
  }
}

async function fetchQuota(preferDatabase: boolean, enterpriseUrl?: string): Promise<Quota> {
  const credential = await readCredential(preferDatabase)
  if (!credential) throw new QuotaError("noAuth")
  const host = process.env.COPILOT_QUOTA_ENTERPRISE_URL || enterpriseUrl || credential.enterpriseUrl
  const res = await fetch(`${apiBaseUrl(host)}/copilot_internal/user`, {
    headers: {
      Authorization: `token ${credential.token}`,
      Accept: "application/json",
      "Editor-Version": "vscode/1.99.0",
      "X-Github-Api-Version": "2025-04-01",
    },
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) throw new QuotaError("http", `HTTP ${res.status}`)
  const body: any = await res.json()
  const q = body?.quota_snapshots?.premium_interactions
  if (!q) throw new QuotaError("noQuota")
  const entitlement = Number(q.entitlement ?? 0)
  const remaining = Number(q.remaining ?? q.quota_remaining ?? 0)
  const quota: Quota = {
    entitlement,
    remaining,
    used: Number(q.credits_used ?? entitlement - remaining),
    percentRemaining: Number(q.percent_remaining ?? (entitlement ? (remaining / entitlement) * 100 : 0)),
    unlimited: Boolean(q.unlimited),
    overageCount: Number(q.overage_count ?? 0),
    resetAt: new Date(body.quota_reset_date_utc ?? body.quota_reset_date),
    plan: body.copilot_plan,
  }
  if (!quota.unlimited) quota.usedToday = await trackToday(apiBaseUrl(host), quota)
  return quota
}

/* -------------------------------------------------------------------------- */
/* Daily usage tracking                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The API only exposes the credits used since the start of the billing period. To know what
 * was consumed today, the counter is persisted locally (one entry per GitHub host):
 * - `baseline`: value of the counter at the start of `day` (local date)
 * - `last`: last observed value, used as the next day's baseline
 * Shared by every opencode instance; read-modify-write races only affect a single observation.
 */
type DailyEntry = { day: string; baseline: number; last: number; resetAt: string }

function stateFile() {
  const base = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(base, "opencode", "copilot-quota.json")
}

function localDay(d: Date) {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function startOfLocalDay(t: number) {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

async function trackToday(key: string, q: Quota): Promise<number | undefined> {
  const file = stateFile()
  let store: Record<string, DailyEntry> = {}
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"))
    if (parsed && typeof parsed === "object") store = parsed
  } catch {}

  const now = Date.now()
  const today = localDay(new Date(now))
  const resetAt = q.resetAt.toISOString()
  const entry = store[key]
  let baseline: number
  if (!entry || typeof entry.baseline !== "number" || typeof entry.last !== "number") {
    // first observation ever: what was consumed earlier today is unknown
    baseline = q.used
  } else if (entry.resetAt !== resetAt) {
    // new billing period: the counter restarted from 0 at the period start
    const periodStart = new Date(q.resetAt)
    periodStart.setUTCMonth(periodStart.getUTCMonth() - 1)
    baseline = periodStart.getTime() >= startOfLocalDay(now) ? 0 : q.used
  } else if (entry.day !== today) {
    // first observation of the day: start from the last value seen before today
    baseline = entry.last
  } else {
    baseline = entry.baseline
  }
  if (baseline > q.used) baseline = q.used

  store[key] = { day: today, baseline, last: q.used, resetAt }
  try {
    await mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(store, null, 2))
    await rename(tmp, file)
  } catch {}
  return q.used - baseline
}

/* -------------------------------------------------------------------------- */
/* Computations                                                               */
/* -------------------------------------------------------------------------- */

const BAR_WIDTH = 24
const DAY = 86_400_000

function bar(ratio: number) {
  const filled = Math.max(0, Math.min(BAR_WIDTH, Math.round(ratio * BAR_WIDTH)))
  return { full: "█".repeat(filled), empty: "░".repeat(BAR_WIDTH - filled) }
}

type WorkDays = ReadonlySet<number>

/** Whether a date falls on a worked day (local time). */
function isWorkDay(date: Date, workDays: WorkDays) {
  return workDays.has(date.getDay())
}

function nextLocalMidnight(t: number) {
  const d = new Date(t)
  d.setHours(24, 0, 0, 0)
  return d.getTime()
}

/** Number of worked days (fractional) between two timestamps. */
function workDaysBetween(from: number, to: number, workDays: WorkDays) {
  if (workDays.size >= 7) return Math.max(0, (to - from) / DAY)
  let total = 0
  for (let t = from; t < to; ) {
    const next = Math.min(to, nextLocalMidnight(t))
    if (isWorkDay(new Date(t), workDays)) total += (next - t) / DAY
    t = next
  }
  return total
}

/** Timestamp reached after consuming `days` worked days starting at `from`. */
function addWorkDays(from: number, days: number, workDays: WorkDays) {
  if (workDays.size >= 7) return from + days * DAY
  let t = from
  let left = days
  while (left > 0) {
    const next = nextLocalMidnight(t)
    if (isWorkDay(new Date(t), workDays)) {
      const span = (next - t) / DAY
      if (span >= left) return t + left * DAY
      left -= span
    }
    t = next
  }
  return t
}

function stats(q: Quota, workDays: WorkDays) {
  const now = Date.now()
  const reset = q.resetAt.getTime()
  const daysLeft = Math.max(0, (reset - now) / DAY)
  // billing period start = reset date - 1 month
  const startDate = new Date(q.resetAt)
  startDate.setUTCMonth(startDate.getUTCMonth() - 1)
  const start = startDate.getTime()
  // all rates below are expressed per worked day
  const periodWorkDays = workDaysBetween(start, reset, workDays)
  const workDaysLeft = workDaysBetween(now, reset, workDays)
  const elapsedWorkDays = Math.max(0.5, workDaysBetween(start, now, workDays))
  const perDayUsed = q.used / elapsedWorkDays
  const perDayBudget = workDaysLeft > 0 ? q.remaining / workDaysLeft : q.remaining
  const projected = q.used + perDayUsed * workDaysLeft
  // calendar days until the remaining credits run out at the current pace
  const runoutDays =
    perDayUsed > 0 ? (addWorkDays(now, q.remaining / perDayUsed, workDays) - now) / DAY : Infinity
  // today's budget, as of this morning: remaining credits at midnight spread over the worked
  // days left from midnight (so it does not shrink while consuming today)
  const todayWorked = isWorkDay(new Date(now), workDays)
  const workDaysFromToday = workDaysBetween(startOfLocalDay(now), reset, workDays)
  const todayBudget =
    q.usedToday === undefined || !todayWorked
      ? undefined
      : (q.remaining + q.usedToday) / Math.max(1, workDaysFromToday)
  return { daysLeft, workDaysLeft, periodWorkDays, perDayUsed, perDayBudget, projected, runoutDays, todayBudget }
}

/* -------------------------------------------------------------------------- */
/* Host-independent core                                                      */
/* -------------------------------------------------------------------------- */

type Colors = {
  text: RGBA
  muted: RGBA
  error: RGBA
  warning: RGBA
  success: RGBA
}

/** What the core needs from opencode, implemented once per plugin API version. */
type Host = {
  options: Readonly<Record<string, unknown>> | undefined
  /** Where to look for the Copilot token first. */
  preferDatabase: boolean
  colors: () => Colors
  /** Subscribes to "an assistant turn just finished"; returns an unsubscribe function. */
  onTurnEnd: (handler: () => void) => () => void
  /**
   * Mounts the views. `sidebar` goes into the session sidebar; `bottomBar`, when given and
   * supported by the host, goes into the status line at the bottom of the session. Returns an unmount
   * function when the API provides one.
   */
  mount: (
    views: {
      sidebar: () => JSX.Element
      /** `width`: columns available for the summary, used to pick a variant that fits. */
      /** `strict`: show nothing rather than overflow when even the shortest variant does not fit. */
      bottomBar?: (width: Accessor<number>, strict?: boolean) => JSX.Element
    },
    order: number,
  ) => (() => void) | void
}

function start(host: Host): () => void {
  const opts = resolveOptions(host.options)
  const t = MESSAGES[opts.language]

  const [quota, setQuota] = createSignal<Quota>()
  const [error, setError] = createSignal<string>()
  let last = 0
  let inflight = false

  const refresh = async (force = false) => {
    if (inflight) return
    if (!force && Date.now() - last < opts.minGapSeconds * 1000) return
    inflight = true
    last = Date.now()
    try {
      setQuota(await fetchQuota(host.preferDatabase, opts.enterpriseUrl))
      setError(undefined)
    } catch (e: any) {
      setError(e instanceof QuotaError && e.code !== "http" ? t[e.code] : (e?.message ?? String(e)))
    } finally {
      inflight = false
    }
  }

  refresh(true)
  const timer = setInterval(() => refresh(true), opts.refreshMinutes * 60 * 1000)
  const unsubscribe = host.onTurnEnd(() => refresh())
  // The sidebar view is only mounted while the sidebar is shown: count live instances to
  // know whether the compact bottom-bar view should be displayed instead.
  const [sidebarViews, setSidebarViews] = createSignal(0)
  const view = { colors: host.colors, quota, error, t, workDays: opts.workDays }
  const unmount = host.mount(
    {
      sidebar: () => {
        setSidebarViews((n) => n + 1)
        onCleanup(() => setSidebarViews((n) => n - 1))
        return <QuotaView {...view} />
      },
      bottomBar: opts.bottomBar
        ? (width, strict) => (
            // always render a container: slot entries with an empty first render are dropped
            <box flexDirection="row" flexShrink={0}>
              <Show when={sidebarViews() === 0}>
                <CompactQuotaView {...view} width={width} strict={strict} />
              </Show>
            </box>
          )
        : undefined,
    },
    opts.order,
  )

  return () => {
    clearInterval(timer)
    unsubscribe()
    unmount?.()
  }
}

type ViewProps = {
  colors: () => Colors
  quota: Accessor<Quota | undefined>
  error: Accessor<string | undefined>
  t: Messages
  workDays: WorkDays
}

function formatter(t: Messages) {
  return (n: number) => Math.round(n).toLocaleString(t.locale).replace(/\u202f|\u00a0/g, " ")
}

/** Green when on track, yellow when consuming faster than the (worked) calendar, red below 10%. */
function statusColor(q: Quota, s: ReturnType<typeof stats>, c: Colors) {
  const r = q.entitlement ? q.remaining / q.entitlement : 0
  const expected = s.periodWorkDays > 0 ? s.workDaysLeft / s.periodWorkDays : 0
  if (r < 0.1) return c.error
  if (r < expected * 0.8) return c.warning
  return c.success
}

/** Today's usage: warning when above today's budget (no budget on non-worked days). */
function todayColor(q: Quota, s: ReturnType<typeof stats>, c: Colors) {
  return s.todayBudget !== undefined && (q.usedToday ?? 0) > s.todayBudget ? c.warning : c.text
}

type Segment = { text: string; fg: RGBA }

/**
 * One-line summary for the bottom bar, ending with a separator. From the most to the least
 * complete variant, the first one that fits in `width` columns is shown:
 *   `Copilot 20% · 6 000 · today 120 · budget 750 · usage 1 852 /d · ⚠ ~5 d  │`
 *   `Copilot 20% · today 120 · budget 750 · usage 1 852 /d · ⚠ ~5 d  │`
 *   `Copilot 20% · budget 750 · usage 1 852 /d · ⚠ ~5 d  │`
 *   `Copilot 20% · today 120 · ⚠ ~5 d  │`
 *   `Copilot 20% · ⚠ ~5 d  │`
 * Usage is in warning color when above the budget (today's usage when above today's budget);
 * `⚠ ~N d` only appears when the projection exceeds the quota.
 */
function CompactQuotaView(props: ViewProps & { width: Accessor<number>; strict?: boolean }) {
  const t = props.t
  const perDay = props.workDays.size < 7 ? t.perWorkDay : t.perDay
  const c = () => props.colors()
  const fmt = formatter(t)

  const segments = (): Segment[] => {
    const col = c()
    const sep = { text: " · ", fg: col.muted }
    const end = { text: "  │", fg: col.muted }
    const head = { text: "Copilot ", fg: col.muted }
    const q = props.quota()
    if (!q) return props.error() ? [{ text: "Copilot ⚠", fg: col.error }, end] : []
    if (q.unlimited) return [head, { text: t.unlimited, fg: col.success }, end]
    const s = stats(q, props.workDays)
    const percent = { text: `${Math.round(q.percentRemaining)}%`, fg: statusColor(q, s, col) }
    const remaining = [sep, { text: fmt(q.remaining), fg: col.text }]
    const today =
      q.usedToday === undefined
        ? []
        : [
            sep,
            { text: `${t.compactToday} `, fg: col.muted },
            { text: fmt(q.usedToday), fg: todayColor(q, s, col) },
          ]
    const rates = [
      sep,
      { text: `${t.compactBudget} `, fg: col.muted },
      { text: fmt(s.perDayBudget), fg: col.text },
      sep,
      { text: `${t.compactUsage} `, fg: col.muted },
      { text: fmt(s.perDayUsed), fg: s.perDayUsed > s.perDayBudget ? col.warning : col.text },
      { text: ` ${perDay}`, fg: col.muted },
    ]
    const runout =
      s.projected > q.entitlement
        ? [sep, { text: `⚠ ~${Math.floor(s.runoutDays)} ${t.days}`, fg: col.warning }]
        : []
    const variants = [
      [head, percent, ...remaining, ...today, ...rates, ...runout, end],
      [head, percent, ...today, ...rates, ...runout, end],
      [head, percent, ...rates, ...runout, end],
      [head, percent, ...today, ...runout, end],
      [head, percent, ...runout, end],
    ]
    const length = (v: Segment[]) => v.reduce((n, seg) => n + seg.text.length, 0)
    const fit = variants.find((v) => length(v) <= props.width())
    return fit ?? (props.strict ? [] : variants[variants.length - 1])
  }

  return (
    <text fg={c().muted} flexShrink={0} wrapMode="none">
      {segments().map((seg) => (
        <span style={{ fg: seg.fg }}>{seg.text}</span>
      ))}
    </text>
  )
}

function QuotaView(props: ViewProps) {
  const t = props.t
  const partialWeek = props.workDays.size < 7
  const c = () => props.colors()
  const fmt = formatter(t)

  return (
    <box flexDirection="column" flexShrink={0}>
      <text fg={c().text}>
        <b>Copilot</b>
        <Show when={props.quota()?.plan}>
          <span style={{ fg: c().muted }}> ({props.quota()!.plan})</span>
        </Show>
      </text>
      <Show
        when={props.quota()}
        fallback={<text fg={props.error() ? c().error : c().muted}>{props.error() ?? t.loading}</text>}
      >
        {(q) => {
          const s = () => stats(q(), props.workDays)
          const ratio = () => (q().entitlement ? q().remaining / q().entitlement : 0)
          const color = () => statusColor(q(), s(), c())
          return (
            <Show when={!q().unlimited} fallback={<text fg={c().success}>{t.unlimited}</text>}>
              <text>
                <span style={{ fg: color() }}>{bar(ratio()).full}</span>
                <span style={{ fg: c().muted }}>{bar(ratio()).empty}</span>
              </text>
              <text fg={c().text}>
                {fmt(q().remaining)}{" "}
                <span style={{ fg: c().muted }}>
                  / {fmt(q().entitlement)} {t.remaining(Math.round(q().percentRemaining))}
                </span>
              </text>
              <text fg={c().muted}>
                {t.reset} {q().resetAt.toLocaleDateString(t.locale, { day: "numeric", month: "short" })} ·{" "}
                {Math.ceil(s().daysLeft)} {t.days}
                {partialWeek ? ` (${Math.ceil(s().workDaysLeft)} ${t.workDays})` : ""}
              </text>
              <text fg={c().muted}>
                {partialWeek ? t.budgetWork : t.budget} <span style={{ fg: c().text }}>{fmt(s().perDayBudget)}</span>
              </text>
              <text fg={c().muted}>
                {partialWeek ? t.usageWork : t.usage} <span style={{ fg: c().text }}>{fmt(s().perDayUsed)}</span>
              </text>
              <Show when={q().usedToday !== undefined}>
                <text fg={c().muted}>
                  {t.today}{" "}
                  <span style={{ fg: todayColor(q(), s(), c()) }}>{fmt(q().usedToday!)}</span>
                  {s().todayBudget !== undefined ? ` / ${fmt(s().todayBudget!)}` : ""}
                </text>
              </Show>
              <text fg={s().projected > q().entitlement ? c().warning : c().muted}>
                {s().projected > q().entitlement
                  ? t.runout(Math.floor(s().runoutDays))
                  : `${t.projection} ${fmt(s().projected)}`}
              </text>
              <Show when={q().overageCount > 0}>
                <text fg={c().warning}>
                  {t.overage}: {fmt(q().overageCount)}
                </text>
              </Show>
            </Show>
          )
        }}
      </Show>
    </box>
  )
}

/* -------------------------------------------------------------------------- */
/* opencode 1.x adapter (@opencode-ai/plugin/tui)                             */
/* -------------------------------------------------------------------------- */

/** Columns kept, when possible, for the directory on the left of the status line. */
const STATUS_MIN_DIRECTORY = 12

/** Gap kept between the summary and opencode's details on the right of the status line. */
const STATUS_GAP = 2
/** Interval at which the 1.x busy-state overlay is repositioned. */
const OVERLAY_POLL_MS = 250

type V1SlotInput = TuiHostSlotMap["session_prompt"]

/**
 * The 1.x session prompt, as opencode renders it, plus the bottom-bar summary on its status
 * line (directory … context · cost · commands), which has no plugin slot:
 *
 * - idle: the left part of that line is the prompt `hint`, so the summary is given as a hint
 *   (directory on the left, summary on the right, just before opencode's details);
 * - busy: opencode replaces the hint by its spinner and `esc interrupt`, so the summary is
 *   overlaid on the same line, right-aligned before the details, at a position measured from
 *   the prompt's layout (status line = last child of the prompt box, details = its last child).
 *
 * Hidden while retrying, since the line then holds the retry message.
 */
function V1SessionPrompt(props: {
  api: Parameters<TuiPlugin>[0]
  input: V1SlotInput
  render: (width: Accessor<number>, strict?: boolean) => JSX.Element
}) {
  const api = props.api
  const input = props.input

  // Idle: the hint takes exactly the space left by opencode's details (flex basis 0, grow 1).
  // Measure it to pick a variant that fits, keeping the gap and a few columns for the directory.
  const [hintWidth, setHintWidth] = createSignal(0)
  const hintSummaryWidth = () => hintWidth() - STATUS_GAP - STATUS_MIN_DIRECTORY

  // Busy: overlay position, relative to the wrapper.
  const status = () => api.state.session.status(input.session_id)?.type ?? "idle"
  const [overlay, setOverlay] = createSignal<{ top: number; right: number; width: number }>()
  let wrapper: BoxRenderable | undefined
  const place = () => {
    const prompt = wrapper?.isDestroyed ? undefined : (wrapper?.getChildren()[0] as Renderable | undefined)
    const line = prompt?.getChildren().at(-1)
    const parts = line?.getChildren() ?? []
    // [left (spinner, esc interrupt), right (details)]; a single part means retry
    if (!wrapper || !line || parts.length < 2) return setOverlay(undefined)
    const [left, right] = [parts[0]!, parts[parts.length - 1]!]
    const leftUsed = left.getChildren().reduce((total, item) => total + item.width + 1, 0)
    const next = {
      top: line.y - wrapper.y,
      right: wrapper.x + wrapper.width - right.x + STATUS_GAP,
      width: right.x - STATUS_GAP - (left.x + leftUsed + STATUS_GAP),
    }
    const prev = overlay()
    if (!prev || prev.top !== next.top || prev.right !== next.right || prev.width !== next.width) setOverlay(next)
  }
  createEffect(() => {
    if (status() !== "busy") return setOverlay(undefined)
    const timer = setInterval(place, OVERLAY_POLL_MS)
    queueMicrotask(place)
    onCleanup(() => clearInterval(timer))
  })

  return (
    <box flexShrink={0} ref={(el: BoxRenderable) => (wrapper = el)}>
      <api.ui.Prompt
        sessionID={input.session_id}
        visible={input.visible}
        disabled={input.disabled}
        onSubmit={input.on_submit}
        ref={input.ref}
        right={<api.ui.Slot name="session_prompt_right" session_id={input.session_id} />}
        hint={
          <box
            flexDirection="row"
            flexGrow={1}
            flexShrink={1}
            flexBasis={0}
            minWidth={0}
            onSizeChange={function () {
              setHintWidth(this.width)
            }}
            justifyContent="space-between"
            gap={STATUS_GAP}
            marginLeft={1}
            marginRight={STATUS_GAP}
          >
            <text fg={api.theme.current.textMuted} flexShrink={1} wrapMode="none">
              {api.state.path.directory}
            </text>
            {props.render(hintSummaryWidth)}
          </box>
        }
      />
      <Show when={overlay()}>
        {(o) => (
          <box position="absolute" top={o().top} right={o().right} flexDirection="row">
            {props.render(() => o().width, true)}
          </box>
        )}
      </Show>
    </box>
  )
}

const tui: TuiPlugin = async (api, options) => {
  const stop = start({
    options: options as Record<string, unknown> | undefined,
    preferDatabase: false,
    colors: () => {
      const theme = api.theme.current
      return {
        text: theme.text,
        muted: theme.textMuted,
        error: theme.error,
        warning: theme.warning,
        success: theme.success,
      }
    },
    onTurnEnd: (handler) => api.event.on("session.idle", handler),
    mount: (views, order) => {
      const bottomBar = views.bottomBar
      api.slots.register({
        order,
        slots: {
          sidebar_content: () => views.sidebar(),
          // The status line below the prompt has no plugin slot: the session prompt is
          // re-rendered (`session_prompt` is a replace slot) with the same props as opencode,
          // plus the summary. See V1SessionPrompt.
          ...(bottomBar
            ? {
                session_prompt: (_ctx, props) => <V1SessionPrompt api={api} input={props} render={bottomBar} />,
              }
            : {}),
        },
      })
    },
  })
  api.lifecycle.onDispose(stop)
}

/* -------------------------------------------------------------------------- */
/* opencode 2.x adapter (@opencode/plugin/tui)                                */
/* -------------------------------------------------------------------------- */

/**
 * Minimal structural view of the v2 `Plugin.Context` actually used here, so the
 * package does not depend on `@opencode/plugin`.
 */
type V2Feedback = { readonly base: RGBA }
type V2Context = {
  readonly options: Readonly<Record<string, unknown>>
  readonly theme: {
    readonly text: {
      readonly base: RGBA
      readonly muted: RGBA
      readonly feedback: {
        readonly error: V2Feedback
        readonly warning: V2Feedback
        readonly success: V2Feedback
      }
    }
  }
  readonly data: {
    readonly on: (type: string, handler: (event: unknown) => void) => () => void
  }
  readonly ui: {
    readonly slot: (
      claim:
        | { readonly append: "sidebar.content"; readonly render: (input: unknown) => JSX.Element }
        | { readonly after: "prompt.footer.file"; readonly render: (input: V2PromptFooterInput) => JSX.Element },
    ) => () => void
  }
}
/** Input of the v2 `prompt.footer.*` slots. */
type V2PromptFooterInput = { readonly sessionID?: string; readonly mode: "normal" | "shell"; readonly showDetails: boolean }

/** Gap between the items of the v2 prompt footer row. */
const V2_FOOTER_GAP = 2

/**
 * v2 bottom-bar host. Placed right after `prompt.footer.file`, i.e. a direct child of the
 * footer row, just before opencode's own details (context · cost, commands). The row is
 * `[location (flexible)] [file] [this] [opencode details…]`: the summary may use what is
 * left once opencode's items and the gaps are taken, keeping a few columns for the location.
 * Measured from public renderable getters on size/terminal changes, plus a slow poll since
 * opencode's own items change size without notifying plugins.
 */
function V2StatusSummary(props: {
  input: V2PromptFooterInput
  render: (width: Accessor<number>) => JSX.Element
}) {
  const [width, setWidth] = createSignal(0)
  let self: BoxRenderable | undefined
  const measure = () => {
    const row = self?.parent as Renderable | null | undefined
    if (!self || !row || self.isDestroyed) return
    const items = row.getChildren()
    const others = items
      .filter((item, index) => index > 0 && item !== self)
      .reduce((total, item) => total + item.width, 0)
    setWidth(row.width - others - V2_FOOTER_GAP * (items.length - 1) - STATUS_MIN_DIRECTORY)
  }
  const terminal = useTerminalDimensions()
  createEffect(on(terminal, () => queueMicrotask(measure), { defer: true }))
  const timer = setInterval(measure, 1000)
  onCleanup(() => clearInterval(timer))
  return (
    <box
      flexDirection="row"
      flexShrink={0}
      ref={(el: BoxRenderable) => {
        self = el
        queueMicrotask(measure)
      }}
      onSizeChange={() => queueMicrotask(measure)}
    >
      <Show when={props.input.sessionID && props.input.mode === "normal"}>{props.render(width)}</Show>
    </box>
  )
}

function setup(context: V2Context) {
  return start({
    options: context.options,
    preferDatabase: true,
    colors: () => {
      const theme = context.theme
      return {
        text: theme.text.base,
        muted: theme.text.muted,
        error: theme.text.feedback.error.base,
        warning: theme.text.feedback.warning.base,
        success: theme.text.feedback.success.base,
      }
    },
    onTurnEnd: (handler) => {
      const stops = ["session.execution.succeeded", "session.execution.failed"].map((type) =>
        context.data.on(type, handler),
      )
      return () => stops.forEach((stop) => stop())
    },
    mount: (views) => {
      const bottomBar = views.bottomBar
      const stops = [context.ui.slot({ append: "sidebar.content", render: () => views.sidebar() })]
      if (bottomBar) {
        stops.push(
          context.ui.slot({
            after: "prompt.footer.file",
            render: (input: V2PromptFooterInput) => <V2StatusSummary input={input} render={bottomBar} />,
          }),
        )
      }
      return () => stops.forEach((stop) => stop())
    },
  })
}

/* -------------------------------------------------------------------------- */
/* Module                                                                     */
/* -------------------------------------------------------------------------- */

const plugin: TuiPluginModule & { id: string; setup: typeof setup } = {
  id: PLUGIN_ID,
  tui,
  setup,
}

export default plugin
