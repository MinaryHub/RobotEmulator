#!/usr/bin/env bash
# APK 를 에뮬레이터(또는 연결된 기기)에 설치해 실제로 켜지는지 확인
#   .github/android-smoke.sh <apk> [화면 캡처 저장 폴더]
# 통과 조건: 앱이 꺼지지 않고, 앱 안의 서버가 응답하고, 화면이 서버에 연결됨
set -uo pipefail
APK=$1; OUT=${2:-android-smoke}; PKG=com.minaryhub.robotemulator; PORT=3999
mkdir -p "$OUT"
finish() {
  adb logcat -d -v time > "$OUT/logcat.txt" 2>/dev/null
  adb exec-out screencap -p > "$OUT/screen.png" 2>/dev/null
  if [ "$1" != 0 ]; then
    echo "✘ $2"
    grep -E "FATAL EXCEPTION|AndroidRuntime|RobotEmulator|Fatal signal|DEBUG   " "$OUT/logcat.txt" | tail -60
  else echo "✔ $2"; fi
  exit "$1"
}
alive() { [ -n "$(adb shell pidof $PKG | tr -d '\r')" ]; }

echo "Android $(adb shell getprop ro.build.version.release | tr -d '\r') (API $(adb shell getprop ro.build.version.sdk | tr -d '\r'), $(adb shell getprop ro.product.cpu.abilist | tr -d '\r'))"
adb install -r "$APK" || finish 1 "설치 실패"
adb logcat -c
adb shell am start -W -n "$PKG/.MainActivity"
adb forward tcp:$PORT tcp:3000
sleep 3
up=
for i in $(seq 1 90); do                      # 첫 실행은 파일을 풀기 때문에 오래 걸릴 수 있음
  alive || finish 1 "앱이 켜지자마자 꺼짐"
  if curl -sf -m 3 "http://127.0.0.1:$PORT/api/state" > "$OUT/state.json"; then up=1; echo "서버 응답 (${i}회째)"; break; fi
  sleep 2
done
[ -n "$up" ] || finish 1 "서버가 응답하지 않음"
for i in $(seq 1 30); do                      # WebView 화면이 열리고 WebSocket 으로 연결될 때까지
  alive || finish 1 "화면을 여는 중 앱이 꺼짐"
  adb shell uiautomator dump /sdcard/ui.xml > /dev/null 2>&1; adb shell cat /sdcard/ui.xml > "$OUT/ui.xml" 2>/dev/null
  if grep -qE '"(연결됨|Connected)"' "$OUT/ui.xml"; then sleep 5; alive || finish 1 "연결 뒤 앱이 꺼짐"; finish 0 "앱 실행 · 서버 응답 · 화면 연결 확인"; fi
  sleep 2
done
finish 1 "화면이 서버에 연결되지 않음"
