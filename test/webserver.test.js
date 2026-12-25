// 웹 서버 테스트: 정적 파일(압축·304·경로 보호), 느린 화면 상태 복구, 사전 검증·문법 검사 명령, 토큰
//   node test/webserver.test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createStaticHandler, pickEncoding } from '../server/static.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ✔ ${name}`); } catch (e) { fail++; console.log(`  ✘ ${name}\n      ${e.stack ?? e}`); }
}
// 자동 압축 해제가 없는 원본 요청
const get = (port, url, headers = {}, method = 'GET') => new Promise((res, rej) => {
  const r = http.request({ host: '127.0.0.1', port, path: url, headers, method }, (m) => {
    const parts = []; m.on('data', (d) => parts.push(d)); m.on('end', () => res({ status: m.statusCode, headers: m.headers, body: Buffer.concat(parts) }));
  });
  r.on('error', rej); r.end();
});
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

console.log('■ 정적 파일');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'emu-static-'));
fs.mkdirSync(path.join(tmp, 'pub'));
const big = 'const x = 1; // 한글\n'.repeat(500);
fs.writeFileSync(path.join(tmp, 'pub', 'a.js'), big);
fs.writeFileSync(path.join(tmp, 'pub', 'small.js'), 'let a;');
fs.writeFileSync(path.join(tmp, 'pub', 'p.png'), Buffer.alloc(5000, 1));
fs.writeFileSync(path.join(tmp, 'secret.txt'), 'secret');
const h = createStaticHandler([['/', path.join(tmp, 'pub/')]]);
const srv = http.createServer((q, s) => h(q, s));
const port = await listen(srv);
await test('br · gzip 압축, 풀면 원본과 같음', async () => {
  const br = await get(port, '/a.js', { 'accept-encoding': 'gzip, deflate, br' });
  assert.equal(br.headers['content-encoding'], 'br'); assert.equal(zlib.brotliDecompressSync(br.body).toString(), big);
  assert.ok(br.body.length < big.length / 5); assert.equal(Number(br.headers['content-length']), br.body.length);
  const gz = await get(port, '/a.js', { 'accept-encoding': 'gzip' });
  assert.equal(zlib.gunzipSync(gz.body).toString(), big);
  const raw = await get(port, '/a.js');
  assert.equal(raw.headers['content-encoding'], undefined); assert.equal(raw.body.toString(), big); assert.match(raw.headers.vary, /Accept-Encoding/);
  assert.equal(pickEncoding('br;q=0, gzip;q=0.5'), 'gzip'); assert.equal(pickEncoding('identity'), null);
});
await test('작은 파일·이미지는 압축하지 않음', async () => {
  for (const f of ['/small.js', '/p.png']) assert.equal((await get(port, f, { 'accept-encoding': 'br' })).headers['content-encoding'], undefined);
});
await test('바뀌지 않으면 304, 바뀌면 새 내용', async () => {
  const a = await get(port, '/a.js', { 'accept-encoding': 'br' });
  const again = await get(port, '/a.js', { 'accept-encoding': 'br', 'if-none-match': a.headers.etag });
  assert.equal(again.status, 304); assert.equal(again.body.length, 0);
  fs.writeFileSync(path.join(tmp, 'pub', 'a.js'), `${big}// v2`);
  const b = await get(port, '/a.js', { 'accept-encoding': 'br', 'if-none-match': a.headers.etag });
  assert.equal(b.status, 200); assert.match(zlib.brotliDecompressSync(b.body).toString(), /v2$/);
});
await test('HEAD · 405 · 404 · 폴더 밖 접근 차단', async () => {
  const hd = await get(port, '/a.js', {}, 'HEAD'); assert.equal(hd.status, 200); assert.equal(hd.body.length, 0);
  assert.equal((await get(port, '/a.js', {}, 'POST')).status, 405);
  assert.equal((await get(port, '/none.js')).status, 404);
  for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/x/../../secret.txt', '/%00']) { const r = await get(port, p); assert.ok(r.status >= 400 && !r.body.includes('secret'), `${p} → ${r.status}`); }
});
srv.close();
fs.rmSync(tmp, { recursive: true, force: true });

console.log('■ 실제 서버');
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => res(p)); }); });
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emu-web-'));
const web = await freePort();
const off = Object.fromEntries(['modbus', 'yaskawaHse', 'ethernetIp', 'cclinkIeBasic', 'opcua', 'abbRws', 'kukaVarProxy'].map((k) => [k, { enabled: false }]));
const cfg = path.join(dataDir, 'config.json');
fs.writeFileSync(cfg, JSON.stringify({ httpPort: web, dataDir, robot: 'yaskawa-gp7', update: { enabled: false }, protocols: off }));
const child = spawn(process.execPath, [path.join(ROOT, 'server/index.js'), '--config', cfg, '--headless', '--no-update'], { cwd: ROOT, env: { ...process.env, ROBOT_EMU_TOKEN: 'full', ROBOT_EMU_READONLY_TOKEN: 'view' }, stdio: 'ignore' });
const cmd = async (o, token = 'full') => { const r = await fetch(`http://127.0.0.1:${web}/api/cmd?token=${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) }); return { status: r.status, ...(await r.json()) }; };
const open = (token) => new Promise((res, rej) => { const w = new WebSocket(`ws://127.0.0.1:${web}/ws?token=${token}`); w.msgs = []; w.on('message', (d) => w.msgs.push(JSON.parse(d))); w.on('open', () => res(w)); w.on('error', rej); });
const until = async (f, ms = 8000) => { const t = Date.now(); for (;;) { try { const v = await f(); if (v) return v; } catch {} if (Date.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 30)); } };
try {
  assert.ok(await until(async () => (await fetch(`http://127.0.0.1:${web}/`)).status), '서버 시작');
  await test('dryRun · lint 명령, 실행 중인 상태는 그대로', async () => {
    const r = await cmd({ cmd: 'dryRun', auto: true });
    assert.equal(r.dry.outcome, 'done'); assert.ok(r.dry.path.pts.length > 10);
    const bad = await cmd({ cmd: 'lint', files: { 'X.JBI': 'BAD LINE' }, main: 'X.JBI' });
    assert.ok(bad.lint.error); assert.ok(!('X.JBI' in (await cmd({ cmd: 'getFiles' })).files.files));
    assert.match((await cmd({ cmd: 'lint', files: 'x' })).error, /files/);
  });
  await test('읽기 전용 토큰: 문법 검사는 되고 사전 검증은 거부', async () => {
    assert.equal((await cmd({ cmd: 'lint' }, 'view')).lint.ok, true);
    assert.ok((await cmd({ cmd: 'dryRun' }, 'view')).error);
  });
  await test('느린 화면: 밀린 동안 한 번 바뀐 설정(안전 영역)도 나중에 전달됨', async () => {
    const w = await open('full');
    assert.ok(await until(() => w.msgs.some((m) => m.type === 'init')));
    w._socket.pause();                       // 받는 쪽이 멈춤 → 서버 전송 대기가 쌓임
    await cmd({ cmd: 'servo', on: true }); await cmd({ cmd: 'mode', mode: 'PLAY' });
    // 큰 파일을 저장할 때마다 파일 목록이 이 화면으로 전송됨 → 전송 대기 한도(2MB)를 넘김
    // (운영체제 소켓 버퍼가 몇 MB 를 먼저 받아 주므로 넉넉히)
    for (let i = 0; i < 12; i++) await cmd({ cmd: 'saveFile', name: 'BIG.JBI', text: `' ${String(i % 10).repeat(2500000)}` });
    const z = await cmd({ cmd: 'zones', list: [{ id: 'ZX', name: 'ZX', kind: 'safe', enabled: true, p: [5000, 0, 0], size: [10, 10, 10] }] });
    assert.equal(z.zones?.[0]?.id, 'ZX', JSON.stringify(z));
    for (let i = 0; i < 10; i++) { await cmd({ cmd: 'setDO', n: 60, v: i % 2 === 0 }); await new Promise((r) => setTimeout(r, 40)); }   // 건너뛰는 동안 상태 전송이 여러 번 지나감
    const n = w.msgs.length;
    w._socket.resume();
    const ok = await until(async () => { await cmd({ cmd: 'setDO', n: 61, v: Math.random() > 0.5 }); return w.msgs.slice(n).some((m) => m.type === 'state' && JSON.stringify(m.state.zones ?? '').includes('ZX')); });
    assert.ok(ok, '건너뛴 안전 영역 설정이 전달되지 않음');
    w.close();
  });
} finally { child.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); }

console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
process.exit(fail ? 1 : 0);
