// 폰 받기 화면의 자리 잡기 — 안내가 바뀌어도 **조준 네모와 미리보기가 움직이지 않는지** 잰다.
//
// 네모가 움직이면 사람이 따라 움직이고, 그러면 초점이 다시 흔들린다. jsdom 은 배치를 계산하지
// 않으므로 이것은 진짜 브라우저에서만 볼 수 있다. 여기서는 WASM 을 쓰지 않는다 — 수신기를 가짜로
// 꽂아 화면이 지나갈 수 있는 상태를 차례로 만들고, 그때마다 자리를 잰다.

/** 페이지가 뜨기 전에 (`phone-app.js` 의 `install` 다음에). 수신기를 손으로 움직이는 것으로 바꾼다. */
export function installFakeReceiver() {
  const fake = { stats: { frames: 0, scanned: 0, read: 0, decoded: 0, found: 0, fresh: 0, stale: 0, current: null, inFlight: 0, partials: [] } };
  window.__receiver = fake;
  globalThis.PackerCimbarReceiver = {
    createCimbarDecoder(opts) {
      fake.opts = opts;
      return {
        ready: Promise.resolve(),
        push: () => true,
        stats: () => ({ ...fake.stats, partials: fake.stats.partials.map((p) => ({ ...p })) }),
        reset: async () => {},
        forget: async () => {},
        close() {},
      };
    },
    startFramePump: () => () => {},
  };
}

/** 묶음 `count` 개짜리 결과를 받는 동안의 여러 상태를 지나며 잰다. */
export async function measure({ count }) {
  const fake = window.__receiver;
  const q = (s) => document.querySelector(s);
  const el = (hook) => q(`[data-pk="${hook}"]`);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const samples = [];
  const covered = [];
  const box = (node) => {
    const r = node.getBoundingClientRect();
    return [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10);
  };
  const sample = (name) => {
    const reticle = box(q(".reticle"));
    samples.push({ name, reticle, video: box(el("scan-video")) });
    // 판이 네모 안으로 들어오면 코드를 가린다.
    for (const hook of ["scan-progress", "scan-total", "scan-bar", "scan-list", "scan-status", "scan-diag", "scan-diag-toggle", "scan-stop", "scan-restart"]) {
      const node = el(hook);
      if (!node || node.hidden || node.getClientRects().length === 0) continue;
      const [x, y, w, h] = box(node);
      const into = Math.min(y + h, reticle[1] + reticle[3]) - Math.max(y, reticle[1]);
      if (into > 1 && x + w > reticle[0]) covered.push(`${name}: ${hook} ${Math.round(into)}px`);
      if (y < 0 || y + h > innerHeight + 1) covered.push(`${name}: ${hook} 가 화면 밖`);
    }
  };
  const watch = async (name, ms) => {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      sample(name);
      await sleep(50);
    }
  };
  const progress = (patch) => {
    Object.assign(fake.stats, patch);
    fake.opts.onProgress({ ...fake.stats });
  };

  const size = count * 3;
  const container = crypto.getRandomValues(new Uint8Array(size));
  const whole = new Uint8Array(await crypto.subtle.digest("SHA-256", container));
  const segment = async (index) => {
    const body = container.subarray(index * 3, index * 3 + 3);
    const out = new Uint8Array(99);
    const view = new DataView(out.buffer);
    out.set([0x50, 0x4b, 0x43, 0x31], 0);
    out[4] = 1;
    view.setUint16(6, index, true);
    view.setUint16(8, count, true);
    view.setBigUint64(16, BigInt(size), true);
    view.setBigUint64(24, BigInt(index * 3), true);
    out.set(whole, 32);
    out.set(new Uint8Array(await crypto.subtle.digest("SHA-256", body)), 64);
    out.set(body, 96);
    return out;
  };
  const idOf = (index) => (whole[0] + index) & 0x7f;
  const partial = (index, p) => ({ id: 100 + index, encodeId: idOf(index), size: 6291552, progress: p });

  await watch("처음", 200);
  // 잘 읽히는 중 — 남은 시간이 나타난다.
  for (let i = 1; i <= 16; i += 1) {
    const s = fake.stats;
    progress({ scanned: s.scanned + 3, found: s.found + 3, read: s.read + 3, fresh: s.fresh + 30, current: 100, partials: [partial(0, i * 0.02)] });
    await watch("받는 중", 250);
  }
  fake.opts.onFile({ name: "a", bytes: await segment(0), id: 100 });
  progress({ partials: [] });
  await watch("첫 묶음 완료", 300);
  // 짝수 번호만 받아 '남은 묶음' 을 가장 길게 만든다.
  for (let i = 2; i < count; i += 2) fake.opts.onFile({ name: "b", bytes: await segment(i), id: 100 + i });
  await watch("징검다리", 300);
  // 다 받은 묶음이 계속 비친다 — 가장 긴 안내가 나온다.
  for (let i = 0; i < 16; i += 1) {
    const s = fake.stats;
    progress({ scanned: s.scanned + 3, found: s.found + 3, read: s.read + 3, stale: s.stale + 30, current: 100 });
    await watch("이미 받은 묶음", 250);
  }
  // 다른 묶음을 덜 받은 채로 또 다른 묶음이 온다.
  progress({ fresh: fake.stats.fresh + 12, current: 101, partials: [partial(1, 0.83)] });
  await watch("둘째 묶음", 200);
  progress({ fresh: fake.stats.fresh + 12, current: 103, partials: [partial(1, 0.83), partial(3, 0.01)] });
  await watch("덜 받고 넘어감", 300);
  // 다른 결과의 묶음.
  const other = await segment(0);
  other[40] ^= 0xff;
  fake.opts.onFile({ name: "c", bytes: other, id: 999 });
  await watch("다른 결과", 300);

  // '자세히' 를 펼친다. 가장 긴 글이 나오는 값으로.
  progress({ workers: 4, input: { format: "NV12", width: 2160, height: 2160, source: { width: 3840, height: 2160 } } });
  el("scan-diag-toggle").click();
  for (let i = 0; i < 12; i += 1) {
    const s = fake.stats;
    progress({
      frames: (s.frames || 0) + 8, dropped: (s.dropped || 0) + 7, scanned: s.scanned + 8, found: s.found + 6,
      hits: (s.hits || 0) + 3, read: s.read + 30, gained: (s.gained || 0) + 30, scanMs: (s.scanMs || 0) + 1000, fresh: s.fresh + 30,
    });
    await watch("자세히", 200);
  }

  const distinct = (key) => [...new Set(samples.map((s) => JSON.stringify(s[key])))].map((s) => JSON.parse(s));
  return { samples: samples.length, reticle: distinct("reticle"), video: distinct("video"), covered: [...new Set(covered)] };
}
