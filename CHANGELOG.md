# Changelog

## 0.5.0 (not released)

New
- `call_paid_api`: pay for an API that takes JSON by POST, within the same limits as pages. Paid per call in USDC
  (x402 `exact`); no prepaid balance, no other methods.
- You are asked before data goes to a new address. Addresses you trust are called without asking (the exact address with its query): tick it in the dialog
  or list them in the new setting `P2FLUX_TRUSTED_APIS`.
- A call is written down before it leaves (address and time, never the data) and is not sent again while its outcome is
  not known - also after a restart and with two programs on one wallet.
- `find_paid_content` shows how to call an API: example and schema, exact or not at all.

Fixed
- A signed payment that the site did not confirm counts against the limits until the chain shows what became of it, and
  no second payment is signed for the same page beside it.
- A request for payment is never handed over as the page.
- Addresses such as `localhost.` are refused like `localhost`.
- The spending report tells a payment that a site only reported from one that brought no content.
- The message at the daily limit reads correctly.
- Updated `ws` and `hono` (security advisories).

Unchanged on purpose
- Extensions that a site puts into its payment request are removed before anything is signed.
