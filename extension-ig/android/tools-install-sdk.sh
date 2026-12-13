#!/usr/bin/env bash
# Install Android SDK packages untuk build APK (JDK 17 sudah ada di ~/android-tools)
set -e
TOOLS="$HOME/android-tools"
export JAVA_HOME="$TOOLS/jdk-17.0.21.1+2"
export PATH="$JAVA_HOME/bin:$PATH"
export SDK_ROOT="$TOOLS/sdk"
SDKM="$SDK_ROOT/cmdline-tools/latest/bin/sdkmanager.bat"

echo "=== licenses ==="
yes | "$SDKM" --sdk_root="$SDK_ROOT" --licenses || true
echo "=== packages ==="
yes | "$SDKM" --sdk_root="$SDK_ROOT" "platform-tools" "platforms;android-34" "build-tools;34.0.0"
echo "=== done ==="
ls "$SDK_ROOT"
