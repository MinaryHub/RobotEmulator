// 가벼운 코드 에디터: textarea + 하이라이트 오버레이 + 라인번호 + 실행 라인 표시
//  - 하이라이트·라인번호는 화면에 보이는 줄만 그린다 (수천 줄 파일에서도 입력이 밀리지 않게)
//  - 프로그램이 내용을 바꿀 때는 edit()/replaceText() 사용 → 브라우저 실행 취소(Ctrl+Z)가 그대로 이어짐
import { t } from './i18n.js';

const KW = {
  yaskawa: 'NOP END MOVJ MOVL MOVC MOVS IMOV TIMER DOUT PULSE WAIT DIN JUMP CALL RET PAUSE SET ADD SUB MUL DIV INC DEC IF JOB OT IN VJ V VR PL ON OFF T MSG TOOLON TOOLOFF SETE GETE CNVRT',
  kawasaki: 'PROGRAM END JMOVE LMOVE JAPPRO LAPPRO JDEPART LDEPART C1MOVE C2MOVE HOME DRAW TDRAW SPEED ACCURACY ALWAYS MM S SIGNAL PULSE SWAIT TWAIT WAIT IF THEN ELSE WHILE DO UNTIL FOR TO STEP CASE OF VALUE ANY CALL RETURN STOP HALT PAUSE PRINT TYPE POINT HERE TRANS SHIFT BY TOOL BASE NULL BREAK AND OR NOT SIG TRANS JOINTS REALS STRINGS',
  hyundai: 'MOVE P L C S A T DELAY DO DI WAIT WAITI IF THEN ELSEIF ELSE ENDIF FOR TO STEP NEXT WHILE ENDWHILE GOTO CALL END RETURN PRINT VAR AND OR NOT POSE SHIFT',
  abb: 'MODULE ENDMODULE PROC ENDPROC FUNC ENDFUNC TRAP ENDTRAP RETURN CONST PERS VAR LOCAL TASK IF THEN ELSEIF ELSE ENDIF WHILE DO ENDWHILE FOR FROM TO STEP ENDFOR TEST CASE DEFAULT ENDTEST GOTO MoveJ MoveL MoveC MoveAbsJ WaitTime WaitDI WaitDO WaitUntil SetDO Set Reset PulseDO TPWrite TPErase Stop Exit Incr Decr ConfJ ConfL AccSet VelSet Offs RelTool CRobT CJointT AND OR NOT XOR DIV MOD TRUE FALSE num bool string robtarget jointtarget tooldata wobjdata speeddata zonedata pos orient pose fine tool0 wobj0',
  doosan: 'DEF RETURN IF ELIF ELSE WHILE FOR IN RANGE BREAK CONTINUE PASS GLOBAL AND OR NOT IS NONE TRUE FALSE ON OFF POSJ POSX MOVEJ MOVEL MOVEC MOVEJX MOVESJ MOVESX AMOVEJ AMOVEL MWAIT WAIT TRANS SET_DIGITAL_OUTPUT GET_DIGITAL_INPUT WAIT_DIGITAL_INPUT SET_VELJ SET_ACCJ SET_VELX SET_ACCX TP_POPUP TP_LOG EXIT DR_BASE DR_TOOL',
  ur: 'DEF END IF ELIF ELSE WHILE RETURN BREAK CONTINUE HALT GLOBAL LOCAL AND OR XOR NOT TRUE FALSE PASS THREAD RUN JOIN KILL MOVEJ MOVEL MOVEP MOVEC SLEEP SYNC TEXTMSG POPUP SET_TCP SET_PAYLOAD POSE_TRANS POSE_ADD POSE_SUB POSE_INV GET_INVERSE_KIN GET_FORWARD_KIN GET_ACTUAL_TCP_POSE GET_ACTUAL_JOINT_POSITIONS SET_STANDARD_DIGITAL_OUT GET_STANDARD_DIGITAL_IN SET_CONFIGURABLE_DIGITAL_OUT GET_CONFIGURABLE_DIGITAL_IN SET_TOOL_DIGITAL_OUT GET_TOOL_DIGITAL_IN SOCKET_OPEN SOCKET_CLOSE SOCKET_SEND_STRING SOCKET_SEND_LINE SOCKET_READ_LINE',
  kuka: 'DEF END DEFFCT ENDFCT DEFDAT ENDDAT DECL GLOBAL PUBLIC INT REAL BOOL CHAR E6POS E6AXIS POS AXIS FRAME PTP LIN CIRC PTP_REL LIN_REL WAIT SEC FOR IF THEN ELSE ENDIF ENDFOR WHILE ENDWHILE REPEAT UNTIL LOOP ENDLOOP EXIT SWITCH CASE DEFAULT ENDSWITCH GOTO HALT RETURN TO STEP AND OR NOT EXOR TRUE FALSE PULSE BAS INI Vel PDAT CPDAT LDAT Tool Base C_PTP C_DIS C_VEL',
};
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// 줄 주석 기호
const COMMENT = { yaskawa: "'", kawasaki: ';', hyundai: "'", abb: '!', kuka: ';', doosan: '#', ur: '#' };
const OVERSCAN = 30;   // 보이는 범위 위아래로 더 그려 두는 줄 수 (스크롤 때마다 다시 그리지 않게)

export class CodeEditor {
  constructor(el) {
    this.el = el;
    el.classList.add('editor');
    // 편집기 안은 화면 번역 대상이 아니므로(코드 = 데이터) 버튼 문구는 여기서 직접 번역
    el.innerHTML = `<div class="ed-find hidden">
        <div class="ed-frow"><input type="text" class="ed-fq" placeholder="${t('찾기 (Enter: 다음, Shift+Enter: 이전)')}"><span class="ed-fc"></span><button type="button" class="ed-fp" title="${t('이전')}">▲</button><button type="button" class="ed-fn" title="${t('다음')}">▼</button><button type="button" class="ed-ft" title="${t('바꾸기 열기 / 닫기 (Ctrl+H)')}">⇄</button><button type="button" class="ed-fx" title="${t('닫기')}">✕</button></div>
        <div class="ed-frow ed-rrow hidden"><input type="text" class="ed-rq" placeholder="${t('바꿀 내용 (Enter: 바꾸고 다음)')}"><button type="button" class="ed-r1">${t('바꾸기')}</button><button type="button" class="ed-ra">${t('모두 바꾸기')}</button></div>
      </div>
      <div class="ed-goto hidden"><label>${t('줄 번호로 이동')} <input type="text" inputmode="numeric" class="ed-gq"></label><span class="ed-gmax"></span></div>
      <div class="ed-body"><div class="gutter"><div class="gl"></div></div><div class="code"><div class="exec-bar"></div><div class="err-bar"></div><pre class="fl" aria-hidden="true"></pre><pre class="hl" aria-hidden="true"></pre><textarea spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off"></textarea></div></div>`;
    const q = (s) => el.querySelector(s);
    this.findBar = q('.ed-find');
    this.findInput = q('.ed-fq');
    this.findCount = q('.ed-fc');
    this.replaceRow = q('.ed-rrow');
    this.replaceInput = q('.ed-rq');
    this.gotoBar = q('.ed-goto');
    this.gotoInput = q('.ed-gq');
    this.gutter = q('.gutter');
    this.gl = q('.gl');
    this.ta = q('textarea');
    this.hl = q('.hl');
    this.fl = q('.fl');
    this.execBar = q('.exec-bar');
    this.errBar = q('.err-bar');
    this.vendor = 'yaskawa';
    this.kw = new Set();
    this.bpLines = new Set();
    this.onGutterClick = () => {};
    this.onCursor = () => {};
    this.dirty = false;
    this.onChange = () => {};
    this._lines = [''];
    this._from = this._to = 0;     // 지금 그려져 있는 줄 범위 [from, to)
    this._matches = [];
    this._matchIdx = -1;
    this.execLine = null;
    this.errLine = null;
    this._metrics = null;
    this.ta.addEventListener('input', () => { this.dirty = true; this.render(); this.onChange(); this._emitCursor(); if (this.findOpen) this._updateFind(false); });
    this.ta.addEventListener('scroll', () => this.syncScroll());
    this.ta.addEventListener('keyup', () => this._emitCursor());
    this.ta.addEventListener('mouseup', () => this._emitCursor());
    this.ta.addEventListener('focus', () => this._emitCursor());
    // 크기 변화(탭 전환·패널 크기 조절·모바일 전환): 줄 높이를 다시 재고 보이는 범위를 다시 그림
    new ResizeObserver(() => { this._metrics = null; this._paint(true); }).observe(this.ta);
    // 라인 번호 클릭 → 브레이크포인트 토글
    this.gutter.addEventListener('click', (ev) => {
      const d = ev.target.closest('[data-ln]');
      if (d) this.onGutterClick(Number(d.dataset.ln));
    });
    this.ta.addEventListener('keydown', (e) => this._onKey(e));
    this.findInput.addEventListener('input', () => this._updateFind(true));
    this.findBar.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') { e.preventDefault(); this.closeFind(); }
      else if (e.key === 'Enter' && e.target === this.findInput) { e.preventDefault(); this._stepFind(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Enter' && e.target === this.replaceInput) { e.preventDefault(); this.replaceOne(); }
      else if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'KeyH') { e.preventDefault(); this._toggleReplace(); }
    });
    q('.ed-fn').onclick = () => this._stepFind(1);
    q('.ed-fp').onclick = () => this._stepFind(-1);
    q('.ed-fx').onclick = () => this.closeFind();
    q('.ed-ft').onclick = () => this._toggleReplace();
    q('.ed-r1').onclick = () => this.replaceOne();
    q('.ed-ra').onclick = () => this.replaceAll();
    this.gotoInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); this._closeGoto(); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        const n = parseInt(this.gotoInput.value, 10);
        this._closeGoto();
        if (n > 0) this.goToLine(n);
      }
    });
    this.gotoInput.addEventListener('blur', () => this.gotoBar.classList.add('hidden'));
  }

  // ---------------------------------------------------------------- 키 입력
  _onKey(e) {
    if (e.isComposing) return;   // 한글 조합 중
    const mod = e.ctrlKey || e.metaKey;
    const act = (fn) => { e.preventDefault(); fn(); };
    if (mod && !e.altKey) {
      if (e.code === 'KeyF') return act(() => this.openFind());
      if (e.code === 'KeyH') return act(() => this.openFind(true));
      if (e.code === 'KeyG') return act(() => this.openGoto());
      if (e.key === '/' || e.code === 'Slash') return act(() => this.toggleComment());
      return;
    }
    if (e.altKey && !mod && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const d = e.key === 'ArrowUp' ? -1 : 1;
      return act(() => (e.shiftKey ? this.duplicateLines(d) : this.moveLines(d)));
    }
    if (e.key === 'Escape' && this.findOpen) return act(() => this.closeFind());
    if (e.key === 'Tab' && !e.altKey) return act(() => (e.shiftKey ? this.indentLines(-1) : this._tab()));
    if (e.key === 'Enter' && !e.altKey) {
      const { selectionStart: s, selectionEnd: end } = this.ta;
      if (s !== end) return;
      const val = this.ta.value;
      const curLine = val.slice(val.lastIndexOf('\n', s - 1) + 1, s);
      const indent = curLine.match(/^[ \t]*/)[0];
      const extra = /:\s*$/.test(curLine) && (this.vendor === 'doosan' || this.vendor === 'ur') ? '  ' : '';
      if (indent || extra) act(() => this.edit(s, end, '\n' + indent + extra));
    }
  }

  // ---------------------------------------------------------------- 내용 바꾸기 (실행 취소 유지)
  // [start, end) 를 text 로 바꾸고 선택 영역을 [selStart, selEnd) 로 (생략: 넣은 글 바로 뒤)
  edit(start, end, text, selStart = start + text.length, selEnd = selStart) {
    const ta = this.ta;
    if (start !== end || text) {
      const want = ta.value.length - (end - start) + text.length;
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(start, end);
      let ok = false;
      // execCommand 만이 textarea 의 실행 취소 기록에 남는다. 숨겨진 화면이면 포커스를 받지 못하므로 직접 바꿈
      if (document.activeElement === ta) {
        try { ok = document.execCommand(text ? 'insertText' : 'delete', false, text || undefined); } catch {}
      }
      if (!ok || ta.value.length !== want) {
        if (!ok) ta.setRangeText(text, start, end, 'end');
        ta.dispatchEvent(new Event('input'));
      }
    }
    ta.setSelectionRange(selStart, selEnd);
    this._reveal();
    this._emitCursor();
  }
  // 전체 내용을 바꾸되 달라진 부분만 고침 (스크롤 위치 유지)
  replaceText(next, selStart = this.ta.selectionStart, selEnd = selStart) {
    const cur = this.ta.value;
    const st = this.ta.scrollTop, sl = this.ta.scrollLeft;
    let a = 0;
    const max = Math.min(cur.length, next.length);
    while (a < max && cur[a] === next[a]) a++;
    let b = 0;
    while (b < max - a && cur[cur.length - 1 - b] === next[next.length - 1 - b]) b++;
    const lim = (v) => Math.max(0, Math.min(next.length, v));
    this.edit(a, cur.length - b, next.slice(a, next.length - b), lim(selStart), lim(selEnd));
    this.ta.scrollTop = st; this.ta.scrollLeft = sl;
    this._reveal();
  }

  // 선택 영역이 걸친 줄들 { from, to(줄 끝, 줄바꿈 제외), s, e }
  _block() {
    const v = this.ta.value, s = this.ta.selectionStart, e = this.ta.selectionEnd;
    // 여러 줄 선택이 다음 줄 맨 앞에서 끝나면 그 줄은 빼고 셈
    const last = e > s && v[e - 1] === '\n' ? e - 1 : e;
    const from = v.lastIndexOf('\n', s - 1) + 1;
    const nl = v.indexOf('\n', last);
    return { v, s, e, from, to: nl === -1 ? v.length : nl };
  }
  // 줄마다 바꾼 결과를 적용: 선택이 없었으면 커서를 글자에 붙여 두고, 있었으면 바꾼 줄 전체를 선택
  _mapLines(fn) {
    const { v, s, e, from, to } = this._block();
    const lines = v.slice(from, to).split('\n');
    const next = fn(lines).join('\n');
    if (next === v.slice(from, to)) return;
    const col = s - from, shift = next.length - (to - from);
    const caret = from + Math.max(0, Math.min(next.length, col + shift));
    s === e ? this.edit(from, to, next, caret) : this.edit(from, to, next, from, from + next.length);
  }
  _tab() {
    const { selectionStart: s, selectionEnd: e, value } = this.ta;
    if (value.slice(s, e).includes('\n')) this.indentLines(1);
    else this.edit(s, e, '  ');
  }
  indentLines(d) {
    this._mapLines((lines) => lines.map((l) => (d > 0 ? (l ? `  ${l}` : l) : l.replace(/^(?: {1,2}|\t)/, ''))));
  }
  toggleComment() {
    const c = COMMENT[this.vendor];
    this._mapLines((lines) => {
      const body = lines.filter((l) => l.trim());
      if (!body.length) return lines;
      if (body.every((l) => l.trimStart().startsWith(c))) {
        return lines.map((l) => { const i = l.indexOf(c); return l.trim() ? l.slice(0, i) + l.slice(i + c.length).replace(/^ /, '') : l; });
      }
      const ind = Math.min(...body.map((l) => l.match(/^\s*/)[0].length));
      return lines.map((l) => (l.trim() ? `${l.slice(0, ind)}${c} ${l.slice(ind)}` : l));
    });
  }
  moveLines(d) {
    const { v, s, e, from, to } = this._block();
    const block = v.slice(from, to);
    if (d < 0) {
      if (from === 0) return;
      const pf = v.lastIndexOf('\n', from - 2) + 1, prev = v.slice(pf, from - 1), k = from - pf;
      this.edit(pf, to, `${block}\n${prev}`, s - k, Math.min(e, to) - k);
    } else {
      if (to === v.length) return;
      const nl = v.indexOf('\n', to + 1), ne = nl === -1 ? v.length : nl, next = v.slice(to + 1, ne), k = next.length + 1;
      this.edit(from, ne, `${next}\n${block}`, s + k, Math.min(e, to) + k);
    }
  }
  duplicateLines(d) {
    const { v, s, e, from, to } = this._block();
    const block = v.slice(from, to), k = d > 0 ? block.length + 1 : 0;
    this.edit(to, to, `\n${block}`, s + k, Math.min(e, to) + k);
  }

  insertAtCursor(s) {
    const { v, from, to } = this._block();
    this.edit(to, to, (v.slice(from, to).trim() ? '\n' : '') + s);
  }

  // ---------------------------------------------------------------- 찾기 · 바꾸기 · 줄 이동
  get findOpen() { return !this.findBar.classList.contains('hidden'); }
  openFind(replace = false) {
    this.findBar.classList.remove('hidden');
    if (replace) this.replaceRow.classList.remove('hidden');
    const sel = this.ta.value.slice(this.ta.selectionStart, this.ta.selectionEnd);
    if (sel && !sel.includes('\n') && sel.length <= 80) this.findInput.value = sel;
    this.findInput.focus();
    this.findInput.select();
    this._updateFind(true);
  }
  closeFind() {
    this.findBar.classList.add('hidden');
    this._matches = [];
    this._paintMatches();
    this.ta.focus();
  }
  _toggleReplace() {
    const on = !this.replaceRow.classList.toggle('hidden');
    (on ? this.replaceInput : this.findInput).focus();
  }
  _updateFind(jump) {
    const q = this.findInput.value;
    this._matches = [];
    this._matchIdx = -1;
    if (q) {
      const hay = this.ta.value.toLowerCase(), needle = q.toLowerCase();
      let i = 0;
      while ((i = hay.indexOf(needle, i)) !== -1) {
        this._matches.push(i);
        i += Math.max(1, needle.length);
      }
    }
    if (jump && this._matches.length) {
      const cur = this.ta.selectionStart;
      const idx = this._matches.findIndex((p) => p >= cur);
      this._selectMatch(idx < 0 ? 0 : idx);
    } else {
      this._renderFindCount();
      this._paintMatches();
    }
  }
  _stepFind(delta) {
    const n = this._matches.length;
    if (!n) { this._renderFindCount(); return; }
    this._selectMatch(this._matchIdx < 0 ? 0 : (this._matchIdx + delta + n) % n);
  }
  _selectMatch(idx) {
    this._matchIdx = idx;
    const start = this._matches[idx], len = this.findInput.value.length;
    this.ta.setSelectionRange(start, start + len);
    this._reveal();
    this._renderFindCount();
    this._paintMatches();
    this._emitCursor();
  }
  _renderFindCount() {
    this.findCount.textContent = !this.findInput.value ? '' : this._matches.length ? `${this._matchIdx + 1}/${this._matches.length}` : '0/0';
  }
  replaceOne() {
    const n = this._matches.length;
    if (!n) return;
    if (this._matchIdx < 0) { this._stepFind(1); return; }
    const at = this._matches[this._matchIdx], text = this.replaceInput.value;
    this.edit(at, at + this.findInput.value.length, text);
    this._updateFind(true);      // 바꾼 글 다음부터 찾음
    this.replaceInput.focus();
  }
  replaceAll() {
    const n = this._matches.length, len = this.findInput.value.length, text = this.replaceInput.value;
    if (!n) return;
    const v = this.ta.value, out = [];
    let i = 0;
    for (const m of this._matches) { out.push(v.slice(i, m), text); i = m + len; }
    this.replaceText(out.join('') + v.slice(i), this.ta.selectionStart);
    this._updateFind(false);
    this.findCount.textContent = t(`${n}개 바꿈`);
    this.replaceInput.focus();
  }
  openGoto() {
    this.gotoBar.classList.remove('hidden');
    this.el.querySelector('.ed-gmax').textContent = `1 – ${this._lines.length}`;
    this.gotoInput.value = String(this._caretLine());
    this.gotoInput.focus();
    this.gotoInput.select();
  }
  _closeGoto() { this.gotoBar.classList.add('hidden'); this.ta.focus({ preventScroll: true }); }
  // 줄 처음(들여쓰기 뒤)으로 커서를 옮기고 화면에 보이게
  goToLine(n, focus = true) {
    const line = Math.max(1, Math.min(this._lines.length, n));
    let at = 0;
    for (let i = 0; i < line - 1; i++) at += this._lines[i].length + 1;
    at += this._lines[line - 1].match(/^\s*/)[0].length;
    if (focus) this.ta.focus({ preventScroll: true });
    this.ta.setSelectionRange(at, at);
    this._scrollToLine(line);
    this._emitCursor();
  }

  // ---------------------------------------------------------------- 커서 · 스크롤
  _caretLine(pos = this.ta.selectionStart || 0) {
    const v = this.ta.value;
    let n = 1;
    for (let i = v.indexOf('\n'); i !== -1 && i < pos; i = v.indexOf('\n', i + 1)) n++;
    return n;
  }
  _emitCursor() {
    const pos = this.ta.selectionStart || 0;
    const nl = pos === 0 ? -1 : this.ta.value.lastIndexOf('\n', pos - 1);
    this.onCursor({ line: this._caretLine(pos), col: pos - nl });
  }
  _getMetrics() {
    if (!this._metrics) {
      const cs = getComputedStyle(this.ta);
      this._metrics = { lh: parseFloat(cs.lineHeight) || 19, pad: parseFloat(cs.paddingTop) || 8 };
    }
    return this._metrics;
  }
  _scrollToLine(line) {
    const { lh } = this._getMetrics(), y = (line - 1) * lh, ta = this.ta;
    if (y < ta.scrollTop || y > ta.scrollTop + ta.clientHeight - lh * 2) ta.scrollTop = Math.max(0, y - ta.clientHeight / 3);
    this.syncScroll();
  }
  _reveal() { this._scrollToLine(this._caretLine()); }

  setLanguage(vendor) { this.vendor = vendor; this.kw = new Set(KW[vendor].toUpperCase().split(/\s+/)); this.render(); }
  get text() { return this.ta.value; }
  set text(v) { this.ta.value = v; this.dirty = false; this.render(); this._emitCursor(); if (this.findOpen) this._updateFind(false); }

  // ---------------------------------------------------------------- 그리기
  render() {
    this._lines = this.ta.value.split('\n');
    this._paint(true);
  }
  // 보이는 줄만 그림. force 가 아니면 이미 그려 둔 범위 안에서는 위치만 옮김
  _paint(force = false) {
    const { lh, pad } = this._getMetrics();
    const n = this._lines.length, top = Math.max(0, Math.floor((this.ta.scrollTop - pad) / lh));
    const rows = Math.ceil((this.ta.clientHeight || 600) / lh) + 1;
    if (force || top < this._from || Math.min(n, top + rows) > this._to) {
      const from = this._from = Math.max(0, Math.min(n - 1, top) - OVERSCAN);
      const to = this._to = Math.min(n, top + rows + OVERSCAN);
      let g = '';
      const code = [];
      for (let i = from; i < to; i++) {
        g += `<div data-ln="${i + 1}"${this.bpLines.has(i + 1) ? ' class="bp"' : ''}>${i + 1}</div>`;
        code.push(this.highlight(this._lines[i]));
      }
      this.gl.innerHTML = g;
      this.hl.innerHTML = code.join('\n') + '\n ';
      this._paintMatches();
    }
    this._place();
  }
  // 찾은 곳 표시 (편집기에 포커스가 없으면 선택 영역이 보이지 않으므로 따로 칠함)
  _paintMatches() {
    if (!this._matches.length) { if (this.fl.firstChild) this.fl.textContent = ''; return; }
    let at = 0;
    for (let i = 0; i < this._from; i++) at += this._lines[i].length + 1;
    const text = this._lines.slice(this._from, this._to).join('\n'), end = at + text.length, len = this.findInput.value.length;
    let html = '', i = at;
    this._matches.forEach((m, k) => {
      if (m < i || m + len > end) return;
      html += `${esc(text.slice(i - at, m - at))}<mark${k === this._matchIdx ? ' class="cur"' : ''}>${esc(text.slice(m - at, m + len - at))}</mark>`;
      i = m + len;
    });
    this.fl.innerHTML = html;
  }
  _place() {
    const { lh } = this._getMetrics();
    const y = this._from * lh - this.ta.scrollTop, x = -this.ta.scrollLeft;
    this.hl.style.transform = this.fl.style.transform = `translate(${x}px, ${y}px)`;
    this.gl.style.transform = `translateY(${y}px)`;
    this.placeBar(this.execBar, this.execLine);
    this.placeBar(this.errBar, this.errLine);
  }

  highlight(line) {
    const v = this.vendor;
    // 주석 분리 (작은따옴표 문자열 및 이스케이프 처리)
    const cm = COMMENT[v];
    const hasSingleStr = v === 'doosan' || v === 'ur';
    let code = line, comment = '';
    let quote = null;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        if (ch === '\\' && i + 1 < line.length) { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || (hasSingleStr && ch === "'")) { quote = ch; continue; }
      if (line.startsWith(cm, i)) { code = line.slice(0, i); comment = line.slice(i); break; }
    }
    if (v === 'kawasaki' && /^\s*\.\w+/.test(code)) return `<span class="t-dir">${esc(code)}</span><span class="t-cm">${esc(comment)}</span>`;
    if (v === 'yaskawa' && /^\s*\/\/?\/?/.test(code) && code.trim().startsWith('/')) return `<span class="t-dir">${esc(code)}</span>`;
    if (v === 'kuka' && /^\s*&/.test(code)) return `<span class="t-dir">${esc(code)}</span>`;
    const re = hasSingleStr
      ? /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\$?[A-Za-z_#][\w#$%!]*)|(-?\b\d+\.?\d*(?:[eE][+-]?\d+)?\b)|([^"'\w$#]+)/g
      : /("(?:\\.|[^"\\])*")|(\$?[A-Za-z_#][\w#$%!]*)|(-?\b\d+\.?\d*(?:[eE][+-]?\d+)?\b)|([^"\w$#]+)/g;
    const out = code.replace(re, (m, str, id, num, other) => {
      if (str) return `<span class="t-str">${esc(str)}</span>`;
      if (id) {
        if (this.kw.has(id.toUpperCase())) return `<span class="t-kw">${esc(id)}</span>`;
        if (id.startsWith('$') || id.startsWith('#')) return `<span class="t-sys">${esc(id)}</span>`;
        return `<span class="t-id">${esc(id)}</span>`;
      }
      if (num) return `<span class="t-num">${esc(num)}</span>`;
      return esc(other);
    });
    return out + (comment ? `<span class="t-cm">${esc(comment)}</span>` : '');
  }

  syncScroll() { this._paint(); }

  placeBar(bar, line) {
    if (!line) { bar.style.display = 'none'; return; }
    const { lh, pad } = this._getMetrics();
    bar.style.display = 'block';
    bar.style.top = `${pad + (line - 1) * lh - this.ta.scrollTop}px`;
    bar.style.height = `${lh}px`;
  }

  setExecLine(line, scroll = true) {
    if (line === this.execLine) return;
    this.execLine = line;
    this.placeBar(this.execBar, line);
    if (line && scroll) this._scrollToLine(line);
  }
  setBreakpoints(lines) {
    const s = new Set(lines);
    if ([...s].join() === [...this.bpLines].join()) return;
    this.bpLines = s;
    for (const d of this.gl.children) d.classList.toggle('bp', s.has(Number(d.dataset.ln)));
  }

  setErrLine(line) {
    if (line === this.errLine) return;
    this.errLine = line;
    this.placeBar(this.errBar, line);
  }
}
