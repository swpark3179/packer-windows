// cimbar 송신기 — 화면 쪽 손잡이.
//
// WASM 과 그리기는 전부 `cimbar-send-worker.js` 안에서 한다. 여기서는 `<canvas>` 하나를 만들어
// 그 그리기 권한(OffscreenCanvas)을 워커에 넘기고, 워커와 주고받는 메시지를 약속(Promise)과
// 콜백으로 바꿔 줄 뿐이다.
//
// main.js 는 이 파일을 모른다 — `window.PackerCimbarSender` 만 안다. 그래서 jsdom 테스트는 이
// 전역을 가짜로 바꿔 끼우고, 실제 WASM 은 `scripts/cimbar-e2e.mjs` 가 브라우저에서 돌린다.
//
//   const sender = PackerCimbarSender.create(stageElement);
//   await sender.ready;
//   await sender.load(arrayBuffer, { name, encodeId, skip });
//   const off = sender.onFrame((count) => ...);
//   sender.play(15); sender.pause();
//   sender.dispose();
"use strict";

(function () {
  /// 워커 파일. 페이지(`index.html`) 기준 상대 경로다 — 워커 안의 `importScripts` 는 다시 워커
  /// 파일 기준으로 `vendor/cimbar/` 를 찾는다.
  const WORKER_URL = "cimbar-send-worker.js";

  /// IPC 가 돌려준 바이너리를 워커에 넘길 수 있는 ArrayBuffer 로 맞춘다.
  ///
  /// Tauri 의 `ipc::Response` 는 ArrayBuffer 로 오지만, 버전·플랫폼에 따라 Uint8Array 나 숫자
  /// 배열로 오는 경로도 있어서 셋 다 받는다.
  function toArrayBuffer(bytes) {
    // realm 이 달라도 통하는 판정을 쓴다 (`instanceof` 는 다른 realm 의 버퍼를 놓친다).
    if (Object.prototype.toString.call(bytes) === "[object ArrayBuffer]") return bytes;
    if (ArrayBuffer.isView(bytes)) {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
    if (Array.isArray(bytes)) return new Uint8Array(bytes).buffer;
    throw new Error("보낼 바이트가 아닙니다");
  }

  function create(stage) {
    const canvas = document.createElement("canvas");
    canvas.className = "cimbar-canvas";
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", "휴대폰으로 보내는 화면 코드");
    stage.append(canvas);

    const frameListeners = new Set();
    /// 응답을 기다리는 load 들. 워커는 메시지를 받은 순서대로 처리하므로 줄의 앞에서부터 푼다.
    const loads = [];
    let disposed = false;

    let settleReady;
    const ready = new Promise((resolve, reject) => {
      settleReady = { resolve, reject };
    });
    // 아무도 기다리지 않는 사이에 실패해도 "처리되지 않은 거절" 로 떠들지 않게 한다.
    ready.catch(() => {});

    function failAll(error) {
      settleReady.reject(error);
      while (loads.length) loads.shift().reject(error);
    }

    let worker;
    try {
      worker = new Worker(WORKER_URL);
    } catch (err) {
      canvas.remove();
      failAll(err instanceof Error ? err : new Error(String(err)));
      return deadHandle(ready);
    }

    worker.onmessage = (event) => {
      const data = event.data || {};
      switch (data.type) {
        case "ready":
          if (data.ok) settleReady.resolve();
          else failAll(new Error(data.error || "화면 코드를 그릴 준비를 하지 못했습니다"));
          break;
        case "loaded": {
          const next = loads.shift();
          if (!next) break;
          if (data.ok) next.resolve();
          else next.reject(new Error(data.error || "묶음을 화면 코드로 바꾸지 못했습니다"));
          break;
        }
        case "frame":
          for (const listener of frameListeners) listener(data.count);
          break;
        case "size":
          // 워커가 캔버스의 실제 크기를 정한다 (mode B 는 1040×1040). 화면 크기는 CSS 가 정하므로
          // 여기서는 기록만 해 둔다 — 비율이 어긋나지 않게 CSS 가 aspect-ratio 로 받는다.
          canvas.dataset.width = String(data.width);
          canvas.dataset.height = String(data.height);
          break;
        case "error":
          // 재생 중에 난 오류. 다음 load 가 있으면 그쪽으로 넘긴다.
          if (loads.length) loads.shift().reject(new Error(data.error));
          break;
        default:
          break;
      }
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      failAll(new Error(event.message || "화면 코드 워커가 멈췄습니다"));
    };

    try {
      const offscreen = canvas.transferControlToOffscreen();
      worker.postMessage({ type: "init", canvas: offscreen }, [offscreen]);
    } catch (err) {
      worker.terminate();
      canvas.remove();
      failAll(new Error(`이 화면에서는 코드를 그릴 수 없습니다 (${err?.message || err})`));
      return deadHandle(ready);
    }

    return {
      canvas,
      ready,

      /**
       * 묶음 하나를 싣는다. `skip` 장을 그리지 않고 넘긴 자리에서 시작한다 — 다시 보여 주는
       * 묶음이면 폰이 이미 가진 블록을 되풀이하지 않게 한다.
       */
      load(bytes, { name = "", encodeId = 0, skip = 0 } = {}) {
        if (disposed) return Promise.reject(new Error("이미 닫은 송신기입니다"));
        const buffer = toArrayBuffer(bytes);
        return new Promise((resolve, reject) => {
          loads.push({ resolve, reject });
          worker.postMessage({ type: "load", bytes: buffer, name, encodeId, skip }, [buffer]);
        });
      },

      play(fps) {
        if (!disposed) worker.postMessage({ type: "play", fps });
      },

      pause() {
        if (!disposed) worker.postMessage({ type: "pause" });
      },

      /** 프레임이 하나 그려질 때마다 부른다. 떼어 내는 함수를 돌려준다. */
      onFrame(listener) {
        frameListeners.add(listener);
        return () => frameListeners.delete(listener);
      },

      /** 워커(WASM 힙 128 MiB)를 내리고 캔버스를 치운다. 여러 번 불러도 된다. */
      dispose() {
        if (disposed) return;
        disposed = true;
        frameListeners.clear();
        worker.terminate();
        canvas.remove();
        failAll(new Error("송신기를 닫았습니다"));
      },
    };
  }

  /// 띄우지 못한 송신기. 부르는 쪽이 `ready` 의 거절만 보고 안내하면 되도록 모양을 맞춘다.
  function deadHandle(ready) {
    const fail = () => Promise.reject(new Error("화면 코드를 그릴 수 없습니다"));
    return {
      canvas: null,
      ready,
      load: fail,
      play() {},
      pause() {},
      onFrame: () => () => {},
      dispose() {},
    };
  }

  window.PackerCimbarSender = { create };
})();
