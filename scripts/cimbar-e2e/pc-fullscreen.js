// PC 보내기 화면의 코드 크기 — 실제 `src/index.html` 과 실제 송신 워커를 띄우고, '보내기 시작' 뒤에
// 코드가 모니터의 **물리 픽셀로 몇 px** 인지 잰다.
//
// 속도는 여기서 갈린다(README 의 '코드의 크기'). jsdom 은 배치를 계산하지 않으므로 이것은 진짜
// 브라우저에서만 볼 수 있다. 브라우저 창은 처음부터 모니터 크기로 띄워 두고, Tauri 의
// `setFullscreen` 은 부른 값만 적는다.

/** 페이지가 뜨기 전에. Tauri 를 가짜로 바꾼다. */
export function installTauri({ segments }) {
  const fingerprint = "0123456789abcdef";
  const bytes = 300_000;
  window.__pc = { fullscreen: [] };
  const handlers = {
    inspect_paths: ({ paths }) => paths.map((path) => ({ path, name: "a.txt", kind: "file", size: 10, file_count: 1 })),
    pack: () => ({
      dest: "C:\\temp\\a.txt", container_bytes: bytes, original_bytes: bytes, file_count: 1, dir_count: 0, changed: [], skipped: [],
    }),
    pack_text: () => handlers.pack(),
    container_text: () => "x",
    cimbar_open: () => ({
      total_bytes: bytes * segments, segment_bytes: bytes, fingerprint, limit_bytes: 1 << 27,
      segments: Array.from({ length: segments }, (_, index) => ({
        index, bytes: bytes + 96, encode_id: index + 1, name: `p-${index + 1}.pkc`, frames_needed: 42,
      })),
    }),
    cimbar_close: () => null,
    cimbar_segment: ({ index }) => {
      const out = new Uint8Array(96 + bytes);
      for (let i = 96; i < out.length; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(i + 65536, out.length)));
      out.set([0x50, 0x4b, 0x43, 0x31, 1, 0, index, 0], 0);
      for (let i = 0; i < 8; i += 1) out[32 + i] = parseInt(fingerprint.slice(i * 2, i * 2 + 2), 16);
      return out.buffer;
    },
  };
  window.__TAURI__ = {
    core: { invoke: async (name, args) => (handlers[name] ? handlers[name](args) : null) },
    event: { listen: async () => () => {} },
    webview: { getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) },
    window: { getCurrentWindow: () => ({ setFullscreen: async (on) => window.__pc.fullscreen.push(on) }) },
  };
}

/** 글을 묶고 '휴대폰으로 보내기' 를 시작한 뒤 잰다. */
export async function measureCode() {
  const el = (hook) => document.querySelector(`[data-pk="${hook}"]`);
  const until = async (what, test) => {
    const end = performance.now() + 15_000;
    while (!test()) {
      if (performance.now() > end) throw new Error(`기다리다 지쳤다: ${what}`);
      await new Promise((r) => setTimeout(r, 30));
    }
  };
  const type = (hook, value) => {
    el(hook).value = value;
    el(hook).dispatchEvent(new Event("input", { bubbles: true }));
  };
  document.querySelector('[data-pk="pack-input-tab"][data-input="text"]').click();
  type("pack-text", "hello");
  type("pack-key", "pw123456");
  await until("묶기 단추", () => !el("pack-submit").disabled);
  el("pack-submit").click();
  await until("결과", () => !el("pack-result").hidden);
  document.querySelector('[data-pk="pack-result-tab"][data-result="phone"]').click();
  await until("시작 단추", () => !el("pack-cimbar-start").disabled);
  el("pack-cimbar-start").click();
  await until("프레임", () => el("pack-cimbar").dataset.state === "playing" && document.querySelector(".cimbar-canvas")?.dataset.width);
  await new Promise((r) => setTimeout(r, 600));

  const code = document.querySelector(".cimbar-canvas").getBoundingClientRect();
  const controls = ["pack-cimbar-start", "pack-cimbar-fullscreen", "pack-cimbar-fps", "pack-cimbar-status", "pack-cimbar-nav"]
    .map((hook) => [hook, el(hook)])
    .filter(([, node]) => node.getClientRects().length);
  const problems = [];
  for (const [hook, node] of controls) {
    const r = node.getBoundingClientRect();
    if (r.left < 0 || r.top < 0 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) problems.push(`${hook} 가 화면 밖`);
    if (r.left < code.right && r.right > code.left && r.top < code.bottom && r.bottom > code.top) problems.push(`${hook} 가 코드를 가림`);
  }
  if (code.left < 0 || code.top < 0 || code.right > innerWidth || code.bottom > innerHeight) problems.push("코드가 화면 밖");
  return {
    px: Math.round(code.width * devicePixelRatio),
    square: Math.abs(code.width - code.height) < 0.5,
    fullscreen: window.__pc.fullscreen,
    controls: controls.length,
    problems,
  };
}
