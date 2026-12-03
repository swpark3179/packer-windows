// 네이티브 프로젝트에 꼭 필요한 설정을 넣는다. 몇 번 돌려도 결과가 같다.
//
//   node scripts/patch-native.mjs          넣는다
//   node scripts/patch-native.mjs --check   넣었는지만 확인한다 (CI 용, 고치지 않는다)
//
// `android/` 와 `ios/` 는 생성물이라 저장소에 없다. `npx cap add …` 로 다시 만들면 아래 설정이
// 전부 사라지는데, 증상이 고약하다 — iOS 는 카메라를 켜는 순간 그냥 죽고(`NSCameraUsageDescription`
// 없음), 안드로이드는 권한 요청이 조용히 거절된다. 그래서 `npm run sync` 가 `cap sync` 뒤에
// 이 스크립트를 자동으로 돌린다.
//
// 왜 플러그인이 알아서 해 주지 않나: 카메라는 플러그인이 아니라 웹뷰의 `getUserMedia` 로 연다.
// Capacitor 가 그 요청을 받아 권한을 물어 주지만(안드로이드 `BridgeWebChromeClient`), 매니페스트에
// CAMERA 가 없으면 물어보지도 못하고 거절한다. Capacitor 안드로이드 템플릿은 INTERNET 권한만
// 선언한다.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const checkOnly = process.argv.includes("--check");

let changed = 0;
let missing = 0;
let skipped = 0;

const rel = (file) => path.relative(root, file);

function report(file, label, state) {
  const mark = { added: "넣었다", present: "이미 있다", missing: "없다" }[state];
  console.log(`  ${state === "missing" ? "✗" : "·"} ${label} — ${mark}`);
  if (state === "added") changed += 1;
  if (state === "missing") missing += 1;
}

/**
 * `needle` 이 없으면 `insert(content)` 로 고쳐 쓴다.
 *
 * @param {string} file 대상 파일
 * @param {string} label 사람이 읽을 이름
 * @param {string} needle 이미 적용됐는지 알아보는 표식
 * @param {(content: string) => string} insert
 */
function ensure(file, label, needle, insert) {
  const content = fs.readFileSync(file, "utf8");
  if (content.includes(needle)) {
    report(file, label, "present");
    return;
  }
  if (checkOnly) {
    report(file, label, "missing");
    return;
  }
  const next = insert(content);
  if (next === content) {
    // 끼워 넣을 자리를 못 찾았다. 조용히 넘어가면 나중에 런타임에서 터진다.
    console.log(`  ✗ ${label} — 끼워 넣을 자리를 찾지 못했다 (${rel(file)} 를 직접 고쳐야 한다)`);
    missing += 1;
    return;
  }
  fs.writeFileSync(file, next);
  report(file, label, "added");
}

// ---------------------------------------------------------------- 안드로이드

const manifest = path.join(root, "android", "app", "src", "main", "AndroidManifest.xml");

if (!fs.existsSync(manifest)) {
  console.log("android/ 없음 — `npx cap add android` 를 먼저 실행한다. 건너뛴다.");
  skipped += 1;
} else {
  console.log(`android (${rel(manifest)})`);

  ensure(
    manifest,
    "CAMERA 권한",
    "android.permission.CAMERA",
    (content) =>
      content.replace(
        /(\n\s*)(<application)/,
        `$1<uses-permission android:name="android.permission.CAMERA" />\n$1$2`,
      ),
  );
}

// 공유 시트는 파일을 FileProvider 로만 넘긴다 (`SharePlugin.java` 의 `getUriForFile`). 우리는
// 캐시에 쓴 `.txt` 를 넘기므로 `<cache-path>` 가 선언돼 있어야 한다. 없으면 보내는 순간
//
//   IllegalArgumentException: Failed to find configured root that contains /data/.../cache/...
//
// 로 죽는다 — 빌드도 되고 앱도 켜지고 저장도 되는데 보내기만 안 되는, 찾기 어려운 실패다.
// Capacitor 8 템플릿에는 들어 있지만 `android/` 는 생성물이라 템플릿이 바뀌면 조용히 사라진다.
const filePaths = path.join(root, "android", "app", "src", "main", "res", "xml", "file_paths.xml");

if (fs.existsSync(filePaths)) {
  console.log(`android (${rel(filePaths)})`);
  ensure(
    filePaths,
    "공유용 FileProvider cache-path",
    "<cache-path",
    (content) =>
      content.replace(
        /(\n?(\s*)<\/paths>)/,
        `\n$2    <cache-path name="packer_cache" path="." />$1`,
      ),
  );
}

// ---------------------------------------------------------------- iOS

const plist = path.join(root, "ios", "App", "App", "Info.plist");
const spmDir = path.join(root, "ios", "App", "CapApp-SPM");

// Capacitor 8 은 iOS 를 기본으로 **Swift Package Manager** 로 만든다. 이 프로젝트의 iOS 빌드는
// CocoaPods 를 전제로 한다 — 릴리스 워크플로(`.github/workflows/release-mobile.yml`)가
// `pod install` 을 돌리고, 서명 설정을 앱 타겟과 pod 타겟으로 나눠 적는다. SPM 으로 만든 프로젝트는
// 그 단계들이 기대하는 모양이 아니다.
//
// 반드시 `npx cap add ios --packagemanager cocoapods` 로 만들어야 한다 (= `npm run add:ios`).
// 이 플래그는 capacitor.config.json 에 저장되지 않고, `ios/` 는 저장소에 없다. 그래서 다시
// 만들 때마다 놓칠 수 있어 여기서 소리 내어 막는다.
if (fs.existsSync(spmDir)) {
  console.log("ios (SPM 으로 만들어졌다)");
  console.log("  ✗ 이 프로젝트는 CocoaPods 로 만들어야 한다 — 릴리스 빌드(pod install·서명 설정)가");
  console.log("    CocoaPods 프로젝트를 전제로 한다.");
  console.log("    고치기:  rm -rf ios && npm run add:ios");
  missing += 1;
}

if (!fs.existsSync(plist)) {
  console.log("ios/ 없음 — `npx cap add ios` 를 먼저 실행한다. 건너뛴다.");
  skipped += 1;
} else {
  console.log(`ios (${rel(plist)})`);

  // 키 순서는 plist 에서 뜻이 없으므로 최상위 <dict> 바로 뒤에 넣는다 — 파일 끝의
  // `</dict>` 를 찾는 방식은 중첩 dict 가 마지막에 오면 엉뚱한 자리에 넣게 된다.
  const intoDict = (block) => (content) => content.replace(/(<dict>)/, `$1\n${block}`);

  ensure(
    plist,
    "NSCameraUsageDescription",
    "NSCameraUsageDescription",
    intoDict(
      "\t<key>NSCameraUsageDescription</key>\n" +
        "\t<string>PC 화면에 나오는 화면 코드를 읽어 결과를 받기 위해 카메라를 사용합니다.</string>",
    ),
  );

  // 저장한 .txt 가 '파일' 앱에 보이려면 이 둘이 필요하다. 내보내기 수단이 파일 저장 하나뿐이니
  // 이게 빠지면 기능 자체가 성립하지 않는다 — 저장은 되는데 꺼낼 수 없다.
  ensure(
    plist,
    "UIFileSharingEnabled",
    "UIFileSharingEnabled",
    intoDict("\t<key>UIFileSharingEnabled</key>\n\t<true/>"),
  );
  ensure(
    plist,
    "LSSupportsOpeningDocumentsInPlace",
    "LSSupportsOpeningDocumentsInPlace",
    intoDict("\t<key>LSSupportsOpeningDocumentsInPlace</key>\n\t<true/>"),
  );
}

// ---------------------------------------------------------------- 결과

console.log("");
if (missing > 0) {
  console.log(
    checkOnly
      ? `설정 ${missing}개가 빠져 있다. \`npm run sync\` 를 실행한다.`
      : `설정 ${missing}개를 넣지 못했다. 위 파일을 직접 확인한다.`,
  );
  process.exit(1);
}
if (skipped === 2) {
  console.log("네이티브 프로젝트가 없다. `npx cap add android` / `npx cap add ios` 를 먼저 실행한다.");
} else {
  console.log(changed > 0 ? `설정 ${changed}개를 넣었다.` : "네이티브 설정이 모두 갖춰져 있다.");
}
