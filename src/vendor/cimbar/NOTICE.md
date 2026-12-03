# libcimbar v0.6.9 — 화면 전송(cimbar) 인코더·디코더

PC 가 화면에 그리는 cimbar 코드와 폰이 카메라로 읽는 cimbar 코드는 모두 이 WASM 하나로
만든다. libcimbar 의 공식 릴리스 파일을 **한 바이트도 고치지 않고** 이름까지 그대로 옮겨
두었다. 앱의 송수신 JS(`cimbar-*.js`)는 이 패키지의 C API 를 직접 부르는 우리 코드이고,
upstream 의 `send.js`·`recv.js` 는 싣지 않는다.

| 항목 | 값 |
| --- | --- |
| 프로젝트 | https://github.com/sz3/libcimbar (MPL-2.0, 전문은 `LICENSE`) |
| 릴리스 | v0.6.9 — https://github.com/sz3/libcimbar/releases/tag/v0.6.9 |
| 소스 커밋 | `0eee8920f9c35188b29e81ec995bb7cac2216de1` |
| 받은 파일 | `cimbar.wasm.tar.gz` |
| tarball sha256 | `f847edd99779583dcca75b37d39cfe1f557f4fadb68638c5e8b6d6f0ef14ada0` |

옮긴 파일:

| 파일 | sha256 |
| --- | --- |
| `cimbar_js.2026-11-18T0531.js` | `e8fc0824dcccbf9d2e2f3bdeb7704c3d4243714bfea317164beebd4a27a463de` |
| `cimbar_js.2026-11-18T0531.wasm` | `d9d789af5429a70fcd1ae1f62e0c4a5b0034d37fda4446dcdea8a8cc365c03b7` |

WASM 안에 함께 링크된 라이브러리(wirehair, zstd, libcorrect, OpenCV 등)의 라이선스는
`THIRD_PARTY.md` 에 있다. MPL-2.0 대상 파일의 소스는 위 릴리스·커밋에서 받을 수 있다.

올릴 때는 새 릴리스의 `cimbar.wasm.tar.gz` 에서 `cimbar_js.*.js` / `cimbar_js.*.wasm` 두 개를
꺼내 `src/vendor/cimbar/` 와 `mobile/www/vendor/cimbar/` 양쪽을 같이 갈고, 이 표와 두 앱의
`CIMBAR_GLUE` 경로를 고친 뒤 테스트를 돌린다 — 테스트가 이 표의 해시와 실제 파일을 맞춰 본다.
