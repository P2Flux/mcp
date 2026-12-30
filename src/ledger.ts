import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, statSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Config } from './config.js'

/**
 * What was spent, kept on this computer: the daily limit is checked against it, and it is what
 * `spending_report` shows. Written before a payment is attempted (as a reservation) and corrected
 * after, so a crash in between counts the money as spent rather than forgetting it.
 */
export type Entry = {
  at: number
  url: string
  units: string
  /** A reservation's own id: two reservations in one millisecond for one page are still two. */
  id?: string
  /** exact: a transaction hash. prepaid: a deposit is 'deposit', a page paid from the balance 'voucher', unused balance taken back 'refund'. */
  /** `unconfirmed`: signed for a site that did not confirm it (whatever it answered) - it may still collect it, so it counts.
   *  `failed`: signed, and the chain shows that it can never be collected - the only way a signed payment stops counting early. */
  kind: 'exact' | 'deposit' | 'voucher' | 'reserved' | 'refund' | 'unconfirmed' | 'failed'
  transaction?: string
  /** The signed USDC authorization (never the signature), written down before it leaves this computer: what the chain is asked about. */
  auth?: Auth
  /** A prepaid deposit, not a payment for one page - told apart also while it is not confirmed. */
  deposit?: true
  /** The page came: reading it again is a new purchase, not a repeat. */
  delivered?: true
  /** A voucher signed for a page that did not come. */
  unconfirmed?: true
  /** Settled according to the chain itself, not only according to the site. */
  onChain?: true
}
export type Auth = { network: string; from: string; nonce: string; validBefore: number }

const path = (config: Config) => join(config.dir, 'spending.json')

export function entries(config: Config): Entry[] {
  if (!existsSync(path(config))) return []
  const parsed = JSON.parse(readFileSync(path(config), 'utf8')) as unknown
  if (!Array.isArray(parsed)) throw new Error('the spending log is damaged; refusing to pay until it is fixed or removed')
  return parsed as Entry[]
}

const DAY_MS = 86_400_000

/* Two servers on one wallet (two assistants on one machine) must not read, add and write the log at
 * once: each takes this lock first. A lock older than ten seconds belongs to a process that died. */
const LOCK_STALE_MS = 10_000
export function withLock<T>(config: Config, fn: () => T): T {
  mkdirSync(config.dir, { recursive: true, mode: 0o700 })
  const lock = `${path(config)}.lock`
  const deadline = Date.now() + 5_000
  for (;;) {
    try {
      mkdirSync(lock)
      break
    } catch {
      try {
        /* Two waiters can both judge one dead lock stale; the slower must not delete the lock the faster
         * one has taken since. So the stale lock is first moved aside under a name of our own (atomic:
         * only one waiter gets it), checked again there, and put back if it turns out to be a fresh one. */
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          const aside = `${lock}.${randomUUID()}.stale`
          renameSync(lock, aside)
          if (Date.now() - statSync(aside).mtimeMs > LOCK_STALE_MS) rmSync(aside, { recursive: true, force: true })
          else renameSync(aside, lock)
        }
      } catch {
        /* vanished meanwhile */
      }
      if (Date.now() > deadline) throw new Error('the spending log is locked by another P2Flux process; try again in a moment')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  try {
    return fn()
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}

function save(config: Config, list: Entry[]) {
  mkdirSync(config.dir, { recursive: true, mode: 0o700 })
  // Pruned by age (a week behind the newest entry), never by count: a flood of tiny entries must not
  // push the big ones out of the day's window.
  const newest = list.reduce((m, e) => Math.max(m, e.at), 0)
  const cutoff = newest - 7 * DAY_MS
  writeDurably(config, 'spending.json', list.filter((e) => e.at >= cutoff).slice(-50_000))
}

/** On the disk, name and all, before a signature or a call leaves: a power cut must not forget it either. Only under the lock. */
export function writeDurably(config: Config, name: string, value: unknown) {
  const tmp = join(config.dir, `${name}.${process.pid}.${Date.now()}.tmp`)
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(value))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, join(config.dir, name))
  try {
    const dir = openSync(config.dir, 'r')
    try { fsyncSync(dir) } finally { closeSync(dir) }
  } catch {
    /* Windows cannot sync a folder */
  }
}

/** A signature can be collected until it expires, so its 24 hours start there and not when it was signed. */
const inWindow = (e: Entry, now: number) => now - Math.max(e.at, (e.auth?.validBefore ?? 0) * 1000) < DAY_MS

/**
 * Money that left the wallet in the last 24 hours, or that a site can still collect: payments and prepaid
 * deposits, confirmed or not. Not vouchers (those spend a deposit already counted), nor what the chain shows as failed.
 */
export const spentToday = (list: Entry[], now = Date.now()): bigint =>
  list.filter((e) => inWindow(e, now) && e.kind !== 'voucher' && e.kind !== 'refund' && e.kind !== 'failed').reduce((sum, e) => sum + BigInt(e.units), 0n)

/** Signed (or being signed), and nobody knows yet whether it was collected. */
export const isOpen = (e: Entry) => e.kind === 'unconfirmed' || e.kind === 'reserved'

/** A reservation without a signature belongs to a payment being made right now, or to a process that died before it signed. */
const IN_FLIGHT_MS = 120_000

/** Signed, and only the chain can still tell what became of it: a site's receipt is the site's word. */
export const isUnproven = (e: Entry) => !!e.auth && !e.onChain && e.kind !== 'failed'

/**
 * An earlier payment for this page that bought nothing and that the chain has not settled either way: a second
 * one must not be signed beside it. A receipt without the page does not open the way: a site could make one up
 * each time. Nor does a voucher from the prepaid balance: the site may have raised what it was charged.
 * A call to an API (#POST) stays closed also when the chain shows it was collected: the work was most likely done.
 */
export const openPaymentFor = (list: Entry[], url: string, now = Date.now()): Entry | undefined =>
  list.find((e) => e.url === url && !e.delivered && inWindow(e, now) &&
    (isUnproven(e) || (e.kind === 'exact' && url.endsWith('#POST')) || e.kind === 'unconfirmed' || (e.kind === 'voucher' && !!e.unconfirmed) || (e.kind === 'reserved' && now - e.at < IN_FLIGHT_MS)))

/** A prepaid deposit at this site that nobody confirmed: another one must not be made beside it. */
export const openDepositAt = (list: Entry[], host: string, now = Date.now()): boolean =>
  list.some((e) => !!e.deposit && isOpen(e) && inWindow(e, now) && URL.canParse(e.url) && new URL(e.url).host === host)

/** Write down what the chain says about open payments: collected, or never to be collected. */
export function resolve(config: Config, outcomes: Map<string, 'collected' | 'failed'>) {
  if (!outcomes.size) return
  withLock(config, () =>
    save(config, entries(config).map((e): Entry => {
      const outcome = isUnproven(e) ? outcomes.get(e.auth!.nonce) : undefined
      if (!outcome) return e
      return outcome === 'failed' ? { ...e, kind: 'failed' } : { ...e, kind: e.deposit || e.kind === 'deposit' ? 'deposit' : 'exact', onChain: true }
    })),
  )
}

/** Why a page payment of `units` may not leave the wallet now, or null. (Deposits are bounded by the prepaid cap, in depositFor.) */
export function refusal(config: Config, units: bigint, list: Entry[], now = Date.now()): string | null {
  if (units > config.perPayment) return 'above the limit per payment'
  if (spentToday(list, now) + units > config.perDay) return 'above the daily limit'
  return null
}

/**
 * Access tokens a site gave for a payment that bought a period (a subscription), kept per site and
 * sent back only to that site. Base64url, 43 characters; expired ones are dropped.
 */
export type Access = { token: string; expires: number }
const accessPath = (config: Config) => join(config.dir, 'access.json')
export const ACCESS_TOKEN = /^[A-Za-z0-9_-]{43}$/

function accessMap(config: Config): Record<string, Access[]> {
  if (!existsSync(accessPath(config))) return {}
  try {
    const parsed = JSON.parse(readFileSync(accessPath(config), 'utf8')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, Access[]>) : {}
  } catch {
    return {}
  }
}

/** The unexpired tokens for a site, newest first, at most 10 (what a site reads). */
export function accessTokens(config: Config, host: string, now = Date.now()): string[] {
  const list = accessMap(config)[host.toLowerCase()]
  return (Array.isArray(list) ? list : []).filter((a) => a && ACCESS_TOKEN.test(a.token) && a.expires > now).sort((a, b) => b.expires - a.expires).slice(0, 10).map((a) => a.token)
}

/** Sites this wallet holds paid access to (a pass or a plan), with when the latest access ends. */
export function activeAccess(config: Config, now = Date.now()): { host: string; expires: number }[] {
  return Object.entries(accessMap(config))
    .map(([host, list]) => ({ host, expires: Math.max(0, ...(Array.isArray(list) ? list : []).filter((a) => a && ACCESS_TOKEN.test(a.token)).map((a) => a.expires)) }))
    .filter((a) => a.expires > now)
    .sort((a, b) => a.expires - b.expires)
}

/** Keep a token a site answered a payment with. Returns its expiry, or null when it was not one. */
export function rememberAccess(config: Config, host: string, token: string | null, expires: string | null, now = Date.now()): number | null {
  if (!token || !ACCESS_TOKEN.test(token)) return null
  const parsed = expires ? Date.parse(expires) : NaN
  // A site's word on how long it lasts, within reason: a day when it says nothing usable, never above 400 days.
  const until = Math.min(Number.isFinite(parsed) && parsed > now ? parsed : now + DAY_MS, now + 400 * DAY_MS)
  const map = accessMap(config)
  const key = host.toLowerCase()
  const kept = (Array.isArray(map[key]) ? map[key] : []).filter((a) => a && a.expires > now && a.token !== token)
  map[key] = [{ token, expires: until }, ...kept].slice(0, 20)
  for (const [h, list] of Object.entries(map)) if (!Array.isArray(list) || !list.some((a) => a.expires > now)) delete map[h]
  mkdirSync(config.dir, { recursive: true, mode: 0o700 })
  const tmp = `${accessPath(config)}.tmp`
  writeFileSync(tmp, JSON.stringify(map), { mode: 0o600 })
  renameSync(tmp, accessPath(config))
  return until
}

/**
 * Reserve before paying; returns a function that replaces the reservation with what happened, and
 * `signed`, which adds what is about to be signed to the reservation before the signature is used.
 * `refuse` sees the log under the lock and answers why this money may not leave (it is then thrown and
 * nothing is reserved): a limit checked outside the lock lets two processes both pass it.
 */
export function reserve(config: Config, url: string, units: bigint, now = Date.now(), refuse?: (list: Entry[]) => string | null, deposit = false) {
  const reservation: Entry = { at: now, url, units: units.toString(), kind: 'reserved', id: randomUUID(), ...(deposit ? { deposit: true as const } : {}) }
  withLock(config, () => {
    const list = entries(config)
    const why = refuse?.(list)
    if (why) throw new Error(why)
    save(config, [...list, reservation])
  })
  // By id, whatever its kind: another process may have asked the chain about it meanwhile (resolve).
  const replace = (outcome: Entry[]) =>
    withLock(config, () => save(config, [...entries(config).filter((e) => e.id !== reservation.id), ...outcome]))
  return Object.assign(replace, { signed: (what: Partial<Entry>) => replace([Object.assign(reservation, what)]) })
}
