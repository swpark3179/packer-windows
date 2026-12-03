// 화면 코드로 받은 묶음(PKC1 봉투)을 하나의 컨테이너로 되돌린다.
//
// PC 는 armor 를 벗긴 컨테이너 바이트를 6 MiB 씩 잘라, 묶음마다 96 B 봉투를 씌워 cimbar 파일 하나로
// 보낸다 (`src-tauri/src/cimbar.rs`). 이 파일이 그 봉투를 읽고, 순서와 상관없이 들어오는 묶음을
// 제자리에 채워 넣는다. 묶음이 하나뿐인 작은 결과도 똑같이 봉투를 쓴다 — 갈래가 없다.
//
//   0   4  "PKC1"
//   4   1  version = 1
//   5   1  flags = 0
//   6   2  index (u16 LE, 0부터)
//   8   2  count (u16 LE)
//   10  6  예약 (0)
//   16  8  컨테이너 전체 길이 (u64 LE)
//   24  8  이 묶음의 offset (u64 LE)
//   32  32 컨테이너 전체 SHA-256
//   64  32 이 묶음 본문 SHA-256
//   96  …  본문
//
// 의존성이 없다 (`sha256.js` 는 WebCrypto 가 없을 때만 쓴다). DOM 도 Capacitor 도 모른다.
// 계약은 `tests/fixtures/cimbar-envelope.json` 골든 픽스처가 Rust 와 함께 못박는다.
"use strict";

import { Sha256 } from "./sha256.js";

export const MAGIC = "PKC1";
export const VERSION = 1;
export const HEADER_LEN = 96;
/** 한 번에 받을 수 있는 컨테이너의 최대 크기. `cimbar.rs` 의 `MAX_TOTAL_BYTES` 와 같아야 한다. */
export const MAX_TOTAL_BYTES = 128 * 1024 * 1024;

const MAGIC_BYTES = [0x50, 0x4b, 0x43, 0x31];

/** SHA-256. WebCrypto 가 있으면 그쪽이 훨씬 빠르다 (128 MiB 도 1초 안쪽). */
export async function digest(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    return new Uint8Array(await subtle.digest("SHA-256", bytes));
  }
  return new Sha256().update(bytes).digest();
}

export const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/** u64 LE. 2^53 을 넘는 값은 어차피 상한 밖이므로 Infinity 로 접어 거절되게 한다. */
function u64(view, at) {
  const lo = view.getUint32(at, true);
  const hi = view.getUint32(at + 4, true);
  return hi >= 0x200000 ? Infinity : hi * 0x100000000 + lo;
}

/**
 * 봉투를 읽고 검증한다.
 *
 * @returns {Promise<{ok: true, segment: object} | {ok: false, reason: string}>}
 *   reason: "not-packer" | "version" | "structure" | "too-large" | "damaged"
 */
export async function parseEnvelope(bytes) {
  if (!(bytes instanceof Uint8Array) && ArrayBuffer.isView(bytes)) {
    bytes = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (!bytes || bytes.length < HEADER_LEN || MAGIC_BYTES.some((b, i) => bytes[i] !== b)) {
    return { ok: false, reason: "not-packer" };
  }
  if (bytes[4] !== VERSION) return { ok: false, reason: "version" };

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const index = view.getUint16(6, true);
  const count = view.getUint16(8, true);
  const total = u64(view, 16);
  const offset = u64(view, 24);
  const body = bytes.subarray(HEADER_LEN);

  if (total > MAX_TOTAL_BYTES) return { ok: false, reason: "too-large" };
  if (!structureOk({ index, count, total, offset, length: body.length })) {
    return { ok: false, reason: "structure" };
  }

  const bodySha = bytes.subarray(64, 96);
  if (!sameBytes(await digest(body), bodySha)) return { ok: false, reason: "damaged" };

  const sha = bytes.slice(32, 64);
  return {
    ok: true,
    segment: {
      index,
      count,
      total,
      offset,
      body,
      sha,
      shaHex: hex(sha),
      /** PC 화면과 cimbar 파일 이름에 나오는 지문 (SHA 앞 8 B). */
      fingerprint: hex(sha.subarray(0, 8)),
    },
  };
}

/**
 * 봉투의 숫자들이 서로 맞는지. PC 는 `offset = index × 묶음 크기` 로 자르고 마지막 묶음만 짧다.
 * 머리말만으로 그 관계를 다 확인할 수 있다 — 묶음 크기는 앞 묶음이면 본문 길이, 마지막 묶음이면
 * `offset / index` 다.
 */
function structureOk({ index, count, total, offset, length }) {
  if (count === 0 || index >= count || total === 0 || length === 0) return false;
  if (offset + length > total) return false;
  const last = index === count - 1;
  let size;
  if (!last) {
    size = length;
    if (offset !== index * size) return false;
  } else {
    if (offset + length !== total) return false;
    if (index === 0) return offset === 0;
    if (offset % index !== 0) return false;
    size = offset / index;
    if (length > size) return false;
  }
  return Math.ceil(total / size) === count;
}

// ---------------------------------------------------------------- 모으기

/**
 * 빈 모음. 처음 받은 묶음의 컨테이너에 고정된다 — 다른 컨테이너의 묶음은 섞지 않는다.
 */
export function createAssembly() {
  return {
    sha: null,
    shaHex: "",
    fingerprint: "",
    total: 0,
    count: 0,
    /** 받은 묶음의 index (0부터). */
    have: new Set(),
    /** 컨테이너 크기만큼 미리 잡은 자리. 묶음은 받는 대로 제 offset 에 복사한다. */
    buffer: null,
  };
}

/**
 * 묶음 하나(봉투째)를 넣는다.
 *
 * @returns {Promise<object>} status 가
 *   "added"      새 묶음. `index` (0부터), `count`.
 *   "duplicate"  이미 받은 묶음.
 *   "foreign"    다른 컨테이너의 묶음. `fingerprint` 로 어느 것인지 말한다.
 *   "rejected"   `reason` 은 parseEnvelope 와 같다.
 */
export async function addSegment(assembly, bytes) {
  const parsed = await parseEnvelope(bytes);
  if (!parsed.ok) return { status: "rejected", reason: parsed.reason };
  const seg = parsed.segment;

  if (assembly.sha === null) {
    assembly.sha = seg.sha;
    assembly.shaHex = seg.shaHex;
    assembly.fingerprint = seg.fingerprint;
    assembly.total = seg.total;
    assembly.count = seg.count;
    assembly.buffer = new Uint8Array(seg.total);
  } else if (seg.shaHex !== assembly.shaHex) {
    return { status: "foreign", fingerprint: seg.fingerprint, index: seg.index, count: seg.count };
  } else if (seg.total !== assembly.total || seg.count !== assembly.count) {
    // 지문이 같은데 크기가 다르다 — PC 쪽 버그가 아니면 일어날 수 없다. 섞지 않는다.
    return { status: "rejected", reason: "structure" };
  }

  if (assembly.have.has(seg.index)) return { status: "duplicate", index: seg.index, count: seg.count };

  assembly.buffer.set(seg.body, seg.offset);
  assembly.have.add(seg.index);
  return { status: "added", index: seg.index, count: seg.count };
}

/** 아직 못 받은 묶음 번호. **1부터** 센다 — 사람이 읽고 PC 에 옮겨 치는 번호다. */
export function missingSegments(assembly) {
  const missing = [];
  for (let index = 0; index < assembly.count; index += 1) {
    if (!assembly.have.has(index)) missing.push(index + 1);
  }
  return missing;
}

export function isComplete(assembly) {
  return assembly.count > 0 && assembly.have.size === assembly.count;
}

/**
 * 다 모인 컨테이너를 꺼낸다. 전체 SHA-256 을 확인한다 — 묶음마다 확인했어도, 묶음 사이의 자리가
 * 어긋났다면 여기서만 드러난다.
 */
export async function takeContainer(assembly) {
  if (!isComplete(assembly)) throw new Error("묶음이 다 모이지 않았습니다.");
  const sha = await digest(assembly.buffer);
  if (!sameBytes(sha, assembly.sha)) {
    throw new Error("다 모았지만 보낸 내용과 다릅니다 — 처음부터 다시 받아 주세요.");
  }
  return assembly.buffer;
}

/**
 * 이 encode_id 가 이 컨테이너의 몇 번째 묶음인가 (0부터). 모르면 null.
 *
 * PC 는 `encode_id = (sha[0] + index) & 0x7F` 로 정한다. 받는 중인 묶음을 화면에 "3번 묶음" 이라고
 * 말해 주려면 이것을 거꾸로 풀어야 한다. 묶음은 128 MiB / 6 MiB = 22개를 넘지 않아 겹치지 않는다.
 */
export function segmentOfEncodeId(assembly, encodeId) {
  if (assembly.sha === null) return null;
  const index = (encodeId - assembly.sha[0]) & 0x7f;
  return index < assembly.count ? index : null;
}

/**
 * 번호 목록을 사람이 읽고 **PC 에 그대로 옮겨 적을 수 있는** 문자열로 줄인다.
 *
 *   [1, 2, 3, 7]  →  `{ text: "1~3, 7", more: 0 }`
 *
 * PC 의 '남은 묶음만 보내기' 입력칸이 이 표기를 그대로 받는다 (`src/main.js` 의 `parsePageList`).
 * 폰 화면에 뜬 글자를 옮겨 치면 PC 가 그 묶음들만 보여 준다. **두 표기가 어긋나면 그 길이 끊긴다.**
 *
 * @param indices 오름차순 번호
 * @param groups 보여 줄 묶음의 최대 개수. 넘치면 `more` 에 남은 묶음 수를 담고 뒤를 자른다.
 */
export function summarizeIndices(indices, groups = 4) {
  const runs = [];
  for (const index of indices) {
    const last = runs[runs.length - 1];
    if (last && index === last[1] + 1) last[1] = index;
    else runs.push([index, index]);
  }
  const text = runs
    .slice(0, groups)
    .map(([from, to]) => (from === to ? String(from) : `${from}~${to}`))
    .join(", ");
  return { text, more: Math.max(0, runs.length - groups) };
}
