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

/**
 * 워커 하나에 맡겨 둘 수 있는 프레임 수 — 푸는 중인 것 하나와 대기 하나. 더 쌓아 봐야 낡은 프레임이고,
 * 4K 프레임은 한 장이 7 MB 라 쌓이면 iOS 가 앱을 죽인다.
 */
export const PER_WORKER = 2;

/**
 * 워커에 넘길 수 있는 그림의 한 변(px). WASM 힙이 128 MiB 로 고정이고 libcimbar 가 프레임을 여러 벌
 * 복사하므로, 넘으면 워커가 죽는다 (`Aborted(OOM)`). NV12/I420 은 픽셀당 1.5 B, RGBA 는 4 B 다.
 */
export const MAX_SIDE_YUV = 2160;
export const MAX_SIDE_RGBA = 1440;
/** 그래도 워커가 거듭 죽으면 여기까지 줄인다. */
export const SAFE_SIDE = 1080;
/** 한 번도 풀지 못한 채 워커가 이만큼 거듭 죽으면 더 띄우지 않는다 — 고칠 수 없는 기기다. */
const MAX_DEATHS = 8;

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
  const perWorker = opts.perWorker || PER_WORKER;

  const guard = createSlotGuard();
  /// 받다 만 묶음의 청크. 조립기를 비워도 남는다.
  const store = createChunkStore();
  /// 지금 조립기가 청크를 다 가지고 있는 파일. 여기 없으면 보관분부터 되먹여야 한다.
  const fed = new Set();
  /// 스캔 워커들. `{ worker, live, busy }` — busy 는 맡겨 두고 아직 답을 못 받은 프레임 수.
  const scanners = [];
  /// 마지막으로 제대로 푼 뒤로 죽은 워커 수.
  let deaths = 0;
  /// 지금까지 죽은 워커 수. 사이사이 잘 풀더라도 자꾸 죽으면 그림이 버거운 것이다.
  let buried = 0;
  let sideLimit = Infinity;
  let frames = 0;
  /// 워커가 모두 바빠 버린 프레임.
  let dropped = 0;
  /// 청크를 하나라도 건진 프레임과, 스캔에 든 시간의 합.
  let hits = 0;
  let scanMs = 0;
  /// 처음 보는 블록의 수. 속도는 이것으로만 잰다 — 같은 프레임을 두 번 읽어도 진행은 한 번이다.
  let gained = 0;
  /// 마지막으로 맡긴 그림의 크기와 형식.
  let input = null;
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
      dropped,
      hits,
      scanMs,
      gained,
      workers: scanners.length,
      input,
      inFlight: scanners.reduce((n, s) => n + s.busy, 0),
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

  function spawn(slot) {
    const worker = makeScanWorker();
    slot.worker = worker;
    slot.live = false;
    slot.busy = 0;
    worker.addEventListener("message", (event) => {
      const data = event.data || {};
      if (slot.worker !== worker || data.type === "ready") return;
      slot.busy = Math.max(0, slot.busy - 1);
      onScan(data);
      if (data.fatal) bury(slot, data.detail);
    });
    worker.addEventListener("error", (event) => {
      // 뜨지도 못한 워커는 ready 가 말한다. 돌던 워커만 다시 띄운다.
      if (slot.worker === worker && slot.live) bury(slot, event?.message);
    });
    return readyOf(worker).then(() => {
      if (slot.worker === worker) slot.live = true;
    });
  }

  /**
   * 죽은 워커를 치우고 새로 띄운다. WASM 은 한 번 죽으면 되살아나지 않는다 — 그대로 두면 그 워커에
   * 맡긴 프레임이 전부 조용히 사라져, 이유도 모른 채 느려지기만 한다.
   */
  function bury(slot, detail) {
    if (closed) return;
    slot.worker.terminate();
    slot.live = false;
    slot.busy = 0;
    deaths += 1;
    buried += 1;
    if (deaths >= 2 || buried >= 4) sideLimit = SAFE_SIDE;
    if (deaths >= MAX_DEATHS) {
      onEvent("error", { where: "scan", error: detail || "화면 코드를 푸는 워커가 거듭 멈춥니다" });
      return;
    }
    spawn(slot).catch((err) => onEvent("error", { where: "scan", error: String(err) }));
  }

  /// 가장 한가한 워커. 모두 꽉 찼으면 null.
  function idlest() {
    let best = null;
    for (const slot of scanners) {
      if (slot.live && slot.busy < perWorker && (!best || slot.busy < best.busy)) best = slot;
    }
    return best;
  }

  function onScan(data) {
    if (closed) return;
    scanned += 1;
    scanMs += data.ms || 0;
    // 풀었든 못 찾았든 끝까지 돌았으면 이 크기는 감당한다는 뜻이다.
    if (data.none !== "error") deaths = 0;
    if (data.chunks || data.none === "nodata") found += 1;
    if (!data.chunks) return;
    hits += 1;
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
      headers.forEach((h, i) => {
        if (store.add(h, chunks[i])) gained += 1;
      });
      postSink(joinChunks(chunks));
    }
    report();
  }

  const ready = Promise.all([
    startSink(),
    ...Array.from({ length: count }, () => {
      const slot = { worker: null, live: false, busy: 0 };
      scanners.push(slot);
      return spawn(slot);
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

    /** 그림의 한 변을 여기까지 줄여 달라 (px). 워커가 거듭 죽으면 작아진다. */
    sideLimit: () => sideLimit,

    /**
     * 지금 프레임을 받을 수 있는지. 없으면 버린 프레임으로 센다 — 프레임 하나를 뜨는 데 몇 ms 가
     * 드므로, 버릴 것이면 뜨기 전에 안다.
     */
    wants() {
      if (closed || !live) return false;
      if (idlest()) return true;
      dropped += 1;
      return false;
    },

    /**
     * 프레임 하나를 가장 한가한 워커에 맡긴다. 모두 밀려 있으면 false — 그 프레임은 버린 것이다.
     * @param {{pixels: Uint8Array, format: string, width: number, height: number, source?: object}} frame
     */
    push({ pixels, format, width, height, source = null }) {
      const slot = closed || !live ? null : idlest();
      if (!slot) return false;
      slot.busy += 1;
      frames += 1;
      input = { format, width, height, source };
      slot.worker.postMessage({ id: frames, pixels, format, width, height }, [pixels.buffer]);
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
      for (const { worker } of scanners) worker.terminate();
      if (sink) sink.terminate();
      sink = null;
    },
  };
}

/**
 * 그림 한가운데의 정사각형. 폰 화면의 조준 네모가 이 안에 있다. 나머지는 책상과 벽이라 넘겨 봐야 푸는
 * 시간만 는다. NV12/I420 은 색을 2×2 픽셀마다 하나씩 들고 있어 자리와 크기가 짝수여야 한다.
 */
export function centerSquare(width, height) {
  const side = Math.min(width, height) & ~1;
  return { x: ((width - side) >> 1) & ~1, y: ((height - side) >> 1) & ~1, side };
}

/** 정사각형 YUV 그림이 메모리에 놓이는 모양. 줄 끝에 군더더기가 없어야 libcimbar 가 읽는다. */
function yuvLayout(format, side) {
  const luma = side * side;
  return format === "NV12"
    ? [{ offset: 0, stride: side }, { offset: luma, stride: side }]
    : [
        { offset: 0, stride: side },
        { offset: luma, stride: side / 2 },
        { offset: luma + luma / 4, stride: side / 2 },
      ];
}

/**
 * <video> 의 프레임을 떠서 decoder 에 넣는다. 한가운데 정사각형만 뜬다.
 *
 * 1순위는 `VideoFrame` 을 NV12/I420 그대로 복사하는 길이다 (RGBA 로 바꾸는 비용이 없고, 4K 도 WASM
 * 힙에 들어간다). 그게 안 되거나 그림이 너무 크면 캔버스에 줄여 그려 RGBA 로 뜬다. 프레임 박자는
 * `requestVideoFrameCallback` (없으면 rAF).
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
  const limit = (most) => Math.min(most, decoder.sideLimit?.() ?? Infinity);

  /// 너무 커서 줄여야 하면 null — 줄이는 것은 캔버스가 한다.
  async function grabVideoFrame() {
    const vf = new VideoFrame(video, { timestamp: performance.now() * 1000 });
    try {
      // 크기는 **복사하는 바이트의 것**이어야 한다. displayWidth/Height 는 기기를 돌린 뒤의 값일 수
      // 있어 가로세로가 바뀐 채로 오기도 한다. 코드는 어느 쪽으로 누워 있어도 읽힌다.
      const seen = vf.visibleRect ?? { x: 0, y: 0, width: vf.codedWidth, height: vf.codedHeight };
      const { x, y, side } = centerSquare(seen.width, seen.height);
      const native = vf.format === "NV12" || vf.format === "I420";
      if (side === 0 || side > limit(native ? MAX_SIDE_YUV : MAX_SIDE_RGBA)) return null;
      const rect = { x: (seen.x + x) & ~1, y: (seen.y + y) & ~1, width: side, height: side };
      const params = native ? { rect, layout: yuvLayout(vf.format, side) } : { rect, format: "RGBA" };
      const want = native ? (side * side * 3) / 2 : side * side * 4;
      if (vf.allocationSize(params) !== want) throw new Error("프레임의 모양이 다릅니다");
      const pixels = new Uint8Array(want);
      await vf.copyTo(pixels, params);
      return {
        pixels,
        format: native ? vf.format : "RGBA",
        width: side,
        height: side,
        source: { width: seen.width, height: seen.height },
      };
    } finally {
      vf.close();
    }
  }

  function grabCanvas() {
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) return null;
    const { x, y, side } = centerSquare(width, height);
    const out = Math.min(side, limit(MAX_SIDE_RGBA));
    if (!canvas) {
      canvas = document.createElement("canvas");
      ctx = canvas.getContext("2d", { willReadFrequently: true });
    }
    if (canvas.width !== out) {
      canvas.width = out;
      canvas.height = out;
    }
    ctx.drawImage(video, x, y, side, side, 0, 0, out, out);
    const image = ctx.getImageData(0, 0, out, out);
    return { pixels: new Uint8Array(image.data.buffer), format: "RGBA", width: out, height: out, source: { width, height } };
  }

  async function tick() {
    if (stopped) return;
    try {
      if (decoder.wants && !decoder.wants()) {
        onFrame?.(false);
        return;
      }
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
        onFrame?.(taken);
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
