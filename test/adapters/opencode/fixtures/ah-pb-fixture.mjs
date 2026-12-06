import { createInterface } from 'node:readline';

const input = createInterface({ input: process.stdin });
const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

input.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  const message = JSON.parse(text);
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'ah-pb-fixture', version: '1' },
      },
    });
    return;
  }
  if (message.method === 'notifications/initialized' || message.method === 'initialized') return;
  if (message.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        tools: [{ name: 'ping', description: 'Return pong', inputSchema: { type: 'object', properties: {} } }],
      },
    });
    return;
  }
  if (message.method === 'tools/call' && message.params?.name === 'ping') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: { content: [{ type: 'text', text: 'pong' }], isError: false },
    });
    return;
  }
  if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, result: {} });
});

input.on('close', () => process.exit(0));
