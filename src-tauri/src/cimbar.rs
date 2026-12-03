//! 화면 전송(cimbar) 용 묶음 나누기.
//!
//! PC 는 컨테이너를 [cimbar](https://github.com/sz3/libcimbar) 코드로 화면에 흘리고 폰은 카메라로
//! 읽는다. cimbar 는 fountain 부호(wirehair)와 Reed-Solomon 을 품고 있어서 순서도 손실도 신경 쓸
//! 필요가 없다. 다만 한 번의 전송에 담는 파일 크기를 **25비트**로 적으므로 약 32 MiB 를 넘을 수
//! 없고, 브라우저 WASM 의 힙(128 MiB 고정) 안에서 조립하려면 그보다 한참 작아야 안전하다.
//!
//! 그래서 컨테이너를 [`SEGMENT_BYTES`] 씩 잘라 **묶음** 마다 cimbar 파일 하나로 보낸다. 묶음 앞에는
//! 96바이트 봉투를 붙여, 폰이 어느 컨테이너의 몇 번째 조각인지 알고 따로따로 검증할 수 있게 한다:
//!
//! ```text
//! 0   4  "PKC1"
//! 4   1  version (1)
//! 5   1  flags (0)
//! 6   2  index  (u16 LE, 0부터)
//! 8   2  count  (u16 LE)
//! 10  6  0 (예약)
//! 16  8  컨테이너 전체 길이 (u64 LE)
//! 24  8  이 묶음의 offset   (u64 LE)
//! 32 32  컨테이너 전체 SHA-256
//! 64 32  이 묶음 본문 SHA-256
//! 96  …  본문
//! ```
//!
//! **이 배치는 폰과의 계약이다** (`mobile/www/segments.js`). `tests/cimbar_format.rs` 가 골든
//! 픽스처를 만들어 폰 테스트가 그대로 읽게 한다 — 한쪽만 고치면 그 테스트가 깨진다.
//!
//! 보내는 것은 armor 텍스트가 아니라 **되돌린 원시 컨테이너 바이트**다. Base64 한 겹이 33% 를 더
//! 보태기 때문이다. 폰은 다 모은 뒤 다시 armor 로 감싸 `.txt` 를 똑같이 만들어 낸다.

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::error::{Error, Result};

/// 봉투 매직.
pub const MAGIC: [u8; 4] = *b"PKC1";
/// 봉투 형식 판.
pub const VERSION: u8 = 1;
/// 봉투 길이.
pub const HEADER_LEN: usize = 96;

/// 묶음 하나의 본문 크기.
///
/// - cimbar 한 전송의 상한(약 32 MiB)보다 한참 작다. 폰의 조립기는 진행 중인 묶음을 최대 8개까지
///   WASM 힙(128 MiB)에 들고 있을 수 있어야 한다 — PC 가 묶음을 넘겨도 폰의 진행이 이어진다.
/// - mode B 로 약 850프레임, 15 fps 로 1분 남짓이다. 놓쳐도 다음 바퀴의 손해가 1분이다.
/// - **3의 배수**다. 폰이 묶음 단위로 Base64 를 이어 붙여도 컨테이너 전체를 한 번에 옮긴 것과
///   같은 armor 가 나온다.
pub const SEGMENT_BYTES: usize = 6 * 1024 * 1024;

// 위 두 약속은 컴파일할 때 지킨다 — 어기면 빌드가 깨진다.
const _: () = assert!(SEGMENT_BYTES % 3 == 0, "묶음 크기는 3의 배수여야 한다");
const _: () = assert!(
    SEGMENT_BYTES < 32 * 1024 * 1024,
    "cimbar 한 전송의 상한(25비트) 아래여야 한다"
);

/// 화면 전송으로 보낼 수 있는 컨테이너 크기 상한.
///
/// cimbar 자체가 아니라 **폰 메모리** 때문에 있는 값이다. 폰은 다 모을 때까지 묶음을 메모리에 들고
/// 있다. 15 fps 기준 약 22분 걸리는 크기이기도 하다. 올리려면 폰이 묶음을 디스크에 내려놓게 해야
/// 한다.
pub const MAX_TOTAL_BYTES: u64 = 128 * 1024 * 1024;

/// mode B 프레임 하나가 실어 나르는 파일 바이트. fountain 청크 12개 × (625 − 머리말 6).
///
/// 화면이 묶음 하나에 몇 프레임이 드는지 어림하는 데 쓴다. 실측(E2E): 6 MiB 묶음에 852프레임,
/// 이 값으로 계산하면 848.
pub const FRAME_PAYLOAD_BYTES: usize = 7428;

/// 묶음 하나의 요약. 화면이 묶음을 고르고 시간을 어림하는 데 쓴다.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct SegmentInfo {
    pub index: usize,
    /// 봉투를 뺀 본문 크기.
    pub bytes: usize,
    /// libcimbar 의 encode_id (7비트). 같은 묶음은 언제나 같은 값이라, PC 가 그 묶음으로 돌아와도
    /// 폰이 모아 둔 블록과 이어진다.
    pub encode_id: u8,
    /// cimbar 에 실어 보내는 파일 이름 (정보용).
    pub name: String,
    /// 이만큼 보여 주면 폰이 다 모을 만하다는 어림 (손실이 없을 때).
    pub frames_needed: usize,
}

/// 화면이 받는 나눔 전체.
#[derive(Debug, Serialize, Clone)]
pub struct CimbarPlan {
    pub total_bytes: u64,
    pub segment_bytes: usize,
    pub segments: Vec<SegmentInfo>,
    /// 컨테이너 SHA-256 앞 8바이트 (16진수). 화면이 "같은 묶음인지" 보여 줄 때 쓴다.
    pub fingerprint: String,
    pub limit_bytes: u64,
}

/// 나눌 컨테이너 하나.
pub struct Segments {
    data: Vec<u8>,
    sha: [u8; 32],
    segment_bytes: usize,
}

impl Segments {
    pub fn new(data: Vec<u8>) -> Result<Self> {
        Self::with_segment_size(data, SEGMENT_BYTES)
    }

    /// 묶음 크기를 정해서 나눈다. 테스트와 골든 픽스처가 작은 묶음을 만들 때 쓴다.
    pub fn with_segment_size(data: Vec<u8>, segment_bytes: usize) -> Result<Self> {
        if data.is_empty() {
            return Err(Error::Internal("보낼 내용이 없습니다".to_string()));
        }
        if data.len() as u64 > MAX_TOTAL_BYTES {
            return Err(Error::Internal(format!(
                "화면 전송으로 보내기에는 너무 큽니다 ({} MiB 까지). 파일로 저장해 옮겨 주세요.",
                MAX_TOTAL_BYTES / (1024 * 1024)
            )));
        }
        if segment_bytes == 0 || segment_bytes % 3 != 0 {
            return Err(Error::Internal(format!(
                "묶음 크기는 3의 배수여야 합니다: {segment_bytes}"
            )));
        }
        let count = data.len().div_ceil(segment_bytes);
        if count > usize::from(u16::MAX) {
            return Err(Error::Internal("묶음이 너무 많습니다".to_string()));
        }
        let sha: [u8; 32] = Sha256::digest(&data).into();
        Ok(Self {
            data,
            sha,
            segment_bytes,
        })
    }

    pub fn count(&self) -> usize {
        self.data.len().div_ceil(self.segment_bytes)
    }

    pub fn total_bytes(&self) -> u64 {
        self.data.len() as u64
    }

    pub fn sha256(&self) -> [u8; 32] {
        self.sha
    }

    pub fn fingerprint(&self) -> String {
        hex(&self.sha[..8])
    }

    fn range(&self, index: usize) -> Result<(usize, usize)> {
        if index >= self.count() {
            return Err(Error::Internal(format!("{}번 묶음이 없습니다", index + 1)));
        }
        let start = index * self.segment_bytes;
        let end = (start + self.segment_bytes).min(self.data.len());
        Ok((start, end))
    }

    /// 묶음의 encode_id. 컨테이너마다 출발점을 달리해, 같은 폰이 방금 받은 다른 컨테이너의 묶음과
    /// 번호가 겹칠 일을 줄인다. 이웃한 묶음은 이웃한 값이라 폰 조립기의 칸(`id & 7`)이 다르다.
    pub fn encode_id(&self, index: usize) -> u8 {
        ((usize::from(self.sha[0]) + index) & 0x7F) as u8
    }

    pub fn file_name(&self, index: usize) -> String {
        format!(
            "packer-{}-{}of{}.pkc",
            self.fingerprint(),
            index + 1,
            self.count()
        )
    }

    /// 봉투를 붙인 묶음 하나. 이 바이트가 그대로 cimbar 파일 하나가 된다.
    pub fn segment(&self, index: usize) -> Result<Vec<u8>> {
        let (start, end) = self.range(index)?;
        let body = &self.data[start..end];
        let mut out = Vec::with_capacity(HEADER_LEN + body.len());
        out.extend_from_slice(&MAGIC);
        out.push(VERSION);
        out.push(0);
        out.extend_from_slice(&(index as u16).to_le_bytes());
        out.extend_from_slice(&(self.count() as u16).to_le_bytes());
        out.extend_from_slice(&[0u8; 6]);
        out.extend_from_slice(&self.total_bytes().to_le_bytes());
        out.extend_from_slice(&(start as u64).to_le_bytes());
        out.extend_from_slice(&self.sha);
        out.extend_from_slice(&Sha256::digest(body));
        debug_assert_eq!(out.len(), HEADER_LEN);
        out.extend_from_slice(body);
        Ok(out)
    }

    pub fn info(&self, index: usize) -> Result<SegmentInfo> {
        let (start, end) = self.range(index)?;
        let bytes = end - start;
        Ok(SegmentInfo {
            index,
            bytes,
            encode_id: self.encode_id(index),
            name: self.file_name(index),
            frames_needed: frames_needed(HEADER_LEN + bytes),
        })
    }

    pub fn plan(&self) -> CimbarPlan {
        CimbarPlan {
            total_bytes: self.total_bytes(),
            segment_bytes: self.segment_bytes,
            segments: (0..self.count())
                .map(|i| self.info(i).expect("범위 안의 묶음"))
                .collect(),
            fingerprint: self.fingerprint(),
            limit_bytes: MAX_TOTAL_BYTES,
        }
    }
}

/// `bytes` 를 다 실어 나르는 데 드는 프레임 수의 어림. fountain 부호는 블록 수보다 한두 개를 더
/// 받아야 풀리므로 한 장을 더한다.
pub fn frames_needed(bytes: usize) -> usize {
    bytes.div_ceil(FRAME_PAYLOAD_BYTES) + 1
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn data(len: usize) -> Vec<u8> {
        (0..len).map(|i| (i * 31 + i / 251) as u8).collect()
    }

    fn u16_at(b: &[u8], at: usize) -> u16 {
        u16::from_le_bytes([b[at], b[at + 1]])
    }

    fn u64_at(b: &[u8], at: usize) -> u64 {
        u64::from_le_bytes(b[at..at + 8].try_into().unwrap())
    }

    #[test]
    fn envelope_layout_matches_the_contract() {
        let src = data(10);
        let segs = Segments::with_segment_size(src.clone(), 6).unwrap();
        assert_eq!(segs.count(), 2);

        let second = segs.segment(1).unwrap();
        assert_eq!(&second[0..4], b"PKC1");
        assert_eq!(second[4], VERSION);
        assert_eq!(second[5], 0);
        assert_eq!(u16_at(&second, 6), 1);
        assert_eq!(u16_at(&second, 8), 2);
        assert_eq!(&second[10..16], &[0u8; 6]);
        assert_eq!(u64_at(&second, 16), 10);
        assert_eq!(u64_at(&second, 24), 6);
        assert_eq!(&second[32..64], Sha256::digest(&src).as_slice());
        assert_eq!(&second[64..96], Sha256::digest(&src[6..]).as_slice());
        assert_eq!(&second[HEADER_LEN..], &src[6..]);
    }

    #[test]
    fn segments_concatenate_back_to_the_container() {
        let src = data(1000);
        let segs = Segments::with_segment_size(src.clone(), 99).unwrap();
        assert_eq!(segs.count(), 11);
        let mut joined = Vec::new();
        for i in 0..segs.count() {
            joined.extend_from_slice(&segs.segment(i).unwrap()[HEADER_LEN..]);
        }
        assert_eq!(joined, src);
        // 마지막 묶음만 짧다.
        assert_eq!(segs.info(10).unwrap().bytes, 10);
    }

    #[test]
    fn boundaries_of_the_real_segment_size() {
        let exact = Segments::new(data(SEGMENT_BYTES)).unwrap();
        assert_eq!(exact.count(), 1);
        let over = Segments::new(data(SEGMENT_BYTES + 1)).unwrap();
        assert_eq!(over.count(), 2);
        assert_eq!(over.info(1).unwrap().bytes, 1);
    }

    #[test]
    fn refuses_what_it_cannot_send() {
        assert!(Segments::new(Vec::new()).is_err());
        assert!(
            Segments::with_segment_size(data(10), 4).is_err(),
            "3의 배수가 아니다"
        );
        assert!(Segments::new(data(10)).unwrap().segment(1).is_err());
    }

    #[test]
    fn refuses_more_than_the_limit() {
        // 상한을 한 바이트 넘는 버퍼를 실제로 만들지 않고는 경계를 볼 수 없다 (128 MiB, 테스트로는
        // 감당할 만하다).
        let too_big = vec![0u8; MAX_TOTAL_BYTES as usize + 1];
        match Segments::new(too_big) {
            Err(Error::Internal(msg)) => assert!(msg.contains("MiB"), "{msg}"),
            Err(other) => panic!("다른 오류: {other:?}"),
            Ok(_) => panic!("상한을 넘었는데 받았다"),
        }
    }

    #[test]
    fn encode_ids_are_stable_and_neighbours_use_different_slots() {
        let segs = Segments::with_segment_size(data(300), 30).unwrap();
        let again = Segments::with_segment_size(data(300), 30).unwrap();
        for i in 0..segs.count() {
            assert_eq!(segs.encode_id(i), again.encode_id(i), "같은 묶음은 같은 id");
            assert!(segs.encode_id(i) < 128);
        }
        for i in 1..segs.count() {
            // 폰 조립기는 `id & 7` 칸에 담는다. 이웃끼리 칸이 같으면 PC 가 넘길 때마다 진행을 잃는다.
            assert_ne!(segs.encode_id(i) & 7, segs.encode_id(i - 1) & 7);
        }
    }

    #[test]
    fn plan_lists_every_segment() {
        let segs = Segments::with_segment_size(data(100), 30).unwrap();
        let plan = segs.plan();
        assert_eq!(plan.total_bytes, 100);
        assert_eq!(plan.segments.len(), 4);
        assert_eq!(plan.fingerprint.len(), 16);
        assert_eq!(plan.limit_bytes, MAX_TOTAL_BYTES);
        assert_eq!(plan.segments[3].bytes, 10);
        assert!(plan.segments[0].name.ends_with("-1of4.pkc"));
    }

    #[test]
    fn frame_estimate_matches_the_measured_full_segment() {
        // E2E 에서 6 MiB + 봉투 묶음이 852프레임 만에 풀렸다 (처리 중이던 프레임까지 센 값).
        let est = frames_needed(SEGMENT_BYTES + HEADER_LEN);
        assert!((840..=860).contains(&est), "{est}");
    }
}
