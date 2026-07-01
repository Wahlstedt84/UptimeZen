#!/usr/bin/env bash
#
# Build a multi-arch (amd64 + arm64) UptimeZen image and push it to Docker Hub.
#
# Usage:
#   docker login                # once, with your Docker Hub user + access token
#   ./push.sh <user>            # builds + pushes <user>/uptimezen:latest
#   ./push.sh <user> v2         # pushes BOTH :latest and :v2 (rollback-friendly)
#
set -euo pipefail

HUB_USER="${1:?Usage: ./push.sh <dockerhub-username> [version-tag]}"
VERSION="${2:-}"
REPO="docker.io/${HUB_USER}/uptimezen"

# Always update :latest; also apply a pinned version tag when one is given, so a
# single build produces both (buildx accepts multiple --tag flags).
TAGS=(--tag "${REPO}:latest")
if [[ -n "${VERSION}" ]]; then
  TAGS+=(--tag "${REPO}:${VERSION}")
fi

echo "==> Building and pushing multi-arch image (linux/amd64, linux/arm64):"
echo "    ${REPO}:latest"
if [[ -n "${VERSION}" ]]; then
  echo "    ${REPO}:${VERSION}"
fi
echo

# A multi-platform build must push directly to the registry — a local docker
# image can only hold one architecture. The manifest list it creates lets the
# server pull whichever arch it actually is, automatically.
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  "${TAGS[@]}" \
  --push \
  .

echo
echo "==> Done. Update the server with:"
echo "    docker compose -f docker-compose.prod.yml pull && docker compose -f docker-compose.prod.yml up -d"
if [[ -n "${VERSION}" ]]; then
  echo
  echo "    To roll back later, point the image at ${REPO}:${VERSION} and re-run up -d."
fi
