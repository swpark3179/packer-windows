//! 화면 전송 묶음 봉투(`PKC1`)의 **계약 테스트**.
//!
//! 봉투는 Rust(`src/cimbar.rs`)가 만들고 자바스크립트(`mobile/www/segments.js`)가 읽는다. 한쪽만
//! 배치를 바꾸면 cimbar 는 파일을 멀쩡히 넘겨주는데 폰이 "우리 묶음이 아니다" 라며 버리거나, 더
//! 나쁘게는 엉뚱한 offset 에 이어 붙여 마지막 SHA-256 에서야 실패한다.
//!
//! 그래서 골든 픽스처를 저장소에 커밋해 두고 양쪽에서 붙잡는다.
//!
//! - 여기(Rust): 지금 코드가 만든 묶음이 픽스처와 **바이트 단위로 같은지** 본다.
//! - 저쪽(`mobile/tests/segments.test.js`): 같은 픽스처를 **읽어 모아** 원본이 나오는지 본다.
//!
//! 형식을 일부러 바꿨다면 픽스처를 다시 만든다:
//!
//! ```bash
//! cargo test --test cimbar_format -- --ignored write_the_golden_fixture
//! ```
//!
//! 그리고 **모바일 테스트를 반드시 함께 돌린다.** 픽스처만 갈아 끼우면 두 구현이 어긋난 채로
//! 양쪽 테스트가 통과한다.

use std::fs;
use std::path::PathBuf;

use packer_lib::cimbar::{Segments, HEADER_LEN, MAGIC, VERSION};
use sha2::{Digest, Sha256};

const ALSO_FIX: &str =
    "묶음 봉투 형식이 바뀌었다. mobile/www/segments.js 와 골든 픽스처도 함께 고쳐야 한다.";

/// 픽스처가 담는 컨테이너와 묶음 크기. 값을 바꾸면 픽스처를 다시 만들어야 한다.
const SOURCE_LEN: usize = 1_000;
const SEGMENT_SIZE: usize = 300;

fn fixture_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .join("mobile/tests/fixtures/cimbar-envelope.json")
}

/// 결정적인 소스 바이트.
fn source() -> Vec<u8> {
    (0..SOURCE_LEN)
        .map(|i| ((i * 251 + i / 97) % 256) as u8)
        .collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn segments() -> Segments {
    Segments::with_segment_size(source(), SEGMENT_SIZE).unwrap()
}

/// 픽스처를 JSON 으로 적는다. 의존성을 늘리지 않으려고 직렬화는 손으로 한다 — 모양이 단순하고,
/// 이 파일이 계약 자체라서 눈으로 읽히는 편이 낫다.
fn render(segs: &Segments) -> String {
    let items: Vec<String> = (0..segs.count())
        .map(|i| {
            let info = segs.info(i).unwrap();
            format!(
                "    {{ \"name\": \"{}\", \"encodeId\": {}, \"bytes\": \"{}\" }}",
                info.name,
                info.encode_id,
                hex(&segs.segment(i).unwrap())
            )
        })
        .collect();
    format!(
        concat!(
            "{{\n",
            "  \"_\": \"골든 픽스처 — src-tauri/tests/cimbar_format.rs 가 만든다. 손으로 고치지 말 것.\",\n",
            "  \"source\": \"{}\",\n",
            "  \"sha256\": \"{}\",\n",
            "  \"segmentSize\": {},\n",
            "  \"segments\": [\n{}\n  ]\n",
            "}}\n"
        ),
        hex(&source()),
        hex(&segs.sha256()),
        SEGMENT_SIZE,
        items.join(",\n"),
    )
}

#[test]
#[ignore = "픽스처를 일부러 다시 만들 때만 돈다"]
fn write_the_golden_fixture() {
    fs::write(fixture_path(), render(&segments())).unwrap();
    println!("픽스처를 다시 만들었다: {}", fixture_path().display());
}

#[test]
fn segments_match_the_golden_fixture_byte_for_byte() {
    let golden = fs::read_to_string(fixture_path()).expect("골든 픽스처를 찾을 수 없다");
    assert_eq!(render(&segments()), golden, "{ALSO_FIX}");
}

#[test]
fn the_header_layout_is_what_the_phone_reads() {
    let segs = segments();
    assert_eq!(segs.count(), 4);
    let src = source();
    for i in 0..segs.count() {
        let seg = segs.segment(i).unwrap();
        assert_eq!(&seg[0..4], &MAGIC, "{ALSO_FIX}");
        assert_eq!(seg[4], VERSION, "{ALSO_FIX}");
        assert_eq!(u16::from_le_bytes([seg[6], seg[7]]) as usize, i);
        assert_eq!(u16::from_le_bytes([seg[8], seg[9]]), 4);
        let total = u64::from_le_bytes(seg[16..24].try_into().unwrap());
        let offset = u64::from_le_bytes(seg[24..32].try_into().unwrap()) as usize;
        assert_eq!(total, SOURCE_LEN as u64);
        assert_eq!(offset, i * SEGMENT_SIZE);
        let body = &seg[HEADER_LEN..];
        assert_eq!(body, &src[offset..offset + body.len()]);
        assert_eq!(&seg[32..64], Sha256::digest(&src).as_slice());
        assert_eq!(&seg[64..96], Sha256::digest(body).as_slice());
    }
}
