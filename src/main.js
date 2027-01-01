// Packer 프론트엔드.
//
// 이 파일은 마크업의 클래스 이름을 하나도 모른다. 모든 참조는 `data-pk="..."` 훅으로만 한다.
// 그래서 디자인을 이식할 때 목업 마크업에 훅 속성만 붙이면 되고, 이 로직은 손대지 않아도 된다.
//
// 훅 목록 (없는 훅은 조용히 무시되므로 부분 이식도 안전하다):
//
//   탭        tab[data-tab=pack|unpack], panel[data-tab=pack|unpack]
//   입력 모드  pack-input-tab[data-input=files|text], pack-input-panel[data-input=…]
//   묶기      pack-dropzone, pack-list, pack-empty, pack-summary, pack-clear,
//             pack-add-files, pack-add-folders, pack-key, pack-key-toggle,
//             pack-key-strength, pack-submit, pack-progress, pack-progress-fill,
//             pack-progress-label, pack-status
//   텍스트 입력 pack-text, pack-text-name, pack-text-count
//   결과 모드  pack-result, pack-result-tab[data-result=text|phone],
//             pack-result-panel[data-result=…]
//   결과 텍스트 pack-output, pack-output-text, pack-output-copy, pack-output-note,
//             pack-save, pack-save-note, pack-reveal
//   화면 코드  pack-cimbar (data-state=opening|ready|playing|error, data-fullscreen),
//             pack-cimbar-start, pack-cimbar-fps, pack-cimbar-eta, pack-cimbar-fullscreen,
//             pack-cimbar-stage, pack-cimbar-placeholder, pack-cimbar-status, pack-cimbar-small,
//             pack-cimbar-nav, pack-cimbar-prev, pack-cimbar-next, pack-cimbar-index,
//             pack-cimbar-auto, pack-cimbar-only-row, pack-cimbar-only, pack-cimbar-only-go,
//             pack-cimbar-only-clear, pack-cimbar-only-note, pack-cimbar-note
//   QR 한 장   pack-qr-single, pack-qr-single-toggle, pack-qr-frame, pack-qr-image, pack-qr-note
//   풀기      unpack-dropzone, unpack-pick, unpack-file, unpack-file-name,
//             unpack-file-meta, unpack-text, unpack-text-clear, unpack-source-note,
//             unpack-key, unpack-key-toggle, unpack-key-hint, unpack-dest,
//             unpack-dest-pick, unpack-submit, unpack-progress, unpack-progress-fill,
//             unpack-progress-label, unpack-status, unpack-reveal
//   목록 행   row-template  (안에 [data-field=name], [data-field=meta], [data-pk=row-remove])

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { getCurrentWebview } = window.__TAURI__.webview;

// ---------------------------------------------------------------- 상태

/// 세션 동안만 살아 있는 암호화 키.
///
/// 묶기 탭의 '기억' 버튼을 없앤 대신, "묶고 암호화하기" 가 성공하면 그 키를 여기에 담아 풀기 탭
/// 입력란을 채운다. **디스크에도, localStorage 에도, Rust 쪽에도 저장하지 않는다.** 앱을 닫으면
/// 사라지는 것이 의도다 — 키를 영속 저장하지 않겠다는 게 '기억' 버튼을 뺀 이유이기 때문이다.
const session = { key: "" };

const state = {
  activeTab: "pack",
  /// 무엇을 묶는지. `"files"` 면 드롭한 목록을, `"text"` 면 창에 친 글을 묶는다.
  inputMode: "files",
  /// 결과를 어떻게 옮길지. `"text"` | `"phone"`
  resultTab: "text",
  busy: false,
  /// 묶을 항목. `{ path, name, kind, size, fileCount }`
  items: [],
  /// 방금 묶어 낸 결과. `{ dest, text, savedPath }`
  ///
  /// `dest` 는 **임시 폴더**일 수 있다 — 저장 위치를 묻는 자리가 묶기 앞에서 뒤로 옮겨졌다.
  /// `savedPath` 는 사람이 '파일로 저장' 으로 정한 자리이고, 저장하기 전에는 null 이다.
  packed: null,
  /// 화면 코드로 보내는 중인 것 (휴대폰 탭에 들어와 있을 때만, 아니면 null).
  /// `{ plan, error, sender, playing, loading, loaded, index, visit, pos, only, … }`
  ///
  /// `plan` 은 Rust 의 `CimbarPlan` 이다 (묶음 수·크기·지문). `pos` 는 묶음마다 지금까지 보여 준
  /// 프레임 수이고, 다시 찾아간 묶음을 그 자리부터 잇는 데 쓴다. 자세한 수명은 `openCimbar` 위.
  cimbar: null,
  /// 기본 카메라용 QR 한 장 (`qr_single`). 아주 작은 결과에만 온다. 없으면 null.
  qrSingle: null,
  /// 그 QR 을 화면 코드 대신 보고 있는지.
  qrSingleOn: false,
  /// 화면 코드를 전체 화면으로 보고 있는지.
  fullscreen: false,
  /// 풀어낼 대상. `{ kind: "file" | "text", info, text }`
  source: null,
};

/// 마지막으로 쓴 폴더만 기억한다. 경로는 비밀이 아니고, 매번 같은 곳을 고르는 수고를 덜어 준다.
const REMEMBERED = { saveDir: "packer.lastSaveDir", destDir: "packer.lastDestDir" };

function remember(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 시크릿 모드나 저장소 차단 환경 — 기억하지 못해도 동작에는 지장이 없다.
  }
}

function recall(key) {
  try {
    return localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------- DOM 헬퍼

const el = (hook) => document.querySelector(`[data-pk="${hook}"]`);
const all = (hook) => Array.from(document.querySelectorAll(`[data-pk="${hook}"]`));

function setText(hook, text) {
  const node = el(hook);
  if (node) node.textContent = text;
}

function show(hook, visible) {
  const node = el(hook);
  if (node) node.hidden = !visible;
}

function parentDir(filePath) {
  const cut = Math.max(filePath.lastIndexOf("\\"), filePath.lastIndexOf("/"));
  return cut > 0 ? filePath.slice(0, cut) : "";
}

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** i;
  const digits = i === 0 ? 0 : value < 10 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[i]}`;
}

/// QR 한 장에 담긴 텍스트 크기 표기.
///
/// `formatBytes` 는 2953 도 3000 도 "2.9 KB" 로 적는다. QR 한 장은 몇 KB 안쪽이라 그 차이가
/// 곧 담기느냐 마느냐다. 64 KB 아래는 정확한 바이트로 말한다.
function qrBytes(bytes) {
  if (bytes >= 64 * 1024) return formatBytes(bytes);
  return `${String(bytes).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} B`;
}

/// Rust 쪽 에러는 `{ code, message }` 로 온다. message 는 이미 완성된 한국어 문장이다.
function errorText(err) {
  if (err && typeof err === "object" && typeof err.message === "string") return err.message;
  if (typeof err === "string") return err;
  return "알 수 없는 오류가 발생했습니다.";
}

// ---------------------------------------------------------------- 탭

function setTab(tab) {
  state.activeTab = tab;
  for (const button of all("tab")) {
    const isActive = button.dataset.tab === tab;
    button.classList.toggle("is-active", isActive);
    button.setAttribute("aria-selected", String(isActive));
  }
  for (const panel of all("panel")) {
    panel.hidden = panel.dataset.tab !== tab;
  }
}

/// 탭 한 줄을 고른다. 버튼과 패널이 같은 `data-*` 값으로 짝지어져 있으면 어느 줄이든 쓴다.
function selectSubTab(tabHook, panelHook, key, value) {
  for (const button of all(tabHook)) {
    const isActive = button.dataset[key] === value;
    button.classList.toggle("is-active", isActive);
    button.setAttribute("aria-selected", String(isActive));
  }
  for (const panel of all(panelHook)) {
    panel.hidden = panel.dataset[key] !== value;
  }
}

/**
 * 무엇을 묶을지 고른다.
 *
 * **모드를 바꿔도 담아 둔 것은 지우지 않는다.** 파일 목록과 텍스트는 서로 다른 자리에 있고,
 * 왔다 갔다 하는 사이에 한쪽이 사라지면 실수로 잃는다. 묶을 때 지금 모드의 것만 쓴다.
 */
function setInputMode(mode) {
  state.inputMode = mode;
  selectSubTab("pack-input-tab", "pack-input-panel", "input", mode);
  // "묶을 파일을 먼저 추가해 주세요" 는 모드를 바꾸는 순간 뜻을 잃는다. 성공 안내는 남긴다.
  clearErrorStatus("pack");
  refreshButtons();
}

/// 결과를 어떻게 옮길지 고른다.
function setResultTab(tab) {
  state.resultTab = tab;
  selectSubTab("pack-result-tab", "pack-result-panel", "result", tab);
  // 휴대폰 탭에서 나가면 화면에 코드가 서 있어도 폰은 아무것도 못 읽는다. 그대로 흘리면
  // 묶음이 넘어가는 동안 폰은 그 묶음들을 영영 못 본다. 그래서 닫는다 — 붙잡고 있던 컨테이너와
  // 워커의 메모리도 함께 놓는다. 어디까지 보냈는지는 남겨 두어, 돌아오면 거기서 잇는다.
  if (tab === "phone") void openCimbar();
  else closeCimbar({ keep: true });
}

/// 텍스트 입력 모드에 지금 들어 있는 글.
function packTextValue() {
  return el("pack-text")?.value ?? "";
}

/// 글자 수를 세어 준다. 묶기 전에 크기를 가늠할 수 있는 유일한 숫자다.
function renderPackTextCount() {
  const text = packTextValue();
  setText(
    "pack-text-count",
    text.length === 0 ? "" : `${text.length.toLocaleString("ko-KR")}자`,
  );
}

// ---------------------------------------------------------------- 묶기: 목록

function renderList() {
  const list = el("pack-list");
  const { items } = state;

  show("pack-empty", items.length === 0);
  const summary =
    items.length === 0
      ? ""
      : `${items.length}개 항목 · 파일 ${items.reduce((n, i) => n + i.fileCount, 0)}개 · ` +
        formatBytes(items.reduce((n, i) => n + i.size, 0));
  setText("pack-summary", summary);

  const clear = el("pack-clear");
  if (clear) clear.disabled = items.length === 0 || state.busy;

  if (!list) return;
  list.textContent = "";

  const template = el("row-template");
  for (const item of items) {
    let row;
    if (template && "content" in template) {
      row = template.content.firstElementChild.cloneNode(true);
    } else {
      // 목업에 행 템플릿이 없을 때를 위한 최소 형태.
      row = document.createElement("div");
      row.className = "row";
      row.innerHTML =
        '<span data-field="name"></span><span data-field="meta"></span>' +
        '<button type="button" data-pk="row-remove" aria-label="목록에서 제거">&times;</button>';
    }

    const name = row.querySelector('[data-field="name"]');
    if (name) {
      name.textContent = item.name;
      name.title = item.path;
    }

    const meta = row.querySelector('[data-field="meta"]');
    if (meta) {
      if (item.kind === "missing") {
        meta.textContent = "찾을 수 없음";
      } else if (item.kind === "dir") {
        meta.textContent = `폴더 · 파일 ${item.fileCount}개 · ${formatBytes(item.size)}`;
      } else {
        meta.textContent = formatBytes(item.size);
      }
    }

    row.dataset.kind = item.kind;
    const remove = row.querySelector('[data-pk="row-remove"]');
    if (remove) {
      remove.disabled = state.busy;
      remove.addEventListener("click", () => {
        state.items = state.items.filter((i) => i.path !== item.path);
        renderList();
        refreshButtons();
      });
    }

    list.appendChild(row);
  }
}

async function addPaths(paths) {
  if (!paths || paths.length === 0) return;
  // 이미 목록에 있는 건 다시 재지 않는다.
  const known = new Set(state.items.map((i) => i.path));
  const fresh = paths.filter((p) => !known.has(p));
  if (fresh.length === 0) return;

  try {
    const summary = await invoke("scan_paths", { paths: fresh });
    for (const item of summary.items) {
      state.items.push({
        path: item.path,
        name: item.name,
        kind: item.kind,
        size: item.size,
        fileCount: item.file_count,
      });
    }
    clearStatus("pack");
    renderList();
    refreshButtons();
  } catch (err) {
    setStatus("pack", errorText(err), "error");
  }
}

// ---------------------------------------------------------------- 풀기: 대상 고르기

function describe(info) {
  const shape = info.armored ? "텍스트" : "이전 형식(바이너리)";
  return `${formatBytes(info.byte_size)} · ${shape} · ${info.cipher} · ${info.compression} · 포맷 v${info.format_version}`;
}

function renderSource() {
  const { source } = state;
  show("unpack-file", Boolean(source));
  if (source) {
    setText("unpack-file-name", source.info.name);
    setText("unpack-file-meta", describe(source.info));
  }
  setText(
    "unpack-source-note",
    source ? (source.kind === "text" ? "붙여넣은 텍스트를 풉니다." : "선택한 파일을 풉니다.") : "",
  );
  show("unpack-source-note", Boolean(source));
  refreshButtons();
}

/// 파일을 대상으로 고른다. 붙여넣은 텍스트가 있었다면 비운다.
async function selectContainerFile(path) {
  try {
    const info = await invoke("inspect", { path });
    state.source = { kind: "file", info, text: null };
    const textarea = el("unpack-text");
    if (textarea) textarea.value = "";
    clearStatus("unpack");
  } catch (err) {
    state.source = null;
    setStatus("unpack", errorText(err), "error");
  }
  renderSource();
}

/// 붙여넣은 텍스트를 대상으로 고른다.
async function selectContainerText(text) {
  if (!text.trim()) {
    state.source = null;
    clearStatus("unpack");
    renderSource();
    return;
  }
  try {
    const info = await invoke("inspect_text", { text });
    state.source = { kind: "text", info, text };
    clearStatus("unpack");
  } catch (err) {
    state.source = null;
    setStatus("unpack", errorText(err), "error");
  }
  renderSource();
}

// ---------------------------------------------------------------- 상태 표시 / 진행률

function setStatus(tab, message, kind) {
  const node = el(`${tab}-status`);
  if (!node) return;
  node.textContent = message;
  node.dataset.kind = kind || "info";
  node.hidden = !message;
}

function clearStatus(tab) {
  setStatus(tab, "", "info");
  show(`${tab}-reveal`, false);
}

/// 오류만 걷어 낸다.
///
/// 성공 안내는 방금 묶어 낸 결과를 가리키는 문장이라, 입력 모드를 바꾸거나 다음에 묶을 글을
/// 적기 시작했다고 거짓이 되지 않는다. 함께 지우면 '탐색기에서 보기' 까지 사라져서, 저장해 둔
/// 파일로 가는 길이 이유 없이 끊긴다.
function clearErrorStatus(tab) {
  const node = el(`${tab}-status`);
  if (node && node.dataset.kind === "error") setStatus(tab, "", "info");
}

function renderProgress(tab, payload) {
  show(`${tab}-progress`, true);
  const { done_bytes: done, total_bytes: total, phase, current_path: current } = payload;

  const fill = el(`${tab}-progress-fill`);
  const ratio = total > 0 ? Math.min(done / total, 1) : 0;
  if (fill) {
    fill.style.width = total > 0 ? `${(ratio * 100).toFixed(1)}%` : "100%";
    // 총량을 모르는 동안은 불확정 상태로 둔다.
    fill.dataset.indeterminate = total > 0 ? "false" : "true";
  }

  const bar = el(`${tab}-progress`);
  if (bar) {
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    if (total > 0) bar.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
    else bar.removeAttribute("aria-valuenow");
  }

  const verb = tab === "pack" ? "묶는 중" : "푸는 중";
  let label;
  if (phase === "finishing") {
    label = "마무리하는 중…";
  } else if (total > 0) {
    label = `${verb} ${Math.round(ratio * 100)}% · ${formatBytes(done)} / ${formatBytes(total)}`;
    if (current) label += ` · ${current}`;
  } else {
    label = `${verb}…`;
  }
  setText(`${tab}-progress-label`, label);
}

function resetProgress(tab) {
  const fill = el(`${tab}-progress-fill`);
  if (fill) {
    fill.style.width = "0%";
    fill.dataset.indeterminate = "false";
  }
  setText(`${tab}-progress-label`, "");
  show(`${tab}-progress`, false);
}

// ---------------------------------------------------------------- 키 입력

/// 아주 대략적인 키 강도. Argon2id 가 실제 방어선이고 이건 사용자에게 주는 힌트다.
function keyStrength(key) {
  if (!key) return null;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(key)).length;
  const hasKorean = /[ㄱ-힝]/.test(key);
  const score = key.length + classes * 4 + (hasKorean ? 6 : 0);
  if (key.length < 8) return { level: "weak", text: "너무 짧습니다 (8자 이상 권장)" };
  if (score < 20) return { level: "weak", text: "약함" };
  if (score < 30) return { level: "fair", text: "보통" };
  return { level: "strong", text: "강함" };
}

function wireKeyField(tab) {
  const input = el(`${tab}-key`);
  if (!input) return;
  input.type = "password";
  input.setAttribute("autocomplete", "new-password");
  input.setAttribute("spellcheck", "false");

  input.addEventListener("input", () => {
    if (tab === "pack") {
      const strength = keyStrength(input.value);
      const node = el("pack-key-strength");
      if (node) {
        node.textContent = strength ? strength.text : "";
        node.dataset.level = strength ? strength.level : "";
        node.hidden = !strength;
      }
    }
    if (tab === "unpack") show("unpack-key-hint", false);
    clearStatus(tab);
    refreshButtons();
  });

  const toggle = el(`${tab}-key-toggle`);
  if (toggle) {
    const sync = () => {
      const shown = input.type === "text";
      toggle.setAttribute("aria-pressed", String(shown));
      toggle.classList.toggle("is-active", shown);
      if (!toggle.dataset.keepLabel) toggle.title = shown ? "키 숨기기" : "키 보기";
    };
    toggle.addEventListener("click", () => {
      input.type = input.type === "password" ? "text" : "password";
      sync();
    });
    sync();
  }
}

/// 묶기에서 쓴 키를 풀기 탭으로 이어 준다.
function applySessionKey() {
  const input = el("unpack-key");
  if (!input || !session.key) return;
  input.value = session.key;
  show("unpack-key-hint", true);
  refreshButtons();
}

// ---------------------------------------------------------------- 버튼 상태

/// 지금 모드에 묶을 것이 들어 있는지.
function hasSomethingToPack() {
  return state.inputMode === "text"
    ? packTextValue().trim().length > 0
    : state.items.length > 0;
}

function refreshButtons() {
  const packKey = el("pack-key");
  const packSubmit = el("pack-submit");
  if (packSubmit) {
    packSubmit.disabled = state.busy || !hasSomethingToPack() || !(packKey && packKey.value);
  }

  const unpackKey = el("unpack-key");
  const unpackSubmit = el("unpack-submit");
  if (unpackSubmit) {
    unpackSubmit.disabled = state.busy || !state.source || !(unpackKey && unpackKey.value);
  }

  const clear = el("pack-clear");
  if (clear) clear.disabled = state.busy || state.items.length === 0;

  const copy = el("pack-output-copy");
  if (copy) copy.disabled = state.busy || !state.packed;

  // 화면 코드. 계획이 와야(묶음 수를 알아야) 누를 것이 생긴다. 아래 일괄 잠금 목록에 넣지 않는
  // 이유는 그 목록이 `disabled = state.busy` 로 덮어써서 이 판정을 지우기 때문이다.
  const cimbar = state.cimbar;
  const cimbarReady = Boolean(cimbar?.plan) && !cimbar.error;
  const start = el("pack-cimbar-start");
  if (start) start.disabled = state.busy || !cimbarReady || cimbar.starting;
  // 묶음 목록은 끝에서 처음으로 돌아가므로 양끝에서도 잠그지 않는다. 돌 것이 하나뿐이면 잠근다.
  const many = cimbarOrder(cimbar).length > 1;
  for (const hook of ["pack-cimbar-prev", "pack-cimbar-next"]) {
    const node = el(hook);
    if (node) node.disabled = state.busy || !cimbarReady || !many;
  }
  const full = el("pack-cimbar-fullscreen");
  if (full) full.disabled = state.busy || !cimbarReady || state.qrSingleOn;

  for (const hook of [
    "pack-add-files",
    "pack-add-folders",
    "unpack-pick",
    "unpack-dest-pick",
    "unpack-text-clear",
    "pack-key-toggle",
    "unpack-key-toggle",
    "pack-cimbar-fps",
    "pack-cimbar-auto",
    "pack-cimbar-only",
    "pack-cimbar-only-go",
    "pack-cimbar-only-clear",
    "pack-qr-single-toggle",
    "pack-text-name",
  ]) {
    const node = el(hook);
    if (node) node.disabled = state.busy;
  }
  for (const node of [packKey, unpackKey, el("unpack-dest"), el("unpack-text"), el("pack-text")]) {
    if (node) node.disabled = state.busy;
  }
  // 저장은 결과가 있어야 뜻이 있다. 임시 폴더에 앉아 있는 것을 사람이 정한 자리로 옮기는 일이다.
  const save = el("pack-save");
  if (save) save.disabled = state.busy || !state.packed;
  for (const tab of all("tab")) tab.disabled = state.busy;
  for (const tab of all("pack-input-tab")) tab.disabled = state.busy;
  for (const tab of all("pack-result-tab")) tab.disabled = state.busy;
}

function setBusy(busy) {
  state.busy = busy;
  document.body.dataset.busy = String(busy);
  refreshButtons();
  renderList();
}

// ---------------------------------------------------------------- 동작: 묶기

/// 컨테이너 기본 파일 이름. 결과가 텍스트이므로 확장자도 `.txt` 다.
function suggestContainerName() {
  if (state.inputMode === "text") {
    const base = (el("pack-text-name")?.value || "").trim().replace(/\.[^.]+$/, "");
    if (base) return `${base}.packer.txt`;
    return datedContainerName();
  }
  if (state.items.length === 1) {
    const base = state.items[0].name.replace(/\.[^.]+$/, "");
    return `${base}.packer.txt`;
  }
  return datedContainerName();
}

function datedContainerName() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `packer-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}.txt`;
}

function renderPackOutput(result) {
  state.packed = { dest: result.dest, text: result.preview || null, savedPath: null };

  const textarea = el("pack-output-text");
  if (textarea) textarea.value = result.preview || "";

  show("pack-result", true);
  show("pack-output", true);
  setText(
    "pack-output-note",
    result.preview_omitted
      ? `텍스트가 ${formatBytes(result.container_bytes)}라서 화면에는 띄우지 않았습니다. 아래 '파일로 저장' 으로 내려받아 그대로 보내 주세요.`
      : `${formatBytes(result.container_bytes)} · 전체를 복사해 메모장이나 메신저에 붙여도 그대로 풀립니다.`,
  );
  // **아직 어디에도 저장되지 않았다는 것을 먼저 말한다.** 예전에는 묶기 전에 저장 위치를
  // 물었으므로 결과가 뜬 시점에 파일은 이미 그 자리에 있었다. 지금은 임시 폴더에 앉아 있고
  // 다음 묶기에서 지워지므로, 그 사실을 감추면 사람은 저장한 줄 알고 앱을 닫는다.
  setText(
    "pack-save-note",
    "아직 파일로 저장하지 않았습니다 — 다시 묶으면 이 결과는 사라집니다.",
  );
  show("pack-reveal", false);

  // 화면에 못 띄운 경우에도 클립보드로는 옮길 수 있다 (파일에서 직접 읽는다).
  const copy = el("pack-output-copy");
  if (copy) copy.disabled = false;
  setResultTab("text");
  refreshButtons();
}

function clearPackOutput() {
  state.packed = null;
  const textarea = el("pack-output-text");
  if (textarea) textarea.value = "";
  show("pack-output", false);
  show("pack-result", false);
  setText("pack-save-note", "");
  show("pack-reveal", false);
  // 지난 보내기가 남으면 *이전* 컨테이너를 새 결과인 줄 알고 폰에 보낸다. 텍스트를 치우는
  // 모든 경로에서 화면 코드와 QR 도 함께 사라지도록 여기 안에 둔다.
  clearPackSend();
  refreshButtons();
}

// ---------------------------------------------------------------- 휴대폰으로 보내기
//
// 결과를 휴대폰으로 옮기는 길은 하나다. **화면 코드(cimbar)를 흘려 보내고, 폰의 Packer 앱이
// 카메라로 받는다.**
//
// 예전에는 크기에 따라 갈래가 셋이었다 — QR 한 장, 조각 QR 128장, LT 스트림 16 MiB. cimbar 는
// 프레임 하나에 7 KB 남짓을 싣고 파운틴 부호라서 순서도 손실도 상관없다. 그래서 셋을 하나로 묶고
// 상한도 128 MiB 로 올렸다. 6 MiB 를 넘는 결과는 Rust 가 묶음(`PKC1` 봉투, `src-tauri/src/cimbar.rs`)
// 으로 나누고, 화면은 묶음을 차례로 보여 준다. 폰은 어느 순서로 받든 모아서 붙인다.
//
// 기본 카메라로 텍스트를 바로 읽는 QR 한 장은 아주 작은 결과에만 보조로 남긴다 (`qr_single`).
//
// 수명
//   탭에 들어옴      cimbar_open — Rust 가 컨테이너를 묶음으로 나눠 붙잡고 계획(묶음 수·크기)을 준다.
//   보내기 시작      송신 워커(`cimbar-send.js`)를 띄우고 묶음을 실어 흘린다.
//   멈추기 / 창 가림  워커는 살려 두고 멈추기만 한다. 다시 누르면 곧바로 잇는다.
//   탭을 떠남        워커를 내리고 cimbar_close. 묶음마다 어디까지 보냈는지는 기억한다.
//   다시 묶음 / 비움  전부 버린다.

/// 고를 수 있는 초당 프레임 수. `index.html` 의 선택지와 같아야 한다.
///
/// 15 가 기본인 이유: libcimbar 의 기본값이고, 폰 웹 디코더가 실측으로 초당 7~12장을 푼다.
/// 그보다 빨리 흘리면 폰이 못 본 프레임이 늘 뿐이고, 늦게 흘리면 빠른 폰이 논다.
const CIMBAR_FPS_CHOICES = [10, 15, 20];
const CIMBAR_FPS_DEFAULT = 15;

/// 자동 넘김(고르는 기능)의 여유. 묶음마다 '다 받는 데 필요한 프레임 수' 의 이만큼 배를 보여 주고
/// 넘어간다.
///
/// PC 는 폰이 어디까지 받았는지 모른다. 그래서 기본은 사람이 넘기는 것이고, 자동은 어림일 뿐이다.
/// 폰이 초당 7장만 풀어도 15 fps 에서 15 / 7 ≈ 2.1배가 들고, 거기에 초점·손 떨림으로 놓치는 몫을
/// 더했다 (예전의 1.5배로는 폰이 다 받기 전에 넘어갔다). 그래도 못 받은 묶음은 다음 바퀴에 이어서
/// 받는다 (아래 `cimbarResume`).
const CIMBAR_DWELL_FACTOR = 3;

/// 단일 QR 그림판의 기준 폭(px). 모듈 수의 정수 배로 이 안에 들어가게 키운다.
const QR_STAGE_PX = 560;

/// 묶음마다 어디까지 보냈는지(프레임 수). 탭을 떠나 워커를 내려도 남는다 — 같은 결과로 돌아오면
/// 폰이 이미 가진 블록을 되풀이하지 않고 그다음부터 잇는다. 결과가 바뀌면 `dest` 가 달라 버린다.
let cimbarResume = { dest: "", pos: [], index: 0, only: null };

/// cimbar 명령은 **한 줄로** 보낸다.
///
/// 열기·닫기가 엇갈리면 Rust 쪽 칸에 엉뚱한 것이 남는다. 예를 들어 탭에 들어왔다 바로 나가면
/// `cimbar_open` 이 끝나기 전에 `cimbar_close` 가 먼저 돌고, 그 뒤에 열기가 끝나 컨테이너를
/// 다시 붙잡는다. 앞의 것이 끝난 뒤에 다음 것을 보내면 그런 순서가 생기지 않는다.
let cimbarQueue = Promise.resolve();

function cimbarCall(name, args) {
  const run = cimbarQueue.then(() => invoke(name, args));
  cimbarQueue = run.catch(() => {});
  return run;
}

function cimbarFps() {
  const value = Number(el("pack-cimbar-fps")?.value);
  return CIMBAR_FPS_CHOICES.includes(value) ? value : CIMBAR_FPS_DEFAULT;
}

/// 자동 넘김이 켜져 있는지. 기본은 꺼짐 — 폰이 다 받았다고 알리면 사람이 넘긴다.
function cimbarAuto() {
  return el("pack-cimbar-auto")?.checked === true;
}

/// 이 묶음을 한 번 찾아갈 때 보여 줄 프레임 수.
function cimbarDwell(segment) {
  return Math.ceil((Number(segment?.frames_needed) || 1) * CIMBAR_DWELL_FACTOR);
}

/// 다시 찾아간 묶음에서 그리지 않고 건너뛸 수 있는 가장 많은 프레임 수. 건너뛰기는 프레임마다
/// 3~5ms 가 든다(실측) — 이만큼이면 10초 안쪽이다.
const CIMBAR_MAX_SKIP = 2000;

/**
 * 다시 찾아간 묶음을 몇 프레임째부터 이을지 접는 주기.
 *
 * libcimbar v0.6.9 의 송신 인코더는 필요한 블록의 **8배**를 낸 뒤 블록 0 부터 다시 낸다(실제 WASM 으로
 * 쟀다 — 필요한 것이 11프레임이면 87프레임째에 돌아온다). 그보다 짧게 접으면 폰이 이미 가진 블록을
 * 되풀이한다. 블록 번호가 16비트라 큰 묶음은 65,536블록(약 5,461프레임)에서 먼저 돌아오는데, 거기까지
 * 건너뛰면 17초쯤 기다려야 해서 그 전에 `CIMBAR_MAX_SKIP` 으로 접는다.
 */
function cimbarWrap(segment) {
  const period = 8 * ((Number(segment?.frames_needed) || 1) - 1);
  return Math.max(1, Math.min(period, CIMBAR_MAX_SKIP));
}

// ------------------------------------------------------------ 코드의 크기
//
// **속도는 여기서 갈린다.** 코드는 1040×1040 그림이고 칸 하나가 9픽셀이다. 창 안의 판(최대 560px)에
// 배율 100% 로 그리면 절반으로 줄어 칸의 무늬가 뭉개진다 — 실제 디코더로 재면 선명하게 찍어도 조각의
// 68%, 초점이 조금만 흐리면 25% 만 읽힌다. 원본 크기로 두면 같은 조건에서 100% 를 읽고, 카메라
// 해상도를 올린 만큼 흐림도 견딘다.

/// 코드 그림의 한 변(px). libcimbar mode B 가 1024 에 여백 16 을 붙인다.
const CIMBAR_CODE_PX = 1040;
/// 화면의 물리 픽셀로 이보다 작으면 느리다고 보고 전체 화면으로 키운다.
const CIMBAR_MIN_PX = 900;
/// 정수배로 맞출 때 지키는 가장 작은 크기(CSS px, 배율이 맞는 모니터에서 약 17cm).
const CIMBAR_MIN_CSS = 640;

/**
 * 판 안의 자리 `room`(CSS px)에 코드를 몇 CSS px 로 그릴지.
 *
 * 물리 픽셀로 원본의 정수배가 되게 맞춘다 — 소수 배율은 칸마다 폭이 달라져 무늬가 흐려진다. 같은
 * 구도로 조금 흐리게 찍으면 원본 크기는 조각의 82~89% 를, 1.25~1.5배는 54~71% 를 읽는다(실측). 다만
 * 고해상도 노트북에서는 원본 크기가 손바닥만 해진다. 그러면 폰을 바짝 대야 해서 초점이 맞지 않으므로,
 * 정수배가 눈에 보이는 크기로 너무 작고 자리도 많이 남으면 자리를 다 쓴다.
 */
function cimbarCodeSize(room, dpr) {
  const px = Math.floor(room * dpr);
  const snapped = Math.floor(px / CIMBAR_CODE_PX) * CIMBAR_CODE_PX;
  const snap = snapped > 0 && (snapped / dpr >= CIMBAR_MIN_CSS || snapped >= px * 0.85);
  return (snap ? snapped : px) / dpr;
}

/// 지금 판에 들어가는 코드의 한 변. 판이 아직 놓이지 않았으면 0.
function cimbarRoom() {
  const stage = el("pack-cimbar-stage");
  if (!stage || !stage.clientWidth || !stage.clientHeight) return 0;
  const pad = 2 * (parseFloat(getComputedStyle(stage).paddingLeft) || 0);
  return Math.max(0, Math.min(stage.clientWidth, stage.clientHeight) - pad);
}

/// 코드가 물리 픽셀로 너무 작은지. 자리를 모르면(0) 작다고 하지 않는다.
function cimbarTooSmall() {
  const dpr = window.devicePixelRatio || 1;
  const room = cimbarRoom();
  return room > 0 && cimbarCodeSize(room, dpr) * dpr < CIMBAR_MIN_PX;
}

/// 판의 크기가 바뀔 때마다(시작, 전체 화면, 창 크기·배율) 코드 크기를 다시 정한다.
function fitCimbar() {
  const room = cimbarRoom();
  if (room > 0) {
    const size = cimbarCodeSize(room, window.devicePixelRatio || 1);
    el("pack-cimbar-stage").style.setProperty("--cimbar-code", `${size}px`);
  }
  show("pack-cimbar-small", Boolean(state.cimbar?.playing) && !state.fullscreen && cimbarTooSmall());
}

/// 지금 돌 묶음 번호(0부터). '남은 묶음만' 목록이 있으면 그것만.
function cimbarOrder(c) {
  if (!c?.plan) return [];
  return c.only ? c.only.map((n) => n - 1) : c.plan.segments.map((_, i) => i);
}

/// "85초" · "7분 30초" · "1시간 4분". 예상치라서 초 단위 아래는 버린다.
function formatDuration(seconds) {
  const s = Math.max(1, Math.ceil(seconds));
  if (s < 60) return `${s}초`;
  if (s < 3600) {
    const m = Math.floor(s / 60);
    const rest = s % 60;
    return rest ? `${m}분 ${rest}초` : `${m}분`;
  }
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m ? `${h}시간 ${m}분` : `${h}시간`;
}

/// 봉투의 앞 40바이트에서 묶음 번호와 컨테이너 지문을 읽는다 (`cimbar.rs` 의 헤더 배치).
function envelopeOf(bytes) {
  // `instanceof ArrayBuffer` 는 쓰지 않는다 — 다른 realm(IPC 경로, 테스트의 jsdom)에서 온 버퍼는
  // 그 검사를 통과하지 못한다. 아래 두 길은 realm 과 상관없이 내부 슬롯으로 판정한다.
  const view = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  if (view.length < 96 || String.fromCharCode(view[0], view[1], view[2], view[3]) !== "PKC1") {
    return null;
  }
  let fingerprint = "";
  for (let i = 32; i < 40; i += 1) fingerprint += view[i].toString(16).padStart(2, "0");
  return { index: view[6] | (view[7] << 8), fingerprint };
}

/// 묶기 결과가 나오면 보내기 패널을 준비한다. 화면 코드는 탭에 들어올 때 연다.
function renderPackSend(result) {
  state.qrSingle = result.qr_single || null;
  state.qrSingleOn = false;
  show("pack-cimbar", Boolean(state.packed));
  renderQrSingle();
  renderCimbar();
}

/// 지난 결과의 보내기를 모두 버린다.
///
/// 남겨 두면 *이전* 컨테이너를 새 결과인 줄 알고 폰으로 보낸다. 텍스트를 치우는 모든 경로
/// (`clearPackOutput`) 에서 이것도 함께 부른다.
function clearPackSend() {
  closeCimbar({ keep: false });
  cimbarResume = { dest: "", pos: [], index: 0, only: null };
  state.qrSingle = null;
  state.qrSingleOn = false;
  const only = el("pack-cimbar-only");
  if (only) only.value = "";
  setText("pack-cimbar-only-note", "");
  show("pack-cimbar", false);
  renderQrSingle();
  renderCimbar();
}

/// 탭에 들어오면 계획을 받아 둔다. 그래야 누르기 전에 몇 묶음이고 얼마나 걸리는지 보인다.
async function openCimbar() {
  if (!state.packed || state.cimbar) return;
  const c = {
    plan: null,
    error: "",
    sender: null,
    offFrame: null,
    starting: false,
    playing: false,
    loading: false,
    /// 지금 워커에 실려 있는 묶음 (없으면 -1).
    loaded: -1,
    /// 늦게 끝난 묶음 싣기를 알아보는 번호.
    ticket: 0,
    index: 0,
    /// 이번 방문에서 보여 준 프레임 수. 자동 넘김이 이것을 센다.
    visit: 0,
    /// 묶음마다 지금까지 보여 준 프레임 수.
    pos: [],
    /// '남은 묶음만' 목록 (1부터). 없으면 null.
    only: null,
    /// 사람이 전체 화면에서 나왔다. 이 탭에 머무는 동안은 다시 키우지 않는다.
    windowed: false,
  };
  state.cimbar = c;
  const dest = state.packed.dest;
  renderCimbar();
  try {
    const plan = await cimbarCall("cimbar_open");
    if (state.cimbar !== c) return;
    c.plan = plan;
    const count = plan.segments.length;
    const resume =
      cimbarResume.dest === dest && cimbarResume.pos.length === count ? cimbarResume : null;
    c.pos = resume ? resume.pos.slice() : plan.segments.map(() => 0);
    c.index = resume ? Math.min(resume.index, count - 1) : 0;
    c.only = resume ? resume.only : null;
  } catch (err) {
    if (state.cimbar !== c) return;
    c.error = errorText(err);
  }
  renderCimbar();
}

/**
 * 보내기를 닫는다. 워커(WASM 힙 128 MiB)를 내리고 Rust 가 붙잡은 컨테이너도 놓게 한다.
 *
 * `keep` 이면 묶음마다 어디까지 보냈는지를 남겨, 같은 결과로 돌아왔을 때 거기서 잇는다.
 */
function closeCimbar({ keep = true } = {}) {
  const c = state.cimbar;
  if (!c) return;
  if (keep && c.plan && state.packed) {
    cimbarResume = {
      dest: state.packed.dest,
      pos: c.pos.slice(),
      index: c.index,
      only: c.only,
    };
  }
  state.cimbar = null;
  c.playing = false;
  if (c.offFrame) c.offFrame();
  if (c.sender) c.sender.dispose();
  cimbarCall("cimbar_close").catch(() => {});
  void setCimbarFullscreen(false);
  renderCimbar();
}

/// 보내기 시작(또는 멈춘 자리에서 잇기).
async function startCimbar() {
  const c = state.cimbar;
  if (!c || !c.plan || c.error || c.playing || c.starting) return;
  if (state.qrSingleOn) setQrSingle(false);

  if (!c.sender) {
    const factory = window.PackerCimbarSender;
    const stage = el("pack-cimbar-stage");
    if (!factory || !stage) {
      c.error = "이 화면에서는 화면 코드를 그릴 수 없습니다. '텍스트로 보기' 탭에서 파일로 저장해 옮겨 주세요.";
      renderCimbar();
      return;
    }
    c.starting = true;
    renderCimbar();
    const sender = factory.create(stage);
    c.sender = sender;
    c.offFrame = sender.onFrame(() => onCimbarFrame(c));
    try {
      await sender.ready;
    } catch (err) {
      if (state.cimbar !== c) return;
      if (c.offFrame) c.offFrame();
      sender.dispose();
      c.sender = null;
      c.offFrame = null;
      c.starting = false;
      // WebView2 에서 WebGL 이 꺼져 있으면(원격 데스크톱, 오래된 그래픽 드라이버) 여기로 온다.
      c.error =
        `이 PC 에서는 화면 코드를 그릴 수 없습니다 (${errorText(err)}).\n` +
        `'텍스트로 보기' 탭에서 파일로 저장해 옮겨 주세요.`;
      renderCimbar();
      return;
    }
    if (state.cimbar !== c) return;
    c.starting = false;
  }

  c.playing = true;
  // 창 안의 코드가 작으면 몇 배 느려진다. 누르라고 적어 두는 것으로는 모르고 지나가므로 바로 키운다.
  if (!state.fullscreen && !c.windowed && cimbarTooSmall()) void setCimbarFullscreen(true);
  // 결과 패널은 묶기 화면의 맨 아래라서 코드 판이 창 밖에 있기 쉽다. 폰을 들이대기 전에 보이게 한다.
  el("pack-cimbar-stage")?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  const order = cimbarOrder(c);
  const index = order.includes(c.index) ? c.index : order[0];
  // 이제 누를 것은 '다음 묶음' 이다. 초점을 옮겨 두면 폰을 든 채 스페이스나 엔터만 쳐도 넘어간다 —
  // 그대로 두면 스페이스가 '멈추기' 를 누른다.
  if (order.length > 1 && !cimbarAuto()) el("pack-cimbar-next")?.focus({ preventScroll: true });
  if (c.loaded === index && !c.loading) {
    c.sender.play(cimbarFps());
    renderCimbar();
  } else {
    await showSegment(c, index);
  }
}

/// 멈춘다. 워커와 실어 둔 묶음은 그대로 둔다 — 다시 누르면 곧바로 잇는다.
function pauseCimbar() {
  const c = state.cimbar;
  if (!c || !c.playing) return;
  c.playing = false;
  if (c.sender) c.sender.pause();
  renderCimbar();
}

/**
 * 묶음 하나를 실어 보여 준다.
 *
 * 받아 온 봉투가 지금 계획과 같은 컨테이너인지 확인한다. 명령을 한 줄로 보내니 엇갈릴 일은
 * 없지만, 엇갈렸을 때의 대가가 크다 — 지난 결과를 새 결과인 줄 알고 폰에 보낸다.
 */
async function showSegment(c, index) {
  const segment = c.plan.segments[index];
  if (!segment) return;
  c.index = index;
  c.visit = 0;
  c.loading = true;
  c.loaded = -1;
  const ticket = ++c.ticket;
  if (c.sender) c.sender.pause();
  renderCimbar();
  try {
    const bytes = await cimbarCall("cimbar_segment", { index });
    if (state.cimbar !== c || ticket !== c.ticket) return;
    const envelope = envelopeOf(bytes);
    if (!envelope || envelope.index !== index || envelope.fingerprint !== c.plan.fingerprint) {
      throw "보내려던 결과가 바뀌었습니다. 다른 탭에 다녀온 뒤 다시 열어 주세요.";
    }
    await c.sender.load(bytes, {
      name: segment.name,
      encodeId: segment.encode_id,
      skip: c.pos[index] % cimbarWrap(segment),
    });
    if (state.cimbar !== c || ticket !== c.ticket) return;
    c.loading = false;
    c.loaded = index;
    if (c.playing) c.sender.play(cimbarFps());
  } catch (err) {
    if (state.cimbar !== c || ticket !== c.ticket) return;
    c.loading = false;
    c.playing = false;
    if (c.sender) c.sender.pause();
    c.error = errorText(err);
  }
  renderCimbar();
}

/// 워커가 프레임 하나를 그릴 때마다.
function onCimbarFrame(c) {
  // 멈춘 뒤나 다음 묶음을 싣는 사이에 도착한 것은 지난 묶음의 몫이다.
  if (state.cimbar !== c || !c.playing || c.loading) return;
  c.visit += 1;
  c.pos[c.index] += 1;
  if (
    cimbarAuto() &&
    cimbarOrder(c).length > 1 &&
    c.visit >= cimbarDwell(c.plan.segments[c.index])
  ) {
    void stepCimbar(1);
    return;
  }
  renderCimbarProgress();
}

/// 이전·다음 묶음. 목록의 끝에서는 처음으로 돌아간다 — 다 받을 때까지 도는 것이 기본이다.
async function stepCimbar(delta) {
  const c = state.cimbar;
  const order = cimbarOrder(c);
  if (order.length === 0) return;
  const at = order.indexOf(c.index);
  let next;
  if (at === -1) {
    // 목록 밖에 서 있으면 목록 안의 가장 가까운 쪽으로 들어간다.
    next = delta > 0 ? (order.find((i) => i > c.index) ?? order[0]) : order[0];
  } else {
    next = order[(at + delta + order.length) % order.length];
  }
  if (c.sender && (c.playing || c.loaded !== -1)) {
    await showSegment(c, next);
  } else {
    // 아직 시작하지 않았다. 시작하면 이 묶음부터 보낸다.
    c.index = next;
    renderCimbar();
  }
}

/**
 * 흘려 보내는 동안 ← → 로 묶음을 넘긴다. 폰을 들고 있는 손으로는 마우스를 겨냥하기 어렵다.
 *
 * 글자를 치거나 목록을 고르는 중이면 그쪽의 화살표다. 길게 눌러 반복되는 것은 버린다 — 묶음 여러
 * 개를 지나쳐 버린다.
 */
function onCimbarKey(event) {
  const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  if (delta === 0 || event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
  const c = state.cimbar;
  if (!c?.playing || cimbarOrder(c).length <= 1) return;
  if (event.target?.matches?.("input:not([type=checkbox]), select, textarea")) return;
  event.preventDefault();
  void stepCimbar(delta);
}

// ------------------------------------------------------------ 남은 묶음만 보내기
//
// 폰은 어느 묶음이 남았는지 알고 화면에 적는다 (`남은 묶음 2, 5~7`). 그 글자를 그대로 옮겨 치면
// 그 묶음들만 돌게 하는 것이 가장 짧은 길이다 — 한 바퀴를 통째로 다시 돌지 않아도 된다.
//
// 표기는 폰이 쓰는 것과 맞춰 두었다 — `~` 범위, 쉼표 구분. 손이 먼저 가는 `-` 도 받는다.

/// 번호 하나 또는 범위. 범위를 먼저 시도해야 "12~15" 가 12 와 15 로 흩어지지 않는다.
const PAGE_TOKEN = /(\d+)\s*[-~]\s*(\d+)|(\d+)/g;

/**
 * "3, 7, 12~15" → `{ pages: [3, 7, 12, 13, 14, 15], dropped, junk }`.
 *
 * `dropped` 는 1~total 밖의 번호가 있었는지, `junk` 는 숫자로 읽을 수 없는 글자가 남았는지다.
 * 둘 다 **거절이 아니라 안내의 근거**다 — 읽어낸 번호가 하나라도 있으면 그것들로 진행한다.
 */
function parsePageList(text, total) {
  const pages = [];
  const seen = new Set();
  let dropped = false;

  const rest = String(text ?? "")
    .replace(/[–—]/g, "-")
    .replace(PAGE_TOKEN, (match, from, to, one) => {
      const start = Number(from ?? one);
      const end = Number(to ?? one);
      const low = Math.min(start, end);
      const high = Math.max(start, end);
      if (low < 1 || high > total) dropped = true;
      // 도는 횟수는 total 을 넘지 않는다 — "1~99999" 를 적어도 여기서 멈춘다.
      for (let page = Math.max(low, 1); page <= Math.min(high, total); page += 1) {
        if (seen.has(page)) continue;
        seen.add(page);
        pages.push(page);
      }
      return "";
    });

  pages.sort((a, b) => a - b);
  return { pages, dropped, junk: /\S/.test(rest.replace(/[,.;:·]/g, "")) };
}

/// 번호 목록을 폰과 같은 표기로 되돌린다: [1, 2, 3, 7] → "1~3, 7".
function summarizePages(pages) {
  const runs = [];
  for (const page of pages) {
    const last = runs[runs.length - 1];
    if (last && page === last[1] + 1) last[1] = page;
    else runs.push([page, page]);
  }
  return runs.map(([from, to]) => (from === to ? String(from) : `${from}~${to}`)).join(", ");
}

/// 폰이 알려 준 "남은 묶음 2, 5~7" 을 그대로 받아 그 묶음들만 돈다.
function applyCimbarOnly() {
  const c = state.cimbar;
  if (!c?.plan) return;
  const total = c.plan.segments.length;
  const { pages, dropped, junk } = parsePageList(el("pack-cimbar-only")?.value, total);
  if (pages.length === 0) {
    setText(
      "pack-cimbar-only-note",
      `보낼 묶음 번호를 1~${total} 사이로 적어 주세요 (예: 2, 5~7).`,
    );
    return;
  }
  c.only = pages.length === total ? null : pages;
  let note = c.only
    ? `묶음 ${summarizePages(pages)} 만 돌아가며 보냅니다.`
    : "모든 묶음을 돌아가며 보냅니다.";
  if (dropped) note += ` 1~${total} 밖의 번호는 뺐습니다.`;
  if (junk) note += " 숫자가 아닌 글자는 건너뛰었습니다.";
  setText("pack-cimbar-only-note", note);
  if (!cimbarOrder(c).includes(c.index)) void stepCimbar(1);
  else renderCimbar();
}

function clearCimbarOnly() {
  const c = state.cimbar;
  if (c) c.only = null;
  const only = el("pack-cimbar-only");
  if (only) only.value = "";
  setText("pack-cimbar-only-note", "");
  renderCimbar();
}

/**
 * 전체 화면. 창을 모니터 가득 키우고(`setFullscreen`) 코드만 남긴다.
 *
 * 코드가 클수록 폰 카메라가 칸 하나를 더 많은 픽셀로 본다 — 멀리서도, 흔들려도 읽힌다.
 * Tauri 창 API 가 없거나 거절해도 CSS 만으로 창 안을 채운다.
 */
async function setCimbarFullscreen(on) {
  const next = Boolean(on) && Boolean(state.cimbar?.plan);
  if (state.fullscreen === next) return;
  state.fullscreen = next;
  const section = el("pack-cimbar");
  if (section) section.dataset.fullscreen = String(next);
  setText("pack-cimbar-fullscreen", next ? "전체 화면 끝내기 (Esc)" : "전체 화면");
  try {
    await window.__TAURI__.window?.getCurrentWindow?.().setFullscreen(next);
  } catch {
    // 권한이 없거나 플랫폼이 거절했다. CSS 로 창 안을 채운 것으로 충분하다.
  }
  fitCimbar();
}

/// 사람이 전체 화면을 켜거나 껐다. 끈 것은 기억해서 다시 시작할 때 또 키우지 않는다.
function toggleCimbarFullscreen(on) {
  if (state.cimbar) state.cimbar.windowed = !on;
  void setCimbarFullscreen(on);
}

/// 기본 카메라용 QR 한 장을 보거나 감춘다. 보는 동안 화면 코드는 멈춘다 — 두 그림이 한
/// 화면에 서 있으면 폰이 엉뚱한 쪽을 잡는다.
function setQrSingle(on) {
  state.qrSingleOn = Boolean(on) && Boolean(state.qrSingle);
  if (state.qrSingleOn) {
    pauseCimbar();
    void setCimbarFullscreen(false);
  }
  renderQrSingle();
  renderCimbar();
}

function renderQrSingle() {
  const qr = state.qrSingle;
  const on = Boolean(qr) && state.qrSingleOn;
  show("pack-qr-single", Boolean(qr));
  const toggle = el("pack-qr-single-toggle");
  if (toggle) toggle.checked = on;

  const image = el("pack-qr-image");
  if (image) {
    if (on) {
      image.src = `data:image/png;base64,${qr.png_base64}`;
      // PNG 은 1모듈 = 1픽셀이다. 정수 배율로만 키운다 — 배율에 소수점이 붙으면 모듈 폭이
      // 3px/4px 로 들쭉날쭉해져 초점이 맞아도 인식되지 않는다. 모듈당 3px 이 하한이다.
      const modules = Number(qr.png_modules) || 0;
      if (modules > 0) {
        image.style.width = `${modules * Math.max(3, Math.min(10, Math.floor(QR_STAGE_PX / modules)))}px`;
      } else {
        image.style.removeProperty("width");
      }
    } else {
      // `src = ""` 는 문서 URL 을 다시 요청한다. 반드시 속성 자체를 지운다.
      image.removeAttribute("src");
      image.style.removeProperty("width");
    }
  }
  show("pack-qr-frame", on);
  setText(
    "pack-qr-note",
    on
      ? `텍스트 ${qrBytes(qr.text_bytes)} · 휴대폰 기본 카메라로 비추면 묶은 텍스트가 그대로 ` +
          `보입니다. 거기서 복사해 풀기 탭에 붙여넣으면 그대로 풀립니다.`
      : "",
  );
}

/// 결과와 넘기는 방식으로만 정하는 안내. 묶음을 넘길 때는 건드리지 않는다 — 읽는 도중에 문장이 바뀌면
/// 읽던 자리를 잃는다.
function cimbarNote(c) {
  if (!c) return "";
  if (c.error) return c.error;
  const plan = c.plan;
  if (!plan) return "화면 코드를 준비하고 있습니다…";
  const count = plan.segments.length;
  const size = formatBytes(Number(plan.total_bytes) || 0);
  if (count <= 1) {
    return (
      `${size} · 휴대폰의 Packer 앱에서 '화면 코드 받기' 를 누르고 이 코드를 비추세요.\n` +
      `코드가 휴대폰 화면 가득 들어오게 맞추고, 다 받았다고 알려 줄 때까지 그대로 두면 됩니다.`
    );
  }
  const head = `${size} · 한 번에 보내기에는 커서 ${count}개 묶음으로 나눠 보냅니다.\n`;
  if (!cimbarAuto()) {
    return (
      head +
      `휴대폰이 진동하며 '묶음 완료' 를 띄우면 '다음 묶음' 을 누르세요 (→ 키나 스페이스도 됩니다). ` +
      `그때까지는 같은 묶음을 계속 보여 줍니다. 순서는 상관없고, 휴대폰에 남은 묶음 번호가 뜨면 아래 ` +
      `칸에 그대로 넣어 그 묶음만 보낼 수 있습니다.`
    );
  }
  const per = formatDuration(cimbarDwell(plan.segments[0]) / cimbarFps());
  return (
    head +
    `묶음마다 약 ${per}씩 보여 주고 스스로 넘어갑니다. 순서는 상관없고, 휴대폰은 다 받은 ` +
    `묶음을 건너뜁니다. 휴대폰에 남은 묶음 번호가 뜨면 아래 칸에 그대로 넣어 그 묶음만 보낼 수 있습니다.`
  );
}

/// 속도 옆에 적는 예상 시간. 폰이 프레임을 놓치지 않을 때의 값이다.
function cimbarEta(c) {
  if (!c?.plan || c.error) return "";
  const fps = cimbarFps();
  const segments = c.plan.segments;
  if (segments.length <= 1) {
    return `빠르면 약 ${formatDuration((Number(segments[0]?.frames_needed) || 1) / fps)}`;
  }
  if (!cimbarAuto()) {
    const least = cimbarOrder(c).reduce((n, i) => n + (Number(segments[i].frames_needed) || 1), 0);
    return `모두 빠르면 약 ${formatDuration(least / fps)}`;
  }
  const frames = cimbarOrder(c).reduce((n, i) => n + cimbarDwell(segments[i]), 0);
  return `한 바퀴 약 ${formatDuration(frames / fps)}`;
}

/// 프레임마다 바뀌는 진행 줄.
function renderCimbarProgress() {
  const c = state.cimbar;
  let text = "";
  if (c?.plan && !c.error) {
    const count = c.plan.segments.length;
    const which = count > 1 ? `묶음 ${c.index + 1}/${count} ` : "";
    if (c.starting) {
      text = "화면 코드를 띄우는 중…";
    } else if (c.loading) {
      text =
        `${which}준비 중…` + (c.pos[c.index] > 0 ? " 지난번에 멈춘 자리부터 잇습니다." : "");
    } else if (c.playing) {
      if (count > 1 && cimbarAuto()) {
        const dwell = cimbarDwell(c.plan.segments[c.index]);
        const left = Math.max(0, dwell - c.visit) / cimbarFps();
        text = `${which}보내는 중 · 다음 묶음까지 ${formatDuration(left)}`;
      } else if (cimbarOrder(c).length > 1) {
        text = `${which}보내는 중 · 휴대폰이 다 받았다고 알리면 '다음 묶음'(→)을 누르세요`;
      } else {
        text = `${which}보내는 중 · ${c.pos[c.index].toLocaleString("ko-KR")}번째 프레임`;
      }
    } else if (c.pos.some((p) => p > 0)) {
      text = "멈췄습니다. '이어 보내기' 를 누르면 그 자리부터 잇습니다.";
    }
  }
  setText("pack-cimbar-status", text);
}

function renderCimbar() {
  const c = state.cimbar;
  const plan = c?.plan || null;
  const count = plan ? plan.segments.length : 0;
  const section = el("pack-cimbar");
  if (section) {
    section.dataset.state = !c
      ? ""
      : c.error
        ? "error"
        : !plan
          ? "opening"
          : c.playing
            ? "playing"
            : "ready";
  }

  const qrOn = state.qrSingleOn;
  show("pack-cimbar-stage", !qrOn && !c?.error);
  show("pack-cimbar-placeholder", !c?.sender);
  show("pack-cimbar-nav", count > 1 && !qrOn && !c?.error);
  show("pack-cimbar-only-row", count > 1 && !qrOn && !c?.error);
  show("pack-cimbar-only-clear", Boolean(c?.only));

  const start = el("pack-cimbar-start");
  if (start) {
    start.textContent = c?.playing
      ? "멈추기"
      : c?.pos.some((p) => p > 0)
        ? "이어 보내기"
        : "보내기 시작";
    start.setAttribute("aria-pressed", c?.playing ? "true" : "false");
  }

  let index = "";
  if (count > 1) {
    index = `묶음 ${c.index + 1} / ${count}`;
    if (c.only) {
      const at = c.only.indexOf(c.index + 1);
      index += at === -1 ? " · 목록 밖" : ` · 남은 묶음 ${at + 1}/${c.only.length}`;
    }
  }
  setText("pack-cimbar-index", index);
  setText("pack-cimbar-note", cimbarNote(c));
  setText("pack-cimbar-eta", cimbarEta(c));
  renderCimbarProgress();
  fitCimbar();
  refreshButtons();
}

/**
 * 묶는다. **저장 위치는 묻지 않는다.**
 *
 * 예전에는 여기서 먼저 `pick_save_path` 를 띄웠다. 그러면 사람은 결과가 얼마나 큰지도, 화면으로
 * 보낼 수 있는 크기인지도 모르는 채로 파일 자리를 정해야 한다 — 휴대폰에 비추고 말 것이었다면
 * 그 파일은 애초에 만들 필요가 없었다. 그래서 결과는 임시 폴더에 앉히고(Rust 의 `PackedSlot`),
 * 텍스트로 부칠지 휴대폰에 비출지 고른 뒤에 '파일로 저장' 이 옮겨 적는다.
 */
async function doPack() {
  const key = el("pack-key")?.value || "";
  if (!key) return setStatus("pack", "암호화 키를 입력해 주세요.", "error");
  if (!hasSomethingToPack()) {
    return setStatus(
      "pack",
      state.inputMode === "text"
        ? "묶을 텍스트를 먼저 적어 주세요."
        : "묶을 파일을 먼저 추가해 주세요.",
      "error",
    );
  }

  const packingText = state.inputMode === "text";
  clearStatus("pack");
  clearPackOutput();
  resetProgress("pack");
  setBusy(true);
  try {
    const suggestedName = suggestContainerName();
    const result = packingText
      ? await invoke("pack_text", {
          text: packTextValue(),
          name: (el("pack-text-name")?.value || "").trim() || null,
          passphrase: key,
          dest: null,
          suggestedName,
        })
      : await invoke("pack", {
          paths: state.items.map((i) => i.path),
          passphrase: key,
          dest: null,
          suggestedName,
        });

    // 성공한 키만 이어 준다. 실패한 키를 풀기 탭에 흘려 보내면 혼란만 준다.
    session.key = key;
    applySessionKey();
    renderPackOutput(result);
    renderPackSend(result);

    const saved =
      result.original_bytes > 0
        ? Math.max(0, Math.round((1 - result.container_bytes / result.original_bytes) * 100))
        : 0;
    let message =
      `파일 ${result.file_count}개를 텍스트로 묶었습니다. ` +
      `${formatBytes(result.original_bytes)} → ${formatBytes(result.container_bytes)} (${saved}% 절약)`;
    if (result.changed.length > 0) {
      message += `\n묶는 도중 크기가 변한 파일 ${result.changed.length}개: ${result.changed.slice(0, 3).join(", ")}`;
    }
    if (result.skipped.length > 0) {
      message += `\n담지 못한 항목 ${result.skipped.length}개: ${result.skipped.slice(0, 3).join(", ")}`;
    }
    message += "\n같은 키가 풀기 탭에 채워졌습니다.";
    setStatus("pack", message, result.changed.length || result.skipped.length ? "warn" : "ok");
  } catch (err) {
    setStatus("pack", errorText(err), "error");
  } finally {
    setBusy(false);
    resetProgress("pack");
  }
}

/**
 * 임시 폴더에 앉아 있는 결과를 사람이 정한 자리로 옮겨 적는다.
 *
 * 경로를 Rust 로 넘기지 않는다 — `save_container` 는 자기가 붙잡고 있는 결과 하나만 복사한다.
 * 옮긴 뒤에도 임시 파일은 그대로 둔다: 휴대폰으로 보내기가 그 파일을 다시 읽을 수 있고, 어차피
 * 다음 묶기에서 지워진다.
 */
async function saveContainer() {
  if (!state.packed) return;

  const dest = await invoke("pick_save_path", {
    suggestedName: suggestContainerName(),
    start: recall(REMEMBERED.saveDir) || null,
  });
  if (!dest) return; // 사용자가 취소했다.

  setBusy(true);
  try {
    const bytes = await invoke("save_container", { dest });
    state.packed.savedPath = dest;
    remember(REMEMBERED.saveDir, parentDir(dest));
    setText("pack-save-note", `${dest} 에 ${formatBytes(bytes)}로 저장했습니다.`);
    offerReveal("pack", dest);
  } catch (err) {
    setText("pack-save-note", "");
    setStatus("pack", errorText(err), "error");
  } finally {
    setBusy(false);
  }
}

async function copyPackOutput() {
  if (!state.packed) return;
  try {
    // 본문이 IPC 를 한 번 더 건너지 않도록 Rust 가 파일에서 직접 읽어 올린다.
    const bytes = await invoke("copy_container_to_clipboard", { path: state.packed.dest });
    setStatus("pack", `텍스트 ${formatBytes(bytes)}를 클립보드에 복사했습니다.`, "ok");
  } catch (err) {
    setStatus("pack", errorText(err), "error");
  }
}

// ---------------------------------------------------------------- 동작: 풀기

async function chooseDest() {
  const picked = await invoke("pick_dest_dir", {
    start: el("unpack-dest")?.value || recall(REMEMBERED.destDir) || null,
  });
  if (!picked) return null;
  const field = el("unpack-dest");
  if (field) field.value = picked;
  remember(REMEMBERED.destDir, picked);
  clearStatus("unpack");
  refreshButtons();
  return picked;
}

async function doUnpack() {
  const { source } = state;
  if (!source) {
    return setStatus("unpack", "풀어낼 파일을 고르거나 텍스트를 붙여넣어 주세요.", "error");
  }

  const key = el("unpack-key")?.value || "";
  if (!key) return setStatus("unpack", "암호화 키를 입력해 주세요.", "error");

  // 매번 어디에 풀지 정하게 한다. 비어 있으면 바로 폴더 선택을 띄운다.
  let dest = el("unpack-dest")?.value || "";
  if (!dest) {
    dest = await chooseDest();
    if (!dest) return;
  }

  clearStatus("unpack");
  resetProgress("unpack");
  setBusy(true);
  try {
    const result =
      source.kind === "text"
        ? await invoke("unpack_text", { text: source.text, passphrase: key, dest })
        : await invoke("unpack", { container: source.info.path, passphrase: key, dest });

    remember(REMEMBERED.destDir, result.dest);

    let message = `파일 ${result.file_count}개(${formatBytes(result.total_bytes)})를 풀었습니다.`;
    if (result.renamed.length > 0) {
      message += `\n같은 이름이 있어 번호를 붙인 항목: ${result.renamed.join(", ")}`;
    }
    if (result.skipped.length > 0) {
      message += `\n안전하지 않은 경로여서 건너뛴 항목 ${result.skipped.length}개: ${result.skipped.slice(0, 3).join(", ")}`;
    }
    if (result.hash_mismatch.length > 0) {
      message += `\n내용이 검증과 다른 파일 ${result.hash_mismatch.length}개: ${result.hash_mismatch.slice(0, 3).join(", ")}`;
    }
    const noisy =
      result.skipped.length || result.hash_mismatch.length || result.renamed.length;
    setStatus("unpack", message, noisy ? "warn" : "ok");
    offerReveal("unpack", result.dest);
  } catch (err) {
    setStatus("unpack", errorText(err), "error");
  } finally {
    setBusy(false);
    resetProgress("unpack");
  }
}

function offerReveal(tab, path) {
  const button = el(`${tab}-reveal`);
  if (!button) return;
  button.hidden = false;
  button.onclick = () => invoke("reveal", { path }).catch(() => {});
}

// ---------------------------------------------------------------- 드래그 앤 드롭

function highlight(on) {
  const zone = el(`${state.activeTab}-dropzone`);
  if (zone) zone.classList.toggle("is-dragover", on);
}

async function wireDragDrop() {
  // ⚠️ tauri.conf.json 의 `dragDropEnabled: true` 때문에 윈도우에서는 HTML5 `drop` 이벤트가
  // 웹뷰에 오지 않는다. 온다 해도 브라우저 이벤트는 절대 경로를 주지 않으므로 쓸 수 없다.
  // 반드시 Tauri 의 드래그 이벤트로 받아야 한다.
  await getCurrentWebview().onDragDropEvent((event) => {
    const payload = event.payload || {};
    if (payload.type === "enter" || payload.type === "over") return highlight(true);
    if (payload.type === "leave") return highlight(false);
    if (payload.type !== "drop") return;

    highlight(false);
    if (state.busy) return;

    const paths = payload.paths || [];
    if (paths.length === 0) return;

    if (state.activeTab === "unpack") {
      // 풀기는 컨테이너 하나만 다룬다.
      selectContainerFile(paths[0]);
    } else {
      addPaths(paths);
    }
  });

  // 웹뷰가 파일을 직접 열어 버리지 않도록 하는 안전망.
  for (const type of ["dragover", "drop", "dragenter"]) {
    window.addEventListener(type, (e) => e.preventDefault());
  }
}

// ---------------------------------------------------------------- 시작

function wireEvents() {
  for (const button of all("tab")) {
    button.addEventListener("click", () => setTab(button.dataset.tab));
  }

  el("pack-clear")?.addEventListener("click", () => {
    // 파일 목록만 비운다. 텍스트 입력 모드의 글은 다른 자리에 있고, 여기서 함께 지우면
    // 보이지도 않는 것이 사라진다.
    state.items = [];
    clearStatus("pack");
    clearPackOutput();
    renderList();
    refreshButtons();
  });

  for (const button of all("pack-input-tab")) {
    button.addEventListener("click", () => setInputMode(button.dataset.input));
  }
  for (const button of all("pack-result-tab")) {
    button.addEventListener("click", () => setResultTab(button.dataset.result));
  }
  el("pack-save")?.addEventListener("click", saveContainer);
  el("pack-text")?.addEventListener("input", () => {
    renderPackTextCount();
    clearErrorStatus("pack");
    refreshButtons();
  });
  el("pack-text-name")?.addEventListener("input", refreshButtons);

  el("pack-add-files")?.addEventListener("click", async () => {
    addPaths(await invoke("pick_files_to_pack"));
  });
  el("pack-add-folders")?.addEventListener("click", async () => {
    addPaths(await invoke("pick_folders_to_pack"));
  });
  el("pack-submit")?.addEventListener("click", doPack);
  el("pack-output-copy")?.addEventListener("click", copyPackOutput);
  el("pack-cimbar-start")?.addEventListener("click", () =>
    state.cimbar?.playing ? pauseCimbar() : void startCimbar(),
  );
  el("pack-cimbar-prev")?.addEventListener("click", () => void stepCimbar(-1));
  el("pack-cimbar-next")?.addEventListener("click", () => void stepCimbar(1));
  // 속도는 흘려 보내는 중에 바꿔도 다음 프레임부터 바로 먹는다 (워커가 간격만 바꾼다).
  el("pack-cimbar-fps")?.addEventListener("change", () => {
    const c = state.cimbar;
    if (c?.playing && !c.loading && c.sender) c.sender.play(cimbarFps());
    renderCimbar();
  });
  el("pack-cimbar-auto")?.addEventListener("change", renderCimbar);
  el("pack-cimbar-fullscreen")?.addEventListener("click", () =>
    toggleCimbarFullscreen(!state.fullscreen),
  );
  // 전체 화면에서는 Esc 로 나온다. 창 API 의 전체 화면은 브라우저의 것과 달리 Esc 를 스스로
  // 받지 않는다.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !state.fullscreen) return;
    event.preventDefault();
    toggleCimbarFullscreen(false);
  });
  // 창 크기와 배율(다른 모니터로 옮김)이 바뀌면 `resize` 가 온다. 전체 화면도 창이 다 커진 뒤에 온다.
  window.addEventListener("resize", fitCimbar);
  document.addEventListener("keydown", onCimbarKey);
  el("pack-cimbar-only-go")?.addEventListener("click", applyCimbarOnly);
  el("pack-cimbar-only-clear")?.addEventListener("click", clearCimbarOnly);
  // 번호를 치고 엔터를 누르는 것이 가장 자연스럽다. 폼이 아니라서 직접 받는다.
  el("pack-cimbar-only")?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    applyCimbarOnly();
  });
  el("pack-qr-single-toggle")?.addEventListener("change", (event) =>
    setQrSingle(Boolean(event.target?.checked)),
  );
  // 창이 가려지면 멈춘다. 안 보이는 화면에서 묶음이 넘어가면 폰은 그 묶음들을 못 본다.
  // 닫지는 않는다 — 잠깐 다른 창을 본 것이면 돌아와 한 번 눌러 곧바로 잇는 편이 낫다.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) pauseCimbar();
  });

  el("unpack-pick")?.addEventListener("click", async () => {
    const picked = await invoke("pick_container");
    if (picked) selectContainerFile(picked);
  });

  const pasted = el("unpack-text");
  if (pasted) {
    // 큰 텍스트를 붙여넣으면 input 이 한 번에 오지만, 손으로 고칠 때는 계속 온다.
    // 확인 요청을 매 글자마다 보내지 않도록 잠깐 모아서 보낸다.
    let timer = null;
    pasted.addEventListener("input", () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => selectContainerText(pasted.value), 250);
    });
  }
  el("unpack-text-clear")?.addEventListener("click", () => {
    if (pasted) pasted.value = "";
    state.source = null;
    clearStatus("unpack");
    renderSource();
  });

  el("unpack-dest-pick")?.addEventListener("click", chooseDest);
  el("unpack-dest")?.addEventListener("input", refreshButtons);
  el("unpack-submit")?.addEventListener("click", doUnpack);

  wireKeyField("pack");
  wireKeyField("unpack");

  // 폼 안에 있어도 엔터로 페이지가 새로고침되지 않게 한다.
  for (const form of document.querySelectorAll("form")) {
    form.addEventListener("submit", (e) => e.preventDefault());
  }
}

async function main() {
  wireEvents();
  setTab("pack");

  // 지난번에 쓴 폴더를 기본값으로 채운다 (경로만, 키는 절대 아니다).
  const destField = el("unpack-dest");
  const lastDest = recall(REMEMBERED.destDir);
  if (destField && lastDest) destField.value = lastDest;

  renderList();
  renderSource();
  // 마크업의 기본값을 그대로 따른다. 어느 탭이 처음 열려 있는지는 화면이 정하고, 상태는
  // 거기에 맞춰 선다.
  setInputMode(state.inputMode);
  setResultTab(state.resultTab);
  renderPackTextCount();
  clearPackOutput();
  resetProgress("pack");
  resetProgress("unpack");
  show("unpack-key-hint", false);
  clearStatus("pack");
  clearStatus("unpack");
  refreshButtons();

  await listen("pack-progress", (e) => renderProgress("pack", e.payload));
  await listen("unpack-progress", (e) => renderProgress("unpack", e.payload));
  await wireDragDrop();
}

// 정확히 한 번만 시작한다.
//
// `once: true` 가 중요하다. 배선이 두 번 돌면 '보기' 토글처럼 상태를 뒤집는 핸들러가 두 번
// 불려서 아무 일도 안 한 것처럼 보인다. readyState 검사는 스크립트가 늦게 실행돼 이미
// DOMContentLoaded 가 지나간 경우에도 앱이 뜨게 해 준다.
if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", main, { once: true });
} else {
  main();
}
