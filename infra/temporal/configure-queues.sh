#!/bin/sh
set -eu

ADDRESS="${TEMPORAL_ADDRESS:-temporal:7233}"
NAMESPACE="${TEMPORAL_NAMESPACE:-flows}"
RPS="${FAIRNESS_KEY_RPS:-10}"
EVENT_SHARDS="${EVENT_SHARDS:-1}"
ONDEMAND_SHARDS="${ONDEMAND_SHARDS:-1}"
BACKGROUND_SHARDS="${BACKGROUND_SHARDS:-1}"

until temporal operator namespace describe --address "$ADDRESS" --namespace "$NAMESPACE" >/dev/null 2>&1; do
  echo "waiting for namespace $NAMESPACE at $ADDRESS"
  sleep 2
done

configure() {
  prefix="$1"
  count="$2"
  i=0
  while [ "$i" -lt "$count" ]; do
    queue="$prefix-$i"
    temporal task-queue config set --address "$ADDRESS" --namespace "$NAMESPACE" --task-queue "$queue" --task-queue-type activity \
      --fairness-key-rps-limit-default "$RPS" --fairness-key-rps-limit-reason "per-account dispatch limit at weight 1"
    echo "configured $queue: activity fairness-key rps limit $RPS"
    i=$((i + 1))
  done
}

configure flows "$EVENT_SHARDS"
configure flows-ondemand "$ONDEMAND_SHARDS"
configure flows-background "$BACKGROUND_SHARDS"
echo "queue configuration done"
