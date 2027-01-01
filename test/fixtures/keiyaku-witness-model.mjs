// Model upstream only. The host selects its real tool from the advertised declarations;
// this fixture has no Square/Keiyaku imports or native runtime access.
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const text = message => typeof message.content === 'string' ? message.content :
  message.content?.map(block => block.text ?? '').join('') ?? '';
const models = { 'witness-pi': 'pi-seat', 'witness-mcp': 'mcp-seat', 'witness-observer': 'observer-seat' };
export const witnessModel = (square, log) => createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
  try {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { model, messages, tools } = JSON.parse(body);
    const seat = Object.hasOwn(models, model) ? models[model] : undefined;
    if (!seat) throw new Error('Unexpected fixture model');
    const joinPrompt = `Square witness join ${seat}`;
    const header = `<notification origin="${square}" ref="`;
    const start = messages.findLastIndex(message => message.role === 'user' &&
      (text(message).includes(joinPrompt) || text(message).includes(header)));
    const input = start === -1 ? '' : text(messages[start]);
    const isJoin = !input.includes(header) && input.includes(joinPrompt);
    const args = { location: square, as: seat };
    if (tools?.length && !isJoin) {
      const offset = input.indexOf(header);
      const headerTail = offset === -1 ? '' : input.slice(offset + header.length).split('\n', 1)[0];
      const match = headerTail.match(/^(act\/(?:0|[1-9]\d*))" from="sender" to="([^"]+)" .* unread="true" hint="([^"]*)">$/u);
      const id = match?.[1];
      if (!id || match[2] !== seat
        || match[3] !== `Use perceive for ${id} to mark it read before expressing (or history for ${id} if already perceived).`)
        throw new Error('Unexpected fixture wake header or guidance');
      args.ids = [id];
    }
    const operation = isJoin ? 'join' : 'perceive';
    const results = messages.slice(start + 1).filter(message => message.role === 'tool');
    const result = results.at(-1);
    const lastCall = messages.slice(start + 1).findLast(message => message.tool_calls?.length)?.tool_calls.at(-1);
    const names = tools?.map(tool => tool.function?.name ?? tool.custom?.name);
    const pi = model !== 'witness-mcp';
    const name = pi ? 'codemode' : 'square_' + operation;
    let delta, finish;
    if (!names?.length) {
      delta = { content: 'Square witness' };
      finish = 'stop';
    } else if (result && lastCall?.function.name !== 'execute') {
      appendFileSync(log, JSON.stringify({ model, operation, result: text(result) }) + '\n');
      delta = { content: text(result) };
      finish = 'stop';
    } else {
      // OpenCode can request a completion while the private MCP server is still starting.
      // Ask its catalog until the native tool is advertised. Never repeat a Square call.
      const discovering = !names.includes(name);
      if (discovering && (pi || !names.includes('execute') || results.length > 6)) throw new Error('Missing ' + name + ': ' + names);
      if (discovering) await new Promise(resolve => setTimeout(resolve, 300));
      const tool = discovering ? 'execute' : name;
      const input = discovering ? { code: "return search({query:'square'});" }
        : pi ? { code: `text(await tools.square_${operation}(${JSON.stringify(args)}));` } : args;
      appendFileSync(log, JSON.stringify({ model, operation, tool, args }) + '\n');
      delta = { tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: 'function',
        function: { name: tool, arguments: JSON.stringify(input) } }] };
      finish = 'tool_calls';
    }
    const stub = { id: `cmpl_${randomUUID()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model };
    const send = choices => res.write(`data: ${JSON.stringify({ ...stub, choices })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    send([{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }]);
    send([{ index: 0, delta: {}, finish_reason: finish }]);
    res.end('data: [DONE]\n\n');
  } catch (error) {
    appendFileSync(log, JSON.stringify({ error: String(error) }) + '\n');
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: String(error) } }));
  }
});
