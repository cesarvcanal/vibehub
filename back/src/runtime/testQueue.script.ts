import { installCommandWrapperLines } from "./commandWrapper.script.js";

export const NODE_WRAPPER_PATH = "/usr/local/sbin/node";
export const REAL_NODE_PATH = "/usr/local/bin/node";
export const TEST_QUEUE_DIR = "/tmp/vibehub-test-queue";
export const TEST_QUEUE_SLOTS = 3;
export const TEST_QUEUE_MAX_WAIT_S = 300;
export const TEST_RUN_CPUS = 3;
export const SKIP_TEST_QUEUE_EXPORT = "export VIBEHUB_TEST_SLOT=merge";
const WRAPPER_MARKER = "VIBEHUB_NODE_WRAPPER";

export function nodeWrapperSource(): string {
  const slots = Array.from({ length: TEST_QUEUE_SLOTS }, (_, index) => index + 1).join(" ");
  return `#!/bin/bash
# ${WRAPPER_MARKER}
case "\${VIBEHUB_TEST_SLOT#merge} $*" in
  " "*vitest*|" "*jest*|" "*--test*) ;;
  *) exec ${REAL_NODE_PATH} "$@" ;;
esac

is_test_run() {
  local arg runner= value_next= one_shot=
  for arg; do
    if [ -n "$value_next" ]; then value_next=; continue; fi
    case "$runner:$arg" in
      :--test) runner=node ;;
      :--watch*|:-e|:-p|:-pe|:--eval|:--print) return 1 ;;
      :-*=*|:--test-only|:--test-force-exit|:--test-update-snapshots|:--test-randomize) ;;
      :-r|:--require|:--import|:--loader|:--experimental-loader|:-C|:--conditions) value_next=1 ;;
      :--env-file|:--env-file-if-exists|:--input-type|:--title|:--disable-warning|:--test-*) value_next=1 ;;
      :-*) ;;
      :vitest|:*/vitest|:*/vitest.mjs) runner=vitest_command ;;
      :jest|:*/jest|:*/jest.js) runner=jest ;;
      :*) return 1 ;;
      *:--watch|*:--watchAll|*:--help|*:-h|*:--version|*:-v) return 1 ;;
      vitest*:-c|vitest*:--config|vitest*:-r|vitest*:--root|vitest*:--dir|vitest*:--project|vitest*:--mode) value_next=1 ;;
      vitest*:-t|vitest*:--testNamePattern|vitest*:--reporter|vitest*:--outputFile|vitest*:--shard) value_next=1 ;;
      vitest*:--environment|vitest*:--pool|vitest*:--maxWorkers|vitest*:--testTimeout|vitest*:--retry|vitest*:--bail) value_next=1 ;;
      vitest_command:watch|vitest_command:dev|vitest_command:list|vitest_command:init) return 1 ;;
      vitest*:-w|vitest*:--ui) return 1 ;;
      vitest_command:run|vitest*:--run) runner=vitest; one_shot=1 ;;
      vitest_command:-*) ;;
      vitest_command:*) runner=vitest ;;
      jest:--listTests|jest:--showConfig|jest:--init|jest:--clearCache) return 1 ;;
    esac
  done
  case "$runner" in
    vitest*) [ -n "$one_shot" ] || [ ! -t 0 ] ;;
    *) [ -n "$runner" ] ;;
  esac
}

take_slot() {
  local slot waited=0
  mkdir -p ${TEST_QUEUE_DIR} 2>/dev/null
  command -v flock >/dev/null || return 1
  while :; do
    for slot in ${slots}; do
      { exec 9>"${TEST_QUEUE_DIR}/slot-$slot"; } 2>/dev/null || return 1
      if flock -n 9; then VIBEHUB_TEST_SLOT=$slot; return 0; fi
    done
    exec 9>&-
    [ "$waited" -gt 0 ] || echo "vibehub: ${TEST_QUEUE_SLOTS} rodadas de teste em andamento no runner; esperando vaga (até ${TEST_QUEUE_MAX_WAIT_S} s)" >&2
    [ "$waited" -lt ${TEST_QUEUE_MAX_WAIT_S} ] || return 1
    sleep 2
    waited=$((waited + 2))
  done
}

limit_cpus() {
  local total first
  total=$(nproc) || return
  [ "$total" -gt ${TEST_RUN_CPUS} ] || return
  case "$VIBEHUB_TEST_SLOT" in
    [0-9]*) first=$(((VIBEHUB_TEST_SLOT - 1) * ${TEST_RUN_CPUS})) ;;
    *) first=$$ ;;
  esac
  taskset -cp "$(for offset in $(seq 0 ${TEST_RUN_CPUS - 1}); do printf '%s,' $(((first + offset) % total)); done | sed 's/,$//')" $$
}

if is_test_run "$@"; then
  [ -n "$VIBEHUB_TEST_SLOT" ] || take_slot || VIBEHUB_TEST_SLOT=none
  export VIBEHUB_TEST_SLOT
  limit_cpus >/dev/null 2>&1
fi
exec ${REAL_NODE_PATH} "$@"
`;
}

export function installNodeWrapperLines(): string[] {
  return installCommandWrapperLines({
    realPath: REAL_NODE_PATH, wrapperPath: NODE_WRAPPER_PATH, marker: WRAPPER_MARKER, source: nodeWrapperSource(),
  });
}
