// main.js 의 배선을 실제 창 없이 검증한다.
//
// index.html 을 jsdom 에 올리고 `window.__TAURI__` 를 가짜 브리지로 바꿔치기한 뒤 main.js 를
// 그대로 실행한다. 덕분에 탭 전환, 목록 렌더링, 버튼 활성화, 에러 표시, 텍스트 복사/붙여넣기,
// 그리고 무엇보다 **묶기에서 쓴 키가 풀기 탭으로 이어지는지** 를 사람 손 없이 확인할 수 있다.
//
//   pnpm test

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { JSDOM } from "jsdom";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const html = fs.readFileSync(path.join(root, "src", "index.html"), "utf8");
const mainJs = fs.readFileSync(path.join(root, "src", "main.js"), "utf8");

const BEGIN = "-----BEGIN PACKER CONTAINER-----";
const END = "-----END PACKER CONTAINER-----";

/** 실제 결과물과 같은 모양의 가짜 armor 텍스트. */
const ARMOR_TEXT = [BEGIN, "A".repeat(76), "B".repeat(76), "Cg==", END, ""].join("\r\n");

/**
 * 줄바꿈을 LF 로 맞춘다.
 *
 * `textarea.value` 는 DOM 규격상 CRLF 가 LF 로 정규화된다 (실제 브라우저도 같다). armor 리더가
 * LF 도 받아 주므로 기능에는 영향이 없고, 파일에서 직접 읽는 '전체 복사' 경로는 CRLF 그대로다.
 */
const lf = (text) => text.replace(/\r\n/g, "\n");

/** 다음 마이크로태스크/타이머까지 기다린다. main() 이 await 를 여러 번 하므로 몇 번 돌려준다. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 붙여넣기 확인은 250ms 모아서 보내므로 그만큼 기다려 준다. */
const settleDebounce = () => new Promise((resolve) => setTimeout(resolve, 320));

/**
 * 가짜 Tauri 브리지를 붙인 jsdom 창을 만들고 main.js 를 실행한다.
 *
 * @param {Record<string, Function>} handlers 명령 이름 → 응답 함수
 */
async function mount(handlers = {}, options = {}) {
  const dom = new JSDOM(html, {
    runScripts: "outside-only",
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const { window } = dom;

  const calls = [];
  const listeners = new Map();
  let dragDropHandler = null;

  window.__TAURI__ = {
    core: {
      invoke: async (name, args) => {
        calls.push({ name, args });
        const handler = handlers[name];
        if (!handler) throw { code: "Internal", message: `가짜 핸들러 없음: ${name}` };
        return handler(args);
      },
    },
    event: {
      listen: async (name, cb) => {
        listeners.set(name, cb);
        return () => listeners.delete(name);
      },
    },
    webview: {
      getCurrentWebview: () => ({
        onDragDropEvent: async (cb) => {
          dragDropHandler = cb;
          return () => {
            dragDropHandler = null;
          };
        },
      }),
    },
  };

  // 실제 송신기(`cimbar-send.js`)는 워커에서 WASM 을 돌리므로 jsdom 에서는 뜨지 않는다. index.html 의
  // <script> 도 이 설정에서는 실행되지 않으므로, 같은 전역에 가짜를 끼운다.
  const sender = fakeSender(options.sender);
  window.PackerCimbarSender = sender.factory;
  const fullscreen = [];
  window.__TAURI__.window = {
    getCurrentWindow: () => ({
      setFullscreen: async (on) => {
        fullscreen.push(on);
      },
    }),
  };

  window.eval(mainJs);
  window.dispatchEvent(new window.Event("DOMContentLoaded"));
  await settle();
  await settle();
  await settle();

  const hook = (name) => window.document.querySelector(`[data-pk="${name}"]`);

  return {
    dom,
    window,
    calls,
    hook,
    /** 훅이 화면에 보이는지 (hidden 속성 기준). */
    visible: (name) => {
      const node = hook(name);
      return Boolean(node) && !node.hidden;
    },
    text: (name) => hook(name)?.textContent ?? null,
    /** 반사 프로퍼티(.src)는 문서 URL 로 해석되어 속성을 지운 뒤에도 ""(null 아님)을 준다.
     *  "비운 게 아니라 속성을 제거했다" 는 getAttribute 로만 표현된다. */
    attr: (name, attribute) => hook(name)?.getAttribute(attribute) ?? null,
    value: (name) => hook(name)?.value ?? null,
    called: (name) => calls.some((c) => c.name === name),
    argsOf: (name) => calls.find((c) => c.name === name)?.args ?? null,
    click: async (name) => {
      hook(name).dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      await settle();
      await settle();
      await settle();
    },
    /** 자동 넘김처럼 시간이 흘러야 하는 것을 기다린다. */
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    type: async (name, value) => {
      const input = hook(name);
      input.value = value;
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      await settle();
    },
    /** 체크박스를 켜고 끈다. `click` 과 달리 상태를 직접 정해 두 번 누르는 실수를 없앤다. */
    check: async (name, on) => {
      const input = hook(name);
      input.checked = on;
      input.dispatchEvent(new window.Event("change", { bubbles: true }));
      await settle();
    },
    /** 텍스트 영역에 붙여넣고 확인 요청이 나가기까지 기다린다. */
    paste: async (name, value) => {
      const input = hook(name);
      input.value = value;
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      await settleDebounce();
      await settle();
      await settle();
    },
    drop: async (paths) => {
      assert.ok(dragDropHandler, "드래그 드롭 핸들러가 등록되지 않았다");
      dragDropHandler({ payload: { type: "drop", paths } });
      await settle();
      await settle();
      await settle();
    },
    dragOver: async () => {
      dragDropHandler({ payload: { type: "over" } });
      await settle();
    },
    dragLeave: async () => {
      dragDropHandler({ payload: { type: "leave" } });
      await settle();
    },
    emit: async (event, payload) => {
      const cb = listeners.get(event);
      assert.ok(cb, `${event} 리스너가 없다`);
      cb({ payload });
      await settle();
    },
    rows: () => Array.from(window.document.querySelectorAll('[data-pk="pack-list"] .row')),
    /** 가짜 송신기가 받은 일 (`fakeSender` 참고). */
    sender: sender.log,
    /** 창 API 의 setFullscreen 에 넘어간 값들. */
    fullscreen,
    /** 송신기가 프레임을 `n` 장 그린 것처럼 알린다. */
    frames: async (n) => {
      assert.ok(sender.log.live, "송신기가 아직 없다");
      sender.log.live.emit(n);
      await settle();
      await settle();
    },
    /** 키 하나를 누른다. `name` 이 없으면 문서에 보낸다. */
    key: async (name, key) => {
      const target = name ? hook(name) : window.document;
      target.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));
      await settle();
      await settle();
    },
    /** 고르기 칸의 값을 바꾼다. */
    select: async (name, value) => {
      const node = hook(name);
      node.value = value;
      node.dispatchEvent(new window.Event("change", { bubbles: true }));
      await settle();
    },
    settle: async () => {
      await settle();
      await settle();
    },
    /** 안쪽 탭을 누른다. `which` 는 data-input / data-result 값이다. */
    subtab: async (name, which) => {
      const button = Array.from(
        window.document.querySelectorAll(`[data-pk="${name}"]`),
      ).find((b) => b.dataset.input === which || b.dataset.result === which);
      assert.ok(button, `${name}=${which} 탭이 없다`);
      button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
      await settle();
      await settle();
    },
  };
}

/**
 * 가짜 cimbar 송신기.
 *
 * 실제 것은 워커에서 WASM 을 돌린다 — 그 왕복은 `scripts/cimbar-e2e.mjs` 가 브라우저에서 본다.
 * 여기서는 main.js 가 무엇을 언제 시키는지만 적어 둔다.
 */
function fakeSender({ failReady = null } = {}) {
  const log = { created: 0, loads: [], plays: [], pauses: 0, disposed: 0, live: null };
  const factory = {
    create(stage) {
      log.created += 1;
      const listeners = new Set();
      const handle = {
        stage,
        ready: failReady ? Promise.reject(new Error(failReady)) : Promise.resolve(),
        load: async (bytes, opts) => {
          log.loads.push({ bytes: new Uint8Array(bytes), ...opts });
        },
        play: (fps) => log.plays.push(fps),
        pause: () => {
          log.pauses += 1;
        },
        onFrame: (cb) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        dispose: () => {
          log.disposed += 1;
          listeners.clear();
        },
        emit: (n) => {
          for (let i = 0; i < n; i += 1) for (const cb of [...listeners]) cb(i + 1);
        },
      };
      handle.ready.catch(() => {});
      log.live = handle;
      return handle;
    },
  };
  return { factory, log };
}

const MiB = 1024 * 1024;
const FINGERPRINT = "0123456789abcdef";

/**
 * Rust 의 `CimbarPlan` 과 같은 모양.
 *
 * `frames_needed` 를 작게 두어 자동 넘김을 몇 프레임으로 시험한다 (실제 6 MiB 묶음은 약 850).
 * 묶음 하나면 300 KB, 여럿이면 6 MiB 씩 나눈 크기다.
 */
function cimbarPlan(count, { framesNeeded = 10 } = {}) {
  const segmentBytes = 6 * MiB;
  const total = count > 1 ? segmentBytes * (count - 1) + 1000 : 300 * 1024;
  return {
    total_bytes: total,
    segment_bytes: segmentBytes,
    fingerprint: FINGERPRINT,
    limit_bytes: 128 * MiB,
    segments: Array.from({ length: count }, (_, i) => ({
      index: i,
      bytes: 96 + (i < count - 1 ? segmentBytes : total - segmentBytes * (count - 1)),
      encode_id: (0x01 + i) & 0x7f,
      name: `packer-${FINGERPRINT}-${i + 1}of${count}.pkc`,
      frames_needed: framesNeeded,
    })),
  };
}

/** 묶음 봉투 하나 (머리 96 B + 본문 조금). main.js 는 앞 40 B 만 읽는다 (`cimbar.rs` 의 배치). */
function envelope(index, fingerprint = FINGERPRINT) {
  const bytes = new Uint8Array(96 + 8);
  bytes.set([0x50, 0x4b, 0x43, 0x31], 0); // "PKC1"
  bytes[4] = 1;
  bytes[6] = index & 0xff;
  bytes[7] = index >> 8;
  for (let i = 0; i < 8; i += 1) bytes[32 + i] = parseInt(fingerprint.slice(i * 2, i * 2 + 2), 16);
  bytes.fill(0xab, 96);
  return bytes.buffer;
}

/** 기본 카메라용 QR 한 장. jsdom 은 이미지를 디코드하지 않으므로 문자열이 src 로 가는지만 본다. */
const QR_SINGLE = { png_base64: "QRPNG1", png_modules: 100, ec_level: "M", text_bytes: 1024 };

const PACK_RESULT = {
  // 저장 위치를 나중에 묻게 되면서 결과는 **임시 폴더**에 먼저 앉는다. 사람이 고른 자리는
  // `save_container` 가 옮겨 적은 뒤에야 생긴다.
  dest: "C:\\temp\\packer-out-a1\\bundle.txt",
  container_bytes: 1024,
  original_bytes: 4096,
  file_count: 2,
  dir_count: 1,
  changed: [],
  skipped: [],
  preview: ARMOR_TEXT,
  preview_omitted: false,
  qr_single: QR_SINGLE,
};

/** 흔한 응답을 미리 채운 핸들러 모음. */
function handlers(overrides = {}) {
  return {
    scan_paths: async ({ paths }) => ({
      items: paths.map((p) => ({
        path: p,
        name: p.split(/[\\/]/).pop(),
        kind: /\.(txt|bin)$/.test(p) ? "file" : "dir",
        size: 2048,
        file_count: /\.(txt|bin)$/.test(p) ? 1 : 4,
      })),
      total_bytes: 2048 * paths.length,
      file_count: paths.length,
      dir_count: 0,
    }),

    cimbar_open: async () => cimbarPlan(1),
    cimbar_segment: async ({ index }) => envelope(index),
    cimbar_close: async () => null,

    inspect: async ({ path: p }) => ({
      source: "file",
      path: p,
      name: p.split(/[\\/]/).pop(),
      byte_size: 5000,
      armored: true,
      format_version: 1,
      kdf: "Argon2id",
      cipher: "AES-256-GCM",
      compression: "zstd",
      chunk_size: 1048576,
    }),

    inspect_text: async ({ text }) => {
      if (!text.includes(BEGIN)) {
        throw { code: "NotContainer", message: "이 파일은 이 프로그램으로 묶은 파일이 아닙니다." };
      }
      return {
        source: "text",
        path: null,
        name: "붙여넣은 텍스트",
        byte_size: text.length,
        armored: true,
        format_version: 1,
        kdf: "Argon2id",
        cipher: "AES-256-GCM",
        compression: "zstd",
        chunk_size: 1048576,
      };
    },

    pick_save_path: async () => "C:\\out\\bundle.txt",
    pick_dest_dir: async () => "C:\\out\\restored",
    pick_files_to_pack: async () => ["C:\\src\\picked.txt"],
    pick_folders_to_pack: async () => ["C:\\src\\folder"],
    pick_container: async () => "C:\\out\\bundle.txt",
    reveal: async () => null,
    copy_container_to_clipboard: async () => 4096,

    pack: async () => PACK_RESULT,
    pack_text: async () => PACK_RESULT,
    save_container: async () => 1024,

    unpack: async () => ({
      dest: "C:\\out\\restored",
      file_count: 2,
      dir_count: 1,
      total_bytes: 4096,
      skipped: [],
      hash_mismatch: [],
      renamed: [],
    }),

    unpack_text: async () => ({
      dest: "C:\\out\\restored",
      file_count: 2,
      dir_count: 1,
      total_bytes: 4096,
      skipped: [],
      hash_mismatch: [],
      renamed: [],
    }),

    ...overrides,
  };
}

let open = [];
afterEach(() => {
  for (const dom of open) dom.window.close();
  open = [];
});

async function boot(overrides, options) {
  const app = await mount(handlers(overrides), options);
  open.push(app.dom);
  return app;
}

/** 묶기를 끝까지 한 번 돌린다. */
async function packOnce(app, key = "열려라 참깨 2026!") {
  await app.drop(["C:\\src\\a.txt"]);
  await app.type("pack-key", key);
  await app.click("pack-submit");
}

describe("첫 화면", () => {
  it("묶기 탭만 보이고 풀기 패널은 숨어 있다", async () => {
    const app = await boot();
    const panels = Array.from(app.window.document.querySelectorAll('[data-pk="panel"]'));
    assert.equal(panels.find((p) => p.dataset.tab === "pack").hidden, false);
    assert.equal(panels.find((p) => p.dataset.tab === "unpack").hidden, true);
  });

  it("담긴 항목이 없으면 묶기 버튼이 잠겨 있다", async () => {
    const app = await boot();
    assert.equal(app.hook("pack-submit").disabled, true);
    assert.equal(app.hook("pack-clear").disabled, true);
    assert.equal(app.visible("pack-empty"), true);
    assert.equal(app.visible("pack-progress"), false);
    assert.equal(app.visible("pack-status"), false);
    // 결과 텍스트 영역은 묶기 전에는 나오지 않는다.
    assert.equal(app.visible("pack-output"), false);
  });

  it("'기억' 버튼이 어디에도 없다", async () => {
    const app = await boot();
    // 요청대로 제거했다. 문구로도, 훅으로도 남아 있지 않아야 한다.
    assert.equal(app.window.document.body.textContent.includes("기억"), false);
    assert.equal(app.window.document.querySelector('[data-pk="pack-remember"]'), null);
  });
});

describe("탭 전환", () => {
  it("풀기를 누르면 패널이 맞바뀐다", async () => {
    const app = await boot();
    const tabs = Array.from(app.window.document.querySelectorAll('[data-pk="tab"]'));
    const unpackTab = tabs.find((t) => t.dataset.tab === "unpack");
    unpackTab.dispatchEvent(new app.window.MouseEvent("click", { bubbles: true }));
    await settle();

    const panels = Array.from(app.window.document.querySelectorAll('[data-pk="panel"]'));
    assert.equal(panels.find((p) => p.dataset.tab === "pack").hidden, true);
    assert.equal(panels.find((p) => p.dataset.tab === "unpack").hidden, false);
    assert.equal(unpackTab.getAttribute("aria-selected"), "true");
  });
});

describe("묶기 목록", () => {
  it("드롭한 경로를 scan_paths 로 재서 행으로 그린다", async () => {
    const app = await boot();
    await app.drop(["C:\\src\\메모.txt", "C:\\src\\폴더"]);

    const rows = app.rows();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].querySelector('[data-field="name"]').textContent, "메모.txt");
    assert.equal(rows[1].querySelector('[data-field="name"]').textContent, "폴더");
    assert.match(rows[1].querySelector('[data-field="meta"]').textContent, /폴더 · 파일 4개/);
    assert.equal(app.visible("pack-empty"), false);
    assert.match(app.text("pack-summary"), /2개 항목/);
  });

  it("같은 경로를 다시 드롭해도 중복되지 않는다", async () => {
    const app = await boot();
    await app.drop(["C:\\src\\a.txt"]);
    await app.drop(["C:\\src\\a.txt"]);
    assert.equal(app.rows().length, 1);
  });

  it("행의 제거 버튼이 그 항목만 뺀다", async () => {
    const app = await boot();
    await app.drop(["C:\\src\\a.txt", "C:\\src\\b.bin"]);
    app
      .rows()[0]
      .querySelector('[data-pk="row-remove"]')
      .dispatchEvent(new app.window.MouseEvent("click", { bubbles: true }));
    await settle();

    const rows = app.rows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].querySelector('[data-field="name"]').textContent, "b.bin");
  });

  it("모두 비우기가 목록과 결과 텍스트를 함께 치운다", async () => {
    const app = await boot();
    await packOnce(app);
    assert.equal(app.visible("pack-output"), true);

    await app.click("pack-clear");
    assert.equal(app.rows().length, 0);
    assert.equal(app.visible("pack-empty"), true);
    assert.equal(app.visible("pack-output"), false, "지난 결과가 남아 있으면 헷갈린다");
  });

  it("드래그 중에는 드롭존이 강조된다", async () => {
    const app = await boot();
    await app.dragOver();
    assert.equal(app.hook("pack-dropzone").classList.contains("is-dragover"), true);
    await app.dragLeave();
    assert.equal(app.hook("pack-dropzone").classList.contains("is-dragover"), false);
  });
});

describe("암호화 키", () => {
  it("항목과 키가 모두 있어야 묶기 버튼이 열린다", async () => {
    const app = await boot();
    await app.drop(["C:\\src\\a.txt"]);
    assert.equal(app.hook("pack-submit").disabled, true, "키가 없으면 잠겨 있어야 한다");
    await app.type("pack-key", "열려라 참깨");
    assert.equal(app.hook("pack-submit").disabled, false);
  });

  it("보기 버튼이 키를 평문으로 바꾼다", async () => {
    const app = await boot();
    assert.equal(app.hook("pack-key").type, "password");
    await app.click("pack-key-toggle");
    assert.equal(app.hook("pack-key").type, "text");
    await app.click("pack-key-toggle");
    assert.equal(app.hook("pack-key").type, "password");
  });

  it("짧은 키에 경고를 띄운다", async () => {
    const app = await boot();
    await app.type("pack-key", "abc");
    assert.equal(app.visible("pack-key-strength"), true);
    assert.match(app.text("pack-key-strength"), /짧습니다/);
    await app.type("pack-key", "Zaq12wsx!열려라참깨");
    assert.equal(app.hook("pack-key-strength").dataset.level, "strong");
  });
});

describe("묶고 암호화하기", () => {
  it("경로와 키를 그대로 pack 에 넘긴다", async () => {
    const app = await boot();
    await app.drop(["C:\\src\\a.txt", "C:\\src\\b.bin"]);
    await app.type("pack-key", "열려라 참깨");
    await app.click("pack-submit");

    const args = app.argsOf("pack");
    assert.ok(args, "pack 이 호출되지 않았다");
    // jsdom 창의 배열은 프로토타입이 달라 strict 비교를 통과하지 못한다. 값만 본다.
    assert.deepEqual(Array.from(args.paths), ["C:\\src\\a.txt", "C:\\src\\b.bin"]);
    assert.equal(args.passphrase, "열려라 참깨");
  });

  it("묶기 전에는 저장 위치를 묻지 않는다", async () => {
    // 결과를 텍스트로 부칠지 휴대폰에 비출지는 크기를 알아야 정할 수 있고, 그 크기는 묶어 봐야
    // 나온다. 휴대폰에 비추고 말 것이었다면 파일은 애초에 만들 필요가 없었다.
    const app = await boot();
    await packOnce(app);

    assert.equal(app.called("pick_save_path"), false);
    assert.equal(app.argsOf("pack").dest, null);
    assert.equal(app.visible("pack-output"), true);
  });

  it("아직 저장되지 않았다는 것을 결과에 적는다", async () => {
    const app = await boot();
    await packOnce(app);

    assert.match(app.text("pack-save-note"), /아직 파일로 저장하지 않았습니다/);
    assert.equal(app.visible("pack-reveal"), false, "저장하기 전에는 열어 볼 자리가 없다");
  });

  it("성공하면 절약률과 안내를 보여 준다", async () => {
    const app = await boot();
    await packOnce(app);

    assert.equal(app.visible("pack-status"), true);
    assert.equal(app.hook("pack-status").dataset.kind, "ok");
    assert.match(app.text("pack-status"), /파일 2개를 텍스트로 묶었습니다/);
    assert.match(app.text("pack-status"), /75% 절약/);
  });

  it("실패하면 Rust 가 준 한국어 문장을 그대로 띄운다", async () => {
    const app = await boot({
      pack: async () => {
        throw { code: "Io", message: "D:\\x 를 만들 수 없습니다: 액세스가 거부되었습니다" };
      },
    });
    await packOnce(app);

    assert.equal(app.hook("pack-status").dataset.kind, "error");
    assert.match(app.text("pack-status"), /액세스가 거부되었습니다/);
    assert.equal(app.visible("pack-output"), false);
    assert.equal(app.visible("pack-cimbar"), false, "실패한 뒤 지난 보내기가 남으면 엉뚱한 것을 보낸다");
  });

  it("건너뛴 항목이 있으면 경고로 알린다", async () => {
    const app = await boot({
      pack: async () => ({
        dest: "C:\\out\\bundle.txt",
        container_bytes: 1024,
        original_bytes: 4096,
        file_count: 1,
        dir_count: 0,
        changed: ["a.txt"],
        skipped: ["C:\\src\\link — 링크는 담지 않습니다"],
        preview: ARMOR_TEXT,
        preview_omitted: false,
      }),
    });
    await packOnce(app, "pw123456");

    assert.equal(app.hook("pack-status").dataset.kind, "warn");
    assert.match(app.text("pack-status"), /크기가 변한 파일 1개/);
    assert.match(app.text("pack-status"), /담지 못한 항목 1개/);
  });
});

describe("입력 모드 — 파일 선택 / 텍스트 입력", () => {
  it("처음에는 파일 선택 모드로 선다", async () => {
    const app = await boot();
    const panels = Array.from(
      app.window.document.querySelectorAll('[data-pk="pack-input-panel"]'),
    );
    assert.equal(panels.find((p) => p.dataset.input === "files").hidden, false);
    assert.equal(panels.find((p) => p.dataset.input === "text").hidden, true);
  });

  it("텍스트 입력으로 바꾸면 드롭존 대신 글 칸이 선다", async () => {
    const app = await boot();
    await app.subtab("pack-input-tab", "text");

    const panels = Array.from(
      app.window.document.querySelectorAll('[data-pk="pack-input-panel"]'),
    );
    assert.equal(panels.find((p) => p.dataset.input === "files").hidden, true);
    assert.equal(panels.find((p) => p.dataset.input === "text").hidden, false);
  });

  it("텍스트 모드에서는 글과 키가 모두 있어야 묶기가 열린다", async () => {
    const app = await boot();
    await app.subtab("pack-input-tab", "text");
    await app.type("pack-key", "pw123456");
    assert.equal(app.hook("pack-submit").disabled, true, "빈 글로는 묶을 것이 없다");

    await app.type("pack-text", "  \n  ");
    assert.equal(app.hook("pack-submit").disabled, true, "공백만 있는 것도 빈 글이다");

    await app.type("pack-text", "옮길 메모 한 줄");
    assert.equal(app.hook("pack-submit").disabled, false);
  });

  it("적은 글을 pack_text 로 넘긴다 — 임시 파일을 거치지 않는다", async () => {
    const app = await boot();
    await app.subtab("pack-input-tab", "text");
    await app.type("pack-text-name", "회의록");
    await app.type("pack-text", "첫 줄\n둘째 줄");
    await app.type("pack-key", "pw123456");
    await app.click("pack-submit");

    const args = app.argsOf("pack_text");
    assert.ok(args, "pack_text 가 호출되지 않았다");
    assert.equal(args.text, "첫 줄\n둘째 줄");
    assert.equal(args.name, "회의록");
    assert.equal(args.passphrase, "pw123456");
    assert.equal(args.dest, null);
    assert.equal(app.called("pack"), false, "파일 쪽 명령이 함께 불리면 안 된다");
  });

  it("이름을 비워 두면 Rust 가 기본 이름을 정하게 둔다", async () => {
    const app = await boot();
    await app.subtab("pack-input-tab", "text");
    await app.type("pack-text", "이름 없는 메모");
    await app.type("pack-key", "pw123456");
    await app.click("pack-submit");

    // 빈 문자열이 아니라 null 이다. 기본값을 JS 에 한 번 더 적어 두면 언젠가 어긋난다.
    assert.equal(app.argsOf("pack_text").name, null);
  });

  it("글자 수를 세어 준다 — 묶기 전에 크기를 가늠할 유일한 숫자다", async () => {
    const app = await boot();
    await app.subtab("pack-input-tab", "text");
    assert.equal(app.text("pack-text-count"), "");
    await app.type("pack-text", "12345");
    assert.match(app.text("pack-text-count"), /5자/);
  });

  it("모드를 오가도 담아 둔 것이 사라지지 않는다", async () => {
    const app = await boot();
    await app.drop(["C:\\src\\a.txt"]);
    await app.subtab("pack-input-tab", "text");
    await app.type("pack-text", "지워지면 안 되는 글");
    await app.subtab("pack-input-tab", "files");

    assert.equal(app.rows().length, 1, "파일 목록이 사라졌다");
    await app.subtab("pack-input-tab", "text");
    assert.equal(app.value("pack-text"), "지워지면 안 되는 글");
  });

  it("파일이 담겨 있어도 텍스트 모드에서는 글만 묶는다", async () => {
    const app = await boot();
    await app.drop(["C:\\src\\a.txt"]);
    await app.subtab("pack-input-tab", "text");
    await app.type("pack-text", "이것만 묶는다");
    await app.type("pack-key", "pw123456");
    await app.click("pack-submit");

    assert.equal(app.called("pack"), false);
    assert.equal(app.argsOf("pack_text").text, "이것만 묶는다");
  });

  it("'모두 비우기' 는 파일 목록만 비운다", async () => {
    const app = await boot();
    await app.subtab("pack-input-tab", "text");
    await app.type("pack-text", "남아 있어야 하는 글");
    await app.subtab("pack-input-tab", "files");
    await app.drop(["C:\\src\\a.txt"]);
    await app.click("pack-clear");

    assert.equal(app.rows().length, 0);
    assert.equal(app.value("pack-text"), "남아 있어야 하는 글");
  });
});

describe("결과 모드 — 텍스트 / 휴대폰 탭", () => {
  it("묶고 나서야 결과 탭이 뜨고, 텍스트 쪽이 먼저 열린다", async () => {
    const app = await boot();
    assert.equal(app.visible("pack-result"), false);

    await packOnce(app);
    assert.equal(app.visible("pack-result"), true);
    const panels = Array.from(
      app.window.document.querySelectorAll('[data-pk="pack-result-panel"]'),
    );
    assert.equal(panels.find((p) => p.dataset.result === "text").hidden, false);
    assert.equal(panels.find((p) => p.dataset.result === "phone").hidden, true);
    assert.equal(app.called("cimbar_open"), false, "휴대폰 탭에 들어오기 전에는 열지 않는다");
  });

  it("휴대폰 탭으로 옮기면 보내기 쪽이 열린다", async () => {
    const app = await boot();
    await packOnce(app);
    await app.subtab("pack-result-tab", "phone");

    const panels = Array.from(
      app.window.document.querySelectorAll('[data-pk="pack-result-panel"]'),
    );
    assert.equal(panels.find((p) => p.dataset.result === "phone").hidden, false);
    assert.equal(panels.find((p) => p.dataset.result === "text").hidden, true);
    assert.equal(app.visible("pack-cimbar"), true);
  });

  it("'파일로 저장' 이 위치를 묻고 그 자리로 옮겨 적는다", async () => {
    const app = await boot();
    await packOnce(app);
    assert.equal(app.called("pick_save_path"), false, "묶을 때는 묻지 않는다");

    await app.click("pack-save");

    assert.ok(app.argsOf("pick_save_path").suggestedName.endsWith(".txt"));
    // 경로를 Rust 로 넘기지 않는다 — 원본은 Rust 가 붙잡고 있는 결과 하나뿐이다.
    assert.deepEqual(Object.keys(app.argsOf("save_container")), ["dest"]);
    assert.equal(app.argsOf("save_container").dest, "C:\\out\\bundle.txt");
    assert.match(app.text("pack-save-note"), /C:\\out\\bundle\.txt/);
    assert.match(app.text("pack-save-note"), /저장했습니다/);
    assert.equal(app.visible("pack-reveal"), true);
  });

  it("저장 위치를 취소하면 아무것도 옮기지 않는다", async () => {
    const app = await boot({ pick_save_path: async () => null });
    await packOnce(app);
    await app.click("pack-save");

    assert.equal(app.called("save_container"), false);
    // 묶은 결과 자체는 그대로 있다 — 취소한 것은 저장이지 묶기가 아니다.
    assert.equal(app.visible("pack-output"), true);
    assert.match(app.text("pack-save-note"), /아직 파일로 저장하지 않았습니다/);
  });

  it("저장에 실패하면 이유를 그대로 띄운다", async () => {
    const app = await boot({
      save_container: async () => {
        throw { code: "Io", message: "D:\\x 로 저장할 수 없습니다: 액세스가 거부되었습니다" };
      },
    });
    await packOnce(app);
    await app.click("pack-save");

    assert.equal(app.hook("pack-status").dataset.kind, "error");
    assert.match(app.text("pack-status"), /액세스가 거부되었습니다/);
    assert.equal(app.visible("pack-reveal"), false);
  });

  it("저장한 뒤 입력 모드를 바꿔도 열어 볼 자리가 남는다", async () => {
    const app = await boot();
    await packOnce(app);
    await app.click("pack-save");
    await app.subtab("pack-input-tab", "text");

    assert.equal(app.visible("pack-reveal"), true, "저장해 둔 파일로 가는 길이 끊기면 안 된다");
    assert.match(app.text("pack-save-note"), /저장했습니다/);
  });

  it("다시 묶으면 저장 표시가 처음으로 돌아간다", async () => {
    const app = await boot();
    await packOnce(app);
    await app.click("pack-save");
    assert.equal(app.visible("pack-reveal"), true);

    await app.click("pack-submit");
    assert.match(app.text("pack-save-note"), /아직 파일로 저장하지 않았습니다/);
    assert.equal(app.visible("pack-reveal"), false, "지난 결과를 가리키는 자리가 남으면 안 된다");
  });
});

describe("텍스트 결과 — 요청의 핵심", () => {
  it("묶은 결과를 복사할 수 있는 텍스트로 보여 준다", async () => {
    const app = await boot();
    await packOnce(app);

    assert.equal(app.visible("pack-output"), true, "결과 텍스트가 보이지 않는다");
    const shown = app.value("pack-output-text");
    // 텍스트 에디터에 그대로 붙일 수 있는 형태여야 한다.
    assert.ok(shown.startsWith(BEGIN), `시작 표시가 없다: ${shown.slice(0, 40)}`);
    assert.ok(shown.trimEnd().endsWith(END), "끝 표시가 없다");
    assert.equal(lf(shown), lf(ARMOR_TEXT));
  });

  it("결과 텍스트 영역은 읽기 전용이고 선택할 수 있다", async () => {
    const app = await boot();
    await packOnce(app);
    const area = app.hook("pack-output-text");
    assert.equal(area.readOnly, true, "실수로 고쳐지면 풀 수 없게 된다");
    assert.equal(area.tagName, "TEXTAREA");
  });

  it("전체 복사가 파일 경로로 클립보드 명령을 부른다", async () => {
    const app = await boot();
    await packOnce(app);
    await app.click("pack-output-copy");

    // 본문을 IPC 로 한 번 더 넘기지 않고 Rust 가 파일에서 직접 읽어 올린다.
    const args = app.argsOf("copy_container_to_clipboard");
    assert.ok(args, "클립보드 명령이 호출되지 않았다");
    // 저장 전에는 임시 폴더의 것을 읽는다. 복사는 저장과 무관하게 언제든 된다.
    assert.equal(args.path, "C:\\temp\\packer-out-a1\\bundle.txt");
    assert.equal(app.hook("pack-status").dataset.kind, "ok");
    assert.match(app.text("pack-status"), /클립보드에 복사했습니다/);
  });

  it("텍스트가 너무 크면 화면에 띄우지 않고 그 이유를 말해 준다", async () => {
    const app = await boot({
      pack: async () => ({
        dest: "C:\\out\\big.txt",
        container_bytes: 40 * 1024 * 1024,
        original_bytes: 80 * 1024 * 1024,
        file_count: 3,
        dir_count: 0,
        changed: [],
        skipped: [],
        preview: null,
        preview_omitted: true,
      }),
    });
    await packOnce(app, "pw123456");

    assert.equal(app.visible("pack-output"), true);
    assert.equal(app.value("pack-output-text"), "");
    assert.match(app.text("pack-output-note"), /화면에는 띄우지 않았습니다/);
    // 그래도 클립보드로는 옮길 수 있어야 한다.
    assert.equal(app.hook("pack-output-copy").disabled, false);
  });

  it("클립보드 복사가 실패하면 이유를 보여 준다", async () => {
    const app = await boot({
      copy_container_to_clipboard: async () => {
        throw { code: "Io", message: "텍스트가 너무 커서 클립보드로 옮길 수 없습니다 (80 MB)." };
      },
    });
    await packOnce(app);
    await app.click("pack-output-copy");

    assert.equal(app.hook("pack-status").dataset.kind, "error");
    assert.match(app.text("pack-status"), /클립보드로 옮길 수 없습니다/);
  });
});

describe("휴대폰으로 보내기 — 화면 코드", () => {
  /** 묶고 휴대폰 탭으로 들어간다. */
  async function openPhone(app, key = "pw123456") {
    await packOnce(app, key);
    await app.subtab("pack-result-tab", "phone");
  }

  it("탭에 들어오면 계획을 받아 두고, 누르기 전에는 흘리지 않는다", async () => {
    // 코드는 초당 여러 번 깜빡인다. 사람이 누르기 전에 화면에서 번쩍이지 않게 한다.
    const app = await boot();
    await openPhone(app);

    assert.ok(app.called("cimbar_open"));
    assert.equal(app.sender.created, 0, "누르기 전에 워커를 띄우지 않는다");
    assert.equal(app.text("pack-cimbar-start"), "보내기 시작");
    assert.equal(app.hook("pack-cimbar-start").disabled, false);
    assert.equal(app.visible("pack-cimbar-placeholder"), true);
    assert.match(app.text("pack-cimbar-note"), /300 KB/);
    assert.match(app.text("pack-cimbar-note"), /Packer 앱/);
    assert.match(app.text("pack-cimbar-eta"), /빠르면 약 1초/);
  });

  it("보내기 시작을 누르면 첫 묶음을 실어 흘린다", async () => {
    const app = await boot();
    await openPhone(app);
    await app.click("pack-cimbar-start");

    assert.equal(app.sender.created, 1);
    assert.equal(app.sender.loads.length, 1);
    const load = app.sender.loads[0];
    assert.equal(load.name, `packer-${FINGERPRINT}-1of1.pkc`);
    assert.equal(load.encodeId, 1);
    assert.equal(load.skip, 0);
    // Rust 가 준 봉투가 그대로 워커로 간다 — 고치거나 다시 감싸지 않는다.
    assert.deepEqual(Array.from(load.bytes.slice(0, 4)), [0x50, 0x4b, 0x43, 0x31]);
    assert.deepEqual(app.sender.plays, [15], "기본 속도는 초당 15장");
    assert.equal(app.text("pack-cimbar-start"), "멈추기");
    assert.equal(app.attr("pack-cimbar-start", "aria-pressed"), "true");
    assert.equal(app.visible("pack-cimbar-placeholder"), false);
  });

  it("묶음이 하나면 넘기기와 남은 묶음 칸이 나오지 않는다", async () => {
    // 넘길 곳이 영원히 없다. 뜻이 없는 조작 도구는 잠그기보다 감춘다.
    const app = await boot();
    await openPhone(app);

    assert.equal(app.visible("pack-cimbar-nav"), false);
    assert.equal(app.visible("pack-cimbar-only-row"), false);
    assert.equal(app.text("pack-cimbar-index"), "");
  });

  it("프레임이 지나가면 진행을 적어 준다", async () => {
    const app = await boot();
    await openPhone(app);
    await app.click("pack-cimbar-start");
    await app.frames(3);

    assert.match(app.text("pack-cimbar-status"), /보내는 중 · 3번째 프레임/);
  });

  it("멈췄다 다시 누르면 실어 둔 묶음을 그대로 잇는다", async () => {
    const app = await boot();
    await openPhone(app);
    await app.click("pack-cimbar-start");
    await app.frames(4);
    await app.click("pack-cimbar-start");

    assert.equal(app.sender.pauses > 0, true);
    assert.equal(app.text("pack-cimbar-start"), "이어 보내기");
    assert.match(app.text("pack-cimbar-status"), /멈췄습니다/);

    await app.click("pack-cimbar-start");
    assert.equal(app.sender.created, 1, "워커를 새로 띄우지 않는다");
    assert.equal(app.sender.loads.length, 1, "같은 묶음을 다시 싣지 않는다");
    assert.deepEqual(app.sender.plays, [15, 15]);
  });

  it("탭을 떠나면 워커를 내리고 Rust 도 컨테이너를 놓게 한다", async () => {
    // 안 보이는 화면에서 흘려 봐야 폰은 아무것도 못 읽는다. 128 MiB 짜리 WASM 힙과 컨테이너를
    // 붙잡고 있을 이유도 없다.
    const app = await boot();
    await openPhone(app);
    await app.click("pack-cimbar-start");
    await app.subtab("pack-result-tab", "text");
    await app.settle();

    assert.equal(app.sender.disposed, 1);
    assert.ok(app.called("cimbar_close"));
  });

  it("돌아오면 묶음마다 멈춘 자리부터 잇는다", async () => {
    // 처음부터 다시 흘리면 폰이 이미 가진 블록만 되풀이한다.
    const app = await boot({ cimbar_open: async () => cimbarPlan(3) });
    await openPhone(app);
    await app.click("pack-cimbar-start");
    await app.frames(5);
    await app.subtab("pack-result-tab", "text");
    await app.subtab("pack-result-tab", "phone");

    assert.equal(app.text("pack-cimbar-start"), "이어 보내기");
    await app.click("pack-cimbar-start");
    assert.equal(app.sender.created, 2);
    const last = app.sender.loads.at(-1);
    assert.equal(last.encodeId, 1);
    assert.equal(last.skip, 5);
  });

  it("이어 갈 자리는 인코더가 되돌아가는 주기 안으로 접는다", async () => {
    // 인코더는 필요 블록의 8배를 낸 뒤 처음으로 돌아간다. 그 너머로 건너뛰면 같은 블록을 다시
    // 만드는 데 시간만 쓴다 (건너뛰기는 프레임마다 몇 ms 가 든다).
    const app = await boot({ cimbar_open: async () => cimbarPlan(1, { framesNeeded: 4 }) });
    await openPhone(app);
    await app.click("pack-cimbar-start");
    await app.frames(26); // 주기 = 8 × (4 − 1) = 24
    await app.subtab("pack-result-tab", "text");
    await app.subtab("pack-result-tab", "phone");
    await app.click("pack-cimbar-start");

    assert.equal(app.sender.loads.at(-1).skip, 2);
  });

  it("묶음이 여럿이면 몇 개로 나눴는지와 남은 묶음을 넣는 법을 알려 준다", async () => {
    const app = await boot({ cimbar_open: async () => cimbarPlan(3) });
    await openPhone(app);

    assert.match(app.text("pack-cimbar-note"), /3개 묶음으로 나눠 보냅니다/);
    assert.match(app.text("pack-cimbar-note"), /순서는 상관없고/);
    assert.match(app.text("pack-cimbar-note"), /남은 묶음 번호/);
    assert.equal(app.visible("pack-cimbar-nav"), true);
    assert.equal(app.visible("pack-cimbar-only-row"), true);
    assert.equal(app.text("pack-cimbar-index"), "묶음 1 / 3");
    // 다 받으면 넘기라고 말한다. 시간은 하나도 놓치지 않을 때의 값이다 (3 × 10 프레임 / 15 fps).
    assert.match(app.text("pack-cimbar-note"), /휴대폰이 진동하며 '묶음 완료' 를 띄우면 '다음 묶음'/);
    assert.equal(app.text("pack-cimbar-eta"), "모두 빠르면 약 2초");

    // 자동 넘김을 켜면 말이 바뀐다. 묶음마다 10 × 3 = 30 프레임, 세 묶음 90 프레임.
    await app.check("pack-cimbar-auto", true);
    assert.match(app.text("pack-cimbar-note"), /스스로 넘어갑니다/);
    assert.equal(app.text("pack-cimbar-eta"), "한 바퀴 약 6초");
  });

  it("자동 넘김을 켜면 정해진 만큼 보여 준 뒤 다음 묶음으로, 끝에서는 처음으로 돌아간다", async () => {
    const app = await boot({ cimbar_open: async () => cimbarPlan(3) });
    await openPhone(app);
    await app.check("pack-cimbar-auto", true);
    await app.click("pack-cimbar-start");

    await app.frames(29);
    assert.equal(app.sender.loads.length, 1, "필요한 만큼의 3배를 채우기 전에는 머문다");
    await app.frames(1);
    assert.equal(app.sender.loads.length, 2);
    assert.equal(app.sender.loads[1].encodeId, 2);
    assert.equal(app.text("pack-cimbar-index"), "묶음 2 / 3");

    await app.frames(30);
    await app.frames(30);
    // 다 받을 때까지 도는 것이 기본이다. 폰은 다 받은 묶음을 건너뛴다.
    const back = app.sender.loads.at(-1);
    assert.equal(back.encodeId, 1);
    assert.equal(back.skip, 30, "첫 묶음은 지난번에 멈춘 자리부터 잇는다 (인코더의 주기 8 × 9 안이다)");
    assert.equal(app.text("pack-cimbar-index"), "묶음 1 / 3");
  });

  it("기본은 넘기지 않는다 — 폰이 다 받을 때까지 그 묶음에 머문다", async () => {
    // PC 는 폰이 어디까지 받았는지 모른다. 스스로 넘기면 느린 폰은 덜 받은 채 0% 부터 다시 시작한다.
    const app = await boot({ cimbar_open: async () => cimbarPlan(3) });
    await openPhone(app);
    assert.equal(app.hook("pack-cimbar-auto").checked, false);
    await app.click("pack-cimbar-start");
    await app.frames(200);

    assert.equal(app.sender.loads.length, 1);
    assert.match(app.text("pack-cimbar-status"), /묶음 1\/3 보내는 중 · 휴대폰이 다 받았다고 알리면 '다음 묶음'/);
  });

  it("보내는 중에는 ← → 로 넘기고, 시작하면 초점이 '다음 묶음' 으로 간다", async () => {
    const app = await boot({ cimbar_open: async () => cimbarPlan(3) });
    await openPhone(app);
    await app.key(null, "ArrowRight");
    assert.equal(app.text("pack-cimbar-index"), "묶음 1 / 3", "흘리기 전의 화살표는 이 화면의 것이 아니다");

    await app.click("pack-cimbar-start");
    const next = app.hook("pack-cimbar-next");
    assert.equal(next.ownerDocument.activeElement, next, "스페이스·엔터가 '멈추기' 를 누르면 안 된다");
    await app.key(null, "ArrowRight");
    assert.equal(app.text("pack-cimbar-index"), "묶음 2 / 3");
    await app.key(null, "ArrowLeft");
    await app.key(null, "ArrowLeft");
    assert.equal(app.text("pack-cimbar-index"), "묶음 3 / 3");

    // 번호를 치는 칸과 속도 목록의 화살표는 그쪽의 것이다.
    await app.key("pack-cimbar-only", "ArrowRight");
    await app.key("pack-cimbar-fps", "ArrowRight");
    assert.equal(app.text("pack-cimbar-index"), "묶음 3 / 3");
  });

  it("이전·다음 묶음으로 손으로 넘기고, 끝에서는 반대쪽 끝으로 간다", async () => {
    const app = await boot({ cimbar_open: async () => cimbarPlan(3) });
    await openPhone(app);

    // 시작하기 전에는 어디서 시작할지만 정한다.
    await app.click("pack-cimbar-prev");
    assert.equal(app.text("pack-cimbar-index"), "묶음 3 / 3");
    assert.equal(app.sender.created, 0);

    await app.click("pack-cimbar-start");
    assert.equal(app.sender.loads[0].encodeId, 3);
    await app.click("pack-cimbar-next");
    assert.equal(app.text("pack-cimbar-index"), "묶음 1 / 3");
    assert.equal(app.sender.loads.at(-1).encodeId, 1);
    assert.equal(app.text("pack-cimbar-start"), "멈추기", "손으로 넘겨도 계속 흘린다");
  });

  it("남은 묶음 번호를 넣으면 그 묶음들만 돈다", async () => {
    const app = await boot({ cimbar_open: async () => cimbarPlan(5) });
    await openPhone(app);
    await app.type("pack-cimbar-only", "2, 4~5");
    await app.click("pack-cimbar-only-go");

    assert.match(app.text("pack-cimbar-only-note"), /묶음 2, 4~5 만 돌아가며 보냅니다/);
    assert.equal(app.text("pack-cimbar-index"), "묶음 2 / 5 · 남은 묶음 1/3");
    assert.equal(app.visible("pack-cimbar-only-clear"), true);
    await app.check("pack-cimbar-auto", true);
    // 세 묶음 × 30 프레임.
    assert.equal(app.text("pack-cimbar-eta"), "한 바퀴 약 6초");

    await app.click("pack-cimbar-start");
    await app.frames(30);
    await app.frames(30);
    await app.frames(30);
    assert.deepEqual(
      app.sender.loads.map((l) => l.encodeId),
      [2, 4, 5, 2],
      "목록 밖의 묶음(1, 3)은 보내지 않는다",
    );
  });

  it("남은 묶음 번호를 엔터로도 넣는다", async () => {
    const app = await boot({ cimbar_open: async () => cimbarPlan(5) });
    await openPhone(app);
    await app.type("pack-cimbar-only", "3");
    await app.key("pack-cimbar-only", "Enter");

    assert.equal(app.text("pack-cimbar-index"), "묶음 3 / 5 · 남은 묶음 1/1");
  });

  it("넣은 번호를 읽을 수 없으면 무엇을 적어야 하는지 말해 준다", async () => {
    const app = await boot({ cimbar_open: async () => cimbarPlan(5) });
    await openPhone(app);
    await app.type("pack-cimbar-only", "다");
    await app.click("pack-cimbar-only-go");

    assert.match(app.text("pack-cimbar-only-note"), /1~5 사이로 적어 주세요/);
    assert.equal(app.text("pack-cimbar-index"), "묶음 1 / 5");
  });

  it("범위 밖의 번호는 빼고 나머지로 진행한다", async () => {
    const app = await boot({ cimbar_open: async () => cimbarPlan(3) });
    await openPhone(app);
    await app.type("pack-cimbar-only", "2, 9");
    await app.click("pack-cimbar-only-go");

    assert.match(app.text("pack-cimbar-only-note"), /묶음 2 만/);
    assert.match(app.text("pack-cimbar-only-note"), /1~3 밖의 번호는 뺐습니다/);
  });

  it("전체로 돌아가면 모든 묶음을 다시 돈다", async () => {
    const app = await boot({ cimbar_open: async () => cimbarPlan(3) });
    await openPhone(app);
    await app.type("pack-cimbar-only", "2");
    await app.click("pack-cimbar-only-go");
    await app.click("pack-cimbar-only-clear");

    assert.equal(app.value("pack-cimbar-only"), "");
    assert.equal(app.text("pack-cimbar-index"), "묶음 2 / 3");
    assert.equal(app.visible("pack-cimbar-only-clear"), false);
    assert.equal(app.text("pack-cimbar-eta"), "모두 빠르면 약 2초");
  });

  it("속도를 바꾸면 예상 시간이 따라오고, 흘리는 중이면 바로 먹는다", async () => {
    const app = await boot({ cimbar_open: async () => cimbarPlan(3, { framesNeeded: 400 }) });
    await openPhone(app);
    // 묶음마다 400 프레임, 세 묶음 1200 프레임 → 초당 15장이면 80초.
    assert.equal(app.text("pack-cimbar-eta"), "모두 빠르면 약 1분 20초");

    await app.click("pack-cimbar-start");
    await app.select("pack-cimbar-fps", "10");
    assert.equal(app.text("pack-cimbar-eta"), "모두 빠르면 약 2분");
    assert.deepEqual(app.sender.plays, [15, 10]);
  });

  it("전체 화면을 켜고 Esc 로 끈다", async () => {
    const app = await boot();
    await openPhone(app);
    await app.click("pack-cimbar-fullscreen");

    assert.deepEqual(app.fullscreen, [true]);
    assert.equal(app.hook("pack-cimbar").dataset.fullscreen, "true");
    assert.match(app.text("pack-cimbar-fullscreen"), /Esc/);

    await app.key(null, "Escape");
    assert.deepEqual(app.fullscreen, [true, false]);
    assert.equal(app.hook("pack-cimbar").dataset.fullscreen, "false");
    assert.equal(app.text("pack-cimbar-fullscreen"), "전체 화면");
  });

  /// jsdom 은 배치를 셈하지 않는다. 판의 크기를 손으로 정해 준다.
  function layOut(app, { width, height = width, dpr = 1 }) {
    const stage = app.hook("pack-cimbar-stage");
    Object.defineProperty(stage, "clientWidth", { configurable: true, value: width });
    Object.defineProperty(stage, "clientHeight", { configurable: true, value: height });
    Object.defineProperty(app.window, "devicePixelRatio", { configurable: true, value: dpr });
    stage.style.padding = "0px";
    app.window.dispatchEvent(new app.window.Event("resize"));
    return () => parseFloat(stage.style.getPropertyValue("--cimbar-code"));
  }

  it("창 안의 코드가 작으면 시작할 때 전체 화면으로 키우고, 나오면 다시 키우지 않는다", async () => {
    const app = await boot();
    await openPhone(app);
    layOut(app, { width: 520 });
    await app.click("pack-cimbar-start");
    assert.deepEqual(app.fullscreen, [true]);
    assert.equal(app.visible("pack-cimbar-small"), false);

    await app.key(null, "Escape");
    assert.deepEqual(app.fullscreen, [true, false]);
    assert.equal(app.visible("pack-cimbar-small"), true, "느린 까닭을 알린다");

    await app.click("pack-cimbar-start"); // 멈추고
    await app.click("pack-cimbar-start"); // 잇는다
    assert.deepEqual(app.fullscreen, [true, false], "사람이 나온 것을 뒤집지 않는다");
  });

  it("배율이 높아 창 안에서도 코드가 충분히 크면 그대로 둔다", async () => {
    const app = await boot();
    await openPhone(app);
    layOut(app, { width: 520, dpr: 2 });
    await app.click("pack-cimbar-start");
    assert.deepEqual(app.fullscreen, []);
    assert.equal(app.visible("pack-cimbar-small"), false);
  });

  it("코드는 물리 픽셀의 정수배로 그리고, 그러느라 손바닥만 해지면 자리를 다 쓴다", async () => {
    const app = await boot();
    await openPhone(app);
    for (const [width, dpr, px] of [
      [1064, 1, 1040], // 1080p
      [848, 1.25, 1040], // 1080p · 125%
      [1424, 1.5, 2080], // 4K · 150%
      [1424, 1, 1040], // 1440p — 키우면 오히려 덜 읽힌다
      [784, 2, 1568], // 고해상도 노트북 · 200% — 원본 크기는 너무 작다
      [700, 1, 700],
    ]) {
      const size = layOut(app, { width: width + 300, height: width, dpr });
      assert.equal(Math.round(size() * dpr), px, `${width} × ${dpr}`);
    }
  });

  it("다시 찾아간 묶음은 너무 많이 건너뛰지 않는다", async () => {
    // 6 MiB 묶음은 848프레임이면 된다. 인코더의 주기(8배)까지 건너뛰면 준비에만 수십 초가 든다.
    const app = await boot({ cimbar_open: async () => cimbarPlan(2, { framesNeeded: 849 }) });
    await openPhone(app);
    await app.click("pack-cimbar-start");
    await app.frames(2500);
    await app.click("pack-cimbar-next");
    await app.click("pack-cimbar-prev");
    assert.equal(app.sender.loads.at(-1).skip, 500);
  });

  it("전체 화면인 채로 탭을 떠나면 전체 화면도 끝낸다", async () => {
    const app = await boot();
    await openPhone(app);
    await app.click("pack-cimbar-fullscreen");
    await app.subtab("pack-result-tab", "text");

    assert.deepEqual(app.fullscreen, [true, false]);
  });

  it("창이 가려지면 멈춘다", async () => {
    const app = await boot();
    await openPhone(app);
    await app.click("pack-cimbar-start");
    Object.defineProperty(app.window.document, "hidden", { value: true, configurable: true });
    app.window.document.dispatchEvent(new app.window.Event("visibilitychange"));
    await app.settle();

    assert.equal(app.text("pack-cimbar-start"), "보내기 시작");
    assert.ok(app.sender.pauses > 0);
    assert.equal(app.sender.disposed, 0, "잠깐 가린 것이면 곧바로 이을 수 있게 워커는 살려 둔다");
  });

  it("다시 묶으면 지난 결과의 보내기가 남지 않는다", async () => {
    // 남으면 *이전* 컨테이너를 새 결과인 줄 알고 폰에 보낸다.
    const app = await boot();
    await openPhone(app);
    await app.click("pack-cimbar-start");
    await app.frames(5);
    await app.click("pack-submit");

    assert.equal(app.sender.disposed, 1);
    await app.subtab("pack-result-tab", "phone");
    await app.click("pack-cimbar-start");
    assert.equal(app.sender.loads.at(-1).skip, 0, "새 결과는 처음부터 보낸다");
  });

  it("묶기가 실패하면 보내기 패널도 사라진다", async () => {
    const app = await boot({
      pack: async () => {
        throw { code: "Io", message: "쓸 수 없습니다" };
      },
    });
    await packOnce(app);
    assert.equal(app.visible("pack-cimbar"), false);
  });

  it("화면 코드를 그릴 수 없는 PC 면 텍스트로 옮기라고 알려 준다", async () => {
    // WebView2 에서 WebGL 이 꺼져 있으면(원격 데스크톱 등) 워커가 뜨지 못한다.
    const app = await boot({}, { sender: { failReady: "WebGL 을 쓸 수 없습니다" } });
    await openPhone(app);
    await app.click("pack-cimbar-start");

    assert.match(app.text("pack-cimbar-note"), /이 PC 에서는 화면 코드를 그릴 수 없습니다/);
    assert.match(app.text("pack-cimbar-note"), /WebGL 을 쓸 수 없습니다/);
    assert.match(app.text("pack-cimbar-note"), /텍스트로 보기/);
    assert.equal(app.hook("pack-cimbar").dataset.state, "error");
    assert.equal(app.hook("pack-cimbar-start").disabled, true);
    assert.equal(app.sender.disposed, 1);
  });

  it("Rust 가 거절하면 그 문장을 그대로 띄운다", async () => {
    const app = await boot({
      cimbar_open: async () => {
        throw { code: "TooLarge", message: "128 MB 를 넘는 결과는 화면으로 보낼 수 없습니다." };
      },
    });
    await openPhone(app);

    assert.match(app.text("pack-cimbar-note"), /128 MB 를 넘는 결과는/);
    assert.equal(app.hook("pack-cimbar-start").disabled, true);
    assert.equal(app.visible("pack-cimbar-stage"), false);
  });

  it("다른 결과의 묶음이 오면 폰에 보내지 않는다", async () => {
    const app = await boot({ cimbar_segment: async ({ index }) => envelope(index, "ffffffffffffffff") });
    await openPhone(app);
    await app.click("pack-cimbar-start");

    assert.equal(app.sender.loads.length, 0);
    assert.match(app.text("pack-cimbar-note"), /결과가 바뀌었습니다/);
  });

  it("탭에 들어왔다 바로 나가도 열기와 닫기가 엇갈리지 않는다", async () => {
    // 닫기가 열기보다 먼저 Rust 에 닿으면, 늦게 끝난 열기가 컨테이너를 다시 붙잡고 놓지 않는다.
    let finishOpen;
    const app = await boot({
      cimbar_open: () =>
        new Promise((resolve) => {
          finishOpen = () => resolve(cimbarPlan(1));
        }),
    });
    await packOnce(app, "pw123456");
    await app.subtab("pack-result-tab", "phone");
    await app.subtab("pack-result-tab", "text");
    assert.equal(app.called("cimbar_close"), false, "열기가 끝나기 전에는 닫기를 보내지 않는다");

    finishOpen();
    await app.settle();
    const names = app.calls.map((c) => c.name);
    assert.ok(names.lastIndexOf("cimbar_close") > names.lastIndexOf("cimbar_open"));
    assert.equal(app.visible("pack-cimbar-nav"), false);
  });

  it("작업 중에는 보내기 조작도 잠긴다", async () => {
    // 결과가 떠 있는 상태를 유지한 채 다른 작업을 붙잡아 둔다 — 묶기를 다시 걸면 결과가 먼저
    // 치워지므로, 풀기를 끝나지 않는 상태로 세워 두고 확인한다.
    const app = await boot({
      cimbar_open: async () => cimbarPlan(3),
      unpack_text: () => new Promise(() => {}),
    });
    await openPhone(app);
    assert.equal(app.hook("pack-cimbar-next").disabled, false);

    await app.paste("unpack-text", ARMOR_TEXT);
    await app.click("unpack-dest-pick");
    await app.click("unpack-submit");

    assert.equal(app.window.document.body.dataset.busy, "true");
    for (const hook of [
      "pack-cimbar-start",
      "pack-cimbar-prev",
      "pack-cimbar-next",
      "pack-cimbar-fullscreen",
      "pack-cimbar-fps",
      "pack-cimbar-only-go",
    ]) {
      assert.equal(app.hook(hook).disabled, true, `${hook} 이 열려 있다`);
    }
  });
});

describe("QR 한 장 — 기본 카메라용 보조", () => {
  it("작은 결과에는 기본 카메라용 QR 한 장을 함께 준다", async () => {
    const app = await boot();
    await packOnce(app);
    await app.subtab("pack-result-tab", "phone");

    assert.equal(app.visible("pack-qr-single"), true);
    assert.equal(app.visible("pack-qr-frame"), false, "기본은 화면 코드다");
    assert.equal(app.attr("pack-qr-image", "src"), null);
  });

  it("켜면 QR 을 정수 배율로 보여 주고 화면 코드는 감춘다", async () => {
    const app = await boot();
    await packOnce(app);
    await app.subtab("pack-result-tab", "phone");
    await app.check("pack-qr-single-toggle", true);

    assert.equal(app.visible("pack-qr-frame"), true);
    assert.equal(app.attr("pack-qr-image", "src"), "data:image/png;base64,QRPNG1");
    // floor(560 / 100) = 5 → 500px. 배율에 소수점이 붙으면 모듈 폭이 들쭉날쭉해진다.
    assert.equal(app.hook("pack-qr-image").style.width, "500px");
    assert.match(app.text("pack-qr-note"), /1,024 B/);
    assert.match(app.text("pack-qr-note"), /기본 카메라/);
    assert.equal(app.visible("pack-cimbar-stage"), false, "두 그림이 함께 서 있으면 폰이 엉뚱한 쪽을 잡는다");
    assert.equal(app.hook("pack-cimbar-fullscreen").disabled, true);
  });

  it("QR 을 보는 동안 흘리던 화면 코드는 멈추고, 다시 시작하면 QR 을 접는다", async () => {
    const app = await boot();
    await packOnce(app);
    await app.subtab("pack-result-tab", "phone");
    await app.click("pack-cimbar-start");
    await app.check("pack-qr-single-toggle", true);
    assert.equal(app.text("pack-cimbar-start"), "보내기 시작");

    await app.click("pack-cimbar-start");
    assert.equal(app.visible("pack-qr-frame"), false);
    assert.equal(app.hook("pack-qr-single-toggle").checked, false);
    assert.equal(app.visible("pack-cimbar-stage"), true);
  });

  it("끄면 그림을 지운다", async () => {
    const app = await boot();
    await packOnce(app);
    await app.subtab("pack-result-tab", "phone");
    await app.check("pack-qr-single-toggle", true);
    await app.check("pack-qr-single-toggle", false);

    assert.equal(app.visible("pack-qr-frame"), false);
    assert.equal(app.attr("pack-qr-image", "src"), null);
    assert.equal(app.text("pack-qr-note"), "");
  });

  it("한 장에 담기지 않는 결과에는 QR 을 내밀지 않는다", async () => {
    const app = await boot({ pack: async () => ({ ...PACK_RESULT, qr_single: null }) });
    await packOnce(app);
    await app.subtab("pack-result-tab", "phone");

    assert.equal(app.visible("pack-qr-single"), false);
  });

  it("다시 묶기 전에는 지난 QR 이 남지 않는다", async () => {
    const app = await boot();
    await packOnce(app);
    await app.subtab("pack-result-tab", "phone");
    await app.check("pack-qr-single-toggle", true);
    await app.click("pack-clear");

    assert.equal(app.visible("pack-qr-single"), false);
    assert.equal(app.attr("pack-qr-image", "src"), null);
  });
});

describe("벤더 — libcimbar", () => {
  // 두 앱이 같은 WASM 을 써야 PC 가 그린 것을 폰이 읽는다. 한쪽만 올리면 프레임 모양이 어긋나도
  // 단위 테스트는 모두 통과한다 — 여기서 붙잡는다.
  const vendor = (side) => path.join(root, side, "vendor", "cimbar");
  const notice = fs.readFileSync(path.join(vendor("src"), "NOTICE.md"), "utf8");

  for (const file of fs.readdirSync(vendor("src")).filter((f) => /^cimbar_js\..*\.(js|wasm)$/.test(f))) {
    it(`${file} 는 NOTICE.md 에 적힌 해시와 같고 폰 쪽 사본과도 같다`, () => {
      const pc = fs.readFileSync(path.join(vendor("src"), file));
      const phone = fs.readFileSync(path.join(vendor("mobile/www"), file));
      const digest = crypto.createHash("sha256").update(pc).digest("hex");
      assert.ok(notice.includes(digest), `NOTICE.md 에 ${file} 의 sha256(${digest})이 없다`);
      assert.ok(pc.equals(phone), "PC 와 폰의 사본이 다르다");
    });
  }

  it("송신 워커가 실제로 있는 글루 파일을 부른다", () => {
    const worker = fs.readFileSync(path.join(root, "src", "cimbar-send-worker.js"), "utf8");
    const glue = worker.match(/CIMBAR_GLUE = "([^"]+)"/)?.[1];
    assert.ok(glue, "CIMBAR_GLUE 를 찾지 못했다");
    assert.ok(fs.existsSync(path.join(root, "src", glue)), `${glue} 가 없다`);
  });

  it("CSP 가 WASM 과 워커를 허용한다", () => {
    const conf = JSON.parse(fs.readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
    const csp = conf.app.security.csp;
    assert.match(csp, /script-src[^;]*'wasm-unsafe-eval'/);
    assert.match(csp, /worker-src 'self'/);
    assert.doesNotMatch(csp, /'unsafe-eval'/, "WASM 을 위해 eval 전체를 열지 않는다");
  });

  it("전체 화면 권한이 있다", () => {
    const caps = JSON.parse(
      fs.readFileSync(path.join(root, "src-tauri", "capabilities", "default.json"), "utf8"),
    );
    assert.ok(caps.permissions.includes("core:window:allow-set-fullscreen"));
  });

  it("index.html 이 송신기를 main.js 보다 먼저 싣는다", () => {
    const sender = html.indexOf('src="./cimbar-send.js"');
    const main = html.indexOf('src="./main.js"');
    assert.ok(sender !== -1 && sender < main);
  });
});

describe("키 이어짐 — 요청의 핵심", () => {
  it("묶기가 성공하면 같은 키가 풀기 탭에 채워진다", async () => {
    const app = await boot();
    assert.equal(app.value("unpack-key"), "", "처음에는 비어 있어야 한다");

    await packOnce(app, "열려라 참깨 2026!");

    assert.equal(app.value("unpack-key"), "열려라 참깨 2026!");
    assert.equal(app.visible("unpack-key-hint"), true);
  });

  it("묶기가 실패하면 키를 이어 주지 않는다", async () => {
    const app = await boot({
      pack: async () => {
        throw { code: "Io", message: "쓸 수 없습니다" };
      },
    });
    await packOnce(app, "틀린-키");
    assert.equal(app.value("unpack-key"), "", "실패한 키는 흘려보내지 않는다");
  });

  it("키를 localStorage 에 저장하지 않는다", async () => {
    const app = await boot();
    await packOnce(app, "비밀-키-1234");

    // 경로는 기억해도 되지만 키는 절대 남아선 안 된다. '기억' 버튼을 뺀 이유가 이것이다.
    const dump = JSON.stringify({ ...app.window.localStorage });
    assert.equal(dump.includes("비밀-키-1234"), false, `localStorage 에 키가 남았다: ${dump}`);
  });
});

describe("풀기 — 파일에서", () => {
  async function withFile(overrides) {
    const app = await boot(overrides);
    await app.click("unpack-pick");
    return app;
  }

  it("고른 파일의 정보를 키 없이 보여 준다", async () => {
    const app = await withFile();
    assert.equal(app.visible("unpack-file"), true);
    assert.equal(app.text("unpack-file-name"), "bundle.txt");
    assert.match(app.text("unpack-file-meta"), /텍스트/);
    assert.match(app.text("unpack-file-meta"), /AES-256-GCM/);
    assert.match(app.text("unpack-file-meta"), /포맷 v1/);
    assert.match(app.text("unpack-source-note"), /파일을 풉니다/);
  });

  it("대상과 키가 모두 있어야 풀기 버튼이 열린다", async () => {
    const app = await boot();
    assert.equal(app.hook("unpack-submit").disabled, true);
    await app.click("unpack-pick");
    assert.equal(app.hook("unpack-submit").disabled, true, "키가 없으면 잠겨 있어야 한다");
    await app.type("unpack-key", "pw123456");
    assert.equal(app.hook("unpack-submit").disabled, false);
  });

  it("우리 파일이 아니면 그렇게 말해 준다", async () => {
    const app = await withFile({
      inspect: async () => {
        throw { code: "NotContainer", message: "이 파일은 이 프로그램으로 묶은 파일이 아닙니다." };
      },
    });
    assert.equal(app.visible("unpack-file"), false);
    assert.equal(app.hook("unpack-status").dataset.kind, "error");
    assert.match(app.text("unpack-status"), /묶은 파일이 아닙니다/);
    assert.equal(app.hook("unpack-submit").disabled, true);
  });

  it("이전 형식(바이너리)도 그렇게 표시하고 풀어 준다", async () => {
    const app = await withFile({
      inspect: async ({ path: p }) => ({
        source: "file",
        path: p,
        name: "legacy.fsx",
        byte_size: 4096,
        armored: false,
        format_version: 1,
        kdf: "Argon2id",
        cipher: "AES-256-GCM",
        compression: "zstd",
        chunk_size: 1048576,
      }),
    });
    assert.match(app.text("unpack-file-meta"), /이전 형식\(바이너리\)/);
    await app.type("unpack-key", "pw123456");
    assert.equal(app.hook("unpack-submit").disabled, false);
  });

  it("고른 폴더를 그대로 unpack 에 넘긴다", async () => {
    const app = await withFile();
    await app.type("unpack-key", "pw123456");
    await app.click("unpack-dest-pick");
    await app.click("unpack-submit");

    const args = app.argsOf("unpack");
    assert.ok(args, "unpack 이 호출되지 않았다");
    assert.equal(args.container, "C:\\out\\bundle.txt");
    assert.equal(args.passphrase, "pw123456");
    assert.equal(args.dest, "C:\\out\\restored");
  });

  it("위치를 비워 둔 채 누르면 폴더 선택을 먼저 띄운다", async () => {
    const app = await withFile();
    await app.type("unpack-key", "pw123456");
    await app.click("unpack-submit");

    assert.ok(app.called("pick_dest_dir"), "폴더 선택을 띄우지 않았다");
    assert.ok(app.called("unpack"));
  });

  it("키가 틀리면 그렇게 말해 준다", async () => {
    const app = await withFile({
      unpack: async () => {
        throw { code: "WrongKey", message: "암호화 키가 올바르지 않습니다." };
      },
    });
    await app.type("unpack-key", "틀린키123");
    await app.click("unpack-dest-pick");
    await app.click("unpack-submit");

    assert.equal(app.hook("unpack-status").dataset.kind, "error");
    assert.match(app.text("unpack-status"), /키가 올바르지 않습니다/);
  });

  it("건너뛴 경로와 이름 충돌을 보고한다", async () => {
    const app = await withFile({
      unpack: async () => ({
        dest: "C:\\out\\restored",
        file_count: 3,
        dir_count: 1,
        total_bytes: 9000,
        skipped: ["../evil.txt (상대 경로 이동)"],
        hash_mismatch: [],
        renamed: ["proj → proj (2)"],
      }),
    });
    await app.type("unpack-key", "pw123456");
    await app.click("unpack-dest-pick");
    await app.click("unpack-submit");

    assert.equal(app.hook("unpack-status").dataset.kind, "warn");
    assert.match(app.text("unpack-status"), /건너뛴 항목 1개/);
    assert.match(app.text("unpack-status"), /proj \(2\)/);
  });
});

describe("풀기 — 붙여넣은 텍스트에서", () => {
  it("붙여넣으면 키 없이 내용을 확인해 준다", async () => {
    const app = await boot();
    await app.paste("unpack-text", ARMOR_TEXT);

    assert.ok(app.called("inspect_text"), "텍스트 확인 요청이 나가지 않았다");
    assert.equal(app.visible("unpack-file"), true);
    assert.equal(app.text("unpack-file-name"), "붙여넣은 텍스트");
    assert.match(app.text("unpack-source-note"), /붙여넣은 텍스트를 풉니다/);
  });

  it("붙여넣은 텍스트를 unpack_text 로 넘긴다", async () => {
    const app = await boot();
    await app.paste("unpack-text", ARMOR_TEXT);
    await app.type("unpack-key", "pw123456");
    await app.click("unpack-dest-pick");
    await app.click("unpack-submit");

    const args = app.argsOf("unpack_text");
    assert.ok(args, "unpack_text 가 호출되지 않았다");
    assert.equal(lf(args.text), lf(ARMOR_TEXT));
    assert.equal(args.passphrase, "pw123456");
    assert.equal(args.dest, "C:\\out\\restored");
    // 파일 경로로 부르는 명령은 쓰이지 않아야 한다.
    assert.equal(app.called("unpack"), false);
  });

  it("우리 텍스트가 아니면 그렇게 말해 준다", async () => {
    const app = await boot();
    await app.paste("unpack-text", "그냥 평범한 메모입니다.");

    assert.equal(app.hook("unpack-status").dataset.kind, "error");
    assert.match(app.text("unpack-status"), /묶은 파일이 아닙니다/);
    assert.equal(app.hook("unpack-submit").disabled, true);
  });

  it("비우면 대상이 사라진다", async () => {
    const app = await boot();
    await app.paste("unpack-text", ARMOR_TEXT);
    assert.equal(app.visible("unpack-file"), true);

    await app.click("unpack-text-clear");
    assert.equal(app.value("unpack-text"), "");
    assert.equal(app.visible("unpack-file"), false);
    assert.equal(app.hook("unpack-submit").disabled, true);
  });

  it("파일을 고르면 붙여넣은 텍스트를 비운다", async () => {
    const app = await boot();
    await app.paste("unpack-text", ARMOR_TEXT);
    await app.click("unpack-pick");

    // 두 입구 중 무엇을 쓸지 헷갈리지 않게 하나만 살아 있어야 한다.
    assert.equal(app.value("unpack-text"), "");
    assert.equal(app.text("unpack-file-name"), "bundle.txt");
    assert.match(app.text("unpack-source-note"), /파일을 풉니다/);
  });

  it("텍스트가 잘렸으면 복사가 덜 됐다고 알려 준다", async () => {
    const app = await boot({
      inspect_text: async () => {
        throw {
          code: "ArmorDamaged",
          message: "텍스트가 온전하지 않습니다. 시작·끝 표시 줄까지 빠짐없이 복사했는지 확인해 주세요.",
        };
      },
    });
    await app.paste("unpack-text", ARMOR_TEXT.slice(0, 100));

    assert.equal(app.hook("unpack-status").dataset.kind, "error");
    assert.match(app.text("unpack-status"), /빠짐없이 복사했는지/);
  });
});

describe("진행률", () => {
  it("총량을 알면 퍼센트로, 모르면 불확정으로 표시한다", async () => {
    const app = await boot();

    await app.emit("pack-progress", {
      phase: "packing",
      done_bytes: 0,
      total_bytes: 0,
      current_path: "",
    });
    assert.equal(app.visible("pack-progress"), true);
    assert.equal(app.hook("pack-progress-fill").dataset.indeterminate, "true");
    assert.match(app.text("pack-progress-label"), /묶는 중…/);

    await app.emit("pack-progress", {
      phase: "packing",
      done_bytes: 512,
      total_bytes: 2048,
      current_path: "proj/a.txt",
    });
    assert.equal(app.hook("pack-progress-fill").dataset.indeterminate, "false");
    assert.equal(app.hook("pack-progress-fill").style.width, "25%");
    assert.match(app.text("pack-progress-label"), /25%/);
    assert.match(app.text("pack-progress-label"), /proj\/a\.txt/);
    assert.equal(app.hook("pack-progress").getAttribute("aria-valuenow"), "25");
  });

  it("풀기 진행률은 풀기 쪽 막대만 움직인다", async () => {
    const app = await boot();
    await app.emit("unpack-progress", {
      phase: "unpacking",
      done_bytes: 1000,
      total_bytes: 4000,
      current_path: "x",
    });
    assert.equal(app.hook("unpack-progress-fill").style.width, "25%");
    assert.equal(app.visible("pack-progress"), false);
    assert.match(app.text("unpack-progress-label"), /푸는 중/);
  });
});
