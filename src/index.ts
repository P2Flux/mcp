#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { loadConfig } from './config.js'
import type { Approve } from './calls.js'
import { callFetch } from './remote/net.js'
import { tools } from './tools.js'

/**
 * P2Flux MCP server: an AI assistant's wallet for paid web content (x402, USDC on Base), with the
 * owner's limits enforced here, in code. stdio only - it runs on the owner's computer, next to the key.
 */
const config = loadConfig()

/* The key leaves the machine only by the owner's own hand, in a terminal - never through a tool an
 * assistant can call, whatever a web page tells it. */
if (process.argv[2] === 'export-key') {
  const { exportKey } = await import('./wallet.js')
  process.stdout.write(`${exportKey(config)}\n`)
  process.exit(0)
}

const server = new McpServer({ name: 'p2flux', version: '0.5.0' })

/* The app gave up waiting (its own time limit, or the user stopped it): a "yes" after that must not send or pay
 * anything, because nobody would see the answer. */
const gone = (signal: AbortSignal) => {
  if (signal.aborted) throw new Error('the app stopped waiting for this call. Nothing was paid.')
}

/* Above the budget the person is asked in their own app (MCP elicitation) - a dialog the assistant
 * cannot answer for them. An app that cannot show one gets null: the payment is refused, as before. */
const askFor = (signal: AbortSignal) => async (message: string): Promise<boolean | null> => {
  if (!server.server.getClientCapabilities()?.elicitation) return null
  const r = await server.server.elicitInput({
    message,
    requestedSchema: { type: 'object', properties: { pay: { type: 'boolean', title: 'Pay this amount', default: false } }, required: ['pay'] },
  }, { signal })
  gone(signal)
  return r.action === 'accept' && (r.content as { pay?: unknown } | undefined)?.pay === true
}

/* Sending data to an API is its own question, asked before anything leaves and answered by the person only. */
const approveFor = (signal: AbortSignal): Approve => async (message) => {
  if (!server.server.getClientCapabilities()?.elicitation) return null
  const r = await server.server.elicitInput({
    message,
    requestedSchema: {
      type: 'object',
      properties: {
        send: { type: 'boolean', title: 'Send this data', default: false },
        trust: { type: 'boolean', title: 'Do not ask again for this address', description: 'Only for an API that just answers questions and changes nothing.', default: false },
      },
      required: ['send'],
    },
  }, { signal, timeout: 10 * 60_000 }).catch((err: Error) => { throw new Error(`the user did not answer the question. Nothing was sent. (${err.message})`) })
  gone(signal)
  const said = r.content as { send?: unknown; trust?: unknown } | undefined
  return r.action === 'accept' && said?.send === true ? (said.trust === true ? 'always' : 'once') : false
}

const calls = callFetch(config.network.chain.testnet === true)
for (const [name, tool] of Object.entries(tools(config, fetch, undefined, undefined, calls))) {
  server.registerTool(name, { description: tool.description, inputSchema: tool.input }, (async (args: Record<string, unknown>, { signal }: { signal: AbortSignal }) => {
    try {
      const run = tools({ ...config, gone: signal }, fetch, askFor(signal), approveFor(signal), calls)[name as keyof ReturnType<typeof tools>].run
      return { content: [{ type: 'text' as const, text: await (run as (a: never) => Promise<string>)(args as never) }] }
    } catch (err) {
      // The reason, in words - never a stack, never the key.
      return { isError: true, content: [{ type: 'text' as const, text: (err as Error).message }] }
    }
  }) as never)
}

await server.connect(new StdioServerTransport())
