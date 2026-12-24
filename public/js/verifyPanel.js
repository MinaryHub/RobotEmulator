// 사전 검증 패널: 로봇을 움직이지 않고 프로그램을 끝까지 미리 돌린 결과 (server/dryrun.js)
//  - 저장하지 않은 편집 내용으로 검증한다. 문제 줄을 누르면 편집기의 그 줄로 이동하고 3D 경로에서 그 구간을 강조한다
import { escHtml } from './ioLabels.js';

const $ = (s) => document.querySelector(s);
const ICON = { error: '✖', warn: '⚠', info: 'ℹ' };
const s2 = (v) => v.toFixed(2);

// 부위 이름 (간섭 쌍의 a: 로봇 쪽). 셀 장치 id·링크 이름은 그대로 둠
const PART = { tool: '그리퍼', held: '파지한 공작물', table: '테이블', floor: '바닥', base: '로봇 베이스' };
const part = (id) => PART[id] ?? id;

// 서버가 보낸 문장(알람·컴파일 오류 내용)은 로그와 같은 데이터이므로 번역하지 않고 뒤에 붙임
const detail = (x) => (['compile', 'alarm', 'ignored'].includes(x.kind) ? x.msg : '');
function message(x) {
  switch (x.kind) {
    case 'compile': return '컴파일 오류';
    case 'noprogram': return '실행할 프로그램이 없습니다';
    case 'start': return `시작할 수 없음: ${x.msg}`;
    case 'collision': return `간섭: ${part(x.a)} ↔ ${part(x.b)}`;
    case 'alarm': return `알람 [${x.alarm}]`;
    case 'clearance': return `간격이 좁음: ${part(x.a)} ↔ ${part(x.b)} ${x.mm} mm`;
    case 'limit': return `관절 한계에 가까움: ${x.axis}축 여유 ${x.deg}°`;
    case 'nograsp': return '그리퍼를 닫았지만 잡은 공작물이 없음';
    case 'stalled': return `신호를 ${x.sec}초 넘게 기다림 — 외부에서 바꿔 줘야 하는 신호이면 정상`;
    case 'pause': return '프로그램이 일시정지함 — 다시 시작했다고 보고 계속';
    case 'network': return '소켓 통신은 검증하지 않음 — 이 줄까지만 확인';
    case 'ignored': return '실행하지 않는 명령';
    default: return x.msg || x.kind;
  }
}

function headline(d) {
  if (d.outcome === 'compile') return '컴파일 오류로 검증하지 못했습니다';
  const n = d.errors ? `오류 ${d.errors}건${d.warnings ? ` · 경고 ${d.warnings}건` : ''}` : d.warnings ? `오류 없음 · 경고 ${d.warnings}건` : '문제 없음';
  const tail = {
    done: '끝까지 실행됨', limit: `반복 프로그램 — ${Math.round(d.simSec)}초까지 확인`, error: '알람으로 중단됨', stalled: '신호 대기에서 멈춤',
    network: '소켓 통신 앞까지 확인', paused: '일시정지가 반복되어 중단', wall: `계산이 오래 걸려 ${Math.round(d.simSec)}초까지만 확인`,
  }[d.outcome];
  return { n, tail };
}

export function initVerifyPanel({ request, view, getSource, goTo, showTab, showToast }) {
  const out = $('#verifyOut'), btn = $('#btnVerify'), again = $('#vfRun'), auto = $('#vfAuto'), chkPath = $('#vfPath');
  let result = null, stale = false, busy = false;
  const load = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  auto.checked = load('verifyAuto', '0') === '1';
  chkPath.checked = load('verifyPath', '1') === '1';

  async function verify() {
    if (busy) return;
    busy = true;
    btn.disabled = again.disabled = true;
    showTab();
    out.innerHTML = '<div class="vf-empty">검증 중…</div>';
    try {
      const { dry } = await request('dryRun', { ...getSource(), auto: auto.checked }, 40000);
      result = dry; stale = false;
      render();
    } catch (e) {
      result = null;
      out.innerHTML = `<div class="vf-empty">검증하지 못했습니다: ${escHtml(e.message)}</div>`;
      showToast(`<b>검증하지 못했습니다</b> — ${escHtml(e.message)}`);
    } finally {
      busy = false;
      btn.disabled = again.disabled = false;
      drawPath();
    }
  }

  function drawPath(sel) { view.setPreviewPath(result && chkPath.checked ? result.path : null, sel); }

  function render() {
    const d = result;
    if (!d) return;
    const h = headline(d);
    const cls = d.errors ? 'bad' : d.warnings || d.outcome === 'stalled' ? 'warn' : 'ok';
    const row = (x) => `<tr class="${x.severity}" ${x.line ? `data-f="${escHtml(x.file)}" data-l="${x.line}" tabindex="0"` : ''}><td class="ic">${ICON[x.severity]}</td><td><span>${escHtml(message(x))}</span>${detail(x) ? ` <span data-no-i18n>${escHtml(detail(x))}</span>` : ''}${x.count > 1 ? ` <i data-no-i18n>×${x.count}</i>` : ''}</td><td class="at" data-no-i18n>${x.line ? `${escHtml(x.file)}:${x.line}` : ''}</td><td class="src" data-no-i18n>${escHtml(x.code || '')}</td><td class="tm" data-no-i18n>${x.kind === 'compile' ? '' : `${s2(x.t)}s`}</td></tr>`;
    const c = d.cycle, pct = (v) => (c.total > 0 ? (100 * v) / c.total : 0);
    const cond = d.conditions;
    const link = (x, label) => (x?.line ? `<a href="#" data-f="${escHtml(x.file)}" data-l="${x.line}" data-no-i18n>${escHtml(label ?? `${x.file}:${x.line}`)}</a>` : '');
    const facts = [];
    if (c) {
      if (d.period) facts.push(['반복 주기', `<b data-no-i18n>${s2(d.period.sec)} s</b> ${link(d.period)}`]);
      else facts.push([d.partial ? '여기까지 걸린 시간' : '사이클 타임', `<b data-no-i18n>${s2(c.total)} s</b>`]);
      facts.push(['', `<span class="cyc-bar"><i class="m" style="width:${pct(c.motion)}%"></i><i class="w" style="width:${pct(c.wait)}%"></i><i class="l" style="width:${pct(c.logic)}%"></i></span><span class="cyc-legend"><span><b style="background:#3d8bfd"></b>모션 ${s2(c.motion)}s</span><span><b style="background:#f0a020"></b>대기 ${s2(c.wait)}s</span><span><b style="background:#8c96a3"></b>기타 ${s2(c.logic)}s</span></span>`]);
    }
    if (cond) facts.push(['조건', `<span data-no-i18n>${escHtml(cond.mode)} · OV ${cond.override}%</span>${cond.teachLimit ? ' <span class="vf-note">TEACH 속도 제한 (250 mm/s) 적용</span>' : ''}${cond.faults ? ' <span class="vf-note">고장 주입 중</span>' : ''}`]);
    if (d.clearance?.[0]) { const x = d.clearance[0]; facts.push(['가장 좁은 간격', `<b data-no-i18n>${x.mm} mm</b> <span>${escHtml(part(x.a))}</span> ↔ <span>${escHtml(part(x.b))}</span> ${link(x)}`]); }
    if (d.limits?.[0]) { const x = d.limits[0]; facts.push(['관절 한계 여유', `<b data-no-i18n>${x.deg}°</b> <span>${x.axis}축</span> ${link(x)}`]); }
    if (d.peakTcp) facts.push(['최고 TCP 속도', `<b data-no-i18n>${d.peakTcp.mmps} mm/s</b> ${link(d.peakTcp)}`]);
    const top = (c?.lines || []).slice(0, 5).map((l) => `<tr data-f="${escHtml(l.file ?? '')}" data-l="${l.line ?? ''}" tabindex="0"><td>${escHtml(l.file ?? '')}:${l.line ?? ''}</td><td>${l.count}×</td><td>${s2(l.time)}s</td></tr>`).join('');
    out.innerHTML = `
      <div class="vf-head ${cls}"><b>${h.n ?? h}</b>${h.tail ? `<span>${h.tail}</span>` : ''}<span class="vf-stale${stale ? '' : ' hidden'}">편집한 내용이 있습니다 — 다시 검증하세요</span></div>
      <div class="vf-body">
        <div class="vf-issues">${d.issues.length ? `<table>${d.issues.map(row).join('')}</table>` : '<div class="vf-empty">간섭·도달 불가·관절 한계 문제가 없습니다.</div>'}</div>
        ${facts.length ? `<div class="vf-side"><dl>${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>${top ? `<div class="vf-top"><span>시간이 많이 걸린 줄</span><table data-no-i18n>${top}</table></div>` : ''}</div>` : ''}
      </div>`;
  }

  const jump = (el) => {
    const r = el?.closest?.('[data-l]');
    if (!r?.dataset.l) return false;
    out.querySelectorAll('tr.sel').forEach((x) => x.classList.remove('sel'));
    if (r.tagName === 'TR') r.classList.add('sel');
    goTo(r.dataset.f, Number(r.dataset.l));
    drawPath({ file: r.dataset.f, line: Number(r.dataset.l) });
    return true;
  };
  out.addEventListener('click', (e) => { if (jump(e.target)) e.preventDefault(); });
  out.addEventListener('keydown', (e) => { if (e.key === 'Enter' && jump(e.target)) e.preventDefault(); });
  btn.onclick = again.onclick = verify;
  auto.onchange = () => { save('verifyAuto', auto.checked ? '1' : '0'); if (result) verify(); };
  chkPath.onchange = () => { save('verifyPath', chkPath.checked ? '1' : '0'); drawPath(); };
  $('#btnClearLog').addEventListener('click', () => { if ($('#ftabs button.active')?.dataset.p === 'pVerify') clear(); });
  function clear() {
    result = null; stale = false;
    out.innerHTML = EMPTY;
    drawPath();
  }
  const EMPTY = '<div class="vf-empty">로봇을 움직이지 않고 프로그램을 끝까지 미리 돌려 간섭 · 도달 불가 · 관절 한계 · 사이클 타임을 확인합니다. 저장하지 않은 편집 내용도 그대로 검증합니다.</div>';
  clear();

  return {
    verify, clear,
    // 편집·저장으로 내용이 달라짐: 결과는 남겨 두되 오래된 결과임을 알림
    markStale() { if (result && !stale) { stale = true; out.querySelector('.vf-stale')?.classList.remove('hidden'); } },
  };
}
