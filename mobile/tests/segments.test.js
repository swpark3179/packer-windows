// segments.js 를 검증한다 — 화면 코드로 받은 묶음(PKC1 봉투)을 컨테이너로 되돌리는 일.
//
//   npm test
//
// **의존성이 없어서 `npm install` 없이도 돌아간다.**
//
// 계약의 기준은 Rust 가 만든 골든 픽스처다 (`src-tauri/tests/cimbar_format.rs` →
// `tests/fixtures/cimbar-envelope.json`). PC 가 봉투를 바꾸면 그 테스트가 픽스처를 다시 만들고,
// 이쪽이 함께 깨져서 두 쪽이 어긋난 채로 나가지 않는다.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  HEADER_LEN,
  MAX_TOTAL_BYTES,
  addSegment,
  createAssembly,
  digest,
  hex,
  isComplete,
  missingSegments,
  parseEnvelope,
  segmentOfEncodeId,
  summarizeIndices,
  takeContainer,
} from "../www/segments.js";
import { Sha256 } from "../www/sha256.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const golden = JSON.parse(fs.readFileSync(path.join(root, "tests", "fixtures", "cimbar-envelope.json"), "utf8"));

const unhex = (text) => Uint8Array.from({ length: text.length / 2 }, (_, i) => Number.parseInt(text.slice(i * 2, i * 2 + 2), 16));
const SOURCE = unhex(golden.source);
const SEGMENTS = golden.segments.map((s) => ({ ...s, bytes: unhex(s.bytes) }));

/** 봉투를 직접 만든다 — 골든 픽스처에 없는 경계를 시험할 때. `cimbar.rs` 의 `segment()` 와 같다. */
async function envelope({ index, count, total, offset, sha, body, version = 1 }) {
  const out = new Uint8Array(HEADER_LEN + body.length);
  const view = new DataView(out.buffer);
  out.set([0x50, 0x4b, 0x43, 0x31], 0);
  out[4] = version;
  view.setUint16(6, index, true);
  view.setUint16(8, count, true);
  view.setBigUint64(16, BigInt(total), true);
  view.setBigUint64(24, BigInt(offset), true);
  out.set(sha, 32);
  out.set(await digest(body), 64);
  out.set(body, HEADER_LEN);
  return out;
}

/** 컨테이너를 `size` 씩 잘라 봉투를 씌운다. */
async function split(container, size) {
  const sha = await digest(container);
  const count = Math.ceil(container.length / size);
  const out = [];
  for (let index = 0; index < count; index += 1) {
    const offset = index * size;
    const body = container.subarray(offset, Math.min(offset + size, container.length));
    out.push(await envelope({ index, count, total: container.length, offset, sha, body }));
  }
  return out;
}

describe("골든 픽스처 — Rust 와 같은 봉투", () => {
  it("묶음마다 봉투를 읽어 index · count · offset 이 Rust 와 맞는다", async () => {
    assert.equal(SEGMENTS.length, 4);
    for (const [index, seg] of SEGMENTS.entries()) {
      const parsed = await parseEnvelope(seg.bytes);
      assert.ok(parsed.ok, `${index}: ${parsed.reason}`);
      assert.equal(parsed.segment.index, index);
      assert.equal(parsed.segment.count, SEGMENTS.length);
      assert.equal(parsed.segment.total, SOURCE.length);
      assert.equal(parsed.segment.offset, index * golden.segmentSize);
      assert.equal(parsed.segment.shaHex, golden.sha256);
      // 파일 이름과 화면에 나오는 지문은 SHA 앞 8 B 다.
      assert.ok(seg.name.includes(parsed.segment.fingerprint), seg.name);
      // encode_id = (sha[0] + index) & 0x7F — 거꾸로 풀어 "몇 번 묶음" 을 말한다.
      assert.equal(seg.encodeId, (parsed.segment.sha[0] + index) & 0x7f);
    }
  });

  it("뒤섞인 순서로 넣어도 원본과 바이트 단위로 같다", async () => {
    const assembly = createAssembly();
    for (const index of [2, 0, 3, 1]) {
      const result = await addSegment(assembly, SEGMENTS[index].bytes);
      assert.equal(result.status, "added");
      assert.equal(result.index, index);
    }
    assert.ok(isComplete(assembly));
    assert.deepEqual(await takeContainer(assembly), SOURCE);
  });

  it("encode_id 로 묶음 번호를 되찾는다", async () => {
    const assembly = createAssembly();
    assert.equal(segmentOfEncodeId(assembly, SEGMENTS[0].encodeId), null, "모르면 null");
    await addSegment(assembly, SEGMENTS[1].bytes);
    for (const [index, seg] of SEGMENTS.entries()) {
      assert.equal(segmentOfEncodeId(assembly, seg.encodeId), index);
    }
    // 이 컨테이너의 묶음 범위 밖이면 null.
    assert.equal(segmentOfEncodeId(assembly, (SEGMENTS[3].encodeId + 1) & 0x7f), null);
  });
});

describe("parseEnvelope — 거절", () => {
  it("Packer 봉투가 아니면 not-packer", async () => {
    assert.equal((await parseEnvelope(new Uint8Array(10))).reason, "not-packer");
    const wrong = SEGMENTS[0].bytes.slice();
    wrong[0] = 0x51;
    assert.equal((await parseEnvelope(wrong)).reason, "not-packer");
  });

  it("다른 버전이면 version", async () => {
    const newer = SEGMENTS[0].bytes.slice();
    newer[4] = 2;
    assert.equal((await parseEnvelope(newer)).reason, "version");
  });

  it("본문이 한 바이트만 달라도 damaged", async () => {
    const bad = SEGMENTS[1].bytes.slice();
    bad[HEADER_LEN + 7] ^= 1;
    assert.equal((await parseEnvelope(bad)).reason, "damaged");
  });

  it("숫자들이 서로 안 맞으면 structure", async () => {
    const sha = await digest(SOURCE);
    const body = SOURCE.subarray(0, 300);
    const cases = [
      { index: 4, count: 4, total: 1000, offset: 0 }, // index >= count
      { index: 0, count: 0, total: 1000, offset: 0 }, // count 0
      { index: 1, count: 4, total: 1000, offset: 0 }, // offset 이 index × 크기가 아니다
      { index: 0, count: 3, total: 1000, offset: 0 }, // 300 씩이면 4개다
      { index: 3, count: 4, total: 1000, offset: 800 }, // 마지막인데 끝에 닿지 않는다 (800+300)
    ];
    for (const c of cases) {
      const bytes = await envelope({ ...c, sha, body });
      assert.equal((await parseEnvelope(bytes)).reason, "structure", JSON.stringify(c));
    }
    // 마지막 묶음이 앞 묶음보다 길면 안 된다.
    const tail = await envelope({ index: 1, count: 2, total: 700, offset: 300, sha, body: SOURCE.subarray(0, 400) });
    assert.equal((await parseEnvelope(tail)).reason, "structure");
  });

  it("상한을 넘는 크기는 too-large", async () => {
    const bytes = await envelope({
      index: 0,
      count: 1,
      total: MAX_TOTAL_BYTES + 1,
      offset: 0,
      sha: new Uint8Array(32),
      body: new Uint8Array(3),
    });
    assert.equal((await parseEnvelope(bytes)).reason, "too-large");
  });

  it("묶음 하나짜리도 같은 봉투다", async () => {
    const container = SOURCE.subarray(0, 123);
    const [only] = await split(container, 300);
    const parsed = await parseEnvelope(only);
    assert.ok(parsed.ok);
    assert.equal(parsed.segment.count, 1);
    const assembly = createAssembly();
    assert.equal((await addSegment(assembly, only)).status, "added");
    assert.deepEqual(await takeContainer(assembly), container);
  });
});

describe("모으기", () => {
  it("같은 묶음은 duplicate, 다른 컨테이너는 foreign 이고 섞지 않는다", async () => {
    const assembly = createAssembly();
    await addSegment(assembly, SEGMENTS[0].bytes);
    assert.equal((await addSegment(assembly, SEGMENTS[0].bytes)).status, "duplicate");

    const other = Uint8Array.from(SOURCE, (b) => b ^ 0x5a);
    const [first] = await split(other, golden.segmentSize);
    const result = await addSegment(assembly, first);
    assert.equal(result.status, "foreign");
    assert.equal(result.fingerprint, hex((await digest(other)).subarray(0, 8)));
    assert.deepEqual([...assembly.have], [0]);
  });

  it("남은 묶음은 1부터 센 번호로, PC 에 옮겨 칠 수 있게", async () => {
    const container = Uint8Array.from({ length: 3000 }, (_, i) => i % 251);
    const parts = await split(container, 300); // 10개
    const assembly = createAssembly();
    for (const index of [0, 1, 2, 5, 9]) await addSegment(assembly, parts[index]);
    assert.deepEqual(missingSegments(assembly), [4, 5, 7, 8, 9]);
    assert.equal(summarizeIndices(missingSegments(assembly)).text, "4~5, 7~9");
    assert.ok(!isComplete(assembly));
    await assert.rejects(takeContainer(assembly), /다 모이지/);
  });

  it("묶음은 맞는데 전체가 어긋나면 꺼내지 않는다", async () => {
    // 지문(전체 SHA)을 거짓으로 적은 봉투 — 묶음마다의 검사는 통과한다.
    const container = SOURCE.subarray(0, 600);
    const lie = new Uint8Array(32).fill(7);
    const parts = [];
    for (let index = 0; index < 2; index += 1) {
      const body = container.subarray(index * 300, index * 300 + 300);
      parts.push(await envelope({ index, count: 2, total: 600, offset: index * 300, sha: lie, body }));
    }
    const assembly = createAssembly();
    for (const part of parts) assert.equal((await addSegment(assembly, part)).status, "added");
    assert.ok(isComplete(assembly));
    await assert.rejects(takeContainer(assembly), /보낸 내용과 다릅니다/);
  });
});

describe("digest", () => {
  it("WebCrypto 가 없어도 같은 값을 낸다", async () => {
    const want = await digest(SOURCE);
    assert.equal(hex(want), golden.sha256);
    assert.equal(hex(new Sha256().update(SOURCE).digest()), golden.sha256);
  });
});

describe("summarizeIndices", () => {
  /**
   * **표기가 데스크톱과 맞아야 한다.** 이 글자를 그대로 PC 의 '남은 묶음만 보내기' 에 옮겨 치면
   * 그 묶음들만 보여야 하고, 그쪽 파서는 `src/main.js` 의 `parsePageList` 다. 여기서 `~` 를
   * 다른 기호로 바꾸면 그 길이 조용히 끊긴다.
   */
  it("이어진 번호를 범위로 접는다", () => {
    assert.deepEqual(summarizeIndices([1, 2, 3, 7]), { text: "1~3, 7", more: 0 });
    assert.deepEqual(summarizeIndices([5]), { text: "5", more: 0 });
    assert.deepEqual(summarizeIndices([]), { text: "", more: 0 });
    assert.deepEqual(summarizeIndices([3, 4]).text, "3~4");
  });

  it("너무 길면 뒤를 접고 몇 묶음이 남았는지 알려 준다", () => {
    const many = [1, 3, 5, 7, 9, 11];
    assert.deepEqual(summarizeIndices(many), { text: "1, 3, 5, 7", more: 2 });
    assert.deepEqual(summarizeIndices(many, 6), { text: "1, 3, 5, 7, 9, 11", more: 0 });
  });
});
