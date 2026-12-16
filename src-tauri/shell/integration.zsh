# Digterm: https://github.com/somore100/DigTerm
# SPDX-FileCopyrightText: 2027 somore100
# SPDX-License-Identifier: MIT

# Digterm shell integration (zsh): marks prompt/command/output boundaries with OSC 133.
# Every marker carries a secret that only this shell knows, so output from programs cannot fake a command boundary.
__dt_tok=$DIGTERM_MARK
unset DIGTERM_MARK
ZDOTDIR="$DT_USER_ZDOTDIR"
[ -f "$ZDOTDIR/.zshrc" ] && source "$ZDOTDIR/.zshrc"
autoload -Uz add-zsh-hook
__dt_started=
# $1 is the command line as zsh read it (empty when history skipped it); sent as 133;E (escaped) so Digterm does not have to
# read it back from the screen. Without it Digterm reads the echo.
__dt_preexec() {
  local c=${1[1,2000]}
  if [[ -n $c ]]; then
    c=${c//\%/%25}; c=${c//;/%3B}; c=${c//$'\n'/%0A}; c=${c//$'\e'/%1B}; c=${c//$'\a'/%07}
    printf '\e]133;E;%s;%s\a' "$c" "$__dt_tok"
  fi
  printf '\e]133;C;%s\a' "$__dt_tok"
}
__dt_precmd() {
  local ec=$?
  [[ -n $__dt_started ]] && printf '\e]133;D;%s;%s\a' "$ec" "$__dt_tok"
  __dt_started=1
  [[ $PS1 == *']133;A'* ]] || PS1=$'%{\e]133;A;'"$__dt_tok"$'\a%}'"$PS1"$'%{\e]133;B;'"$__dt_tok"$'\a%}'
}
add-zsh-hook preexec __dt_preexec
add-zsh-hook precmd __dt_precmd
# Digterm "folder" command: lists the folder. Digterm then keeps listing after each folder you open from the output.
folder() { ls "$@"; }
# Pasted text is not highlighted (see integration.bash)
zle_highlight=('paste:none')
