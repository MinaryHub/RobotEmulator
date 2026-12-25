// 정적 파일 제공: ETag 재검증(304) + 압축(br/gzip) + 압축 결과 메모리 캐시
//  - Cache-Control: no-cache → 브라우저가 매번 확인하지만 바뀌지 않았으면 본문 없이 304 (업데이트는 바로 반영)
//  - 압축은 파일이 바뀔 때 한 번만 (비동기 — 로봇 제어 주기를 막지 않음)
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.glb': 'model/gltf-binary' };
const COMPRESS = new Set(['.html', '.js', '.css', '.json', '.svg', '.wasm']);
const MIN_BYTES = 1024;                  // 이보다 작으면 압축 이득이 없음
const CACHE_MAX_BYTES = 48 * 1024 * 1024;
const brotli = promisify(zlib.brotliCompress), gzip = promisify(zlib.gzip);
const ENC = {
  br: (b) => brotli(b, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: b.length } }),
  gzip: (b) => gzip(b, { level: 6 }),
};

// Accept-Encoding 에서 쓸 압축 선택 (q=0 은 거부로 봄)
export function pickEncoding(header = '') {
  const ok = new Set();
  for (const part of String(header).toLowerCase().split(',')) {
    const [name, ...params] = part.trim().split(';').map((x) => x.trim());
    const q = params.find((x) => x.startsWith('q='));
    if (name && !(q && Number(q.slice(2)) === 0)) ok.add(name);
  }
  return ok.has('br') ? 'br' : ok.has('gzip') ? 'gzip' : null;
}

// mounts: [[URL 접두사, 폴더(구분자로 끝남)], …] — 앞에서부터 찾음
export function createStaticHandler(mounts) {
  const cache = new Map();               // '압축|파일' → { tag, body: Promise<Buffer>, bytes }
  let cached = 0;

  function compressed(file, tag, enc) {
    const key = `${enc}|${file}`;
    const hit = cache.get(key);
    if (hit?.tag === tag) { cache.delete(key); cache.set(key, hit); return hit.body; }   // 최근 사용 순서 갱신
    const e = { tag, bytes: 0, body: fs.promises.readFile(file).then(ENC[enc]) };
    drop(key);
    cache.set(key, e);
    e.body.then((b) => {
      if (cache.get(key) !== e) return;
      e.bytes = b.length; cached += b.length;
      for (const k of cache.keys()) { if (cached <= CACHE_MAX_BYTES || k === key) break; drop(k); }
    }, () => { if (cache.get(key) === e) cache.delete(key); });
    return e.body;
  }
  function drop(key) {
    const e = cache.get(key);
    if (e) { cached -= e.bytes; cache.delete(key); }
  }

  return async function serve(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); return res.end(); }
    let url;
    try { url = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end('Bad request'); }
    if (url.includes('\0')) { res.writeHead(400); return res.end('Bad request'); }
    if (url === '/') url = '/index.html';
    for (const [prefix, dir] of mounts) {
      if (!url.startsWith(prefix)) continue;
      const file = path.join(dir, url.slice(prefix.length));
      if (!file.startsWith(dir)) break;
      const st = await fs.promises.stat(file).catch(() => null);
      if (!st?.isFile()) continue;
      const ext = path.extname(file).toLowerCase();
      const enc = COMPRESS.has(ext) && st.size >= MIN_BYTES ? pickEncoding(req.headers['accept-encoding']) : null;
      // npm 이 푼 파일은 수정 시각이 모두 같으므로(1985년) 변경 시각(ctime)도 함께 — 패키지 버전만 바뀐 파일을 놓치지 않게
      const tag = `${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}-${Math.round(st.ctimeMs).toString(36)}`;
      const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: `W/"${tag}"` };
      if (COMPRESS.has(ext)) headers.Vary = 'Accept-Encoding';
      const inm = req.headers['if-none-match'];
      if (inm && inm.split(',').some((t) => t.trim().replace(/^W\//, '') === `"${tag}"`)) { res.writeHead(304, headers); return res.end(); }
      if (enc) {
        const body = await compressed(file, tag, enc).catch(() => null);
        if (body) {
          res.writeHead(200, { ...headers, 'Content-Encoding': enc, 'Content-Length': body.length });
          return res.end(req.method === 'HEAD' ? undefined : body);
        }
      }
      res.writeHead(200, { ...headers, 'Content-Length': st.size });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
      return;
    }
    res.writeHead(404); res.end('Not found');
  };
}
