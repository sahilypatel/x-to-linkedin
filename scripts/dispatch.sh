#!/bin/zsh
# Start the cross-post workflow every 15 minutes from cron or a LaunchAgent
# on a machine that stays awake.
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
cd "$(dirname "$0")/.." || exit 1
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) starting crosspost"
gh workflow run crosspost.yml
code=$?
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) gh workflow run exited $code"
exit $code
