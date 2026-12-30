import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { addressOf, fromUnits, trustOf, type Config } from './config.js'
import { withLock, writeDurably } from './ledger.js'

/**
 * Calls to APIs (POST): who may be sent data, and what became of the last call. Apart from the spending log on purpose:
 * that one knows about money, this one about requests - a call can have been carried out without a cent being paid.
 * Nothing here can promise that a site does something exactly once; it only never repeats a call without being told to.
 */

/** Asks the PERSON, in a dialog the assistant cannot answer. always: also from now on. null: this app cannot ask. */
export type Approve = (message: string) => Promise<'once' | 'always' | false | null>

/** `trusted`: only calls to an API that just answers are open here; without it something may have been done. */
type Mark = { id: string; at: number; state: 'sending' | 'unclear'; trusted?: boolean }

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
const marks = (config: Config) => read<Record<string, Mark>>(config, 'calls.json', (v) => !!v && typeof v === 'object' && !Array.isArray(v), {})
// Trust given with test money is not trust with real money.
const trustFile = (config: Config) => (config.network.chain.testnet ? 'trusted-apis.test.json' : 'trusted-apis.json')
const trustedHere = (config: Config) => read<string[]>(config, trustFile(config), Array.isArray, [])

/** Trusted by the owner: in the settings, or in the dialog. Nothing a site, the directory or the assistant says adds one. */
export const isTrusted = (config: Config, url: URL) => [...config.trustedApis, ...trustedHere(config)].includes(trustOf(url))

/** What a reader would not see, or see in another place than it stands. */
export const UNSEEN = '\\u0000-\\u001f\\u007f-\\u009f\\p{Default_Ignorable_Code_Point}\\p{Cf}\\p{Cs}\\p{Zl}\\p{Zp}\\u2800'

/** JSON as it is, safe to show: what is invisible or could close a fence is written as \uXXXX, which is the same JSON. */
export const exactJson = (json: string) =>
  json
    // Outside a string these are only layout, and inside one JSON does not allow them.
    .replace(/[\n\r\t]/g, ' ')
    .replace(new RegExp(`[${UNSEEN}<>]`, 'gu'), (c) =>
      Array.from({ length: c.length }, (_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''))

/** May this be sent? Asked before anything leaves this computer. */
export async function authorize(config: Config, url: URL, body: string, maxPrice: bigint, approve?: Approve): Promise<{ trusted: boolean; over?: string }> {
  const address = addressOf(url)
  if (isTrusted(config, url)) return { trusted: true }
  if (url.protocol === 'http:' || /^(localhost|127\.0\.0\.1)$/.test(url.hostname)) {
    throw new Error('a program on this computer is only called when the owner has listed its address in P2FLUX_TRUSTED_APIS. Nothing was sent.')
  }
  const data = exactJson(body)
  const settings = `The owner can allow the address in the settings (P2FLUX_TRUSTED_APIS): ${trustOf(url)}`
  if (data.length > MAX_SHOWN) throw new Error(`the data is too long to show to the user for approval (${data.length} characters, at most ${MAX_SHOWN}). Nothing was sent. ${settings}`)
  const open = marks(config)
  // Another way to write the address can lead to the same API: said for the whole site.
  const [at, earlier] = open[address] ? [address, open[address]] : Object.entries(open).find(([a]) => URL.canParse(a) && new URL(a).host === new URL(address).host) ?? []
  const answer = approve
    ? await approve(
        [
          `Send this request to ${url.host}?`,
          `POST ${url.href}`,
          `It may pay at most ${fromUnits(maxPrice)} USDC.`,
          ...(earlier ? [`CAREFUL: a call to ${at} on ${when(earlier.at)} got no clear answer. It may have been carried out; sending again may do it twice.`] : []),
          `The data that is sent: ${data}`,
        ].join('\n'),
      )
    : null
  if (answer === null) throw new Error(`data is sent to a new address only when the user approves it, and this app cannot ask. Nothing was sent. ${settings}`)
  if (!answer) throw new Error('the user did not approve the call. Nothing was sent.')
  if (answer === 'always') withLock(config, () => writeDurably(config, trustFile(config), [...new Set([...trustedHere(config), trustOf(url)])]))
  return { trusted: false, ...(earlier ? { over: earlier.id } : {}) }
}

/** What the payment flow reports: a request leaves now, or the last one got a clear answer (`done`: with what was asked for). */
export type Guard = { sending: () => void; answered: (done?: boolean) => void }

/**
 * Written down before the first byte leaves, across processes and restarts. One call at a time to an address. After one
 * without a clear answer: an address the owner trusts (an API that only answers) opens again after two minutes; any
 * other only when the person, told about it, approved the next call (`over`). Time alone, or money that was never
 * collected, does not show that nothing was done.
 */
export function begin(config: Config, address: string, how: { trusted: boolean; over?: string }, now: () => number = Date.now): Guard & { unclear: () => void } {
  const id = randomUUID()
  // Only over its own mark: when another call was approved meanwhile, that one's outcome is what has to stay.
  const put = (mark: Mark | null) =>
    withLock(config, () => {
      const { [address]: current, ...others } = marks(config)
      if (current?.id !== id) return false
      writeDurably(config, 'calls.json', mark ? { ...others, [address]: mark } : others)
      return true
    })
  // What an untrusted call left open stays open, unless the person approved this one in its place and it was done.
  let before: Mark | null = null
  const mine = (state: Mark['state']): Mark => ({ id, at: now(), state, ...(how.trusted && !before ? { trusted: true } : {}) })
  withLock(config, () => {
    const all = marks(config)
    const last = all[address]
    const age = last ? now() - last.at : 0
    const fresh = Math.abs(age) < IN_FLIGHT_MS
    if (last && fresh && last.state === 'sending') throw new Error('another call to this address is being made. This one was not sent. Wait until that one has finished.')
    if (last && fresh && how.trusted) throw new Error('a call to this address a moment ago got no clear answer and may have been carried out. This one was not sent. Tell the user; do not call again unless they ask for it.')
    if (last && !how.trusted && last.id !== how.over) throw new Error(`a call to this address on ${when(last.at)} got no clear answer and may have been carried out. This one was not sent; tell the user.`)
    if (last && !last.trusted) before = last
    writeDurably(config, 'calls.json', { ...all, [address]: mine('sending') })
  })
  return {
    sending: () => {
      if (!put(mine('sending'))) throw new Error('this call waited too long and another one was made to this address meanwhile. This one was not paid.')
    },
    answered: (done = false) => void put(done && !how.trusted ? null : before),
    unclear: () => void put(mine('unclear')),
  }
}

const when = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`
