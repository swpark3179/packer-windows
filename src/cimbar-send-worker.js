// cimbar 송신 워커 — 컨테이너 묶음 하나를 cimbar 프레임으로 그려 OffscreenCanvas 에 흘린다.
//
// libcimbar 의 WASM(`vendor/cimbar/`) 을 **이 워커 안에서만** 띄운다. 인코딩(zstd + wirehair)이
// 수백 ms 걸려도 화면 스레드는 멈추지 않고, jsdom 테스트는 WASM 을 몰라도 된다.
//
// 그리기는 emscripten 의 GLFW 가 `Module.canvas` 에 WebGL 로 한다. GLFW 는 브라우저 창을 전제로
// `window` / `document` / `matchMedia` 를 건드리므로 워커에는 빈 껍데기를 세워 둔다 (upstream
// `send-worker.js` 와 같은 처방).
//
// 메시지 (화면 → 워커)
//   { type: "init", canvas }                     OffscreenCanvas 를 넘긴다 (transfer).
//   { type: "load", bytes, name, encodeId, skip? }  묶음 하나를 인코딩한다. bytes 는 ArrayBuffer.
//                                                 skip 장을 그리지 않고 넘긴 자리에서 시작한다.
//   { type: "play", fps } / { type: "pause" }    프레임을 흘리거나 멈춘다.
//   { type: "step" }                             한 장만 넘기고 그 그림을 돌려준다 (E2E 하네스용).
// 메시지 (워커 → 화면)
//   { type: "ready", ok, error? }  { type: "loaded", ok, error? }
//   { type: "frame", count }       { type: "stepped", count, bitmap }
//   { type: "size", width, height }  캔버스가 실제로 잡은 크기 (mode B 는 1040×1040).
"use strict";

// 이 앱이 쓰는 libcimbar 릴리스의 글루 파일. 올릴 때는 `vendor/cimbar/NOTICE.md` 와 함께 고친다.
const CIMBAR_GLUE = "vendor/cimbar/cimbar_js.2026-11-18T0531.js";

// mode B — 8×8 타일, 4색, 1024×1024. 가장 검증된 모드이고 폰 쪽도 이 값으로 고정해 둔다.
const CIMBAR_MODE = 68;
// 컨테이너는 이미 zstd 로 줄이고 AES-GCM 으로 감싼 바이트라 더 줄지 않는다. 기본값(16)은
// 시간만 쓰므로 가장 빠른 1 로 둔다.
const CIMBAR_COMPRESSION = 1;

if (typeof self.window === "undefined") self.window = self;
if (typeof self.matchMedia === "undefined") {
  self.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
}
if (typeof self.document === "undefined") {
  self.document = {
    fullscreenElement: null,
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    visibilityState: "visible",
    hidden: false,
  };
}

let ready = false;
let loaded = false;
let playing = false;
let interval = 1000 / 15;
let lastFrame = 0;
let count = 0;
let rafId = 0;

function post(msg, transfer) {
  self.postMessage(msg, transfer || []);
}

function canvasSize() {
  const c = self.Module && self.Module.canvas;
  if (c) post({ type: "size", width: c.width, height: c.height });
}

function copyIn(bytes) {
  const ptr = Module._malloc(bytes.length || 1);
  new Uint8Array(Module.HEAPU8.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

function load({ bytes, name, encodeId, skip }) {
  loaded = false;
  count = 0;
  const data = new Uint8Array(bytes);
  const fn = new TextEncoder().encode(name || "");
  const fnPtr = copyIn(fn);
  try {
    const res = Module._cimbare_init_encode(fnPtr, fn.length, encodeId);
    if (res < 0) throw new Error(`init_encode ${res}`);
  } finally {
    Module._free(fnPtr);
  }

  // `_cimbare_encode` 는 bufsize 의 배수로 받다가, 그보다 짧은(또는 0바이트) 마지막 호출에서
  // fountain 스트림을 세운다. 한 번에 넘기는 크기는 upstream 과 같이 bufsize 의 16배다.
  const step = Module._cimbare_encode_bufsize() * 16;
  const ptr = Module._malloc(step);
  try {
    let offset = 0;
    for (;;) {
      const n = Math.min(step, data.length - offset);
      if (n > 0) new Uint8Array(Module.HEAPU8.buffer, ptr, n).set(data.subarray(offset, offset + n));
      const res = Module._cimbare_encode(ptr, n);
      offset += n;
      if (res === 0) break;
      if (res < 0) throw new Error(`encode ${res}`);
      if (n === 0) throw new Error("encode did not finish");
    }
  } finally {
    Module._free(ptr);
  }
  // 다시 보여 주는 묶음이면 지난번에 멈춘 자리부터 잇는다. fountain 스트림은 처음부터 다시
  // 세우면 같은 블록을 같은 순서로 내므로, 폰이 이미 가진 블록만 되풀이하게 된다. 프레임을
  // 그리지 않고 넘기기만 한다 (`_cimbare_next_frame` 은 그림을 만들지만 화면에 올리지 않는다).
  for (let i = 0; i < (skip | 0); i++) Module._cimbare_next_frame(false);
  count = skip | 0;
  loaded = true;
}

// 다음 프레임을 만들고 바로 그린다. `_cimbare_render` 는 만들어 둔 프레임이 있을 때만 그린다.
function advance() {
  const n = Module._cimbare_next_frame(false);
  Module._cimbare_render();
  if (n > 0) count += 1;
  return count;
}

function tick(now) {
  if (!playing) return;
  rafId = self.requestAnimationFrame(tick);
  if (now - lastFrame < interval - 1) return;
  // 늦어진 만큼 따라잡지 않는다 — 한 프레임을 건너뛰는 편이 몰아서 그리는 것보다 낫다.
  lastFrame = now;
  if (!loaded) return;
  post({ type: "frame", count: advance() });
}

function play(fps) {
  interval = 1000 / Math.max(1, Math.min(30, Number(fps) || 15));
  if (playing) return;
  playing = true;
  lastFrame = 0;
  rafId = self.requestAnimationFrame(tick);
}

function pause() {
  playing = false;
  if (rafId) self.cancelAnimationFrame(rafId);
  rafId = 0;
}

async function step() {
  if (!loaded) throw new Error("nothing loaded");
  const n = advance();
  const bitmap = await createImageBitmap(Module.canvas);
  post({ type: "stepped", count: n, bitmap }, [bitmap]);
}

var Module = {
  locateFile: (path) => "vendor/cimbar/" + path,
  print: () => {},
  printErr: () => {},
  onRuntimeInitialized() {
    try {
      Module._cimbare_init_window(0, 0);
      const res = Module._cimbare_configure(CIMBAR_MODE, CIMBAR_COMPRESSION);
      if (res < 0) throw new Error(`configure ${res}`);
      ready = true;
      canvasSize();
      post({ type: "ready", ok: true });
    } catch (err) {
      post({ type: "ready", ok: false, error: String(err && err.message || err) });
    }
  },
};
self.Module = Module;

self.onmessage = async (event) => {
  const msg = event.data || {};
  try {
    if (msg.type === "init") {
      Module.canvas = msg.canvas;
      importScripts(CIMBAR_GLUE);
      return;
    }
    if (!ready) throw new Error("cimbar 가 아직 준비되지 않았습니다");
    switch (msg.type) {
      case "load":
        load(msg);
        canvasSize();
        post({ type: "loaded", ok: true });
        break;
      case "play":
        play(msg.fps);
        break;
      case "pause":
        pause();
        break;
      case "step":
        await step();
        break;
      default:
        break;
    }
  } catch (err) {
    const error = String((err && err.message) || err);
    if (msg.type === "init") post({ type: "ready", ok: false, error });
    else if (msg.type === "load") post({ type: "loaded", ok: false, error });
    else post({ type: "error", error });
  }
};
