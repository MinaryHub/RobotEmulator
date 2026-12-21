// MCP 서버 (Model Context Protocol, Streamable HTTP 전송 — 외부 의존성 없음)
//   엔드포인트: POST http://<host>:<port>/mcp   (JSON-RPC 2.0, 응답은 application/json)
//   지원 메서드: initialize, notifications/*, ping, tools/list, tools/call, resources/list, resources/templates/list, resources/read
//   도구 정의: server/ai/tools.js (Claude 채팅과 공용)
//
//   Claude Code 등록 예:  claude mcp add --transport http robot-emulator http://localhost:3000/mcp
//   stdio 만 지원하는 클라이언트: node tools/mcp-stdio.js [http://localhost:3000/mcp] [--token <TOKEN>]
import fs from 'node:fs';
import { TOOLS, callTool } from './tools.js';
import { requestRejected } from '../netguard.js';
import { listVars } from '../inspect.js';

let pkgVersion = '1.5.0';
try {
  pkgVersion = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || pkgVersion;
} catch { /* 기본 버전 유지 */ }

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'robot-emulator', title: '산업용 로봇 에뮬레이터', version: pkgVersion };
const INSTRUCTIONS = `가상 산업용 로봇 컨트롤러(Yaskawa INFORM / Kawasaki AS / Hyundai HRScript / ABB RAPID / KUKA KRL / Doosan DRL / UR URScript)를 조작한다.
로봇 프로그램을 만들 때: get_context 로 로봇·셀·I/O 를 확인 → get_language_guide 로 문법과 동작하는 예제를 확인 → write_program 으로 저장·컴파일(오류가 있으면 고쳐서 다시 저장) → 필요하면 run_program(start) 으로 가상 로봇에서 실행해 결과(사이클 타임, 알람, 간섭, 공작물 위치)를 확인한다. delete_program 으로 파일을 삭제할 수 있다.
가상 로봇을 직접 조작할 때: set_servo(on) → move_robot(home/joints/joint_offsets/pose/offset_mm) · gripper(open/close) · set_io · set_analog_io · reset_scene · stop_robot(hold/resume/stop). 각 결과에 최종 관절각·TCP·알람·간섭이 포함된다. get_variables 로 컨트롤러 변수·레지스터를 조회할 수 있다.
읽기 전용 리소스(robot://context, robot://io, robot://variables, robot://programs, robot://logs, robot://program/{name})도 제공한다.
로봇을 움직이거나 신호·셀 상태를 바꾸는 명령(서보 ON·이동·프로그램 시작·재개·그리퍼 개폐·I/O/아날로그 쓰기·셀 초기화)은 운전 모드가 REMOTE 일 때만 허용된다. 거부되면 사용자에게 화면에서 REMOTE 로 바꿔 달라고 요청한다.`;

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const ok = (id, result) => ({ jsonrpc: '2.0', id, result });

function listResources(ctrl) {
  const items = [
    { uri: 'robot://context', name: 'Robot Context', description: '로봇 모델·언어·좌표계·셀·그리퍼·안전 구역·비전·고장 상태 요약', mimeType: 'application/json' },
    { uri: 'robot://io', name: 'I/O State', description: '디지털(DI/DO), 아날로그(AI/AO), 그룹(GI/GO) I/O 상태 및 이름표', mimeType: 'application/json' },
    { uri: 'robot://variables', name: 'Variables', description: '컨트롤러 레지스터·프로그램 변수 목록', mimeType: 'application/json' },
    { uri: 'robot://programs', name: 'Programs', description: '로드된 프로그램 파일 목록·메인·실행 상태', mimeType: 'application/json' },
    { uri: 'robot://logs', name: 'Recent Logs', description: '최근 컨트롤러 로그(최대 100건)', mimeType: 'application/json' },
  ];
  for (const name of ctrl.files.keys()) {
    items.push({
      uri: `robot://program/${encodeURIComponent(name)}`,
      name,
      description: `프로그램 파일: ${name}${name === ctrl.main ? ' (메인)' : ''}`,
      mimeType: 'text/plain',
    });
  }
  return items;
}

const RESOURCE_TEMPLATES = [
  { uriTemplate: 'robot://program/{name}', name: 'Program File', description: '가상 컨트롤러에 로드된 로봇 프로그램 파일', mimeType: 'text/plain' },
];

async function readResource(ctrl, uri) {
  const st = ctrl.snapshot();
  if (uri === 'robot://context') {
    const r = await callTool(ctrl, 'get_context', {});
    if (r.isError) throw Object.assign(new Error(r.text), { code: -32603 });
    return { uri, mimeType: 'application/json', text: r.text };
  }
  if (uri === 'robot://io') {
    const payload = {
      doOn: st.io.do, diOn: st.io.di, names: st.io.names, labels: st.ioLabels,
      gripperIO: st.gripperIO, ai: st.aio.ai, ao: st.aio.ao, aioConfig: st.aio.config, groups: st.ioGroups,
    };
    return { uri, mimeType: 'application/json', text: JSON.stringify(payload) };
  }
  if (uri === 'robot://variables') {
    return { uri, mimeType: 'application/json', text: JSON.stringify({ variables: listVars(ctrl, 400) }) };
  }
  if (uri === 'robot://programs') {
    return { uri, mimeType: 'application/json', text: JSON.stringify({ main: ctrl.main, files: [...ctrl.files.keys()], status: st.program.status, compileError: st.program.compileError }) };
  }
  if (uri === 'robot://logs') {
    const logs = ctrl.logs.slice(-100).map((e) => ({ t: e.t, src: e.src, msg: e.msg }));
    return { uri, mimeType: 'application/json', text: JSON.stringify({ logs }) };
  }
  if (uri.startsWith('robot://program/')) {
    let name;
    try { name = decodeURIComponent(uri.slice('robot://program/'.length)); } catch { name = ''; }
    if (name && ctrl.files.has(name)) {
      return { uri, mimeType: 'text/plain', text: ctrl.files.get(name) };
    }
  }
  return null;
}

function recordTraffic(ctrl, client, summary, okFlag, error, ms) {
  ctrl.traffic?.record('mcp', { client, dir: 'req', summary, ok: okFlag, error: error || null, ms });
}

async function dispatch(ctrl, msg, client = 'local') {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return msg && typeof msg === 'object' && 'id' in msg && !('method' in msg) ? null : rpcError(msg?.id, -32600, 'Invalid Request');
  }
  const isNotification = !('id' in msg);
  if (isNotification) return null; // notifications/initialized, notifications/cancelled 등
  const p = msg.params && typeof msg.params === 'object' ? msg.params : {};
  switch (msg.method) {
    case 'initialize': {
      const v = PROTOCOL_VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : PROTOCOL_VERSIONS[0];
      return ok(msg.id, {
        protocolVersion: v,
        capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping': return ok(msg.id, {});
    case 'tools/list':
      return ok(msg.id, {
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.input_schema,
          ...(t.annotations ? { annotations: t.annotations } : {}),
        })),
      });
    case 'tools/call': {
      if (!TOOLS.some((t) => t.name === p.name)) return rpcError(msg.id, -32602, `Unknown tool: ${p.name}`);
      ctrl.log('comm', `[MCP] ${p.name}`);
      const t0 = performance.now();
      const r = await callTool(ctrl, p.name, p.arguments ?? {});
      recordTraffic(ctrl, client, `tools/call ${p.name}`, !r.isError, r.isError ? r.text : null, performance.now() - t0);
      return ok(msg.id, { content: [{ type: 'text', text: r.text }], isError: r.isError });
    }
    case 'resources/list':
      return ok(msg.id, { resources: listResources(ctrl) });
    case 'resources/templates/list':
      return ok(msg.id, { resourceTemplates: RESOURCE_TEMPLATES });
    case 'resources/read': {
      if (typeof p.uri !== 'string' || !p.uri) return rpcError(msg.id, -32602, 'Invalid params: uri must be a string');
      const t0 = performance.now();
      const item = await readResource(ctrl, p.uri);
      if (!item) {
        const em = `Resource not found: ${p.uri}`;
        recordTraffic(ctrl, client, `resources/read ${p.uri}`, false, em, performance.now() - t0);
        return rpcError(msg.id, -32002, em);
      }
      recordTraffic(ctrl, client, `resources/read ${p.uri}`, true, null, performance.now() - t0);
      return ok(msg.id, { contents: [item] });
    }
    default: return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0, done = false;
    const finish = (err, val) => { if (done) return; done = true; err ? reject(err) : resolve(val); };
    req.on('data', (c) => {
      if (done) return;
      bytes += c.length;
      if (bytes > MAX_BODY_BYTES) {
        req.pause();
        finish(Object.assign(new Error('Payload too large'), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    req.on('error', (e) => finish(e));
    req.on('close', () => { if (!req.complete) finish(new Error('Request aborted')); });
  });
}

// http 요청 처리 (index.js 에서 /mcp 경로를 넘김)
export async function handleMcp(ctrl, req, res) {
  // 브라우저발 CSRF · DNS 리바인딩 방지 (Host 허용 목록 + 같은 출처 Origin)
  if (requestRejected(req)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(rpcError(null, -32000, 'Origin not allowed')));
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.method === 'GET') { res.writeHead(405, { Allow: 'POST' }); return res.end(); } // 서버 → 클라이언트 SSE 스트림은 제공하지 않음
  if (req.method === 'DELETE') { res.writeHead(204); return res.end(); }              // 세션 없음
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); return res.end(); }
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    res.writeHead(e.status || 400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(rpcError(null, -32000, e.message)));
  }
  let msg;
  try { msg = JSON.parse(body); } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(rpcError(null, -32700, 'Parse error')));
  }
  if (Array.isArray(msg) && msg.length === 0) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(rpcError(null, -32600, 'Invalid Request')));
  }
  const client = String(req.socket?.remoteAddress || 'local').replace(/^::ffff:/, '');
  const out = Array.isArray(msg)
    ? (await Promise.all(msg.map((m) => dispatch(ctrl, m, client)))).filter(Boolean)
    : await dispatch(ctrl, msg, client);
  if (out == null || (Array.isArray(out) && !out.length)) { res.writeHead(202); return res.end(); }
  const reqVer = String(req.headers?.['mcp-protocol-version'] || '');
  const protoVer = PROTOCOL_VERSIONS.includes(reqVer) ? reqVer : PROTOCOL_VERSIONS[0];
  res.writeHead(200, { 'Content-Type': 'application/json', 'MCP-Protocol-Version': protoVer });
  res.end(JSON.stringify(out));
}
