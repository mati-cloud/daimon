//! Secret redaction for data persisted to disk. Mirrors the UI's SECRET_RE (ui BlockView.tsx):
//! blocks' output and input are stored in SQLite, so secret-looking substrings are scrubbed
//! before they're written — the on-disk history can't leak a token even if the DB is copied.
//! Keep the pattern in sync with the UI copy.

use regex_lite::Regex;
use std::sync::OnceLock;

fn secret_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(concat!(
            r"(?:ghp_|gho_|ghs_|github_pat_|xox[baprs]-|sk-[a-zA-Z0-9]{16,}|pk-live_|pk-test_|AKIA|ASIA|glpat-)[A-Za-z0-9_\-]{8,}",
            r"|eyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}",
            r"|-----BEGIN[A-Z ]+PRIVATE KEY-----[\s\S]*?-----END[A-Z ]+PRIVATE KEY-----",
            r"|(\b(?:[A-Za-z0-9]+_)*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|AUTH|APIKEY|PRIVATE)(?:_[A-Za-z0-9]+)*\s*[=:]\s*)\S+",
            r"|(\b(?:password|passwd|secret|token|api[_-]?key|auth[_-]?key|access[_-]?key|private[_-]?key|credential)\w*\s*[=:]\s*)\S+",
        )).expect("static secret regex")
    })
}

const PLACEHOLDER: &str = "[redacted by daimon]";

/// Replace secret-looking substrings in `text` with a placeholder, keeping any `NAME=` / `token:`
/// prefix (capture groups 1/2) so the value — not the key — is what's masked.
pub fn redact(text: &str) -> String {
    secret_re().replace_all(text, |caps: &regex_lite::Captures| {
        let prefix = caps.get(1).or_else(|| caps.get(2)).map(|m| m.as_str()).unwrap_or("");
        format!("{prefix}{PLACEHOLDER}")
    }).into_owned()
}

/// Redact every string leaf of a JSON value in place. Use this for serialized output (not the
/// raw JSON text) so a greedy `\S+` match can't swallow quotes/brackets and corrupt the JSON.
pub fn redact_json(v: &mut serde_json::Value) {
    match v {
        serde_json::Value::String(s) => { *s = redact(s); }
        serde_json::Value::Array(a) => a.iter_mut().for_each(redact_json),
        serde_json::Value::Object(o) => o.values_mut().for_each(redact_json),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_value_keeps_key() {
        assert_eq!(redact("export AWS_SECRET_ACCESS_KEY=abc123xyz789"),
                   "export AWS_SECRET_ACCESS_KEY=[redacted by daimon]");
        assert_eq!(redact("token=ghp_aaaaaaaaaaaaaaaa"), "token=[redacted by daimon]");
    }

    #[test]
    fn masks_standalone_token() {
        assert_eq!(redact("prefix ghp_bbbbbbbbbbbbbbbb done"),
                   "prefix [redacted by daimon] done");
    }

    #[test]
    fn leaves_clean_text_alone() {
        assert_eq!(redact("just a normal log line"), "just a normal log line");
        assert_eq!(redact("MONKEY and TURKEY are fine"), "MONKEY and TURKEY are fine");
    }

    #[test]
    fn redacted_json_stays_valid_and_masks() {
        let mut v: serde_json::Value =
            serde_json::from_str(r#"[{"kind":"lines","lines":["token=ghp_aaaaaaaaaaaaaaaa","clean"]}]"#).unwrap();
        redact_json(&mut v);
        let out = serde_json::to_string(&v).unwrap();
        assert!(serde_json::from_str::<serde_json::Value>(&out).is_ok());
        assert!(!out.contains("ghp_aaaaaaaaaaaaaaaa"));
        assert!(out.contains("clean"));
        assert!(out.contains("token=[redacted by daimon]"));
    }
}
