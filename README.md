# P2Flux MCP — let your AI assistant pay for web content

Some websites ask AI assistants to pay a few cents to read an article or use their data. This gives
your assistant a small wallet **on your own computer** and lets it pay those sites for you — never
more than the limits you set. P2Flux never holds your money or your key.

## Claude Desktop (no technical knowledge needed)

1. Download [`p2flux.mcpb`](https://github.com/P2Flux/mcp/releases/latest/download/p2flux.mcpb) from the
   [latest release](https://github.com/P2Flux/mcp/releases/latest) and double-click it. Claude Desktop asks you to install it.
2. In the form, leave **Money** on `test` the first time, and set your limits
   (default: 0.50 USDC per page, 5 USDC per day).
3. Ask Claude: **"Set up my P2Flux wallet."** Claude shows the wallet's address and how to add money.
   - Test: free test money from https://faucet.circle.com (choose *Base Sepolia*).
   - Real money: in the Coinbase app choose *Send → USDC → Base network* and paste the address.
     Send a small amount. Treat it like cash in a pocket.
4. Use it: *"Find articles about soup recipes I can buy"*, *"Read this page: https://…"*,
   *"How much have I spent?"*

If the computer is lost, the wallet on it is lost. Keep small amounts.

## Claude Code, Cursor and other MCP clients

```bash
claude mcp add p2flux -e P2FLUX_NETWORK=test -- npx -y @p2flux/mcp
# real USDC on Base:
claude mcp add p2flux -e P2FLUX_NETWORK=live -- npx -y @p2flux/mcp
```

| Variable | Default | Meaning |
|---|---|---|
| `P2FLUX_NETWORK` | `test` | `test` = Base Sepolia, `live` = Base with real USDC |
| `P2FLUX_MAX_PER_PAYMENT` | `0.50` | most for one page |
| `P2FLUX_MAX_PER_DAY` | `5` | most in 24 hours |
| `P2FLUX_MAX_PREPAID` | `1` | most to put aside at one site; `0` = pay every page on its own |
| `P2FLUX_TRUSTED_APIS` | none | addresses of APIs that are called without asking you each time (see Paid APIs) |
| `P2FLUX_MAX_CONFIRMED` | `20` | most for one payment you confirm in a dialog (see below) |
| `P2FLUX_MCP_DIR` | `~/.p2flux-mcp` | where the wallet, the spending log and access tokens are kept |
| `P2FLUX_API_URL` | P2Flux API of the network | another P2Flux API (https, or http://localhost) |
| `P2FLUX_RPC_URL` | public Base RPC | your own Base RPC (https, or http://localhost) |

`P2FLUX_MAX_CONFIRMED`, `P2FLUX_API_URL` and `P2FLUX_RPC_URL` are set in the environment only. The
Claude Desktop form does not show them.

Access tokens a site gives for a subscription are kept in `access.json` in `P2FLUX_MCP_DIR`, per
site, until they expire. Delete that file to forget them all.

Listed in the [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.P2Flux/mcp`, on
Smithery and on Glama.

## What it does, and does not

- Pays pages that ask with HTTP 402 (the x402 standard) in USDC on Base. Nothing else.
- Calls paid APIs too (`call_paid_api`): JSON by POST, within the same limits, paid per call. See below.
- Checks the price against your limits **before** signing, and signs exactly that price. A site that
  changes the price between the check and the payment gets nothing.
- When a page has several offers, takes the cheapest one this wallet can sign.
- Keeps a spending log on your computer; the daily limit survives restarts.
- Counts a payment from the moment it is signed. If the site then answers with an error, asks for payment
  again or does not answer, it may still collect the money: the payment is listed as *not confirmed*, keeps
  counting against the daily limit, and no second payment for that page is signed beside it.
  `spending_report` asks the chain about such payments and lists them as confirmed, or as failed once it is
  certain that they can never be collected (about half an hour after the signature expires).
- Does not sign a payment the wallet cannot cover, or one that a site could still collect after more than a day.
- Reports a page that answers "200 OK" with a request for payment as a fault of the site, not as a free page.
- Money put aside at a site and not used comes back when you ask (*"take my unused balance at that
  site back"*) once 0.10 USDC of it was used or after a day without use, and on its own after a week
  without use when it is 0.50 USDC or more.
- Your limits are a budget: inside it (default 0.50 USDC per payment, 5 USDC a day) payments go
  through on their own. Above it, your app asks YOU in a dialog - the assistant cannot answer it -
  with the amount, the site and what the site says it sells; nothing is paid unless you confirm, and
  never more than `P2FLUX_MAX_CONFIRMED` (default 20 USDC). Apps that cannot show such a dialog
  refuse the payment instead.
- Some sites sell a period instead of one page - for example a tipster's subscription for 30 days,
  at the price people pay for it. The site answers with an access token, which is kept on
  your computer for that site only and sent back to it, so later pages there are read without paying
  until it expires. `check_price` shows what the site says a payment buys.
- Before paying, `check_price` also shows the site's preview of the page when it gives one (a title and a
  short summary, e.g. from P2Flux Agent Paywall), and `find_paid_content` shows it under each page found.
- The key is in one file only you can read. It is never sent anywhere, and no tool can reveal it -
  so nothing an assistant reads on the web can talk it into giving the key away. To move the wallet
  elsewhere, run `npx -p @p2flux/mcp p2flux-mcp export-key` in a terminal yourself.
- ChatGPT and the claude.ai website cannot run a program on your computer. For them there is the
  remote server below: no wallet is kept anywhere; you approve each payment in your own browser wallet.

## Paid APIs

`call_paid_api` sends JSON to an address and pays for the answer. x402 gives the price only in answer to the request
itself, so the data reaches the site before anything is paid. Therefore:

- **You are asked first.** Before data goes to a new address, your app shows the address, the exact data and the most
  the call may pay. Approve once, or tick *Do not ask again for this address*.
- **Trust only APIs that just answer questions.** A trusted address (exactly that one, with its `?query`) is called
  without asking, within your limits. You can also list addresses in `P2FLUX_TRUSTED_APIS`, separated by spaces. An app
  that cannot ask you calls only addresses you trusted before. Sites, the directory and the assistant cannot add any. To take one
  back, remove it from the setting and from `trusted-apis.json` in `P2FLUX_MCP_DIR` (`trusted-apis.test.json` for test money).
- **A call is not repeated by itself.** It is written down in `calls.json` before it leaves (the address and the time,
  never the data). After a call without a clear answer, a trusted address opens again after two minutes (the assistant is told to ask you first); any other only
  when you approve the next call, with a warning that the last one may have been carried out. After a payment that
  brought no answer, nothing more is paid to that address for at least 24 hours, unless the chain shows that it was
  never collected.
- This cannot promise that a site carries out a call exactly once. Only the site can do that.
- A program on your own computer (`http://localhost`) is called only with test money and only when listed in
  `P2FLUX_TRUSTED_APIS`.
- Not from a prepaid balance, and only POST with JSON.

## Development

```bash
npm install && npm test          # unit tests
npm run build
node test/live.mjs               # live on Base Sepolia (see the file)
npx @anthropic-ai/mcpb pack . p2flux.mcpb
```

## ChatGPT and claude.ai (remote server)

`p2flux-mcp-remote` is the same idea for assistants that only connect to servers on the internet. It
holds **no wallet, no balance and no history**, and needs no login. Tools: `find_paid_content`,
`check_price`, `request_paid_page`, `get_paid_page`.

### Hosted server

P2Flux runs this server. Add it as a custom connector in claude.ai or ChatGPT (developer mode),
authentication: none.

- Real USDC on Base: `https://agent.p2flux.com/mcp`
- Test money on Base Sepolia: `https://agent-test.p2flux.com/mcp`

Each payment is approved by you in your own browser wallet. The server never holds your money or a key.

### How it works

1. The assistant asks for a paid page. It gets a link, and shows it to you.
2. You open the link. The page shows the amount, the page and the seller's address. You approve in
   your own wallet (Coinbase Wallet, MetaMask…): one signature for exactly that amount, no network fee.
3. The page is paid and fetched at once; the assistant reads it.

Only sites paid through P2Flux can be paid, only in USDC on Base, and never more than
`P2FLUX_REMOTE_MAX_PRICE` (default 1000 USDC). Above `P2FLUX_REMOTE_CONFIRM_ABOVE` (default 5 USDC) -
a subscription, say - the person is asked twice: the assistant must first ask them and pass their
budget as `max_price`, and the approval page shows the amount and what the site says it sells, with
a box to tick before the wallet opens. `P2FLUX_REMOTE_SECRET` (32+ characters) seals access tokens to
their site across restarts. The server reads only public https websites.

### Run your own

```bash
P2FLUX_PUBLIC_URL=https://agent.example.com P2FLUX_NETWORK=test PORT=8787 npx -p @p2flux/mcp p2flux-mcp-remote
```

Put it behind https (nginx) with `P2FLUX_TRUST_PROXY=1`, then add `https://agent.example.com/mcp` as a
custom connector in claude.ai or ChatGPT (developer mode), authentication: none.

| Variable | Default | Meaning |
|---|---|---|
| `P2FLUX_PUBLIC_URL` | (required) | the https address this server is reachable at |
| `P2FLUX_NETWORK` | `test` | `test` = Base Sepolia, `live` = Base with real USDC |
| `P2FLUX_REMOTE_MAX_PRICE` | `1000` | most for one payment |
| `P2FLUX_REMOTE_CONFIRM_ABOVE` | `5` | above this the person is asked twice |
| `P2FLUX_REMOTE_SECRET` | (random per start) | 32+ characters; keeps access tokens valid across restarts |
| `P2FLUX_TRUST_PROXY` | off | `1` behind nginx: the client address comes from `X-Forwarded-For` |
| `P2FLUX_REMOTE_ALLOW_LOCAL` | off | `1` lets the server read http://localhost pages; test money only |
| `P2FLUX_API_URL` | P2Flux API of the network | another P2Flux API |
| `P2FLUX_RPC_URL` | public Base RPC | your own Base RPC |
| `HOST`, `PORT` | `127.0.0.1`, `8787` | where it listens |

Limits today: a browser wallet extension is needed (no WalletConnect / phone wallets yet); one
approval per page (no prepaid balance).
