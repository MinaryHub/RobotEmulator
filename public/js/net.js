// REST 요청·다운로드 주소에 접속 토큰을 붙인다.
//  서버에 토큰을 설정하면 화면은 ?token=… 으로 열린다. WebSocket 과 같은 토큰을 fetch·CSV 다운로드에도 써야 401 이 나지 않는다.
const token = new URLSearchParams(location.search).get('token');

export function api(path, params = {}) {
  const u = new URL(path, location.origin);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  if (token) u.searchParams.set('token', token);
  return u.pathname + u.search;
}

export function download(path, params) {
  const a = document.createElement('a');
  a.href = api(path, params);
  a.download = '';
  a.click();
}
