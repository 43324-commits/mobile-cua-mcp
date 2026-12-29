/**
 * Zero-dependency JSON-RPC 2.0 MCP server protocol core (2024-11-05).
 */

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export function createMcpProtocolHandler({ serverInfo, dispatcher }) {
  return async function handleJsonRpcMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const id = msg.id;
    const method = msg.method;

    // Notifications (no id) require no response
    if (id === undefined || id === null) {
      return null;
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: serverInfo || { name: 'mobile-cua-mcp', version: '0.1.0' }
        }
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: dispatcher.listTools() }
      };
    }

    if (method === 'tools/call') {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      const result = await dispatcher.callTool(name, args, `req_${String(id)}`);
      return {
        jsonrpc: '2.0',
        id,
        result
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` }
    };
  };
}
