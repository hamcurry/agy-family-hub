#!/bin/bash
# AGY Family Hub - macOS setup (install / update / repair / uninstall)
cd "$(dirname "$0")" || exit 1
exec /bin/bash "./setup/agy-setup.sh" "$@"
