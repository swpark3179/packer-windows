//! 작은 컨테이너를 폰의 **기본 카메라** 로 옮기는 QR 코드 한 장.
//!
//! 화면 전송의 본길은 cimbar 다 ([`crate::cimbar`]) — 크기에 상관없이 Packer Scanner 앱이 받는다.
//! 이 QR 은 앱이 없는 폰을 위한 곁길이다. 결과물이 텍스트라서 그대로 그림으로 옮길 수 있고, 폰의
//! 기본 카메라 앱으로 비추면 armor 텍스트가 그대로 나온다. 그걸 복사해 다른 기기의 Packer 에
//! 붙여넣으면 파일이 돌아온다.
//!
//! 예전에는 큰 컨테이너를 `#2/5` 같은 번호를 단 조각 여러 장으로 나눠 보여 주었다. 지금은 **한 장에
//! 들어갈 때만** 만든다. 조각을 이어 붙이는 일은 cimbar 가 훨씬 빠르고 덜 번거롭게 한다. 예전에
//! 만든 조각 텍스트는 리더([`crate::armor`])가 여전히 받는다.
//!
//! 담는 양보다 **모듈 크기**가 중요하다. 화면에 띄운 그림을 폰으로 찍는 것이 전제이기 때문이다.
//!
//! - 담을 수 있는 가장 튼튼한 ECC 등급을 고른다 (H → Q → M → L 순으로 시도).
//! - 한 변이 [`MAX_MODULES`] 를 넘으면 만들지 않는다.
//! - PNG 을 **1모듈 = 1픽셀**로 그린다. 확대는 화면 쪽에서 정수 배율로만 한다. 배율에 소수점이
//!   붙으면 모듈 폭이 1px/2px 로 들쭉날쭉해져 초점이 맞아도 인식되지 않는다.
//!
//! 텍스트에는 ASCII 만 넣는다. 바이트 모드 QR 에는 믿을 수 있는 문자셋 선언이 없어서 — 디코더마다
//! ISO-8859-1 이나 UTF-8 로 제각기 짐작한다 — 한글을 넣으면 기기에 따라 깨진다. 우리 payload 는
//! 전부 ASCII 라 어느 해석으로 읽어도 바이트가 같다. 한국어 안내는 UI 에만 둔다.

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use qrcode::{Color, EcLevel, QrCode};
use serde::Serialize;

use crate::armor;
use crate::error::{Error, Result};

// ---------------------------------------------------------------- 한도

/// 한 변의 모듈 수 상한. 버전 40 이 177, 버전 25 가 117 이다.
///
/// **이 값이 인식률을 쥐고 있다.** 화면에 555px 로 띄우면 버전 40(177모듈)은 모듈 하나가 3.1px,
/// 96 DPI 기준 0.79mm 다. 그 크기에서는 초점이 맞아도 폰이 놓치는 일이 잦았다. 125 면 본문 약
/// 1,000자 — 컨테이너 약 700바이트 — 까지 한 장에 든다.
const MAX_MODULES: usize = 125;

/// 규격이 요구하는 조용한 여백(modules). 이게 없으면 어떤 디코더도 심볼을 찾지 못한다.
///
/// CSS 패딩으로 대신할 수 없다. 패딩은 픽셀 고정인데 모듈 크기는 화면 배율에 따라 변하고,
/// 화면을 캡처해 잘라내면 아예 사라진다. 그림 안에 구워 둬야 어디로 옮겨도 살아남는다.
const QUIET_MODULES: usize = 4;

/// 오류 정정 등급을 튼튼한 것부터. 담을 수 있는 가장 앞의 등급을 쓴다.
const LEVELS: [EcLevel; 4] = [EcLevel::H, EcLevel::Q, EcLevel::M, EcLevel::L];

/// QR 한 장을 만들어 볼 만한 armor 텍스트 크기 상한. 이보다 크면 인코딩해 보지 않고 넘긴다 —
/// 한 장 상한(본문 약 1,000자)보다 넉넉히 위에 둔다.
pub const SOURCE_LIMIT: u64 = 4 * 1024;

// ---------------------------------------------------------------- 결과

/// 화면에 띄울 QR 한 장.
#[derive(Debug, Serialize)]
pub struct QrImage {
    /// `data:image/png;base64,` 뒤에 그대로 붙일 Base64 PNG.
    pub png_base64: String,
    /// 여백까지 포함한 한 변의 모듈 수. 1모듈 = 1픽셀이므로 PNG 한 변의 픽셀 수와 같다.
    pub png_modules: usize,
    /// 오류 정정 등급: `"L"` | `"M"` | `"Q"` | `"H"`.
    pub ec_level: String,
    /// 담은 텍스트 바이트 수.
    pub text_bytes: usize,
}

/// armor 텍스트를 QR 한 장으로 그린다. 한 장에 들어가지 않으면 `Ok(None)` 이다 — 실패가 아니라
/// "기본 카메라로 옮길 만한 크기가 아니다" 라는 뜻이다.
///
/// 시작·끝 표시 사이의 본문을 **한 줄로** 다시 감싼다. 파일의 76자 줄바꿈은 QR 에서 자리만 먹고,
/// 폰 카메라 앱이 줄바꿈을 다루는 방식도 제각각이다.
pub fn single(armored: &str) -> Result<Option<QrImage>> {
    let body = armor::body_of(armored)?;
    let text = armor::wrap_single_line(&body);
    for level in LEVELS {
        // DataTooLong 이면 다음 등급으로. 이 판정이 용량 표를 대신한다.
        let Ok(code) = QrCode::with_error_correction_level(text.as_bytes(), level) else {
            continue;
        };
        if code.width() > MAX_MODULES {
            continue;
        }
        return Ok(Some(QrImage {
            png_base64: BASE64.encode(to_png(&code)?),
            png_modules: code.width() + 2 * QUIET_MODULES,
            ec_level: level_name(level).to_string(),
            text_bytes: text.len(),
        }));
    }
    Ok(None)
}

/// 모듈 격자를 1비트 회색조 PNG 로 그린다. 1모듈 = 1픽셀.
///
/// 8비트로 그려도 파일 크기는 거의 같지만(deflate 가 흡수한다) 원본 버퍼가 8배 커진다. 1비트가
/// 흑백 격자에 정확히 맞는 표현이고 어떤 뷰어·프린터든 그대로 읽는다.
fn to_png(code: &QrCode) -> Result<Vec<u8>> {
    let modules = code.width();
    let side = modules + 2 * QUIET_MODULES;
    let row_bytes = side.div_ceil(8);

    // 1비트 회색조에서 표본 0이 검정, 1이 흰색이다. 흰 종이에서 시작해 어두운 칸의 비트만 지운다.
    let blank = vec![0xFFu8; row_bytes];
    let mut raw = Vec::with_capacity(row_bytes * side);
    for _ in 0..QUIET_MODULES {
        raw.extend_from_slice(&blank);
    }
    for y in 0..modules {
        let mut row = blank.clone();
        for x in 0..modules {
            if code[(x, y)] == Color::Dark {
                let at = QUIET_MODULES + x;
                row[at / 8] &= !(0x80u8 >> (at % 8));
            }
        }
        raw.extend_from_slice(&row);
    }
    for _ in 0..QUIET_MODULES {
        raw.extend_from_slice(&blank);
    }
    debug_assert_eq!(raw.len(), row_bytes * side);

    let mut out = Vec::new();
    {
        let side = u32::try_from(side).map_err(|_| png_failed("그림이 너무 큽니다"))?;
        let mut encoder = png::Encoder::new(&mut out, side, side);
        encoder.set_color(png::ColorType::Grayscale);
        encoder.set_depth(png::BitDepth::One);
        // 압축·필터는 기본값(Balanced + Adaptive)을 그대로 둔다. 그림이 185×185 밖에 안 돼서
        // 가장 잘 줄이는 설정을 써도 몇 마이크로초고, 결과는 가장 작다. set_compression 은
        // 필터까지 함께 덮어쓰므로 굳이 건드리면 순서 함정만 생긴다.
        let mut writer = encoder
            .write_header()
            .map_err(|e| png_failed(&e.to_string()))?;
        writer
            .write_image_data(&raw)
            .map_err(|e| png_failed(&e.to_string()))?;
        writer.finish().map_err(|e| png_failed(&e.to_string()))?;
    }
    Ok(out)
}

fn png_failed(detail: &str) -> Error {
    Error::Internal(format!("QR 그림을 만들 수 없습니다: {detail}"))
}

fn level_name(level: EcLevel) -> &'static str {
    match level {
        EcLevel::L => "L",
        EcLevel::M => "M",
        EcLevel::Q => "Q",
        EcLevel::H => "H",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    /// 테스트용 armor 텍스트. 실제 컨테이너가 아니어도 형식만 맞으면 된다.
    ///
    /// 본문은 Base64 알파벳 64자를 골고루 섞어 만든다. `AAAA...` 처럼 대문자만 쓰면 인코더가
    /// 그 부분을 영숫자 모드로 접어 실제보다 훨씬 많이 담겨서, 용량 판단이 전부 헐거워진다.
    fn armored(body_len: usize) -> String {
        const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let body: String = (0..body_len.next_multiple_of(4))
            .map(|i| ALPHABET[(i * 37 + i / 64) % ALPHABET.len()] as char)
            .collect();
        armor::wrap_single_line(&body)
    }

    /// PNG 을 8비트 회색조 픽셀로 되읽는다. 0 = 검정, 255 = 흰색.
    fn decode_png(png_base64: &str) -> (usize, Vec<u8>) {
        let bytes = BASE64.decode(png_base64).unwrap();
        let mut decoder = png::Decoder::new(Cursor::new(bytes));
        decoder.set_transformations(png::Transformations::normalize_to_color8());
        let mut reader = decoder.read_info().unwrap();
        let mut buf = vec![0u8; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut buf).unwrap();
        assert_eq!(info.width, info.height, "QR 은 정사각형이다");
        buf.truncate((info.width * info.height) as usize);
        (info.width as usize, buf)
    }

    #[test]
    fn small_text_becomes_one_symbol_at_the_strongest_level() {
        let image = single(&armored(40)).unwrap().unwrap();
        // 작으면 가장 튼튼한 등급을 쓸 여유가 있다.
        assert_eq!(image.ec_level, "H");
    }

    #[test]
    fn about_a_thousand_characters_fit_and_more_do_not() {
        // MAX_MODULES 를 125 로 두었으므로 한 장의 상한은 버전 40 이 아니라 버전 25 쪽이다.
        assert!(single(&armored(1_000)).unwrap().is_some());
        assert!(single(&armored(3_000)).unwrap().is_none());
    }

    #[test]
    fn the_symbol_stays_under_the_module_cap() {
        for len in [40usize, 400, 1_000] {
            let image = single(&armored(len)).unwrap().unwrap();
            assert!(
                image.png_modules <= MAX_MODULES + 2 * QUIET_MODULES,
                "len={len} 에서 {}모듈",
                image.png_modules
            );
        }
    }

    #[test]
    fn the_source_limit_is_above_what_one_symbol_holds() {
        // 이 상한이 한 장에 드는 것보다 작으면 들어갈 것도 시도조차 하지 않는다.
        assert!(armored(1_000).len() as u64 <= SOURCE_LIMIT);
    }

    #[test]
    fn png_is_a_1bit_grayscale_image_with_a_quiet_zone() {
        let image = single(&armored(200)).unwrap().unwrap();
        let image = &image;

        let bytes = BASE64.decode(&image.png_base64).unwrap();
        let decoder = png::Decoder::new(Cursor::new(bytes));
        let reader = decoder.read_info().unwrap();
        assert_eq!(reader.info().bit_depth, png::BitDepth::One);
        assert_eq!(reader.info().color_type, png::ColorType::Grayscale);
        assert_eq!(reader.info().width as usize, image.png_modules);

        let (side, pixels) = decode_png(&image.png_base64);
        assert_eq!(side, image.png_modules);

        // 여백 4모듈이 사방으로 흰색이어야 한다. 없으면 디코더가 심볼을 찾지 못한다.
        for y in 0..side {
            for x in 0..side {
                let in_quiet = x < QUIET_MODULES
                    || y < QUIET_MODULES
                    || x >= side - QUIET_MODULES
                    || y >= side - QUIET_MODULES;
                if in_quiet {
                    assert_eq!(
                        pixels[y * side + x],
                        255,
                        "여백이 흰색이 아니다: ({x}, {y})"
                    );
                }
            }
        }
        // 왼쪽 위 파인더 패턴의 첫 모듈은 검정이다.
        assert_eq!(pixels[QUIET_MODULES * side + QUIET_MODULES], 0);
    }

    #[test]
    fn rejects_text_that_is_not_a_container() {
        assert!(matches!(single("그냥 메모"), Err(Error::NotContainer)));
    }
}
