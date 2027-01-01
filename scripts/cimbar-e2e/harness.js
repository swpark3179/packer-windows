// cimbar E2E 하네스 — PC 송신 워커가 그린 프레임을 폰 수신 파이프라인에 직접 넣는다.
//
// 카메라 대신 그림 그대로를 넣으므로 "렌즈·빛" 은 시험하지 않는다. 시험하는 것은 두 앱의 실제
// 코드(`src/cimbar-send-worker.js`, `mobile/www/cimbar-*.js`)와 실제 WASM 이 서로 맞물려 바이트가
// 한 치도 어긋나지 않게 돌아오는가, 그리고 묶음 전환·축소·프레임 손실에서 버티는가다.
import { createCimbarDecoder } from "/mobile/www/cimbar-recv.js";
import { addSegment, createAssembly, takeContainer } from "/mobile/www/segments.js";

function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    return x;
  };
}

export function bytesOf(size, seed) {
  const r = rng(seed);
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i += 4) {
    const v = r();
    out[i] = v; out[i + 1] = v >>> 8; out[i + 2] = v >>> 16; out[i + 3] = v >>> 24;
  }
  return out;
}

async function sha(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function waitFor(worker, type) {
  return new Promise((resolve, reject) => {
    const on = (e) => {
      if (e.data.type === "error") { worker.removeEventListener("message", on); reject(new Error(e.data.error)); }
      if (e.data.type !== type) return;
      worker.removeEventListener("message", on);
      resolve(e.data);
    };
    worker.addEventListener("message", on);
  });
}

async function makeSender() {
  const canvas = document.createElement("canvas");
  document.body.append(canvas);
  const off = canvas.transferControlToOffscreen();
  const worker = new Worker("/src/cimbar-send-worker.js");
  const ready = waitFor(worker, "ready");
  worker.postMessage({ type: "init", canvas: off }, [off]);
  const r = await ready;
  if (!r.ok) throw new Error("sender: " + r.error);
  return {
    async load(bytes, name, encodeId, skip = 0) {
      const done = waitFor(worker, "loaded");
      const copy = bytes.slice();
      worker.postMessage({ type: "load", bytes: copy.buffer, name, encodeId, skip }, [copy.buffer]);
      const res = await done;
      if (!res.ok) throw new Error("load: " + res.error);
    },
    async step() {
      const got = waitFor(worker, "stepped");
      worker.postMessage({ type: "step" });
      return (await got).bitmap;
    },
    close() { worker.terminate(); canvas.remove(); },
  };
}

function pixelsOf(bitmap, scale) {
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  // 카메라 프레임처럼 코드 둘레에 여백을 둔다 — 추출기는 화면 가장자리의 코드를 싫어한다.
  const pad = Math.round(Math.max(w, h) * 0.08);
  const c = new OffscreenCanvas(w + pad * 2, h + pad * 2);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, pad, pad, w, h);
  bitmap.close();
  const img = ctx.getImageData(0, 0, c.width, c.height);
  return { pixels: new Uint8Array(img.data.buffer), format: "RGBA", width: c.width, height: c.height };
}

function makeDecoder(scanWorkers, events) {
  const files = [];
  const waiters = [];
  const decoder = createCimbarDecoder({
    scanWorkers,
    makeScanWorker: () => new Worker("/mobile/www/cimbar-scan-worker.js"),
    makeSinkWorker: () => new Worker("/mobile/www/cimbar-sink-worker.js"),
    onFile: (f) => { files.push(f); while (waiters.length) waiters.shift()(); },
    onEvent: (kind, detail) => events.push({ kind, ...detail }),
  });
  return {
    decoder, files,
    async push(frame) {
      while (!decoder.push(frame)) await new Promise((r) => setTimeout(r, 2));
    },
    settle() {
      // 맡긴 프레임이 다 돌아올 때까지 (조립 워커 응답 한 박자도 기다린다).
      return new Promise((resolve) => {
        const poll = () => (decoder.stats().inFlight === 0 ? setTimeout(resolve, 50) : setTimeout(poll, 5));
        poll();
      });
    },
  };
}

/**
 * 시나리오: `visits` 순서대로 묶음을 보여 준다. 방문마다 frames 장(없으면 다 받을 때까지)을
 * 보여 주고 다음 방문으로 넘어간다. 다시 찾은 묶음은 지난번에 멈춘 프레임부터 잇는다 (PC 가
 * 하는 그대로). 다 돌면 각 묶음의 바이트가 그대로 돌아왔는지 본다.
 */
window.e2e = {
  async run({ items, visits, scale = 1, drop = 0, scanWorkers = 3, maxFrames = 20000, seed = 7 }) {
    const t0 = performance.now();
    const events = [];
    const sender = await makeSender();
    const rx = makeDecoder(scanWorkers, events);
    await rx.decoder.ready;
    const r = rng(seed);
    const byName = new Map(items.map((it) => [it.name, it]));
    const want = new Map();
    const dataOf = (it) => it.bytes ?? bytesOf(it.size, it.seed);
    for (const it of items) want.set(it.name, await sha(dataOf(it)));
    const plan = visits || items.map((it) => ({ name: it.name }));

    const shown = [];
    const position = new Map();
    let total = 0;
    let loadMs = 0;
    try {
      for (const visit of plan) {
        const it = byName.get(visit.name);
        if (rx.files.some((f) => f.name === it.name)) continue;
        const skip = position.get(it.name) || 0;
        const tl = performance.now();
        await sender.load(dataOf(it), it.name, it.encodeId, skip);
        loadMs += performance.now() - tl;
        const before = rx.files.length;
        let n = 0;
        while (n < (visit.frames || maxFrames)) {
          const bitmap = await sender.step();
          n += 1; total += 1;
          if (drop && (r() % 1000) / 1000 < drop) { bitmap.close(); continue; }
          await rx.push(pixelsOf(bitmap, scale));
          if (rx.files.length > before) break;
          if (total >= maxFrames) break;
        }
        await rx.settle();
        position.set(it.name, skip + n);
        shown.push({ name: it.name, frames: n, skip });
        if (total >= maxFrames) break;
      }
    } finally {
      sender.close();
      rx.decoder.close();
    }
    const results = [];
    for (const f of rx.files) results.push({ name: f.name, size: f.bytes.length, ok: (await sha(f.bytes)) === want.get(f.name) });
    return {
      ms: Math.round(performance.now() - t0),
      loadMs: Math.round(loadMs),
      total,
      shown,
      results,
      events,
      stats: rx.decoder.stats(),
      files: rx.files,
    };
  },

  /**
   * 컨테이너 하나를 PKC1 봉투(`src-tauri/src/cimbar.rs` 와 같은 모양)로 나눠 `order` 순서로
   * 보여 주고, 폰이 되돌린 파일을 `segments.js` 로 다시 모은다. 결과는 원래 컨테이너와 같아야 한다.
   */
  async runContainer({ size, seed = 11, segmentBytes, order, ...rest }) {
    const container = bytesOf(size, seed);
    const whole = new Uint8Array(await crypto.subtle.digest("SHA-256", container));
    const count = Math.ceil(size / segmentBytes);
    const items = [];
    for (let index = 0; index < count; index += 1) {
      const offset = index * segmentBytes;
      const body = container.subarray(offset, Math.min(offset + segmentBytes, size));
      const out = new Uint8Array(96 + body.length);
      const view = new DataView(out.buffer);
      out.set([0x50, 0x4b, 0x43, 0x31], 0);
      out[4] = 1;
      view.setUint16(6, index, true);
      view.setUint16(8, count, true);
      view.setBigUint64(16, BigInt(size), true);
      view.setBigUint64(24, BigInt(offset), true);
      out.set(whole, 32);
      out.set(new Uint8Array(await crypto.subtle.digest("SHA-256", body)), 64);
      out.set(body, 96);
      const hex = [...whole.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
      items.push({ name: `packer-${hex}-${index + 1}of${count}.pkc`, bytes: out, encodeId: (whole[0] + index) & 0x7f });
    }
    const visits = (order || items.map((_, i) => i)).map((i) => ({ name: items[i].name }));
    const res = await window.e2e.run({ ...rest, items, visits });

    const assembly = createAssembly();
    const statuses = [];
    for (const file of res.files) statuses.push((await addSegment(assembly, file.bytes)).status);
    let assembled = false;
    try {
      const out = await takeContainer(assembly);
      assembled = (await sha(out)) === (await sha(container));
    } catch (error) {
      statuses.push(String(error));
    }
    delete res.files;
    return { ...res, count, statuses, assembled, encodeIds: items.map((it) => it.encodeId) };
  },
};

/// RGBA 그림을 카메라가 주는 모양(NV12, BT.601 video range)으로.
function toNv12(z, side) {
  const out = new Uint8Array((side * side * 3) / 2);
  for (let i = 0; i < side * side; i += 1) out[i] = 16 + 0.257 * z[i * 4] + 0.504 * z[i * 4 + 1] + 0.098 * z[i * 4 + 2];
  let p = side * side;
  for (let y = 0; y < side; y += 2) {
    for (let x = 0; x < side; x += 2) {
      let r = 0, g = 0, b = 0;
      for (const d of [0, 1, side, side + 1]) {
        const t = (y * side + x + d) * 4;
        r += z[t]; g += z[t + 1]; b += z[t + 2];
      }
      out[p++] = 128 + (-0.148 * r - 0.291 * g + 0.439 * b) / 4;
      out[p++] = 128 + (0.439 * r - 0.368 * g - 0.071 * b) / 4;
    }
  }
  return out;
}

/**
 * 렌즈 흉내. 코드를 모니터의 `screen` px 로 줄여 그리고, 그것을 한 변 `side` px 인 카메라 그림에
 * 폭의 5/6 로 담아 조금 기울이고 흐리고 잡음을 얹는다. 조각을 몇 퍼센트 건지는지 돌려준다.
 *
 * `blur` 는 1080p 카메라 기준의 px 다 — 렌즈의 흐림은 각도로 정해지므로 해상도를 올리면 픽셀로는
 * 그만큼 커진다. 해상도를 올려 얻는 것이 공짜로 부풀지 않게 한다.
 */
window.e2e.lens = async (conditions, { frames = 5, seed = 31 } = {}) => {
  const sender = await makeSender();
  await sender.load(bytesOf(400_000, seed), "lens.pkc", 5);
  const codes = [];
  for (let i = 0; i < frames; i += 1) codes.push(await sender.step());
  sender.close();
  const out = [];
  for (const { screen, side, blur, format = "NV12" } of conditions) {
    const worker = new Worker("/mobile/www/cimbar-scan-worker.js");
    await waitFor(worker, "ready");
    const r = rng(seed);
    const noise = () => ((r() & 0xff) + (r() & 0xff) - 255) * 0.118;
    const code = (side * 5) / 6;
    let chunks = 0;
    let ms = 0;
    let fatal = 0;
    for (const bitmap of codes) {
      const monitor = new OffscreenCanvas(screen, screen);
      monitor.getContext("2d").drawImage(bitmap, 0, 0, screen, screen);
      const cam = new OffscreenCanvas(side, side);
      const ctx = cam.getContext("2d", { willReadFrequently: true });
      ctx.fillStyle = "#333";
      ctx.fillRect(0, 0, side, side);
      ctx.imageSmoothingQuality = "high";
      ctx.filter = `blur(${(blur * side) / 1080}px)`;
      ctx.translate(side / 2, side / 2);
      ctx.rotate(0.015);
      ctx.fillStyle = "#000";
      ctx.fillRect(-code * 0.54, -code * 0.54, code * 1.08, code * 1.08);
      ctx.drawImage(monitor, -code / 2, -code / 2, code, code);
      const { data } = ctx.getImageData(0, 0, side, side);
      for (let i = 0; i < data.length; i += 1) if (i % 4 !== 3) data[i] += noise();
      const pixels = format === "NV12" ? toNv12(data, side) : new Uint8Array(data.buffer);
      const answer = new Promise((resolve) => worker.addEventListener("message", (e) => resolve(e.data), { once: true }));
      worker.postMessage({ id: 1, pixels, format, width: side, height: side }, [pixels.buffer]);
      const res = await answer;
      chunks += res.chunks ? res.chunks.length / 625 : 0;
      ms += res.ms;
      if (res.fatal) fatal += 1;
    }
    worker.terminate();
    out.push({ screen, side, format, blur, percent: Math.round((chunks / (frames * 12)) * 100), ms: Math.round(ms / frames), fatal });
  }
  return out;
};
window.e2eReady = true;
