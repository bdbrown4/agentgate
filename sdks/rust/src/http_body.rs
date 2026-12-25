//! Bound both compressed input and decompressed output before parsing a response.
use encoding_rs::{Encoding, UTF_8};
use flate2::write::{GzDecoder, ZlibDecoder};
use reqwest::header::{CONTENT_ENCODING, CONTENT_TYPE, HeaderMap};
use std::io::{self, Write};

pub(crate) const USER_AGENT: &str = concat!("agentgate/", env!("CARGO_PKG_VERSION"));

struct Capped {
    pending: Vec<u8>,
    remaining: usize,
}
impl Write for Capped {
    fn write(&mut self, input: &[u8]) -> io::Result<usize> {
        self.remaining = self
            .remaining
            .checked_sub(input.len())
            .ok_or_else(|| io::Error::other("Decoded response exceeds size limit"))?;
        self.pending.extend_from_slice(input);
        Ok(input.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
enum Codec {
    Identity(Capped),
    Gzip(Box<GzDecoder<Capped>>),
    Deflate(Box<ZlibDecoder<Capped>>),
}

pub(crate) struct Reader {
    remaining: usize,
    codec: Codec,
}
impl Reader {
    pub(crate) fn new(headers: &HeaderMap, max: usize) -> Option<Self> {
        let mut encodings = headers.get_all(CONTENT_ENCODING).iter();
        let coding = match encodings.next() {
            Some(v) => v.to_str().ok()?.trim().to_ascii_lowercase(),
            None => String::new(),
        };
        if encodings.next().is_some() {
            return None;
        }
        let out = Capped {
            pending: vec![],
            remaining: max,
        };
        let codec = match coding.as_str() {
            "" | "identity" => Codec::Identity(out),
            "gzip" | "x-gzip" => Codec::Gzip(Box::new(GzDecoder::new(out))),
            "deflate" => Codec::Deflate(Box::new(ZlibDecoder::new(out))),
            _ => return None,
        };
        Some(Self {
            remaining: max,
            codec,
        })
    }

    /// Consume one wire chunk and return any newly decoded bytes. None as
    /// input marks EOF and verifies compression trailers when appropriate.
    pub(crate) fn feed(&mut self, chunk: Option<&[u8]>) -> Option<Vec<u8>> {
        if let Some(bytes) = chunk {
            self.remaining = self.remaining.checked_sub(bytes.len())?;
        }
        let out = match &mut self.codec {
            Codec::Identity(dst) => {
                if let Some(bytes) = chunk {
                    dst.write_all(bytes).ok()?;
                }
                dst
            }
            Codec::Gzip(gz) => {
                if let Some(bytes) = chunk {
                    gz.write_all(bytes).ok()?;
                } else {
                    gz.try_finish().ok()?;
                }
                gz.get_mut()
            }
            Codec::Deflate(raw) => {
                if let Some(bytes) = chunk {
                    raw.write_all(bytes).ok()?;
                } else {
                    raw.try_finish().ok()?;
                }
                raw.get_mut()
            }
        };
        Some(std::mem::take(&mut out.pending))
    }
}

pub(crate) fn text(headers: &HeaderMap, raw: Vec<u8>, max: usize) -> Option<String> {
    if raw.len() > max {
        return None;
    }
    let kind = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let mut params = kind.split(';');
    let mime = params.next()?.trim().to_ascii_lowercase();
    if mime == "application/json" || mime.ends_with("+json") || mime == "text/event-stream" {
        return String::from_utf8(raw).ok();
    }
    let declared = params.find_map(|pair| {
        let (name, value) = pair.trim().split_once('=')?;
        if !name.trim().eq_ignore_ascii_case("charset") {
            return None;
        }
        Encoding::for_label(value.trim().trim_matches(['\'', '"']).as_bytes())
    });
    let (encoding, skip) = Encoding::for_bom(&raw).unwrap_or((declared.unwrap_or(UTF_8), 0));
    let (body, _) = encoding.decode_without_bom_handling(&raw[skip..]);
    (body.len() <= max).then(|| body.into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    #[test]
    fn compressed_and_decoded_bytes_each_have_a_bound() {
        let mut encoder = GzEncoder::new(Vec::new(), Default::default());
        let page = "a".repeat(2048);
        encoder.write_all(page.as_bytes()).unwrap();
        let body = encoder.finish().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
        let mut reader = Reader::new(&headers, 2048).unwrap();
        let mut result = vec![];
        for chunk in body.chunks(3) {
            result.extend(reader.feed(Some(chunk)).unwrap());
        }
        result.extend(reader.feed(None).unwrap());
        assert_eq!(result, page.as_bytes());
        for max in [body.len() - 1, 2047] {
            let mut reader = Reader::new(&headers, max).unwrap();
            assert!(
                reader
                    .feed(Some(&body))
                    .and_then(|_| reader.feed(None))
                    .is_none()
            );
        }
        let mut reader = Reader::new(&headers, 2048).unwrap();
        assert!(reader.feed(Some(&body[..body.len() - 3])).is_some());
        assert!(reader.feed(None).is_none());
    }
    #[test]
    fn declared_html_charset_decodes_and_json_is_strict() {
        let mut headers = HeaderMap::new();
        headers.insert(
            CONTENT_TYPE,
            "text/html; charset=iso-8859-1".parse().unwrap(),
        );
        assert_eq!(text(&headers, b"caf\xe9".to_vec(), 6).unwrap(), "café");
        assert!(text(&headers, b"caf\xe9".to_vec(), 4).is_none());
        headers.insert(
            CONTENT_TYPE,
            "application/json; charset=iso-8859-1".parse().unwrap(),
        );
        assert!(text(&headers, b"caf\xe9".to_vec(), 6).is_none());
    }
}
