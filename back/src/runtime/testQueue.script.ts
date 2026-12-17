import { installCommandWrapperLines } from "./commandWrapper.script.js";
import { TEST_WORKER_CAP } from "./testWorkers.script.js";

export const NODE_WRAPPER_PATH = "/usr/local/sbin/node";
export const REAL_NODE_PATH = "/usr/local/bin/node";
export const TEST_QUEUE_DIR = "/tmp/vibehub-test-queue";
export const TEST_QUEUE_SLOTS = 3;
export const TEST_QUEUE_MAX_WAIT_S = 300;
const WRAPPER_MARKER = "VIBEHUB_NODE_WRAPPER";

export function nodeWrapperSource(): string {
  const slots = Array.from({ length: TEST_QUEUE_SLOTS }, (_, index) => index + 1).join(" ");
  return `#!/bin/sh
# ${WRAPPER_MARKER}
NODE=${REAL_NODE_PATH}
QUEUE=${TEST_QUEUE_DIR}
MAX_WAIT=${TEST_QUEUE_MAX_WAIT_S}
[ -z "\${VIBEHUB_TEST_SLOT:-}" ] || exec "$NODE" "$@"

runner= capped= one_shot=
for arg do
  case "$runner:$arg" in
    :--watch*) break ;;
    :--test) runner=node ;;
    :--test-concurrency*) capped=1 ;;
    :-*) ;;
    :vitest|:*/vitest|:*/vitest.mjs) runner=vitest ;;
    :jest|:*/jest|:*/jest.js) runner=jest ;;
    :*) break ;;
    *:--watch|*:--watchAll|*:--help|*:-h|*:--version|*:-v) runner=; break ;;
    vitest:watch|vitest:dev|vitest:list|vitest:init|vitest:-w|vitest:--ui) runner=; break ;;
    vitest:run|vitest:--run) one_shot=1 ;;
    jest:--maxWorkers*|jest:-w*|jest:-i|jest:--runInBand|node:--test-concurrency*) capped=1 ;;
  esac
done
[ "$runner" != vitest ] || [ -n "$one_shot" ] || [ ! -t 0 ] || runner=
[ -n "$runner" ] || exec "$NODE" "$@"

case "$runner:$capped" in
  jest:) set -- "$@" --maxWorkers=${TEST_WORKER_CAP} ;;
  node:) set -- --test-concurrency=${TEST_WORKER_CAP} "$@" ;;
esac
mkdir -p "$QUEUE" 2>/dev/null
{ [ -w "$QUEUE" ] && command -v flock >/dev/null; } || exec "$NODE" "$@"

waited=0
while :; do
  for slot in ${slots}; do
    exec 9>"$QUEUE/slot-$slot"
    if flock -n 9; then
      export VIBEHUB_TEST_SLOT="$slot"
      exec "$NODE" "$@"
    fi
  done
  [ "$waited" -gt 0 ] || echo "vibehub: ${TEST_QUEUE_SLOTS} rodadas de teste em andamento no runner; esperando vaga (até $MAX_WAIT s)" >&2
  if [ "$waited" -ge "$MAX_WAIT" ]; then
    exec 9>&-
    exec "$NODE" "$@"
  fi
  sleep 1
  waited=$((waited + 1))
done
`;
}

export function installNodeWrapperLines(): string[] {
  return installCommandWrapperLines({
    realPath: REAL_NODE_PATH, wrapperPath: NODE_WRAPPER_PATH, marker: WRAPPER_MARKER, source: nodeWrapperSource(),
  });
}
