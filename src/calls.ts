import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fromUnits, type Config } from './config.js'
import { withLock } from './ledger.js'

/**
 * Calls to APIs (POST): who may be sent data, and what became of the last call. Apart from the spending log on purpose:
 * that one knows about money, this one about requests - a call can have been carried out without a cent being paid.
 * Nothing here can promise that a site does something exactly once; it only never repeats a call without being told to.
 */

/** What a call is known by: the address without its query, so a changed query is not a new address. Never the body. */
export const addressOf = (url: URL) => url.origin + url.pathname

/** Asks the PERSON, in a dialog the assistant cannot answer. always: also from now on. null: this app cannot ask. */
export type Approve = (message: string) => Promise<'once' | 'always' | false | null>

type Mark = { id: string; at: number; state: 'sending' | 'unclear' }

/** A call takes at most half a minute each way; after this one that is still marked belongs to a process that died. */
const IN_FLIGHT_MS = 120_000
/** The person has to see all of it, so what is longer than a dialog can show is only sent to an address already trusted. */
const MAX_SHOWN = 4_000

function read<T>(config: Config, name: string, ok: (v: unknown) => boolean, empty: T): T {
  const file = join(config.dir, name)
  if (!existsSync(file)) return empty
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    /* judged below */
  }
  if (!ok(value)) throw new Error(`${name} is damaged; no call is made until it is fixed or removed`)
  return value as T
}
/** Only under the lock. Written in full, then put in place: a process that dies here leaves the old file. */
function write(config: Config, name: string, value: unknown) {
  const tmp = join(config.dir, `${name}.${process.pid}.tmp`)
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flush: true })
  renameSync(tmp, join(config.dir, name))
}
const marks = (config: Config) => read<Record<string, Mark>>(config, 'calls.json', (v) => !!v && typeof v === 'object' && !Array.isArray(v), {})
const trustedHere = (config: Config) => read<string[]>(config, 'trusted-apis.json', Array.isArray, [])

/** Trusted by the owner: in the settings, or in the dialog. Nothing a site, the directory or the assistant says adds one. */
export const isTrusted = (config: Config, address: string) => config.trustedApis.includes(address) || trustedHere(config).includes(address)

/** JSON as it is, safe to show: what is invisible or could close a fence is written as \uXXXX, which is the same JSON. */
export const exactJson = (json: string) =>
  json
    // Outside a string these are only layout, and inside one JSON does not allow them.
    .replace(/[\n\r\t]/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}<>]/gu, (c) =>
      Array.from({ length: c.length }, (_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''))

/** May this be sent? Asked before anything leaves this computer. */
export async function authorize(config: Config, url: URL, body: string, maxPrice: bigint, approve?: Approve, now = Date.now()): Promise<{ trusted: boolean; over?: string }> {
  const address = addressOf(url)
  if (isTrusted(config, address)) return { trusted: true }
  if (url.protocol === 'http:' || /^(localhost|127\.0\.0\.1)$/.test(url.hostname)) {
    throw new Error('a program on this computer is only called when the owner has listed its address in P2FLUX_TRUSTED_APIS. Nothing was sent.')
  }
  const data = exactJson(body)
  const settings = `The owner can allow the address in the settings (P2FLUX_TRUSTED_APIS): ${address}`
  if (data.length > MAX_SHOWN) throw new Error(`the data is too long to show to the user for approval (${data.length} characters, at most ${MAX_SHOWN}). Nothing was sent. ${settings}`)
  const earlier = marks(config)[address]
  const answer = approve
    ? await approve(
        [
          `Send this request to ${url.host}?`,
          `POST ${url.href}`,
          `It may pay at most ${fromUnits(maxPrice)} USDC.`,
          ...(earlier ? [`CAREFUL: a call to this address on ${when(earlier.at)} got no clear answer. It may have been carried out; sending again may do it twice.`] : []),
          `The data that is sent: ${data}`,
        ].join('\n'),
      )
    : null
  if (answer === null) throw new Error(`data is sent to a new address only when the user approves it, and this app cannot ask. Nothing was sent. ${settings}`)
  if (!answer) throw new Error('the user did not approve the call. Nothing was sent.')
  if (answer === 'always') withLock(config, () => write(config, 'trusted-apis.json', [...new Set([...trustedHere(config), address])]))
  return { trusted: false, ...(earlier && now - earlier.at >= 0 ? { over: earlier.id } : {}) }
}

/** What the payment flow reports: a request leaves now, or the last one got a clear answer. */
export type Guard = { sending: () => void; answered: () => void }

/**
 * Written down before the first byte leaves, across processes and restarts. One call at a time to an address. After one
 * without a clear answer: an address the owner trusts (an API that only answers) opens again after two minutes; any
 * other only when the person, told about it, approved the next call (`over`). Time alone, or money that was never
 * collected, does not show that nothing was done.
 */
export function begin(config: Config, address: string, how: { trusted: boolean; over?: string }, now: () => number = Date.now): Guard & { unclear: () => void } {
  const id = randomUUID()
  const put = (mark: Mark | null) =>
    withLock(config, () => {
      const { [address]: current, ...others } = marks(config)
      if (current && current.id !== id && !mark) return
      write(config, 'calls.json', mark ? { ...others, [address]: mark } : others)
    })
  withLock(config, () => {
    const all = marks(config)
    const last = all[address]
    const fresh = !!last && now() - last.at < IN_FLIGHT_MS
    if (last && fresh && (last.state === 'sending' || how.trusted)) throw new Error('another call to this address is being made, or was a moment ago without a clear answer. This one was not sent; try again in two minutes.')
    if (last && !how.trusted && last.id !== how.over) throw new Error(`a call to this address on ${when(last.at)} got no clear answer and may have been carried out. This one was not sent; tell the user.`)
    write(config, 'calls.json', { ...all, [address]: { id, at: now(), state: 'sending' } satisfies Mark })
  })
  return {
    sending: () => put({ id, at: now(), state: 'sending' }),
    answered: () => put(null),
    unclear: () => put({ id, at: now(), state: 'unclear' }),
  }
}

const when = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`
