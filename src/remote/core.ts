import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { fromUnits, toUnits, type Config } from '../config.js'
import { asksForPayment, cheapestExact, MAX_TEXT, NOT_THE_PAGE, offerText, offersFrom, previewFrom, quoteSite, receiptFrom, refusalCode, signable, toText, type Preview } from '../pay.js'
import { ACCESS_TOKEN } from '../ledger.js'
import type { Fetched } from './net.js'

/**
 * Paying from an assistant that runs on someone else's computer (ChatGPT, claude.ai): there is no
 * place for a wallet there, and P2Flux must never hold one. So the assistant only ASKS; the person
 * approves each payment in their own browser wallet, on a page that shows the amount and the seller.
 *
 *   request(url)   - reads the page's price, checks the seller is paid through P2Flux, opens a request
 *   approve(id, …) - the person's signature for exactly that amount to exactly that seller; the page is
 *                    fetched with it at once, so the signature cannot expire or be used for anything else
 *   result(id)     - the page text, for the assistant that asked
 *
 * What this server holds: a signature that can move one amount to one seller, for seconds. No keys,
 * no balances.
 */
/** One caller = one IPv4 address or one IPv6 /64: a single host is routinely handed a whole /64. */
export const callerKey = (address: string): string => {
  const ip = address.replace(/^::ffff:/i, '')
  if (!ip.includes(':')) return ip
  const [head = '', tail = ''] = ip.split('::')
  const groups = head.split(':').filter(Boolean)
  const rest = tail.split(':').filter(Boolean)
  const full = [...groups, ...Array(Math.max(0, 8 - groups.length - rest.length)).fill('0'), ...rest]
  return full.slice(0, 4).map((g) => g.toLowerCase().padStart(4, '0')).join(':') + '::/64'
}
/** A tool call needs no array or object of more than 32 entries and nothing nested deeper than 8. Checked
 *  before the MCP library validates anything: validators allocate per element (GHSA-mrhx-c7xc-m3w5). */
export const bounded = (v: unknown, depth = 0): boolean =>
  typeof v !== 'object' || v === null || (depth < 8 && Object.keys(v).length <= 32 && Object.values(v).every((x) => bounded(x, depth + 1)))
const USER_AGENT = 'P2Flux-MCP/0.3 (remote; +https://p2flux.com)'
const TTL_MS = 15 * 60_000
const MAX_OPEN = 1_000
/** Open requests one caller (one network address) may hold: a flood from one place cannot push out everyone else's. */
const MAX_OPEN_PER_OWNER = 20

type Requirement = { scheme: string; network: string; asset: string; amount: string; payTo: string; maxTimeoutSeconds?: number; extra?: { name?: unknown; version?: unknown; p2flux?: { recipient?: unknown } } }
type Pending = {
  id: string
  /** Known to the assistant that opened the request, never shown on the approval page. */
  claim: string
  url: string
  units: bigint
  requirement: Requirement
  resource: unknown
  /** The site's own words on what the payment buys, shown on the approval page as text. */
  says?: string
  state: 'waiting' | 'paying' | 'paid' | 'failed'
  created: number
  owner: string
  text?: string
  transaction?: string
  /** The site's receipt says the payment settled. */
  confirmed?: boolean
  /** The payment sent to the site: who signed it, and until when (ms) it can be collected. */
  sent?: { from: string; until: number }
  error?: string
  /** Sent back to the site with the payment: tokens it gave the person earlier. */
  tokens: string[]
  /** What the site answered the payment with when it bought a period: kept only as long as the request (15 minutes). */
  accessToken?: string
  accessUntil?: string
}
export type Authorization = { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string }
export type RemoteDeps = {
  network: Config['network']
  apiUrl: string
  /** Where the approval page is reachable, e.g. https://agent.p2flux.com */
  publicUrl: string
  /** The most one payment may be, whatever the site asks. */
  maxPrice: bigint
  /** Above this, the assistant must pass a max_price that covers the price (it asked the person for a budget), and the person ticks a warning on the approval page. */
  confirmAbove?: bigint
  fetchPage: (url: string, headers: Record<string, string>) => Promise<Fetched>
  /** Does `signature` authorize this transfer from `authorization.from`? (EOA and smart wallets: viem's verifyTypedData.) */
  verifySignature: (p: Pending, authorization: Authorization, signature: string) => Promise<boolean>
  /** USDC units an address holds, so that a payment it cannot cover is not sent to the site. */
  balanceOf?: (address: string) => Promise<bigint>
  api?: typeof fetch
  now?: () => number
  /** Signs the access tokens handed to assistants to their site. Set it (P2FLUX_REMOTE_SECRET) so they survive a restart. */
  secret?: Buffer
}

const same = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
const ADDRESS = /^0x[0-9a-fA-F]{40}$/

export function createRemote(deps: RemoteDeps) {
  const now = deps.now ?? Date.now
  const api = deps.api ?? fetch
  const open = new Map<string, Pending>()
  const config = { network: deps.network } as Config
  const sweep = () => {
    for (const [id, p] of open) if (now() - p.created > TTL_MS) open.delete(id)
  }
  const get = (id: string): Pending => {
    const p = /^[0-9a-f]{32}$/.test(id) ? open.get(id) : undefined
    if (!p || now() - p.created > TTL_MS) throw new Error('this payment request does not exist or has expired; ask for the page again')
    return p
  }

  /* A site's access token goes to the assistant sealed to that site: "host|token|mac". This server keeps
   * nothing, so the seal is what stops a page from talking the assistant into sending another site's
   * token to it - a token comes back only to the host it was sealed for. */
  const secret = deps.secret ?? randomBytes(32)
  const macOf = (host: string, token: string) => createHmac('sha256', secret).update(`${host}|${token}`).digest('base64url').slice(0, 22)
  const seal = (host: string, token: string) => `${host}|${token}|${macOf(host, token)}`
  const cleanTokens = (tokens: unknown, url: string): string[] => {
    let host = ''
    try {
      host = new URL(url).host.toLowerCase()
    } catch {
      return []
    }
    const out: string[] = []
    for (const t of Array.isArray(tokens) ? tokens.slice(0, 10) : []) {
      const [h, token, mac] = typeof t === 'string' ? t.split('|') : []
      if (h !== host || !token || !ACCESS_TOKEN.test(token) || typeof mac !== 'string' || mac.length !== 22) continue
      if (timingSafeEqual(Buffer.from(mac), Buffer.from(macOf(host, token))) && !out.includes(token)) out.push(token)
    }
    return out
  }
  const headersFor = (tokens: string[], extra: Record<string, string> = {}) => ({
    'user-agent': USER_AGENT,
    accept: 'text/html,application/json;q=0.9,*/*;q=0.5',
    ...(tokens.length ? { 'p2flux-access-token': tokens.join(', ') } : {}),
    ...extra,
  })

  /** What a page costs and whom it pays. Throws unless it is a P2Flux seller asking USDC on this network within the cap. */
  const confirmAbove = deps.confirmAbove ?? 5_000_000n
  async function offerOf(url: string, maxPrice: bigint | null, tokens: string[] = [], requireBudget = false): Promise<{ free: true; text: string } | { free: false; units: bigint; requirement: Requirement; resource: unknown; says?: string; preview?: Preview }> {
    const res = await deps.fetchPage(url, headersFor(tokens))
    if (res.status >= 200 && res.status < 300 && asksForPayment(res.body, res.headers['payment-required'])) throw new Error(NOT_THE_PAGE)
    if (res.status >= 200 && res.status < 300) return { free: true, text: toText(res.body, res.headers['content-type'] ?? '').slice(0, MAX_TEXT) }
    if (res.status !== 402) throw new Error(`the site answered HTTP ${res.status}`)
    const header = res.headers['payment-required'] ?? null
    const exact = cheapestExact(offersFrom(config, header))
    if (!exact || !header) throw new Error(`this page asks for payment, but not in USDC on ${deps.network.label} - it cannot be paid here`)
    const doc = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { accepts: Requirement[]; resource?: unknown }
    const requirement = doc.accepts.find((a) => a?.scheme === 'exact' && a.network === deps.network.caip && same(a.asset, deps.network.usdc) && a.amount === exact.units.toString() && a.payTo === exact.payTo && signable(a))
    if (!requirement || !ADDRESS.test(String(requirement.payTo)) || typeof requirement.extra?.name !== 'string' || typeof requirement.extra?.version !== 'string') throw new Error('this page asks for payment in a form that cannot be shown to you safely')
    if (exact.units > deps.maxPrice) throw new Error(`this page costs ${fromUnits(exact.units)} USDC, above the ${fromUnits(deps.maxPrice)} USDC this service pays at most. Nothing was paid.`)
    if (maxPrice !== null && exact.units > maxPrice) throw new Error(`this page costs ${fromUnits(exact.units)} USDC, above the maximum of ${fromUnits(maxPrice)} given for it. Nothing was paid.`)
    if (requireBudget && exact.units > confirmAbove && (maxPrice === null || maxPrice < exact.units)) {
      const says = offerText(header)
      throw new Error(
        `this page costs ${fromUnits(exact.units)} USDC. That is more than ${fromUnits(confirmAbove)} USDC, so ask the user first whether they want to pay it; if they do, call again with max_price "${fromUnits(exact.units)}". Nothing was paid.${says ? `\nWhat the site says it sells:\n${quoteSite(says)}` : ''}`,
      )
    }

    // Only sellers paid through P2Flux: payTo must be the P2Flux address of the wallet the site names.
    const recipient = requirement.extra?.p2flux?.recipient
    if (typeof recipient !== 'string' || !ADDRESS.test(recipient)) throw new Error('this site is not paid through P2Flux; it cannot be paid here')
    const vault = await api(`${deps.apiUrl}/x402/vault`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recipient }) })
    const named = vault.ok ? ((await vault.json()) as { pay_to?: unknown }).pay_to : null
    if (!same(named, requirement.payTo)) throw new Error('this site is not paid through P2Flux; it cannot be paid here')
    const says = offerText(header)
    const preview = previewFrom(String(res.body ?? ''))
    return { free: false, units: exact.units, requirement, resource: doc.resource ?? { url }, ...(says ? { says } : {}), ...(preview ? { preview } : {}) }
  }

  return {
    async price(url: string, tokens?: unknown) {
      const t = cleanTokens(tokens, url)
      const o = await offerOf(url, null, t)
      if (o.free) return t.length ? 'This page can be read without paying (with the access tokens given).' : 'This page is free to read.'
      return (
        `This page costs ${fromUnits(o.units)} USDC.` +
        (o.says ? `\nWhat the site says it sells:\n${quoteSite(o.says)}` : '') +
        (o.preview ? `\nThe site's preview of this page (before paying):\n${quoteSite([o.preview.title, o.preview.summary].filter(Boolean).join('\n'))}` : '')
      )
    },

    /** Open a payment request for the person to approve. */
    async request(url: string, maxPrice: string | undefined, owner = '', tokens?: unknown) {
      const max = maxPrice === undefined || maxPrice === '' ? null : toUnits(maxPrice)
      if (maxPrice && max === null) throw new Error(`max_price "${maxPrice}" is not an amount like 0.10`)
      const t = cleanTokens(tokens, url)
      const o = await offerOf(url, max, t, true)
      if (o.free) {
        if (!t.length) return { free: true as const }
        // Opened by a token: the assistant cannot send it itself, so the text comes back here - but only
        // for a page that is not public anyway (this is not a general page fetcher).
        const bare = await deps.fetchPage(url, headersFor([]))
        return bare.status === 402 || asksForPayment(bare.body, bare.headers['payment-required']) ? { free: true as const, text: o.text } : { free: true as const }
      }
      sweep()
      /* Full means full: a request that was approved and paid keeps its result until it expires. Evicting
       * it to make room would lose a page somebody has already paid for - which a flood could force. */
      if (open.size >= MAX_OPEN) throw new Error('too many payment requests are open right now; try again in a few minutes')
      let mine = 0
      for (const p of open.values()) if (p.owner === owner && p.state === 'waiting') mine++
      if (mine >= MAX_OPEN_PER_OWNER) throw new Error('too many payment requests are waiting for approval; approve or let some expire (15 minutes) first')
      const id = randomBytes(16).toString('hex')
      /* The link the person opens carries the id; the text they paid for is handed out only with the
       * claim, which stays with the assistant. Forwarding the link forwards nothing else. */
      const claim = randomBytes(16).toString('hex')
      open.set(id, { id, claim, url, units: o.units, requirement: o.requirement, resource: o.resource, ...(o.says ? { says: o.says } : {}), state: 'waiting', created: now(), owner, tokens: t })
      return { free: false as const, id, claim, link: `${deps.publicUrl}/approve/${id}`, price: fromUnits(o.units), ...(o.says ? { says: o.says } : {}) }
    },

    /** What the approval page shows and asks the wallet to sign. Nothing here is secret. */
    data(id: string) {
      const p = get(id)
      return {
        state: p.state === 'paying' ? 'waiting' : p.state,
        url: p.url,
        price: fromUnits(p.units),
        units: p.units.toString(),
        payTo: p.requirement.payTo,
        asset: p.requirement.asset,
        chainId: deps.network.chain.id,
        networkLabel: deps.network.label,
        tokenName: p.requirement.extra!.name as string,
        tokenVersion: p.requirement.extra!.version as string,
        timeout: Math.min(Math.max(Number(p.requirement.maxTimeoutSeconds) || 300, 60), 600),
        confirm: p.units > confirmAbove,
        ...(p.says ? { says: p.says } : {}),
      }
    },

    /** The person's signature. It must authorize exactly what was shown; then the page is paid and fetched at once. */
    async approve(id: string, input: { signature?: unknown; authorization?: Partial<Authorization>; confirmed?: unknown }) {
      const p = get(id)
      if (p.state !== 'waiting') throw new Error(p.state === 'paid' ? 'this page is already paid' : p.state === 'paying' ? 'this payment is being made; wait for it' : 'this request is closed')
      if (p.units > confirmAbove && input.confirmed !== true) throw new Error(`confirm on the page that you want to pay ${fromUnits(p.units)} USDC`)
      const a = input.authorization ?? {}
      const signature = input.signature
      const seconds = Math.floor(now() / 1000)
      const until = Number(a.validBefore)
      if (
        typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130,4096}$/.test(signature) ||
        typeof a.from !== 'string' || !ADDRESS.test(a.from) ||
        !same(a.to, p.requirement.payTo) || a.value !== p.units.toString() || a.validAfter !== '0' ||
        typeof a.validBefore !== 'string' || !/^\d{1,12}$/.test(a.validBefore) || until <= seconds || until > seconds + 660 ||
        typeof a.nonce !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(a.nonce)
      ) throw new Error('the signature is not for the payment that was shown')
      const authorization = a as Authorization
      /* From here the site may hold the signature, so whatever it answers but the page closes the request:
       * asking the person to sign again beside a payment that can still be collected would charge them twice. */
      const closed = (what: string): never => {
        p.state = 'failed'
        p.error = p.confirmed
          ? `${what}. The site confirmed the payment of ${fromUnits(p.units)} USDC${p.transaction ? ` (${deps.network.explorer}/tx/${p.transaction})` : ''}. Do not pay for this page again without asking the user.`
          : `${what}. The payment of ${fromUnits(p.units)} USDC was signed and sent, and is NOT CONFIRMED: the site may still collect it until ${new Date(until * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC.${p.transaction ? ` The transaction the site names, which may still go through: ${deps.network.explorer}/tx/${p.transaction}.` : ''} Do not approve a payment for this page again before then, and check the wallet's history first.`
        throw new Error(p.error)
      }
      // Taken before anything is awaited: a second approval arriving meanwhile finds it closed.
      p.state = 'paying'
      if (!(await deps.verifySignature(p, authorization, signature).catch(() => false))) {
        p.state = 'waiting'
        throw new Error('the signature is not valid for this wallet')
      }
      const balance = (await deps.balanceOf?.(authorization.from).catch(() => null)) ?? null
      if (balance !== null && balance < p.units) {
        p.state = 'waiting'
        throw new Error(`this wallet holds ${fromUnits(balance)} USDC on ${deps.network.label}, less than the price. The payment was not sent to the site; nothing was paid.`)
      }

      const other = [...open.values()].find((o) => o !== p && o.url.split('#')[0] === p.url.split('#')[0] && o.sent && o.sent.until > now() && same(o.sent.from, authorization.from) && o.state !== 'paid')
      if (other) {
        p.state = 'waiting'
        throw new Error(`an earlier payment from this wallet for this page brought no page and may still be collected until ${new Date(other.sent!.until).toISOString().slice(0, 16).replace('T', ' ')} UTC. This second one was not sent to the site.`)
      }
      p.sent = { from: authorization.from, until: until * 1000 }
      // Kept for its full time from here: what was just paid for must not expire with the request.
      p.created = now()
      const payment = Buffer.from(JSON.stringify({ x402Version: 2, accepted: p.requirement, payload: { signature, authorization }, resource: p.resource })).toString('base64')
      let res: Fetched
      try {
        res = await deps.fetchPage(p.url, headersFor(p.tokens, { 'payment-signature': payment }))
      } catch (err) {
        // Whether the site took the payment is not known: closed, not retried with the same signature.
        return closed(`the site did not answer after the payment was sent: ${(err as Error).message}`)
      }
      const receipt = receiptFrom(res.headers['payment-response'], deps.network.caip, authorization.from)
      if (receipt.transaction) p.transaction = receipt.transaction
      p.confirmed = receipt.confirmed
      const reason = receipt.reason ?? refusalCode(res.headers['payment-required'])
      if (res.status < 200 || res.status >= 300) return closed(`the site answered HTTP ${res.status} to the paid request${reason ? ` (${reason})` : ''}`)
      if (asksForPayment(res.body, null)) return closed('the site answered the paid request with another request for payment instead of the page')
      p.text = toText(res.body, res.headers['content-type'] ?? '').slice(0, MAX_TEXT)
      const token = res.headers['p2flux-access-token']
      if (typeof token === 'string' && ACCESS_TOKEN.test(token)) {
        p.accessToken = seal(new URL(p.url).host.toLowerCase(), token)
        const until = Date.parse(res.headers['p2flux-access-expires'] ?? '')
        if (Number.isFinite(until)) p.accessUntil = new Date(until).toISOString().slice(0, 10)
      }
      p.state = 'paid'
      return { paid: true, confirmed: p.confirmed, ...(p.transaction ? { transaction: p.transaction } : {}) }
    },

    /** For the assistant: the page, once the person has approved. */
    result(id: string, claim: string) {
      const p = get(id)
      if (typeof claim !== 'string' || claim.length !== p.claim.length || !timingSafeEqual(Buffer.from(claim), Buffer.from(p.claim))) throw new Error('this claim does not belong to that payment request')
      if (p.state === 'paid') return { state: 'paid' as const, confirmed: p.confirmed === true, text: p.text ?? '', price: fromUnits(p.units), ...(p.transaction ? { transaction: p.transaction } : {}), ...(p.accessToken ? { accessToken: p.accessToken, accessUntil: p.accessUntil ?? '', host: new URL(p.url).host } : {}) }
      if (p.state === 'failed') return { state: 'failed' as const, error: p.error ?? 'the payment failed' }
      return { state: 'waiting' as const, link: `${deps.publicUrl}/approve/${p.id}`, price: fromUnits(p.units) }
    },
    size: () => open.size,
  }
}
