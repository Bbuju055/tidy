#!/usr/bin/env bash
# One command to try Tidy on your own machine (macOS or Linux):
#
#   curl -fsSL https://raw.githubusercontent.com/Bbuju055/tidy/v0.2.0/scripts/install.sh | bash
#
# Gets the code at a fixed release tag (TIDY_REF, default below) into ./tidy,
# installs its packages exactly as locked, and opens the try-it page
# on http://127.0.0.1:3002. Needs git. Offers to install Bun if it is missing.
# Without an Anthropic API key the page runs the obedient model only; put a
# key in tidy/.env (ANTHROPIC_API_KEY=...) to run Claude too.
#
# Everything runs inside main(), called on the last line, so a download cut off
# halfway runs nothing at all.
set -euo pipefail

main() {
  REPO="https://github.com/Bbuju055/tidy.git"
  # A release tag, not a branch: what you run is what was released, not whatever
  # is on main today. Read it first at https://github.com/Bbuju055/tidy/tree/<tag>.
  REF="${TIDY_REF:-v0.2.0}"
  DIR="${TIDY_DIR:-tidy}"

  say() { printf '\n==> %s\n' "$1"; }

  command -v git >/dev/null || { echo "Tidy needs git. Install it, then run this again." >&2; exit 1; }

  if ! command -v bun >/dev/null; then
    if [[ -x "$HOME/.bun/bin/bun" ]]; then
      export PATH="$HOME/.bun/bin:$PATH"
    else
      printf 'Tidy runs on Bun (https://bun.sh), which is not installed. Install it now? [y/N] '
      read -r answer < /dev/tty || answer=""
      if [[ "$answer" != [yY]* ]]; then
        echo "Install Bun from https://bun.sh, then run this again." >&2
        exit 1
      fi
      curl -fsSL https://bun.sh/install | bash
      export PATH="$HOME/.bun/bin:$PATH"
    fi
  fi

  if [[ -d "$DIR/.git" ]]; then
    say "Switching $DIR to $REF"
    git -C "$DIR" fetch --depth 1 origin tag "$REF"
    git -C "$DIR" -c advice.detachedHead=false checkout "$REF"
  else
    say "Downloading Tidy $REF into $DIR"
    git -c advice.detachedHead=false clone --depth 1 --branch "$REF" "$REPO" "$DIR"
  fi

  cd "$DIR"
  say "Installing packages"
  bun install --frozen-lockfile

  URL="http://127.0.0.1:3002"
  say "Starting the try-it page on $URL (Ctrl+C to stop)"
  ( sleep 2; if command -v open >/dev/null; then open "$URL"; elif command -v xdg-open >/dev/null; then xdg-open "$URL" >/dev/null 2>&1; fi ) &
  exec bun run try
}

main "$@"
