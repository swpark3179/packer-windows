// 컨테이너 바이트를 붙여넣을 수 있는 armor 텍스트로 감싼다.
//
// 화면 코드(cimbar)는 Base64 를 벗긴 원시 바이트를 실어 나른다 (`segments.js`). 그래서 폰이
// `.txt` 로 저장하거나 다른 앱으로 보낼 때 여기서 다시 Base64 로 옮겨 적는다.
//
// 의존성이 없다. DOM 도 Capacitor 도 모른다.
//
// 결과는 `armor::wrap_single_line()` 과 **바이트 단위로 같아야 한다.** 그래야 PC 의 풀기 탭이
// 폰이 저장한 `.txt` 를 PC 가 저장한 것과 똑같이 받는다.

export const BEGIN_MARKER = "-----BEGIN PACKER CONTAINER-----";
export const END_MARKER = "-----END PACKER CONTAINER-----";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// 한 번에 옮겨 적을 바이트 수. 3의 배수라야 조각 경계에 `=` 채움이 생기지 않는다.
///
/// 여기서 양보하지 않으면 10 MB 짜리를 옮겨 적는 동안 화면이 통째로 멈춘다.
const STEP_BYTES = 60 * 1024;

/**
 * 바이트열을 Base64 로 옮겨 적는다.
 *
 * `btoa` 를 쓰지 않는 이유가 둘이다. 바이너리 문자열을 한 번 만들어야 해서 큰 입력에서 메모리를
 * 두 배로 쓰고, 웹뷰마다 큰 입력에서 다르게 군다. 표를 직접 도는 편이 예측 가능하다.
 */
function base64Chunk(bytes) {
  let out = "";
  let at = 0;
  for (; at + 2 < bytes.length; at += 3) {
    const word = (bytes[at] << 16) | (bytes[at + 1] << 8) | bytes[at + 2];
    out +=
      ALPHABET[(word >> 18) & 63] +
      ALPHABET[(word >> 12) & 63] +
      ALPHABET[(word >> 6) & 63] +
      ALPHABET[word & 63];
  }
  // 남은 1~2바이트. 마지막 조각에서만 일어난다 (STEP_BYTES 가 3의 배수라서).
  const left = bytes.length - at;
  if (left === 1) {
    const word = bytes[at] << 16;
    out += `${ALPHABET[(word >> 18) & 63]}${ALPHABET[(word >> 12) & 63]}==`;
  } else if (left === 2) {
    const word = (bytes[at] << 16) | (bytes[at + 1] << 8);
    out += `${ALPHABET[(word >> 18) & 63]}${ALPHABET[(word >> 12) & 63]}${ALPHABET[(word >> 6) & 63]}=`;
  }
  return out;
}

/**
 * 바이트열 하나를 Base64 로. '풀어서 저장' 이 파일 조각을 브리지로 넘길 때 쓴다 — Capacitor 의
 * `Filesystem` 은 이진 데이터를 Base64 문자열로만 받는다.
 *
 * 네이티브는 호출마다 받은 문자열을 따로 풀어 이어 붙이므로, 조각마다 끝에 `=` 채움이 붙어도
 * 괜찮다.
 */
export function toBase64(bytes) {
  return base64Chunk(bytes);
}

/// `armorText` 가 한 번에 옮겨 적는 바이트 수 (3의 배수). 글자로는 512 KiB 다 — 브리지로 넘기는
/// 한 덩어리가 이 크기다. 128 MiB 컨테이너면 약 340번 넘긴다. 더 잘게 나누면 넘길 때마다 드는
/// 고정 비용(직렬화·양보)이 쌓여 저장이 길어지고, 더 크게 하면 한 번에 메인 스레드를 오래 잡는다.
export const TEXT_STEP_BYTES = 384 * 1024;

/** 바이트 `n` 개를 armor 로 감쌌을 때의 글자 수. */
export function armorLength(n) {
  return BEGIN_MARKER.length + 1 + Math.ceil(n / 3) * 4 + 1 + END_MARKER.length + 1;
}

/**
 * 컨테이너를 armor 텍스트로 **나눠서** 내놓는다. 이어 붙이면 `armorFromBytes` 와 글자 단위로 같다.
 *
 * 128 MiB 컨테이너는 텍스트로 170 MiB 가 넘는다. 한 문자열로 만들면 그 자체로 메모리를 크게 쓰고,
 * 브리지로 넘길 때 또 복사된다. 그래서 저장(`bridge.js` 의 `writeOne`)이 조각을 하나씩 받아 쓴다.
 *
 * @returns {{length: number, chunks: () => Iterable<string>}}
 */
export function armorText(bytes, stepBytes = TEXT_STEP_BYTES) {
  const step = Math.max(3, Math.floor(stepBytes / 3) * 3);
  return {
    length: armorLength(bytes.length),
    *chunks() {
      const total = bytes.length;
      if (total <= step) {
        yield `${BEGIN_MARKER}\n${base64Chunk(bytes)}\n${END_MARKER}\n`;
        return;
      }
      for (let at = 0; at < total; at += step) {
        let text = base64Chunk(bytes.subarray(at, Math.min(at + step, total)));
        if (at === 0) text = `${BEGIN_MARKER}\n${text}`;
        if (at + step >= total) text += `\n${END_MARKER}\n`;
        yield text;
      }
    },
  };
}

/**
 * 컨테이너 바이트를 armor 텍스트로 감싼다.
 *
 * 큰 입력에서 화면이 멈추지 않도록 조각으로 나눠 돌고, 조각마다 `onProgress(done, total)` 를
 * 부른 뒤 한 프레임씩 양보한다. 10 MB 면 Base64 만으로도 몇 초가 걸린다 — 진행 막대가 실제로
 * 값을 하는 자리다.
 *
 * @param {Uint8Array} bytes
 * @param {(done: number, total: number) => void} [onProgress] 바이트 기준
 * @returns {Promise<string>} `armor::wrap_single_line()` 과 바이트 단위로 같은 텍스트
 */
export async function armorFromBytes(bytes, onProgress = null) {
  const total = bytes.length;
  let body = "";

  for (let at = 0; at < total; at += STEP_BYTES) {
    body += base64Chunk(bytes.subarray(at, Math.min(at + STEP_BYTES, total)));
    onProgress?.(Math.min(at + STEP_BYTES, total), total);
    // 다음 프레임에 자리를 내준다. 이게 없으면 막대가 그려지지 않는다.
    if (at + STEP_BYTES < total) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (total === 0) onProgress?.(0, 0);

  return `${BEGIN_MARKER}\n${body}\n${END_MARKER}\n`;
}
