// cimbar 조립 워커 — 스캔 워커들이 건진 fountain 청크를 모아 파일 하나로 되돌린다.
//
// 하나만 띄운다. 진행 상태(부분 조립된 묶음)는 이 워커의 WASM 힙에만 있으므로, 버리고 새로
// 시작하려면 워커를 끝내고 다시 띄운다 (`cimbar-recv.js` 의 슬롯 가드).
//
// 받는 것  { seq, chunks: Uint8Array }     청크 크기의 배수. seq 는 응답에 그대로 붙여 돌려준다.
// 주는 것  { type: "ready", ok, error? }
//          { type: "progress", seq, report }    libcimbar 가 적은 진행 (예: "[ 0.42 ]")
//          { type: "file", seq, id, name, bytes }   한 파일이 다 모였다 — bytes 는 zstd 를 푼 원본,
//                                                 id 는 libcimbar 의 파일 id (청크 머리말 앞 4 B)
//          { type: "error", error }
"use strict";

const CIMBAR_GLUE = "vendor/cimbar/cimbar_js.2026-11-18T0531.js";
const CIMBAR_MODE = 68;

let inBuf = null;
let side = null;

function view(buf) {
  return buf.buffer === Module.HEAPU8.buffer ? buf : new Uint8Array(Module.HEAPU8.buffer, buf.byteOffset, buf.length);
}

function input(size) {
  if (!inBuf || inBuf.length < size) {
    if (inBuf) Module._free(inBuf.byteOffset);
    inBuf = new Uint8Array(Module.HEAPU8.buffer, Module._malloc(size), size);
  }
  return (inBuf = view(inBuf));
}

function sideBuf() {
  // 파일 이름과 진행 보고를 받아 오는 작은 자리. libcimbar 는 이름을 500 B 까지 읽는다.
  if (!side) side = new Uint8Array(Module.HEAPU8.buffer, Module._malloc(1024), 1024);
  return (side = view(side));
}

function report() {
  const buf = sideBuf();
  const n = Module._cimbard_get_report(buf.byteOffset, buf.length);
  return n > 0 ? new TextDecoder().decode(buf.subarray(0, n)) : "";
}

function finish(id) {
  const buf = sideBuf();
  const fnLen = Module._cimbard_get_filename(id, buf.byteOffset, buf.length);
  if (fnLen < 0) throw new Error(`get_filename ${fnLen}`);
  const name = fnLen > 0 ? new TextDecoder().decode(buf.subarray(0, fnLen)) : "";

  const size = Module._cimbard_get_decompress_bufsize();
  const ptr = Module._malloc(size);
  const parts = [];
  let total = 0;
  try {
    for (;;) {
      const n = Module._cimbard_decompress_read(id, ptr, size);
      if (n < 0) throw new Error(`decompress_read ${n}`);
      if (n === 0) break;
      parts.push(new Uint8Array(Module.HEAPU8.buffer, ptr, n).slice());
      total += n;
    }
  } finally {
    Module._free(ptr);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.length;
  }
  return { name, bytes };
}

function feed(seq, chunks) {
  const buf = input(chunks.length);
  buf.set(chunks);
  let res = Module._cimbard_fountain_decode(buf.byteOffset, chunks.length);
  // int64 를 돌려준다 (WASM_BIGINT). 완료면 파일 id(uint32) 가 양수로 온다.
  // 음수(오류)는 그대로 두고 양수만 하위 32비트로 자른다 — 순서를 바꾸면 -5 가 큰 id 가 된다.
  if (typeof res === "bigint") res = res > 0n ? Number(res & 0xffffffffn) : Number(res);
  self.postMessage({ type: "progress", seq, report: report() });
  if (res > 0) {
    const id = res >>> 0;
    const file = finish(id);
    self.postMessage({ type: "file", seq, id, name: file.name, bytes: file.bytes }, [file.bytes.buffer]);
  }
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
  try {
    feed(event.data.seq, event.data.chunks);
  } catch (err) {
    self.postMessage({ type: "error", seq: event.data && event.data.seq, error: String((err && err.message) || err) });
  }
};

try {
  importScripts(CIMBAR_GLUE);
} catch (err) {
  self.postMessage({ type: "ready", ok: false, error: String(err) });
}
