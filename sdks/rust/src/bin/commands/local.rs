use regex::Regex;
use std::{
    fs::{File, metadata},
    io::Read,
};

pub(super) fn read_document(path: &str, limit: usize) -> Option<serde_json::Value> {
    if path.is_empty()
        || path.starts_with('-')
        || Regex::new(r"^(?:[\\/]{2}|[a-zA-Z][a-zA-Z0-9+.-]*:)")
            .ok()?
            .is_match(path)
            && !Regex::new(r"^[a-zA-Z]:[\\/]").ok()?.is_match(path)
    {
        return None;
    }
    let info = metadata(path).ok()?;
    if !info.is_file() || info.len() > limit as u64 {
        return None;
    }
    let mut data = vec![];
    File::open(path)
        .ok()?
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .ok()?;
    if data.len() > limit {
        return None;
    }

    serde_json::from_slice(data.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&data)).ok()
}
