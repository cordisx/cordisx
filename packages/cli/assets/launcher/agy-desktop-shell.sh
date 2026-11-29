#!/bin/sh

# Antigravity reads a login shell after inheriting the launch environment.
# CordisX has already captured that shell once and pinned the selected gateway.
# Return only SHELL to the App's environment reader, so its merge retains the
# pinned values without exposing credentials in this helper's arguments.
real_shell=${CORDISX_AGY_ORIGINAL_SHELL:-/bin/sh}

if [ "${ANTIGRAVITY_RESOLVING_ENVIRONMENT:-}" = 1 ]; then
  if [ "$#" -eq 2 ] && [ "$1" = -ilc ]; then
    # Antigravity's reader uses echo -n for framing; macOS /bin/sh need not
    # interpret that option. A noninteractive bash preserves the expected frame.
    exec /usr/bin/env -i "SHELL=$real_shell" /bin/bash -c "$2"
  fi
  # Unknown readers must not fall through to a login shell which could replace
  # the selected gateway. The App's finite read budget will use its parent env.
  exec /bin/sleep 65
fi

export SHELL="$real_shell"
unset CORDISX_AGY_ORIGINAL_SHELL
exec "$real_shell" "$@"
