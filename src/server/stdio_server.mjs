import readline from 'node:readline';
import { createMemoryRuntime } from '../runtime.mjs';
import { handleMcpMessage } from './mcp_protocol.mjs';

/**
 * Stdio MCP server entrypoint (line-delimited JSON-RPC 2.0 over stdin/stdout).
 */
export function startStdioServer(overrideHome) {
  const runtime = createMemoryRuntime(overrideHome);
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      const response = handleMcpMessage(runtime, msg);
      if (response !== null) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    } catch (err) {
      const errResp = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${err.message}` },
      };
      process.stdout.write(`${JSON.stringify(errResp)}\n`);
    }
  });

  rl.on('close', () => {
    runtime.close();
  });
}
