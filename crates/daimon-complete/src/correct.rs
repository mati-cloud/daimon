//! Typo correction for a failed command, backed by the completion specs.
//!
//! When a command fails, its mistyped subcommand is matched against the tool's known
//! subcommands from its spec (e.g. `git stauts` → `git status`). Spec-driven, so it works
//! for every spec'd tool without scraping each tool's "did you mean" wording, and without
//! re-running anything. Jaro-Winkler distance via `strsim`; only close matches are returned.

use crate::registry::global;
use crate::spec::{Flag, Subcommand};
use strsim::{jaro_winkler, osa_distance};

/// Minimum Jaro-Winkler similarity for a correction. Tuned so `stauts`→`status` (0.95) passes
/// and unrelated words don't. Jaro-Winkler alone misses adjacent transpositions at the start
/// (`gti`→`git` scores only 0.56), so a single-edit OSA distance also qualifies — that one
/// catches transpositions/insertions/deletions Jaro-Winkler underrates.
const THRESHOLD: f64 = 0.82;

/// The closest name in `candidates` to `word`, or None. A candidate qualifies when it is within
/// one edit (OSA: covers the classic `gti`→`git` transposition) or Jaro-Winkler ≥ THRESHOLD.
/// Short tokens (≤2 meaningful chars) carry too little signal — skipped to avoid false fixes.
fn closest<'a>(word: &str, candidates: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    if word.trim_start_matches('-').len() <= 2 { return None; }
    candidates
        .map(|c| (c, jaro_winkler(word, c), osa_distance(word, c)))
        .filter(|(_, jw, osa)| *osa <= 1 || *jw >= THRESHOLD)
        // Prefer fewer edits, then higher similarity.
        .min_by(|a, b| a.2.cmp(&b.2).then(b.1.partial_cmp(&a.1).unwrap()))
        .map(|(c, _, _)| c)
}

/// Flag names valid at a level: long names plus short aliases.
fn flag_names(flags: &[Flag]) -> impl Iterator<Item = &str> {
    flags.iter().flat_map(|f| std::iter::once(f.name.as_str()).chain(f.short.as_deref()))
}

/// A corrected command line, or `None` when nothing in the specs is close enough.
///
/// Corrects, in order of the first mistyped token found:
///  - the binary itself (`gti status` → `git status`), matched against registered spec names;
///  - a subcommand (`git stauts` → `git status`), matched against the subcommands valid there;
///  - a flag (`git commit --mesage` → `--message`), matched against that level's flags.
/// Exactly one token is replaced. Spec-driven, no error-text scraping, no re-running.
pub fn correct(buffer: &str) -> Option<String> {
    let trimmed = buffer.trim();
    let mut words = trimmed.split_whitespace();
    let bin = words.next()?;

    let reg = global();
    let spec = match reg.get(bin) {
        Some(s) => s,
        // Unknown binary: correct it against known spec names (only if it's a close typo).
        None => {
            let fixed = closest(bin, reg.names())?;
            return replace_word(trimmed, bin, fixed);
        }
    };

    // Descend subcommands, carrying the flags valid at the current level. Stop at the first
    // token that isn't valid there — subcommand position for a word, flag position for a -dash.
    let mut subs: &[Subcommand] = &spec.subcommands;
    let mut flags: &[Flag] = &spec.flags;
    for word in words {
        if word.starts_with('-') {
            // A flag token. Ignore `--flag=value`; match only the flag part.
            let key = word.split('=').next().unwrap_or(word);
            if flag_names(flags).any(|f| f == key) { continue; } // valid flag
            let fixed = closest(key, flag_names(flags))?;
            return replace_word(trimmed, key, fixed);
        }
        match subs.iter().find(|s| s.name == word || s.aliases.iter().any(|a| a == word)) {
            Some(sub) => { subs = &sub.subcommands; flags = &sub.flags; } // valid; go deeper
            None => {
                let fixed = closest(word, subs.iter().map(|s| s.name.as_str()))?;
                return replace_word(trimmed, word, fixed);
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
    fn corrects_binary_typo() {
        assert_eq!(correct("gti status").as_deref(), Some("git status"));
        assert_eq!(correct("dcoker ps").as_deref(), Some("docker ps"));
    }

    #[test]
    fn corrects_flag_typo() {
        assert_eq!(correct("git commit --mesage x").as_deref(), Some("git commit --message x"));
    }

    #[test]
    fn leaves_valid_command_alone() {
        assert_eq!(correct("git status"), None);
        assert_eq!(correct("git push"), None);
        assert_eq!(correct("git commit --message x"), None);
    }

    #[test]
    fn unknown_binary_far_from_any_spec_is_not_corrected() {
        assert_eq!(correct("zzzqqq foo"), None);
    }

    #[test]
    fn wildly_different_token_is_not_guessed() {
        assert_eq!(correct("git xyzzyplugh"), None);
    }

    #[test]
    fn short_tokens_are_not_corrected() {
        // Too few chars to fuzzy-match safely (would churn `ls`, `-m`, `cd`, …).
        assert_eq!(correct("gt status"), None);
        assert_eq!(correct("git commit -x"), None);
    }

    #[test]
    fn replace_word_hits_first_whole_word() {
        assert_eq!(replace_word("git co co", "co", "commit").as_deref(), Some("git commit co"));
    }
}
