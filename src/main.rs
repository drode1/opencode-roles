#![forbid(unsafe_code)]

use opencode_roles::{choose_reference, classify_fallback, fallback_cooldown_ms};
use std::io::{self, BufRead, Write};

const PROTOCOL: &str = "v1";

type Result<T> = std::result::Result<T, String>;

struct Service;

impl Service {
    fn handle(&mut self, line: &str) -> (String, bool) {
        let parts: Vec<&str> = line.trim_end_matches('\r').split('\t').collect();
        let stop = parts.get(1).copied() == Some("shutdown");
        let response = match self.dispatch(&parts) {
            Ok(response) => response,
            Err(error) => response_error(&error),
        };
        (response, stop)
    }

    fn dispatch(&mut self, parts: &[&str]) -> Result<String> {
        if parts.first().copied() != Some(PROTOCOL) {
            return Err("Unsupported Roles sidecar protocol".to_string());
        }
        match parts.get(1).copied() {
            Some("ping") => {
                expect_len(parts, 2)?;
                Ok(response_ok("ping", &[]))
            }
            Some("select") => self.select(parts),
            Some("fallback") => self.fallback(parts),
            Some("shutdown") => {
                expect_len(parts, 2)?;
                Ok(response_ok("shutdown", &[]))
            }
            Some(command) => Err(format!("Unknown Roles sidecar command: {command}")),
            None => Err("Missing Roles sidecar command".to_string()),
        }
    }

    fn select(&self, parts: &[&str]) -> Result<String> {
        expect_len(parts, 4)?;
        let args = decode_text(parts[2], "selector arguments")?;
        let input = decode_text(parts[3], "selector input")?;
        match choose_reference(&args, &input)
            .map_err(|_| "Invalid model selection input".to_string())?
        {
            Some(model) => Ok(response_ok("select", &[model])),
            None => Ok(response_none("select")),
        }
    }

    fn fallback(&self, parts: &[&str]) -> Result<String> {
        expect_len(parts, 8)?;
        let error_type = decode_text(parts[2], "error type")?;
        let status = if parts[3].is_empty() {
            None
        } else {
            Some(
                parts[3]
                    .parse::<u16>()
                    .map_err(|_| "Invalid error status".to_string())?,
            )
        };
        let message = decode_text(parts[4], "error message")?;
        let response_body = decode_text(parts[5], "error response")?;
        let retry_after_ms = parts[6]
            .parse::<u64>()
            .map_err(|_| "Invalid retry delay".to_string())?;
        let retry = match parts[7] {
            "0" => false,
            "1" => true,
            _ => return Err("Invalid retry flag".to_string()),
        };
        let category = classify_fallback(&error_type, status, &message, &response_body, retry);
        let delay = category
            .map(|value| fallback_cooldown_ms(value, retry_after_ms))
            .unwrap_or(0);
        Ok(response_ok(
            "fallback",
            &[category.unwrap_or_default().to_string(), delay.to_string()],
        ))
    }
}

fn expect_len(parts: &[&str], expected: usize) -> Result<()> {
    if parts.len() == expected {
        Ok(())
    } else {
        Err("Invalid Roles sidecar request fields".to_string())
    }
}

fn response_ok(command: &str, fields: &[String]) -> String {
    let mut response = format!("{PROTOCOL}\tok\t{command}");
    for field in fields {
        response.push('\t');
        response.push_str(&base64_encode(field.as_bytes()));
    }
    response
}

fn response_none(command: &str) -> String {
    format!("{PROTOCOL}\tnone\t{command}")
}

fn response_error(error: &str) -> String {
    format!("{PROTOCOL}\terror\t{}", base64_encode(error.as_bytes()))
}

fn decode_text(field: &str, label: &str) -> Result<String> {
    let bytes = base64_decode(field).map_err(|error| format!("Invalid {label}: {error}"))?;
    String::from_utf8(bytes).map_err(|_| format!("{label} must be UTF-8"))
}

fn main() {
    let stdin = io::stdin();
    let mut service = Service;
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(error) => {
                eprintln!("Roles sidecar stdin error: {error}");
                break;
            }
        };
        let (response, stop) = service.handle(&line);
        println!("{response}");
        if let Err(error) = io::stdout().flush() {
            eprintln!("Roles sidecar stdout error: {error}");
            break;
        }
        if stop {
            break;
        }
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        let second = chunk.get(1).copied();
        let third = chunk.get(2).copied();
        output.push(ALPHABET[(first >> 2) as usize] as char);
        output.push(ALPHABET[((first & 0x03) << 4 | second.unwrap_or(0) >> 4) as usize] as char);
        output.push(second.map_or('=', |value| {
            ALPHABET[((value & 0x0f) << 2 | third.unwrap_or(0) >> 6) as usize] as char
        }));
        output.push(third.map_or('=', |value| ALPHABET[(value & 0x3f) as usize] as char));
    }
    output
}

fn base64_decode(value: &str) -> Result<Vec<u8>> {
    let bytes = value.as_bytes();
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if !bytes.len().is_multiple_of(4) {
        return Err("base64 length is not a multiple of four".to_string());
    }
    let mut output = Vec::with_capacity(bytes.len() / 4 * 3);
    for (index, chunk) in bytes.chunks(4).enumerate() {
        let last = index + 1 == bytes.len().div_ceil(4);
        let first = base64_value(chunk[0]).ok_or_else(|| "invalid base64 character".to_string())?;
        let second =
            base64_value(chunk[1]).ok_or_else(|| "invalid base64 character".to_string())?;
        let third = if chunk[2] == b'=' {
            None
        } else {
            Some(base64_value(chunk[2]).ok_or_else(|| "invalid base64 character".to_string())?)
        };
        let fourth = if chunk[3] == b'=' {
            None
        } else {
            Some(base64_value(chunk[3]).ok_or_else(|| "invalid base64 character".to_string())?)
        };
        if (!last && (third.is_none() || fourth.is_none())) || (third.is_none() && fourth.is_some())
        {
            return Err("invalid base64 padding".to_string());
        }
        output.push((first << 2) | (second >> 4));
        if let Some(third) = third {
            output.push((second << 4) | (third >> 2));
            if let Some(fourth) = fourth {
                output.push((third << 6) | fourth);
            }
        }
    }
    Ok(output)
}

fn base64_value(value: u8) -> Option<u8> {
    match value {
        b'A'..=b'Z' => Some(value - b'A'),
        b'a'..=b'z' => Some(value - b'a' + 26),
        b'0'..=b'9' => Some(value - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}
