// cimbar fountain 청크의 머리말을 읽고, 조립 워커에 무엇을 넘길지 고른다. DOM 도 WASM 도 모른다.
//
// libcimbar 는 프레임 하나를 fountain 청크 여러 개로 채운다 (mode B 는 625 B × 12). 청크마다
// 앞 6 B 가 `FountainMetadata` 다 (`src/lib/fountain/FountainMetadata.h`):
//
//   [0]    bit 0-6 encode_id, bit 7 = 크기의 bit 24
//   [1..4) 크기의 bit 16-23, 8-15, 0-7 (zstd 로 줄인 뒤의 파일 크기, 25비트)
//   [4..6) block_id (big endian)
//
// 앞 4 B 를 little endian u32 로 읽은 값이 libcimbar 의 "파일 id" 다 (완료 시 돌려주는 값).
//
// **슬롯 가드가 필요한 이유.** 조립기는 진행 중인 파일을 encode_id 의 하위 3비트로 8칸에 나눠
// 담고, 칸이 같으면 크기만 맞춰 본다. PC 가 묶음 k 를 보여 주다 k+8 로 넘어가면(크기는 같다) 두
// 묶음의 블록이 한 칸에 섞여 엉뚱한 바이트가 나온다. 그래서 이 파일이 칸을 장부로 들고 있다가,
// 다른 파일이 이미 차지한 칸에 새 파일이 들어오면 조립기를 비우라고(reset) 알린다.
"use strict";

/** mode B 청크 하나의 크기 (머리말 포함). */
export const CHUNK_BYTES = 625;
/** 청크 머리말 크기. */
export const CHUNK_HEADER = 6;
/** mode B 프레임 한 장이 싣는 청크 수. */
export const FRAME_CHUNKS = 12;
/** 칸 수 — libcimbar 의 `stream_slot()` 은 `encode_id & 7` 이다. */
export const SLOTS = 8;
/**
 * 새 파일이 남의 칸을 빼앗으려면 이만큼의 청크가 쌓여야 한다. 프레임 한 장이 청크 12개라 실제
 * 전환에서는 곧바로 넘는다. 잘못 읽힌 청크 한두 개가 쌓아 둔 진행을 날리지 않게 하는 문턱이다.
 */
export const TAKEOVER_CHUNKS = 3;

/** 청크 머리말을 읽는다. */
export function parseChunkHeader(bytes, offset = 0) {
  const b0 = bytes[offset];
  const encodeId = b0 & 0x7f;
  const size = ((b0 & 0x80) << 17) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
  const blockId = (bytes[offset + 4] << 8) | bytes[offset + 5];
  const id = (b0 | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
  return { encodeId, size, blockId, id, slot: encodeId % SLOTS };
}

/** 이 크기의 파일을 다 모으려면 서로 다른 블록이 대략 몇 개 필요한가. */
export function blocksNeeded(size) {
  return Math.max(1, Math.ceil(size / (CHUNK_BYTES - CHUNK_HEADER)));
}

/**
 * 스캔 결과(청크 여러 개를 이은 바이트)를 파일 id 별로 나눈다.
 * @returns {Map<number, {header, headers: object[], chunks: Uint8Array[]}>}
 */
export function splitById(buf) {
  const out = new Map();
  for (let at = 0; at + CHUNK_BYTES <= buf.length; at += CHUNK_BYTES) {
    const header = parseChunkHeader(buf, at);
    if (!header.size) continue; // 빈 청크 — 조립기도 버린다 (-11)
    let entry = out.get(header.id);
    if (!entry) {
      entry = { header, headers: [], chunks: [] };
      out.set(header.id, entry);
    }
    entry.headers.push(header);
    entry.chunks.push(buf.subarray(at, at + CHUNK_BYTES));
  }
  return out;
}

/** 청크 목록을 하나로 잇는다. */
export function joinChunks(chunks) {
  const out = new Uint8Array(chunks.length * CHUNK_BYTES);
  chunks.forEach((c, i) => out.set(c, i * CHUNK_BYTES));
  return out;
}

/**
 * 조립기 칸 장부.
 *
 * `admit(header, n)` 은 그 파일의 청크 n 개를 조립기에 넘겨도 되는지 답한다.
 *   "send"   넘긴다.
 *   "done"   이미 다 모은 파일 — 버린다 (조립기도 버리지만 일을 덜 시킨다).
 *   "wait"   남의 칸이다. 문턱을 넘을 때까지 버린다.
 *   "reset"  문턱을 넘었다 — 조립기를 비우고 다시 띄운 뒤 넘긴다 (`reset()` 을 부른 다음).
 */
export function createSlotGuard() {
  /** slot → 그 칸을 차지한 파일 id */
  const active = new Map();
  /** 칸을 기다리는 파일 id → 쌓인 청크 수 */
  const pending = new Map();
  const done = new Set();

  function claim(header) {
    active.set(header.slot, header.id);
    pending.delete(header.id);
  }

  return {
    admit(header, n = 1) {
      if (done.has(header.id)) return "done";
      const owner = active.get(header.slot);
      if (owner === undefined) {
        claim(header);
        return "send";
      }
      if (owner === header.id) return "send";
      const seen = (pending.get(header.id) || 0) + n;
      pending.set(header.id, seen);
      return seen >= TAKEOVER_CHUNKS ? "reset" : "wait";
    },

    /** 조립기를 새로 띄운 직후. 조립기 안의 진행은 모두 사라졌다. `header` 의 파일이 칸을 갖는다. */
    reset(header) {
      active.clear();
      pending.clear();
      if (header) claim(header);
    },

    finish(id) {
      done.add(id);
      for (const [slot, owner] of active) if (owner === id) active.delete(slot);
      pending.delete(id);
    },

    isDone(id) {
      return done.has(id);
    },

    /** 다 받았던 파일을 잊는다. 그 청크가 다시 오면 처음부터 모은다. */
    forget(id) {
      done.delete(id);
    },
  };
}

/**
 * 보관할 청크의 상한. 아직 못 받은 묶음만 들고 있으므로 한 컨테이너(128 MiB)면 머리말까지 쳐도 이
 * 안이다. 다른 결과의 묶음까지 쌓여 넘치면 가장 오래 손대지 않은 것부터 버린다.
 */
export const MAX_STORE_BYTES = 136 * 1024 * 1024;

/**
 * 아직 다 못 받은 파일들의 청크 보관함.
 *
 * 조립기의 진행은 WASM 힙 안에만 있고, 칸이 겹치면 통째로 비워야 한다. 묶음이 9개를 넘으면 PC 가
 * 한 바퀴 도는 동안 반드시 겹친다 — 보관함이 없으면 그때마다 **모든 묶음의 진행**이 사라진다.
 * 여기 남겨 두었다가 그 묶음이 다시 비치면 새 조립기에 되먹인다 (`cimbar-recv.js`).
 */
export function createChunkStore({ maxBytes = MAX_STORE_BYTES } = {}) {
  /** id → { header, blocks: Map<blockId, Uint8Array> }. 마지막에 손댄 것이 맨 뒤다. */
  const files = new Map();
  let bytes = 0;

  function drop(id) {
    const file = files.get(id);
    if (!file) return;
    bytes -= file.blocks.size * CHUNK_BYTES;
    files.delete(id);
  }

  return {
    /** 청크 하나를 넣는다. 처음 보는 블록이면 true — 이것만이 진짜 진행이다. */
    add(header, chunk) {
      const file = files.get(header.id) ?? { header, blocks: new Map() };
      files.delete(header.id);
      files.set(header.id, file);
      if (file.blocks.has(header.blockId)) return false;
      // 프레임 버퍼의 일부를 붙잡으면 버퍼 전체가 남는다. 떼어 둔다.
      file.blocks.set(header.blockId, chunk.slice());
      bytes += CHUNK_BYTES;
      while (bytes > maxBytes && files.size > 1) drop(files.keys().next().value);
      return true;
    },

    /** 이 파일의 청크 전부. */
    chunks(id) {
      return [...(files.get(id)?.blocks.values() ?? [])];
    },

    drop,

    clear() {
      files.clear();
      bytes = 0;
    },

    bytes: () => bytes,

    /** 받다 만 파일들과 그 진행 (0~1). */
    partials() {
      return [...files.values()].map(({ header, blocks }) => ({
        id: header.id,
        encodeId: header.encodeId,
        size: header.size,
        progress: Math.min(1, blocks.size / blocksNeeded(header.size)),
      }));
    },
  };
}
