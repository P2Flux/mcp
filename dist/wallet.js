import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, http, parseAbi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { entries, isOpen, isUnproven, resolve } from './ledger.js';
/**
 * The wallet: one private key in one file on this computer, readable only by this user. It is never
 * sent anywhere, never logged, and returned by exactly one tool, on explicit request.
 */
const keyPath = (config) => join(config.dir, 'wallet.key');
export const walletExists = (config) => existsSync(keyPath(config));
function readKey(config) {
    const path = keyPath(config);
    // A key other users of this machine can read is not a private key.
    if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0)
        chmodSync(path, 0o600);
    // The folder too: it holds the channel records and the spending log next to the key.
    if (process.platform !== 'win32' && (statSync(config.dir).mode & 0o077) !== 0)
        chmodSync(config.dir, 0o700);
    const key = readFileSync(path, 'utf8').trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(key))
        throw new Error(`the wallet file ${path} is damaged`);
    return key;
}
/** The account, created on first use. */
export function account(config, create = false) {
    if (!walletExists(config)) {
        if (!create)
            throw new Error('No wallet yet. Run the wallet_setup tool first.');
        mkdirSync(config.dir, { recursive: true, mode: 0o700 });
        // wx: never overwrite a key that appeared meanwhile.
        writeFileSync(keyPath(config), generatePrivateKey(), { mode: 0o600, flag: 'wx' });
    }
    return privateKeyToAccount(readKey(config));
}
export const exportKey = (config) => readKey(config);
export const chainClient = (config) => createPublicClient({ chain: config.network.chain, transport: http(config.rpcUrl) });
/** For questions asked on the way to a payment: a slow RPC must not hold it up for long. */
const quickClient = (config) => createPublicClient({ chain: config.network.chain, transport: http(config.rpcUrl, { timeout: 5_000, retryCount: 1 }) });
/**
 * Ask the chain about signed payments it has not settled yet, also those a site gave a receipt for. USDC remembers every authorization
 * it has collected, so a FINALIZED block gives a certain answer: used - the money moved; not used in a block at or
 * after its expiry - it can never move. Anything else (not final yet, no RPC, another chain) changes
 * nothing: the payment stays open and keeps counting.
 */
export async function reconcile(config) {
    // The same log can hold test and live payments: only those of this network can be asked about here.
    // Those nobody confirmed first, then the ones that expire first: a pile of small ones cannot hide the rest.
    const open = entries(config).filter((e) => isUnproven(e) && e.auth?.network === config.network.caip)
        .sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)) || a.auth.validBefore - b.auth.validBefore).slice(0, 300);
    if (!open.length)
        return;
    try {
        const chain = quickClient(config);
        const [id, block] = await Promise.all([chain.getChainId(), chain.getBlock({ blockTag: 'finalized' })]);
        if (id !== config.network.chain.id)
            return;
        const outcomes = new Map();
        // One call for all of them, read in the finalized block itself.
        const used = await chain.multicall({
            blockNumber: block.number,
            batchSize: 0,
            contracts: open.map(({ auth }) => ({
                address: config.network.usdc,
                abi: parseAbi(['function authorizationState(address,bytes32) view returns (bool)']),
                functionName: 'authorizationState',
                args: [auth.from, auth.nonce],
            })),
        });
        open.forEach(({ auth }, i) => {
            if (used[i]?.result === true)
                outcomes.set(auth.nonce, 'collected');
            else if (used[i]?.result === false && block.timestamp >= BigInt(auth.validBefore))
                outcomes.set(auth.nonce, 'failed');
        });
        resolve(config, outcomes);
    }
    catch {
        /* not known: stays open */
    }
}
/** The balance, or null when it cannot be read quickly. */
export const quickBalance = (config, address) => usdcBalance(config, address, quickClient(config)).catch(() => null);
export async function usdcBalance(config, address, client = chainClient(config)) {
    return client.readContract({
        address: config.network.usdc,
        abi: parseAbi(['function balanceOf(address) view returns (uint256)']),
        functionName: 'balanceOf',
        args: [address],
    });
}
