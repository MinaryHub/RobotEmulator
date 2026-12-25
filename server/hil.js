// Headless HIL (Hardware-in-the-Loop / CI) 시나리오 러너 · CLI 인자 파서 · JUnit XML 리포터
//  사용 예:
//    node server/index.js --scenario scenarios/pick_test.json --junit report.xml
//  시나리오 JSON 형식:
//    { name, cases: [{ name, robot, gripper, cell, mode, servo, collisionMode, files, main, di, ai, regs, run, steps, timeoutSec, expect }] }
//  steps(순서 있는 시험: 입력 → 응답 대기 → 확인 → 고장 주입 → 시간 측정)는 runSteps 참고. 예: examples/scenarios/
import fs from 'node:fs';
import path from 'node:path';
import { Controller } from './controller.js';
import { importBackup } from './backup.js';

export function parseCliArgs(argv = []) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`옵션 값이 필요합니다: ${a}`);
      return argv[++i];
    };
    switch (a) {
      case '--port': out.port = Number(next()); break;
      case '--host': out.host = next(); break;
      case '--config': out.config = next(); break;
      case '--data-dir': out.dataDir = next(); break;
      case '--scenario': out.scenario = next(); break;
      case '--junit': out.junit = next(); break;
      case '--token': out.token = next(); break;
      case '--readonly-token': out.readOnlyToken = next(); break;
      case '--headless': out.headless = true; break;
      case '--no-update': out.noUpdate = true; break;
      case '--no-ai': out.noAi = true; break;
      case '--no-autosave': out.noAutosave = true; break;
      case '--air-gapped': out.airGapped = true; break;
      default: break;
    }
  }
  return out;
}

const xmlEsc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function toJUnitXml(report) {
  const casesXml = report.cases.map((tc) => {
    const time = (tc.durationMs / 1000).toFixed(3);
    if (tc.ok) return `    <testcase name="${xmlEsc(tc.name)}" classname="${xmlEsc(report.name)}" time="${time}"/>`;
    const msg = tc.errors.join('; ');
    return `    <testcase name="${xmlEsc(tc.name)}" classname="${xmlEsc(report.name)}" time="${time}">\n      <failure message="${xmlEsc(msg)}">${xmlEsc(tc.errors.join('\n'))}</failure>\n    </testcase>`;
  }).join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites tests="${report.total}" failures="${report.failed}" time="${(report.durationMs / 1000).toFixed(3)}">`,
    `  <testsuite name="${xmlEsc(report.name)}" tests="${report.total}" failures="${report.failed}" time="${(report.durationMs / 1000).toFixed(3)}">`,
    casesXml,
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}

const DT = 0.01;   // 한 스텝의 시뮬레이션 시간 (실시간 실행의 서브스텝 상한과 같음)
const ENDED = ['done', 'error', 'aborted'];

// 기대값 비교 → 어긋난 항목 설명 목록 (빈 배열 = 모두 일치). 케이스 끝의 expect 와 steps 의 expect 가 함께 사용
function mismatches(ctrl, exp = {}) {
  const out = [];
  if (exp.status !== undefined && ctrl.vm?.status !== exp.status) out.push(`vm.status 기대=${exp.status}, 실제=${ctrl.vm?.status}`);
  if (exp.alarms !== undefined && ctrl.alarms.length !== exp.alarms) {
    out.push(`alarms 개수 기대=${exp.alarms}, 실제=${ctrl.alarms.length} (${ctrl.alarms.map((a) => a.code).join(',')})`);
  }
  if (exp.alarmCode !== undefined && !ctrl.alarms.some((a) => a.code === exp.alarmCode || String(a.vendorCode) === String(exp.alarmCode))) {
    out.push(`알람 ${exp.alarmCode} 기대, 실제=${ctrl.alarms.map((a) => a.code).join(',') || '없음'}`);
  }
  for (const [name, get] of [['do', (n) => ctrl.getDO(n)], ['di', (n) => ctrl.getDI(n)]]) {
    for (const [k, v] of Object.entries(exp[name] || {})) {
      const got = get(Number(k));
      if (got !== !!v) out.push(`${name.toUpperCase()}${k} 기대=${!!v}, 실제=${got}`);
    }
  }
  for (const [k, v] of Object.entries(exp.ao || {})) {
    const got = ctrl.getAO(Number(k));
    if (Math.abs(got - Number(v)) > (exp.tol ?? 0.05)) out.push(`AO${k} 기대=${v}, 실제=${got}`);
  }
  for (const [k, v] of Object.entries(exp.regs || {})) {
    const got = ctrl.regs.get(k);
    if (typeof v === 'number' ? !(Math.abs(Number(got) - v) <= (exp.tol ?? 1e-3)) : got !== v) out.push(`reg[${k}] 기대=${v}, 실제=${got}`);
  }
  if (exp.holding !== undefined) {
    const holding = !!ctrl.grip?.holding;
    if (holding !== !!exp.holding) out.push(`holding 기대=${!!exp.holding}, 실제=${holding}`);
  }
  if (exp.held !== undefined && ctrl.held !== !!exp.held) out.push(`held 기대=${!!exp.held}, 실제=${ctrl.held}`);
  if (exp.servo !== undefined && ctrl.servo !== !!exp.servo) out.push(`servo 기대=${!!exp.servo}, 실제=${ctrl.servo}`);
  return out;
}

function applyInputs(ctrl, src = {}) {
  for (const [k, v] of Object.entries(src.di || {})) ctrl.setDI(Number(k), !!v);
  for (const [k, v] of Object.entries(src.ai || {})) ctrl.setAI(Number(k), Number(v));
  for (const [k, v] of Object.entries(src.regs || {})) ctrl.regs.set(k, v);
}

const STEP_KEYS = ['set', 'wait', 'waitFor', 'expect', 'fault', 'inject', 'cmd', 'mark', 'measure'];

// steps: 위에서부터 차례로 실행. 시간 단위는 초(시뮬레이션 시간), timeout 기본 10 s
//   { set: { di:{5:true}, ai:{1:3.2}, regs:{…} } }            입력을 바꿈
//   { wait: 0.5 }                                             시간이 흐르기를 기다림
//   { waitFor: { do:{9:true}, status:'done', … }, timeout: 5 } 조건이 맞을 때까지 (expect 와 같은 항목). 시간 초과 = 실패
//   { expect: { … } }                                         지금 상태를 확인
//   { fault: { gripperFail:true, … } | null }                 고장 주입 / 해제
//   { inject: 'servoTrip' | 'motionStop' | 알람코드 }          순간 고장
//   { cmd: 'start'|'stop'|'hold'|'resume'|'servoOn'|'servoOff'|'resetAlarms'|'estop'|'estopRelease' }
//   { mark: '이름' }                                           시각 기록
//   { measure: '이름', min?, max? }                            기록한 시각부터 걸린 시간 확인
async function runSteps(ctrl, steps, errors, measures) {
  const marks = { start: ctrl.simMs };
  // HOLD 중에는 simMs 가 멈추므로 기다린 시간은 스텝 수로 잰다 (멈춘 채 영원히 기다리지 않게)
  const waitUntil = async (pred, sec) => {
    for (let t = 0; ; t += DT) {
      if (pred()) return true;
      if (t >= sec - 1e-9) return false;
      await ctrl.stepVirtual(DT);
    }
  };
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i] || {};
    const kinds = STEP_KEYS.filter((k) => k in s);
    const where = `steps[${i}]${s.name ? ` ${s.name}` : ''}`;
    if (kinds.length !== 1) { errors.push(`${where}: ${STEP_KEYS.join('/')} 중 하나만 있어야 합니다 (${Object.keys(s).join(', ') || '비어 있음'})`); return; }
    switch (kinds[0]) {
      case 'set': applyInputs(ctrl, s.set); await ctrl.stepVirtual(DT); break;
      case 'wait': await waitUntil(() => false, Math.max(0, Number(s.wait) || 0)); break;
      case 'waitFor': {
        const sec = Number(s.timeout) > 0 ? Number(s.timeout) : 10;
        if (!(await waitUntil(() => !mismatches(ctrl, s.waitFor).length, sec))) { errors.push(`${where}: ${sec}s 안에 조건이 맞지 않음 — ${mismatches(ctrl, s.waitFor).join('; ')}`); return; }
        break;
      }
      case 'expect': { const bad = mismatches(ctrl, s.expect); if (bad.length) { errors.push(`${where}: ${bad.join('; ')}`); return; } break; }
      case 'fault': if (s.fault) ctrl.setFaults(s.fault); else ctrl.clearFaults(); break;
      case 'inject': ctrl.injectFaultAction(s.inject, s.msg); break;
      case 'cmd': {
        let ok = true;
        if (s.cmd === 'start') ok = await ctrl.start();
        else if (s.cmd === 'stop') ctrl.stopProgram();
        else if (s.cmd === 'hold') ctrl.hold();
        else if (s.cmd === 'resume') ok = ctrl.resume();
        else if (s.cmd === 'servoOn') ok = ctrl.setServo(true);
        else if (s.cmd === 'servoOff') ctrl.setServo(false);
        else if (s.cmd === 'resetAlarms') ctrl.resetAlarms();
        else if (s.cmd === 'estop') ctrl.setEstop(true, 'ext');
        else if (s.cmd === 'estopRelease') ctrl.setEstop(false, 'ext');
        else { errors.push(`${where}: 알 수 없는 명령 '${s.cmd}'`); return; }
        if (ok === false) { errors.push(`${where}: 명령 '${s.cmd}' 거부됨 (${ctrl.lastReject?.reason || 'unknown'})`); return; }
        await ctrl.stepVirtual(DT);
        break;
      }
      case 'mark': marks[s.mark] = ctrl.simMs; break;
      case 'measure': {
        if (!(s.measure in marks)) { errors.push(`${where}: mark '${s.measure}' 이(가) 없습니다`); return; }
        const sec = +((ctrl.simMs - marks[s.measure]) / 1000).toFixed(3);
        measures.push({ name: s.name || s.measure, sec });
        if (s.max !== undefined && sec > s.max) errors.push(`${where}: ${s.measure} 부터 ${sec}s > 최대 ${s.max}s`);
        if (s.min !== undefined && sec < s.min) errors.push(`${where}: ${s.measure} 부터 ${sec}s < 최소 ${s.min}s`);
        break;
      }
    }
  }
}

async function runCase(tc, baseDir) {
  const t0 = performance.now();
  const errors = [], measures = [];
  // 실시간 타이머 없이 시뮬레이션 시간만 진행 → PC 속도·부하와 관계없이 매번 같은 결과
  const ctrl = new Controller({ realtime: false });
  try {
    if (tc.robot) ctrl.setRobot(tc.robot);
    if (tc.gripper) ctrl.setGripper(tc.gripper);
    if (tc.collisionMode) ctrl.setCollisionMode(tc.collisionMode);
    if (tc.mode) ctrl.setMode(tc.mode);
    if (tc.override !== undefined) ctrl.setOverride(tc.override);
    if (typeof tc.cell === 'string') ctrl.cell.applyPreset(tc.cell);
    else if (tc.cell && typeof tc.cell === 'object') ctrl.cell.setLayout(tc.cell);
    if (tc.backupZip) {
      const zp = path.resolve(baseDir || process.cwd(), tc.backupZip);
      const imp = importBackup(fs.readFileSync(zp), { vendor: tc.vendor || null });
      ctrl.loadFiles(imp.files, true);
    } else if (tc.files && typeof tc.files === 'object') {
      ctrl.loadFiles(tc.files, true);
    }
    if (tc.main) ctrl.setMain(tc.main);
    applyInputs(ctrl, tc);
    if (tc.servo !== false) ctrl.setServo(true);

    const steps = Array.isArray(tc.steps) ? tc.steps : null;
    if (tc.expect?.compileError === true) {
      if (!ctrl.compileError) errors.push('컴파일 오류를 기대했지만 컴파일됨');
    } else if (ctrl.compileError) {
      errors.push(`컴파일 오류: ${ctrl.compileError.msg} (${ctrl.compileError.file}:${ctrl.compileError.line})`);
    } else {
      // steps 안에 start 명령이 있으면 시작 시점은 시나리오가 정함
      const manualStart = steps?.some((s) => s?.cmd === 'start');
      let started = tc.run !== false && !manualStart;
      if (started && !(await ctrl.start())) { started = false; errors.push(`프로그램 시작 실패 (${ctrl.lastReject?.reason || 'unknown'})`); }
      if (steps && !errors.length) await runSteps(ctrl, steps, errors, measures);
      if (started && !errors.length) {
        const timeoutSec = Number(tc.timeoutSec) > 0 ? Number(tc.timeoutSec) : 30;
        // steps 가 있으면 시나리오가 끝낸 시점의 상태를 확인하고, 없으면 프로그램이 끝날 때까지 진행
        const maxSteps = steps && tc.timeoutSec === undefined ? 0 : Math.ceil(timeoutSec / DT);
        for (let i = 0; i < maxSteps && !(ENDED.includes(ctrl.vm?.status) && !ctrl.vm._finishing); i++) await ctrl.stepVirtual(DT);
      }
    }

    const exp = tc.expect || {};
    errors.push(...mismatches(ctrl, exp));
    if (exp.maxCycleSec !== undefined) {
      const cyc = ctrl.cycleStats?.last?.total ?? (ctrl.simMs / 1000);
      if (cyc > exp.maxCycleSec) errors.push(`사이클 타임 초과: ${cyc.toFixed(3)}s > ${exp.maxCycleSec}s`);
    }
    return {
      name: tc.name || 'unnamed',
      ok: errors.length === 0,
      durationMs: performance.now() - t0,
      errors,
      stats: { status: ctrl.vm?.status ?? 'idle', alarms: ctrl.alarms.length, simSec: +(ctrl.simMs / 1000).toFixed(3), cycleSec: ctrl.cycleStats?.last?.total ?? null, ...(measures.length ? { measures } : {}) },
    };
  } catch (e) {
    errors.push(`예외: ${e.message}`);
    return { name: tc.name || 'unnamed', ok: false, durationMs: performance.now() - t0, errors, stats: {} };
  } finally {
    ctrl.close();
  }
}

export async function runScenario(scenarioOrPath, { baseDir = null } = {}) {
  let sc = scenarioOrPath;
  let dir = baseDir;
  if (typeof scenarioOrPath === 'string') {
    const abs = path.resolve(scenarioOrPath);
    dir = dir || path.dirname(abs);
    sc = JSON.parse(fs.readFileSync(abs, 'utf8'));
  }
  const t0 = performance.now();
  const casesList = Array.isArray(sc.cases) ? sc.cases : [sc];
  const results = [];
  for (const tc of casesList) results.push(await runCase(tc, dir));
  const failed = results.filter((r) => !r.ok).length;
  return {
    ok: failed === 0,
    name: sc.name || 'HIL Scenario',
    total: results.length,
    passed: results.length - failed,
    failed,
    durationMs: performance.now() - t0,
    cases: results,
  };
}
