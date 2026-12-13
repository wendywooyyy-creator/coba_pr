#!/usr/bin/env bash
# Build APK PR Bot (tanpa Android Studio).
# Pakai:  bash android/build-apk.sh
set -e
cd "$(dirname "$0")"

TOOLS="$HOME/android-tools"
export JAVA_HOME="$TOOLS/jdk-17.0.21.1+2"
export ANDROID_HOME="$TOOLS/sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="$JAVA_HOME/bin:$PATH"

# Selalu sinkronkan mesin bot dengan sw.js terbaru
cp ../sw.js app/src/main/assets/engine.js

GRADLE="$TOOLS/gradle-8.7/bin/gradle"
"$GRADLE" --no-daemon assembleDebug "$@"

# Salin ke root repo supaya app-debug.apk di root selalu versi terbaru.
cp app/build/outputs/apk/debug/app-debug.apk ../app-debug.apk

echo
echo "APK: android/app/build/outputs/apk/debug/app-debug.apk"
echo "Disalin ke: app-debug.apk"
