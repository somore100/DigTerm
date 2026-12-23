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
# Your own commands (Digterm: Linux / Windows commands -> My commands): used only for a word the shell does not know.
__dt_expand() {
  local n c pat=
  [ -n "$DIGTERM_COMMANDS" ] && [ -r "$DIGTERM_COMMANDS" ] || return 1
  while IFS=$'\t' read -r n c; do
    if [ "$n" = "$1" ]; then __dt_cmd=$c; __dt_shown=$c; return 0; fi
    case $n in \*.*) [[ $1 == *"${n#\*}" ]] && pat=$c ;; esac
  done < "$DIGTERM_COMMANDS"
  [ -n "$pat" ] || return 1
  [[ $pat == *'*'* ]] || pat="$pat *"
  local q='"$__dt_word"'
  __dt_cmd=${pat//\*/$q}
  __dt_shown=${pat//\*/$1}
}
if declare -f command_not_found_handle >/dev/null; then eval "__dt_old_$(declare -f command_not_found_handle)"; fi
command_not_found_handle() {
  local __dt_word=$1 __dt_cmd= __dt_shown=
  if [ -z "$__dt_in_mine" ] && __dt_expand "$1"; then
    local __dt_in_mine=1
    shift
    printf '\033[2m-> %s\033[0m\n' "$__dt_shown${1:+ $*}" >&2
    eval "$__dt_cmd \"\$@\""
    return
  fi
  if declare -f __dt_old_command_not_found_handle >/dev/null; then __dt_old_command_not_found_handle "$@"; return; fi
  printf 'bash: %s: command not found\n' "$1" >&2
  return 127
}
# "color" and "prompt" as in Windows cmd, for this terminal only. Left alone if something with that name already exists.
__dt_rgb() {
  case $1 in
    0) echo 0c0c0c ;; 1) echo 0037da ;; 2) echo 13a10e ;; 3) echo 3a96dd ;; 4) echo c50f1f ;; 5) echo 881798 ;; 6) echo c19c00 ;; 7) echo cccccc ;;
    8) echo 767676 ;; 9) echo 3b78ff ;; [aA]) echo 16c60c ;; [bB]) echo 61d6d6 ;; [cC]) echo e74856 ;; [dD]) echo b4009e ;; [eE]) echo f9f1a5 ;; [fF]) echo f2f2f2 ;;
    *) return 1 ;;
  esac
}
__dt_color() {
  local bg= fg=
  case ${#1} in
    0) printf '\033]110\a\033]111\a'; return ;;
    1) fg=$(__dt_rgb "$1") ;;
    2) bg=$(__dt_rgb "${1:0:1}") && fg=$(__dt_rgb "${1:1:1}") && [ "$bg" != "$fg" ] || fg= ;;
  esac
  if [ -z "$fg" ]; then
    printf '%s\n' 'color X  (text)   color BX  (background, text; they must differ)   color  (reset)' \
      '0 black  1 blue  2 green  3 aqua  4 red  5 purple  6 yellow  7 white' \
      '8 gray   9 light blue  A light green  B light aqua  C light red  D light purple  E light yellow  F bright white' >&2
    return 1
  fi
  if [ -n "$bg" ]; then printf '\033]11;#%s\a' "$bg"; else printf '\033]111\a'; fi
  printf '\033]10;#%s\a' "$fg"
}
command -v color >/dev/null 2>&1 || color() { __dt_color "$@"; }
# The prompt text with cmd's codes filled in: $P folder, $G >, $L <, $S space, $T time, $D date, $_ new line, $$ $.
__dt_prompt_build() {
  local s=$__dt_ptext out= c i=0
  while [ $i -lt ${#s} ]; do
    c=${s:$i:1}
    if [ "$c" = '$' ] && [ $((i + 1)) -lt ${#s} ]; then
      i=$((i + 1)); c=${s:$i:1}
      case $c in
        [pP]) out=$out$PWD ;; [gG]) out="$out>" ;; [lL]) out="$out<" ;; [sS]) out="$out " ;;
        [tT]) out=$out$(date +%H:%M:%S) ;; [dD]) out=$out$(date +%Y-%m-%d) ;; _) out=$out$'\n' ;; '$') out=$out'$' ;;
        *) out=$out'$'$c ;;
      esac
    else out=$out$c; fi
    i=$((i + 1))
  done
  case $out in *' ') ;; *) out="$out " ;; esac
  __dt_p=$out
}
# The text is only ever read from a variable, so nothing in it runs as a command.
__dt_prompt_apply() {
  [ -n "$__dt_ptext" ] || return 0
  __dt_prompt_build
  PS1='\[\e]133;A;'"$__dt_tok"'\a\]${__dt_p}\[\e]133;B;'"$__dt_tok"'\a\]'
}
__dt_prompt() {
  local t="$*"
  t=${t//[[:cntrl:]]/}
  if [ -n "$t" ]; then
    [ -n "$__dt_ptext" ] || __dt_ps1=$PS1
    __dt_ptext=$t
    shopt -s promptvars
    __dt_prompt_apply
  elif [ -n "$__dt_ptext" ]; then
    __dt_ptext=; PS1=$__dt_ps1
  fi
}
command -v prompt >/dev/null 2>&1 || prompt() { __dt_prompt "$@"; }
PROMPT_COMMAND+=$'\n__dt_prompt_apply'
# Digterm "folder" command: lists the folder. Digterm then keeps listing after each folder you open from the output.
folder() { ls "$@"; }
# Pasted text is not highlighted in reverse video: when a paste is longer than the screen the shell redraws it with relative
# cursor moves, which leaves stray highlighted bands behind in the scrollback.
bind 'set enable-active-region off' 2>/dev/null
