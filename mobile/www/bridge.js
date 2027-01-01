// Capacitor 네이티브 브리지 — 그리고 카메라.
//
// 데스크톱 앱이 `window.__TAURI__` 로 Rust 를 부르는 것과 같은 자리다. Capacitor 는 문서가
// 열릴 때 `window.Capacitor.Plugins.<이름>` 을 심어 주므로, **번들러 없이도** 네이티브를 부를 수
// 있다. 그래서 이 프로젝트는 저장소의 다른 프론트엔드와 똑같이 빌드 스텝이 없다.
//
// 맨 이름(bare specifier) import 는 웹뷰가 해석하지 못하므로 플러그인의 enum 이름이 아니라
// **와이어 값**을 넘긴다. 그 값들을 아래 한곳에 모아 두고 각각 출처를 적었다.
//
// 카메라는 네이티브 플러그인이 아니라 웹 표준 `getUserMedia` 로 연다. 화면 코드(cimbar)를 푸는
// 일은 WASM 워커가 픽셀을 받아서 하므로(`cimbar-recv.js`), 미리보기도 앱 안의 `<video>` 에 그린다.
// 권한은 Capacitor 가 플랫폼 쪽에서 받는다 — 안드로이드는 `BridgeWebChromeClient` 가 CAMERA
// 런타임 권한을 물어보고, iOS 는 `NSCameraUsageDescription` 으로 시스템이 한 번 묻는다.

import { toBase64 } from "./armor.js";
import { CHUNK_THRESHOLD, textSource, uniqueName } from "./export.js";

/// `Directory.Documents` — iOS 는 앱 문서 폴더, 안드로이드는 **공개** Documents 폴더다.
const DOCUMENTS = "DOCUMENTS";
/// `Directory.External` — 안드로이드 `context.getExternalFilesDir(null)`. iOS 에는 없다.
const EXTERNAL = "EXTERNAL";
/// `Directory.Cache` — 공유 시트로 넘길 파일을 두는 곳.
const CACHE = "CACHE";
/// `Encoding.UTF8` — 이 값을 주면 `data` 를 Base64 가 아니라 그냥 문자열로 넘길 수 있다.
const UTF8 = "utf8";
/// `ImpactStyle.Medium`
const MEDIUM = "MEDIUM";
/// `NotificationType.Success` / `.Warning`
const SUCCESS = "SUCCESS";
const WARNING = "WARNING";

const plugin = (name) => globalThis.Capacitor?.Plugins?.[name] ?? null;

// ---------------------------------------------------------------- 카메라

/**
 * 카메라에 바라는 것. 화면 코드는 1040×1040 판에 색 타일을 촘촘히 그리므로 해상도가 곧 인식률이다.
 *
 * 4K 를 바란다. 네모에 꽉 맞춰도 1080p 에서는 코드가 900px 남짓으로 찍혀, 초점이 조금만 흐리면
 * 조각의 1/4 만 읽힌다. 4K 면 같은 흐림에서 85% 를 읽는다 (실제 디코더로 쟀다). 못 주는 기기는 줄 수
 * 있는 만큼 준다 (`ideal` 이라 거절되지 않는다). 큰 그림은 프레임 펌프가 가운데만 떠서 넘긴다.
 */
export const CAMERA_CONSTRAINTS = Object.freeze({
  audio: false,
  video: {
    facingMode: { ideal: "environment" },
    width: { ideal: 3840 },
    height: { ideal: 2160 },
    frameRate: { ideal: 30 },
  },
});

const mediaDevices = () => globalThis.navigator?.mediaDevices ?? null;

/// 이 웹뷰가 카메라를 열 수 있는지. 보안 출처(https://localhost, capacitor://localhost)에서만 있다.
export function hasCamera() {
  return typeof mediaDevices()?.getUserMedia === "function";
}

/**
 * 카메라 권한을 **묻지 않고** 본다. `"granted" | "denied" | "prompt" | "unknown"`.
 *
 * 이미 허용돼 있으면 앱을 열자마자 받기 시작하려고 쓴다. Permissions API 가 없거나 `camera` 를
 * 모르는 웹뷰는 `"unknown"` 이다 — 그때는 사용자가 버튼을 누를 때까지 기다린다.
 */
export async function cameraPermission() {
  try {
    const status = await globalThis.navigator?.permissions?.query({ name: "camera" });
    const value = status?.state;
    return value === "granted" || value === "denied" || value === "prompt" ? value : "unknown";
  } catch {
    return "unknown";
  }
}

/// 초점을 계속 맞추게 한다. 모르는 기기가 많고 대개 이미 그러고 있으므로, 안 되면 그대로 둔다.
async function focusContinuously(stream) {
  try {
    const track = stream.getVideoTracks?.()[0];
    if (!track?.getCapabilities?.().focusMode?.includes("continuous")) return;
    await track.applyConstraints({ advanced: [{ focusMode: "continuous" }] });
  } catch {
    // 초점은 카메라에 맡긴다.
  }
}

/**
 * 카메라를 열어 `<video>` 에 잇는다. 권한을 아직 받지 않았으면 이때 묻는다.
 *
 * @returns {Promise<MediaStream>}
 */
export async function openCamera(video) {
  const devices = mediaDevices();
  if (!devices) throw new Error("이 기기에서는 카메라를 쓸 수 없습니다.");
  const stream = await devices.getUserMedia(CAMERA_CONSTRAINTS);
  if (video) {
    // iOS 는 셋 다 있어야 전체 화면으로 튀어나가지 않고 제자리에서 재생한다.
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    video.srcObject = stream;
    try {
      await video.play?.();
    } catch (error) {
      closeCamera(video, stream);
      throw error;
    }
  }
  void focusContinuously(stream);
  return stream;
}

/// 카메라를 놓는다. 트랙을 멈추지 않으면 안드로이드는 카메라 표시등을 계속 켜 둔다.
export function closeCamera(video, stream) {
  for (const track of stream?.getTracks?.() ?? []) {
    try {
      track.stop();
    } catch {
      // 이미 멈춘 트랙.
    }
  }
  if (video) {
    try {
      video.pause?.();
    } catch {
      // 재생 중이 아니었다.
    }
    video.srcObject = null;
  }
}

/** `"denied" | "missing" | "busy" | "other"` — 화면이 할 말을 고르는 데 쓴다. */
export function cameraErrorKind(error) {
  const name = error?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return "denied";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") {
    return "missing";
  }
  if (name === "NotReadableError" || name === "AbortError" || name === "TrackStartError") return "busy";
  return "other";
}

// ---------------------------------------------------------------- 내보내기

/**
 * 내려가며 처음 성공하는 폴더에 쓴다.
 *
 * `DOCUMENTS` 는 안드로이드에서 **공개** Documents 폴더다 — 플러그인이
 * `Environment.getExternalStoragePublicDirectory(DIRECTORY_DOCUMENTS)` 를 돌려준다. 이 목적지는
 * `inExternalStorage` 라 API 30 미만에서 `WRITE_EXTERNAL_STORAGE` 를 확인하는데, 그 권한은
 * 플러그인 매니페스트에도 우리 매니페스트에도 없다. 그래서 **안드로이드 10 이하에서는 대화상자도
 * 없이 즉시 거절된다** (`minSdk 24` 라 그 기기들이 사정권 안이다).
 *
 * 권한을 선언해서 고치지 않는 이유는, 그러면 저장할 때마다 권한 대화상자가 뜨기 때문이다.
 * `EXTERNAL`(`getExternalFilesDir`)과 `CACHE` 는 `inExternalStorage` 가 아니라 어느 버전에서도
 * 아무것도 묻지 않는다. 안드로이드 11+ 는 첫 줄에서 끝나고, 그 아래에서만 내려간다.
 * iOS 는 `DOCUMENTS` 가 앱 문서 폴더라 언제나 첫 줄에서 끝난다.
 */
const SAVE_ORDER = [DOCUMENTS, EXTERNAL, CACHE];

const filesystem = () => plugin("Filesystem");

/// 다음 프레임에 자리를 내준다. 이게 없으면 청크를 아무리 쪼개도 진행 막대가 그려지지 않는다.
const yieldFrame = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * 텍스트 하나를 한 폴더에 쓴다. 크면 나눠 쓰고 그때마다 `onProgress(done, total)` 를 부른다 (글자 수).
 *
 * `text` 는 문자열이거나 `{ length, chunks() }` 다 (`armor.js` 의 `armorText`). 큰 컨테이너는
 * 후자로 와서 **거대한 문자열을 한 번도 만들지 않는다** — 128 MiB 컨테이너는 텍스트로 170 MiB 다.
 *
 * 짧은 텍스트는 나누지 않는다 (`CHUNK_THRESHOLD`). 수십 KB 짜리 결과는 이 길로 간다.
 *
 * 중간에 실패하면 **쓰다 만 파일을 지운다.** 잘린 컨테이너가 PC 로 건너가면 한참 뒤 GCM 인증
 * 실패로만 나타나고, 그때는 무엇이 문제였는지도 모른 채 처음부터 다시 받아야 한다.
 */
async function writeOne(api, { fileName, directory, text, onProgress }) {
  const source = typeof text === "string" ? textSource(text) : text;
  const total = source.length;

  if (total < CHUNK_THRESHOLD) {
    const written = await api.writeFile({
      path: fileName,
      data: [...source.chunks()].join(""),
      directory,
      encoding: UTF8,
      recursive: true,
    });
    onProgress?.(total, total);
    return { uri: written?.uri ?? "", directory };
  }

  const chunks = source.chunks()[Symbol.iterator]();
  const first = chunks.next();
  const head = first.done ? "" : first.value;

  // 첫 쓰기는 try 밖에 둔다. 여기서 실패했다면 파일이 만들어지지도 않았으므로 지울 것이 없다 —
  // 안에 넣으면 애초에 쓸 수 없는 폴더(권한 없음)에까지 삭제를 한 번씩 날리게 된다.
  const written = await api.writeFile({
    path: fileName,
    data: head,
    directory,
    encoding: UTF8,
    recursive: true,
  });
  let done = head.length;
  onProgress?.(done, total);

  try {
    for (let next = chunks.next(); !next.done; next = chunks.next()) {
      await yieldFrame();
      // `appendFile` 은 `uri` 를 돌려주지 않는다. 첫 쓰기의 것을 들고 간다.
      await api.appendFile({ path: fileName, data: next.value, directory, encoding: UTF8 });
      done += next.value.length;
      onProgress?.(done, total);
    }
  } catch (error) {
    try {
      await api.deleteFile({ path: fileName, directory });
    } catch {
      // 이미 지워졌거나 지울 수 없다. 목적은 남기지 않는 것이므로 이 실패는 삼킨다.
    }
    throw error;
  }
  return { uri: written?.uri ?? "", directory };
}

/**
 * 텍스트를 `.txt` 로 쓴다. 저장된 위치(`uri`)와 실제로 쓴 폴더를 돌려준다.
 *
 * 위치를 그대로 화면에 보여 주는 게 중요하다 — 플랫폼마다 실제 폴더가 달라서, 저장은 됐는데
 * 어디 있는지 모르는 상황이 가장 흔한 불만이다. 폴더 이름까지 함께 돌려주는 것은, 아래 단계로
 * 내려갔을 때 화면이 그 사실을 말해 줘야 하기 때문이다.
 */
export async function saveText(fileName, text, onProgress = null) {
  const api = filesystem();
  if (!api) throw new Error("이 기기에서는 파일로 저장할 수 없습니다.");

  let last = null;
  for (const directory of SAVE_ORDER) {
    try {
      return await writeOne(api, { fileName, directory, text, onProgress });
    } catch (error) {
      last = error;
    }
  }
  throw last ?? new Error("저장할 수 있는 폴더가 없습니다.");
}

// ---------------------------------------------------------------- 풀어서 저장

/// 풀어낸 파일을 모아 두는 임시 폴더의 이름 앞부분. 데스크톱 `commands.rs` 의 `staging_dir` 와 같다.
const STAGING_PREFIX = ".packer-part-";

/// 이 기기에서 '풀어서 저장' 을 쓸 수 있는지. 복호화에 WebCrypto 가, 쓰기에 Filesystem 이 필요하다.
///
/// WebCrypto 는 보안 출처에서만 있다. Capacitor 는 `https://localhost`(안드로이드)와
/// `capacitor://localhost`(iOS)로 문서를 열어 늘 그렇지만, 없으면 뜻 없는 조작 도구가 되므로
/// 감춘다.
export function canUnpack() {
  return filesystem() !== null && typeof globalThis.crypto?.subtle?.decrypt === "function";
}

function randomHex(bytes) {
  const raw = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(raw);
  return Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("");
}

/// `readdir` 의 결과에서 이름만. Capacitor 4 이전은 문자열 배열이었다.
async function namesIn(api, path, directory) {
  try {
    const result = await api.readdir({ path, directory });
    return (result?.files ?? []).map((file) => (typeof file === "string" ? file : file.name));
  } catch {
    // 아직 없는 폴더. 겹칠 이름도 없다.
    return [];
  }
}

/**
 * 폰의 문서 폴더 아래 `folder` 에 풀어낸다.
 *
 * `run(sink)` 이 실제로 푸는 일을 한다 (`unpack.js` 의 `unpackContainer`). 여기는 그 결과가
 * **어디에 어떻게 놓이는지**만 맡는다. 데스크톱 `unpack_to_dir` 와 같은 순서다:
 *
 * 1. `folder` 안에 임시 폴더(`.packer-part-…`)를 하나 만든다. 문서 폴더에 못 만들면 저장과
 *    같은 순서로 내려간다 (`SAVE_ORDER` — 안드로이드 10 이하가 그렇다).
 * 2. 거기에 전부 푼다. 마지막 청크의 인증은 끝에 가서야 끝나므로, 그 전에 쓴 파일은 아직 믿을
 *    수 없다.
 * 3. 다 성공하면 최상위 항목을 `folder` 로 옮긴다. 이름이 겹치면 **번호를 붙인다** —
 *    `rename` 은 대상 파일이 있으면 지우고 옮기기 때문에 그냥 옮기면 사용자의 파일이 사라진다.
 * 4. 실패하든 성공하든 임시 폴더를 지운다. 반쯤 풀린 파일이 사용자의 폴더에 섞여 남지 않는다.
 *
 * @param {string} folder 문서 폴더 기준 상대 경로 (`export.js` 의 `safeFolderPath` 를 거친 것)
 * @param {(sink: object) => Promise<object>} run
 * @returns {Promise<object>} `run` 의 결과에 `uri` · `directory` · `renamed` 를 더한 것
 */
export async function unpackToDevice(folder, run) {
  const api = filesystem();
  if (!api) throw new Error("이 기기에서는 파일로 저장할 수 없습니다.");

  const staging = `${folder}/${STAGING_PREFIX}${randomHex(8)}`;
  let directory = null;
  let last = null;
  for (const candidate of SAVE_ORDER) {
    try {
      await api.mkdir({ path: staging, directory: candidate, recursive: true });
      directory = candidate;
      break;
    } catch (error) {
      last = error;
    }
  }
  if (directory === null) throw last ?? new Error("저장할 수 있는 폴더가 없습니다.");

  /// 이미 만든 폴더. 같은 폴더에 `mkdir` 을 두 번 보내면 플러그인이 "Directory exists" 로 거절한다.
  const made = new Set();
  const sink = {
    async makeDir(rel) {
      if (made.has(rel)) return;
      const path = `${staging}/${rel}`;
      try {
        await api.mkdir({ path, directory, recursive: true });
      } catch (error) {
        // 파일을 쓰면서 부모로 이미 만들어졌을 수 있다. 정말 폴더면 된 것이다.
        const info = await api.stat({ path, directory }).catch(() => null);
        if (info?.type !== "directory") throw error;
      }
      made.add(rel);
    },
    async writeFile(rel, bytes, append) {
      const path = `${staging}/${rel}`;
      // `encoding` 을 주지 않으면 플러그인은 `data` 를 Base64 로 보고 바이트로 풀어 쓴다.
      const data = toBase64(bytes);
      if (append) await api.appendFile({ path, data, directory });
      else await api.writeFile({ path, data, directory, recursive: true });
    },
  };

  const cleanup = async () => {
    try {
      await api.rmdir({ path: staging, directory, recursive: true });
    } catch {
      // 이미 비었거나 지울 수 없다. 목적은 남기지 않는 것이므로 이 실패는 삼킨다.
    }
  };

  try {
    const report = await run(sink);

    const taken = new Set(await namesIn(api, folder, directory));
    const renamed = [];
    for (const name of await namesIn(api, staging, directory)) {
      const final = uniqueName(taken, name);
      if (final !== name) renamed.push(`${name} → ${final}`);
      await api.rename({
        from: `${staging}/${name}`,
        to: `${folder}/${final}`,
        directory,
        toDirectory: directory,
      });
    }

    let uri = "";
    try {
      uri = (await api.getUri({ path: folder, directory }))?.uri ?? "";
    } catch {
      // 위치를 못 얻어도 풀기는 끝났다. 화면이 상대 경로로 대신 말한다.
    }
    return { ...report, uri, directory, renamed };
  } finally {
    await cleanup();
  }
}

/// 공유 시트를 쓸 수 있는지. 웹으로 그냥 열면 false 다.
export async function canShare() {
  const api = plugin("Share");
  if (!api) return false;
  try {
    const result = await api.canShare();
    return result?.value === true;
  } catch {
    return false;
  }
}

/**
 * 텍스트를 캐시에 쓴 뒤 시스템 공유/저장 시트로 넘긴다.
 *
 * **저장 경로를 사용자가 정하는 길이 이것이다.** iOS 는 시트의 '파일에 저장' 이 곧
 * `UIDocumentPickerViewController` 라 폴더를 직접 고를 수 있고, 안드로이드는 '내 파일'·드라이브·
 * 메신저가 뜬다. 대신 **최종 위치는 우리가 알 수 없다** — 고른 앱이 정하기 때문이다. 화면에는
 * 그렇게 적는다.
 *
 * 캐시에 쓰는 이유는 Capacitor 템플릿의 `file_paths.xml` 이 `<cache-path>` 를 노출하기
 * 때문이다. 넘긴 파일은 지우지 않는다 — 받는 앱이 URI 를 나중에 읽고, 캐시는 OS 가 알아서
 * 정리한다.
 *
 * `onReady` 는 시트를 **띄우기 직전**에 불린다. 호출자가 진행 막대를 거둘 자리다 — 사용자가
 * 앱을 고르는 동안 뒤에서 막대가 도는 것은 진행 중이라는 거짓말이고, 여기서 알려 주지 않으면
 * 호출자는 그 시점을 알 방법이 없다 (`api.share` 는 시트가 닫혀야 돌아온다).
 */
export async function shareText(fileName, text, onProgress = null, onReady = null) {
  const api = plugin("Share");
  const files = filesystem();
  if (!api || !files) throw new Error("이 기기에서는 다른 앱으로 보낼 수 없습니다.");

  const { uri } = await writeOne(files, { fileName, directory: CACHE, text, onProgress });
  await onReady?.();

  try {
    // `text` 는 넘기지 않는다. 함께 주면 안드로이드가 `text/plain` 으로 굳혀 첨부가 사라진다.
    const result = await api.share({ title: fileName, files: [uri], dialogTitle: "받은 결과 보내기" });
    return { shared: true, activityType: result?.activityType ?? "" };
  } catch (error) {
    // 사용자가 시트를 닫으면 두 플랫폼 모두 "Share canceled" 로 거절한다. 오류가 아니다.
    const message = error instanceof Error ? error.message : String(error ?? "");
    if (/cancel/i.test(message)) return { shared: false, activityType: "" };
    throw error;
  }
}

/// `"android" | "ios" | "web"`. 안내 문구가 플랫폼마다 달라야 해서 필요하다.
export function platform() {
  return globalThis.Capacitor?.getPlatform?.() ?? "web";
}

// ---------------------------------------------------------------- 피드백

/// 진동. 사용자는 폰이 아니라 PC 화면을 보고 있어서 화면 표시만으로는 알아채지 못한다.
export async function buzz(kind) {
  const haptics = plugin("Haptics");
  if (!haptics) return;
  try {
    if (kind === "done") await haptics.notification({ type: SUCCESS });
    else if (kind === "warn") await haptics.notification({ type: WARNING });
    else await haptics.impact({ style: MEDIUM });
  } catch {
    // 진동이 없는 기기. 알림 수단이 하나 줄어들 뿐이다.
  }
}

/// 받는 동안 화면이 꺼지지 않게 한다. 묶음 하나에 1분쯤 폰을 들고만 있게 되는데, 그사이 화면이
/// 꺼지면 카메라도 함께 멈춘다.
export async function keepAwake(on) {
  const api = plugin("KeepAwake");
  if (!api) return;
  try {
    if (on) await api.keepAwake();
    else await api.allowSleep();
  } catch {
    // 플러그인이 없거나 지원하지 않는 기기 — 기능에는 지장이 없다.
  }
}
