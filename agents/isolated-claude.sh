#!/bin/bash
# Eval-agent wrapper: runs `claude` in a private mount namespace where the agent sees its own cell
# but not this repo (suites, answer keys, other cells), past transcripts, or the shared /tmp.
#   SKILL_EVAL_CLAUDE_BIN=$PWD/agents/isolated-claude.sh node run.mjs --real ...
# Linux, root (or CAP_SYS_ADMIN) only. Fails closed: if anything can't be hidden, claude doesn't run.
set -eu
export AB_ROOT="$(cd "$(dirname "$0")/.." && pwd)" AB_CELL="$PWD"
exec unshare -m --propagation private bash -euc '
  mount --bind "$AB_CELL" /mnt
  mount -t tmpfs tmpfs "$AB_ROOT"
  mount -t tmpfs -o mode=1777 tmpfs /tmp
  mkdir -p "$AB_CELL" "$HOME/.claude/projects"
  mount -t tmpfs tmpfs "$HOME/.claude/projects"
  mount --bind /mnt "$AB_CELL"
  umount /mnt
  cd "$AB_CELL"
  unset AB_ROOT AB_CELL
  exec claude "$@"' claude "$@"
