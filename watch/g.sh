#!/bin/bash
# usage: ./g.sh <logname> <gradle args...>   (Hark sandbox build helper: local arm64 SDK + offline Gradle cache)
. /workspace/tools/arm64/env.sh; unset TORQUE_BUILD_ROOT
export TETHER_BUILD_ROOT=/workspace/tools/arm64/build/tether
cd "$(dirname "$0")"
LOG=$(pwd)/../logs/$1.log; shift
mkdir -p $(dirname $LOG)
gradle --offline -Dorg.gradle.jvmargs="-Xmx900m -XX:MaxMetaspaceSize=384m -XX:TieredStopAtLevel=1 -XX:ReservedCodeCacheSize=96m -XX:+UseSerialGC" "$@" > $LOG 2>&1
echo "GRADLE_EXIT $?" >> $LOG
