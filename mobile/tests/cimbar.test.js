// 화면 코드 수신기를 검증한다 — 청크 머리말(cimbar-meta.js)과 워커 배선(cimbar-recv.js).
//
//   npm test
//
// **의존성이 없어서 `npm install` 없이도 돌아간다.** 실제 WASM 은 쓰지 않는다 — 워커를 가짜로
// 꽂아 "어떤 청크를 조립기로 넘기고 무엇을 버리는지" 만 본다. 실제 WASM 으로 PC 송신기와 맞물려
// 도는 것은 `scripts/cimbar-e2e.mjs` 가 브라우저에서 확인한다.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CHUNK_BYTES,
  SLOTS,
  TAKEOVER_CHUNKS,
  blocksNeeded,
  createChunkStore,
  createSlotGuard,
  parseChunkHeader,
  splitById,
} from "../www/cimbar-meta.js";
import {
  MAX_SIDE_RGBA,
  SAFE_SIDE,
  centerSquare,
  createCimbarDecoder,
  scanWorkerCount,
  startFramePump,
} from "../www/cimbar-recv.js";

const mobileRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repoRoot = path.dirname(mobileRoot);

/** `FountainMetadata` 6 B 를 앞에 붙인 청크 하나. 나머지는 아무 값. */
function chunk(encodeId, size, blockId) {
  const out = new Uint8Array(CHUNK_BYTES);
  out[0] = (encodeId & 0x7f) | ((size >> 17) & 0x80);
  out[1] = (size >> 16) & 0xff;
  out[2] = (size >> 8) & 0xff;
  out[3] = size & 0xff;
  out[4] = blockId >> 8;
  out[5] = blockId & 0xff;
  out.fill(blockId & 0xff, 6);
  return out;
}

function joined(...chunks) {
  const out = new Uint8Array(chunks.length * CHUNK_BYTES);
  chunks.forEach((c, i) => out.set(c, i * CHUNK_BYTES));
  return out;
}

const idOf = (encodeId, size) => parseChunkHeader(chunk(encodeId, size, 0)).id;

describe("cimbar-meta — 청크 머리말", () => {
  it("encode_id · 25비트 크기 · block_id 를 되읽는다", () => {
    for (const [encodeId, size, blockId] of [
      [0, 1, 0],
      [33, 6_291_552, 1017],
      [127, (1 << 25) - 1, 65535],
    ]) {
      const header = parseChunkHeader(chunk(encodeId, size, blockId));
      assert.equal(header.encodeId, encodeId);
      assert.equal(header.size, size);
      assert.equal(header.blockId, blockId);
      assert.equal(header.slot, encodeId % SLOTS);
    }
  });

  it("묶음 하나(6 MiB + 봉투)에 필요한 블록 수", () => {
    // 청크 625 B 에서 머리말 6 B 를 뺀 619 B 가 한 블록이다.
    assert.equal(blocksNeeded(619), 1);
    assert.equal(blocksNeeded(620), 2);
    assert.equal(blocksNeeded(6 * 1024 * 1024 + 96), Math.ceil((6 * 1024 * 1024 + 96) / 619));
  });

  it("스캔 결과를 파일 id 별로 나누고 빈 청크는 버린다", () => {
    const buf = joined(chunk(1, 1000, 0), chunk(2, 1000, 0), chunk(1, 1000, 1), new Uint8Array(CHUNK_BYTES));
    const split = splitById(buf);
    assert.equal(split.size, 2);
    assert.equal(split.get(idOf(1, 1000)).chunks.length, 2);
    assert.equal(split.get(idOf(2, 1000)).chunks.length, 1);
  });
});

describe("cimbar-meta — 슬롯 가드", () => {
  const header = (encodeId, size = 5000, blockId = 0) => parseChunkHeader(chunk(encodeId, size, blockId));

  it("빈 칸은 차지하고, 같은 파일은 계속 넘긴다", () => {
    const guard = createSlotGuard();
    assert.equal(guard.admit(header(3)), "send");
    assert.equal(guard.admit(header(3)), "send");
    // 칸이 다르면 함께 진행한다 (3 과 4 는 이웃 묶음이다).
    assert.equal(guard.admit(header(4)), "send");
  });

  it("남의 칸에 들어온 파일은 문턱을 넘을 때까지 기다리고, 넘으면 비우라고 한다", () => {
    // encode_id 3 과 11 은 칸(3)이 같다 — PC 가 묶음 k 에서 k+8 로 건너뛴 경우다.
    const guard = createSlotGuard();
    guard.admit(header(3));
    let verdict;
    for (let i = 1; i < TAKEOVER_CHUNKS; i += 1) {
      verdict = guard.admit(header(11));
      assert.equal(verdict, "wait", `${i}번째`);
    }
    assert.equal(guard.admit(header(11)), "reset");
    guard.reset(header(11));
    assert.equal(guard.admit(header(11)), "send");
    assert.equal(guard.admit(header(3)), "wait", "이번엔 3 이 남의 칸에 들어온 쪽이다");
  });

  it("다 받은 파일은 버리고, 잊으면 다시 받는다", () => {
    const guard = createSlotGuard();
    const h = header(5);
    guard.admit(h);
    guard.finish(h.id);
    assert.equal(guard.admit(h), "done");
    guard.forget(h.id);
    assert.equal(guard.admit(h), "send");
  });

});

describe("cimbar-meta — 청크 보관함", () => {
  const put = (store, encodeId, size, blockId) => {
    const c = chunk(encodeId, size, blockId);
    store.add(parseChunkHeader(c), c);
  };

  it("진행률은 서로 다른 블록 수 / 필요한 블록 수", () => {
    const store = createChunkStore();
    const size = 619 * 4;
    for (const blockId of [0, 1, 1, 2]) put(store, 7, size, blockId);
    assert.deepEqual(store.partials().map((p) => [p.encodeId, p.progress]), [[7, 3 / 4]]);
    assert.deepEqual(store.chunks(idOf(7, size)).map((c) => parseChunkHeader(c).blockId), [0, 1, 2]);
    assert.equal(store.bytes(), 3 * CHUNK_BYTES);

    store.drop(idOf(7, size));
    assert.equal(store.bytes(), 0);
    assert.deepEqual(store.partials(), []);
  });

  it("넣은 뒤 원래 버퍼가 바뀌어도 그대로다", () => {
    const store = createChunkStore();
    const c = chunk(1, 5000, 3);
    store.add(parseChunkHeader(c), c);
    c.fill(0);
    assert.equal(parseChunkHeader(store.chunks(idOf(1, 5000))[0]).blockId, 3);
  });

  it("상한을 넘으면 가장 오래 손대지 않은 파일부터 버린다", () => {
    const store = createChunkStore({ maxBytes: 3 * CHUNK_BYTES });
    put(store, 1, 5000, 0);
    put(store, 2, 5000, 0);
    put(store, 1, 5000, 1);
    put(store, 3, 5000, 0);
    assert.deepEqual(store.partials().map((p) => p.encodeId), [1, 3]);
    assert.equal(store.bytes(), 3 * CHUNK_BYTES);
  });
});

// ---------------------------------------------------------------- 워커 배선

/** 브라우저 Worker 의 모양만 흉내 낸다. 메시지는 다음 틱에 돌아온다. */
class FakeWorker {
  constructor(onMessage) {
    this.listeners = new Set();
    this.terminated = false;
    this.onMessage = onMessage;
    this.posted = [];
    setTimeout(() => this.emit({ type: "ready", ok: true }), 0);
  }
  addEventListener(type, fn) {
    if (type === "message") this.listeners.add(fn);
  }
  removeEventListener(_type, fn) {
    this.listeners.delete(fn);
  }
  emit(data) {
    if (this.terminated) return;
    for (const fn of [...this.listeners]) fn({ data });
  }
  postMessage(message) {
    this.posted.push(message);
    setTimeout(() => !this.terminated && this.onMessage(message, (data) => this.emit(data)), 0);
  }
  terminate() {
    this.terminated = true;
  }
}

/**
 * 가짜 워커 한 벌. 스캔 워커는 "픽셀" 을 이미 건진 청크로 보고 그대로 돌려준다(비었으면 코드를
 * 못 찾은 것이다). 조립 워커는 파일마다 서로 다른 블록을 세다가 다 모이면 `files` 에 적어 둔
 * 바이트를 파일로 낸다.
 */
function fakeWorkers(files = new Map()) {
  const sinks = [];
  const scanners = [];
  return {
    sinks,
    scanners,
    makeScanWorker: () => {
      const w = new FakeWorker((msg, reply) => {
        if (msg.pixels.length === 0) reply({ id: msg.id, none: "nocode" });
        else if (msg.pixels.length < CHUNK_BYTES) reply({ id: msg.id, none: "nodata" });
        else reply({ id: msg.id, chunks: msg.pixels });
      });
      scanners.push(w);
      return w;
    },
    makeSinkWorker: () => {
      const blocks = new Map();
      const done = new Set();
      const w = new FakeWorker((msg, reply) => {
        for (const { header, headers } of splitById(msg.chunks).values()) {
          if (done.has(header.id)) continue;
          const seen = blocks.get(header.id) ?? new Set();
          for (const h of headers) seen.add(h.blockId);
          blocks.set(header.id, seen);
          if (seen.size >= blocksNeeded(header.size)) {
            done.add(header.id);
            reply({ type: "file", id: header.id, name: `f${header.encodeId}`, bytes: files.get(header.id) ?? new Uint8Array(0) });
          }
        }
      });
      sinks.push(w);
      return w;
    },
  };
}

const frame = (...chunks) => ({ pixels: joined(...chunks), format: "RGBA", width: 1, height: 1 });
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("cimbar-recv — 디코더", () => {
  it("워커가 다 뜨기 전에는 프레임을 받지 않는다", async () => {
    const fakes = fakeWorkers();
    const decoder = createCimbarDecoder({ ...fakes, scanWorkers: 2, onFile: () => {} });
    assert.equal(decoder.push(frame(chunk(1, 619, 0))), false);
    await decoder.ready;
    assert.equal(decoder.push(frame(chunk(1, 619, 0))), true);
    decoder.close();
  });

  it("블록이 다 모이면 파일 하나를 내고, 그 뒤의 같은 청크는 stale 로 센다", async () => {
    const size = 619 * 2;
    const id = idOf(9, size);
    const bytes = new Uint8Array([1, 2, 3]);
    const fakes = fakeWorkers(new Map([[id, bytes]]));
    const got = [];
    const decoder = createCimbarDecoder({ ...fakes, scanWorkers: 2, onFile: (f) => got.push(f) });
    await decoder.ready;

    decoder.push(frame(chunk(9, size, 0)));
    await tick();
    assert.equal(decoder.stats().fresh, 1);
    assert.equal(decoder.stats().current, id);
    assert.equal(decoder.stats().partials[0].progress, 1 / 2);

    decoder.push(frame(chunk(9, size, 1)));
    await tick();
    await tick();
    assert.equal(got.length, 1);
    assert.equal(got[0].id, id);
    assert.deepEqual(got[0].bytes, bytes);

    // PC 가 같은 묶음을 계속 보여 주면 버린다 — 조립기에 일을 시키지 않는다.
    decoder.push(frame(chunk(9, size, 2), chunk(9, size, 3)));
    await tick();
    const stats = decoder.stats();
    assert.equal(stats.stale, 2);
    assert.equal(stats.staleEncodeId, 9);
    assert.equal(stats.fresh, 2);
    assert.equal(stats.decoded, 1);
    assert.equal(stats.found, 3);
    decoder.close();
  });

  it("코드를 못 찾은 프레임과 찾았지만 못 읽은 프레임을 가른다", async () => {
    const fakes = fakeWorkers();
    const decoder = createCimbarDecoder({ ...fakes, scanWorkers: 2, onFile: () => {} });
    await decoder.ready;
    decoder.push({ pixels: new Uint8Array(0), format: "RGBA", width: 1, height: 1 });
    decoder.push({ pixels: new Uint8Array(10), format: "RGBA", width: 1, height: 1 });
    await tick();
    const stats = decoder.stats();
    assert.equal(stats.frames, 2);
    assert.equal(stats.found, 1, "nodata 만 '찾았다' 로 센다");
    assert.equal(stats.fresh, 0);
    decoder.close();
  });

  it("같은 칸을 다른 묶음이 차지하면 조립기를 새로 띄운다", async () => {
    const fakes = fakeWorkers();
    const events = [];
    const decoder = createCimbarDecoder({
      ...fakes,
      scanWorkers: 2,
      onFile: () => {},
      onEvent: (kind, detail) => events.push([kind, detail]),
    });
    await decoder.ready;
    const size = 619 * 50;
    decoder.push(frame(chunk(3, size, 0), chunk(3, size, 1)));
    await tick();
    // 3 과 11 은 칸이 같다. 프레임 한 장(청크 여러 개)이면 곧바로 문턱을 넘는다.
    decoder.push(frame(...Array.from({ length: TAKEOVER_CHUNKS }, (_, i) => chunk(11, size, i))));
    await tick();
    await tick();
    assert.deepEqual(events.map(([kind]) => kind), ["reset"]);
    assert.equal(events[0][1].encodeId, 11);
    assert.equal(fakes.sinks.length, 2);
    assert.ok(fakes.sinks[0].terminated, "앞 조립기는 내렸다");
    // 새 조립기는 칸을 빼앗은 묶음의 청크만 받았다 — 두 묶음이 한 칸에 섞이면 안 된다.
    assert.deepEqual([...splitById(fakes.sinks[1].posted[0].chunks).keys()], [idOf(11, size)]);
    // 앞 묶음의 진행은 잃지 않았다.
    assert.deepEqual(
      decoder.stats().partials.map((p) => [p.encodeId, p.progress]),
      [[3, 2 / 50], [11, TAKEOVER_CHUNKS / 50]],
    );
    decoder.close();
  });

  it("조립기를 비운 뒤 앞 묶음으로 돌아오면 받아 둔 것부터 되먹여 마저 받는다", async () => {
    const size = 619 * 30;
    const fakes = fakeWorkers(new Map([[idOf(3, size), new Uint8Array([3])]]));
    const got = [];
    const decoder = createCimbarDecoder({ ...fakes, scanWorkers: 2, onFile: (f) => got.push(f) });
    await decoder.ready;
    const run = (encodeId, from, to) =>
      frame(...Array.from({ length: to - from }, (_, i) => chunk(encodeId, size, from + i)));

    decoder.push(run(3, 0, 25));
    await tick();
    decoder.push(run(11, 0, 5)); // 칸이 같다 — 조립기를 비운다
    await tick();
    await tick();
    assert.equal(got.length, 0);

    // 남은 다섯 블록만 더 받으면 끝나야 한다. 되먹이지 않으면 새 조립기는 5/30 뿐이다.
    decoder.push(run(3, 25, 30));
    await tick();
    await tick();
    await tick();
    assert.deepEqual(got.map((f) => f.id), [idOf(3, size)]);
    assert.deepEqual(
      decoder.stats().partials.map((p) => p.encodeId),
      [11],
      "다 받은 것은 보관함에서 치우고, 그사이의 묶음은 남긴다",
    );
    decoder.close();
  });

  it("얼마나 잘 읽히는지 셀 수 있게 스캔한 프레임과 건진 청크를 센다", async () => {
    const fakes = fakeWorkers();
    const decoder = createCimbarDecoder({ ...fakes, scanWorkers: 2, onFile: () => {} });
    await decoder.ready;
    decoder.push({ pixels: new Uint8Array(0), format: "RGBA", width: 1, height: 1 });
    decoder.push(frame(chunk(1, 9000, 0), chunk(1, 9000, 1)));
    await tick();
    assert.equal(decoder.stats().scanned, 2);
    assert.equal(decoder.stats().read, 2);
    decoder.close();
  });

  it("forget 하면 다 받았던 파일을 다시 받는다", async () => {
    const size = 619;
    const id = idOf(20, size);
    const fakes = fakeWorkers(new Map([[id, new Uint8Array([7])]]));
    const got = [];
    const decoder = createCimbarDecoder({ ...fakes, scanWorkers: 2, onFile: (f) => got.push(f) });
    await decoder.ready;
    decoder.push(frame(chunk(20, size, 0)));
    await tick();
    await tick();
    assert.equal(got.length, 1);

    await decoder.forget(id);
    decoder.push(frame(chunk(20, size, 1)));
    await tick();
    await tick();
    assert.equal(got.length, 2, "같은 파일을 한 번 더 냈다");
    decoder.close();
  });

  it("밀려 있으면 새 프레임을 버리고, 버린 것을 센다", async () => {
    const fakes = fakeWorkers();
    const decoder = createCimbarDecoder({ ...fakes, scanWorkers: 2, onFile: () => {} });
    assert.equal(decoder.wants(), false, "아직 뜨지 않았다");
    assert.equal(decoder.stats().dropped, 0, "뜨기 전의 것은 버린 것이 아니다");
    await decoder.ready;
    // 워커마다 푸는 것 하나, 대기 하나.
    for (let i = 0; i < 4; i += 1) assert.equal(decoder.push(frame(chunk(1, 619, 0))), true);
    assert.equal(decoder.stats().inFlight, 4);
    assert.equal(decoder.wants(), false);
    assert.equal(decoder.push(frame(chunk(1, 619, 0))), false);
    assert.equal(decoder.stats().dropped, 1);
    await tick();
    assert.equal(decoder.wants(), true);
    assert.equal(decoder.stats().inFlight, 0);
    decoder.close();
  });

  it("순번이 아니라 한가한 워커에 맡긴다", async () => {
    const fakes = fakeWorkers();
    const decoder = createCimbarDecoder({ ...fakes, scanWorkers: 2, onFile: () => {} });
    await decoder.ready;
    const [slow, fast] = fakes.scanners;
    slow.onMessage = () => {}; // 답하지 않는다
    for (let i = 0; i < 4; i += 1) {
      assert.equal(decoder.push(frame(chunk(1, 9000, i))), true);
      await tick();
    }
    assert.ok(slow.posted.length <= 2);
    assert.ok(fast.posted.length >= 2, `빠른 워커가 ${fast.posted.length}장을 풀었다`);
    decoder.close();
  });

  it("WASM 이 죽은 워커는 새로 띄우고, 거듭 죽으면 그림을 줄여 달라고 한다", async () => {
    const fakes = fakeWorkers();
    const decoder = createCimbarDecoder({ ...fakes, scanWorkers: 2, onFile: () => {} });
    await decoder.ready;
    const die = (msg, reply) => reply({ id: msg.id, none: "error", detail: "Aborted(OOM)", fatal: true });
    fakes.scanners[0].onMessage = die;
    decoder.push(frame(chunk(1, 9000, 0)));
    await tick();
    await tick();
    assert.ok(fakes.scanners[0].terminated);
    assert.equal(fakes.scanners.length, 3);
    assert.equal(decoder.sideLimit(), Infinity, "한 번은 우연일 수 있다");
    assert.equal(decoder.stats().inFlight, 0);

    fakes.scanners[1].onMessage = die;
    fakes.scanners[2].onMessage = die;
    decoder.push(frame(chunk(1, 9000, 1)));
    decoder.push(frame(chunk(1, 9000, 2)));
    await tick();
    await tick();
    assert.equal(decoder.sideLimit(), SAFE_SIDE);

    // 새로 뜬 워커가 일을 이어받는다.
    decoder.push(frame(chunk(1, 9000, 3)));
    await tick();
    assert.equal(decoder.stats().fresh, 1);
    decoder.close();
  });

  it("끝없이 죽으면 그만 띄우고 말한다", async () => {
    const fakes = fakeWorkers();
    const errors = [];
    const make = fakes.makeScanWorker;
    const decoder = createCimbarDecoder({
      ...fakes,
      makeScanWorker: () => {
        const w = make();
        w.onMessage = (msg, reply) => reply({ id: msg.id, none: "error", detail: "Aborted(OOM)", fatal: true });
        return w;
      },
      scanWorkers: 2,
      onFile: () => {},
      onEvent: (kind, detail) => errors.push([kind, detail.error]),
    });
    await decoder.ready;
    for (let i = 0; i < 20; i += 1) {
      decoder.push(frame(chunk(1, 9000, i)));
      await tick();
    }
    assert.ok(fakes.scanners.length < 12, `${fakes.scanners.length}개나 띄웠다`);
    assert.ok(errors.some(([kind, error]) => kind === "error" && /OOM/.test(error)));
    decoder.close();
  });

  it("같은 블록을 두 번 읽은 것은 진행으로 세지 않는다", async () => {
    const fakes = fakeWorkers();
    const decoder = createCimbarDecoder({ ...fakes, scanWorkers: 2, onFile: () => {} });
    await decoder.ready;
    decoder.push(frame(chunk(1, 90000, 0), chunk(1, 90000, 1)));
    await tick();
    decoder.push(frame(chunk(1, 90000, 1), chunk(1, 90000, 2)));
    await tick();
    const stats = decoder.stats();
    assert.equal(stats.read, 4);
    assert.equal(stats.gained, 3);
    assert.equal(stats.hits, 2);
    decoder.close();
  });

  it("스캔 워커 수 — 코어에 맞추되 iOS 는 둘", () => {
    assert.equal(scanWorkerCount({ cores: 8 }), 4);
    assert.equal(scanWorkerCount({ cores: 4 }), 3);
    assert.equal(scanWorkerCount({ cores: 1 }), 2);
    assert.equal(scanWorkerCount({ cores: 8, ios: true }), 2);
  });
});

// ---------------------------------------------------------------- 프레임 펌프

describe("cimbar-recv — 프레임 펌프", () => {
  const saved = { VideoFrame: globalThis.VideoFrame, document: globalThis.document };
  afterEach(() => Object.assign(globalThis, saved));

  it("가운데 정사각형은 짝수 자리에 짝수 크기다", () => {
    assert.deepEqual(centerSquare(3840, 2160), { x: 840, y: 0, side: 2160 });
    assert.deepEqual(centerSquare(1080, 1920), { x: 0, y: 420, side: 1080 });
    const odd = centerSquare(1283, 721);
    assert.equal(odd.side, 720);
    assert.ok(odd.x % 2 === 0 && odd.x + odd.side <= 1283);
  });

  /// 한 프레임을 돌리고 decoder 가 받은 것을 돌려준다.
  async function pumpOnce({ format, visible, video = {}, sideLimit = Infinity, wants = true }) {
    const copies = [];
    const drawn = [];
    let closed = 0;
    globalThis.VideoFrame = class {
      constructor() {
        this.format = format;
        this.visibleRect = { x: 0, y: 0, ...visible };
        // 기기를 돌리면 보이는 크기는 가로세로가 바뀐 채로 온다.
        this.displayWidth = visible.height;
        this.displayHeight = visible.width;
      }
      allocationSize({ rect, format: as }) {
        return rect.width * rect.height * (as === "RGBA" ? 4 : 1.5);
      }
      async copyTo(_pixels, params) {
        copies.push(params);
      }
      close() {
        closed += 1;
      }
    };
    globalThis.document = {
      createElement: () => ({
        getContext: () => ({
          drawImage: (_v, ...at) => drawn.push(at),
          getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        }),
      }),
    };
    let fire = null;
    const pushed = [];
    const stop = startFramePump(
      {
        videoWidth: visible.width,
        videoHeight: visible.height,
        requestVideoFrameCallback: (fn) => {
          fire = fn;
          return 1;
        },
        cancelVideoFrameCallback() {},
        ...video,
      },
      { wants: () => wants, sideLimit: () => sideLimit, push: (f) => pushed.push(f) },
    );
    const first = fire;
    fire = null;
    await first();
    assert.ok(fire, "다음 프레임을 기다린다");
    stop();
    return { pushed, copies, drawn, closed };
  }

  it("4K NV12 는 가운데만 그대로 복사하고, 크기는 복사한 것의 크기다", async () => {
    const { pushed, copies, closed } = await pumpOnce({ format: "NV12", visible: { width: 3840, height: 2160 } });
    assert.deepEqual(copies[0].rect, { x: 840, y: 0, width: 2160, height: 2160 });
    assert.deepEqual(copies[0].layout, [{ offset: 0, stride: 2160 }, { offset: 2160 * 2160, stride: 2160 }]);
    const [f] = pushed;
    assert.deepEqual([f.format, f.width, f.height, f.pixels.length], ["NV12", 2160, 2160, 2160 * 2160 * 1.5]);
    assert.equal(closed, 1);
  });

  it("YUV 가 아니면 WASM 힙에 들어가게 줄여 그린다", async () => {
    const { pushed, copies, drawn, closed } = await pumpOnce({ format: "BGRA", visible: { width: 3840, height: 2160 } });
    assert.equal(copies.length, 0);
    assert.deepEqual(drawn[0], [840, 0, 2160, 2160, 0, 0, MAX_SIDE_RGBA, MAX_SIDE_RGBA]);
    assert.deepEqual([pushed[0].format, pushed[0].width], ["RGBA", MAX_SIDE_RGBA]);
    assert.equal(closed, 1, "쓰지 않은 프레임도 놓아야 카메라가 멈추지 않는다");
  });

  it("워커가 거듭 죽어 상한이 내려가면 YUV 도 줄인다", async () => {
    const { pushed } = await pumpOnce({
      format: "NV12",
      visible: { width: 3840, height: 2160 },
      sideLimit: SAFE_SIDE,
    });
    assert.deepEqual([pushed[0].format, pushed[0].width], ["RGBA", SAFE_SIDE]);
  });

  it("받을 수 없으면 뜨지도 않는다", async () => {
    const { pushed, copies, drawn } = await pumpOnce({
      format: "NV12",
      visible: { width: 1920, height: 1080 },
      wants: false,
    });
    assert.deepEqual([pushed.length, copies.length, drawn.length], [0, 0, 0]);
  });
});

// ---------------------------------------------------------------- 벤더

describe("벤더 — libcimbar", () => {
  // PC 가 그린 것을 폰이 읽으려면 두 앱이 같은 WASM 을 써야 한다. 데스크톱 테스트
  // (`tests/frontend.test.js`)도 같은 것을 본다 — 어느 쪽에서 먼저 올려도 걸린다.
  const vendor = path.join(mobileRoot, "www", "vendor", "cimbar");
  const notice = fs.readFileSync(path.join(vendor, "NOTICE.md"), "utf8");

  for (const file of fs.readdirSync(vendor).filter((f) => /^cimbar_js\..*\.(js|wasm)$/.test(f))) {
    it(`${file} 는 NOTICE.md 에 적힌 해시와 같다`, () => {
      const bytes = fs.readFileSync(path.join(vendor, file));
      const digest = crypto.createHash("sha256").update(bytes).digest("hex");
      assert.ok(notice.includes(digest), `NOTICE.md 에 ${file} 의 sha256(${digest})이 없다`);
      const pc = path.join(repoRoot, "src", "vendor", "cimbar", file);
      if (fs.existsSync(pc)) assert.ok(fs.readFileSync(pc).equals(bytes), "PC 와 폰의 사본이 다르다");
    });
  }

  for (const worker of ["cimbar-scan-worker.js", "cimbar-sink-worker.js"]) {
    it(`${worker} 가 실제로 있는 글루 파일을 부른다`, () => {
      const source = fs.readFileSync(path.join(mobileRoot, "www", worker), "utf8");
      const glue = source.match(/CIMBAR_GLUE = "([^"]+)"/)?.[1];
      assert.ok(glue, "CIMBAR_GLUE 를 찾지 못했다");
      assert.ok(fs.existsSync(path.join(mobileRoot, "www", glue)), `${glue} 가 없다`);
    });
  }

  it("라이선스 고지를 함께 싣는다", () => {
    assert.match(fs.readFileSync(path.join(vendor, "LICENSE"), "utf8"), /Mozilla Public License/);
    assert.ok(fs.existsSync(path.join(vendor, "THIRD_PARTY.md")));
  });
});
