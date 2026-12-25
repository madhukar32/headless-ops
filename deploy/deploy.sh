#!/bin/sh
# Deploy the newest signed release tag when it moved: verify, install, check, restart.
# Push access is not enough to run code here. The tag must carry a signature this box trusts.
set -eu
cd "$(dirname "$0")/.."
git fetch -q --tags origin main
tag=$(git tag --list 'v*' --sort=-v:refname | head -n 1)
[ -n "$tag" ] || exit 0
sha=$(git rev-parse "$tag^{commit}")
[ "$(git rev-parse HEAD)" = "$sha" ] && exit 0

# The key list lives outside the repo, so a commit cannot change who is trusted.
signers=${DEPLOY_ALLOWED_SIGNERS:-$HOME/.config/headless-ops/allowed_signers}
if [ ! -f "$signers" ]; then
  echo "refusing $tag: no signer list at $signers" >&2
  exit 1
fi
if ! git -c gpg.format=ssh -c gpg.ssh.allowedSignersFile="$signers" verify-tag "$tag"; then
  echo "refusing $tag: bad or missing signature" >&2
  exit 1
fi
# A signed tag can be old. Only move forward.
if ! git merge-base --is-ancestor HEAD "$sha"; then
  echo "refusing $tag: it does not descend from the running commit" >&2
  exit 1
fi

echo "$(date -u +%FT%TZ) deploying $tag ($sha)"
git reset -q --hard "$sha"
pnpm install --frozen-lockfile --ignore-scripts --silent
pnpm typecheck
launchctl kickstart -k "gui/$(id -u)/com.yourco.headless-ops"
echo "$(date -u +%FT%TZ) restarted"
