// 폰 앱 E2E — 실제 `mobile/www/index.html` 을 띄우고, 카메라 자리에 **PC 송신 워커가 그린 화면
// 코드를 비추는 가짜 카메라**를 꽂는다.
//
// `harness.js` 는 그림을 수신 파이프라인에 곧장 넣는다. 여기서는 그 앞 단계까지 실제 것을 쓴다 —
// `app.js` 가 `bridge.openCamera` 로 카메라를 열고, `startFramePump` 가 `<video>` 에서 프레임을
// 떠서(VideoFrame 이면 NV12/I420 그대로) 워커로 넘기고, 받은 묶음을 `segments.js` 가 모아 결과
// 화면까지 가는 길이다. 렌즈·빛은 여전히 시험하지 않는다.
//
// `cimbar-e2e.mjs` 가 페이지를 열기 전에 `install()` 을 init script 로 심고, 뜬 뒤에 `drive()` 를
// 부른다. 둘 다 이 파일을 문자열로 읽어 페이지 안에서 돌린다.

/** 페이지가 뜨기 전에. Capacitor 와 카메라를 가짜로 바꾼다. */
export function install() {
  const written = [];
  window.__phone = { written, frames: 0 };

  window.Capacitor = {
    getPlatform: () => "android",
    Plugins: {
      Filesystem: {
        writeFile: async (given) => {
          written.push(given);
          return { uri: `file:///${given.directory}/${given.path}` };
        },
        appendFile: async (given) => {
          written.push(given);
        },
        deleteFile: async () => {},
      },
      Share: { canShare: async () => ({ value: false }) },
      Haptics: { impact: async () => {}, notification: async () => {} },
      KeepAwake: { keepAwake: async () => {}, allowSleep: async () => {} },
    },
  };

  // 카메라 = 1280×720 캔버스의 captureStream. 가운데에 PC 화면 코드를 그린다 (drive 가).
  const camera = () => {
    if (!window.__camCanvas) {
      const c = document.createElement("canvas");
      c.width = 1280;
      c.height = 720;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#5a5a5a";
      ctx.fillRect(0, 0, c.width, c.height);
      window.__camCanvas = c;
    }
    return window.__camCanvas;
  };
  const media = navigator.mediaDevices;
  Object.defineProperty(media, "getUserMedia", {
    configurable: true,
    value: async (constraints) => {
      window.__phone.constraints = constraints;
      return camera().captureStream(30);
    },
  });
  if (navigator.permissions) {
    navigator.permissions.query = async () => ({ state: "granted" });
  }
}

/**
 * 페이지가 뜬 뒤에. PKC1 묶음을 `order` 순서로 PC 송신 워커에 싣고, 그린 프레임을 가짜 카메라
 * 캔버스에 초당 `fps` 장으로 비춘다. 폰 화면의 칩이 그 묶음을 받았다고 하면 다음으로 넘어간다
 * (PC 의 자동 넘김을 흉내 낸다 — 다 받았는지 PC 는 모르므로 상한 프레임 수도 둔다).
 */
export async function drive({ size, segmentBytes, order, fps = 15, codePx = 640, seed = 21 }) {
  const rng = (() => {
    let x = seed >>> 0 || 1;
    return () => {
      x ^= x << 13; x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5; x >>>= 0;
      return x;
    };
  })();
  const container = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) container[i] = rng() & 0xff;
  const whole = new Uint8Array(await crypto.subtle.digest("SHA-256", container));
  const count = Math.ceil(size / segmentBytes);
  const segments = [];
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
    segments.push({ bytes: out, encodeId: (whole[0] + index) & 0x7f, name: `seg-${index + 1}of${count}.pkc` });
  }

  const sender = new Worker("/src/cimbar-send-worker.js");
  const wait = (type) =>
    new Promise((resolve, reject) => {
      const on = (e) => {
        if (e.data.type === "error") reject(new Error(e.data.error));
        if (e.data.type !== type) return;
        sender.removeEventListener("message", on);
        resolve(e.data);
      };
      sender.addEventListener("message", on);
    });
  const off = document.createElement("canvas").transferControlToOffscreen();
  const readyP = wait("ready");
  sender.postMessage({ type: "init", canvas: off }, [off]);
  const ready = await readyP;
  if (!ready.ok) throw new Error(`sender: ${ready.error}`);

  const cam = window.__camCanvas;
  const ctx = cam.getContext("2d");
  const el = (hook) => document.querySelector(`[data-pk="${hook}"]`);
  const state = () => el("app").dataset.state;
  const got = (index) => {
    if (count === 1) return state() === "complete";
    return el("scan-list")?.children[index]?.dataset.got === "true" || state() === "complete";
  };

  const t0 = performance.now();
  const shown = [];
  const position = new Map();
  // 묶음 하나에 넉넉히 — PC 의 dwell(필요 프레임 × 1.5)보다 크게.
  const cap = Math.ceil(segmentBytes / 7428) * 4 + 40;
  for (const index of order) {
    if (state() === "complete") break;
    const seg = segments[index];
    const skip = position.get(index) || 0;
    const loaded = wait("loaded");
    const copy = seg.bytes.slice();
    sender.postMessage({ type: "load", bytes: copy.buffer, name: seg.name, encodeId: seg.encodeId, skip }, [copy.buffer]);
    const res = await loaded;
    if (!res.ok) throw new Error(`load: ${res.error}`);
    let n = 0;
    while (n < cap && !got(index)) {
      const stepped = wait("stepped");
      sender.postMessage({ type: "step" });
      const { bitmap } = await stepped;
      // PC 화면: 검은 판 위의 코드. 판 둘레는 책상(회색)이다.
      const x = (cam.width - codePx) / 2;
      const y = (cam.height - codePx) / 2;
      ctx.fillStyle = "#5a5a5a";
      ctx.fillRect(0, 0, cam.width, cam.height);
      ctx.fillStyle = "#000";
      ctx.fillRect(x - 24, y - 24, codePx + 48, codePx + 48);
      ctx.drawImage(bitmap, x, y, codePx, codePx);
      bitmap.close();
      n += 1;
      window.__phone.frames += 1;
      await new Promise((r) => setTimeout(r, 1000 / fps));
    }
    position.set(index, skip + n);
    shown.push({ index: index + 1, frames: n, got: got(index) });
  }
  sender.terminate();

  // 결과 화면까지 가면 저장을 눌러 armor 텍스트를 받아 본다.
  const deadline = performance.now() + 10_000;
  while (state() !== "complete" && performance.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  const result = { state: state(), shown, ms: Math.round(performance.now() - t0), frames: window.__phone.frames };
  result.summary = el("result-summary")?.textContent ?? "";
  result.constraints = window.__phone.constraints;
  if (result.state !== "complete") {
    result.scanTotal = el("scan-total")?.textContent;
    result.bar = el("scan-bar-label")?.textContent;
    result.note = el("scan-bar-note")?.textContent;
    result.status = el("scan-status")?.textContent;
    return result;
  }
  el("scan-save").click();
  const saveDeadline = performance.now() + 10_000;
  while (!/^저장했습니다/.test(el("result-note").textContent) && performance.now() < saveDeadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const text = window.__phone.written.map((w) => w.data).join("");
  const { armorFromBytes } = await import("/mobile/www/armor.js");
  result.saved = el("result-note").textContent;
  result.textOk = text === (await armorFromBytes(container));
  return result;
}
