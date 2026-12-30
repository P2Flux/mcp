import { z } from 'zod';
import { fromUnits, toUnits } from './config.js';
import { activeAccess, entries, spentToday } from './ledger.js';
import { exactJson } from './calls.js';
import { callPaid, checkPrice, MAX_TEXT, openPaymentNote, plainText, purchaseKey, quoteSite, readPaid, UNTRUSTED, withdrawPrepaid } from './pay.js';
import { account, reconcile, usdcBalance, walletExists } from './wallet.js';
/** Budget links: subscription links start at 1 USDC; 500 keeps a hot wallet a pocket, not a safe. */
const BUDGET_MIN = 1000000n;
const BUDGET_MAX = 500000000n;
const BUDGET_PERIOD = 30 * 24 * 3600;
/** The terms inside a P2Flux link token (p2l1.k1.<base64url JSON>.<signature>) - read, not trusted: the checkout checks the signature. */
const linkTerms = (token) => {
    const m = /^p2l1\.k1\.([A-Za-z0-9_-]+)\.[0-9a-f]{64}$/.exec(token);
    if (!m)
        return null;
    try {
        return JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
    }
    catch {
        return null;
    }
};
const limits = (config) => `Limits: ${fromUnits(config.perPayment)} USDC per payment, ${fromUnits(config.perDay)} USDC per day` +
    (config.maxPrepaid > 0n ? `, prepaid deposits up to ${fromUnits(config.maxPrepaid)} USDC.` : ', prepaid off.');
const funding = (config, address) => config.network.caip === 'eip155:8453'
    ? `To add money: send USDC on the Base network to ${address} (in the Coinbase app: Send, choose USDC, choose the Base network, paste the address). Send a small amount - this wallet is for small payments, like cash in a pocket. Or use add_budget: a link the user signs once, from their own wallet, once or every month.`
    : `This is TEST mode (${config.network.label}): no real money. Get free test USDC at https://faucet.circle.com - choose "Base Sepolia" and paste ${address}.`;
/** A number this program cannot hold as it was written (1e400, 9007199254740993, 1.00000000000000001) is no number here.
 *  Node 20 does not say how it was written: there only what is too large is seen. */
const asWritten = ((_key, v, context) => {
    const digits = typeof v === 'number' && context?.source ? context.source.replace(/e.*$/i, '').replace(/\D/g, '').replace(/^0+|0+$/g, '') : '';
    return digits.length > 15 || (v === 0 && digits) ? NaN : v;
});
/** `callFetch`: what calls to APIs go through (the server's own checks where the address leads). */
export function tools(config, f = fetch, ask, approve, callFetch = f) {
    /** What the assistant is told: what was paid first, then the site's text, fenced off as a stranger's. */
    const told = (r, url, call = false) => {
        const earlier = r.how === 'free' ? openPaymentNote(entries(config), purchaseKey(new URL(url), call)) : null;
        const receipt = (r.how === 'free'
            ? r.accessSent ? 'Read without paying (an access token this site gave earlier was sent with the request).' : r.cut ? 'Read without paying. The answer was longer than 2 MB and was cut off, so it is not certain that this is the page.' : earlier ? 'Read without paying now.' : call ? 'The site answered without asking for payment.' : 'This page was free.'
            : `${r.unconfirmed && !r.deposited ? 'Signed' : 'Paid'} ${r.paid} USDC (${r.how})${r.deposited ? `; ${r.deposited} USDC was put into the prepaid balance for this site first` : ''}.` +
                (r.unconfirmed ? ' The site gave the page but did not confirm the payment; it counts as spent, and spending_report shows later what the chain says.' : '') +
                (r.transaction ? ` Transaction: ${config.network.explorer}/tx/${r.transaction}` : '')) +
            (r.accessUntil ? ` This payment also bought access to this site until ${r.accessUntil}; later pages there are read without paying.` : '') +
            (earlier ? ` Note: ${earlier}` : '') +
            (call && r.text.length >= MAX_TEXT ? ` The answer is longer than ${MAX_TEXT} characters: only its start is below, so it is not complete JSON.` : '');
        return [receipt, UNTRUSTED, '---', r.text].join('\n');
    };
    return {
        wallet_setup: {
            description: 'Create the P2Flux wallet on this computer (if there is none) and show its address and how to add money. Run this first.',
            input: {},
            run: async () => {
                const fresh = !walletExists(config);
                const { address } = account(config, true);
                const balance = await usdcBalance(config, address).catch(() => null);
                return [
                    fresh ? 'A new wallet was created on this computer.' : 'The wallet on this computer:',
                    `Address: ${address}`,
                    `Network: ${config.network.label}`,
                    `Balance: ${balance === null ? 'could not be read right now' : `${fromUnits(balance)} USDC`}`,
                    funding(config, address),
                    limits(config),
                    'The key to this wallet is stored only on this computer. If the computer is lost, so is the money in it.',
                ].join('\n');
            },
        },
        wallet_balance: {
            description: 'Show how much USDC the wallet holds, what was spent in the last 24 hours, and the limits.',
            input: {},
            run: async () => {
                const { address } = account(config);
                const balance = await usdcBalance(config, address);
                await reconcile(config);
                const access = activeAccess(config).map((a) => `Paid access to ${a.host} until ${new Date(a.expires).toISOString().slice(0, 10)}`);
                return [`Balance: ${fromUnits(balance)} USDC (${address}, ${config.network.label})`, `Spent in the last 24 hours: ${fromUnits(spentToday(entries(config)))} USDC (payments not confirmed yet included)`, limits(config), ...access].join('\n');
            },
        },
        find_paid_content: {
            description: 'Search the P2Flux directory for websites that sell content or API calls to AI agents. Returns site names, what they offer, the price, and how to call an API. Costs nothing.',
            input: { query: z.string().max(100).describe('Words to look for, e.g. "soup recipes". Empty lists the newest sites.') },
            run: async ({ query }) => {
                const res = await f(`${config.apiUrl}/x402/directory?q=${encodeURIComponent(query)}&limit=20`);
                if (!res.ok)
                    throw new Error(`the directory answered HTTP ${res.status}`);
                const { sites } = JSON.parse(await res.text(), asWritten);
                if (!sites.length)
                    return `No sites found for "${query}".`;
                const clip = plainText;
                const callable = (p) => p.method === 'POST' && (p.body_type === undefined || p.body_type === 'json');
                let room = 20_000; // for all examples and schemas of one answer
                // Whole and exact, or not at all: half an example, or one with a changed value, would be sent as if it were right.
                const json = (v) => {
                    let exact = true;
                    const out = exactJson(JSON.stringify(v, (_k, x) => ((typeof x === 'number' && (!Number.isFinite(x) || (Number.isInteger(x) && !Number.isSafeInteger(x)))) && (exact = false), x)));
                    if (!exact)
                        return '(left out: a number that cannot be shown exactly)';
                    if (out.length > 4_000)
                        return '(left out: too long)';
                    if (out.length > room)
                        return '(left out, this list is long: search for the site by its name)';
                    room -= out.length;
                    return out;
                };
                const howToCall = (p) => typeof p.method !== 'string' || p.method === 'GET' ? [] : [
                    `    An API, called with ${clip(p.method, 10)}${callable(p) ? ' (call_paid_api)' : ' (this wallet only calls POST with JSON)'}`,
                    !callable(p) || p.example === undefined ? '' : `    Example body: ${json(p.example)}`,
                    !callable(p) || p.input_schema === undefined ? '' : `    Body schema: ${json(p.input_schema)}`,
                ];
                return quoteSite([
                    ...sites.map((s) => [`- ${clip(s.name, 120)} - ${clip(s.site, 300)} - ${clip(s.price, 12)} USDC per page`, s.description ? `  ${clip(s.description, 300)}` : '', ...s.samples.slice(0, 5).flatMap((p) => [`  * ${clip(p.title, 160)} (${clip(p.price, 12)} USDC): ${clip(p.url, 500)}`, typeof p.summary === 'string' && p.summary.trim() ? `    ${clip(p.summary, 400)}` : '', ...howToCall(p)])]
                        .filter(Boolean)
                        .join('\n')),
                ].join('\n'));
            },
        },
        check_price: {
            description: 'See what a web page costs for an AI agent, without paying.',
            input: { url: z.string().max(2048).describe('The page address (https).') },
            run: async ({ url }) => {
                const p = await checkPrice(config, url, f);
                const earlier = openPaymentNote(entries(config), purchaseKey(new URL(url)));
                if (p.free && p.cut)
                    return `The site asked for no payment in the first 2 MB of its answer; the rest was not read, so this is not certain.${earlier ? ` Note: ${earlier}` : ''}`;
                if (p.free)
                    return `${earlier ? `This page can be read without paying now. Note: ${earlier}` : 'This page is free to read.'}`;
                return (`${earlier ? `Note: ${earlier}\n` : ''}This page costs ${p.price} USDC.${p.prepaidPrice ? ` From a prepaid balance it costs ${p.prepaidPrice} USDC.` : p.prepaid ? ' It can also be paid from a prepaid balance.' : ''}` +
                    (p.passes
                        ? '\nThe site also sells access for a period (no payment per page while it lasts; ask the user first, then buy with read_paid on its address and max_price = its price). ' +
                            `Each offer pays off when the user reads more pages in its period than its price divided by ${p.price} USDC. The offers, as the site lists them:\n` +
                            quoteSite(p.passes.map((x) => `- ${x.name ? `${x.name}: ` : ''}${x.price} USDC for ${x.days} days - ${x.url}`).join('\n'))
                        : '') +
                    (p.says ? `\nWhat the site says it sells:\n${quoteSite(p.says)}` : '') +
                    (p.preview ? `\nThe site's preview of this page (before paying):\n${quoteSite([p.preview.title, p.preview.summary].filter(Boolean).join('\n'))}` : ''));
            },
        },
        read_paid: {
            description: 'Read a web page, paying for it in USDC from the wallet if the page asks. Never pays more than max_price, the limit per payment or the daily limit. Returns the page text and what was paid.',
            input: {
                url: z.string().max(2048).describe('The page address (https).'),
                max_price: z.string().max(12).optional().describe('The most to pay for this page, in USDC, e.g. "0.10". Omit to allow up to the limit per payment.'),
            },
            run: async ({ url, max_price }) => {
                const max = max_price === undefined || max_price === '' ? null : toUnits(max_price);
                if (max_price && max === null)
                    throw new Error(`max_price "${max_price}" is not an amount like 0.10`);
                return told(await readPaid(config, url, max, f, Date.now, ask), url);
            },
        },
        call_paid_api: {
            description: 'Call a paid API: sends JSON by POST to an address and pays for the answer in USDC from the wallet. Never pays more than max_price, the limit per payment or the daily limit. Returns the answer and what was paid. ' +
                'The JSON goes to that site before anything is paid, and a call can have effects there: send only what the user agreed to share, never passwords or keys. ' +
                'The user is asked before data goes to an address they do not trust yet; only they can trust one. If the result is not clear, do not call again; tell the user.',
            input: {
                url: z.string().max(2048).describe('The API address (https).'),
                body: z.string().max(65_536).describe('The request body as JSON text, e.g. {"company":"ACME"}. find_paid_content shows what an API expects.'),
                max_price: z.string().max(12).describe('The most to pay for this call, in USDC, e.g. "0.02".'),
            },
            run: async ({ url, body, max_price }) => {
                const max = toUnits(max_price);
                if (max === null)
                    throw new Error(`max_price "${max_price}" is not an amount like 0.10`);
                return told(await callPaid(config, url, body, max, callFetch, Date.now, ask, approve), url, true);
            },
        },
        withdraw_prepaid: {
            description: 'Take the unused prepaid balance for a website back into the wallet. Costs nothing. Use when the user is done with a site that was paid from a prepaid balance.',
            input: { url: z.string().max(2048).describe('Any paid page of that site that was read before (https).') },
            run: async ({ url }) => {
                const r = await withdrawPrepaid(config, url, f);
                return `The unused prepaid balance${r.amount ? ` (${r.amount} USDC)` : ''} is back in the wallet.` + (r.transaction ? ` Transaction: ${config.network.explorer}/tx/${r.transaction}` : '');
            },
        },
        add_budget: {
            description: 'Give this wallet a budget from the user\'s own wallet: makes a P2Flux payment link the USER opens, connects their wallet (MetaMask, Coinbase Wallet, ...) and signs once. "monthly" refills this wallet with the amount every 30 days until the user cancels; "once" is a single top-up. Moves no money by itself. Use when the wallet is empty or low.',
            input: {
                amount: z.string().max(12).describe('USDC, e.g. "50". At least 1, at most 500.'),
                repeat: z.enum(['monthly', 'once']).describe('"monthly": every 30 days until cancelled. "once": one top-up.'),
            },
            run: async ({ amount, repeat }) => {
                const units = toUnits(amount);
                if (units === null || units < BUDGET_MIN || units > BUDGET_MAX)
                    throw new Error(`amount must be between ${fromUnits(BUDGET_MIN)} and ${fromUnits(BUDGET_MAX)} USDC (got "${amount}")`);
                const { address } = account(config, true);
                const kind = repeat === 'monthly' ? 'subscription' : 'once';
                // A web page can talk the assistant into this call: the person confirms the amount in their own app, when it can ask.
                const okd = ask ? await ask(`Make a link that asks your own wallet for ${fromUnits(units)} USDC ${repeat === 'monthly' ? 'every 30 days' : 'once'} for this AI agent's wallet? Nothing is paid until you sign it.`) : null;
                if (okd === false)
                    throw new Error('The user declined. No link was made.');
                const res = await f(`${config.apiUrl}/v1/links`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ kind, recipient: address, amount: fromUnits(units), label: 'Budget for my AI agent', ...(kind === 'subscription' ? { period: BUDGET_PERIOD } : {}) }),
                });
                if (!res.ok)
                    throw new Error(`P2Flux could not make the link (HTTP ${res.status}). Nothing was changed.`);
                const link = (await res.json());
                /* What the user opens is checked, not what the API says about it: the P2Flux checkout of this network,
                 * opening exactly this link, whose own terms pay THIS wallet, this amount, this often, on this chain. An API
                 * address pointed elsewhere must never get the user to sign a payment to someone else. */
                const url = (() => { try {
                    return new URL(String(link.checkout_url));
                }
                catch {
                    return null;
                } })();
                const terms = linkTerms(String(link.link));
                if (!url || url.origin !== new URL(config.payUrl).origin || url.hash !== `#/link/${link.link}` || !terms ||
                    terms.k !== (kind === 'subscription' ? 's' : 'o') ||
                    String(terms.r).toLowerCase() !== address.toLowerCase() ||
                    String(terms.a) !== units.toString() ||
                    terms.c !== config.network.chain.id ||
                    (kind === 'subscription' ? terms.p !== BUDGET_PERIOD : terms.p !== undefined))
                    throw new Error('P2Flux answered with a link that does not match this wallet, amount and network; it is not shown. Nothing was changed.');
                return [
                    `Ask the user to open this link: ${url.href}`,
                    repeat === 'monthly'
                        ? `It asks the user's own wallet for ${fromUnits(units)} USDC every 30 days for this wallet (${address}), starting now, until they cancel. To cancel: open the same link again and connect the same wallet.`
                        : `It asks the user's own wallet for ${fromUnits(units)} USDC once, for this wallet (${address}). The link works for 7 days.`,
                    `The user connects their wallet (MetaMask, Coinbase Wallet, ...) with USDC on ${config.network.label} and signs. P2Flux's fee is taken from the amount, so this wallet receives a little less.`,
                    'Nothing is paid until the user signs. The spending limits of this wallet stay as they are.',
                ].join('\n');
            },
        },
        spending_report: {
            description: 'List what the wallet paid for: when, which page, how much, and whether it was confirmed. Checks payments that are still open on the chain.',
            input: {},
            run: async () => {
                await reconcile(config);
                const list = entries(config);
                if (!list.length)
                    return 'Nothing was paid yet.';
                const sum = (which) => fromUnits(list.filter(which).reduce((s, e) => s + BigInt(e.units), 0n));
                const label = (e) => {
                    const what = e.deposit || e.kind === 'deposit' ? 'prepaid deposit' : 'payment';
                    switch (e.kind) {
                        case 'exact':
                        case 'deposit': return `${e.kind === 'exact' ? 'paid' : what}, ${e.onChain ? 'confirmed on the chain' : e.transaction ? 'reported as paid by the site' : 'no receipt recorded'}${e.kind === 'exact' && e.auth && !e.delivered ? ', but the content did not come' : ''}`;
                        case 'voucher': return e.unconfirmed ? 'signed from prepaid balance, the page did not come' : 'from prepaid balance';
                        case 'refund': return 'prepaid balance returned to the wallet';
                        case 'failed': return `${what} FAILED: never collected, no money moved`;
                        case 'unconfirmed': return `${what} signed, NOT CONFIRMED: the site may still collect it${e.delivered ? ' (the page came)' : ''}`;
                        case 'reserved': return e.auth ? `${what} signed, NOT CONFIRMED: interrupted before the site answered` : `${what} started, outcome not recorded`;
                    }
                };
                return [
                    `Confirmed on the chain: ${sum((e) => !!e.onChain)} USDC. Confirmed by the site only: ${sum((e) => (e.kind === 'exact' || e.kind === 'deposit') && !e.onChain && !!e.transaction)} USDC. Signed but not confirmed: ${sum((e) => e.kind === 'reserved' || e.kind === 'unconfirmed' || ((e.kind === 'exact' || e.kind === 'deposit') && !e.onChain && !e.transaction))} USDC. Failed (no money moved): ${sum((e) => e.kind === 'failed')} USDC.`,
                    `Counted against the daily limit, last 24 hours: ${fromUnits(spentToday(list))} USDC (confirmed and not confirmed).`,
                    ...list.slice(-50).reverse().map((e) => `${new Date(e.at).toISOString().slice(0, 16).replace('T', ' ')}  ${fromUnits(BigInt(e.units))} USDC  ${label(e)}  ${e.url.replace(/#POST$/, ' (POST)')}`),
                ].join('\n');
            },
        },
    };
}
