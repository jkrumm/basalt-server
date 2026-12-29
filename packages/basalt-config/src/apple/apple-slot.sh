#!/usr/bin/env bash
# basalt-apple-slot [--sim | --build | --alone] [--name <step>] <cmd…>: run an Apple build, test or device step inside the
# dev host's machine budget.
#
#   on the dev host  `factory slot run --name <step>`: a test slot of the factory's apple class (every step named `*-apple`),
#                    one holder at a time across repos. That is the only guard; there is no lock file. While the factory
#                    server is down its host-local slots know no class.
#   elsewhere        (hosted CI, a laptop; no `factory`): the bare command
#
# --name  the step's name, default <repository directory>-apple. It must end in -apple outside --build (else exit 2): a
#         differently named step gets no apple class and runs beside other Apple jobs.
# --build the command only compiles, or runs tests that touch nothing outside this checkout and its temporary folders: no
#         simulator, no device, no signing identity, no app window. It takes an ordinary slot of its own name (default
#         <repository directory>-build), passed with --mac: it needs macOS, so it stays on the host and takes no apple class.
#         Two such runs never share a build folder: each worktree has its own.
# again   every step runs (--again): factory answers a call already green on the same tree without running it, and what a
#         step built, signed or installed is read later and may be gone.
# --sim   the command may use a simulator, which stays up for the next --sim step. Before the command the simulator named by
#         APPLE_SIM (default SWIFT_SIM, else iPhone 17) is booted with bootstatus -b, so an xcodebuild started while it is down
#         cannot boot it and shut it down again. The end of the step never shuts it down at once: it arms a late shutdown after
#         APPLE_SIM_QUIET seconds (default 600) without one, or after APPLE_SIM_PRESSURE_QUIET seconds (default 180) at memory
#         pressure level 2 or more. The late shutdown is a process of its own (own session, no file of a checkout): each --sim
#         step arms one at its start and at its end (so a step killed outright is covered), which replaces the earlier one. It
#         runs the shutdown as a step of the apple class, so never under another repo's Apple job; it asks again after a wait
#         that ran out, and leaves once it has run or been replaced. Its state file is one per host, shared by all repos:
#         $XDG_STATE_HOME/basalt-apple-slot/sim-off. Without `factory` the shutdown is at the end of the step.
#         KEEP_SIM=1 keeps the simulator up. A simulator is booted inside the --sim step that uses it; an existing one is
#         reused, none is created per run. A step without --sim that gets the class shuts a pending shutdown's simulators down
#         only under memory pressure (level 2 or more): below that it leaves them up and the shutdown runs at its time.
# --alone the step is a measured run: before it, every simulator is shut down, pending or booted, at any memory pressure and
#         whatever KEEP_SIM says. Use it for a step that measures, never for one that only builds or tests. It takes the class
#         like a bare step and cannot be combined with --sim or --build.
# xcodebuild: in every mode the command finds xcode-shim, beside this script, first on PATH. It adds `-jobs ${APPLE_JOBS:-4}`
#         to a build or test (APPLE_JOBS=0: none) and `-collect-test-diagnostics never` to a test, unless the call names its own.
# cargo, CMake: every mode exports CARGO_BUILD_JOBS and CMAKE_BUILD_PARALLEL_LEVEL (CMake's ninja builds included) as
#         ${APPLE_JOBS:-4}, unless the caller set them. APPLE_JOBS=0 exports neither.
# Re-entrant: BASALT_APPLE_SLOT marks a running wrapper, so a make target called by another one runs bare. An Apple step
# inside any other slot (a --build one too) still asks for the class: factory would otherwise run it bare. So never wrap this
# in a `factory slot run` named `*-apple` of your own: the two would wait for each other.
# Exit 75 = no slot within the wait (FACTORY_SLOT_WAIT_MS, default 45 min).
set -u

# A package manager installs the bin as a symlink: the shim lies beside the real file.
self="${BASH_SOURCE[0]}"
while [[ -L "$self" ]]; do
  link="$(readlink "$self")"
  [[ "$link" == /* ]] || link="$(dirname "$self")/$link"
  self="$link"
done
here="$(cd "$(dirname "$self")" && pwd -P)"
self="$here/$(basename "$self")"

usage() { echo "usage: basalt-apple-slot [--sim | --build | --alone] [--name <step>] <cmd…>" >&2; exit 2; }

sim=0 build=0 alone=0 name=""
while [[ "${1:-}" == --sim || "${1:-}" == --build || "${1:-}" == --alone || "${1:-}" == --name ]]; do
  case "$1" in
    --sim) sim=1 ;;
    --build) build=1 ;;
    --alone) alone=1 ;;
    --name)
      [[ -n "${2:-}" ]] || usage
      name="$2"
      shift
      ;;
  esac
  shift
done
(( sim + build + alone < 2 )) || { echo "basalt-apple-slot: give one of --sim, --build and --alone" >&2; exit 2; }
if (( !build )) && [[ -n "$name" && "$name" != *-apple ]]; then
  echo "basalt-apple-slot: --name $name does not end in -apple: the step would get no apple class" >&2
  exit 2
fi
[[ $# -gt 0 ]] || usage
sim_name="${APPLE_SIM:-${SWIFT_SIM:-iPhone 17}}"

# The repository's directory: of the main checkout, so every worktree of a repo gives the same step names.
repo_name() {
  local common
  common="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || common=""
  if [[ "$common" == */.git ]]; then basename "${common%/.git}"; else basename "$PWD"; fi
}

# Every xcodebuild started below is the narrow one.
[[ "$PATH" == "$here/xcode-shim:"* ]] || export PATH="$here/xcode-shim:$PATH"
# The same cap for cargo and for the CMake build a crate starts; a value the caller set stays.
if [[ "${APPLE_JOBS:-4}" != 0 ]]; then
  export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-${APPLE_JOBS:-4}}"
  export CMAKE_BUILD_PARALLEL_LEVEL="${CMAKE_BUILD_PARALLEL_LEVEL:-${APPLE_JOBS:-4}}"
fi

sim_off() { xcrun simctl shutdown all >/dev/null 2>&1 || true; }

# What the late shutdown runs: <state file> <its token> <class step name> <due, epoch seconds> <poll seconds>. It ends as
# soon as the state file holds another token.
# shellcheck disable=SC2016
LATE='
while [[ "$(cat "$1" 2>/dev/null)" == "$2" ]]; do
  if (( $(date +%s) >= $4 )) && factory slot run --again --name "$3" -- sh -c \
    "[ \"\$(cat \"\$1\" 2>/dev/null)\" = \"\$2\" ] || exit 0; xcrun simctl shutdown all; rm -f \"\$1\"" late "$1" "$2"; then
    exit 0
  fi
  sleep "$5"
done'

sim_state="${XDG_STATE_HOME:-$HOME/.local/state}/basalt-apple-slot/sim-off"

# Replace any pending late shutdown with one due $1 seconds from now (default APPLE_SIM_QUIET). The process leaves this step's
# slot behind: with FACTORY_SLOT_ACTIVE its shutdown would run bare, with FACTORY_SLOT_OPEN=1 without a slot after a wait.
arm() {
  local token="$$.$RANDOM$RANDOM"
  mkdir -p "${sim_state%/*}" && echo "$token" >"$sim_state.$$" && mv -f "$sim_state.$$" "$sim_state" || return 1
  # shellcheck disable=SC2016
  env -u FACTORY_SLOT_ACTIVE -u FACTORY_SLOT_OPEN -u FACTORY_SLOT_WAIT_MS \
    perl -MPOSIX -e 'exit 0 if fork // die; setsid; chdir "/"; POSIX::close($_) for 3..1023; exec @ARGV or die' \
    bash -c "$LATE" apple-slot-sim-off "$sim_state" "$token" "$name" \
    $(( $(date +%s) + ${1:-${APPLE_SIM_QUIET:-600}} )) "${APPLE_SIM_POLL:-5}" </dev/null >/dev/null 2>&1
}

# The memory pressure level: 1 normal, 2 or more under pressure.
pressure() {
  local level
  level="$(sysctl -n kern.memorystatus_vm_pressure_level 2>/dev/null)"
  echo "${level:-1}"
}

# The end of a --sim step: a late shutdown, never an immediate one (only a state file that cannot be written shuts down now).
sim_end() {
  local quiet="${APPLE_SIM_QUIET:-600}"
  if (( $(pressure) >= 2 )); then quiet="${APPLE_SIM_PRESSURE_QUIET:-180}"; fi
  if arm "$quiet"; then return 0; fi
  rm -f "$sim_state"
  sim_off
}

# A step without --sim that holds the class: under memory pressure (level 2 or more) a pending late shutdown is taken over.
# Its simulators are shut down now and the state file goes, so nothing runs later beside this step. Below that the simulator
# stays up and the pending shutdown runs at its time. KEEP_SIM=1 leaves them as they are.
claim_sims() {
  [[ "${KEEP_SIM:-}" != 1 && -e "$sim_state" ]] || return 0
  (( $(pressure) >= 2 )) || return 0
  sim_off
  rm -f "$sim_state"
}

# --alone: every simulator is shut down before the step, and the pending late shutdown is dropped, at any pressure level and
# whatever KEEP_SIM says: a measured run does not share the host with a booted simulator.
alone_off() {
  rm -f "$sim_state"
  sim_off
}

run() {
  if (( alone )); then alone_off; fi
  if (( sim )); then
    if [[ "${KEEP_SIM:-}" == 1 ]]; then
      rm -f "$sim_state"
    else
      if command -v factory >/dev/null 2>&1; then
        arm || true
        trap sim_end EXIT
      else
        trap sim_off EXIT
      fi
      trap 'exit 143' TERM HUP INT
    fi
    # The simulator the step names is booted before its command, so an xcodebuild started meanwhile finds it up.
    xcrun simctl bootstatus "$sim_name" -b >/dev/null || true
  fi
  "$@"
}

# A --build step takes its default name where it is used: only an apple step arms a shutdown under its name.
if (( !build )) && [[ -z "$name" ]]; then name="$(repo_name)-apple"; fi

if [[ -n "${BASALT_APPLE_SLOT:-}" ]]; then
  # BASALT_APPLE_SLOT_ENTRY comes only from the re-exec at the end, for the step that first gets the class. A step nested in
  # a running one does not claim it again, so a --sim step's own simulator stays up.
  if [[ -n "${BASALT_APPLE_SLOT_ENTRY:-}" ]]; then
    unset BASALT_APPLE_SLOT_ENTRY
    (( sim )) || claim_sims
  fi
  run "$@"
  exit $?
fi

if ! command -v factory >/dev/null 2>&1; then
  export BASALT_APPLE_SLOT=1   # a script that puts itself in the slot would otherwise do so forever
  run "$@"
  exit $?
fi

# BASALT_APPLE_SLOT stays unset: what the command itself puts in the Apple slot still takes the class.
if (( build )); then exec factory slot run --mac --again --name "${name:-$(repo_name)-build}" -- "$@"; fi

export BASALT_APPLE_SLOT=1
# The class is entered by running this wrapper again, so its first step sees BASALT_APPLE_SLOT_ENTRY and claims a pending
# shutdown.
mode=()
if (( sim )); then mode=(--sim); elif (( alone )); then mode=(--alone); fi
exec env -u FACTORY_SLOT_ACTIVE -u FACTORY_SLOT_OPEN BASALT_APPLE_SLOT_ENTRY=1 \
  factory slot run --again --name "$name" -- "$self" ${mode[@]+"${mode[@]}"} --name "$name" "$@"
