# daimon shell integration
# Source this from your ~/.zshrc:
#   source ~/.config/daimon/daimon.zsh

DAIMON_BIN="${DAIMON_BIN:-daimon}"

# The app points DAIMON_BIN at its bundled CLI, which isn't on PATH — make
# `daimon <command>` work at the prompt too.
if [[ "$DAIMON_BIN" != daimon ]]; then
  daimon() { "$DAIMON_BIN" "$@" }
fi

# Load user opt-in modules (written by `daimon setup`)
[[ -f "$HOME/.config/daimon/config.zsh" ]] && source "$HOME/.config/daimon/config.zsh"

# Force color in pipes — grep --color=auto suppresses color when stdout is not a TTY
alias grep='grep --color=always'

# Bundled Rust tools (batteries-included): zoxide replaces cd, eza replaces ls. Guarded so
# dev builds (no vendored bins) and a missing var fall back to the native cd/ls.
if [[ -n "${DAIMON_VENDOR_DIR-}" ]]; then
  [[ -x "$DAIMON_VENDOR_DIR/zoxide" ]] && eval "$("$DAIMON_VENDOR_DIR/zoxide" init zsh --cmd cd)"
  [[ -x "$DAIMON_VENDOR_DIR/eza" ]] && alias ls="$DAIMON_VENDOR_DIR/eza"
fi

_daimon_precmd() {
  local code=$?
  DAIMON_EXIT_CODE=$code "$DAIMON_BIN" precmd
}

_daimon_preexec() {
  "$DAIMON_BIN" preexec
}

precmd_functions+=(_daimon_precmd)
preexec_functions+=(_daimon_preexec)

# Minimal prompt — daimon renders its own chrome
PROMPT=' '
RPROMPT=''
unsetopt PROMPT_CR PROMPT_SP 2>/dev/null || true
# A command typed with a leading space stays out of history (daimon's store skips it too).
setopt HIST_IGNORE_SPACE
