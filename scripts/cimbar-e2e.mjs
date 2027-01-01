// cimbar E2E — 실제 WASM 으로 PC 송신 워커에서 폰 수신 파이프라인까지 바이트가 그대로 오는지 본다.
//
//   node scripts/cimbar-e2e.mjs           전부 (6 MiB 묶음 포함, 몇 분 걸린다)
//   node scripts/cimbar-e2e.mjs --quick   작은 시나리오만
//   node scripts/cimbar-e2e.mjs --only=phone-app-camera   이름 하나만
//
// 저장소 뿌리를 작은 정적 서버로 띄우고 **Tauri 와 같은 CSP** 를 헤더로 붙인다
// (`src-tauri/tauri.conf.json` 에서 읽는다). 그러니 CSP 가 WASM 이나 워커를 막으면 여기서 깨진다.
// 브라우저는 Playwright 의 Chromium 이다. 카메라는 쓰지 않는다 — 그린 그림을 그대로 넣거나, `lens` 에서만
// 흐림과 잡음을 얹어 넣는다.
import { createRequire } from "node:module";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { drive, install } from "./cimbar-e2e/phone-app.js";
import { installTauri, measureCode } from "./cimbar-e2e/pc-fullscreen.js";
import { installFakeReceiver, measure } from "./cimbar-e2e/phone-layout.js";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const quick = process.argv.includes("--quick");
const only = (process.argv.find((a) => a.startsWith("--only=")) || "").slice(7);

const csp = JSON.parse(fs.readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8")).app.security.csp;

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".css": "text/css",
};

function serve() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const file = path.join(root, decodeURIComponent(url.pathname));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(file)] || "application/octet-stream",
      "Content-Security-Policy": csp,
    });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const MiB = 1024 * 1024;

/// 실제 폰 앱 화면(`mobile/www/index.html`)을 가짜 카메라로 끝까지 돌린다 (`cimbar-e2e/phone-app.js`).
const APP_SCENARIOS = [
  {
    name: "phone-app-camera",
    quick: true,
    // 묶음 3개를 뒤섞어 비춘다. 화면 코드는 1280×720 카메라 프레임 가운데 640 px 로 들어간다.
    drive: { size: 240_000, segmentBytes: 90_000, order: [1, 2, 0, 1, 2, 0] },
  },
];

/// 받기 화면의 안내가 바뀌는 동안 조준 네모와 미리보기가 제자리에 있는지 (`cimbar-e2e/phone-layout.js`).
const LAYOUT_SCENARIOS = [
  { name: "phone-layout-360x640", viewport: { width: 360, height: 640 }, count: 22 },
  { name: "phone-layout-390x844", viewport: { width: 390, height: 844 }, count: 22 },
];

/// PC 가 코드를 물리 픽셀로 얼마나 크게 그리는지 (`cimbar-e2e/pc-fullscreen.js`). 1040 이 원본 크기다.
const PC_SCENARIOS = [
  { name: "pc-code-1080p", viewport: { width: 1920, height: 1080 }, dpr: 1, px: 1040 },
  { name: "pc-code-1080p-125", viewport: { width: 1536, height: 864 }, dpr: 1.25, px: 1040 },
  { name: "pc-code-4k-150", viewport: { width: 2560, height: 1440 }, dpr: 1.5, px: 2080 },
  { name: "pc-code-1440p", viewport: { width: 2560, height: 1440 }, dpr: 1, px: 1040 },
  { name: "pc-code-portrait", viewport: { width: 1080, height: 1920 }, dpr: 1, px: 1040 },
];

/// 조금 흐린 렌즈로 찍었을 때 건지는 조각의 몫(%). 코드 크기와 카메라 해상도가 속도를 정한다는 것을
/// 붙잡아 둔다. `fatal` 은 프레임이 WASM 힙에 들어가지 않아 워커가 죽은 횟수라 늘 0 이어야 한다.
const LENS = [
  { name: "창 안(520px) · 1080p", screen: 520, side: 1080, blur: 1.1, atMost: 50 },
  { name: "원본 크기 · 1080p", screen: 1040, side: 1080, blur: 0.7, atLeast: 95 },
  { name: "원본 크기 · 1440p", screen: 1040, side: 1440, blur: 1.1, atLeast: 50 },
  { name: "원본 크기 · 4K", screen: 1040, side: 2160, blur: 1.1, atLeast: 70 },
  { name: "RGBA 상한", screen: 1040, side: 1440, blur: 0.7, format: "RGBA", atLeast: 95 },
];

const SCENARIOS = [
  {
    name: "small-roundtrip",
    quick: true,
    opts: { items: [{ name: "small.pkc", size: 20_000, seed: 1, encodeId: 5 }] },
  },
  {
    name: "downscaled-700px-with-drops",
    quick: true,
    // 1040 px 코드를 700 px 로 줄이고 프레임 30% 를 버린다.
    opts: { scale: 700 / 1040, drop: 0.3, items: [{ name: "mid.pkc", size: 400_000, seed: 2, encodeId: 9 }] },
  },
  {
    name: "slot-collision-switch",
    quick: true,
    // 같은 크기·같은 칸(encodeId 3 과 11 → 슬롯 3)인 두 묶음. a 를 다 받기 전에 b 로 넘어간다.
    // 슬롯 가드가 없으면 b 의 블록이 a 의 칸에 섞여 들어가 둘 다 틀어진다. 가드는 칸을 비우고
    // b 를 받게 한다. a 의 청크는 보관해 두었다가 되먹이므로, 다시 찾으면 남은 만큼(20장 안팎)만
    // 더 받으면 된다 — 처음부터면 43장이 든다.
    opts: {
      items: [
        { name: "a.pkc", size: 300_000, seed: 3, encodeId: 3 },
        { name: "b.pkc", size: 300_000, seed: 4, encodeId: 11 },
      ],
      visits: [{ name: "a.pkc", frames: 25 }, { name: "b.pkc" }, { name: "a.pkc" }],
    },
    expectReset: true,
    lastVisitAtMost: 28,
  },
  {
    name: "neighbour-slots-keep-progress",
    quick: true,
    // 칸이 다른 두 묶음(4, 5)을 다 받기 전에 번갈아 보여 준다. 폰의 진행이 이어지고 PC 는 멈춘
    // 자리부터 이으므로, 두 번째 방문에서 끝나야 한다 — 그리고 리셋은 없어야 한다.
    opts: {
      items: [
        { name: "c.pkc", size: 300_000, seed: 5, encodeId: 4 },
        { name: "d.pkc", size: 300_000, seed: 6, encodeId: 5 },
      ],
      visits: [
        { name: "c.pkc", frames: 25 }, { name: "d.pkc", frames: 25 },
        { name: "c.pkc", frames: 25 }, { name: "d.pkc", frames: 25 },
      ],
    },
    expectNoReset: true,
  },
  {
    name: "pkc1-container-shuffled",
    quick: true,
    // 실제 봉투(PKC1)를 쓴 묶음 4개를 뒤섞인 순서로 보내고, 폰 쪽 segments.js 가 다시 모은다.
    // encode_id 는 PC 와 같은 규칙(sha[0] + index)이라 이웃 묶음의 칸이 다르다.
    container: { size: 600_000, segmentBytes: 150_000, order: [2, 0, 3, 1] },
  },
  {
    name: "full-6MiB-segment",
    quick: false,
    // 실제 묶음 크기 (6 MiB + 봉투 96 B). 필요한 프레임 수를 잰다.
    opts: { scanWorkers: 4, items: [{ name: "big.pkc", size: 6 * MiB + 96, seed: 8, encodeId: 17 }] },
  },
];

async function main() {
  const { chromium } = require("playwright");
  const server = await serve();
  const port = server.address().port;
  const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"] });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await page.goto(`http://127.0.0.1:${port}/scripts/cimbar-e2e/harness.html`);
  await page.waitForFunction(() => window.e2eReady === true, null, { timeout: 30_000 });

  let failed = 0;
  for (const sc of SCENARIOS) {
    if (quick && !sc.quick) continue;
    if (only && sc.name !== only) continue;
    if (sc.container) {
      const res = await page.evaluate((opts) => window.e2e.runContainer(opts), sc.container);
      const resets = res.events.filter((e) => e.kind === "reset").length;
      const ok = res.assembled && res.statuses.length === res.count && res.statuses.every((s) => s === "added");
      if (!ok) failed += 1;
      console.log(
        `${ok ? "ok  " : "FAIL"} ${sc.name}: ${res.count} segments, ${res.total} frames, ${res.ms} ms, resets=${resets}, ` +
          `encodeIds=${JSON.stringify(res.encodeIds)} statuses=${JSON.stringify(res.statuses)} assembled=${res.assembled}`,
      );
      continue;
    }
    const res = await page.evaluate((opts) => window.e2e.run(opts), sc.opts);
    const want = sc.opts.items.map((i) => i.name);
    const okAll = want.every((n) => res.results.some((r) => r.name === n && r.ok));
    const resets = res.events.filter((e) => e.kind === "reset").length;
    let ok = okAll && res.results.every((r) => r.ok);
    if (sc.expectReset && resets === 0) ok = false;
    if (sc.expectNoReset && resets > 0) ok = false;
    if (sc.lastVisitAtMost && res.shown.at(-1).frames > sc.lastVisitAtMost) ok = false;
    if (!ok) failed += 1;
    console.log(
      `${ok ? "ok  " : "FAIL"} ${sc.name}: ${res.total} frames, ${res.ms} ms (load ${res.loadMs} ms), resets=${resets}, ` +
        `shown=${JSON.stringify(res.shown)} results=${JSON.stringify(res.results)}`,
    );
  }
  if (!only || only === "lens") {
    const res = await page.evaluate((list) => window.e2e.lens(list), LENS);
    res.forEach((row, i) => {
      const { name, atLeast = 0, atMost = 100 } = LENS[i];
      const ok = row.percent >= atLeast && row.percent <= atMost && row.fatal === 0;
      if (!ok) failed += 1;
      console.log(`${ok ? "ok  " : "FAIL"} lens ${name}: ${row.percent}% (${row.format} ${row.side}px, ${row.ms} ms) fatal=${row.fatal}`);
    });
  }
  for (const sc of PC_SCENARIOS) {
    if (only && sc.name !== only) continue;
    const pc = await browser.newPage({ viewport: sc.viewport, deviceScaleFactor: sc.dpr });
    pc.on("pageerror", (e) => errors.push(`[pc] ${e}`));
    await pc.addInitScript(`(${installTauri.toString()})(${JSON.stringify({ segments: 3 })})`);
    await pc.goto(`http://127.0.0.1:${port}/src/index.html`);
    const res = await pc.evaluate(`(${measureCode.toString()})()`);
    const ok = res.px === sc.px && res.square && res.fullscreen.at(-1) === true && res.problems.length === 0;
    if (!ok) failed += 1;
    console.log(`${ok ? "ok  " : "FAIL"} ${sc.name}: ${JSON.stringify(res)}`);
    if (process.env.CIMBAR_E2E_SHOT) {
      await pc.screenshot({ path: process.env.CIMBAR_E2E_SHOT.replace(/(\.png)?$/, `-${sc.name}.png`) });
    }
    await pc.close();
  }
  for (const sc of APP_SCENARIOS) {
    if (quick && !sc.quick) continue;
    if (only && sc.name !== only) continue;
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
    phone.on("pageerror", (e) => errors.push(`[phone] ${e}`));
    phone.on("console", (m) => {
      if (m.type() === "error") errors.push(`[phone] ${m.text()}`);
    });
    await phone.addInitScript(`(${install.toString()})()`);
    await phone.goto(`http://127.0.0.1:${port}/mobile/www/index.html`);
    await phone.waitForFunction(() => document.querySelector('[data-pk="app"]')?.dataset.state === "scanning", null, {
      timeout: 30_000,
    });
    const res = await phone.evaluate(`(${drive.toString()})(${JSON.stringify(sc.drive)})`);
    const ok = res.state === "complete" && res.textOk === true;
    if (!ok) failed += 1;
    console.log(`${ok ? "ok  " : "FAIL"} ${sc.name}: ${JSON.stringify(res)}`);
    if (process.env.CIMBAR_E2E_SHOT) await phone.screenshot({ path: process.env.CIMBAR_E2E_SHOT });
    await phone.close();
  }

  // 서로 상관없는 화면이고 WASM 도 쓰지 않는다 — 한꺼번에 잰다.
  await Promise.all(
    LAYOUT_SCENARIOS.filter((sc) => !only || sc.name === only).map(async (sc) => {
      const phone = await browser.newPage({ viewport: sc.viewport, deviceScaleFactor: 2 });
      phone.on("pageerror", (e) => errors.push(`[layout] ${e}`));
      await phone.addInitScript(`(${install.toString()})()`);
      await phone.addInitScript(`(${installFakeReceiver.toString()})()`);
      await phone.goto(`http://127.0.0.1:${port}/mobile/www/index.html`);
      await phone.waitForFunction(() => window.__receiver?.opts);
      const res = await phone.evaluate(`(${measure.toString()})(${JSON.stringify({ count: sc.count })})`);
      const ok = res.reticle.length === 1 && res.video.length === 1 && res.covered.length === 0;
      if (!ok) failed += 1;
      console.log(`${ok ? "ok  " : "FAIL"} ${sc.name}: ${JSON.stringify(res)}`);
      if (process.env.CIMBAR_E2E_SHOT) {
        await phone.screenshot({ path: process.env.CIMBAR_E2E_SHOT.replace(/(\.png)?$/, `-${sc.name}.png`) });
      }
      await phone.close();
    }),
  );

  if (errors.length) {
    console.log("page errors:\n  " + errors.join("\n  "));
  }
  await browser.close();
  server.close();
  if (failed) {
    console.error(`${failed} scenario(s) failed`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
