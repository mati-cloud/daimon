//! Typo correction for a failed command, backed by the completion specs.
//!
//! When a command fails, its mistyped subcommand is matched against the tool's known
//! subcommands from its spec (e.g. `git stauts` → `git status`). Spec-driven, so it works
//! for every spec'd tool without scraping each tool's "did you mean" wording, and without
//! re-running anything. Jaro-Winkler distance via `strsim`; only close matches are returned.

use crate::registry::global;
use crate::spec::Subcommand;
use strsim::jaro_winkler;

/// Minimum similarity for a correction to be offered. Tuned so `stauts`→`status` (0.95) and
/// `instal`→`install` pass, while unrelated words don't. Below this we return nothing rather
/// than guess.
const THRESHOLD: f64 = 0.82;

/// A corrected command line, or `None` when nothing in the spec is close enough.
///
/// `buffer` is the exact command the user ran. The binary is looked up in the spec registry;
/// the first token that is neither a known subcommand nor a flag is fuzzy-matched against the
/// subcommands valid at that point. Returns the full command with that one token replaced.
pub fn correct(buffer: &str) -> Option<String> {
    let trimmed = buffer.trim();
    let mut words = trimmed.split_whitespace();
    let bin = words.next()?;
    let spec = global().get(bin)?;

    // Descend the subcommand tree following tokens that are valid subcommands (or aliases).
    // Stop at the first non-flag token that isn't one — that's the candidate typo.
    let mut level: &[Subcommand] = &spec.subcommands;
    for word in words {
        if word.starts_with('-') { continue; } // a flag, not a subcommand position
        match level.iter().find(|s| s.name == word || s.aliases.iter().any(|a| a == word)) {
            Some(sub) => level = &sub.subcommands, // valid; go deeper
            None => {
                // `word` is the typo: find the closest subcommand name at this level.
                let best = level
                    .iter()
                    .map(|s| (s.name.as_str(), jaro_winkler(word, &s.name)))
                    .filter(|(_, score)| *score >= THRESHOLD)
                    .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap())?;
                // Replace exactly this one token (first whole-word occurrence) in the original.
                return replace_word(trimmed, word, best.0);
            }
        }
    }
    None
}

/// Replace the first whole-word occurrence of `from` with `to` in `line`.
fn replace_word(line: &str, from: &str, to: &str) -> Option<String> {
    let mut out: Vec<&str> = line.split_whitespace().collect();
    let pos = out.iter().position(|w| *w == from)?;
    out[pos] = to;
    Some(out.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corrects_git_subcommand_typo() {
        assert_eq!(correct("git stauts").as_deref(), Some("git status"));
        assert_eq!(correct("git comit -m x").as_deref(), Some("git commit -m x"));
    }

    #[test]
    fn leaves_valid_command_alone() {
        assert_eq!(correct("git status"), None);
        assert_eq!(correct("git push"), None);
    }

    #[test]
    fn unknown_binary_is_not_corrected() {
        assert_eq!(correct("zzzdoesnotexist foo"), None);
    }

    #[test]
    fn wildly_different_token_is_not_guessed() {
        // Not close to any git subcommand — better to stay silent than invent a fix.
        assert_eq!(correct("git xyzzyplugh"), None);
    }

    #[test]
    fn replace_word_hits_first_whole_word() {
        assert_eq!(replace_word("git co co", "co", "commit").as_deref(), Some("git commit co"));
    }
}
