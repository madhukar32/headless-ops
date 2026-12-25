#!/bin/sh
# Stands in for `claude` in tests. Prints one stream-json result line.
# TZ=fail exits 1; TZ=hang sleeps so the timeout fires.
case "$TZ" in
  fail) echo "boom" >&2; exit 1 ;;
  hang) sleep 30 ;;
esac
printf '{"type":"assistant","message":{"content":[]}}\n'
printf '{"type":"result","subtype":"success","is_error":false,"result":"ran %s","total_cost_usd":0.01}\n' "$2"
