#!/usr/bin/env node
// stdio ↔ HTTP MCP 브리지: stdio 전송만 지원하는 MCP 클라이언트(예: Claude Desktop)용
//   실행 중인 에뮬레이터의 /mcp 엔드포인트로 JSON-RPC 메시지를 그대로 전달한다.
//   사용: node tools/mcp-stdio.js [http://localhost:3000/mcp] [--token <TOKEN>]
//   환경변수: ROBOT_EMULATOR_MCP, ROBOT_EMU_TOKEN (또는 ROBOT_EMULATOR_TOKEN)
//
//   Claude Desktop 설정(claude_desktop_config.json) 예:
//   { "mcpServers": { "robot-emulator": { "command": "node", "args": ["C:/path/to/RobotEmulator/tools/mcp-stdio.js"] } } }
import readline from 'node:readline';

function parseArgs(argv) {
  let url = process.env.ROBOT_EMULATOR_MCP || 'http://localhost:3000/mcp';
  let token = process.env.ROBOT_EMU_TOKEN || process.env.ROBOT_EMULATOR_TOKEN || '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--token' && i + 1 < argv.length) token = argv[++i];
    else if (a.startsWith('--token=')) token = a.slice('--token='.length);
    else if (!a.startsWith('-')) url = a;
  }
  return { url, token };
}

const { url, token } = parseArgs(process.argv.slice(2));
const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

function emitErrorFor(msg, code, message) {
  if (Array.isArray(msg)) {
    for (const item of msg) {
      if (item && typeof item === 'object' && 'id' in item) out({ jsonrpc: '2.0', id: item.id, error: { code, message } });
    }
  } else if (msg && typeof msg === 'object' && 'id' in msg) {
    out({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  }
}

const rl = readline.createInterface({ input: process.stdin });
// 받은 순서대로 하나씩 전달 (응답 순서 유지)
let queue = Promise.resolve();
rl.on('line', (line) => { queue = queue.then(() => relay(line)); });

async function relay(line) {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const r = await fetch(url, { method: 'POST', headers, body: line });
    if (r.status === 202 || r.status === 204) return;
    const text = await r.text();
    let body = null;
    if (text.trim()) {
      try { body = JSON.parse(text); } catch { /* non-JSON body */ }
    }
    if (!r.ok) {
      if (body && typeof body === 'object' && !Array.isArray(body) && body.error && 'id' in body && body.id !== null) {
        out(body);
      } else {
        const detail = (body && typeof body === 'object' ? (body.error?.message || body.error) : null) || text.trim() || r.statusText;
        emitErrorFor(msg, -32000, `HTTP ${r.status}: ${detail}`);
      }
      return;
    }
    if (!body) return;
    for (const m of Array.isArray(body) ? body : [body]) out(m);
  } catch (e) {
    emitErrorFor(msg, -32000, `에뮬레이터(${url})에 연결할 수 없습니다. npm start 로 먼저 실행하세요. (${e.message})`);
  }
}
