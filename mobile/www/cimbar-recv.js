// cimbar 수신기 — 카메라 프레임을 스캔 워커들에 나눠 맡기고, 건진 청크를 조립 워커에 모아
// 파일로 되돌린다.
//
// 두 층으로 나뉜다.
//   createCimbarDecoder  프레임(픽셀) → 파일. 카메라를 모른다. E2E 하네스가 실제 WASM 으로 돌리고,
//                        단위 테스트는 워커를 가짜로 주입한다.
//   startFramePump       <video> 에서 프레임을 떠서 decoder.push 로 넣는다. 실기기에서만 돈다.
//
// libcimbar 의 C API 를 직접 부르는 워커는 `cimbar-scan-worker.js` / `cimbar-sink-worker.js` 다.
"use strict";

import { CHUNK_BYTES, FRAME_CHUNKS, createChunkStore, createSlotGuard, joinChunks, splitById } from "./cimbar-meta.js";

/** 한꺼번에 워커들에 맡겨 둘 수 있는 프레임 수. 넘으면 새 프레임을 버린다 (밀리면 낡은 프레임만 쌓인다). */
export const MAX_IN_FLIGHT = 12;

/**
 * 스캔 워커를 몇 개 띄울지. 워커마다 WASM 힙(128 MiB)을 하나씩 가지므로 많을수록 좋지 않다.
 * iOS 는 WebContent 프로세스가 메모리로 일찍 죽어서 2개로 묶는다.
 */
export function scanWorkerCount({ cores = 4, ios = false } = {}) {
  if (ios) return 2;
  return Math.max(2, Math.min(4, Math.floor(cores / 2) + 1));
}

/**
 * @param {object} opts
 * @param {() => Worker} opts.makeScanWorker
 * @param {() => Worker} opts.makeSinkWorker
 * @param {number} [opts.scanWorkers]
 * @param {(file: {name: string, bytes: Uint8Array, id: number}) => void} opts.onFile
 * @param {(info: object) => void} [opts.onProgress]  `stats()` 와 같은 모양
 * @param {(kind: string, detail?: object) => void} [opts.onEvent]  "reset" | "error"
 */
export function createCimbarDecoder(opts) {
  const { makeScanWorker, makeSinkWorker, onFile } = opts;
  const onProgress = opts.onProgress || (() => {});
  const onEvent = opts.onEvent || (() => {});
  const count = opts.scanWorkers || 3;
  const maxInFlight = opts.maxInFlight || MAX_IN_FLIGHT;

  const guard = createSlotGuard();
  /// 받다 만 묶음의 청크. 조립기를 비워도 남는다.
  const store = createChunkStore();
  /// 지금 조립기가 청크를 다 가지고 있는 파일. 여기 없으면 보관분부터 되먹여야 한다.
  const fed = new Set();
  const scanners = [];
  let next = 0;
  let inFlight = 0;
  let frames = 0;
  let decoded = 0;
  /// 코드를 찾은 프레임 (읽었든 못 읽었든). 0 이면 카메라가 화면 코드를 못 보고 있다.
  let found = 0;
  /// 스캔을 마친 프레임과, 거기서 건진 청크. 둘의 비율이 "얼마나 잘 맞춰 대고 있는가" 다.
  let scanned = 0;
  let read = 0;
  /// 조립기로 넘긴 청크. 이것이 늘어야 진행이 있다.
  let fresh = 0;
  /// 이미 다 받은 파일의 청크 — 버렸다. 이것만 늘면 PC 가 받은 묶음을 다시 보여 주고 있다.
  let stale = 0;
  /// 마지막으로 버린 청크의 encode_id — PC 가 지금 어느 묶음에 머물러 있는지 말해 준다.
  let staleEncodeId = null;
  /// 마지막으로 조립기로 넘긴 파일의 id.
  let current = null;
  let closed = false;

  // 조립 워커. WASM 이 뜨기 전에 온 청크는 줄 세워 두었다가 뜨면 넘긴다.
  let sink = null;
  let sinkOk = false;
  let sinkQueue = [];
  let sinkSeq = 0;

  function readyOf(worker) {
    return new Promise((resolve, reject) => {
      const onMessage = (event) => {
        const data = event.data || {};
        if (data.type !== "ready") return;
        worker.removeEventListener("message", onMessage);
        if (data.ok) resolve();
        else reject(new Error(data.error || "cimbar 를 띄우지 못했습니다"));
      };
      worker.addEventListener("message", onMessage);
    });
  }

  function stats() {
    return {
      frames,
      scanned,
      read,
      decoded,
      found,
      fresh,
      stale,
      staleEncodeId,
      current,
      inFlight,
      partials: store.partials(),
    };
  }

  function report() {
    onProgress(stats());
  }

  function startSink() {
    const mine = makeSinkWorker();
    sink = mine;
    sinkOk = false;
    sinkQueue = [];
    fed.clear();
    mine.addEventListener("message", (event) => {
      if (mine !== sink) return; // 버린 워커의 늦은 응답
      const data = event.data || {};
      if (data.type === "file") {
        guard.finish(data.id);
        store.drop(data.id);
        decoded += 1;
        onFile({ name: data.name, bytes: data.bytes, id: data.id });
        report();
      } else if (data.type === "error") {
        onEvent("error", { where: "sink", error: data.error });
      }
    });
    return readyOf(mine).then(() => {
      if (mine !== sink) return;
      sinkOk = true;
      const queued = sinkQueue;
      sinkQueue = [];
      for (const chunks of queued) postSink(chunks);
    });
  }

  function postSink(chunks) {
    if (!sinkOk) {
      sinkQueue.push(chunks);
      return;
    }
    sinkSeq += 1;
    sink.postMessage({ seq: sinkSeq, chunks }, [chunks.buffer]);
  }

  function resetSink(header) {
    if (sink) sink.terminate();
    guard.reset(header);
    onEvent("reset", { encodeId: header ? header.encodeId : null });
    return startSink();
  }

  function onScan(data) {
    inFlight = Math.max(0, inFlight - 1);
    if (closed) return;
    scanned += 1;
    if (data.chunks || data.none === "nodata") found += 1;
    if (!data.chunks) return;
    read += Math.floor(data.chunks.length / CHUNK_BYTES);
    for (const { header, headers, chunks } of splitById(data.chunks).values()) {
      const verdict = guard.admit(header, chunks.length);
      if (verdict === "done") {
        stale += chunks.length;
        staleEncodeId = header.encodeId;
        continue;
      }
      if (verdict === "wait") continue;
      fresh += chunks.length;
      current = header.id;
      if (verdict === "reset") {
        resetSink(header).catch((err) => onEvent("error", { where: "sink", error: String(err) }));
      }
      if (!fed.has(header.id)) {
        // 새로 뜬 조립기다. 전에 받아 둔 것이 있으면 그것부터 — 프레임 한 장 크기씩 넘긴다.
        const kept = store.chunks(header.id);
        for (let at = 0; at < kept.length; at += FRAME_CHUNKS) {
          postSink(joinChunks(kept.slice(at, at + FRAME_CHUNKS)));
        }
        fed.add(header.id);
      }
      headers.forEach((h, i) => store.add(h, chunks[i]));
      postSink(joinChunks(chunks));
    }
    report();
  }

  const ready = Promise.all([
    startSink(),
    ...Array.from({ length: count }, () => {
      const w = makeScanWorker();
      scanners.push(w);
      w.addEventListener("message", (event) => {
        const data = event.data || {};
        if (data.type !== "ready") onScan(data);
      });
      return readyOf(w);
    }),
  ]);

  // 워커가 WASM 을 다 띄우기 전에 온 프레임은 받지 않는다 — 넘겨 봐야 오류로 돌아올 뿐이다.
  let live = false;
  ready.then(
    () => {
      live = true;
    },
    () => {},
  );

  return {
    ready,

    /**
     * 프레임 하나를 맡긴다. 워커가 밀려 있으면 false — 그 프레임은 버린 것이다.
     * @param {{pixels: Uint8Array, format: string, width: number, height: number}} frame
     */
    push(frame) {
      if (closed || !live || inFlight >= maxInFlight) return false;
      const w = scanners[next];
      next = (next + 1) % scanners.length;
      inFlight += 1;
      frames += 1;
      w.postMessage({ id: frames, ...frame }, [frame.pixels.buffer]);
      return true;
    },

    /** 진행 중인 조립을 모두 버린다. 보관분도 함께 버린다. */
    reset() {
      store.clear();
      return resetSink(null);
    },

    /**
     * 다 받았던 파일을 잊는다 — 그 파일을 다시 받을 수 있게 한다. 받은 바이트가 봉투 검사에서
     * 떨어졌을 때 쓴다. 조립기도 다 받은 id 를 기억하고 버리므로 함께 새로 띄운다. 다른 묶음의
     * 진행은 보관함에 남아 있어 잃지 않는다.
     */
    forget(id) {
      guard.forget(id);
      store.drop(id);
      return resetSink(null);
    },

    stats,

    close() {
      closed = true;
      for (const w of scanners) w.terminate();
      if (sink) sink.terminate();
      sink = null;
    },
  };
}

/**
 * <video> 의 프레임을 떠서 decoder 에 넣는다.
 *
 * 1순위는 `VideoFrame` 을 NV12/I420 그대로 복사하는 길이다 (RGBA 로 바꾸는 비용이 없다). 그게
 * 안 되면 캔버스에 그려 RGBA 로 뜬다. 프레임 박자는 `requestVideoFrameCallback` (없으면 rAF).
 *
 * @returns {() => void} 멈추는 함수
 */
export function startFramePump(video, decoder, { onFrame } = {}) {
  let stopped = false;
  let handle = 0;
  let useVideoFrame = typeof globalThis.VideoFrame === "function";
  let canvas = null;
  let ctx = null;

  const schedule = () => {
    if (stopped) return;
    if (typeof video.requestVideoFrameCallback === "function") handle = video.requestVideoFrameCallback(tick);
    else handle = requestAnimationFrame(tick);
  };

  async function grabVideoFrame() {
    const vf = new VideoFrame(video, { timestamp: performance.now() * 1000 });
    try {
      const native = vf.format === "NV12" || vf.format === "I420";
      const params = native ? {} : { format: "RGBA" };
      const size = vf.allocationSize(params);
      const pixels = new Uint8Array(size);
      await vf.copyTo(pixels, params);
      return { pixels, format: native ? vf.format : "RGBA", width: vf.displayWidth, height: vf.displayHeight };
    } finally {
      vf.close();
    }
  }

  function grabCanvas() {
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) return null;
    if (!canvas) {
      canvas = document.createElement("canvas");
      ctx = canvas.getContext("2d", { willReadFrequently: true });
    }
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.drawImage(video, 0, 0, width, height);
    const image = ctx.getImageData(0, 0, width, height);
    return { pixels: new Uint8Array(image.data.buffer), format: "RGBA", width, height };
  }

  async function tick() {
    if (stopped) return;
    try {
      let frame = null;
      if (useVideoFrame) {
        try {
          frame = await grabVideoFrame();
        } catch {
          useVideoFrame = false;
        }
      }
      if (!frame) frame = grabCanvas();
      if (frame && !stopped) {
        const taken = decoder.push(frame);
        if (onFrame) onFrame(taken);
      }
    } finally {
      schedule();
    }
  }

  schedule();
  return () => {
    stopped = true;
    if (typeof video.cancelVideoFrameCallback === "function") video.cancelVideoFrameCallback(handle);
    else if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle);
  };
}
