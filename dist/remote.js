#!/usr/bin/env node
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createPublicClient, http } from 'viem';
import { z } from 'zod';
import { loadConfig, toUnits } from './config.js';
import { bounded, callerKey, createRemote } from './remote/core.js';
import { publicFetch } from './remote/net.js';
import { PAGE_HTML, PAGE_JS } from './remote/page.js';
import { quoteSite, UNTRUSTED } from './pay.js';
import { tools } from './tools.js';
import { usdcBalance } from './wallet.js';
/**
 * P2Flux MCP, remote: for assistants that cannot run a program on the person's computer (ChatGPT,
 * claude.ai). Streamable HTTP, no login - there is nothing here to log in to: no wallet, no balance,
 * no history. Each payment is approved by the person in their own browser wallet (see remote/core.ts).
 *
 *   P2FLUX_PUBLIC_URL=https://agent.p2flux.com P2FLUX_NETWORK=live PORT=8787 p2flux-mcp-remote
 */
const env = process.env;
const network = loadConfig({ P2FLUX_NETWORK: env.P2FLUX_NETWORK }).network;
const publicUrl = (env.P2FLUX_PUBLIC_URL ?? '').replace(/\/$/, '');
if (!/^https:\/\/[a-z0-9.-]+$/.test(publicUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(publicUrl))
    throw new Error('P2FLUX_PUBLIC_URL must be the https address this server is reachable at');
// The most one payment may be (Agent Paywall itself charges at most 1000), and above which the person is asked twice.
const maxPrice = toUnits(env.P2FLUX_REMOTE_MAX_PRICE ?? '1000');
if (maxPrice === null || maxPrice <= 0n)
    throw new Error('P2FLUX_REMOTE_MAX_PRICE must be an amount in USDC');
const confirmAbove = toUnits(env.P2FLUX_REMOTE_CONFIRM_ABOVE ?? '5');
if (confirmAbove === null)
    throw new Error('P2FLUX_REMOTE_CONFIRM_ABOVE must be an amount in USDC');
const apiUrl = (env.P2FLUX_API_URL ?? '').trim() || network.api;
const testMoney = network.caip === 'eip155:84532';
const chain = createPublicClient({ chain: network.chain, transport: http(env.P2FLUX_RPC_URL || undefined) });
const remote = createRemote({
    network, apiUrl, publicUrl, maxPrice, confirmAbove,
    ...(env.P2FLUX_REMOTE_SECRET && env.P2FLUX_REMOTE_SECRET.length >= 32 ? { secret: Buffer.from(env.P2FLUX_REMOTE_SECRET) } : {}),
    fetchPage: (url, headers) => publicFetch(url, headers, testMoney && env.P2FLUX_REMOTE_ALLOW_LOCAL === '1'),
    balanceOf: (address) => usdcBalance({ network }, address, chain),
    verifySignature: (p, a, signature) => chain.verifyTypedData({
        address: a.from,
        domain: { name: p.requirement.extra.name, version: p.requirement.extra.version, chainId: network.chain.id, verifyingContract: p.requirement.asset },
        types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
        primaryType: 'TransferWithAuthorization',
        message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: 0n, validBefore: BigInt(a.validBefore), nonce: a.nonce },
        signature: signature,
    }),
});
const ACCESS_TOKENS = z.array(z.string().max(200)).max(10).optional().describe('Access tokens exactly as get_paid_page gave them (host|token|seal). Each is sent only to the site it was given for; others are ignored.');
const remoteTools = (owner) => ({
    find_paid_content: tools({ apiUrl, network }).find_paid_content,
    check_price: {
        description: 'See what a web page costs for an AI agent, without paying.',
        input: { url: z.string().max(2048).describe('The page address (https).'), access_tokens: ACCESS_TOKENS },
        run: ({ url, access_tokens }) => remote.price(url, access_tokens),
    },
    request_paid_page: {
        description: 'Ask to read a paid web page. Returns a link the USER must open to approve the payment in their own wallet - show the link and the price to the user and wait. Then call get_paid_page with the request_id. Nothing is paid without the user approving it.',
        input: {
            url: z.string().max(2048).describe('The page address (https).'),
            max_price: z.string().max(12).optional().describe('The most to pay for this page, in USDC, e.g. "0.10". Required, after asking the user, for anything above a few USDC (a subscription).'),
            access_tokens: ACCESS_TOKENS,
        },
        run: async ({ url, max_price, access_tokens }) => {
            const r = await remote.request(url, max_price, owner, access_tokens);
            if (r.free)
                return 'text' in r && r.text !== undefined ? ['Read without paying: the access token was accepted.', UNTRUSTED, '---', r.text].join('\n') : 'This page is free: read it directly, no payment is needed.';
            return [
                `This page costs ${r.price} USDC (${network.label}).`,
                `Ask the user to open this link and approve the payment in their wallet: ${r.link}`,
                `Then call get_paid_page with request_id "${r.id}" and claim "${r.claim}". The link is valid for 15 minutes.`,
                // Last, so no line of ours follows the site's words.
                ...(r.says ? [`What the site says it sells:\n${quoteSite(r.says)}`] : []),
            ].join('\n');
        },
    },
    get_paid_page: {
        description: 'Get the text of a page after the user approved its payment (see request_paid_page).',
        input: { request_id: z.string().max(64).describe('The request_id from request_paid_page.'), claim: z.string().max(64).describe('The claim from request_paid_page (not on the approval link).') },
        run: async ({ request_id, claim }) => {
            const r = remote.result(request_id, claim);
            if (r.state === 'waiting')
                return `Not approved yet. The user must open ${r.link} and approve ${r.price} USDC in their wallet. Ask them, then call this again.`;
            if (r.state === 'failed')
                throw new Error(r.error);
            const access = r.accessToken
                ? [`This payment also bought access to ${r.host}${r.accessUntil ? ` until ${r.accessUntil}` : ''}. Access token: ${r.accessToken} - give it as access_tokens to check_price and request_paid_page for other pages on ${r.host} to read them without paying. This service does not keep it; tell the user to keep it like a receipt.`]
                : [];
            return [`${r.confirmed ? `Paid ${r.price} USDC.` : `${r.price} USDC was signed and sent. The site gave the page but did not confirm the payment.`}${r.transaction ? ` Transaction: ${network.explorer}/tx/${r.transaction}` : ''}`, ...access, UNTRUSTED, '---', r.text].join('\n');
        },
    },
});
// ponytail: one process, requests counted per network address in memory; behind a proxy set P2FLUX_TRUST_PROXY=1 (last X-Forwarded-For entry).
const hits = new Map();
const addressOf = (req) => callerKey((env.P2FLUX_TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] ?? '').split(',').pop()?.trim() : '') || req.socket.remoteAddress || '');
const limited = (req, max) => {
    const key = addressOf(req);
    const t = Date.now();
    if (hits.size > 50_000) {
        // Expired windows go; clearing everything would hand every caller a fresh allowance.
        for (const [k, h] of hits)
            if (h.until < t)
                hits.delete(k);
        if (hits.size > 50_000 && !hits.has(key))
            return true;
    }
    const h = hits.get(key);
    if (!h || h.until < t) {
        hits.set(key, { n: 1, until: t + 60_000 });
        return false;
    }
    return ++h.n > max;
};
const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(JSON.stringify(body));
};
const bodyOf = async (req, max) => {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
        size += c.length;
        if (size > max)
            throw new Error('too large');
        chunks.push(c);
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
};
const server = createServer(async (req, res) => {
    try {
        const path = new URL(req.url ?? '/', 'http://x').pathname;
        if (path === '/health')
            return json(res, 200, { ok: true });
        if (limited(req, path === '/mcp' ? 120 : 60))
            return json(res, 429, { error: 'too many requests; try again in a minute' });
        if (path === '/mcp') {
            if (req.method !== 'POST')
                return json(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
            const body = await bodyOf(req, 64 * 1024);
            if (!bounded(body))
                return json(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Request too large.' }, id: null });
            // Stateless: nothing about a conversation is kept here but the payment requests, found by their id.
            const mcp = new McpServer({ name: 'p2flux', version: '0.4.1' });
            for (const [name, tool] of Object.entries(remoteTools(addressOf(req)))) {
                mcp.registerTool(name, { description: tool.description, inputSchema: tool.input }, (async (args) => {
                    try {
                        return { content: [{ type: 'text', text: await tool.run(args) }] };
                    }
                    catch (err) {
                        return { isError: true, content: [{ type: 'text', text: err.message }] };
                    }
                }));
            }
            // Only requests addressed to this server's own name: nothing reaches it through another host name.
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableDnsRebindingProtection: true, allowedHosts: [new URL(publicUrl).host] });
            res.on('close', () => void transport.close());
            await mcp.connect(transport);
            return await transport.handleRequest(req, res, body);
        }
        if (path === '/approve.js' && req.method === 'GET') {
            res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' });
            return res.end(PAGE_JS);
        }
        const m = /^\/approve\/([0-9a-f]{32})(\/data)?$/.exec(path);
        if (m && req.method === 'GET' && !m[2]) {
            res.writeHead(200, {
                'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
                'content-security-policy': "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            });
            return res.end(PAGE_HTML);
        }
        if (m && req.method === 'GET')
            return json(res, 200, remote.data(m[1]));
        if (m && req.method === 'POST' && !m[2]) {
            try {
                return json(res, 200, await remote.approve(m[1], ((await bodyOf(req, 16 * 1024)) ?? {})));
            }
            catch (err) {
                return json(res, 400, { error: err.message });
            }
        }
        return json(res, 404, { error: 'not found' });
    }
    catch (err) {
        if (!res.headersSent)
            json(res, /does not exist|expired/.test(err.message) ? 404 : 400, { error: err.message });
    }
});
server.listen(Number(env.PORT) || 8787, env.HOST || '127.0.0.1', () => console.error(`p2flux remote mcp on ${env.HOST || '127.0.0.1'}:${Number(env.PORT) || 8787} (${network.label}), approvals at ${publicUrl}`));
