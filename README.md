# Packer

파일과 폴더를 하나의 **암호화된 텍스트**로 묶고, 같은 키로 원본 트리를 그대로 되살리는 윈도우
데스크탑 프로그램. Tauri v2 (Rust + WebView2).

결과물은 바이너리가 아니라 메모장에 붙일 수 있는 텍스트다. 그래서 메신저·메일 본문으로 그냥
보낼 수 있다.

```
-----BEGIN PACKER CONTAINER-----
RlNYUEFDSzEBAAEBAQAAAEK5K6b6r1aIIlxEpDdMCbgnJMwY3L43uqdbB7QKUNsBAAABAAMAAAAE
...
-----END PACKER CONTAINER-----
```

- **묶기** — 무엇을 묶을지 먼저 고른다. **파일 선택**은 창으로 파일/폴더를 끌어다 놓는
  길이고, **텍스트 입력**은 창에 바로 친 글을 그대로 묶는 길이다. 암호화 키를 넣고 "묶고
  암호화하기" 를 누르면 압축 + 직렬화 + 암호화를 한 번에 처리한다.
- **결과** — 어떻게 옮길지도 탭으로 고른다. **텍스트로 보기**는 결과를 화면에 띄우고 "전체
  복사" 와 "파일로 저장" 을 준다. **휴대폰으로 보내기**는 같은 결과를 화면 코드(cimbar)로
  흘려 보내고 휴대폰의 Packer 앱이 카메라로 받는다 — 크기와 상관없이 같은 방식이고, 6 MiB 를
  넘으면 묶음으로 나눠 이어 받는다(최대 128 MiB). 아주 작은 결과에는 휴대폰 기본 카메라로 읽는
  QR 한 장도 함께 둔다.
- **풀기** — `.txt` 파일을 놓거나 **받은 텍스트를 붙여넣고** 같은 키로 "풀고 복호화하기".
  복호화 + 역직렬화 + 압축해제 후 지정한 폴더에 모아 준다.

"묶고 암호화하기" 가 성공하면 그 키가 풀기 탭에 자동으로 채워진다. **키는 메모리에만 있고
디스크·localStorage 어디에도 저장하지 않는다** — 앱을 닫으면 사라진다.

### 저장 위치는 묶은 **뒤에** 묻는다

한때 "묶고 암호화하기" 를 누르면 저장 대화상자가 먼저 떴다. 그러면 사람은 결과가 얼마나
큰지도, 휴대폰으로 보낼 수 있는 크기인지도 모르는 채로 파일 자리를 정해야 한다 — 화면 코드로
비추고 말 것이었다면 그 파일은 애초에 만들 필요가 없었다.

지금은 결과가 먼저 **임시 폴더**에 앉고(`commands::PackedSlot`), 텍스트 탭의 "파일로 저장" 이
사람이 고른 자리로 옮겨 적는다(`save_container`). 그래서 화면은 결과가 뜬 순간부터
**아직 저장되지 않았다**고 적어 둔다 — 그 말이 없으면 사람은 저장한 줄 알고 앱을 닫는다.
임시 컨테이너의 수명은 정확히 "다음 묶기까지" 이고, 그때 `PackedSlot::put` 이 지운다.

`save_container` 는 **경로를 화면에서 받지 않는다.** 원본은 Rust 가 붙잡고 있는 결과 하나뿐이라,
이 명령으로는 방금 묶은 것 말고 다른 파일을 복사해 낼 수 없다.

### 텍스트 입력 모드는 평문을 디스크에 떨어뜨리지 않는다

창에 친 글을 임시 파일로 한 번 쓰고 지우는 편이 훨씬 짧은 길이다. 파이프라인이 파일에서만
읽으면 되고 `archive` 를 손댈 일도 없다. 하지만 **지운 자리를 덮어쓰지는 못한다** — 이 앱이
없애려는 노출을 스스로 하나 만드는 셈이 된다.

그래서 `archive::Source` 를 열거형으로 두고 `Source::Memory` 갈래를 냈다.
`archive::scan_text` 가 바이트를 그대로 들고 매니페스트를 세우고, `write_payload` 는 파일이든
메모리든 같은 `Read` 로 흘려보낸다. 평문은 어느 시점에도 디스크에 앉지 않는다.

---

## 실행

```bash
pnpm install
pnpm dev            # 개발 모드로 창 띄우기
pnpm build          # 릴리스 빌드 → src-tauri/target/release/bundle/nsis/*-setup.exe
```

필요한 것: Rust (MSVC 툴체인), Visual Studio Build Tools, Windows SDK, WebView2 런타임,
Node + pnpm. Tauri CLI 는 `devDependencies` 로 들어 있어 따로 설치하지 않아도 된다.

## 테스트

```bash
pnpm test           # 프론트엔드 배선 (jsdom + 가짜 Tauri 브리지)
pnpm test:rust      # 암호/컨테이너/직렬화 + 끝에서 끝까지 라운드트립
cargo test --manifest-path src-tauri/Cargo.toml -- --ignored   # 대용량(120 MiB) 라운드트립
node scripts/cimbar-e2e.mjs --quick   # 화면 전송: PC 송신 → 폰 수신, 실제 WASM (Chromium)
```

## 구조

```
src/                    프론트엔드 (빌드 스텝 없음, WebView 가 그대로 읽는다)
  index.html            화면
  main.js               배선 — data-pk 훅으로만 DOM 을 참조한다
  styles.css            스타일 + 타이포그래피
  cimbar-send.js        화면 코드 송신기 (워커를 감싼 전역 PackerCimbarSender)
  cimbar-send-worker.js 화면 코드를 OffscreenCanvas 에 WebGL 로 그리는 워커
  vendor/cimbar/        libcimbar v0.6.9 wasm + 글루 (원본 그대로, MPL-2.0)
  fonts/                자체 호스팅한 Noto Sans KR / Roboto
scripts/fetch-fonts.py  src/fonts/ 를 다시 받아 채운다
scripts/cimbar-e2e.mjs  PC 송신 → 폰 수신을 실제 WASM 으로 끝까지 (Playwright)
tests/frontend.test.js  프론트엔드 테스트
src-tauri/src/
  commands.rs           Tauri 명령 + 파이프라인 조립 + 진행률
  armor.rs              Base64 텍스트 껍데기 (복사·붙여넣기 가능한 형태)
  cimbar.rs             화면 전송용 묶음 나누기 (PKC1 봉투)
  qr.rs                 기본 카메라용 QR 한 장
  container.rs          컨테이너 헤더와 청크 프레이밍
  crypto.rs             Argon2id 키 유도 + AES-256-GCM
  archive.rs            트리 순회, 매니페스트 직렬화, 복원
  safepath.rs           zip-slip / 윈도우 예약 이름 방어
  error.rs              사용자용 한국어 메시지가 붙은 에러
```

## 컨테이너 포맷

세 단계를 실제로 세 단계로 쌓는다. `ContainerWriter` 가 `Write`, `ContainerReader` 가 `Read` 를
구현하므로 어댑터를 겹쳐 놓기만 하면 되고, 중간 결과를 메모리에 모으지 않는다.

```
묶기:  원본 파일 → 직렬화 → zstd → AES-256-GCM 청크 → Base64 armor → .txt
풀기:  그 역순
```

### 헤더 (96 바이트, 평문)

| offset | size | 내용 |
| --- | --- | --- |
| 0 | 8 | 매직 `FSXPACK1` |
| 8 | 2 | 포맷 버전 (u16 LE) |
| 10 | 3 | KDF / 암호 / 압축 ID |
| 13 | 3 | 예약 |
| 16 | 32 | Argon2id 솔트 |
| 48 | 12 | Argon2id m_cost(KiB) / t_cost / p_cost |
| 60 | 4 | 청크 크기 |
| 64 | 4 | nonce 접두사 |
| 68 | 12 | 예약 |
| 80 | 16 | 키 확인값 (KCV) |

이어서 청크가 반복된다: `[u32 LE 평문 길이][u8 마지막 청크 플래그][암호문][태그 16바이트]`

### 텍스트 껍데기 (`armor.rs`)

위 바이트열을 그대로는 텍스트 파일에 담을 수 없으므로 Base64 로 옮기고 PEM 처럼 시작/끝 표시로
감싼다. 한 줄 76자(=57바이트)로 접어 어디에 붙여도 흐트러지지 않게 한다. 크기는 약 4/3 배로
늘어나지만, 압축이 앞단에서 이미 줄여 놓기 때문에 보통은 원본보다 훨씬 작다.

표시 줄 바깥에는 아무 정보도 두지 않는다. 알고리즘이나 버전을 여기에 적으면 사람이 그 값을 믿게
되는데 armor 는 인증 범위 밖이라 누구든 고칠 수 있다. 실제 파라미터는 전부 복호화로 검증되는
바이너리 헤더에서만 읽는다.

읽을 때는 관대하게 받는다 — 시작 표시 앞의 인용문이나 안내문은 건너뛰고, 본문의 공백과
줄바꿈(CRLF/LF 둘 다)은 무시한다. 대신 Base64 가 아닌 글자가 섞이거나 끝 표시가 없으면
`ArmorDamaged`("텍스트가 온전하지 않습니다") 로 알린다 — 붙여넣다 일부가 빠진 흔한 실수를
조용히 통과시키면 더 헷갈린다.

초기 버전이 만든 원시 바이너리 컨테이너도 계속 읽을 수 있다. 입력 앞 8바이트가 매직과 같으면
armor 를 거치지 않는다. 새로 묶을 때는 항상 텍스트로만 쓴다.

### 휴대폰으로 보내기 (화면 코드 · cimbar, 최대 128 MiB)

묶은 결과를 **화면 코드**로 흘려 보내고, 휴대폰의 [Packer 앱](mobile/README.md)이 카메라로
받는다. 케이블도 메신저도 계정도 네트워크도 필요 없다. 다 받은 폰은 결과를 `.txt` 로 저장하거나
다른 앱으로 넘기고, 고르면 그 자리에서 풀어 원래 파일을 둔다
([풀어서 저장](mobile/README.md#풀어서-저장)).

화면 코드는 [libcimbar](https://github.com/sz3/libcimbar) 의 **cimbar** 다. 검은 바탕에 색과
모양이 다른 타일을 깔아 프레임 하나에 QR 보다 훨씬 많이 싣고(mode B 로 프레임당 파일 데이터
7,428 바이트), 안쪽에 fountain 부호(wirehair)와 Reed-Solomon 을 품고 있어 **프레임 순서도,
놓친 프레임도 상관없다.** 폰은 아무 프레임이나 필요한 만큼 모으면 파일 하나를 통째로 푼다.

#### 왜 한 갈래로 바꿨나

예전에는 크기에 따라 갈래가 셋이었다 — QR 한 장(armor 약 1,000자), 조각 QR 128장(약 132 KiB),
LT 스트림(최대 16 MiB). 갈래마다 PC 화면, 폰 수집기, 형식 계약 테스트가 따로 있었고, 사람은 결과
크기에 따라 다른 화면과 다른 안내를 만났다. 큰 쪽은 느렸다 — 16 MiB 스트림이 1장·350ms 로 한
시간이 넘었다.

cimbar 는 같은 일을 15 fps 로, 프레임을 하나도 놓치지 않으면 초당 100 KB 남짓에 한다(실제로는
[코드의 크기](#코드의-크기--속도는-여기서-갈린다)와 카메라에 달렸다). 그래서 크기와 상관없이 **하나로** 보내고,
상한도 128 MiB 로 올렸다. 폰 쪽은 네이티브 ML Kit 대신 같은 libcimbar 의 WASM 웹 디코더가 푼다.

#### 묶음 봉투 `PKC1` — PC 와 폰의 계약

cimbar 한 번의 전송은 파일 크기를 25비트로 적어 약 32 MiB 를 넘을 수 없고, 폰은 그것을 WASM
힙(128 MiB 고정) 안에서 조립해야 한다. 그래서 `src-tauri/src/cimbar.rs` 가 컨테이너를
**6 MiB 묶음**으로 자르고, 묶음마다 96바이트 봉투를 붙여 cimbar 파일 하나로 보낸다:

| offset | size | 내용 |
| --- | --- | --- |
| 0 | 4 | 매직 `PKC1` |
| 4 | 1 | 판 (1) |
| 5 | 1 | 플래그 (0) |
| 6 | 2 | index (u16 LE, 0부터) |
| 8 | 2 | count (u16 LE) |
| 10 | 6 | 예약 (0) |
| 16 | 8 | 컨테이너 전체 길이 (u64 LE) |
| 24 | 8 | 이 묶음의 offset (u64 LE) |
| 32 | 32 | 컨테이너 전체 SHA-256 |
| 64 | 32 | 이 묶음 본문 SHA-256 |
| 96 | … | 본문 |

- **armor 가 아니라 원시 컨테이너 바이트를 보낸다.** Base64 한 겹이 33% 를 더 보태기 때문이다.
  폰은 다 모은 뒤 armor 로 다시 감싸 PC 의 `.txt` 와 **글자 하나 다르지 않은** 텍스트를 만든다.
- **6 MiB 인 이유.** 폰의 조립기는 진행 중인 묶음을 여러 개 힙에 들고 있을 수 있어야 하고(PC 가
  묶음을 넘겨도 폰의 진행이 이어진다), 놓쳤을 때 다음 바퀴의 손해가 작아야 한다 — 약 850프레임,
  15 fps 로 1분 남짓이다. 그리고 **3의 배수**라 묶음 단위로 Base64 를 이어 붙여도 한 번에 옮긴
  것과 같은 armor 가 나온다. 두 약속은 `const` 단언이라 어기면 빌드가 깨진다.
- **128 MiB 상한**(`MAX_TOTAL_BYTES`)은 cimbar 가 아니라 **폰 메모리** 때문이다. 폰은 다 모을 때까지
  묶음을 메모리에 들고 있다. 15 fps 로 약 22분 걸리는 크기이기도 하다. 그보다 크면 파일로 저장해
  옮기라고 안내한다 — 컨테이너는 어차피 텍스트라 클립보드나 메일 첨부가 몇 초면 끝난다.
- **encode_id = `(sha[0] + index) & 0x7F`.** libcimbar 는 전송마다 7비트 id 를 붙인다. 이 값이
  **결정적**이라 PC 가 같은 묶음으로 돌아와도 폰이 모아 둔 블록과 이어지고, 이웃한 묶음은 디코더의
  서로 다른 칸(id 의 하위 3비트)에 들어간다. 그래도 같은 칸에 다른 파일이 들어오면 섞일 수 있어서,
  폰은 섞이기 전에 그 칸을 비운다 ([슬롯 가드](mobile/README.md)).
- 파일 이름은 `packer-<SHA 앞 8바이트>-<i>of<n>.pkc` 이고 정보용일 뿐이다. 폰 화면의 **지문**이
  이 8바이트라, 다른 결과의 묶음이 섞여 들어오면 둘을 이름으로 구분해 알려 준다.

**두 앱이 같은 봉투를 읽어야 한다.** 봉투를 만드는 쪽은 `cimbar.rs`, 읽는 쪽은
`mobile/www/segments.js` 다. 골든 픽스처 `mobile/tests/fixtures/cimbar-envelope.json` 이 양쪽을
붙잡는다 — `src-tauri/tests/cimbar_format.rs` 가 Rust 로 픽스처를 만들고(작은 묶음 크기로 4개),
`mobile/tests/segments.test.js` 가 그 바이트를 그대로 읽어 원본을 되살린다. 한쪽만 고치면 테스트가
깨진다. 폰의 풀기는 `src-tauri/tests/unpack_format.rs` 가 같은 방식으로 붙잡는다.

#### 보내는 화면

결과의 **휴대폰으로 보내기** 탭에 들어오면 Rust 가 컨테이너를 묶음으로 나눠 붙잡고
(`cimbar_open`), 화면은 묶음을 하나씩 받아(`cimbar_segment`, JSON 을 거치지 않는 바이너리 응답)
송신 워커(`src/cimbar-send-worker.js`)에 싣는다. 워커가 OffscreenCanvas 에 WebGL 로 그리므로 메인
스레드는 그리기를 기다리지 않는다. 경로는 화면에서 받지 않는다 — `save_container` 와 같은 원칙으로,
Rust 가 붙잡고 있는 방금 묶은 결과만 보낼 수 있다.

- **속도**는 10 · 15 · 20 fps 중에서 고르고 기본은 15 다. libcimbar 의 기본값이고, 폰 웹 디코더가
  실측으로 초당 7~12장을 푼다. 옆에 예상 시간을 적는다 — 묶음이 하나면 "빠르면 약 n초", 여럿이면
  "모두 빠르면 약 n분" (자동 넘김이면 "한 바퀴 약 n분").
- **묶음이 여럿이면 사람이 넘긴다.** 화면에서 카메라로 가는 길은 한쪽뿐이라 PC 는 폰이 어디까지
  받았는지 모른다. 그래서 같은 묶음을 계속 보여 주고, 폰이 진동과 함께 "k번 묶음 완료" 를 띄우면
  '다음 묶음' 을 누른다. 보내는 동안에는 ← → 키도 되고, 시작할 때 초점이 '다음 묶음' 으로 가서
  스페이스·엔터도 된다.
- **자동 넘김은 고르는 기능이다.** 켜면 묶음마다 "다 받는 데 필요한 프레임"(`frames_needed`)의
  3배를 보여 주고 다음으로 간다. 폰이 초당 7장을 풀면 15 fps 에서 2.1배가 들고 거기에 놓치는 몫을
  더한 값이다. 예전에는 1.5배가 기본이라 느린 폰은 다 받기 전에 다음 묶음의 0% 로 넘어갔다.
- **다시 찾아간 묶음은 지난 자리부터 잇는다.** 같은 프레임을 다시 보이면 폰이 이미 가진 블록이라
  아무 쓸모가 없다. 묶음마다 어디까지 보냈는지 기억해 두고(`cimbarResume`), 돌아오면 그만큼
  건너뛴다. 인코더는 필요한 블록의 **8배**를 낸 뒤 처음으로 돌아가므로(실제 WASM 으로 쟀다) 그
  주기(`cimbarWrap`)로 접되, 건너뛰는 데 프레임당 3~5ms 가 들어 2,000프레임을 넘기지 않는다.
  탭을 떠나도 기억은 남고, 결과가 바뀌면 버린다.
- **남은 묶음만 보낼 수 있다.** 폰은 아직 못 받은 묶음을 `남은 묶음 2, 5~7` 처럼 적는다.
  **그 글자를 그대로 PC 칸에 옮겨 치면** 그 묶음만 돈다 — 쉼표와 `~` 표기를 양쪽이 같이 쓴다
  (`-` 도 받는다). PC 의 파서는 `src/main.js` 의 `parsePageList`, 폰의 표기는 `segments.js` 의
  `summarizeIndices` 다. 범위 밖 번호는 건너뛰었다고 말해 준다.
- **코드가 작으면 저절로 전체 화면이 된다**(`setFullscreen`, Esc 로 끝). '보내기 시작' 때 창 안의
  코드가 물리 픽셀로 900px 이 안 되면 그렇다. 사람이 Esc 로 나오면 그 전송 동안은 다시 키우지 않고
  느리다고만 적는다(`pack-cimbar-small`). 가로 화면에서는 조작부를 **옆에** 세운다 — 위아래로 쌓으면
  1080p 모니터에 원본 크기가 들어가지 않는다.
- **깜빡인다고 적는다.** 코드는 초당 여러 번 바뀌는 고대비 그림이라 빛에 민감한 사람에게는 화면을
  직접 보지 말라고 안내한다. 예전 QR 처럼 초당 3회 아래로 늦추는 길은 택하지 않았다 — 그 속도로는
  6 MiB 묶음 하나에 5분이 걸린다.
- **탭을 떠나거나 창이 가려지면 멈춘다.** 보이지 않는 화면을 그리는 것은 CPU 만 쓴다. 멈출 때는
  워커를 살려 두어 다시 누르면 곧바로 잇고, 탭을 떠날 때 워커를 내린다.

#### 코드의 크기 — 속도는 여기서 갈린다

cimbar 코드는 1040×1040 그림이고 칸 하나가 9픽셀이다. 줄여 그리면 칸의 무늬가 뭉개져 프레임의
대부분이 버려진다. 실제 디코더에 흐림과 잡음을 얹은 그림을 넣어, 조각을 몇 퍼센트 건지는지 쟀다:

| 모니터의 코드 (물리 px) | 카메라 | 선명 | 조금 흐림 | 많이 흐림 |
| --- | --- | --- | --- | --- |
| 520 (창 안, 배율 100%) | 1080p | 68% | 25% | 0% |
| 906 | 1080p | 100% | 25% | 0% |
| **1040 (원본)** | 1080p | 100% | 26% | 0% |
| **1040** | 1440p | 100% | 67% | 4% |
| **1040** | 4K | 100% | 85% | 0% |

그래서 PC 는 코드를 물리 픽셀로 원본의 **정수배**에 맞추고(`cimbarCodeSize`), 폰은 4K 를 청한다. 둘 중
하나만 해서는 조금 흐릴 때의 몫이 오르지 않는다. 정수배가 아닌 확대는 손해다 — 4K 로 조금 흐리게
찍으면 원본 크기가 82~89% 일 때 1.25~1.5배는 54~71% 다. 고해상도 노트북처럼 원본 크기가 손바닥만
해지는 곳에서만 자리를 다 쓴다. 합성한 그림이라 절대값은 실기기와 다르다. 실제로 어디가 막혔는지는
폰의 '자세히' 가 보여 준다.

CSP 에는 `script-src 'wasm-unsafe-eval'` 과 `worker-src 'self'` 가 들어 있다. 앞의 것은 WASM 을
컴파일하는 데만 필요하다 — libcimbar 의 글루 JS 는 `eval` 이나 `new Function` 을 쓰지 않으므로
`'unsafe-eval'` 은 열지 않았다.

`src/vendor/cimbar/` 의 wasm 과 글루는 libcimbar v0.6.9 릴리스의 원본 그대로이고(이름까지 같아
해시로 검증할 수 있다), 폰의 `mobile/www/vendor/cimbar/` 와 같은 파일이다. 폰 테스트가 두 사본의
해시를 `NOTICE.md` 와 대조한다. libcimbar 는 MPL-2.0 이고 동봉된 서드파티 라이선스는
`THIRD_PARTY.md` 에 있다. 손대지 않은 파일만 싣고 송수신 JS 는 따로 썼으므로 공개할 수정본이 없다.

#### 기본 카메라용 QR 한 장

Packer 앱이 없는 휴대폰을 위해 **아주 작은 결과**(컨테이너 4 KiB 이하, `qr::SOURCE_LIMIT`)에는
QR 한 장을 보조로 둔다. 기본 카메라로 비추면 묶은 텍스트가 그대로 보이고, 복사해서 다른 기기의
풀기 탭에 붙여넣으면 풀린다. 보는 동안 화면 코드는 멈춘다 — 두 그림이 한 화면에 서 있으면 폰이
엉뚱한 쪽을 잡는다.

- PNG 은 **1모듈 = 1픽셀**로 만들고 여백(quiet zone) 4모듈을 그림 안에 포함한다. 확대는 화면에서
  **정수 배율로만** 한다(모듈당 3~10px). 배율에 소수점이 붙으면 모듈 폭이 3px/4px 로 들쭉날쭉해져
  초점이 맞아도 인식되지 않는다. 여백을 CSS 패딩에만 두면 화면을 캡처해 잘라낼 때 함께 사라진다.
- QR 텍스트에는 **ASCII 만** 넣는다. 바이트 모드 QR 에는 믿을 수 있는 문자셋 선언이 없어 디코더마다
  ISO-8859-1 이나 UTF-8 로 제각기 짐작하는데, armor 는 전부 ASCII 라 어느 해석으로 읽어도 바이트가
  같다. 한국어 안내는 화면에만 둔다.

#### 예전 조각 텍스트도 계속 풀린다

예전 빌드는 큰 결과를 QR 여러 장으로 나누고 장마다 `#i/N` 순서 표시를 넣었다. 그 장들을 이어
붙인 텍스트를 지금 빌드의 풀기 탭에 붙여넣어도 그대로 풀린다. `ArmorReader` 는 본문 어디에 있든
`#숫자/숫자` 만 정확히 건너뛴다 — 줄 끝까지 버리지 않는 이유는, 붙여넣다 줄바꿈이 사라져
`...AbCd#2/3RkZG...` 처럼 뭉쳐도 본문을 잃지 않아야 하기 때문이다. 순서가 어긋나면 `verify_pieces`
가 `PieceOrder` 로 짚어 준다. 이게 없으면 한참 뒤 GCM 인증 실패로만 나타나서 안내가 "이 파일은 이
프로그램으로 묶은 파일이 아닙니다" 같은 **사실과 다른 말**을 하게 된다.

`#` 하나만 예외로 두는 것이 "깨진 붙여넣기를 조용히 통과시키지 않는다" 는 약속을 깨지 않는
이유는 `armor.rs` 모듈 문서에 적어 두었다. 요지는 두 가지다: `#` 은 손상의 산물이 아니고, 바이트
손실을 실제로 막는 것은 armor 의 글자 검사가 아니라 청크마다 붙는 GCM 태그와 헤더의 KCV 다.
새로 묶을 때는 조각을 만들지 않는다.

#### 끝에서 끝까지 — 실제 WASM 으로

```bash
node scripts/cimbar-e2e.mjs           # 전부 (6 MiB 묶음 포함, 몇 분)
node scripts/cimbar-e2e.mjs --quick   # 작은 것만
```

미리 깔린 Playwright Chromium 으로 `src/` 와 `mobile/www/` 를 Tauri 와 같은 CSP 로 띄우고, PC 송신
워커가 그린 프레임을 폰 수신 파이프라인(스캔 워커 → 조립 워커)에 넣는다. 묶음 왕복의 바이트 일치,
묶음당 필요 프레임 수, 프레임 손실, 묶음 전환과 슬롯 가드(돌아온 묶음이 이어지는지),
순서를 뒤섞은 PKC1 묶음의 재조립을 본다. 마지막 시나리오는 **폰 앱의 실제 화면**을 띄우고 카메라
자리에 PC 화면을 비추는 가짜 카메라를 꽂아, 결과 화면에서 저장한 텍스트가 armor 와 같은지까지
본다. `phone-layout-*` 은 받는 동안 안내가 바뀌어도 폰의 조준 네모와 미리보기가 움직이지 않는지
화면 크기 둘로 잰다. `pc-code-*` 는 PC 화면을 모니터 크기와 배율별로 띄워 코드가 물리 픽셀로 몇
px 인지 재고, `lens` 는 흐림과 잡음을 얹은 그림에서 조각을 얼마나 건지는지 본다. 진짜 렌즈·빛·손
떨림은 시험하지 않는다 — 그건 실기기에서만 된다.

### 설계 근거

- **청크 단위 암호화** — 원샷 GCM 은 평문 전체를 메모리에 올려야 하고 키/nonce 당 약 64 GiB
  한계가 있다. 1 MiB 청크로 끊으면 메모리 사용량이 파일 크기와 무관하게 일정하고 진행률도
  보고할 수 있다.
- **nonce = 접두사(4B) ‖ 청크 인덱스(8B LE)** — 한 파일 안에서 절대 겹치지 않고, 청크를
  재배열하면 인덱스가 어긋나 인증이 실패한다.
- **AAD = 파일에 있던 헤더 96바이트 그대로 ‖ 마지막 청크 플래그** — 헤더의 어느 바이트든
  (아직 쓰지 않는 예약 영역까지) 고치면 인증이 깨지고, 플래그를 위조해 파일을 잘라내는 것도
  막힌다. 그래서 `Header` 는 파싱한 필드를 다시 직렬화하지 않고 원본 바이트를 들고 다닌다 —
  구조체에 담지 않은 바이트가 인증 범위에서 빠지면 사실상 위조 가능해지기 때문이다.
- **KCV** — Argon2id 출력 48바이트를 `[0..32]` 데이터 키, `[32..48]` 키 확인값으로 쪼개
  헤더에 확인값을 남긴다. 덕분에 파일 전체를 읽기 전에 "키가 틀렸다"와 "파일이 깨졌다"를
  구분해 말할 수 있다. 그냥 복호화하면 GCM 인증 실패가 두 경우 모두 똑같이 나온다.
- **매니페스트는 암호화 안쪽** — 파일 이름이 노출되지 않는다.
- **파일별 sha256 은 뒤쪽 트레일러** — 묶을 때 파일을 두 번 읽지 않아도 된다 (쓰면서 계산).
- **각 파일은 기록된 크기만큼 정확히 쓴다** — 묶는 중에 원본이 변해도 스트림 경계가 흔들리지
  않고, 크기가 달라진 파일은 결과 보고에 나온다.
- **풀기는 임시 폴더에 먼저** — 목적지 안 `.packer-part-<난수>` 에 풀고 다 성공하면 옮긴다.
  중간에 실패해도 사용자가 고른 폴더에 반쯤 복원된 파일이 남지 않는다. 같은 볼륨이라
  옮기는 건 rename 이므로 사실상 공짜다. 이름이 겹치면 `이름 (2)` 로 번호를 붙여
  기존 파일을 덮어쓰지 않는다.
- **경로 검사** (`safepath.rs`) — 풀기는 남이 만든 파일에 적힌 경로대로 디스크에 쓰는 동작이다.
  절대 경로, `..`, 백슬래시, ADS 콜론, 윈도우 예약 장치 이름(`CON` `NUL` `COM1`…), 끝에 붙은
  점/공백을 모두 거절한다. 건너뛴 항목의 바이트는 읽고 버려 다음 파일 경계를 유지한다.

## 디자인 이식용 훅

`main.js` 는 마크업의 클래스 이름을 하나도 모른다. 모든 DOM 참조는 `data-pk="..."` 속성으로만
한다. 목업을 이식할 때는 목업 마크업에 아래 훅을 붙이면 되고 로직은 손대지 않아도 된다.

| 영역 | 훅 |
| --- | --- |
| 탭 | `tab[data-tab=pack\|unpack]`, `panel[data-tab=pack\|unpack]` |
| 입력 모드 | `pack-input-tab[data-input=files\|text]`, `pack-input-panel[data-input=…]` |
| 묶기 | `pack-dropzone` `pack-list` `pack-empty` `pack-summary` `pack-clear` `pack-add-files` `pack-add-folders` `pack-key` `pack-key-toggle` `pack-key-strength` `pack-submit` `pack-progress` `pack-progress-fill` `pack-progress-label` `pack-status` |
| 텍스트 입력 | `pack-text` `pack-text-name` `pack-text-count` |
| 결과 모드 | `pack-result`, `pack-result-tab[data-result=text\|phone]`, `pack-result-panel[data-result=…]` |
| 결과 텍스트 | `pack-output` `pack-output-text` `pack-output-copy` `pack-output-note` `pack-save` `pack-save-note` `pack-reveal` |
| 휴대폰으로 보내기 | `pack-cimbar` (`data-state=opening\|ready\|playing\|error`, `data-fullscreen=true\|false`) `pack-cimbar-stage` `pack-cimbar-placeholder` `pack-cimbar-start` `pack-cimbar-status` `pack-cimbar-fps` `pack-cimbar-eta` `pack-cimbar-fullscreen` `pack-cimbar-auto` `pack-cimbar-nav` `pack-cimbar-prev` `pack-cimbar-next` `pack-cimbar-index` `pack-cimbar-only-row` `pack-cimbar-only` `pack-cimbar-only-go` `pack-cimbar-only-clear` `pack-cimbar-only-note` `pack-cimbar-small` `pack-cimbar-note` |
| 기본 카메라용 QR | `pack-qr-single` `pack-qr-single-toggle` `pack-qr-frame` `pack-qr-image` `pack-qr-note` |
| 풀기 | `unpack-dropzone` `unpack-pick` `unpack-file` `unpack-file-name` `unpack-file-meta` `unpack-text` `unpack-text-clear` `unpack-source-note` `unpack-key` `unpack-key-toggle` `unpack-key-hint` `unpack-dest` `unpack-dest-pick` `unpack-submit` `unpack-progress` `unpack-progress-fill` `unpack-progress-label` `unpack-status` `unpack-reveal` |
| 목록 행 | `row-template` (안에 `[data-field=name]` `[data-field=meta]` `[data-pk=row-remove]`) |

없는 훅은 조용히 무시되므로 부분 이식도 안전하다.

### 이식할 때 주의할 점

- **드래그 앤 드롭은 Tauri 이벤트로만 받는다.** `tauri.conf.json` 의 `dragDropEnabled: true`
  때문에 윈도우에서는 HTML5 `drop` 이벤트가 웹뷰에 오지 않고, 온다 해도 브라우저 이벤트는
  절대 경로를 주지 않는다. `main.js` 의 `onDragDropEvent` 배선을 그대로 두면 된다.
- **`[hidden] { display: none !important }` 규칙을 지운다면 대체 수단이 필요하다.** 브라우저
  기본 스타일의 `[hidden]` 은 작성자 스타일보다 약해서, `.panel { display: flex }` 같은 규칙
  하나만으로도 숨겨야 할 패널이 그대로 보인다. JS 가 여러 훅을 `hidden` 으로 토글한다.
- **`main()` 은 한 번만 돌아야 한다.** `main.js` 끝의 `readyState` 검사와 `{ once: true }` 를
  건드리지 말 것. 배선이 두 번 돌면 '보기' 토글처럼 상태를 뒤집는 핸들러가 두 번 불려서 아무
  일도 안 한 것처럼 보인다.
- **결과 텍스트 영역은 등폭 글꼴로 둔다.** armor 본문은 76자 고정폭이라 등폭이어야 줄이
  가지런히 맞고 "온전히 복사됐다" 는 느낌을 준다.
- **화면 코드 판은 테마와 상관없이 검은 바탕이어야 한다.** cimbar 는 검은 바탕 위에 색 타일을
  그리고, 네 귀의 표지(흰 사각형)가 검은 테두리 안에 서야 휴대폰이 코드를 찾는다. `.cimbar-stage`
  의 `#000` 배경과 둘레 여백(패딩)을 목업 값으로 덮어쓰지 말 것. 캔버스의 실제 크기(1040×1040)는
  워커가 정하고, 화면에 그리는 크기는 `main.js` 가 `.cimbar-stage` 에 `--cimbar-code` 로 적는다.
  CSS 로 따로 줄이거나 늘리지 말 것 — 크기가 [속도를 가른다](#코드의-크기--속도는-여기서-갈린다).
- **QR 판은 어두운 테마에서도 흰 바탕이어야 한다.** 색을 반전한 QR 은 휴대폰 기본 카메라가
  읽지 못한다. `.qr-frame` 의 흰 배경과 `.qr-image` 의 `image-rendering: pixelated`, 고대비
  모드용 `forced-color-adjust: none` 을 목업 값으로 덮어쓰지 말 것. 확대 배율은 `main.js` 가
  `png_modules` 의 정수 배로 인라인 지정한다.
- **전체 화면은 `data-fullscreen` 하나로 그린다.** `main.js` 는 `pack-cimbar` 에 그 속성만 적고
  창을 키운다(`setFullscreen`). 무엇을 숨기고 판을 얼마나 키울지는 CSS 가 정하므로, 목업을 이식할
  때 `.cimbar[data-fullscreen="true"]` 규칙도 함께 옮긴다.

## 폰트

`src/fonts/` 에 Noto Sans KR 과 Roboto 를 자체 호스팅한다. 데스크탑 앱은 오프라인에서도 떠야
하고 Tauri 의 기본 CSP 가 원격 리소스를 막으므로 `fonts.googleapis.com` 을 걸 수 없다. Google 이
나눠 주는 unicode-range 서브셋을 그대로 가져왔기 때문에 WebView 는 실제로 화면에 나온 글자의
조각만 읽어 들인다. 다시 받으려면 `python scripts/fetch-fonts.py`.

가독성 조정: 본문 15px / 행간 1.6 / 한글 자간 −0.01em, 숫자에는 Roboto + `tabular-nums` 를
써서 파일 크기가 바뀔 때 자릿수가 흔들리지 않게 했다.
