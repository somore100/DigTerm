# Digterm: https://github.com/somore100/DigTerm
# SPDX-FileCopyrightText: 2027 somore100
# SPDX-License-Identifier: MIT

# Digterm shell integration (bash): marks prompt/command/output boundaries with OSC 133.
# Every marker carries a secret that only this shell knows, so output from programs cannot fake a command boundary.
__dt_tok=$DIGTERM_MARK
unset DIGTERM_MARK
[ -f ~/.bashrc ] && . ~/.bashrc
__dt_first=1
__dt_precmd() {
  local ec=$?
  if [ -z "$__dt_first" ]; then printf '\e]133;D;%s;%s\a' "$ec" "$__dt_tok"; fi
  __dt_first=
  __dt_lasth=$(__dt_hist)
}
PROMPT_COMMAND="__dt_precmd${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
PS1='\[\e]133;A;'"$__dt_tok"'\a\]'"$PS1"'\[\e]133;B;'"$__dt_tok"'\a\]'
# The command as the shell read it (from history, so it is the edited line, not the screen echo), sent as 133;E before C.
# Skipped when history did not record it (history off, HISTCONTROL=ignorespace...): Digterm then reads the echo instead.
__dt_hist() { HISTTIMEFORMAT= builtin history 1 2>/dev/null; }
__dt_e() {
  local h c
  h=$(__dt_hist)
  [ -n "$h" ] && [ "$h" != "$__dt_lasth" ] || return
  c=${h#"${h%%[![:space:]]*}"}; c=${c#"${c%%[!0-9]*}"}; c=${c#\*}; c=${c#"${c%%[![:space:]]*}"}
  c=${c:0:2000}; c=${c//%/%25}; c=${c//;/%3B}; c=${c//$'\n'/%0A}; c=${c//$'\e'/%1B}; c=${c//$'\a'/%07}
  printf '\e]133;E;%s;%s\a' "$c" "$__dt_tok"
}
PS0='$(__dt_e)'$'\e]133;C;'"$__dt_tok"$'\a'"$PS0"
# Digterm "folder" command: lists the folder. Digterm then keeps listing after each folder you open from the output.
folder() { ls "$@"; }
# Pasted text is not highlighted in reverse video: when a paste is longer than the screen the shell redraws it with relative
# cursor moves, which leaves stray highlighted bands behind in the scrollback.
bind 'set enable-active-region off' 2>/dev/null
