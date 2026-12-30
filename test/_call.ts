/** One call in a process of its own, for post.test.ts. */
import { loadConfig } from '../src/config.js'
import { callPaid } from '../src/pay.js'
import { callFetch } from '../src/remote/net.js'

await callPaid(loadConfig(), process.argv[2]!, '{"company":"ACME"}', 20_000n, callFetch(true)).then((r) => console.log(r.text), (e: Error) => console.log(e.message))
