// Packer 화면 코드 받기 — 배선.
//
// 이 파일은 마크업의 클래스 이름을 하나도 모른다. 모든 DOM 참조는 `data-pk="..."` 훅으로만
// 한다 (데스크톱 `src/main.js` 와 같은 규약). 없는 훅은 조용히 무시되므로 부분 이식도 안전하다.
//
// 판단은 전부 `segments.js` · `cimbar-recv.js` · `unpack.js` 에 있고 네이티브 호출과 카메라는
// `bridge.js` 에 있다. 여기 있는 것은 그것들을 화면에 잇는 일뿐이다.
//
// 받는 길은 하나다. PC 가 화면에 흘려 보내는 cimbar 코드를 카메라로 떠서 WASM 워커가 파일로
// 되돌리고(`cimbar-recv.js`), 그 파일은 PKC1 봉투를 쓴 묶음이라 `segments.js` 가 제자리에 채운다.
// 크기에 따라 갈래가 갈리지 않는다 — 묶음이 하나면 하나를 받고 끝날 뿐이다.

import {
  addSegment,
  createAssembly,
  isComplete,
  missingSegments,
  segmentOfEncodeId,
  summarizeIndices,
  takeContainer,
} from "./segments.js";

import { CHUNK_BYTES, CHUNK_HEADER, FRAME_CHUNKS } from "./cimbar-meta.js";
import { createCimbarDecoder, scanWorkerCount, startFramePump } from "./cimbar-recv.js";

import {
  buzz,
  cameraErrorKind,
  cameraPermission,
  canShare,
  canUnpack,
  closeCamera,
  hasCamera,
  keepAwake,
  openCamera,
  platform,
  saveText,
  shareText,
  unpackToDevice,
} from "./bridge.js";

import {
  BUSY_DELAY_MS,
  BUSY_HOLD_MS,
  DEFAULT_FOLDER,
  defaultFileName,
  safeFileName,
  safeFolderPath,
} from "./export.js";

import { armorText } from "./armor.js";
import { unpackContainer } from "./unpack.js";

// ---------------------------------------------------------------- 안내 문구

const REJECT_TEXT = {
  "not-packer": "Packer 가 보낸 코드가 아닙니다.",
  damaged: "묶음을 온전히 받지 못했습니다. 같은 묶음을 다시 받습니다 — 그대로 비추고 계세요.",
  version: "더 새로운 Packer 가 보낸 코드입니다. 이 앱을 업데이트해 주세요.",
  structure: "Packer 묶음의 모양이 아닙니다.",
  "too-large": "이 앱이 받을 수 있는 크기를 넘습니다. PC 에서 파일로 저장해 옮겨 주세요.",
};

const CAMERA_ERROR_TEXT = {
  missing: "쓸 수 있는 카메라를 찾지 못했습니다.",
  busy: "다른 앱이 카메라를 쓰고 있습니다. 그 앱을 닫고 다시 시작해 주세요.",
  other: "카메라를 열지 못했습니다",
};

// ---------------------------------------------------------------- 상태

const state = {
  /// 받은 묶음들. 처음 받은 묶음의 컨테이너에 고정된다 (`segments.js`).
  assembly: createAssembly(),
  /// 다 모아 검증한 컨테이너 바이트 (아직이면 null). 저장·보내기·풀기가 모두 이것을 쓴다.
  container: null,
  /// 화면 코드를 푸는 워커 묶음 (`cimbar-recv.js`). 받는 동안만 띄운다 — 워커마다 128 MiB 다.
  decoder: null,
  /// 카메라 스트림과 프레임 펌프를 멈추는 함수.
  camera: null,
  stopPump: null,
  scanning: false,
  starting: false,
  finishing: false,
  /// 디코더가 마지막으로 알려 준 것 (`decoder.stats()` 모양).
  recv: null,
  /// 다른 컨테이너의 묶음을 받았을 때 그 바이트. '그 결과로 새로 받기' 가 버리지 않고 쓴다.
  foreign: null,
  /// 마지막으로 보여 준 경고. 같은 경고로 매 프레임 진동하지 않게 한다.
  lastWarning: "",
  /// 방금 다 받은 파일의 id. PC 가 다음 묶음으로 넘어올 때까지 '넘겨 주세요' 를 띄워 둔다.
  doneId: null,
  /// 앱이 백그라운드로 가서 카메라를 놓았을 때, 돌아오면 다시 시작할지.
  resume: false,
  /// 저장·보내기가 도는 중인지. 두 버튼을 함께 잠근다.
  exporting: false,
  /// 진행 막대의 지연 표시 상태. `shownAt` 이 0이면 아직 띄우지 않았다.
  busy: { timer: null, shownAt: 0, done: 0, total: 0, phase: "" },
  /// 받는 동안의 **움직임**을 재는 계기. 자세한 것은 아래 '계기' 절에.
  meter: { timer: null, last: null, lastAt: 0, startedAt: 0, freshAt: 0, foundAt: 0, staleAt: 0, track: null, ticks: [], aim: "none" },
  /// '자세히' 를 펼쳤는지.
  diag: false,
};

/// 화면 코드를 푸는 쪽. 실제로는 `cimbar-recv.js` 의 WASM 워커들이다.
///
/// jsdom 테스트에는 워커도 카메라 프레임도 없어서 `globalThis.PackerCimbarReceiver` 를 가짜로
/// 꽂는다 — 데스크톱의 `window.PackerCimbarSender` 와 같은 이음매다. 실제 WASM 은
/// `scripts/cimbar-e2e.mjs` 가 브라우저에서 PC 송신기와 맞물려 돌린다.
const receiver = () => globalThis.PackerCimbarReceiver ?? { createCimbarDecoder, startFramePump };

// ---------------------------------------------------------------- DOM 훅

/// 이 모듈이 만지는 문서. **불러올 때 한 번 붙잡는다.**
///
/// 앱 안에서는 문서가 바뀌지 않으므로 `document` 를 매번 보는 것과 같다. 다른 점은 테스트에서
/// 드러난다 — 창을 새로 세워 `app.js` 를 다시 불러도, 앞 인스턴스의 계기(1초마다 도는 타이머)가
/// 새 화면에 끼어들지 못한다. 각자 자기 문서만 그린다.
const doc = document;

const el = (hook) => doc.querySelector(`[data-pk="${hook}"]`);

/// 같은 글자를 다시 쓰지 않는다. `textContent` 에 같은 값을 넣어도 DOM 은 바뀐 것으로 보고,
/// `aria-live` 영역이면 스크린 리더가 그때마다 다시 읽는다 — 초당 여러 번 지나는 경로다.
function setText(hook, text) {
  const node = el(hook);
  if (node && node.textContent !== text) node.textContent = text;
}

function show(hook, visible) {
  const node = el(hook);
  if (node) node.hidden = !visible;
}

function enable(hook, on) {
  const node = el(hook);
  if (node) node.disabled = !on;
}

function on(hook, event, handler) {
  const node = el(hook);
  if (node) node.addEventListener(event, handler);
}

function setState(name) {
  const app = el("app");
  if (app) app.dataset.state = name;
}

/// 오류 메시지를 사람이 읽을 수 있게 꺼낸다.
const reason = (error) => (error instanceof Error ? error.message : String(error ?? ""));

const NUMBER = new Intl.NumberFormat("ko-KR");

/// 사람이 읽는 크기. 데스크톱 `src/main.js` 의 같은 함수와 규칙이 같다.
function formatBytes(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const step = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** step;
  const digits = step === 0 ? 0 : value < 10 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[step]}`;
}

// ---------------------------------------------------------------- 그리기

/**
 * 받기 화면의 상태 줄.
 *
 * 같은 문구를 다시 쓰지 않는다. 받는 동안은 초당 여러 번 이 경로를 지나므로, 매번 DOM 을
 * 건드리면 글자가 깜빡여 읽을 수 없다.
 */
function setStatus(text, tone = "") {
  const node = el("scan-status");
  if (!node) return;
  if (node.textContent === text && node.dataset.tone === tone) return;
  node.textContent = text;
  node.dataset.tone = tone;
}

/// 경고를 보여 준다. 문구가 바뀔 때만 진동한다.
function warn(text, tone = "warn") {
  if (state.lastWarning !== text) {
    state.lastWarning = text;
    void buzz("warn");
  }
  setStatus(text, tone);
}

/// 칩으로 보여 줄 수 있는 최대 묶음 수. 128 MiB 상한이면 묶음은 22개라 보통은 다 들어간다.
/// 넘치면 칩을 늘어놓지 않는다 — 빠진 번호는 바로 위의 `scan-total` 이 계속 말해 준다.
const CHIP_LIMIT = 24;

/**
 * 받다 만 묶음들. 다른 컨테이너의 것이나 이미 받은 묶음은 뺀다.
 *
 * @returns {{id: number, index: number | null, progress: number, size: number}[]}
 */
function knownPartials() {
  const info = state.recv;
  if (!info) return [];
  const { assembly } = state;
  const candidates = [];
  for (const partial of info.partials ?? []) {
    const index = segmentOfEncodeId(assembly, partial.encodeId);
    if (assembly.sha !== null && (index === null || assembly.have.has(index))) continue;
    candidates.push({ ...partial, index });
  }
  return candidates;
}

/**
 * 지금 받고 있는 묶음 — 디코더가 마지막으로 조립기에 넘긴 파일이다. 덜 받고 넘어간 다른 묶음을
 * 대신 내놓지 않는다. 비치지도 않는 묶음을 "받는 중" 이라고 하면 왜 안 오르는지 알 수 없다.
 */
function currentPartial() {
  return knownPartials().find((p) => p.id === state.recv.current) ?? null;
}

/**
 * PC 에서 무엇을 눌러야 하는가. `from`(0부터) 다음으로 아직 못 받은 묶음을 찾는다.
 *
 * 바로 다음 묶음이면 PC 의 버튼 이름으로, 건너뛰어야 하면 번호로 말한다.
 */
function nextStep(from) {
  const missing = missingSegments(state.assembly);
  const next = missing.find((n) => n > from + 1) ?? missing[0];
  const after = ((from + 1) % state.assembly.count) + 1;
  return next === after ? "PC 에서 '다음 묶음'(→)을 눌러 주세요" : `PC 에서 ${next}번 묶음으로 넘겨 주세요`;
}

function renderChips(partial) {
  const list = el("scan-list");
  const { count, have } = state.assembly;
  // '자세히' 는 칩의 자리를 빌린다. 둘 다 세우면 작은 폰에서 조준 네모를 가린다.
  const asChips = count > 1 && count <= CHIP_LIMIT && !state.diag;
  show("scan-list", asChips);
  if (!list) return;
  if (!asChips) {
    list.replaceChildren();
    return;
  }

  const template = el("chip-template");
  if (!template) {
    list.replaceChildren();
    return;
  }
  const active = partial?.index ?? null;
  const parts = new Map(knownPartials().map((p) => [p.index, Math.floor(p.progress * 100)]));
  const chips = [];
  for (let index = 0; index < count; index += 1) {
    const chip = template.content.firstElementChild.cloneNode(true);
    const got = have.has(index);
    chip.dataset.got = got ? "true" : "false";
    if (!got && index === active) chip.dataset.active = "true";
    const part = got ? 0 : (parts.get(index) ?? 0);
    if (part > 0) chip.style.setProperty("--part", `${part}%`);
    const what = got ? "받음" : index === active ? "받는 중" : part > 0 ? `${part}% 받아 둠` : "아직";
    chip.setAttribute("aria-label", `${index + 1}번 묶음 ${what}`);
    const label = chip.querySelector("[data-field=index]");
    if (label) label.textContent = String(index + 1);
    chips.push(chip);
  }
  list.replaceChildren(...chips);
}

/**
 * 받기 화면 전체.
 *
 *   scan-progress   묶음이 여럿이면 `받은 / 전체`, 하나(또는 아직 모름)면 그 묶음의 퍼센트.
 *   scan-total      남은 묶음 번호 — **PC 의 '남은 묶음만' 칸에 그대로 옮겨 칠 수 있는 글자다.**
 *   scan-bar        지금 받는 묶음의 진행과, 아래 줄에 남은 시간 혹은 왜 진행이 없는지.
 */
function render() {
  const { assembly } = state;
  const partial = currentPartial();
  const percent = partial ? Math.floor(partial.progress * 100) : 0;
  const many = assembly.count > 1;

  if (state.container !== null || isComplete(assembly)) {
    setText("scan-progress", many ? `${assembly.count} / ${assembly.count}` : "100%");
  } else {
    setText("scan-progress", many ? `${assembly.have.size} / ${assembly.count}` : `${percent}%`);
  }

  if (assembly.sha === null) {
    setText(
      "scan-total",
      partial
        ? "첫 묶음을 받는 중"
        : "비추면 바로 받기 시작합니다",
    );
  } else if (isComplete(assembly)) {
    setText("scan-total", "다 받았습니다");
  } else {
    // 이어진 번호는 범위로 접는다. PC 의 '남은 묶음만 보내기' 가 같은 표기를 받는다.
    const missing = missingSegments(assembly);
    const { text, more } = summarizeIndices(missing);
    setText("scan-total", `남은 묶음 ${text}${more > 0 ? " …" : ""}`);
  }

  renderChips(partial);
  renderBar(partial, percent);
  show("scan-diag", state.diag);
  if (state.diag) setText("scan-diag", diagText());
}

function renderBar(partial, percent) {
  const fill = el("scan-bar-fill");
  if (fill) fill.style.width = `${percent}%`;
  const bar = el("scan-bar");
  if (bar) {
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    bar.setAttribute("aria-valuenow", String(percent));
    bar.setAttribute("aria-label", "지금 받는 묶음");
  }

  let label;
  if (!partial) {
    label = !state.scanning ? "" : state.doneId !== null ? "다음 묶음을 기다리는 중…" : "화면 코드를 찾는 중…";
  } else {
    // 묶음의 크기는 청크 머리말에 적힌 압축 뒤 크기다. 컨테이너는 이미 압축·암호화돼 있어 거의
    // 그대로라 "약" 을 붙여 말한다.
    const which = partial.index === null ? "" : `${partial.index + 1}번 묶음 `;
    const speed = speedOf(state.meter.ticks);
    label =
      `${which}받는 중 ${percent}% · 약 ${formatBytes(partial.size)}` +
      (speed > 0 ? ` · 초당 ${formatBytes(speed)}` : "");
  }
  setText("scan-bar-label", label);

  // 비어 있어도 감추지 않는다 — 줄이 생겼다 사라지면 판이 들썩인다 (자리는 CSS 가 잡아 둔다).
  setText("scan-bar-note", meterNote(partial));

  const reticle = el("reticle");
  if (reticle && reticle.dataset.aim !== state.meter.aim) reticle.dataset.aim = state.meter.aim;
}

// ---------------------------------------------------------------- 계기

/// 계기의 눈금 간격. 1초면 진행 속도가 그대로 읽히고, 그보다 잦으면 숫자가 튄다.
const METER_TICK_MS = 1000;

/// 이만큼 새 청크가 없으면 화면이 그 사실을 말한다. 카메라가 초점을 다시 잡는 데 1~2초가
/// 걸리므로 그보다는 넉넉해야 하고, 그보다 길면 사용자가 이미 폰을 내려놓은 뒤다.
const STALL_MS = 3000;

/// 남은 시간을 셈할 때 돌아보는 길이. 짧으면 초마다 널뛰고, 길면 자세를 고쳐도 한참 그대로다.
const RATE_WINDOW_MS = 10_000;
/// 이만큼은 재 본 뒤에 남은 시간을 말한다.
const RATE_MIN_SAMPLES = 3;

/// 눈금마다 얼마나 늘었는지 적어 두는 값들 (`decoder.stats()` 의 이름).
const TICK_KEYS = ["frames", "dropped", "scanned", "found", "hits", "read", "gained", "scanMs"];

/// 조준이 어떤지 가리는 데 돌아보는 눈금 수(초).
const AIM_TICKS = 3;
/// 스캔한 프레임에 실린 청크 가운데 이만큼을 건지면 "잘 읽힌다". 카메라(30 fps)가 PC(15 fps)보다
/// 빨라 화면이 바뀌는 순간을 찍은 프레임이 늘 섞이므로, 다 건지기를 바라지 않는다.
const AIM_GOOD = 1 / 3;

/**
 * 진행 막대 아래 줄. **남은 시간, 혹은 왜 진행이 없는지.**
 *
 * 진행이 멈춘 것처럼 보이는 상황은 셋인데 대처가 다 다르다.
 *   - 코드가 아예 안 보인다            → 겨냥을 고친다.
 *   - 코드는 보이는데 읽히지 않는다     → 가까이, 흔들리지 않게.
 *   - 읽히는데 이미 받은 묶음이다       → PC 에서 남은 묶음으로 넘긴다.
 *
 * 진행이 있을 때도 얼마나 잘 읽히는지를 함께 말한다. 조금만 고쳐 대도 몇 배 빨라지는데, 그 사실을
 * 모르면 남은 시간만 보고 기다리게 된다.
 */
function meterNote(partial) {
  const { meter } = state;
  if (!state.scanning || meter.startedAt === 0) return "";
  const now = Date.now();
  const quiet = now - Math.max(meter.freshAt, meter.startedAt);

  if (quiet >= STALL_MS) {
    const seconds = Math.round(quiet / 1000);
    if (now - meter.staleAt < STALL_MS) {
      const shown = segmentOfEncodeId(state.assembly, state.recv?.staleEncodeId ?? -1);
      const what = shown === null ? "PC 에서 남은 묶음으로 넘겨 주세요" : nextStep(shown);
      return `이미 받은 묶음이 비치고 있습니다 — ${what}`;
    }
    if (now - meter.foundAt < STALL_MS) {
      return `${seconds}초째 코드가 읽히지 않습니다 — 조금 더 가까이, 흔들리지 않게 비춰 주세요`;
    }
    return `${seconds}초째 화면 코드가 보이지 않습니다 — 코드가 네모 안에 꽉 차게 비춰 주세요`;
  }

  if (!partial) return "";
  const aim =
    meter.aim === "good"
      ? "잘 읽히고 있습니다"
      : meter.aim === "weak"
        ? "드문드문 읽힙니다 — 네모에 꽉 차게, 더 가까이"
        : "";
  // 속도를 모르면 남은 시간도 지어내지 않는다.
  const rate = progressRate(partial);
  const eta = rate > 0.0005 ? `이 묶음 남은 시간 ${etaText((1 - partial.progress) / rate)}` : "";
  return [aim, eta].filter(Boolean).join(" · ");
}

/// 지금 받는 묶음이 1초에 얼마나 오르는지 (0~1). 아직 모르면 0.
function progressRate(partial) {
  const { track } = state.meter;
  if (!track || track.id !== partial.id || track.points.length < RATE_MIN_SAMPLES) return 0;
  const first = track.points[0];
  const last = track.points.at(-1);
  return Math.max(0, last.progress - first.progress) / ((last.at - first.at) / 1000);
}

/// 최근 몇 초의 스캔 결과로 조준을 가린다: `"good" | "weak" | "none"`.
function aimOf(ticks) {
  const sum = (key) => ticks.reduce((n, tick) => n + tick[key], 0);
  if (sum("found") === 0) return "none";
  return sum("read") >= sum("scanned") * FRAME_CHUNKS * AIM_GOOD ? "good" : "weak";
}

/// 속도를 재는 눈금 수(초). 짧으면 숫자가 널뛴다.
const SPEED_TICKS = 5;

const sumOf = (ticks, key) => ticks.reduce((n, tick) => n + (tick[key] || 0), 0);

/// 초당 받은 바이트. **처음 보는 블록만** 센다 — 같은 프레임을 두 번 읽은 것은 진행이 아니다.
function speedOf(ticks) {
  const recent = ticks.slice(-SPEED_TICKS);
  const ms = sumOf(recent, "ms");
  return ms > 0 ? (sumOf(recent, "gained") * (CHUNK_BYTES - CHUNK_HEADER) * 1000) / ms : 0;
}

/**
 * '자세히' 의 글. 느릴 때 어디가 막혔는지 가르는 데 쓴다.
 *
 *   버림이 많다            폰이 푸는 속도가 모자란다.
 *   못 찾음이 많다          겨냥이 어긋났거나, 화면이 바뀌는 순간을 찍고 있다.
 *   찾았는데 조각이 적다     초점이 흐리거나 코드가 작다.
 */
function diagText() {
  const stats = state.recv ?? {};
  const recent = state.meter.ticks.slice(-SPEED_TICKS);
  const scanned = sumOf(recent, "scanned");
  const seen = sumOf(recent, "frames") + sumOf(recent, "dropped");
  const ms = sumOf(recent, "ms");
  const percent = (part, whole) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "–");
  const { input } = stats;
  const camera = input
    ? `${input.source ? `${input.source.width}×${input.source.height} → ` : ""}${input.width} ${input.format}`
    : "–";
  const fps = ms > 0 ? Math.round((seen * 1000) / ms) : 0;
  const each = scanned > 0 ? `${Math.round(sumOf(recent, "scanMs") / scanned)}ms` : "–";
  return [
    `카메라 ${camera} · 초당 ${fps}장`,
    `해독 ${each} × ${stats.workers ?? "–"} · 버림 ${percent(sumOf(recent, "dropped"), seen)}`,
    `조각 ${percent(sumOf(recent, "read"), scanned * FRAME_CHUNKS)} 읽음 · ` +
      `못 읽음 ${percent(sumOf(recent, "found") - sumOf(recent, "hits"), scanned)} · ` +
      `못 찾음 ${percent(scanned - sumOf(recent, "found"), scanned)}`,
  ].join("\n");
}

/// 남은 시간. 정확한 척하지 않는다 — 속도가 초마다 흔들리므로 십 초·분 단위로만 끊는다.
function etaText(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "곧";
  if (seconds < 90) return `약 ${Math.max(10, Math.round(seconds / 10) * 10)}초`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `약 ${minutes}분`;
  return `약 ${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
}

/**
 * 계기를 돌린다. 청크가 들어오지 **않는** 동안에도 화면이 말을 해야 해서 시계가 필요하다.
 *
 * 눈금마다 디코더의 세는 값(`found` · `fresh` · `stale`)이 지난 눈금보다 늘었는지 보고, 지금 받는
 * 묶음의 진행을 적어 두었다가 최근 10초의 기울기로 속도를 잰다.
 */
function startMeter() {
  const { meter } = state;
  if (meter.timer !== null) return;
  const now = Date.now();
  meter.last = state.decoder?.stats() ?? null;
  meter.startedAt = now;
  meter.lastAt = now;
  meter.freshAt = 0;
  meter.foundAt = 0;
  meter.staleAt = 0;
  meter.track = null;
  meter.ticks = [];
  meter.aim = "none";

  const timer = setInterval(tickMeter, METER_TICK_MS);
  // 노드에서는 타이머가 프로세스를 붙잡아 테스트가 끝나지 못한다. 브라우저의 `setInterval` 은
  // 숫자를 돌려주므로 `unref` 가 없고, 그때는 아무 일도 일어나지 않는다.
  timer?.unref?.();
  meter.timer = timer;
}

function stopMeter() {
  const { meter } = state;
  if (meter.timer !== null) {
    clearInterval(meter.timer);
    meter.timer = null;
  }
  meter.startedAt = 0;
  meter.track = null;
  meter.ticks = [];
  meter.aim = "none";
}

function tickMeter() {
  const { meter } = state;
  if (!state.scanning || !state.decoder) return;
  const stats = state.decoder.stats();
  const last = meter.last ?? stats;
  const now = Date.now();
  if (stats.fresh > last.fresh) meter.freshAt = now;
  if (stats.found > last.found) meter.foundAt = now;
  if (stats.stale > last.stale) meter.staleAt = now;
  const tick = { ms: now - meter.lastAt };
  for (const key of TICK_KEYS) tick[key] = (stats[key] || 0) - (last[key] || 0);
  meter.ticks = [...meter.ticks.slice(1 - SPEED_TICKS), tick];
  meter.lastAt = now;
  meter.aim = aimOf(meter.ticks.slice(-AIM_TICKS));
  meter.last = stats;
  state.recv = stats;

  const partial = currentPartial();
  if (!partial) {
    meter.track = null;
  } else {
    if (meter.track?.id !== partial.id) meter.track = { id: partial.id, points: [] };
    const { points } = meter.track;
    points.push({ at: now, progress: partial.progress });
    while (now - points[0].at > RATE_WINDOW_MS) points.shift();
  }

  render();
}

// ---------------------------------------------------------------- 받기

function showDenied() {
  state.resume = false;
  setState("denied");
  const where =
    platform() === "ios"
      ? "설정 → Packer Scanner → 카메라를 켠 뒤"
      : "설정 → 애플리케이션 → Packer Scanner → 권한에서 카메라를 허용한 뒤";
  setText("perm-note", `카메라 권한이 없어 화면 코드를 받을 수 없습니다. ${where} 다시 시작해 주세요.`);
  enable("scan-start", true);
}

function makeDecoder() {
  const decoder = receiver().createCimbarDecoder({
    makeScanWorker: () => new Worker("cimbar-scan-worker.js"),
    makeSinkWorker: () => new Worker("cimbar-sink-worker.js"),
    scanWorkers: scanWorkerCount({
      cores: globalThis.navigator?.hardwareConcurrency || 4,
      ios: platform() === "ios",
    }),
    onFile: (file) => void receiveFile(file),
    onProgress: (info) => {
      const before = state.recv?.current ?? null;
      state.recv = info;
      if (info.current !== before) onSwitch(before, info.current);
      if (state.scanning) render();
    },
    onEvent: (kind, detail) => {
      if (kind === "error") warn(`코드를 푸는 중 문제가 생겼습니다: ${detail?.error ?? ""}`, "bad");
    },
  });
  decoder.ready.catch((error) => {
    if (state.decoder !== decoder) return;
    void stopScan().then(() => {
      setState("idle");
      show("scan-error", true);
      setText("scan-error", `화면 코드를 풀 준비를 하지 못했습니다: ${reason(error)}`);
    });
  });
  return decoder;
}

/**
 * PC 가 다른 묶음으로 넘어왔다 (`before` · `now` 는 파일 id).
 *
 * 덜 받은 채 넘어왔으면 그 사실과, **받아 둔 것이 남아 있다**는 것을 말한다. 막대는 새 묶음의 0%
 * 부터 다시 시작하므로, 말하지 않으면 받은 것이 사라진 줄 안다.
 */
function onSwitch(before, now) {
  if (state.doneId !== null && now !== state.doneId) {
    state.doneId = null;
    setStatus("");
  }
  const left = before === null ? null : knownPartials().find((p) => p.id === before);
  const percent = left ? Math.floor(left.progress * 100) : 0;
  if (percent === 0) return;
  const which = left.index === null ? "앞 묶음" : `${left.index + 1}번 묶음`;
  setStatus(`${which}은 ${percent}% 까지 받아 두었습니다 — PC 에서 다시 비추면 이어서 받습니다`);
}

function closeDecoder() {
  state.decoder?.close();
  state.decoder = null;
  state.recv = null;
  state.doneId = null;
}

async function beginScan() {
  if (state.scanning || state.starting) return;
  state.starting = true;
  show("scan-error", false);
  state.lastWarning = "";

  const video = el("scan-video");
  let stream;
  try {
    stream = await openCamera(video);
  } catch (error) {
    state.starting = false;
    const kind = cameraErrorKind(error);
    if (kind === "denied") {
      showDenied();
      return;
    }
    setState("idle");
    show("scan-error", true);
    const detail = kind === "other" ? `: ${reason(error)}` : "";
    setText("scan-error", `${CAMERA_ERROR_TEXT[kind]}${detail}`);
    return;
  }

  state.camera = stream;
  if (!state.decoder) state.decoder = makeDecoder();
  state.stopPump = receiver().startFramePump(video, state.decoder);
  state.scanning = true;
  state.starting = false;
  state.resume = true;

  setState("scanning");
  setStatus("");
  startMeter();
  render();
  await keepAwake(true);
}

/**
 * 카메라와 프레임 펌프를 멈춘다. `{ keepDecoder: true }` 면 디코더(받던 묶음의 진행)는 남긴다 —
 * 앱이 잠깐 가려졌다 돌아올 때다. 사용자가 '중단' 을 누르면 워커까지 내린다.
 */
async function stopScan({ keepDecoder = false } = {}) {
  state.scanning = false;
  // 카메라를 놓으면 프레임도 끊긴다. 계기를 그대로 두면 "3초째 화면 코드가 보이지 않습니다" 를
  // 스스로 띄운다 — 아무도 비추고 있지 않은 화면에 대고.
  stopMeter();
  state.stopPump?.();
  state.stopPump = null;
  closeCamera(el("scan-video"), state.camera);
  state.camera = null;
  if (!keepDecoder) closeDecoder();
  await keepAwake(false);
}

/**
 * 디코더가 파일 하나를 되돌렸다. 그 파일은 PKC1 봉투를 쓴 묶음이다.
 *
 * 같은 묶음이 다시 오는 것은 정상이다 (PC 가 한 바퀴 돌아 다시 보여 준다). 디코더가 이미 받은
 * 파일의 청크를 버리므로 거의 오지 않지만, 와도 아무 일 없던 것처럼 넘어간다.
 */
async function receiveFile(file) {
  if (state.container !== null) return;
  const result = await addSegment(state.assembly, file.bytes);
  if (state.container !== null) return;

  if (result.status === "duplicate") return;

  if (result.status === "added") {
    state.lastWarning = "";
    if (isComplete(state.assembly)) {
      render();
      void finish();
      return;
    }
    // PC 는 폰이 다 받았는지 모른다. 사람이 넘겨 주어야 하므로 분명한 진동으로 알린다.
    void buzz("done");
    state.doneId = file.id ?? null;
    setStatus(`${result.index + 1}번 묶음 완료 — ${nextStep(result.index)}`, "done");
    render();
    return;
  }

  if (result.status === "foreign") {
    // 받던 것과 섞지 않는다. 다만 사용자가 정말 다른 결과를 받으려는 것일 수 있어서, 그 묶음을
    // 쥐고 있다가 '그 결과로 새로 받기' 를 누르면 버리지 않고 첫 묶음으로 쓴다.
    state.foreign = file.bytes;
    show("scan-restart", true);
    warn(
      `다른 결과의 묶음입니다 (지문 ${result.fingerprint}). 받던 것과 섞지 않습니다.`,
    );
    return;
  }

  // 봉투에서 떨어진 묶음. 손상이면 디코더가 그 파일을 잊게 해 다시 받는다.
  if (result.reason === "damaged" && typeof file.id === "number") {
    state.decoder?.forget(file.id)?.catch?.(() => {});
  }
  warn(REJECT_TEXT[result.reason] ?? "받을 수 없는 코드입니다.");
}

/** 받던 것을 버리고, 방금 들어온 다른 결과의 묶음으로 새로 시작한다. */
async function restartWithForeign() {
  const bytes = state.foreign;
  state.foreign = null;
  show("scan-restart", false);
  state.assembly = createAssembly();
  state.lastWarning = "";
  state.doneId = null;
  setStatus("");
  render();
  if (bytes) await receiveFile({ bytes });
}

async function finish() {
  if (state.finishing || state.container !== null) return;
  state.finishing = true;
  let container;
  try {
    container = await takeContainer(state.assembly);
  } catch (error) {
    // 묶음마다는 맞았는데 전체가 어긋났다 — 묶음 사이의 자리가 틀렸다는 뜻이고, 고칠 수 있는 것이
    // 없다. 처음부터 다시 받는다. 디코더도 새로 띄운다 (다 받은 묶음을 기억하고 버리기 때문이다).
    state.finishing = false;
    state.assembly = createAssembly();
    const scanning = state.scanning;
    await stopScan();
    if (scanning) await beginScan();
    warn(reason(error), "bad");
    return;
  }
  state.finishing = false;
  await showResult(container);
}

/// 결과 화면으로 넘어간다.
async function showResult(container) {
  state.container = container;
  state.foreign = null;
  show("scan-restart", false);
  await stopScan();

  setState("complete");
  const count = state.assembly.count;
  const size = formatBytes(container.length);
  setText(
    "result-summary",
    count > 1 ? `모두 받았습니다 — ${size} (묶음 ${NUMBER.format(count)}개)` : `모두 받았습니다 — ${size}`,
  );
  setText("result-note", "");
  resetExportProgress();

  const input = el("save-name");
  if (input) input.value = defaultFileName();
  setSaveHint();

  enable("scan-save", true);
  enable("scan-share", true);
  // 공유를 못 쓰는 기기에서는 감춘다 — 뜻 없는 조작 도구는 잠그기보다 감춘다.
  show("scan-share", await canShare());

  // '풀어서 저장' 은 고르는 기능이다. 기본은 꺼짐 — 켜지 않으면 화면도 동작도 예전과 같다.
  show("unpack-option", canUnpack());
  const folder = el("unpack-dir");
  if (folder && folder.value === "") folder.value = DEFAULT_FOLDER;
  syncUnpack();

  void buzz("done");
}

// ---------------------------------------------------------------- 진행 막대

const PHASE_TEXT = {
  save: "저장하는 중",
  share: "보낼 파일을 쓰는 중",
  key: "암호를 확인하는 중",
  unpack: "풀어내는 중",
};

/**
 * 진행 막대를 그린다. 데스크톱 `src/main.js` 의 `renderProgress()` 와 같은 규칙이다.
 *
 * 저장·보내기는 **글자 수**로 말한다. 쓰는 것이 armor 텍스트라 글자 수를 정확히 안다.
 */
function renderExportProgress({ done, total, phase }) {
  const fill = el("export-progress-fill");
  const bar = el("export-progress");
  const label = el("export-progress-label");
  const name = PHASE_TEXT[phase] ?? "내보내는 중";

  if (bar) {
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
  }

  if (total > 0) {
    const percent = Math.min(100, Math.round((done / total) * 100));
    if (fill) {
      fill.style.width = `${percent}%`;
      delete fill.dataset.indeterminate;
    }
    bar?.setAttribute("aria-valuenow", String(percent));
    setText("export-progress-label", `${name} ${percent}%${progressAmount(phase, done, total)}`);
  } else {
    if (fill) {
      fill.style.width = "100%";
      fill.dataset.indeterminate = "true";
    }
    bar?.removeAttribute("aria-valuenow");
    setText("export-progress-label", `${name}…`);
  }
  if (label) label.hidden = false;
  show("export-progress", true);
}

/**
 * 퍼센트 뒤에 붙는 양. 단계마다 세는 것이 달라서, 단위를 틀리게 적으면 사용자가 파일 크기를
 * 오해한다.
 *
 * 저장·보내기는 글자를 센다. 풀어내기는 **원래 파일의 크기**라 사람이 읽는 단위로 적는다. 암호 확인은 Argon2 의 메모리 블록을 세는데, 그 숫자는 사용자에게 아무 뜻이 없어
 * 퍼센트만 둔다.
 */
function progressAmount(phase, done, total) {
  if (phase === "key") return "";
  if (phase === "unpack") return ` · ${formatBytes(done)} / ${formatBytes(total)}`;
  return ` · ${NUMBER.format(done)} / ${NUMBER.format(total)}자`;
}

function resetExportProgress() {
  const { busy } = state;
  if (busy.timer !== null) {
    clearTimeout(busy.timer);
    busy.timer = null;
  }
  busy.shownAt = 0;
  busy.done = 0;
  busy.total = 0;
  busy.phase = "";

  const fill = el("export-progress-fill");
  if (fill) {
    fill.style.width = "0";
    delete fill.dataset.indeterminate;
  }
  setText("export-progress-label", "");
  show("export-progress", false);
}

/// 막대를 **바로 띄우지 않는다.** 250ms 안에 끝나는 저장에서는 아무것도 보이지 않아야 한다.
function startBusy(phase) {
  const { busy } = state;
  busy.phase = phase;
  busy.done = 0;
  busy.total = 0;
  busy.shownAt = 0;
  busy.timer = setTimeout(() => {
    busy.timer = null;
    busy.shownAt = Date.now();
    renderExportProgress(busy);
  }, BUSY_DELAY_MS);
}

/// 한 작업 안에서 단계를 바꾼다 (풀기: 암호 확인 → 풀어내기). 막대는 거두지 않고 이어 그린다 —
/// 단계마다 사라졌다 다시 뜨면 끝난 것처럼 보인다.
function setBusyPhase(phase) {
  const { busy } = state;
  busy.phase = phase;
  busy.done = 0;
  busy.total = 0;
  if (busy.shownAt !== 0) renderExportProgress(busy);
}

/// 진행 상황을 기록한다. 아직 막대를 안 띄웠으면 숫자만 담아 둔다.
function tickBusy(done, total) {
  const { busy } = state;
  busy.done = done;
  busy.total = total;
  if (busy.shownAt !== 0) renderExportProgress(busy);
}

/// 막대를 거둔다. 한 번 띄웠다면 최소 표시 시간을 채우고 나서 — 번쩍이고 사라지면 더 산만하다.
async function stopBusy() {
  const { busy } = state;
  if (busy.timer !== null) {
    clearTimeout(busy.timer);
    busy.timer = null;
  }
  if (busy.shownAt === 0) {
    resetExportProgress();
    return;
  }
  const left = BUSY_HOLD_MS - (Date.now() - busy.shownAt);
  if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
  resetExportProgress();
}

// ---------------------------------------------------------------- 내보내기

/// 저장한 폴더별 안내. 첫 줄에서 끝나지 못했다는 건 사용자가 알아야 하는 사실이다.
const WHERE_NOTE = {
  EXTERNAL: "\n이 폴더는 앱을 지우면 함께 사라집니다. '다른 앱으로 보내기' 로 옮겨 두세요.",
  CACHE: "\n임시 폴더입니다 — 기기가 공간을 정리하면 사라집니다. 지금 '다른 앱으로 보내기' 로 옮겨 주세요.",
};

/// `file:///...` 를 사람이 읽을 수 있게. 못 풀면 원문 그대로 둔다.
function readablePath(uri, fallback) {
  if (!uri) return fallback;
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
}

/// 입력칸의 이름을 규칙에 맞게 고치고, **고친 결과를 입력칸에 되돌려 적는다.**
function currentFileName() {
  const input = el("save-name");
  const name = safeFileName(input?.value ?? "");
  if (input && input.value !== name) input.value = name;
  return name;
}

function setSaveHint() {
  const where =
    platform() === "ios"
      ? "'파일에 저장' 을 고르면 폴더를 직접 정할 수 있습니다."
      : "저장 위치는 고른 앱이 정합니다.";
  setText("save-hint", `다른 앱으로 보내면 ${where}`);
}

/**
 * 받은 결과를 armor 텍스트(`.txt`)로 내보낸다.
 *
 * `"share"` 는 캐시에 쓴 뒤 시스템 시트로 넘긴다 — **저장 경로를 사용자가 정하는 길이 이것이다.**
 * `"save"` 는 이 기기의 문서 폴더에 바로 쓴다 (`bridge.js` 의 `SAVE_ORDER` 참고). '풀어서 저장' 을
 * 골랐으면 `.txt` 대신 원래 파일을 고른 폴더에 풀어 둔다 (아래 `runUnpack`).
 */
async function runExport(mode) {
  if (state.container === null || state.exporting) return;
  if (mode === "save" && unpackChosen()) return runUnpack();

  lockExport(true);

  const name = currentFileName();
  // 텍스트를 통째로 만들지 않는다. 쓰는 쪽(`bridge.js`)이 조각을 하나씩 받아 쓴다.
  const text = armorText(state.container);
  setText("result-note", "");
  startBusy(mode);

  try {
    if (mode === "share") {
      // 시트가 뜨기 **전에** 막대를 거둔다. 사용자가 앱을 고르는 동안 뒤에서 막대가 도는 것은
      // 진행 중이라는 거짓말이다. 그 시점은 `shareText` 만 알므로 콜백으로 받는다.
      const result = await shareText(name, text, tickBusy, async () => {
        await stopBusy();
        setText("result-note", "앱을 고르는 중…");
      });
      if (!result.shared) {
        setText("result-note", "보내기를 취소했습니다.");
      } else {
        const via = result.activityType ? ` (${result.activityType})` : "";
        setText("result-note", `보냈습니다${via} — 저장 위치는 고른 앱이 정합니다.`);
      }
      return;
    }

    const { uri, directory } = await saveText(name, text, tickBusy);
    await stopBusy();
    // 저장 위치를 그대로 보여 준다. 플랫폼마다 실제 폴더가 달라서, 저장은 됐는데 어디 있는지
    // 모르는 상황이 가장 흔한 불만이다.
    setText("result-note", `저장했습니다 — ${readablePath(uri, name)}${WHERE_NOTE[directory] ?? ""}`);
  } catch (error) {
    await stopBusy();
    const what = mode === "share" ? "보내지" : "저장하지";
    setText("result-note", `${what} 못했습니다: ${reason(error)}`);
  } finally {
    lockExport(false);
  }
}

/// 저장·보내기·풀기는 한 번에 하나만. 버튼과 고르는 칸을 함께 잠근다.
function lockExport(locked) {
  state.exporting = locked;
  enable("scan-save", !locked);
  enable("scan-share", !locked);
  enable("unpack-toggle", !locked);
}

// ---------------------------------------------------------------- 풀어서 저장

/// '풀어서 저장' 을 골랐는지. 칸이 감춰져 있으면(쓸 수 없는 기기) 고르지 않은 것이다.
function unpackChosen() {
  const option = el("unpack-option");
  return Boolean(option && !option.hidden && el("unpack-toggle")?.checked);
}

/// 고르는 칸에 맞춰 화면을 바꾼다. 저장 버튼의 글자도 바꾼다 — 같은 버튼이 하는 일이 달라지는데
/// 글자가 그대로면, 누르고 나서야 무엇이 일어났는지 안다.
function syncUnpack() {
  const on = unpackChosen();
  show("unpack-fields", on);
  setText("scan-save", on ? "풀어서 이 기기에 저장" : "이 기기에 저장");
  setUnpackHint();
}

/// 입력칸의 폴더를 규칙에 맞게 고치고, **고친 결과를 입력칸에 되돌려 적는다** (파일 이름과 같다).
function currentFolder() {
  const input = el("unpack-dir");
  const folder = safeFolderPath(input?.value ?? "");
  if (input && input.value !== folder) input.value = folder;
  return folder;
}

function setUnpackHint() {
  const folder = safeFolderPath(el("unpack-dir")?.value ?? "");
  const where =
    platform() === "ios"
      ? `'파일' 앱의 내 iPhone → Packer Scanner → ${folder}`
      : `내 파일의 문서(Documents) → ${folder}`;
  setText("unpack-hint", `${where} 에 풉니다. 같은 이름이 이미 있으면 번호를 붙이고 덮어쓰지 않습니다.`);
}

/// 풀어낸 폴더가 문서 폴더가 아닐 때. 저장(`WHERE_NOTE`)과 달리 '보내기' 로 옮기라고 하지 않는다 —
/// 보내기가 넘기는 것은 풀어낸 파일이 아니라 암호화된 `.txt` 다.
const UNPACK_WHERE_NOTE = {
  EXTERNAL: "\n이 폴더는 앱을 지우면 함께 사라집니다. 필요한 파일은 다른 곳으로 옮겨 두세요.",
  CACHE: "\n임시 폴더입니다 — 기기가 공간을 정리하면 사라집니다. 필요한 파일은 지금 옮겨 두세요.",
};

/// 결과 문구. 데스크톱 풀기 탭(`src/main.js` 의 `doUnpack`)과 같은 내용을 같은 순서로 말한다.
function unpackNote(result, folder) {
  const parts = [`파일 ${NUMBER.format(result.fileCount)}개`];
  if (result.dirCount > 0) parts.push(`폴더 ${NUMBER.format(result.dirCount)}개`);
  parts.push(formatBytes(result.totalBytes));

  let note = `풀었습니다 — ${parts.join(" · ")}\n${readablePath(result.uri, folder)}`;
  if (result.renamed.length > 0) {
    note += `\n같은 이름이 있어 번호를 붙인 항목: ${result.renamed.join(", ")}`;
  }
  if (result.skipped.length > 0) {
    note += `\n안전하지 않은 경로여서 건너뛴 항목 ${result.skipped.length}개: ${result.skipped.slice(0, 3).join(", ")}`;
  }
  if (result.hashMismatch.length > 0) {
    note += `\n내용이 검증과 다른 파일 ${result.hashMismatch.length}개: ${result.hashMismatch.slice(0, 3).join(", ")}`;
  }
  return note + (UNPACK_WHERE_NOTE[result.directory] ?? "");
}

/**
 * 암호를 받아 이 폰에서 풀고, 문서 폴더 아래 고른 폴더에 원래 파일로 둔다.
 *
 * 진행 막대는 두 단계로 이어진다 — 암호 확인(Argon2, 기본값이면 폰에서 몇 초)과 풀어내기.
 * 데스크톱이 만든 키 유도 비용은 그대로라서 이 앱이 줄일 수 없고, 그래서 막대가 실제로 값을 한다.
 */
async function runUnpack() {
  const keyInput = el("unpack-key");
  const passphrase = keyInput?.value ?? "";
  if (passphrase === "") {
    setText("result-note", "암호화 키를 입력해 주세요.");
    keyInput?.focus();
    return;
  }

  lockExport(true);
  const folder = currentFolder();
  setUnpackHint();
  setText("result-note", "");
  startBusy("key");

  try {
    const result = await unpackToDevice(folder, (sink) =>
      unpackContainer({
        source: state.container,
        passphrase,
        sink,
        onPhase: setBusyPhase,
        onProgress: tickBusy,
      }),
    );
    await stopBusy();
    setText("result-note", unpackNote(result, folder));
    // 다 풀었으면 암호를 화면에 남겨 두지 않는다. 틀렸을 때는 고쳐 다시 누르게 남긴다.
    if (keyInput) keyInput.value = "";
    void buzz("done");
  } catch (error) {
    await stopBusy();
    setText("result-note", `풀지 못했습니다: ${reason(error)}`);
    void buzz("warn");
  } finally {
    lockExport(false);
  }
}

async function reset() {
  stopMeter();
  closeDecoder();
  state.assembly = createAssembly();
  state.container = null;
  state.foreign = null;
  state.lastWarning = "";
  show("scan-restart", false);
  resetExportProgress();
  setText("result-note", "");
  // 다음 결과는 다른 암호일 것이다. 고른 것도 되돌린다 — 기본은 꺼짐이다.
  const key = el("unpack-key");
  if (key) key.value = "";
  const toggle = el("unpack-toggle");
  if (toggle) toggle.checked = false;
  syncUnpack();
  render();
  await beginScan();
}

// ---------------------------------------------------------------- 시작

function wire() {
  on("scan-start", "click", () => void beginScan());
  on("scan-stop", "click", () => {
    void stopScan().then(() => {
      setState("idle");
      state.resume = false;
      setText("perm-note", "");
    });
  });
  on("scan-restart", "click", () => void restartWithForeign());
  on("scan-save", "click", () => void runExport("save"));
  on("scan-diag-toggle", "click", () => {
    state.diag = !state.diag;
    el("scan-diag-toggle")?.setAttribute("aria-expanded", String(state.diag));
    render();
  });
  on("scan-share", "click", () => void runExport("share"));
  on("scan-reset", "click", () => void reset());
  on("unpack-toggle", "change", syncUnpack);
  on("unpack-dir", "change", setUnpackHint);

  // 앱이 가려지면 카메라를 놓는다 (OS 가 어차피 회수한다). 받던 묶음의 진행은 디코더에 남겨 두고,
  // 돌아오면 하던 일을 이어 간다.
  doc.addEventListener("visibilitychange", () => {
    if (doc.hidden) {
      if (state.scanning) void stopScan({ keepDecoder: true });
      return;
    }
    if (state.resume && state.container === null && !state.scanning) void beginScan();
  });
}

/// 이 웹뷰가 화면 코드를 풀 수 있는지. 워커와 WASM 이 없으면 시작할 수 없다.
function canDecode() {
  if (globalThis.PackerCimbarReceiver) return true;
  return typeof globalThis.Worker === "function" && typeof globalThis.WebAssembly === "object";
}

async function main() {
  wire();
  render();

  if (!hasCamera()) {
    // 그냥 브라우저로 이 페이지를 열었거나(보안 출처가 아니다) 카메라가 없는 웹뷰.
    setState("unsupported");
    enable("scan-start", false);
    setText("perm-note", "이 화면에서는 카메라를 쓸 수 없습니다 — 앱 안에서 열어 주세요.");
    return;
  }
  if (!canDecode()) {
    setState("unsupported");
    enable("scan-start", false);
    setText("perm-note", "이 기기의 웹뷰가 너무 오래되어 화면 코드를 풀 수 없습니다. 시스템 업데이트 뒤 다시 열어 주세요.");
    return;
  }

  // 이미 권한이 있으면 바로 시작한다 — 두 번째 실행부터는 버튼을 한 번 덜 누른다.
  // 권한이 없을 때 여기서 바로 물어보지는 않는다. 무엇에 쓰는 권한인지 먼저 읽게 한다.
  if ((await cameraPermission()) === "granted") {
    await beginScan();
    return;
  }

  setState("idle");
  setText("perm-note", "시작을 누르면 카메라 권한을 물어봅니다.");
}

void main();
