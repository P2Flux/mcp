import { homedir } from 'node:os'
import { join } from 'node:path'
import { base, baseSepolia } from 'viem/chains'

/** What a call is known by: the address without its query, so a changed query is not a new address, nor another way
 *  to write the same one. Never the body. */
export const addressOf = (url: URL) =>
  url.origin.replace(/\.(?=(:\d+)?$)/, '') + url.pathname.replace(/%[0-9a-f]{2}/gi, (c) => (/%(2[de]|3\d|[46][1-9a-f]|[57][0-9a]|5f|7e)/i.test(c) ? decodeURIComponent(c) : c.toUpperCase()))
/** What is trusted: that address WITH its query, which can choose what the API does. */
export const trustOf = (url: URL) => addressOf(url) + url.search

/** USDC, 6 decimals. Money is integer units everywhere; decimals only at the edges. */
export const UNITS = 1_000_000n
export const toUnits = (usd: string): bigint | null => {
  const m = /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(usd.trim())
  return m ? BigInt(m[1]!) * UNITS + BigInt((m[2] ?? '').padEnd(6, '0')) : null
}
export const fromUnits = (units: bigint): string => {
  const frac = (units % UNITS).toString().padStart(6, '0').replace(/0+$/, '')
  return `${units / UNITS}.${frac.padEnd(2, '0')}`
}

const NETWORKS = {
  test: { chain: baseSepolia, caip: 'eip155:84532', usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', api: 'https://api-test.p2flux.com', pay: 'https://pay-test.p2flux.com', explorer: 'https://sepolia.basescan.org', label: 'Base Sepolia (test money)' },
  live: { chain: base, caip: 'eip155:8453', usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', api: 'https://api.p2flux.com', pay: 'https://pay.p2flux.com', explorer: 'https://basescan.org', label: 'Base (real USDC)' },
} as const

/** `gone`: set for one tool call, when the app that asked stops waiting. Nothing is signed after that. */
export type Config = ReturnType<typeof loadConfig> & { gone?: AbortSignal }

/** An override of where the wallet talks to: https, or plain http to this machine only. Anything else is an error, never ignored. */
function endpoint(name: string, raw: string | undefined): string | null {
  const value = (raw ?? '').trim().replace(/\/$/, '')
  if (!value) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${name} is not an address: "${value}"`)
  }
  const local = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  if ((url.protocol !== 'https:' && !local) || url.username || url.password) throw new Error(`${name} must be an https address (or http://localhost): "${value}"`)
  return value
}

/**
 * Everything comes from the environment (the desktop extension fills it from its settings form).
 * A limit that cannot be read is an error, never "no limit".
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const limit = (name: string, fallback: string, max: string) => {
    const raw = (env[name] ?? '').trim() || fallback
    const units = toUnits(raw)
    if (units === null || units <= 0n || units > toUnits(max)!) throw new Error(`${name} must be an amount in USDC between 0.01 and ${max} (got "${raw}")`)
    return units
  }
  const network = (env.P2FLUX_NETWORK ?? 'test').trim() === 'live' ? NETWORKS.live : NETWORKS.test
  const perPayment = limit('P2FLUX_MAX_PER_PAYMENT', '0.50', '100')
  const perDay = limit('P2FLUX_MAX_PER_DAY', '5', '1000')
  return {
    network,
    dir: (env.P2FLUX_MCP_DIR ?? '').trim() || join(homedir(), '.p2flux-mcp'),
    perPayment,
    perDay,
    /** The most one prepaid deposit may be. 0 switches prepaid off: every page is paid on its own. */
    /** Above the budget, a payment the person confirms in a dialog may be at most this. */
    maxConfirmed: limit('P2FLUX_MAX_CONFIRMED', '20', '1000'),
    maxPrepaid: (env.P2FLUX_MAX_PREPAID ?? '').trim() === '0' ? 0n : limit('P2FLUX_MAX_PREPAID', '1', '100'),
    rpcUrl: endpoint('P2FLUX_RPC_URL', env.P2FLUX_RPC_URL) ?? undefined,
    apiUrl: endpoint('P2FLUX_API_URL', env.P2FLUX_API_URL) ?? network.api,
    /** Addresses of APIs the owner trusts: called without asking each time (call_paid_api), within the limits. */
    trustedApis: (env.P2FLUX_TRUSTED_APIS ?? '').split(/[\s,]+(?=https?:)|\s+/).map((a) => a.replace(/,+$/, '')).filter(Boolean).map((raw) => {
      endpoint('P2FLUX_TRUSTED_APIS', raw)
      const url = new URL(raw)
      // Plain http is this computer (see endpoint): test money only, and only because the owner wrote it here.
      if (url.protocol === 'http:' && network !== NETWORKS.test) throw new Error(`P2FLUX_TRUSTED_APIS: "${raw}" can only be used with test money`)
      return trustOf(url)
    }),
    /** The only checkout a budget link may open (add_budget). */
    payUrl: endpoint('P2FLUX_PAY_URL', env.P2FLUX_PAY_URL) ?? network.pay,
  }
}
