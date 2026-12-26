#!/bin/bash
# Generate EdDSA signing keys for Sparkle updates
# Run this ONCE and save the private key securely!

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
KEYS_DIR="$PROJECT_DIR/.sparkle-keys"
KEY_ACCOUNT="com.824zzy.AgentVisor"

echo "=== Sparkle EdDSA Key Generation ==="
echo ""

# Check if keys already exist
if [ -f "$KEYS_DIR/eddsa_private_key" ]; then
    echo "WARNING: Keys already exist at $KEYS_DIR"
    echo "If you regenerate keys, existing users won't be able to update!"
    read -p "Do you want to regenerate? (y/N) " -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
        echo "Aborted."
        exit 0
    fi
fi

mkdir -p "$KEYS_DIR"

# Generate the key pair (stores in Keychain, prints public key)
echo "Generating EdDSA key pair..."
PUBLIC_KEY=$(
    "$SCRIPT_DIR/sparkle-tool.sh" generate_keys --account "$KEY_ACCOUNT" |
        grep -oE '[A-Za-z0-9+/=]{40,}'
)

# Export private key to file
echo "Exporting private key to file..."
"$SCRIPT_DIR/sparkle-tool.sh" generate_keys --account "$KEY_ACCOUNT" -x "$KEYS_DIR/eddsa_private_key"
chmod 600 "$KEYS_DIR/eddsa_private_key"

echo ""
echo "=== IMPORTANT ==="
echo ""
echo "Private key saved to: $KEYS_DIR/eddsa_private_key"
echo "KEEP THIS FILE SECURE! Add it to .gitignore!"
echo ""
echo "Your PUBLIC key (compare against the legacy SUPublicEDKey):"
echo ""
echo "  $PUBLIC_KEY"
echo ""
echo "The private key has also been added to your macOS Keychain."
echo ""

# Add to .gitignore if not already there
if ! grep -q ".sparkle-keys" "$PROJECT_DIR/.gitignore" 2>/dev/null; then
    echo "" >> "$PROJECT_DIR/.gitignore"
    echo "# Sparkle signing keys (NEVER commit these!)" >> "$PROJECT_DIR/.gitignore"
    echo ".sparkle-keys/" >> "$PROJECT_DIR/.gitignore"
    echo "Added .sparkle-keys/ to .gitignore"
fi

echo ""
echo "Next steps:"
echo "1. Check the public key against config/release-signing.env before signing updates"
echo "2. Run ./scripts/build.sh to build a release"
echo "3. Run ./scripts/create-release.sh to create a signed ZIP and appcast"
