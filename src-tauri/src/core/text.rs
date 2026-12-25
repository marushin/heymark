//! Bytes <-> text: encoding detection, line endings and content versions.

use encoding_rs::EUC_KR;

pub const UTF8: &str = "utf-8";
pub const UTF8_BOM: &str = "utf-8-bom";
pub const UTF16LE: &str = "utf-16le";
pub const UTF16BE: &str = "utf-16be";
/// Decoded as windows-949 (CP949), the superset of EUC-KR that Korean Windows writes.
pub const CP949: &str = "cp949";

/// Text with `\n` line endings, plus what is needed to write it back the way it was.
#[derive(Debug, Clone, PartialEq)]
pub struct Decoded {
    pub text: String,
    pub encoding: &'static str,
    pub crlf: bool,
}

/// Identifies file content. Two reads with the same version hold the same bytes, so a file
/// that was only touched (sync client, backup tool) does not count as changed.
pub fn version_of(bytes: &[u8]) -> String {
    format!("{:016x}-{}", fnv1a(bytes), bytes.len())
}

/// 64-bit FNV-1a. Stable across builds, which file names in the history folder rely on.
pub fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, b| {
        (hash ^ u64::from(*b)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

/// Decode a file. Never lossy: bytes that fit no supported encoding are an error, because a
/// lossy decode would be written back over the original.
pub fn decode(bytes: &[u8]) -> Result<Decoded, String> {
    let (text, encoding) = if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        let s = std::str::from_utf8(rest).map_err(|_| unsupported())?;
        (s.to_string(), UTF8_BOM)
    } else if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        (decode_utf16(rest, u16::from_le_bytes)?, UTF16LE)
    } else if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        (decode_utf16(rest, u16::from_be_bytes)?, UTF16BE)
    } else if let Ok(s) = std::str::from_utf8(bytes) {
        (s.to_string(), UTF8)
    } else if bytes.contains(&0) {
        return Err("텍스트 파일이 아닙니다.".to_string());
    } else {
        let s = EUC_KR
            .decode_without_bom_handling_and_without_replacement(bytes)
            .ok_or_else(unsupported)?;
        (s.into_owned(), CP949)
    };

    // A file with mixed endings gets the more common one when it is saved.
    let total = text.matches('\n').count();
    let with_cr = text.matches("\r\n").count();
    let crlf = with_cr > total - with_cr;
    let text = if with_cr > 0 {
        text.replace("\r\n", "\n")
    } else {
        text
    };
    Ok(Decoded {
        text,
        encoding,
        crlf,
    })
}

/// Encode text for writing. `None` means the text has characters the encoding cannot hold.
pub fn encode(text: &str, encoding: &str, crlf: bool) -> Option<Vec<u8>> {
    let text = if crlf {
        text.replace("\r\n", "\n").replace('\n', "\r\n")
    } else {
        text.to_string()
    };
    match encoding {
        UTF8_BOM => Some([&[0xEF, 0xBB, 0xBF], text.as_bytes()].concat()),
        UTF16LE => Some(encode_utf16(&text, [0xFF, 0xFE], u16::to_le_bytes)),
        UTF16BE => Some(encode_utf16(&text, [0xFE, 0xFF], u16::to_be_bytes)),
        CP949 => {
            let (bytes, _, unmappable) = EUC_KR.encode(&text);
            (!unmappable).then(|| bytes.into_owned())
        }
        _ => Some(text.into_bytes()),
    }
}

fn unsupported() -> String {
    "지원하지 않는 문자 인코딩입니다. UTF-8, UTF-16, CP949(EUC-KR) 파일만 열 수 있습니다."
        .to_string()
}

fn decode_utf16(bytes: &[u8], read: fn([u8; 2]) -> u16) -> Result<String, String> {
    if !bytes.len().is_multiple_of(2) {
        return Err(unsupported());
    }
    let units = bytes.chunks_exact(2).map(|c| read([c[0], c[1]]));
    char::decode_utf16(units)
        .collect::<Result<String, _>>()
        .map_err(|_| unsupported())
}

fn encode_utf16(text: &str, bom: [u8; 2], write: fn(u16) -> [u8; 2]) -> Vec<u8> {
    let mut out = bom.to_vec();
    out.extend(text.encode_utf16().flat_map(write));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn round_trip(bytes: &[u8], encoding: &str, crlf: bool, text: &str) {
        let d = decode(bytes).unwrap();
        assert_eq!(
            (d.encoding, d.crlf, d.text.as_str()),
            (encoding, crlf, text)
        );
        assert_eq!(encode(&d.text, d.encoding, d.crlf).unwrap(), bytes);
    }

    #[test]
    fn round_trips_every_encoding_byte_for_byte() {
        round_trip("한글\n둘째 줄\n".as_bytes(), UTF8, false, "한글\n둘째 줄\n");
        round_trip("가\r\n나\r\n".as_bytes(), UTF8, true, "가\n나\n");
        round_trip(b"\xEF\xBB\xBFabc\n", UTF8_BOM, false, "abc\n");
        round_trip(b"\xFF\xFEa\0\r\0\n\0", UTF16LE, true, "a\n");
        round_trip(b"\xFE\xFF\0a\0\n", UTF16BE, false, "a\n");
        round_trip(b"\xC7\xD1\xB1\xDB\r\n", CP949, true, "한글\n");
        round_trip(b"", UTF8, false, "");
    }

    #[test]
    fn reads_cp949_only_syllables() {
        // 0x8C63 is outside EUC-KR and only exists in the CP949 extension.
        let d = decode(b"\x8C\x63").unwrap();
        assert_eq!((d.encoding, d.text.as_str()), (CP949, "똠"));
    }

    #[test]
    fn refuses_lossy_input_and_output() {
        assert!(decode(b"\x80\xFF\xFF").is_err());
        assert!(decode(b"PNG\0\xFF\x01").is_err());
        assert_eq!(encode("이모지 😀", CP949, false), None);
    }

    #[test]
    fn mixed_endings_become_the_common_one() {
        assert!(decode(b"a\r\nb\r\nc\n").unwrap().crlf);
        assert!(!decode(b"a\nb\nc\r\n").unwrap().crlf);
    }

    #[test]
    fn version_depends_on_content_only() {
        assert_eq!(version_of(b"abc"), version_of(b"abc"));
        assert_ne!(version_of(b"abc"), version_of(b"abd"));
        assert_ne!(version_of(b""), version_of(b"\0"));
    }
}
