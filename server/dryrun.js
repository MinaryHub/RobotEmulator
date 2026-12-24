// 사전 검증(드라이런): 로봇을 움직이지 않고 프로그램을 끝까지 미리 돌려 문제를 찾는다.
//
//  - 현재 컨트롤러 상태(로봇·그리퍼·셀·좌표계·변수·I/O)를 복제한 '모래상자' 컨트롤러에서 실행한다.
//    화면의 로봇, 실제 I/O, 통신 모듈, 저장된 파일은 바뀌지 않는다.
//  - 실시간 타이머 없이 시뮬레이션 시간만 진행하므로 10여 초짜리 사이클도 1초 안에 끝나고, 할 때마다 결과가 같다.
//  - 간섭이 나도 멈추지 않고 끝까지 진행해 문제를 한 번에 모아 준다 (실제 운전은 간섭 체크 '정지' 설정이면 첫 간섭에서 멈춤).
//  - 프로그램의 소켓 통신(DRL·URScript)은 실행하지 않고 그 줄에서 검증을 끝낸다.
//
//  결과 형식은 dryRun() 의 return 참고. 문구는 화면(public/js/verifyPanel.js)이 kind 별로 만든다.
import { Controller } from './controller.js';
import { serializeState, applyState } from './project.js';
import { fkTcp } from '../shared/kinematics.js';
import { PROBE_NEAR } from '../shared/collision.js';

const DT = 0.01;                 // 한 스텝의 시뮬레이션 시간 (실시간 서브스텝 상한과 같음)
export const SIM_LIMIT_S = 300;  // 기본 상한: 끝나지 않는 반복 프로그램은 여기까지만
const SIM_LIMIT_MAX_S = 3600;
const WALL_LIMIT_MS = 20000;     // 실제 시간 상한
const STALL_S = 30;              // 아무 움직임 없이 신호만 기다린 시간이 이만큼이면 '외부 신호 대기' 로 끝냄
const MAX_PAUSES = 20;
const PATH_STEP_MM = 3, PATH_MAX = 6000;
const CLEAR_WARN_MM = 5;         // 이보다 가까우면 경고
const LIMIT_WARN_DEG = 3;

const json = (o) => JSON.parse(JSON.stringify(o));
const r1 = (v) => Math.round(v * 10) / 10;
const s3 = (ms) => Math.round(ms) / 1000;

// 현재 컨트롤러를 복제한 비실시간 컨트롤러. files/main 을 주면 저장하지 않은 편집 내용으로 바꿔 넣는다.
//  auto: true → 자동 운전 조건 (PLAY 모드, 오버라이드 100%) — TEACH 의 250 mm/s 제한 없이 사이클 타임을 본다
export function cloneController(src, { files = null, main = null, auto = false } = {}) {
  const sb = new Controller({ realtime: false, sandbox: true });
  sb.assets = src.assets;
  sb.uiLang = src.uiLang;
  const p = serializeState(src, 'dryrun');
  p.vendors = { [src.vendor]: { ...p.vendors[src.vendor], exampleSig: null } };   // 예제를 다시 만들지 않고 지금 내용 그대로
  p.sysio = null;               // 시스템 I/O(외부 시작·정지 신호)는 끔
  p.breakpoints = [];
  p.settings.timeScale = 1;
  applyState(sb, json(p));
  for (const k of ['do', 'di']) sb.io[k] = [...src.io[k]];
  sb.faults = json(src.faults);
  sb.toolOverride = src.toolOverride ? json(src.toolOverride) : null;
  sb.base = src.base ? json(src.base) : null;
  const busy = src.vm?.status === 'running' || src.vm?.status === 'paused';
  sb.joints = [...((busy && src.startJoints) || src.joints)];
  if (!sb.autoResetScene) {     // 공작물을 되돌리지 않는 설정이면 지금 놓인 자리에서 시작
    sb.objects = src.objects.map((o) => ({ ...o, pose: { p: [...o.pose.p], R: o.pose.R.map((r) => [...r]) } }));
    sb.cell.rt = structuredClone(src.cell.rt);
    sb.grip = { pos: src.grip.pos, closed: src.grip.closed, holding: sb.objects.find((o) => o.id === src.grip.holding?.id) ?? null };
  }
  if (auto) { sb.setMode('PLAY'); sb.setOverride(100); }
  // 레이아웃·신호 이름이 모두 준비된 뒤 최종 컴파일
  sb.files = new Map();
  sb.main = null;
  const all = { ...Object.fromEntries(src.files), ...(files || {}) };
  const m = main ?? src.main;
  if (m && m in all) sb.main = m;
  sb.loadFiles(all);
  return sb;
}

// 컴파일만 해 본다 (편집 중 오류 표시). 반환: { ok, error: {msg,file,line}|null, warnings: [{msg,file,line}] }
//  같은 로봇·셀이면 모래상자를 다시 쓰므로 입력할 때마다 호출해도 가볍다
const lintCache = new WeakMap();
export function lintProgram(src, { files = null, main = null } = {}) {
  const key = `${src.robot.id}|${src.gripper.id}|${src.cell.rev}|${src.uiLang}|${JSON.stringify(src.ioNames)}`;
  let c = lintCache.get(src);
  if (c?.key !== key) {
    c = { key, sb: cloneController(src) };
    lintCache.set(src, c);
  }
  const { sb } = c;
  const all = { ...Object.fromEntries(src.files), ...(files || {}) };
  sb.files = new Map();
  sb.main = (main ?? src.main) in all ? (main ?? src.main) : null;
  sb.ioNames = json(src.ioNames);
  sb.regs = new Map(src.regs);
  sb.loadFiles(all);
  const prog = sb.program;
  return {
    ok: !sb.compileError, main: sb.main, error: sb.compileError,
    warnings: (prog?.warnings || []).slice(0, 50).map((w) => ({ msg: w.msg, file: w.file, line: w.line })),
  };
}

const running = new WeakSet();   // 컨트롤러마다 한 번에 하나

// opts: { files?, main?, auto?, maxSimSec?, path? }
export async function dryRun(src, opts = {}) {
  if (running.has(src)) throw new Error('사전 검증이 이미 실행 중입니다');
  running.add(src);
  let sb = null;
  try {
    sb = cloneController(src, opts);
    return await simulate(sb, opts);
  } finally {
    running.delete(src);
    sb?.close();
  }
}

async function simulate(sb, { maxSimSec, path: wantPath = true } = {}) {
  const wall0 = performance.now();
  const limitMs = Math.max(1, Math.min(SIM_LIMIT_MAX_S, Number(maxSimSec) || SIM_LIMIT_S)) * 1000;
  const lineText = (file, line) => (sb.files.get(file)?.split('\n')[line - 1] ?? '').trim().slice(0, 160);
  const issues = [];
  // 같은 종류·같은 줄은 하나로 묶고 횟수만 셈
  const issue = (severity, kind, at, extra = {}) => {
    const key = `${kind}|${at?.file}|${at?.line}|${extra.a ?? ''}|${extra.b ?? ''}`;
    const old = issues.find((x) => x._k === key);
    if (old) { old.count++; return old; }
    const it = { _k: key, severity, kind, file: at?.file ?? null, line: at?.line ?? null, code: at?.line ? lineText(at.file, at.line) : '', t: s3(sb.simMs - t0), count: 1, ...extra };
    issues.push(it);
    return it;
  };
  let t0 = sb.simMs;
  const conditions = {
    mode: sb.mode, override: sb.override, blend: sb.blendEnabled, accelScale: sb.accelScale, payload: sb.payload?.mass ?? 0,
    teachLimit: sb.mode === 'TEACH' && !!sb.safety.teachSpeedLimit,
    collisionMode: sb.collisionMode,
    faults: !!(sb.faults.gripperFail || sb.faults.conveyorStall || sb.faults.feederJam || Object.keys(sb.faults.sensorStuck || {}).length),
  };
  const finish = (outcome, more = {}) => {
    const errors = issues.filter((x) => x.severity === 'error').length;
    const warnings = issues.filter((x) => x.severity === 'warn').length;
    return {
      ok: errors === 0 && (outcome === 'done' || outcome === 'limit'), outcome, main: sb.main, robotId: sb.robot.id,
      errors, warnings, simSec: s3(sb.simMs - t0), wallMs: Math.round(performance.now() - wall0), conditions,
      issues: issues.map(({ _k, ...x }) => x), ...more,
    };
  };
  if (sb.compileError) {
    issue('error', 'compile', sb.compileError, { msg: sb.compileError.msg });
    return finish('compile');
  }
  if (!sb.vm) { issue('error', 'noprogram', null); return finish('compile'); }
  for (const w of (sb.program.warnings || []).slice(0, 30)) issue('info', 'ignored', w, { msg: w.msg });

  // 간섭은 '경고만' 으로 바꿔 끝까지 진행하면서 쌍마다 기록 (꺼 둔 경우에도 검사)
  sb.collisionMode = 'warn';
  sb.setServo(true);
  const clear = new Map();       // 'a|b' → 최소 여유
  let at = null;                 // 지금 스텝에서 실행 중이던 줄
  sb.clearanceProbe = (a, b, d) => {
    if (d >= PROBE_NEAR || a === 'held') return;   // 파지한 공작물은 집고 놓을 때 받침면에 닿는 것이 정상 (파고들면 간섭으로 잡힘)
    const k = `${a}|${b}`, c = clear.get(k);
    if (!c || d < c.mm) clear.set(k, { a, b, mm: d, file: at?.file ?? null, line: at?.line ?? null, t: s3(sb.simMs - t0) });
  };
  sb.on('grasp', (g) => { if (!g.ok && sb.vm?.status === 'running') issue('warn', 'nograsp', sb.vm.current); });

  if (!(await sb.start())) { issue('error', 'start', null, { msg: sb.lastReject?.reason ?? '' }); return finish('error'); }
  t0 = sb.simMs;
  const cur = sb.cycleStats.current;   // 알람으로 끝나면 통계가 비워지므로 참조를 잡아 둠
  const prints = [];
  sb.on('log', (e) => { if (e.src === 'program' && prints.length < 50 && !/^사이클 타임/.test(e.msg)) prints.push(e.msg); });

  const limits = sb.robot.limits, margin = limits.map(() => ({ deg: Infinity }));
  const pts = [], segs = [];     // TCP 경로 점과 줄 번호 구간 [시작 점 번호, 파일, 줄, 간섭 여부]
  let stepMm = PATH_STEP_MM, last = null, lastJ = null, peakTcp = null;
  const visits = new Map();      // 줄마다 처음·마지막 실행 시각과 횟수 (반복 프로그램의 주기 추정)
  let seenLine = null, stall0 = 0, pauses = 0, outcome = 'done';

  const pushPoint = (p, hit, force) => {
    if (!wantPath) return;
    const s = segs[segs.length - 1];
    const newSeg = !s || s[1] !== at?.file || s[2] !== at?.line || s[3] !== hit;
    if (!newSeg && !force && last && Math.hypot(p[0] - last[0], p[1] - last[1], p[2] - last[2]) < stepMm) return;
    if (newSeg) segs.push([Math.max(0, pts.length - 1), at?.file ?? null, at?.line ?? null, hit]);
    last = p;
    pts.push(p.map(r1));
    if (pts.length > PATH_MAX) {   // 점이 너무 많으면 절반으로 솎고 간격을 넓힘
      const keep = pts.filter((_, i) => i % 2 === 0);
      for (const x of segs) x[0] = Math.floor(x[0] / 2);
      pts.length = 0; pts.push(...keep); stepMm *= 2;
    }
  };
  const mark = () => {
    const c = sb.vm.current, k = c ? `${c.file}:${c.line}` : null;
    if (k === seenLine) return;
    seenLine = k;
    if (!k) return;
    const v = visits.get(k);
    if (v) { v.last = sb.simMs; v.n++; } else visits.set(k, { first: sb.simMs, last: sb.simMs, n: 1, file: c.file, line: c.line });
  };

  at = sb.vm.current;
  mark();
  pushPoint(fkTcp(sb.robot, sb.joints, sb.tool, null).p, false, true);
  for (;;) {
    const st = sb.vm.status;
    if (st !== 'running' && !sb.vm._finishing) break;
    if (sb.simMs - t0 >= limitMs) { outcome = 'limit'; break; }
    if (performance.now() - wall0 > WALL_LIMIT_MS) { outcome = 'wall'; break; }
    at = sb.vm.current;
    const hit0 = sb.collision.hit;
    await stepAndSample(hit0);
    if (sb.held) {               // PAUSE·HALT·Stop: 작업자가 다시 시작했다고 보고 계속
      issue('info', 'pause', sb.vm.current);
      if (++pauses > MAX_PAUSES) { outcome = 'paused'; break; }
      sb.resume();
    }
    mark();
    // 신호 대기에서 멈춤: 로봇이 서 있고, 끝나지 않는 조건 대기 중
    const waiting = sb.motionIdle && sb._waiters.some((w) => w.pred && w.until === Infinity && w.owner === sb.vm) && !sb.vm._finishing;
    if (!waiting || at?.line !== sb.vm.current?.line) stall0 = sb.simMs;
    else if (sb.simMs - stall0 > STALL_S * 1000) { outcome = 'stalled'; issue('warn', 'stalled', sb.vm.current, { sec: STALL_S }); break; }
  }

  async function stepAndSample(wasHit) {
    const moved = sb._step(DT);
    if (moved) {
      const j = sb.joints;
      if (!lastJ || j.some((v, i) => v !== lastJ[i])) {
        for (let i = 0; i < 6; i++) {
          const m = Math.min(j[i] - limits[i][0], limits[i][1] - j[i]);
          if (m < margin[i].deg) margin[i] = { deg: m, value: j[i], file: at?.file ?? null, line: at?.line ?? null };
        }
        const tool = sb.tool, p = fkTcp(sb.robot, j, tool, null).p;
        if (lastJ) {
          // 직전 자세도 같은 툴로 계산 — 프로그램이 툴을 바꾸는 순간 TCP 가 건너뛴 거리를 속도로 세지 않게
          const prevP = fkTcp(sb.robot, lastJ, tool, null).p;
          const v = Math.hypot(p[0] - prevP[0], p[1] - prevP[1], p[2] - prevP[2]) / DT;
          if (!peakTcp || v > peakTcp.mmps) peakTcp = { mmps: v, file: at?.file ?? null, line: at?.line ?? null };
        }
        lastJ = j;
        pushPoint(p, sb.collision.hit, false);
      }
      if (sb.collision.hit) {
        for (const c of sb.collision.pairs) {
          if (wasHit && issues.some((x) => x.kind === 'collision' && x.a === c.a && x.b === c.b && x._live)) continue;
          issue('error', 'collision', at, { a: c.a, b: c.b })._live = true;
        }
      } else if (wasHit) for (const x of issues) delete x._live;
    }
    await new Promise((r) => setImmediate(r));
  }

  // ---------------------------------------------------------------- 정리
  const vm = sb.vm;
  if (outcome === 'done' && vm.status !== 'done') {
    const a = sb.alarms[sb.alarms.length - 1];
    if (a?.code === 'SANDBOX_NET') { outcome = 'network'; issue('info', 'network', vm.current); }
    else { outcome = 'error'; issue('error', 'alarm', vm.current, { alarm: a?.code ?? vm.status, msg: String(a?.msg ?? '').replace(/^\S*:\d+ /, '') }); }
  }
  for (const x of issues) delete x._live;
  const near = [...clear.values()].filter((c) => c.mm >= 0).sort((a, b) => a.mm - b.mm);
  for (const c of near) if (c.mm < CLEAR_WARN_MM) issue('warn', 'clearance', c, { a: c.a, b: c.b, mm: r1(c.mm) });
  const tight = margin.map((m, i) => ({ axis: i + 1, ...m })).filter((m) => m.deg < 10).sort((a, b) => a.deg - b.deg);
  for (const m of tight) if (m.deg < LIMIT_WARN_DEG) issue('warn', 'limit', m, { axis: m.axis, deg: r1(m.deg) });

  // 사이클 타임: 끝까지 돌았으면 실제 통계, 중간에 끊겼으면 그때까지의 부분 통계
  const cyc = sb.cycleStats.last;
  const stat = cyc ? { total: cyc.total, motion: cyc.motion, wait: cyc.wait, logic: cyc.logic, moves: cyc.moves, lines: cyc.lines } : cur && partial(cur);
  // 끝나지 않는 반복 프로그램: 되풀이된 줄 가운데 간격이 가장 긴 것 = 바깥 반복의 주기
  let period = null;
  if (outcome === 'limit') {
    for (const v of visits.values()) {
      if (v.n < 3) continue;
      const sec = (v.last - v.first) / (v.n - 1) / 1000;
      if (!period || sec > period.sec + 1e-9) period = { sec, count: v.n - 1, file: v.file, line: v.line };
    }
    if (period) period.sec = s3(period.sec * 1000);
  }
  const sev = { error: 0, warn: 1, info: 2 };
  issues.sort((a, b) => sev[a.severity] - sev[b.severity] || a.t - b.t);
  return finish(outcome, {
    cycle: stat, partial: !cyc, period,
    clearance: near.slice(0, 5).map((c) => ({ ...c, mm: r1(c.mm) })),
    limits: tight.slice(0, 3).map((m) => ({ axis: m.axis, deg: r1(m.deg), value: r1(m.value), file: m.file, line: m.line })),
    peakTcp: peakTcp && { ...peakTcp, mmps: Math.round(peakTcp.mmps) },
    holding: sb.grip?.holding?.id ?? null,
    objects: sb.objects.map((o) => ({ id: o.id, p: o.pose.p.map(r1) })),
    prints,
    ...(wantPath ? { path: { pts, segs } } : {}),
  });
}

function partial(st) {
  const total = st.motion + st.wait + st.logic;
  const lines = [...st.lines.values()].sort((a, b) => b.time - a.time).slice(0, 15).map((l) => ({ ...l, time: s3(l.time) }));
  return { total: s3(total), motion: s3(st.motion), wait: s3(st.wait), logic: s3(st.logic), moves: st.moves, lines };
}
