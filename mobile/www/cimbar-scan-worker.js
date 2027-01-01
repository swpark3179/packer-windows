// cimbar 스캔 워커 — 카메라 프레임 한 장에서 cimbar 코드를 찾아 fountain 청크로 푼다.
//
// 여러 개를 띄워 프레임을 번갈아 맡긴다 (`cimbar-recv.js`). 워커마다 libcimbar WASM 사본을 하나씩
// 가진다 — 힙이 128 MiB 로 고정이라 몇 개를 띄울지는 부르는 쪽이 정한다.
//
// 받는 것  { id, pixels: Uint8Array, format: "RGBA"|"NV12"|"I420", width, height }
// 주는 것  { id, ms, chunks: Uint8Array }      코드를 찾았고 청크가 나왔다 (길이는 청크 크기의 배수)
//          { id, ms, none: "nocode"|"nodata"|"error", detail?, fatal? }
//            ms 는 이 프레임에 든 시간. fatal 이면 WASM 이 죽었다(메모리 부족 따위) — 그 뒤로는 어떤
//            프레임도 풀지 못하므로 부르는 쪽이 이 워커를 버리고 새로 띄워야 한다.
//          { type: "ready", ok, error? }  WASM 이 떴다
"use strict";

// 이 앱이 쓰는 libcimbar 릴리스의 글루 파일. 올릴 때는 `vendor/cimbar/NOTICE.md` 와 함께 고친다.
const CIMBAR_GLUE = "vendor/cimbar/cimbar_js.2026-11-18T0531.js";
// mode B (8×8, 4색). PC 가 이 모드로만 그린다 — 자동 감지로 네 모드를 돌려 보지 않는다.
const CIMBAR_MODE = 68;

// libcimbar 의 픽셀 형식 번호 (`cimbar_recv_js.h`).
const FORMATS = { RGBA: 4, RGB: 3, NV12: 12, I420: 420 };

const bufs = {};

function heapView(name, size) {
  let buf = bufs[name];
  if (!buf || buf.length < size) {
    if (buf) Module._free(buf.byteOffset);
    const ptr = Module._malloc(size);
    buf = new Uint8Array(Module.HEAPU8.buffer, ptr, size);
    bufs[name] = buf;
  } else if (buf.buffer !== Module.HEAPU8.buffer) {
    buf = new Uint8Array(Module.HEAPU8.buffer, buf.byteOffset, buf.length);
    bufs[name] = buf;
  }
  return buf;
}

function report() {
  const buf = heapView("report", 512);
  const n = Module._cimbard_get_report(buf.byteOffset, buf.length);
  return n > 0 ? new TextDecoder().decode(buf.subarray(0, n)) : "";
}

function scan({ id, pixels, format, width, height }) {
  const type = FORMATS[format];
  if (!type) return { id, none: "error", detail: `format ${format}` };
  const img = heapView("img", pixels.length);
  img.set(pixels);
  const out = heapView("out", Module._cimbard_get_bufsize());
  const len = Module._cimbard_scan_extract_decode(
    img.byteOffset, width, height, type, out.byteOffset, out.length,
  );
  if (len > 0) return { id, chunks: out.slice(0, len) };
  // -3 은 "코드를 못 찾았다" — 프레임 대부분이 이렇다. 0 은 찾았지만 읽을 데이터가 없었다.
  if (len === -3) return { id, none: "nocode" };
  if (len === 0) return { id, none: "nodata" };
  return { id, none: "error", detail: `${len} ${report()}` };
}

var Module = {
  locateFile: (path) => "vendor/cimbar/" + path,
  print: () => {},
  printErr: () => {},
  onRuntimeInitialized() {
    try {
      Module._cimbard_configure_decode(CIMBAR_MODE);
      self.postMessage({ type: "ready", ok: true });
    } catch (err) {
      self.postMessage({ type: "ready", ok: false, error: String(err) });
    }
  },
};
self.Module = Module;

self.onmessage = (event) => {
  const msg = event.data || {};
  const began = performance.now();
  let res;
  try {
    res = scan(msg);
  } catch (err) {
    res = { id: msg.id, none: "error", detail: String((err && err.message) || err), fatal: true };
  }
  res.ms = performance.now() - began;
  if (res.chunks) self.postMessage(res, [res.chunks.buffer]);
  else self.postMessage(res);
};

try {
  importScripts(CIMBAR_GLUE);
} catch (err) {
  self.postMessage({ type: "ready", ok: false, error: String(err) });
}
