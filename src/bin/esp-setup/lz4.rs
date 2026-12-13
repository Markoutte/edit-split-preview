//! A small LZ4 block codec.
//!
//! The setup payload is one LZ4 block. The format is simple enough to keep in
//! the repository, so packing and unpacking need no C library, crate or
//! external tool. Only the plain block format is implemented; there is no
//! frame header, because the setup trailer already carries the exact
//! uncompressed size.

const MIN_MATCH: usize = 4;
const LAST_LITERALS: usize = 5;
const MATCH_FIND_LIMIT: usize = 12;
const MAX_DISTANCE: usize = 0xFFFF;
const HASH_LOG: u32 = 16;
const HASH_SIZE: usize = 1 << HASH_LOG;
const HASH_MULTIPLIER: u32 = 2_654_435_761;

/// Compress `source` into one LZ4 block.
pub fn compress(source: &[u8]) -> Vec<u8> {
    let len = source.len();
    let mut out = Vec::with_capacity(len / 2 + 16);
    if len == 0 {
        return out;
    }

    let mut table = vec![0usize; HASH_SIZE];
    let mut anchor = 0usize;
    let mut i = 0usize;

    if len >= MATCH_FIND_LIMIT + MIN_MATCH {
        let limit = len - MATCH_FIND_LIMIT;
        while i <= limit {
            let sequence = u32::from_le_bytes([source[i], source[i + 1], source[i + 2], source[i + 3]]);
            let slot = (sequence.wrapping_mul(HASH_MULTIPLIER) >> (32 - HASH_LOG)) as usize;
            let candidate = table[slot];
            table[slot] = i + 1;
            if candidate == 0 {
                i += 1;
                continue;
            }
            let candidate = candidate - 1;
            if i - candidate > MAX_DISTANCE
                || source[candidate..candidate + MIN_MATCH] != source[i..i + MIN_MATCH]
            {
                i += 1;
                continue;
            }

            // Extend the match, but always leave the last five bytes as
            // literals, as the block format requires.
            let mut match_len = MIN_MATCH;
            while i + match_len < len - LAST_LITERALS
                && source[candidate + match_len] == source[i + match_len]
            {
                match_len += 1;
            }

            emit_match(&mut out, &source[anchor..i], i - candidate, match_len);
            i += match_len;
            anchor = i;
        }
    }

    emit_last_literals(&mut out, &source[anchor..]);
    out
}

fn push_length(out: &mut Vec<u8>, mut rest: usize) {
    while rest >= 255 {
        out.push(255);
        rest -= 255;
    }
    out.push(rest as u8);
}

fn emit_match(out: &mut Vec<u8>, literals: &[u8], offset: usize, match_len: usize) {
    let literal_len = literals.len();
    let match_code = match_len - MIN_MATCH;
    out.push(((literal_len.min(15) as u8) << 4) | (match_code.min(15) as u8));
    if literal_len >= 15 {
        push_length(out, literal_len - 15);
    }
    out.extend_from_slice(literals);
    out.push((offset & 0xFF) as u8);
    out.push(((offset >> 8) & 0xFF) as u8);
    if match_code >= 15 {
        push_length(out, match_code - 15);
    }
}

fn emit_last_literals(out: &mut Vec<u8>, literals: &[u8]) {
    let literal_len = literals.len();
    out.push((literal_len.min(15) as u8) << 4);
    if literal_len >= 15 {
        push_length(out, literal_len - 15);
    }
    out.extend_from_slice(literals);
}

/// Expand one LZ4 block that is expected to hold exactly `expected` bytes.
pub fn decompress(source: &[u8], expected: usize) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::with_capacity(expected);
    let mut input = 0usize;

    if expected == 0 {
        return if source.is_empty() {
            Ok(out)
        } else {
            Err("the compressed payload is not empty".to_string())
        };
    }

    loop {
        let token = *source
            .get(input)
            .ok_or_else(|| "the compressed payload is truncated".to_string())?;
        input += 1;

        let mut literals = (token >> 4) as usize;
        if literals == 15 {
            loop {
                let byte = *source
                    .get(input)
                    .ok_or_else(|| "the compressed payload is truncated".to_string())?;
                input += 1;
                literals += byte as usize;
                if byte != 255 {
                    break;
                }
            }
        }
        let end = input
            .checked_add(literals)
            .ok_or_else(|| "the compressed payload is corrupted".to_string())?;
        if end > source.len() {
            return Err("the compressed payload is truncated".to_string());
        }
        out.extend_from_slice(&source[input..end]);
        input = end;
        if out.len() > expected {
            return Err("the compressed payload is larger than recorded".to_string());
        }
        if input == source.len() {
            break;
        }

        let low = *source
            .get(input)
            .ok_or_else(|| "the compressed payload is truncated".to_string())?;
        let high = *source
            .get(input + 1)
            .ok_or_else(|| "the compressed payload is truncated".to_string())?;
        input += 2;
        let offset = u16::from_le_bytes([low, high]) as usize;
        if offset == 0 || offset > out.len() {
            return Err("the compressed payload is corrupted".to_string());
        }

        let mut match_len = (token & 0x0F) as usize;
        if match_len == 15 {
            loop {
                let byte = *source
                    .get(input)
                    .ok_or_else(|| "the compressed payload is truncated".to_string())?;
                input += 1;
                match_len += byte as usize;
                if byte != 255 {
                    break;
                }
            }
        }
        match_len += MIN_MATCH;

        // Matches may overlap their own output, so copy byte by byte.
        let start = out.len() - offset;
        for step in 0..match_len {
            let byte = out[start + step];
            out.push(byte);
        }
        if out.len() > expected {
            return Err("the compressed payload is larger than recorded".to_string());
        }
    }

    if out.len() != expected {
        return Err(format!(
            "the compressed payload holds {} bytes instead of {expected}",
            out.len()
        ));
    }
    Ok(out)
}
