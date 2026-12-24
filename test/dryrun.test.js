// 사전 검증(server/dryrun.js) · 편집 중 컴파일 검사 · HIL 단계 시퀀스 · 비실시간 컨트롤러 테스트
//   node test/dryrun.test.js
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Controller, ROBOTS } from '../server/controller.js';
import { dryRun, lintProgram } from '../server/dryrun.js';
import { runScenario } from '../server/hil.js';
import { callTool } from '../server/ai/tools.js';
import { checkCollision } from '../shared/collision.js';

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log(`  ✔ ${name}`); } catch (e) { fail++; console.log(`  ✘ ${name}\n      ${e.stack ?? e}`); }
}
const make = (robot, files, opts = {}) => {
  const c = new Controller({ realtime: false });
  c.setRobot(robot);
  if (files) c.loadFiles(files, true);
  c.setMode(opts.mode ?? 'PLAY');
  return c;
};
const JBI = (body) => ({ 'T.JBI': `/JOB\n//NAME T\n//POS\n///NPOS 0,0,0,0,0,0\n//INST\nNOP\n${body}\nEND\n` });
const find = (r, kind) => r.issues.filter((x) => x.kind === kind);

console.log('■ 사전 검증');
await test('제조사 7종 예제: 문제 없음, 두 번 돌려도 같은 결과', async () => {
  for (const v of ['yaskawa', 'kawasaki', 'hyundai', 'abb', 'kuka', 'doosan', 'ur']) {
    const robot = ROBOTS.find((r) => r.vendor === v), c = make(robot.id);
    const a = await dryRun(c), b = await dryRun(c);
    assert.equal(a.outcome, 'done', v);
    assert.deepEqual([a.ok, a.errors, a.warnings], [true, 0, 0], `${v}: ${JSON.stringify(a.issues)}`);
    assert.ok(a.cycle.total > 1 && a.path.pts.length > 50, v);
    // 1·2·3축을 동시에 최고 속도로 돌려도 넘을 수 없는 값 (툴이 바뀌는 순간의 TCP 점프를 속도로 세면 넘음)
    const vmax = robot.maxSpeed.slice(0, 3).reduce((x, y) => x + y, 0) * (Math.PI / 180) * robot.reach;
    assert.ok(a.peakTcp.mmps > 100 && a.peakTcp.mmps < vmax, `${v}: 최고 TCP 속도 ${a.peakTcp.mmps} (한계 ${vmax.toFixed(0)})`);
    delete a.wallMs; delete b.wallMs;
    assert.deepEqual(a, b, v);
    c.close();
  }
});
await test('실제(실시간) 실행과 사이클 타임이 같다', async () => {
  const c = new Controller();
  try {
    c.setRobot('yaskawa-gp7'); c.setMode('PLAY'); c.setTimeScale(10);
    const d = await dryRun(c);
    c.setServo(true); await c.start();
    const until = Date.now() + 20000;
    while (Date.now() < until && !c.cycleStats.last) await new Promise((r) => setTimeout(r, 20));
    const real = c.cycleStats.last.total;
    assert.ok(Math.abs(real - d.cycle.total) < real * 0.03, `실행 ${real}s / 사전 검증 ${d.cycle.total}s`);
  } finally { c.close(); }
});
await test('화면의 로봇·I/O·파일·로그·변수는 바뀌지 않는다', async () => {
  const c = make('yaskawa-gp7');
  c.regs.set('B:0', 7); c.setDI(30, true);
  const before = JSON.stringify([c.snapshot(), [...c.files], [...c.regs], c.logs.length]);
  let events = 0;
  for (const ev of ['io', 'files', 'robot', 'log']) c.on(ev, () => events++);
  await dryRun(c, { files: JBI('DOUT OT#(40) ON\nSET B000 99'), main: 'T.JBI' });
  assert.equal(JSON.stringify([c.snapshot(), [...c.files], [...c.regs], c.logs.length]), before);
  assert.equal(events, 0);
});
await test('저장하지 않은 편집 내용으로 검증 + 컴파일 오류 줄', async () => {
  const c = make('yaskawa-gp7');
  const r = await dryRun(c, { files: JBI('MOVJ C99999 VJ=XX'), main: 'T.JBI' });
  assert.equal(r.outcome, 'compile'); assert.equal(r.ok, false);
  assert.equal(r.issues[0].kind, 'compile'); assert.equal(r.issues[0].file, 'T.JBI'); assert.equal(r.issues[0].line, 7);
});
await test('간섭: 멈추지 않고 모아서 줄 번호와 함께 보고', async () => {
  const c = make('doosan-m1013', null);
  const R = c.robot.reach;
  const p = (x, y, z) => `posx(${x.toFixed(0)}, ${y.toFixed(0)}, ${z}, 0, 180, 0)`;
  const prog = ['movej([0,0,90,0,90,0], vel=60, acc=100)', `movel(${p(R * 0.5, 0, 200)}, vel=500, acc=1000)`, `movel(${p(R * 0.5, 0, -40)}, vel=300, acc=1000)`, `movel(${p(R * 0.5, 0, 300)}, vel=300, acc=1000)`, 'tp_log("end")'].join('\n');
  const r = await dryRun(c, { files: { 'main.drl': prog }, main: 'main.drl' });
  const hits = find(r, 'collision');
  assert.ok(hits.some((x) => x.a === 'tool' && x.b === 'table' && x.line === 3), JSON.stringify(r.issues));
  assert.equal(r.outcome, 'done'); assert.equal(r.ok, false);
  assert.ok(r.prints.some((x) => x.includes('end')), '간섭 뒤에도 끝까지 진행');
  assert.ok(r.path.segs.some((s) => s[3] && s[2] === 3), '경로에 간섭 구간 표시');
  assert.equal(c.alarms.length, 0);
});
await test('도달 불가 · 특이점은 오류 줄에서 끝', async () => {
  const c = make('doosan-m1013');
  const r = await dryRun(c, { files: { 'main.drl': 'movej([0,0,90,0,90,0], vel=60, acc=100)\nmovel(posx(5000,0,300,0,180,0), vel=100, acc=100)' }, main: 'main.drl' });
  assert.equal(r.outcome, 'error');
  const a = find(r, 'alarm')[0];
  assert.equal(a.alarm, 'UNREACHABLE'); assert.equal(a.line, 2); assert.match(a.code, /^movel/);
  assert.doesNotMatch(a.msg, /^main\.drl/);
});
await test('안전 영역 진입 = 오류', async () => {
  const c = make('yaskawa-gp7');
  const s = (await dryRun(c)).path.pts;
  const mid = s[Math.floor(s.length / 2)];
  c.setZones([{ id: 'Z1', name: '금지', kind: 'safe', enabled: true, p: mid, size: [120, 120, 120] }]);
  const r = await dryRun(c);
  assert.equal(find(r, 'alarm')[0]?.alarm, 'SAFE_ZONE');
});
await test('끝나지 않는 반복: 상한까지 돌리고 주기를 추정', async () => {
  const c = make('doosan-m1013');
  const prog = 'while True:\n    movej([0,0,90,0,90,0], vel=60, acc=100)\n    for i in range(3):\n        wait(0.2)\n    movej([20,0,90,0,90,0], vel=60, acc=100)\n    wait(1.0)';
  const r = await dryRun(c, { files: { 'main.drl': prog }, main: 'main.drl', maxSimSec: 40 });
  assert.equal(r.outcome, 'limit'); assert.equal(r.ok, true); assert.equal(r.partial, true);
  assert.ok(Math.abs(r.simSec - 40) < 0.05);
  assert.ok(r.period.sec > 1.6 && r.period.sec < 4 && r.period.count >= 8, JSON.stringify(r.period));
  assert.ok(r.cycle.moves > 10 && r.cycle.lines.length > 2);
});
await test('오지 않는 외부 신호: 기다리는 줄을 알려 주고 끝', async () => {
  const c = make('yaskawa-gp7');
  const r = await dryRun(c, { files: JBI('DOUT OT#(40) ON\nWAIT IN#(77)=ON\nDOUT OT#(40) OFF'), main: 'T.JBI' });
  assert.equal(r.outcome, 'stalled'); assert.equal(r.ok, false);
  const s = find(r, 'stalled')[0];
  assert.equal(s.line, 8); assert.match(s.code, /WAIT IN#\(77\)/);
  assert.ok(r.wallMs < 5000);
});
await test('지금 켜져 있는 DI 를 그대로 사용', async () => {
  const c = make('yaskawa-gp7');
  c.setDI(77, true);
  const r = await dryRun(c, { files: JBI('WAIT IN#(77)=ON\nTIMER T=0.50'), main: 'T.JBI' });
  assert.equal(r.outcome, 'done');
});
await test('PAUSE 는 재시작했다고 보고 계속', async () => {
  const c = make('yaskawa-gp7');
  const r = await dryRun(c, { files: JBI('TIMER T=0.20\nPAUSE\nTIMER T=0.30'), main: 'T.JBI' });
  assert.equal(r.outcome, 'done'); assert.equal(find(r, 'pause')[0].line, 8);
  assert.ok(Math.abs(r.cycle.total - 0.5) < 0.1);
});
await test('소켓 통신은 실제로 접속하지 않음 (DRL · URScript)', async () => {
  let conns = 0;
  const srv = net.createServer((s) => { conns++; s.destroy(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try {
    for (const [robot, file, text] of [
      ['doosan-m1013', 'main.drl', `wait(0.1)\ns = client_socket_open("127.0.0.1", ${port})\nwait(1)`],
      ['doosan-m1013', 'main.drl', 'wait(0.1)\ns = server_socket_open(20007)\nwait(1)'],
      ['ur-ur5e', 'main.script', `def p():\n  sleep(0.1)\n  socket_open("127.0.0.1", ${port})\n  sleep(1)\nend\n`],
    ]) {
      const r = await dryRun(make(robot), { files: { [file]: text }, main: file });
      assert.equal(r.outcome, 'network', `${robot}: ${JSON.stringify(r.issues)}`);
      assert.equal(r.errors, 0);
      assert.ok(find(r, 'network')[0].line >= 2);
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(conns, 0);
  } finally { srv.close(); }
});
await test('빈손으로 닫힌 그리퍼 경고', async () => {
  const c = make('yaskawa-gp7');
  const g = c.gripperIO.close;
  const r = await dryRun(c, { files: JBI(`DOUT OT#(${g}) ON\nTIMER T=0.60`), main: 'T.JBI' });
  assert.equal(find(r, 'nograsp')[0].line, 7);
});
await test('자동 운전 조건: TEACH 속도 제한 없이 계산', async () => {
  const c = make('yaskawa-gp7', null, { mode: 'TEACH' });
  c.setOverride(50);
  const now = await dryRun(c, { path: false }), auto = await dryRun(c, { auto: true, path: false });
  assert.equal(now.conditions.teachLimit, true); assert.equal(auto.conditions.teachLimit, false);
  assert.ok(auto.cycle.total < now.cycle.total * 0.7, `${auto.cycle.total} / ${now.cycle.total}`);
  assert.equal(now.path, undefined); assert.equal(c.mode, 'TEACH'); assert.equal(c.override, 50);
});
await test('실행 중에도 검증 가능, 동시에 두 번은 거부', async () => {
  const c = make('yaskawa-gp7');
  c.setServo(true); await c.start();
  for (let i = 0; i < 300; i++) await c.stepVirtual();
  const j = [...c.joints], st = c.vm.status;
  const [a, b] = await Promise.allSettled([dryRun(c), dryRun(c)]);
  assert.equal(a.value.outcome, 'done'); assert.match(b.reason.message, /이미 실행 중/);
  assert.deepEqual(c.joints, j); assert.equal(c.vm.status, st);
  assert.equal((await dryRun(c)).outcome, 'done', '끝나면 다시 가능');
});
await test('편집 중 컴파일 검사: 저장하지 않고 오류 줄만', () => {
  const c = make('yaskawa-gp7');
  assert.equal(lintProgram(c).ok, true);
  const bad = lintProgram(c, { files: JBI('MOVX ???'), main: 'T.JBI' });
  assert.equal(bad.error.line, 7); assert.equal(c.compileError, null); assert.equal(c.files.has('T.JBI'), false);
  assert.equal(lintProgram(c).ok, true, '모래상자를 다시 써도 이전 검사 내용이 남지 않음');
  c.setRobot('ur-ur5e');
  assert.equal(lintProgram(c).ok, true, '로봇을 바꾸면 새 언어로 검사');
});
await test('MCP 도구 check_program', async () => {
  const c = make('yaskawa-gp7');
  const r = JSON.parse((await callTool(c, 'check_program', {})).text);
  assert.equal(r.outcome, 'done'); assert.equal(r.path, undefined); assert.ok(r.cycle.total > 1);
});
await test('probe: 가까운 거리는 빠른 배제 없이 정확한 값', () => {
  const c = make('ur-ur5e');
  const run = (probe) => checkCollision(c.robot, c.joints, c.gripper, c.scene, c.objects, { obstacles: c.cell.obstacles(), probe });
  const seen = [];
  const a = run(null), b = run((x, y, d) => seen.push(d));
  assert.equal(a.hit, b.hit); assert.ok(seen.length > 5); assert.ok(Math.min(...seen) >= a.minDist - 1e-9);
});

console.log('■ 이벤트 루프');
await test('이미 참인 조건을 반복해 기다려도 서버가 멈추지 않는다', async () => {
  const c = new Controller();
  try {
    c.setRobot('doosan-m1013');
    c.loadFiles({ 'a.drl': 'while True:\n    wait_digital_input(5, OFF)\n' }, true);
    c.setMode('PLAY'); c.setServo(true); await c.start();
    let ticks = 0;
    const iv = setInterval(() => ticks++, 10);
    await new Promise((r) => setTimeout(r, 400));
    clearInterval(iv);
    assert.ok(ticks >= 10, `타이머 ${ticks}회`);
    c.stopProgram();
    assert.equal(c.vm.status, 'aborted');
  } finally { c.close(); }
});

console.log('■ HIL 단계 시퀀스');
await test('같은 시나리오는 항상 같은 사이클 타임', async () => {
  const sc = { cases: [1, 2, 3].map((i) => ({ name: `r${i}`, robot: 'yaskawa-gp7', mode: 'PLAY', expect: { status: 'done', alarms: 0 } })) };
  const r = await runScenario(sc);
  assert.equal(r.ok, true, JSON.stringify(r.cases));
  assert.equal(new Set(r.cases.map((x) => x.stats.cycleSec)).size, 1);
});
await test('예제 시나리오 통과 (examples/scenarios)', async () => {
  const f = path.join(path.dirname(fileURLToPath(import.meta.url)), '../examples/scenarios/plc-handshake.json');
  const r = await runScenario(f);
  assert.equal(r.ok, true, JSON.stringify(r.cases, null, 1));
  assert.ok(Math.abs(r.cases[0].stats.measures[0].sec - 1.5) < 0.1);
});
await test('실패한 단계의 번호·이유를 알려 준다', async () => {
  const base = { robot: 'yaskawa-gp7', mode: 'PLAY', files: JBI('WAIT IN#(20)=ON\nTIMER T=2.00\nDOUT OT#(20) ON') };
  const r = await runScenario({ cases: [
    { ...base, name: 'timeout', steps: [{ set: { di: { 20: true } } }, { name: '응답', waitFor: { do: { 20: true } }, timeout: 1 }] },
    { ...base, name: 'measure', steps: [{ set: { di: { 20: true } } }, { mark: 'm' }, { waitFor: { do: { 20: true } } }, { measure: 'm', max: 1 }] },
    { ...base, name: 'badkey', steps: [{ waitfor: {} }] },
    { ...base, name: 'fault', steps: [{ inject: 'servoTrip' }, { expect: { alarmCode: 'SERVO_TRIP', servo: true } }] },
  ] });
  const err = r.cases.map((x) => x.errors.join());
  assert.equal(r.failed, 4);
  assert.match(err[0], /steps\[1\] 응답: 1s 안에.*DO20/); assert.match(err[1], /steps\[3\].*최대 1s/);
  assert.match(err[2], /steps\[0\].*waitfor/); assert.match(err[3], /steps\[1\]: servo 기대=true/);
});
await test('compileError 기대: 컴파일되면 실패', async () => {
  const r = await runScenario({ cases: [
    { name: 'a', robot: 'yaskawa-gp7', files: JBI('XXXX'), expect: { compileError: true } },
    { name: 'b', robot: 'yaskawa-gp7', files: JBI('TIMER T=0.1'), expect: { compileError: true } }] });
  assert.deepEqual(r.cases.map((x) => x.ok), [true, false]);
});

console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
process.exit(fail ? 1 : 0);
