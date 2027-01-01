// `app.js` 의 배선을 카메라 없이 검증한다.
//
//   npm install && npm test
//
// `index.html` 을 jsdom 에 올리고, 네이티브(`window.Capacitor`)·카메라(`navigator.mediaDevices`)·
// 화면 코드 수신기(`globalThis.PackerCimbarReceiver`)를 가짜로 바꿔치기한 뒤 `app.js` 를 그대로
// 실행한다 (데스크톱 `tests/frontend.test.js` 가 `window.__TAURI__` 와 `PackerCimbarSender` 를
// 바꿔치기하는 것과 같은 방식이다). 덕분에 자동 시작, 묶음 모으기, 진행 표시, 완료 전환, 파일
// 저장·풀기까지 기기 없이 확인된다.
//
// 가짜 수신기는 파일(= PKC1 봉투를 쓴 묶음)을 곧바로 내놓는다. 실제 WASM 으로 PC 송신기와 맞물려
// 도는 것은 `scripts/cimbar-e2e.mjs` 가, 워커 배선은 `tests/cimbar.test.js` 가 본다.
//
// jsdom 이 없으면 이 파일은 건너뛴다 — 다른 테스트들은 의존성이 없어서 설치 없이도 돌아야 하고,
// 그 성질을 지키려고 여기만 선택적으로 둔다.

import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

let JSDOM = null;
try {
  ({ JSDOM } = await import("jsdom"));
} catch {
  // 아래 describe 가 건너뛴다.
}

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const unhex = (text) =>
  Uint8Array.from({ length: text.length / 2 }, (_, i) => Number.parseInt(text.slice(i * 2, i * 2 + 2), 16));

// Rust 가 만든 골든 픽스처 — 1,000 B 컨테이너를 300 B 씩 4묶음으로 (`src-tauri/tests/cimbar_format.rs`).
const golden = JSON.parse(fs.readFileSync(path.join(root, "tests", "fixtures", "cimbar-envelope.json"), "utf8"));
const SOURCE = unhex(golden.source);
const SEGMENTS = golden.segments.map((s) => ({ name: s.name, encodeId: s.encodeId, bytes: unhex(s.bytes) }));

// '풀어서 저장' 의 입력. 실제 묶기와 같은 길을 지난 컨테이너다 (`src-tauri/tests/unpack_format.rs`).
const unpackGolden = JSON.parse(
  fs.readFileSync(path.join(root, "tests", "fixtures", "unpack-container.json"), "utf8"),
);
const UNPACK_CONTAINER = new Uint8Array(Buffer.from(unpackGolden.armor.split("\n")[1], "base64"));
const { memoryFilesystem } = await import("./memory-fs.js");

// 타이밍을 여기에 다시 적지 않는다. `export.js` 가 바뀌면 테스트가 함께 움직여야 한다.
const { BUSY_DELAY_MS, BUSY_HOLD_MS } = await import("../www/export.js");
const BEGIN = "-----BEGIN PACKER CONTAINER-----";
const END = "-----END PACKER CONTAINER-----";

/** `armor::wrap_single_line()` 의 참조 구현. */
const armored = (bytes) => `${BEGIN}\n${Buffer.from(bytes).toString("base64")}\n${END}\n`;

const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest();

/** 컨테이너를 `size` 씩 잘라 PKC1 봉투를 씌운다 (`cimbar.rs` 의 `segment()` 와 같다). */
function envelopes(container, size = container.length) {
  const whole = sha(container);
  const count = Math.ceil(container.length / size);
  return Array.from({ length: count }, (_, index) => {
    const offset = index * size;
    const body = container.subarray(offset, Math.min(offset + size, container.length));
    const out = new Uint8Array(96 + body.length);
    const view = new DataView(out.buffer);
    out.set([0x50, 0x4b, 0x43, 0x31], 0);
    out[4] = 1;
    view.setUint16(6, index, true);
    view.setUint16(8, count, true);
    view.setBigUint64(16, BigInt(container.length), true);
    view.setBigUint64(24, BigInt(offset), true);
    out.set(whole, 32);
    out.set(sha(body), 64);
    out.set(body, 96);
    return { bytes: out, encodeId: (whole[0] + index) & 0x7f };
  });
}

/** 묶음 하나짜리 작은 결과. */
const SMALL = Uint8Array.from({ length: 900 }, (_, i) => (i * 37 + 11) % 256);
const [SMALL_SEGMENT] = envelopes(SMALL);

/** `app.js` 는 모듈 캐시를 타므로 테스트마다 다른 주소로 불러 새 인스턴스를 만든다. */
let instance = 0;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

/**
 * jsdom 창과 가짜 네이티브·카메라·수신기를 세우고 `app.js` 를 실행한다.
 *
 * @param {{permission?: string, cameraError?: string, noCamera?: boolean, decoderError?: string,
 *          platform?: string, memfs?: boolean, slowWriteMs?: number, failWrite?: string[],
 *          share?: boolean, shareError?: string, activityType?: string}} options
 */
async function boot(options = {}) {
  const html = fs.readFileSync(path.join(root, "www", "index.html"), "utf8");
  const dom = new JSDOM(html, { url: "https://localhost/" });

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  // jsdom 은 미디어 재생을 구현하지 않는다 (부르면 콘솔에 "Not implemented" 를 남긴다).
  dom.window.HTMLMediaElement.prototype.play = async function play() {};
  dom.window.HTMLMediaElement.prototype.pause = function pause() {};

  const log = [];
  const written = [];
  const appended = [];
  const shared = [];

  // ------------------------------------------------------------ 카메라
  const camera = { opened: 0, stopped: 0, constraints: null };
  const nav = {
    hardwareConcurrency: 4,
    permissions: { query: async () => ({ state: options.permission ?? "granted" }) },
  };
  if (!options.noCamera) {
    nav.mediaDevices = {
      getUserMedia: async (constraints) => {
        camera.constraints = constraints;
        if (options.cameraError) throw Object.assign(new Error(options.cameraError), { name: options.cameraError });
        camera.opened += 1;
        log.push(["camera"]);
        return {
          getTracks: () => [
            {
              stop: () => {
                camera.stopped += 1;
                log.push(["cameraStop"]);
              },
            },
          ],
        };
      },
    };
  }
  Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true, writable: true });

  // ------------------------------------------------------------ 화면 코드 수신기
  const decoders = [];
  globalThis.PackerCimbarReceiver = {
    createCimbarDecoder(opts) {
      const fake = {
        opts,
        closed: false,
        forgotten: [],
        stats: { frames: 0, scanned: 0, read: 0, staleEncodeId: null, decoded: 0, found: 0, fresh: 0, stale: 0, current: null, inFlight: 0, partials: [] },
      };
      const ready = options.decoderError ? Promise.reject(new Error(options.decoderError)) : Promise.resolve();
      fake.decoder = {
        ready,
        push: () => true,
        stats: () => ({ ...fake.stats, partials: fake.stats.partials.map((p) => ({ ...p })) }),
        reset: async () => {},
        forget: async (id) => {
          fake.forgotten.push(id);
        },
        close: () => {
          fake.closed = true;
          log.push(["decoderClose"]);
        },
      };
      decoders.push(fake);
      log.push(["decoder"]);
      return fake.decoder;
    },
    startFramePump(video, decoder) {
      log.push(["pump", video?.dataset?.pk, decoder === decoders.at(-1)?.decoder]);
      return () => log.push(["pumpStop"]);
    },
  };

  // ------------------------------------------------------------ 네이티브
  // '풀어서 저장' 은 폴더를 만들고 옮기고 지운다. 그 결과를 물어야 해서 상태를 들고 있는
  // 메모리 파일 시스템을 쓴다. `slowWriteMs` 는 풀어내는 동안 막대가 뜨게 하려는 것이다.
  const memory = options.memfs ? memoryFilesystem() : null;
  if (memory && options.slowWriteMs) {
    const write = memory.api.writeFile;
    memory.api.writeFile = async (given) => {
      await new Promise((r) => setTimeout(r, options.slowWriteMs));
      return write(given);
    };
  }

  globalThis.Capacitor = {
    Plugins: {
      Filesystem: memory?.api ?? {
        writeFile: async (given) => {
          if ((options.failWrite ?? []).includes(given.directory)) {
            throw new Error(`denied: ${given.directory}`);
          }
          if (options.slowWriteMs) await new Promise((r) => setTimeout(r, options.slowWriteMs));
          written.push(given);
          return { uri: `file:///${given.directory}/${given.path}` };
        },
        appendFile: async (given) => appended.push(given),
        deleteFile: async (given) => log.push(["deleteFile", given]),
      },
      Share: {
        canShare: async () => ({ value: options.share !== false }),
        share: async (given) => {
          if (options.shareError) throw new Error(options.shareError);
          shared.push(given);
          return { activityType: options.activityType ?? "" };
        },
      },
      Haptics: {
        impact: async () => log.push(["buzz"]),
        notification: async ({ type }) => log.push(["buzz", type]),
      },
      KeepAwake: {
        keepAwake: async () => log.push(["awake"]),
        allowSleep: async () => log.push(["sleep"]),
      },
    },
    getPlatform: () => options.platform ?? "android",
  };

  instance += 1;
  await import(`${path.join(root, "www", "app.js")}?boot=${instance}`);

  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  await settle();
  await settle();

  const el = (hook) => dom.window.document.querySelector(`[data-pk="${hook}"]`);
  let nextFile = 1;

  const app = {
    dom,
    log,
    camera,
    decoders,
    memory,
    written,
    appended,
    shared,
    settle,
    el,
    /** 시간이 흐르게 둔다 — 진행 막대의 지연 표시나 계기를 확인할 때 쓴다. */
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    state: () => el("app").dataset.state,
    decoder: () => decoders.at(-1),
    /** 수신기가 파일(묶음) 하나를 되돌린 것처럼 먹인다. */
    receive: async (segment, id = nextFile++) => {
      app.decoder().opts.onFile({ name: `f${id}`, bytes: segment.bytes ?? segment, id });
      await settle();
      await settle();
    },
    /** 수신기의 진행 보고. `patch` 는 `stats()` 에 덮어쓴다. */
    progress: async (patch) => {
      const fake = app.decoder();
      Object.assign(fake.stats, patch);
      fake.opts.onProgress(fake.decoder.stats());
      await settle();
    },
    /** 저장·보내기 버튼을 누르되 **끝날 때까지 기다리지 않는다.** */
    press: (hook) => el(hook)?.click(),
    click: async (hook) => {
      el(hook)?.click();
      await settle();
    },
    /** 체크 상자를 사람이 누른 것처럼 바꾼다 (`change` 이벤트까지). */
    check: async (hook, on) => {
      const box = el(hook);
      box.checked = on;
      box.dispatchEvent(new dom.window.Event("change"));
      await settle();
    },
    /** 앱이 가려지거나 돌아온 것처럼. */
    visible: async (shown) => {
      Object.defineProperty(dom.window.document, "hidden", { value: !shown, configurable: true });
      dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
      await settle();
      await settle();
    },
    /** 조건이 설 때까지 기다린다. 풀기는 Argon2 와 여러 번의 쓰기를 지나 끝난다. */
    until: async (predicate, ms = 5000) => {
      const deadline = Date.now() + ms;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error("기다려도 끝나지 않았다");
        await new Promise((r) => setTimeout(r, 10));
      }
    },
  };
  return app;
}

/** 골든 픽스처의 네 묶음을 모두 받아 결과 화면까지 간다. */
async function receiveAll(app, segments = SEGMENTS) {
  for (const segment of segments) await app.receive(segment);
  await app.until(() => app.state() === "complete");
}

/** '풀어서 저장' 용 컨테이너를 세 묶음으로 받아 결과 화면까지 간다. */
async function collectGolden(app) {
  await receiveAll(app, envelopes(UNPACK_CONTAINER, 7_500));
}

describe("앱 배선", { skip: JSDOM ? false : "jsdom 이 없습니다 — npm install 후 다시" }, () => {
  before(() => {
    assert.ok(JSDOM, "jsdom");
  });

  // ------------------------------------------------------------ 시작

  it("권한이 이미 있으면 스스로 카메라를 열고 받기 시작한다", async () => {
    const app = await boot();
    assert.equal(app.state(), "scanning");
    assert.equal(app.camera.opened, 1);
    assert.equal(app.decoders.length, 1);
    // 프레임 펌프는 앱 안의 <video> 에서 떠서 방금 띄운 디코더로 넣는다.
    assert.deepEqual(app.log.find(([name]) => name === "pump"), ["pump", "scan-video", true]);
    assert.ok(app.log.some(([name]) => name === "awake"), "받는 동안 화면이 꺼지면 안 된다");
    assert.equal(app.el("scan-progress").textContent, "0%");
    assert.match(app.el("scan-total").textContent, /비추면 바로 받기 시작합니다/);
    assert.equal(app.el("scan-list").hidden, true, "묶음 수를 모르면 칩이 없다");
  });

  it("뒤 카메라를 4K 로 바란다", async () => {
    // 화면 코드는 타일이 촘촘해서 해상도가 곧 인식률이다.
    const app = await boot();
    const { video } = app.camera.constraints;
    assert.deepEqual(video.facingMode, { ideal: "environment" });
    assert.deepEqual(video.width, { ideal: 3840 });
    assert.deepEqual(video.height, { ideal: 2160 });
  });

  it("권한을 아직 안 받았으면 물어보기 전에 설명을 먼저 보여 준다", async () => {
    const app = await boot({ permission: "prompt" });
    assert.equal(app.state(), "idle");
    assert.equal(app.camera.opened, 0);
    assert.match(app.el("perm-note").textContent, /카메라 권한을 물어봅니다/);
    assert.equal(app.el("scan-start").textContent.trim(), "화면 코드 받기", "PC 안내 문구와 같은 이름");

    await app.click("scan-start");
    assert.equal(app.state(), "scanning");
  });

  it("권한을 거절하면 어디서 켜는지 알려 준다", async () => {
    const android = await boot({ permission: "prompt", cameraError: "NotAllowedError" });
    await android.click("scan-start");
    assert.equal(android.state(), "denied");
    assert.match(android.el("perm-note").textContent, /설정 → 애플리케이션 → Packer Scanner → 권한/);
    assert.equal(android.decoders.length, 0, "카메라 없이 워커를 띄우지 않는다");

    const ios = await boot({ permission: "prompt", cameraError: "NotAllowedError", platform: "ios" });
    await ios.click("scan-start");
    assert.match(ios.el("perm-note").textContent, /설정 → Packer Scanner → 카메라/);
  });

  it("카메라를 다른 앱이 쓰고 있으면 그렇게 말한다", async () => {
    const app = await boot({ permission: "prompt", cameraError: "NotReadableError" });
    await app.click("scan-start");
    assert.equal(app.state(), "idle");
    assert.equal(app.el("scan-error").hidden, false);
    assert.match(app.el("scan-error").textContent, /다른 앱이 카메라를 쓰고 있습니다/);
  });

  it("카메라를 쓸 수 없는 화면이면 시작 버튼을 잠근다", async () => {
    const app = await boot({ noCamera: true });
    assert.equal(app.state(), "unsupported");
    assert.equal(app.el("scan-start").disabled, true);
    assert.match(app.el("perm-note").textContent, /앱 안에서 열어 주세요/);
  });

  it("WASM 을 못 띄우면 카메라를 놓고 이유를 말한다", async () => {
    const app = await boot({ decoderError: "메모리가 모자랍니다" });
    await app.until(() => app.state() === "idle");
    assert.equal(app.camera.stopped, 1);
    assert.match(app.el("scan-error").textContent, /화면 코드를 풀 준비를 하지 못했습니다: 메모리가 모자랍니다/);
  });

  // ------------------------------------------------------------ 모으기

  it("묶음 하나짜리 결과는 받는 즉시 끝나고 카메라와 워커를 놓는다", async () => {
    const app = await boot();
    await app.receive(SMALL_SEGMENT);
    await app.until(() => app.state() === "complete");

    assert.equal(app.camera.stopped, 1, "카메라를 놓아야 한다");
    assert.ok(app.log.some(([name]) => name === "pumpStop"));
    assert.equal(app.decoder().closed, true, "워커(각 128 MiB)를 내려야 한다");
    assert.equal(app.el("result-summary").textContent, "모두 받았습니다 — 900 B");
  });

  it("뒤섞인 순서로 묶음을 모으고, 남은 묶음을 PC 에 옮겨 칠 수 있게 보여 준다", async () => {
    const app = await boot();

    await app.receive(SEGMENTS[2]);
    assert.equal(app.el("scan-progress").textContent, "1 / 4");
    // PC 의 '남은 묶음만 보내기' 칸이 이 표기를 그대로 받는다 (`src/main.js` 의 parsePageList).
    assert.equal(app.el("scan-total").textContent, "남은 묶음 1~2, 4");
    // PC 는 폰이 다 받았는지 모른다. 사람이 넘겨야 하므로 완료 진동과 함께 무엇을 누를지 말한다.
    assert.equal(app.el("scan-status").textContent, "3번 묶음 완료 — PC 에서 '다음 묶음'(→)을 눌러 주세요");
    assert.equal(app.el("scan-status").dataset.tone, "done");
    assert.deepEqual(app.log.filter(([name]) => name === "buzz"), [["buzz", "SUCCESS"]]);

    const chips = [...app.el("scan-list").children];
    assert.equal(app.el("scan-list").hidden, false);
    assert.deepEqual(chips.map((c) => c.dataset.got), ["false", "false", "true", "false"]);
    assert.equal(chips[2].getAttribute("aria-label"), "3번 묶음 받음");

    await app.receive(SEGMENTS[0]);
    await app.receive(SEGMENTS[3]);
    // 바로 다음(1번)은 이미 받았다 — 그냥 '다음' 을 누르면 헛돈다. 번호로 말한다.
    assert.equal(app.el("scan-status").textContent, "4번 묶음 완료 — PC 에서 2번 묶음으로 넘겨 주세요");
    assert.equal(app.el("scan-total").textContent, "남은 묶음 2");
    assert.equal(app.state(), "scanning");

    await app.receive(SEGMENTS[1]);
    await app.until(() => app.state() === "complete");
    assert.equal(app.el("result-summary").textContent, "모두 받았습니다 — 1000 B (묶음 4개)");
  });

  it("다음 묶음이 비치기 시작하면 '넘겨 주세요' 를 지운다", async () => {
    const app = await boot();
    const part = (i, progress) => ({ id: 50 + i, encodeId: SEGMENTS[i].encodeId, size: 396, progress });
    await app.progress({ current: 50, partials: [part(0, 0.9)] });
    await app.receive(SEGMENTS[0], 50);
    await app.progress({ current: 50, partials: [] });
    assert.match(app.el("scan-status").textContent, /^1번 묶음 완료/);
    assert.equal(app.el("scan-bar-label").textContent, "다음 묶음을 기다리는 중…");

    await app.progress({ current: 51, partials: [part(1, 0.01)] });
    assert.equal(app.el("scan-status").textContent, "");
    assert.match(app.el("scan-bar-label").textContent, /^2번 묶음 받는 중 1%/);
  });

  it("덜 받은 채 다른 묶음으로 넘어가면 받아 둔 것이 남아 있다고 말한다", async () => {
    const app = await boot();
    const part = (i, progress) => ({ id: 50 + i, encodeId: SEGMENTS[i].encodeId, size: 396, progress });
    // 첫 묶음도 다 못 받아 번호를 모른다.
    await app.progress({ current: 50, partials: [part(0, 0.4)] });
    await app.progress({ current: 51, partials: [part(0, 0.4), part(1, 0.02)] });
    assert.match(app.el("scan-status").textContent, /^앞 묶음은 40% 까지 받아 두었습니다/);

    await app.receive(SEGMENTS[1], 51);
    await app.progress({ current: 52, partials: [part(0, 0.4), part(2, 0.83)] });
    await app.progress({ current: 53, partials: [part(0, 0.4), part(2, 0.83), part(3, 0.01)] });
    assert.match(app.el("scan-status").textContent, /^3번 묶음은 83% 까지 받아 두었습니다/);
    // 칩에도 남는다.
    const chips = [...app.el("scan-list").children];
    assert.equal(chips[2].style.getPropertyValue("--part"), "83%");
    assert.equal(chips[2].getAttribute("aria-label"), "3번 묶음 83% 받아 둠");
    assert.equal(chips[1].getAttribute("aria-label"), "2번 묶음 받음");
  });

  it("같은 묶음이 다시 와도 화면이 흔들리지 않는다", async () => {
    const app = await boot();
    await app.receive(SEGMENTS[0]);
    const status = app.el("scan-status").textContent;
    const buzzes = app.log.filter(([name]) => name === "buzz").length;

    for (let at = 0; at < 5; at += 1) await app.receive(SEGMENTS[0]);

    assert.equal(app.el("scan-progress").textContent, "1 / 4");
    assert.equal(app.el("scan-status").textContent, status, "중복은 문구도 바꾸지 않는다");
    assert.equal(app.log.filter(([name]) => name === "buzz").length, buzzes, "진동하지 않는다");
  });

  it("Packer 묶음이 아니면 알려 주기만 하고 모아 둔 것을 건드리지 않는다", async () => {
    const app = await boot();
    await app.receive(SEGMENTS[0]);
    await app.receive(new TextEncoder().encode("https://example.com/".repeat(10)));

    assert.equal(app.el("scan-status").textContent, "Packer 가 보낸 코드가 아닙니다.");
    assert.equal(app.el("scan-status").dataset.tone, "warn");
    assert.equal(app.el("scan-progress").textContent, "1 / 4");
    assert.equal(app.state(), "scanning");
  });

  it("손상된 묶음은 수신기가 잊게 해서 다시 받는다", async () => {
    const app = await boot();
    const bad = SEGMENTS[1].bytes.slice();
    bad[120] ^= 0xff;
    await app.receive(bad, 77);

    assert.deepEqual(app.decoder().forgotten, [77]);
    assert.match(app.el("scan-status").textContent, /같은 묶음을 다시 받습니다/);
    assert.equal(app.el("scan-progress").textContent, "0%", "아무것도 받지 않은 것이다");
  });

  it("다른 결과의 묶음은 섞지 않고, 원하면 그 결과로 새로 받는다", async () => {
    const app = await boot();
    await app.receive(SEGMENTS[0]);
    assert.equal(app.el("scan-restart").hidden, true);

    await app.receive(SMALL_SEGMENT);
    assert.match(app.el("scan-status").textContent, /다른 결과의 묶음입니다 \(지문 [0-9a-f]{16}\)/);
    assert.equal(app.el("scan-progress").textContent, "1 / 4", "받던 것을 잃으면 안 된다");
    assert.equal(app.el("scan-restart").hidden, false);

    // 방금 들어온 묶음을 버리지 않고 첫 묶음으로 쓴다 — 그것 하나로 끝나는 결과다.
    await app.click("scan-restart");
    await app.until(() => app.state() === "complete");
    assert.equal(app.el("result-summary").textContent, "모두 받았습니다 — 900 B");
    await app.click("scan-save");
    assert.equal(app.written[0].data, armored(SMALL));
  });

  // ------------------------------------------------------------ 진행 표시

  it("첫 묶음을 받는 동안에는 퍼센트와 크기를 말한다", async () => {
    const app = await boot();
    await app.progress({
      current: 5,
      fresh: 30,
      partials: [{ id: 5, encodeId: SEGMENTS[0].encodeId, size: 400, progress: 0.42 }],
    });

    assert.equal(app.el("scan-progress").textContent, "42%");
    assert.match(app.el("scan-total").textContent, /^첫 묶음을 받는 중/);
    assert.equal(app.el("scan-bar-label").textContent, "받는 중 42% · 약 400 B");
    assert.equal(app.el("scan-bar").getAttribute("aria-valuenow"), "42");
    assert.equal(app.el("scan-bar-fill").style.width, "42%");
  });

  it("묶음 수를 알고 나면 지금 받는 묶음의 번호를 말하고 칩에 표시한다", async () => {
    const app = await boot();
    await app.receive(SEGMENTS[0]);
    await app.progress({
      current: 9,
      partials: [{ id: 9, encodeId: SEGMENTS[2].encodeId, size: 396, progress: 0.25 }],
    });

    assert.equal(app.el("scan-progress").textContent, "1 / 4");
    assert.equal(app.el("scan-bar-label").textContent, "3번 묶음 받는 중 25% · 약 396 B");
    const chips = [...app.el("scan-list").children];
    assert.equal(chips[2].dataset.active, "true");
    assert.equal(chips[2].getAttribute("aria-label"), "3번 묶음 받는 중");
    assert.equal(chips[1].dataset.active, undefined);
  });

  it("다른 결과의 진행이나 이미 받은 묶음의 진행은 보이지 않는다", async () => {
    const app = await boot();
    await app.receive(SEGMENTS[0]);
    await app.progress({
      current: 3,
      partials: [
        { id: 3, encodeId: SEGMENTS[0].encodeId, size: 396, progress: 0.9 }, // 이미 받은 묶음
        { id: 4, encodeId: (SEGMENTS[3].encodeId + 3) & 0x7f, size: 396, progress: 0.8 }, // 범위 밖
      ],
    });
    assert.equal(app.el("scan-bar-label").textContent, "화면 코드를 찾는 중…");
    assert.equal(app.el("scan-bar-fill").style.width, "0%");
  });

  it("진행이 오르는 동안에는 이 묶음의 남은 시간을 말한다", async () => {
    // 계기는 1초마다 돈다. 1초에 0.2 씩 오르면 0.6 에서 남은 시간은 약 2초 — 십 초 단위로 끊는다.
    const app = await boot();
    const partial = { id: 1, encodeId: SEGMENTS[0].encodeId, size: 396, progress: 0.1 };
    await app.progress({ current: 1, fresh: 10, partials: [partial] });
    const bump = setInterval(() => {
      const fake = app.decoder();
      fake.stats.fresh += 10;
      fake.stats.partials = [{ ...partial, progress: Math.min(0.9, fake.stats.partials[0].progress + 0.05) }];
    }, 250);
    try {
      await app.until(() => /이 묶음 남은 시간 약 \d+초/.test(app.el("scan-bar-note").textContent), 4000);
    } finally {
      clearInterval(bump);
    }
  });

  it("얼마나 잘 읽히는지 네모와 글로 알려 준다", async () => {
    // 조금만 고쳐 대도 몇 배 빨라진다. 지금 자세가 좋은지 모르면 남은 시간만 보고 기다리게 된다.
    const app = await boot();
    const reticle = () => app.el("reticle").dataset.aim;
    await app.progress({
      current: 1,
      partials: [{ id: 1, encodeId: SEGMENTS[0].encodeId, size: 396, progress: 0.1 }],
    });
    let chunks = 12;
    const bump = setInterval(() => {
      const { stats } = app.decoder();
      stats.scanned += 1;
      stats.found += 1;
      stats.read += chunks;
      stats.fresh += 1;
    }, 50);
    try {
      await app.until(() => reticle() === "good", 3000);
      assert.match(app.el("scan-bar-note").textContent, /^잘 읽히고 있습니다/);
      chunks = 1;
      await app.until(() => reticle() === "weak", 6000);
      assert.match(app.el("scan-bar-note").textContent, /^드문드문 읽힙니다/);
    } finally {
      clearInterval(bump);
    }
    await app.until(() => reticle() === "none", 6000);
  });

  it("초당 받은 양을 말하고, '자세히' 에서 어디가 막혔는지 보여 준다", async () => {
    const app = await boot();
    const click = () => app.el("scan-diag-toggle").dispatchEvent(new globalThis.window.MouseEvent("click", { bubbles: true }));
    await app.progress({
      current: 1,
      workers: 2,
      input: { format: "NV12", width: 2160, height: 2160, source: { width: 3840, height: 2160 } },
      partials: [{ id: 1, encodeId: SEGMENTS[0].encodeId, size: 396, progress: 0.1 }],
    });
    assert.equal(app.el("scan-diag").hidden, true);
    click();
    assert.equal(app.el("scan-diag").hidden, false);
    assert.equal(app.el("scan-diag-toggle").getAttribute("aria-expanded"), "true");

    const bump = setInterval(() => {
      const { stats } = app.decoder();
      const add = { frames: 3, dropped: 1, scanned: 4, found: 3, hits: 2, read: 24, gained: 10, scanMs: 200, fresh: 24 };
      for (const [key, n] of Object.entries(add)) stats[key] = (stats[key] || 0) + n;
    }, 100);
    try {
      // 0.1초에 블록 10개(619 B) — 초당 약 60 KB.
      await app.until(() => /초당 [4-7]\d KB$/.test(app.el("scan-bar-label").textContent), 4000);
      const text = app.el("scan-diag").textContent;
      assert.match(text, /^카메라 3840×2160 → 2160 NV12 · 초당 \d+장$/m);
      assert.match(text, /^해독 50ms × 2 · 버림 25%$/m);
      assert.match(text, /^조각 50% 읽음 · 못 읽음 25% · 못 찾음 25%$/m);
    } finally {
      clearInterval(bump);
    }
    click();
    assert.equal(app.el("scan-diag").hidden, true);
  });

  it("진행이 서면 왜 서 있는지 가려서 말한다", async () => {
    // 3초 넘게 새 청크가 없으면 말하기 시작한다 (app.js 의 STALL_MS). 원인마다 할 일이 다르다.
    const app = await boot();
    await app.receive(SEGMENTS[0]);

    // 아무것도 안 보인다.
    await app.until(() => /초째 화면 코드가 보이지 않습니다/.test(app.el("scan-bar-note").textContent), 6000);

    // 코드는 보이는데 읽히지 않는다.
    let bump = setInterval(() => {
      app.decoder().stats.found += 1;
    }, 200);
    try {
      await app.until(() => /코드가 읽히지 않습니다/.test(app.el("scan-bar-note").textContent), 3000);
    } finally {
      clearInterval(bump);
    }

    // 읽히는데 이미 받은 묶음이다 — PC 에서 무엇을 눌러야 하는지 말한다.
    bump = setInterval(() => {
      app.decoder().stats.found += 1;
      app.decoder().stats.stale += 12;
      app.decoder().stats.staleEncodeId = SEGMENTS[0].encodeId;
    }, 200);
    try {
      await app.until(() => /이미 받은 묶음이 비치고 있습니다/.test(app.el("scan-bar-note").textContent), 3000);
    } finally {
      clearInterval(bump);
    }
    assert.match(app.el("scan-bar-note").textContent, /PC 에서 '다음 묶음'\(→\)을 눌러 주세요$/);
  });

  // ------------------------------------------------------------ 멈추기·이어 가기

  it("중단하면 카메라와 워커를 놓고 처음 화면으로 돌아간다 — 받은 묶음은 남긴다", async () => {
    const app = await boot();
    await app.receive(SEGMENTS[0]);
    await app.click("scan-stop");
    await app.settle();

    assert.equal(app.state(), "idle");
    assert.equal(app.camera.stopped, 1);
    assert.equal(app.decoder().closed, true);

    await app.click("scan-start");
    assert.equal(app.state(), "scanning");
    assert.equal(app.decoders.length, 2, "워커는 새로 띄운다");
    assert.equal(app.el("scan-progress").textContent, "1 / 4", "받은 묶음은 그대로다");
  });

  it("앱이 가려지면 카메라만 놓고, 돌아오면 같은 워커로 이어 받는다", async () => {
    const app = await boot();
    await app.visible(false);
    assert.equal(app.camera.stopped, 1);
    assert.equal(app.decoder().closed, false, "받던 묶음의 진행은 워커 안에 있다");

    await app.visible(true);
    assert.equal(app.state(), "scanning");
    assert.equal(app.camera.opened, 2);
    assert.equal(app.decoders.length, 1, "워커를 새로 띄우지 않는다");
  });

  // ------------------------------------------------------------ 결과

  it("저장하면 wrap_single_line 과 같은 텍스트가 나간다", async () => {
    const app = await boot();
    await receiveAll(app);

    await app.click("scan-save");

    assert.equal(app.written.length, 1);
    const [file] = app.written;
    assert.match(file.path, /^packer-\d{8}-\d{6}\.txt$/);
    assert.equal(file.directory, "DOCUMENTS");
    assert.equal(file.encoding, "utf8");
    // 받은 바이트를 armor 로 감싼 결과가 `armor::wrap_single_line()` 과 바이트 단위로 같아야 한다.
    assert.equal(file.data, armored(SOURCE));
    // 어디에 저장됐는지 반드시 알려 준다.
    assert.match(app.el("result-note").textContent, /^저장했습니다 — file:\/\/\/DOCUMENTS\/packer-/);
    // 입력칸에 보이던 이름 그대로 나가야 한다.
    assert.equal(app.el("save-name").value, file.path);
  });

  it("큰 결과는 텍스트를 통째로 만들지 않고 나눠 쓰지만, 이으면 같다", async () => {
    const big = Uint8Array.from({ length: 600_003 }, (_, i) => (i * 7 + (i >> 8)) % 256);
    const app = await boot();
    await receiveAll(app, envelopes(big, 300_000));

    await app.click("scan-save");
    await app.until(() => /^저장했습니다/.test(app.el("result-note").textContent));

    assert.equal(app.written.length, 1);
    assert.ok(app.appended.length >= 1, "나눠 써야 한다");
    const text = app.written[0].data + app.appended.map((a) => a.data).join("");
    assert.equal(text, armored(big));
  });

  it("완료 화면에 기본 파일 이름이 미리 채워진다", async () => {
    const app = await boot();
    await receiveAll(app);
    assert.match(app.el("save-name").value, /^packer-\d{8}-\d{6}\.txt$/);
  });

  it("이름을 고치면 그 이름으로 나간다", async () => {
    const app = await boot();
    await receiveAll(app);

    app.el("save-name").value = "내 결과";
    await app.click("scan-save");

    assert.equal(app.written[0].path, "내_결과.txt");
  });

  it("쓸 수 없는 글자는 저장하기 전에 고쳐서 보여 준다", async () => {
    // 조용히 고치면 나중에 파일을 못 찾는다. 입력칸에 되돌려 적는다.
    const app = await boot();
    await receiveAll(app);

    app.el("save-name").value = "a/b: c";
    await app.click("scan-save");

    assert.equal(app.el("save-name").value, "a_b_c.txt");
    assert.equal(app.written[0].path, "a_b_c.txt");
  });

  it("문서 폴더에 못 쓰면 다음 폴더로 내려가고 그 사실을 말해 준다", async () => {
    // 안드로이드 10 이하가 실제로 이 길로 온다.
    const app = await boot({ failWrite: ["DOCUMENTS"] });
    await receiveAll(app);

    await app.click("scan-save");

    assert.equal(app.written[0].directory, "EXTERNAL");
    assert.match(app.el("result-note").textContent, /앱을 지우면 함께 사라집니다/);
  });

  it("보내기는 캐시에 쓴 파일을 공유 시트로 넘긴다", async () => {
    const app = await boot({ activityType: "com.sec.android.app.myfiles" });
    await receiveAll(app);

    assert.equal(app.el("scan-share").hidden, false);
    await app.click("scan-share");

    assert.equal(app.written[0].directory, "CACHE");
    assert.equal(app.written[0].data, armored(SOURCE));
    assert.equal(app.shared.length, 1);
    assert.deepEqual(app.shared[0].files, [`file:///CACHE/${app.written[0].path}`]);
    assert.match(app.el("result-note").textContent, /^보냈습니다 \(com\.sec/);
  });

  it("앱을 고르는 동안에는 막대가 돌지 않는다", async () => {
    // 시트 뒤에서 도는 막대는 "진행 중" 이라는 또 다른 거짓말이다.
    const app = await boot({ slowWriteMs: BUSY_DELAY_MS + 150 });
    await receiveAll(app);

    app.press("scan-share");
    await app.wait(BUSY_DELAY_MS + 60);
    assert.equal(app.el("export-progress").hidden, false, "쓰는 동안에는 떠 있어야 한다");

    await app.wait(BUSY_DELAY_MS + BUSY_HOLD_MS + 300);
    assert.equal(app.el("export-progress").hidden, true);
    assert.equal(app.shared.length, 1);
  });

  it("보내기를 취소하면 취소했다고만 말한다", async () => {
    const app = await boot({ shareError: "Share canceled" });
    await receiveAll(app);

    await app.click("scan-share");

    assert.equal(app.el("result-note").textContent, "보내기를 취소했습니다.");
  });

  it("공유를 못 쓰는 기기에서는 보내기 버튼을 감춘다", async () => {
    // 뜻 없는 조작 도구는 잠그기보다 감춘다.
    const app = await boot({ share: false });
    await receiveAll(app);
    assert.equal(app.el("scan-share").hidden, true);
  });

  it("안내 문구는 플랫폼에 맞춘다", async () => {
    const ios = await boot({ platform: "ios" });
    await receiveAll(ios);
    assert.match(ios.el("save-hint").textContent, /파일에 저장/);

    const android = await boot({ platform: "android" });
    await receiveAll(android);
    assert.match(android.el("save-hint").textContent, /고른 앱이 정합니다/);
  });

  it("빨리 끝나는 저장에서는 진행 막대가 아예 보이지 않는다", async () => {
    // 밀리초짜리 작업에 막대를 띄우는 것은 거짓말이다. 작은 결과에서는 늘 이쪽이어야 한다.
    const app = await boot();
    await receiveAll(app);

    await app.click("scan-save");
    assert.equal(app.el("export-progress").hidden, true);

    // 지연 표시 시간이 지나고 나서도 뒤늦게 뜨면 안 된다.
    await app.wait(BUSY_DELAY_MS + 60);
    assert.equal(app.el("export-progress").hidden, true);
  });

  it("오래 걸리는 저장에서는 막대가 뜨고, 다 되면 거둔다", async () => {
    const app = await boot({ slowWriteMs: BUSY_DELAY_MS + 150 });
    await receiveAll(app);

    app.press("scan-save");
    await app.wait(BUSY_DELAY_MS + 60);

    const bar = app.el("export-progress");
    assert.equal(bar.hidden, false, "지연 시간이 지났으면 떠야 한다");
    assert.equal(bar.getAttribute("role"), "progressbar");
    // 총량을 아직 모르는 구간이다 — 훑고 지나가는 모양으로 둔다.
    assert.equal(app.el("export-progress-fill").dataset.indeterminate, "true");

    // 최소 표시 시간을 채운 뒤에 사라진다.
    await app.wait(BUSY_DELAY_MS + BUSY_HOLD_MS + 300);
    assert.equal(bar.hidden, true);
    assert.match(app.el("result-note").textContent, /^저장했습니다/);
  });

  it("저장하는 동안에는 두 버튼을 함께 잠근다", async () => {
    const app = await boot({ slowWriteMs: BUSY_DELAY_MS + 150 });
    await receiveAll(app);

    app.press("scan-save");
    await app.settle();
    assert.equal(app.el("scan-save").disabled, true);
    assert.equal(app.el("scan-share").disabled, true);

    await app.wait(BUSY_DELAY_MS + BUSY_HOLD_MS + 300);
    assert.equal(app.el("scan-save").disabled, false);
    assert.equal(app.el("scan-share").disabled, false);
  });

  it("새로 받기를 누르면 처음 상태로 돌아가 다시 받는다", async () => {
    const app = await boot();
    await receiveAll(app);
    assert.equal(app.state(), "complete");

    await app.click("scan-reset");

    assert.equal(app.state(), "scanning");
    assert.equal(app.el("scan-progress").textContent, "0%");
    assert.equal(app.el("scan-list").children.length, 0);
    assert.equal(app.decoders.length, 2, "워커를 새로 띄운다 — 앞 결과의 기억을 들고 가지 않는다");

    // 앞의 것과 다른 결과도 섞임 없이 받는다.
    await app.receive(SMALL_SEGMENT);
    await app.until(() => app.state() === "complete");
    assert.equal(app.el("result-summary").textContent, "모두 받았습니다 — 900 B");
  });

  // ------------------------------------------------------------ 풀어서 저장

  it("풀어서 저장은 고르는 기능이다 — 기본은 꺼짐이고 저장은 예전처럼 .txt 를 쓴다", async () => {
    const app = await boot({ memfs: true });
    await collectGolden(app);

    assert.equal(app.el("unpack-option").hidden, false);
    assert.equal(app.el("unpack-toggle").checked, false);
    assert.equal(app.el("unpack-fields").hidden, true);
    assert.equal(app.el("scan-save").textContent, "이 기기에 저장");

    await app.click("scan-save");
    await app.until(() => /^저장했습니다/.test(app.el("result-note").textContent));
    const files = app.memory.list("DOCUMENTS");
    assert.equal(files.length, 1);
    assert.match(files[0], /^packer-\d{8}-\d{6}\.txt$/);
    // 받은 컨테이너를 다시 armor 로 감싼 것이 묶을 때의 armor 와 같다.
    assert.equal(new TextDecoder().decode(app.memory.read("DOCUMENTS", files[0])), unpackGolden.armor);
  });

  it("고르면 암호와 폴더 칸이 나오고 버튼이 하는 일을 말한다", async () => {
    const app = await boot({ memfs: true });
    await collectGolden(app);

    await app.check("unpack-toggle", true);
    assert.equal(app.el("unpack-fields").hidden, false);
    assert.equal(app.el("scan-save").textContent, "풀어서 이 기기에 저장");
    assert.equal(app.el("unpack-dir").value, "Packer");
    assert.match(app.el("unpack-hint").textContent, /문서\(Documents\) → Packer 에 풉니다/);

    await app.check("unpack-toggle", false);
    assert.equal(app.el("unpack-fields").hidden, true);
    assert.equal(app.el("scan-save").textContent, "이 기기에 저장");
  });

  it("암호 없이 누르면 아무것도 쓰지 않고 암호를 달라고 한다", async () => {
    const app = await boot({ memfs: true });
    await collectGolden(app);
    await app.check("unpack-toggle", true);

    await app.click("scan-save");
    assert.equal(app.el("result-note").textContent, "암호화 키를 입력해 주세요.");
    assert.deepEqual(app.memory.list("DOCUMENTS"), []);
  });

  it("암호를 넣으면 고른 폴더에 원래 파일로 풀어 두고, 무엇을 어디에 풀었는지 말한다", async () => {
    const app = await boot({ memfs: true });
    await collectGolden(app);
    await app.check("unpack-toggle", true);

    app.el("unpack-key").value = unpackGolden.password;
    app.el("unpack-dir").value = "받은 파일/../2026";
    await app.click("scan-save");
    await app.until(() => /^풀/.test(app.el("result-note").textContent));

    const note = app.el("result-note").textContent;
    assert.match(note, /^풀었습니다 — 파일 7개 · 폴더 4개 · /, note);
    assert.match(note, /file:\/\/\/DOCUMENTS\/받은 파일\/2026/);
    // 폴더 이름을 고친 결과는 입력칸에 되돌려 적는다 — 파일 이름과 같은 규칙이다.
    assert.equal(app.el("unpack-dir").value, "받은 파일/2026");

    const files = app.memory.list("DOCUMENTS");
    for (const entry of unpackGolden.entries) {
      const want = `받은 파일/2026/${entry.path}${entry.kind === "dir" ? "/" : ""}`;
      assert.ok(files.includes(want), `${want} 가 없다`);
    }
    const memo = app.memory.read("DOCUMENTS", "받은 파일/2026/메모.txt");
    assert.equal(new TextDecoder().decode(memo), "두 번째 원본 — 낱개 파일\n");
    // 임시 폴더도, 암호화된 .txt 도 남지 않는다.
    assert.ok(!files.some((f) => f.includes(".packer-part-")), files.join("\n"));
    assert.ok(!files.some((f) => f.endsWith(".txt") && f.startsWith("packer-")));
    // 다 풀었으면 암호를 화면에 남겨 두지 않는다.
    assert.equal(app.el("unpack-key").value, "");
  });

  it("암호가 틀리면 그렇게만 말하고 아무것도 남기지 않는다 — 고쳐 다시 누르게 암호는 둔다", async () => {
    const app = await boot({ memfs: true });
    await collectGolden(app);
    await app.check("unpack-toggle", true);

    app.el("unpack-key").value = "틀린 암호";
    await app.click("scan-save");
    await app.until(() => /^풀지/.test(app.el("result-note").textContent));

    assert.equal(app.el("result-note").textContent, "풀지 못했습니다: 암호화 키가 올바르지 않습니다.");
    assert.deepEqual(app.memory.list("DOCUMENTS"), ["Packer/"]);
    assert.equal(app.el("unpack-key").value, "틀린 암호");
    assert.equal(app.el("scan-save").disabled, false);
  });

  it("푸는 동안에는 버튼과 고르는 칸을 함께 잠그고, 막대가 단계를 말한다", async () => {
    const app = await boot({ memfs: true, slowWriteMs: 60 });
    await collectGolden(app);
    await app.check("unpack-toggle", true);
    app.el("unpack-key").value = unpackGolden.password;

    app.press("scan-save");
    assert.equal(app.el("scan-save").disabled, true);
    assert.equal(app.el("scan-share").disabled, true);
    assert.equal(app.el("unpack-toggle").disabled, true);

    await app.until(() => !app.el("export-progress").hidden);
    await app.until(() => /^풀어내는 중/.test(app.el("export-progress-label").textContent));
    // 원래 파일의 크기를 사람이 읽는 단위로 적는다.
    assert.match(app.el("export-progress-label").textContent, /^풀어내는 중 \d+% · .+ \/ 349 KB$/);

    await app.until(() => /^풀었습니다/.test(app.el("result-note").textContent));
    await app.until(() => app.el("export-progress").hidden);
    assert.equal(app.el("scan-save").disabled, false);
    assert.equal(app.el("unpack-toggle").disabled, false);
  });

  it("iOS 에서는 '파일' 앱에서 찾는 길을 알려 준다", async () => {
    const app = await boot({ memfs: true, platform: "ios" });
    await collectGolden(app);
    await app.check("unpack-toggle", true);
    assert.match(app.el("unpack-hint").textContent, /'파일' 앱의 내 iPhone → Packer Scanner → Packer/);
  });

  it("새로 받기를 누르면 고른 것과 암호를 되돌린다", async () => {
    const app = await boot({ memfs: true });
    await collectGolden(app);
    await app.check("unpack-toggle", true);
    app.el("unpack-key").value = "적어 둔 암호";

    await app.click("scan-reset");
    assert.equal(app.el("unpack-toggle").checked, false);
    assert.equal(app.el("unpack-key").value, "");
    assert.equal(app.el("scan-save").textContent, "이 기기에 저장");
  });
});

process.on("exit", () => {
  if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
});
