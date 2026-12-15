#!/bin/sh
# Start both API and worker with this wrapper under the same local user.
set -eu
if [ "${NODE_ENV:-}" = production ] || [ "$#" -eq 0 ]; then
  echo "Development only: sh scripts/with-local-storage.sh <command> [args...]" >&2
  exit 2
fi
umask 077
export STORAGE_DRIVER=local
export STORAGE_LOCAL_ROOT="${STORAGE_LOCAL_ROOT:-$HOME/.local/share/forma-class/uploads}"
case "$STORAGE_LOCAL_ROOT" in
  /*) mkdir -p "$STORAGE_LOCAL_ROOT" ;;
  *) echo "STORAGE_LOCAL_ROOT must be absolute" >&2; exit 2 ;;
esac
exec "$@"
