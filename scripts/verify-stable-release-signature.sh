#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
source "$SCRIPT_DIR/lib/release-signing.sh"
source "$PROJECT_DIR/config/release-signing.env"

APP_PATH="${1:-}"
if [[ -z "$APP_PATH" ]]; then
    echo "Usage: $0 /path/to/Agent\ Visor.app" >&2
    exit 2
fi

if [[ ! -d "$APP_PATH" ]]; then
    echo "ERROR: app bundle not found: $APP_PATH" >&2
    exit 1
fi

codesign --verify --deep --strict "$APP_PATH"

SIGNATURE_TARGETS=("$APP_PATH")
NATIVE_HELPER="$APP_PATH/Contents/Helpers/Agent Visor Native Helper.app"
if [[ -d "$NATIVE_HELPER" ]]; then
    SIGNATURE_TARGETS+=("$NATIVE_HELPER")
fi

for target in "${SIGNATURE_TARGETS[@]}"; do
    signing_info="$(codesign -dvvv "$target" 2>&1)"
    designated_requirement="$(codesign -d -r- "$target" 2>&1)"
    release_signature_is_stable \
        "$signing_info" \
        "$designated_requirement" \
        "$AGENT_VISOR_RELEASE_IDENTITY" \
        "$AGENT_VISOR_RELEASE_CERT_SHA1"
done
echo "Stable release signature PASS"
