#!/usr/bin/env bash
# basalt-mac-release <sign|notarize|verify|pack> --config <file.json>: turn a built Mac app into a Developer ID release.
# It never builds, never publishes and takes no slot: wrap the call in basalt-apple-slot.
#
#   sign      every nested piece of code, deepest first, the app last, never --deep; then verify --developer-id
#   notarize  [--resume <id>]: submit the signed app, wait for Apple's verdict, staple the ticket. It never signs. The
#             submission id is printed and stored beside the app (<app>.notary.json) with the app's code hash before the
#             wait, so the next run on the same bytes waits on that id; --resume waits on the id you name
#   verify    [--developer-id | --release]: Developer ID authority, team, Hardened Runtime and secure timestamp on every
#             piece, no get-task-allow, the config's expect lists and version command; --release adds the stapled ticket,
#             Gatekeeper and the provisioning profile. Without a flag an ad-hoc signature passes
#   pack      [--out <dir>] [--notes <file> --url-prefix <url>]: the archives, from an app that passes verify --release
#             only. Each one is unpacked and verified again. Their paths go to stdout, everything else to stderr
#
# The config (paths relative to its own directory; an unknown key is exit 2):
#   app             the built .app
#   entitlements    a plist for the app; without it the app keeps the entitlements it carries
#   profileEnv      the name of a variable that holds the Developer ID provisioning profile, as a path or as base64. With
#                   the variable empty the app is signed without the profile and without the entitlements that need one
#   expect          {entitlements: the app claims exactly these keys, executables: these Mach-O files are in the app}
#   versionCommand  [<executable in the app>, <argument>...]: the last word it prints is CFBundleShortVersionString
#   pack            {kind: zip|dmg, update: none|sparkle|tauri}
#
# Credentials: the variable, else secrets-run read "$APPLE_CREDENTIALS_ITEM/<field>".
#   APPLE_TEAM_ID (team-id), ASC_KEY_P8 (asc-key-p8), ASC_KEY_ID (asc-key-id), ASC_ISSUER_ID (asc-issuer-id)
#   SPARKLE_ED_PRIVATE_KEY or the file SPARKLE_KEY_FILE (sparkle-ed-private-key); its tools: SPARKLE_BIN, else PATH
#   TAURI_SIGNING_PRIVATE_KEY or the file TAURI_SIGNING_PRIVATE_KEY_PATH (tauri-signing-private-key),
#   TAURI_SIGNING_PRIVATE_KEY_PASSWORD; the app's own Tauri CLI: TAURI_CLI
#   SIGNING_KEYCHAIN with SIGNING_KEYCHAIN_PASS_FILE: a keychain to unlock first. The identity is looked up on the search list
# NOTARY_TIMEOUT (40m) bounds a wait; STAPLE_RETRY_SECONDS (10) is the pause between five tries to staple.
# Exit 0 done, 1 refused or failed, 2 a wrong call or config.
# shellcheck disable=SC2015  # `a && b || fail` is meant: whatever fails on the way ends in the message
set -euo pipefail

# No child inherits a secret, least of all the app that versionCommand starts.
export -n APPLE_TEAM_ID ASC_KEY_P8 ASC_KEY_ID ASC_ISSUER_ID SPARKLE_ED_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY \
  TAURI_SIGNING_PRIVATE_KEY_PATH TAURI_SIGNING_PRIVATE_KEY_PASSWORD
TEAM="${APPLE_TEAM_ID:-}"
key_id="${ASC_KEY_ID:-}" issuer_id="${ASC_ISSUER_ID:-}"
key_file="" identity="" mounted="" failed=0

# Every line that leaves the script passes here: no team id or key id reaches a log.
redact() {
  local text value
  text="$(</dev/stdin)"
  for value in "$TEAM" "$key_id" "$issuer_id"; do
    [[ -z "$value" ]] || text="${text//"$value"/<redacted>}"
  done
  printf '%s\n' "$text"
}
say() { redact <<<"basalt-mac-release: $*" >&2; }
fail() { say "$*"; exit 1; }
refuse() { say "$*"; exit 2; }
problem() { say "$*"; failed=1; }

usage() {
  echo "usage: basalt-mac-release sign|notarize|verify|pack --config <file.json>
  notarize [--resume <id>]
  verify   [--developer-id | --release]
  pack     [--out <dir>] [--notes <file> --url-prefix <url>]"
}

# run <what failed> <cmd...>: quiet unless it fails.
run() {
  local what="$1" out
  shift
  out="$("$@" 2>&1)" || { redact <<<"$out" >&2; fail "$what"; }
}

work="$(mktemp -d "${TMPDIR:-/tmp}/basalt-mac-release.XXXXXX")"
work="$(cd "$work" && pwd -P)"
cleanup() {
  [[ -z "$mounted" ]] || hdiutil detach -force "$mounted" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 143' TERM HUP INT

# --- the call and the config -------------------------------------------------------------------------------------------

verb="${1:-}"
case "$verb" in
  sign | notarize | verify | pack) shift ;;
  -h | --help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
config="" resume="" mode="" out_dir="" notes="" url_prefix=""
while [[ $# -gt 0 ]]; do
  case "$verb:$1" in
    verify:--developer-id | verify:--release)
      [[ -z "$mode" ]] || refuse "give one of --developer-id and --release"
      mode="$1"
      shift
      continue
      ;;
    *:--config | notarize:--resume | pack:--out | pack:--notes | pack:--url-prefix)
      [[ -n "${2:-}" ]] || refuse "$1 needs a value"
      ;;
    *) usage >&2; exit 2 ;;
  esac
  case "$1" in
    --config) config="$2" ;;
    --resume) resume="$2" ;;
    --out) out_dir="$2" ;;
    --notes) notes="$2" ;;
    --url-prefix) url_prefix="${2%/}/" ;;
  esac
  shift 2
done
[[ -n "$config" ]] || { usage >&2; exit 2; }
command -v jq >/dev/null || fail "jq is required"
[[ -r "$config" ]] || refuse "cannot read the config $config"

config_errors="$(jq -r '
  def text: type == "string" and length > 0;
  def texts: type == "array" and all(.[]; text);
  def unknown($at; $known): (keys - $known)[] | "unknown key \($at)\(.)";
  def object($name; $known):
    if has($name) | not then empty
    elif .[$name] | type != "object" then "\($name) must be an object"
    else .[$name] | unknown("\($name)."; $known) end;
  if type != "object" then "the config must be an object" else
    unknown(""; ["app", "entitlements", "profileEnv", "expect", "versionCommand", "pack"]),
    object("expect"; ["entitlements", "executables"]),
    object("pack"; ["kind", "update"]),
    (if .app | text and endswith(".app") then empty else "app must be the path of a .app" end),
    (if has("entitlements") and (.entitlements | text | not) then "entitlements must be a path" else empty end),
    (if has("profileEnv") and (.profileEnv | text and test("^[A-Za-z_][A-Za-z0-9_]*$") | not)
      then "profileEnv must be the name of a variable" else empty end),
    (if has("versionCommand") and (.versionCommand | texts and length > 0 | not)
      then "versionCommand must be a list of words" else empty end),
    (.expect? | objects | to_entries[] | select(.value | texts | not) | "expect.\(.key) must be a list of words"),
    (.pack? | objects | select(.kind | IN("zip", "dmg") | not) | "pack.kind must be zip or dmg"),
    (.pack? | objects | select(.update // "none" | IN("none", "sparkle", "tauri") | not)
      | "pack.update must be none, sparkle or tauri")
  end' "$config" 2>/dev/null)" || refuse "$config is not valid JSON"
[[ -z "$config_errors" ]] || refuse "$config: $config_errors"

setting() { jq -r "$1 // empty" "$config"; }
base="$(cd "$(dirname "$config")" && pwd)"
from_base() { if [[ "$1" == /* ]]; then printf '%s' "$1"; else printf '%s' "$base/$1"; fi; }
app="$(from_base "$(setting .app)")"
app_name="$(basename "$app" .app)"
entitlements="$(setting .entitlements)"
[[ -z "$entitlements" ]] || entitlements="$(from_base "$entitlements")"
profile_env="$(setting .profileEnv)"
kind="$(setting .pack.kind)"
update="$(setting .pack.update)"
[[ -d "$app/Contents" ]] || fail "no app at $app"

# --- credentials --------------------------------------------------------------------------------------------------------

# credential <VARIABLE> <field>
credential() {
  local value="${!1:-}"
  if [[ -z "$value" ]]; then
    [[ -n "${APPLE_CREDENTIALS_ITEM:-}" ]] || { say "$1 is not set, nor APPLE_CREDENTIALS_ITEM to read it from"; return 1; }
    command -v secrets-run >/dev/null || { say "$1 is not set and secrets-run is not on PATH"; return 1; }
    # Its error would name the item.
    value="$(secrets-run read "$APPLE_CREDENTIALS_ITEM/$2" 2>/dev/null)" && [[ -n "$value" ]] ||
      { say "$1 is not set and secrets-run cannot read the field $2 of APPLE_CREDENTIALS_ITEM"; return 1; }
  fi
  printf '%s' "$value"
}

load_team() {
  [[ -n "$TEAM" ]] || TEAM="$(credential APPLE_TEAM_ID team-id)" || exit 1
}

# A PEM with real newlines and 64-character lines: a password manager turns its newlines into spaces, a CI secret may hold \n.
pem() {
  local value label body
  value="$(sed 's/\\n/ /g' | tr -s '[:space:]' ' ')"
  label="$(sed -nE 's/^ *-----BEGIN ([A-Z0-9 ]+)----- .*/\1/p' <<<"$value")"
  [[ -n "$label" ]] || { say "ASC_KEY_P8 is not a PEM key"; return 1; }
  body="$(sed -E "s/^ *-----BEGIN $label----- *//; s/ *-----END $label----- *\$//" <<<"$value" | tr -d '[:space:]')"
  printf -- '-----BEGIN %s-----\n%s\n-----END %s-----\n' "$label" "$(fold -w 64 <<<"$body")" "$label"
}

load_notary_key() {
  local key
  [[ -z "$key_file" ]] || return 0
  key="$(credential ASC_KEY_P8 asc-key-p8)" || exit 1
  key_id="$(credential ASC_KEY_ID asc-key-id)" || exit 1
  issuer_id="$(credential ASC_ISSUER_ID asc-issuer-id)" || exit 1
  (umask 077 && pem <<<"$key" >"$work/notary.p8") || exit 1
  key_file="$work/notary.p8"
}

# update_key <VARIABLE> <FILE_VARIABLE> <field>: prints the path of a key file only its owner can read.
update_key() {
  local path="${!2:-}" key
  if [[ -z "${!1:-}" && -n "$path" ]]; then
    [[ -r "$path" ]] || { say "cannot read the key file of $2"; return 1; }
    [[ -n "$(find -L "$path" ! -perm -040 ! -perm -004)" ]] || { say "the key file of $2 must be mode 0600"; return 1; }
    printf '%s' "$path"
    return
  fi
  key="$(credential "$1" "$3")" || return 1
  (umask 077 && printf '%s' "$key" >"$work/$3") || return 1
  printf '%s' "$work/$3"
}

load_identity() {
  local pass="${SIGNING_KEYCHAIN_PASS_FILE:-}"
  load_team
  if [[ -n "${SIGNING_KEYCHAIN:-}" ]]; then
    [[ -r "$pass" ]] || fail "SIGNING_KEYCHAIN needs SIGNING_KEYCHAIN_PASS_FILE, a readable file"
    security unlock-keychain -p "$(cat "$pass")" "$SIGNING_KEYCHAIN" >/dev/null 2>&1 || fail "cannot unlock SIGNING_KEYCHAIN"
  fi
  identity="$(security find-identity -v -p codesigning |
    awk -v team="($TEAM)" '/Developer ID Application:/ && index($0, team) && !found { print $2; found = 1 }')" ||
    fail "cannot list the signing identities"
  [[ -n "$identity" ]] || fail "no Developer ID Application identity of the team on the keychain search list"
}

# --- reading an app ----------------------------------------------------------------------------------------------------

info() { # <bundle> <key>
  plutil -extract "$2" raw -o - "$1/Contents/Info.plist" 2>/dev/null || { say "cannot read $2 of $(basename "$1")"; return 1; }
}

is_macho() {
  local type
  type="$(file -b "$1")" && [[ "$type" != "cannot open"* ]] || fail "cannot read $1"
  [[ "$type" == *Mach-O* ]]
}

# A bundle's main executable: codesign takes its path for the whole bundle, so it is signed and checked as the bundle.
is_main() {
  local name dir bundle main
  name="${1##*/}"
  dir="${1%/*}"
  case "$dir" in
    *.app/Contents/MacOS | *.xpc/Contents/MacOS | *.appex/Contents/MacOS)
      bundle="${dir%/Contents/MacOS}"
      main="$(info "$bundle" CFBundleExecutable)" || exit 1
      [[ "$name" == "$main" ]]
      ;;
    *"/$name.framework") true ;;
    *"/$name.framework/Versions/"*) [[ "${dir##*/Versions/}" != */* ]] ;;
    *) false ;;
  esac
}

# nested_code <app>: frameworks, helper apps, XPC services, extensions and loose Mach-O files, deepest first.
nested_code() {
  local path slashes
  find "$1/Contents" \( -type d \( -name '*.framework' -o -name '*.app' -o -name '*.xpc' -o -name '*.appex' \) \
    -o -type f \) | while IFS= read -r path; do
    if [[ ! -d "$path" ]]; then
      is_macho "$path" || continue
      ! is_main "$path" || continue
    fi
    slashes="${path//[^\/]/}"
    printf '%s\t%s\n' "${#slashes}" "$path"
  done | LC_ALL=C sort -t $'\t' -k1,1nr -k2 | cut -f2-
}

# claims <path> <json file>: the entitlements a piece carries, {} for none.
claims() {
  if ! codesign -d --entitlements - --xml "$1" >"$work/claims.plist" 2>"$work/claims.err"; then
    grep -q 'not signed at all' "$work/claims.err" || { redact <"$work/claims.err" >&2; fail "cannot read the entitlements of $1"; }
    : >"$work/claims.plist"
  fi
  if [[ -s "$work/claims.plist" ]]; then to_json "$work/claims.plist" "$2"; else echo '{}' >"$2"; fi
}
to_json() { run "cannot read the property list $1" plutil -convert json -o "$2" "$1"; }

# The entitlements macOS grants only through an embedded profile: a claim without one is killed at launch.
RESTRICTED='def restricted: startswith("com.apple.developer.")
  or . == "com.apple.application-identifier" or . == "keychain-access-groups";'
is_restricted() { jq -e "$RESTRICTED"' any(keys[]; restricted)' "$1" >/dev/null; }

# profile_covers <profile> <claims json> <bundle id>: prints why it does not.
profile_covers() {
  local plist="$work/profile.plist" ents all platform expires
  security cms -D -i "$1" >"$plist" 2>/dev/null || { echo "the provisioning profile does not decode"; return 1; }
  ents="$(plutil -extract Entitlements json -o - "$plist" 2>/dev/null)" &&
    all="$(plutil -extract ProvisionsAllDevices raw -o - "$plist" 2>/dev/null)" &&
    platform="$(plutil -extract Platform json -o - "$plist" 2>/dev/null)" &&
    expires="$(plutil -extract ExpirationDate raw -o - "$plist" 2>/dev/null)" ||
    { echo "the provisioning profile is not a Developer ID profile"; return 1; }
  jq -e --arg team "$TEAM" --arg id "$TEAM.$3" --arg all "$all" --argjson platform "$platform" '
    .["com.apple.application-identifier"] as $app
    | $all == "true" and ($platform | index("OSX") != null)
      and .["com.apple.developer.team-identifier"] == $team
      and ($app == $id or ($app // "" | endswith("*") and (rtrimstr("*") as $start | $id | startswith($start))))
    ' <<<"$ents" >/dev/null || { echo "the provisioning profile is not a Developer ID profile of the team for this app"; return 1; }
  jq -e --argjson granted "$ents" "$RESTRICTED"' all(keys[] | select(restricted); in($granted))' "$2" >/dev/null ||
    { echo "the provisioning profile does not grant every entitlement the app claims"; return 1; }
  [[ "$(date -u +%Y-%m-%dT%H:%M:%SZ)" < "$expires" ]] || { echo "the provisioning profile expired on $expires"; return 1; }
}

# --- verify ------------------------------------------------------------------------------------------------------------

check_code() { # <path> <label>
  local facts runtime='flags=0x[0-9a-f]+\([^)]*runtime'
  facts="$(codesign -dvv "$1" 2>&1)" || { problem "$2: no readable signature"; return 0; }
  facts=$'\n'"$facts"$'\n'
  [[ "$facts" == *$'\n'"Authority=Developer ID Application:"* ]] || problem "$2: the authority is not Developer ID Application"
  [[ "$facts" == *$'\n'"TeamIdentifier=$TEAM"$'\n'* ]] || problem "$2: signed by another team"
  [[ "$facts" =~ $runtime ]] || problem "$2: Hardened Runtime is off"
  [[ "$facts" == *$'\n'"Timestamp="* ]] || problem "$2: no secure timestamp"
  claims "$1" "$work/piece.json"
  jq -e 'has("com.apple.security.get-task-allow") | not' "$work/piece.json" >/dev/null ||
    problem "$2: get-task-allow is set, which notarization refuses"
}

check_profile() { # <app> <mode>; reads the app's claims from app.json
  local profile="$1/Contents/embedded.provisionprofile" bundle_id why
  if [[ -f "$profile" ]]; then
    bundle_id="$(info "$1" CFBundleIdentifier)" || exit 1
    is_restricted "$work/app.json" || problem "a provisioning profile is embedded, but no entitlement needs it"
    why="$(profile_covers "$profile" "$work/app.json" "$bundle_id")" || problem "$why"
    return 0
  fi
  ! is_restricted "$work/app.json" || problem "an entitlement needs a provisioning profile and none is embedded: macOS kills the app at launch"
  [[ -z "$profile_env" || "$2" != --release ]] || problem "no provisioning profile is embedded, and a release needs the one of $profile_env"
}

check_expected() { # <app> <mode>
  local item wrong unprofiled=false
  while IFS= read -r item; do
    [[ -f "$1/$item" ]] && is_macho "$1/$item" || problem "expected executable $item is missing"
  done < <(setting '.expect.executables[]?')
  # Signed without its profile (never a release), the app lacks the entitlements that need one.
  if [[ -n "$profile_env" && "$2" != --release && ! -f "$1/Contents/embedded.provisionprofile" ]]; then unprofiled=true; fi
  wrong="$(jq -r --slurpfile config "$config" --argjson unprofiled "$unprofiled" "$RESTRICTED"'
    keys as $claimed | $config[0].expect.entitlements | arrays | . as $expected
    | ($expected - $claimed | map(select(($unprofiled and restricted) | not) | "expected entitlement \(.) is missing")[]),
      ($claimed - $expected | map("entitlement \(.) is not expected")[])' "$work/app.json")" || fail "cannot compare the entitlements"
  [[ -z "$wrong" ]] || problem "$wrong"
}

check_version() { # <app>
  local version out word command=()
  while IFS= read -r word; do command+=("$word"); done < <(setting '.versionCommand[]?')
  [[ "${#command[@]}" -gt 0 ]] || return 0
  version="$(info "$1" CFBundleShortVersionString)" || exit 1
  command[0]="$1/${command[0]}"
  out="$("${command[@]}" 2>/dev/null)" || { problem "versionCommand failed"; return 0; }
  [[ "${out##*[[:space:]]}" == "$version" ]] || problem "versionCommand says '$out', the bundle is $version"
}

# What macOS itself says of an app or a disk image; it reads no signature with codesign.
check_ticket() {
  local how=(--type execute) verdict
  [[ "$1" != *.dmg ]] || how=(--type open --context context:primary-signature)
  xcrun stapler validate "$1" >/dev/null 2>&1 || problem "$(basename "$1"): no valid stapled ticket"
  verdict="$(spctl --assess "${how[@]}" --verbose=4 "$1" 2>&1)" || problem "$(basename "$1"): Gatekeeper refuses it: $verdict"
  grep -q 'source=Notarized Developer ID' <<<"$verdict" || problem "$(basename "$1"): Gatekeeper does not call it Notarized Developer ID"
}

verify_app() { # <app> <mode>
  local item facts
  failed=0
  run "the signature of $1 does not verify" codesign --verify --deep --strict "$1"
  facts="$(codesign -dvv "$1" 2>&1)" || fail "cannot read the signature of $1"
  if [[ -z "$2" ]] && grep -q '^Signature=adhoc' <<<"$facts"; then
    say "the ad-hoc signature verifies (not a release build)"
    return
  fi
  load_team
  check_code "$1" "$(basename "$1")"
  nested_code "$1" >"$work/verify.list" || fail "cannot list the code in $1"
  while IFS= read -r item; do
    check_code "$item" "${item#"$1"/}"
    [[ -d "$item" && "$item" != *.framework ]] || continue
    ! is_restricted "$work/piece.json" || [[ -f "$item/Contents/embedded.provisionprofile" ]] ||
      problem "${item#"$1"/}: an entitlement needs a provisioning profile and none is embedded"
  done <"$work/verify.list"
  claims "$1" "$work/app.json"
  check_profile "$1" "$2"
  check_expected "$1" "$2"
  [[ "$2" != --release ]] || check_ticket "$1"
  # A binary that failed a check is not started.
  [[ "$failed" != 0 ]] || check_version "$1"
  [[ "$failed" == 0 ]] || fail "$1 does not verify"
  if [[ "$2" == --release ]]; then say "verified: Developer ID, notarized and stapled"; else say "verified: Developer ID"; fi
}

# --- sign --------------------------------------------------------------------------------------------------------------

sign_piece() { # <path> <entitlements json>
  local args=(--force --options runtime --timestamp --sign "$identity")
  jq 'del(.["com.apple.security.get-task-allow"])' "$2" >"$work/keep.json"
  if [[ "$(jq length "$work/keep.json")" != 0 ]]; then
    run "cannot write the entitlements of $1" plutil -convert xml1 -o "$work/keep.plist" "$work/keep.json"
    args+=(--entitlements "$work/keep.plist")
  fi
  run "codesign failed for $1" codesign "${args[@]}" "$1"
}

# The app's own entitlements in app.json, and its profile in the bundle: both or neither.
prepare_app() {
  local embedded="$app/Contents/embedded.provisionprofile" value profile="$work/app.provisionprofile" bundle_id why
  if [[ -n "$entitlements" ]]; then to_json "$entitlements" "$work/app.json"; else claims "$app" "$work/app.json"; fi
  if [[ -z "$profile_env" ]]; then
    ! is_restricted "$work/app.json" || [[ -f "$embedded" ]] || fail "an entitlement needs a provisioning profile: name its variable in profileEnv"
    return 0
  fi
  rm -f "$embedded"
  value="${!profile_env:-}"
  if [[ -z "$value" ]]; then
    say "$profile_env is empty: signing without the profile and the entitlements that need it (no release)"
    jq "$RESTRICTED"' with_entries(select(.key | restricted | not))' "$work/app.json" >"$work/plain.json"
    mv "$work/plain.json" "$work/app.json"
    return
  fi
  if [[ -f "$value" ]]; then
    cp "$value" "$profile"
  else
    base64 --decode <<<"$value" >"$profile" 2>/dev/null || fail "$profile_env is neither a file nor base64"
  fi
  is_restricted "$work/app.json" || fail "$profile_env holds a profile, but no entitlement needs it"
  bundle_id="$(info "$app" CFBundleIdentifier)" || exit 1
  why="$(profile_covers "$profile" "$work/app.json" "$bundle_id")" || fail "$why"
  cp "$profile" "$embedded"
  chmod 644 "$embedded"
}

sign_app() {
  local item
  load_identity
  run "cannot clear the extended attributes" xattr -cr "$app"
  nested_code "$app" >"$work/sign.list" || fail "cannot list the code in $app"
  while IFS= read -r item; do
    claims "$item" "$work/nested.json"
    sign_piece "$item" "$work/nested.json"
  done <"$work/sign.list"
  prepare_app
  sign_piece "$app" "$work/app.json"
  verify_app "$app" --developer-id
}

# --- notarize ----------------------------------------------------------------------------------------------------------

code_hash() {
  local hash
  hash="$(codesign -dvvv "$1" 2>&1 | sed -n 's/^CDHash=//p')" && [[ -n "$hash" ]] || { say "cannot read the code hash of $1"; return 1; }
  printf '%s' "$hash"
}

notary() { xcrun notarytool "$@" --key "$key_file" --key-id "$key_id" --issuer "$issuer_id"; }

# submit <app or dmg> <its code hash>: prints the id. It is stored before anything waits on it.
submit() {
  local upload="$1" answer id
  if [[ "$1" == *.app ]]; then
    upload="$work/notarize.zip"
    run "cannot zip $1" ditto -c -k --sequesterRsrc --keepParent "$1" "$upload"
  fi
  answer="$(notary submit "$upload" --output-format json 2>"$work/notary.err")" || { redact <"$work/notary.err" >&2; fail "notarytool submit failed"; }
  id="$(jq -r '.id // empty' <<<"$answer" 2>/dev/null)" && [[ -n "$id" ]] || fail "notarytool submit gave no submission id"
  say "submitted $(basename "$1"), id $id"
  jq -n --arg id "$id" --arg codeHash "$2" --arg app "${app_hash:-}" \
    '{id: $id, codeHash: $codeHash} + if $app == "" then {} else {app: $app} end' >"$1.notary.json" || fail "cannot store the id $id"
  printf '%s' "$id"
}

notarize_target() { # <app or dmg> [<id>]
  local target="$1" id="${2:-}" state="$1.notary.json" hash answer status attempt
  if [[ -z "$id" ]]; then
    if xcrun stapler validate "$target" >/dev/null 2>&1; then
      say "$(basename "$target") is stapled already"
    else
      hash="$(code_hash "$target")" || exit 1
      if [[ -e "$state" ]]; then
        id="$(jq -r --arg hash "$hash" 'select(.codeHash == $hash) | .id // empty' "$state" 2>/dev/null)" ||
          fail "cannot read $state; delete it to submit again"
      fi
      if [[ -z "$id" ]]; then
        [[ "$target" != *.app ]] || verify_app "$target" --developer-id
        load_notary_key
        id="$(submit "$target" "$hash")" || exit 1
      fi
    fi
  fi
  if [[ -n "$id" ]]; then
    load_notary_key
    say "waiting for $id, at most ${NOTARY_TIMEOUT:-40m}"
    # wait exits 0 on an Invalid verdict and the status may be missing after an error: only the JSON counts.
    answer="$(notary wait "$id" --timeout "${NOTARY_TIMEOUT:-40m}" --output-format json 2>"$work/notary.err")" || true
    status="$(jq -r '.status // empty' <<<"$answer" 2>/dev/null)" || status=""
    case "$status" in
      Accepted) ;;
      Invalid | Rejected)
        notary log "$id" 2>&1 | redact >&2 || say "cannot read Apple's log of $id"
        fail "Apple's verdict on $id is $status. Fix and sign again; the same bytes get the same verdict (delete $state to submit them anyway)"
        ;;
      "")
        # A wait that ran out of time says so on stderr and gives no status.
        ! grep -q '"Timeout of ' "$work/notary.err" || fail "no verdict on $id yet. Run the same command again to keep waiting on it"
        redact <"$work/notary.err" >&2
        fail "cannot read the verdict on $id. Run the same command again to keep waiting on it"
        ;;
      *) fail "no verdict on $id yet ($status). Run the same command again to keep waiting on it" ;;
    esac
    # The ticket can lag the verdict.
    for attempt in 1 2 3 4 5; do
      if xcrun stapler staple "$target" >/dev/null 2>&1; then break; fi
      [[ "$attempt" != 5 ]] || fail "accepted, but no ticket could be stapled to $target"
      sleep "${STAPLE_RETRY_SECONDS:-10}"
    done
  fi
  failed=0
  check_ticket "$target"
  [[ "$failed" == 0 ]] || fail "$target is not a notarized release"
  say "notarized and stapled: $target"
}

# --- pack -------------------------------------------------------------------------------------------------------------

check_unpacked() { # <app from an archive>
  local hash
  [[ -d "$1" ]] || fail "the archive does not hold $(basename "$1")"
  hash="$(code_hash "$1")" || exit 1
  [[ "$hash" == "$app_hash" ]] || fail "the archive holds another build of the app"
  verify_app "$1" --release
}

make_dmg() { # <dmg>
  local stage="$work/dmg" hash
  if [[ -f "$1" && -f "$1.notary.json" ]] && hash="$(code_hash "$1" 2>/dev/null)" &&
    jq -e --arg hash "$hash" --arg app "$app_hash" '.codeHash == $hash and .app == $app' "$1.notary.json" >/dev/null 2>&1; then
    say "$(basename "$1") of this app is submitted already"
  else
    load_identity
    rm -f "$1" "$1.notary.json"
    mkdir "$stage"
    run "cannot copy the app" ditto "$app" "$stage/$app_name.app"
    ln -s /Applications "$stage/Applications"
    run "hdiutil create failed" hdiutil create -volname "$app_name" -srcfolder "$stage" -fs HFS+ -format UDZO -ov "$1"
    run "codesign failed for $1" codesign --force --timestamp --sign "$identity" "$1"
  fi
  notarize_target "$1"
  run "the signature of $1 does not verify" codesign --verify --strict "$1"
  mkdir "$work/volume"
  mounted="$work/volume"
  run "cannot mount $1" hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$mounted" "$1"
  check_unpacked "$mounted/$app_name.app"
  run "cannot unmount $1" hdiutil detach -force "$mounted"
  mounted=""
}

make_zip() { # <zip>
  run "cannot zip the app" ditto -c -k --sequesterRsrc --keepParent "$app" "$1"
  mkdir "$work/unzipped"
  run "cannot unpack $1" ditto -x -k "$1" "$work/unzipped"
  check_unpacked "$work/unzipped/$app_name.app"
}

# An empty password is set too: without the variable the CLI asks for one.
tauri_sign() {
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" \
    "$TAURI_CLI" signer sign --private-key-path "$update_key" --app-version "$version" "$1"
}

make_tauri() { # <tar.gz>
  local list=(tar)
  run "cannot archive the app" env COPYFILE_DISABLE=1 tar -czf "$1" -C "$(dirname "$app")" "$app_name.app"
  # The tar of macOS folds ._ entries into their neighbours and lists none of them unless told not to; the updater unpacks them.
  if [[ "$(tar --version)" == bsdtar* ]]; then list+=(--options '!mac-ext'); fi
  "${list[@]}" -tzf "$1" >"$work/tauri.list" || fail "cannot read $1"
  ! grep -Eq '(^|/)\._' "$work/tauri.list" || fail "the update archive holds ._ files, which break the app's seal"
  run "the Tauri CLI could not sign the update archive" tauri_sign "$1"
  [[ -s "$1.sig" ]] || fail "the Tauri CLI wrote no signature"
  mkdir "$work/untarred"
  run "cannot unpack $1" tar -xzf "$1" -C "$work/untarred"
  check_unpacked "$work/untarred/$app_name.app"
}

make_appcast() { # <archive> <appcast>
  local feed="$work/feed" name build signature
  name="$(basename "$1")"
  build="$(info "$app" CFBundleVersion)" || exit 1
  # A directory of its own: generate_appcast takes in every archive and appcast it finds, and the notes by the archive's name.
  mkdir "$feed"
  cp "$1" "$feed/$name"
  cp "$notes" "$feed/${name%.*}.${notes##*.}"
  run "generate_appcast failed" "${sparkle}generate_appcast" --ed-key-file "$update_key" --embed-release-notes \
    --download-url-prefix "$url_prefix" "$feed"
  [[ -s "$feed/appcast.xml" ]] || fail "generate_appcast wrote no appcast.xml"
  grep -qF "<sparkle:version>$build</sparkle:version>" "$feed/appcast.xml" || fail "the appcast does not name build $build"
  grep -qF "url=\"$url_prefix$name\"" "$feed/appcast.xml" || fail "the appcast does not name $url_prefix$name"
  grep -q '<description' "$feed/appcast.xml" || fail "the appcast holds no release notes"
  signature="$(sed -n '/sparkle:edSignature="/{s/.*sparkle:edSignature="\([^"]*\)".*/\1/p;q;}' "$feed/appcast.xml")"
  [[ -n "$signature" ]] || fail "the appcast holds no signature: is SUPublicEDKey in the app's Info.plist?"
  run "sign_update rejects the appcast's signature" "${sparkle}sign_update" --verify --ed-key-file "$update_key" "$1" "$signature"
  cp "$feed/appcast.xml" "$2"
}

pack_app() {
  local archive made=() item
  [[ -n "$kind" ]] || refuse "$config has no pack.kind"
  if [[ "$update" == sparkle ]]; then
    [[ -s "$notes" && "$notes" =~ \.(md|html|txt)$ && -n "$url_prefix" ]] || refuse "sparkle needs --notes <.md, .html or .txt file> and --url-prefix"
    sparkle="${SPARKLE_BIN:+${SPARKLE_BIN%/}/}"
    command -v "${sparkle}generate_appcast" >/dev/null && command -v "${sparkle}sign_update" >/dev/null ||
      fail "generate_appcast and sign_update are not in SPARKLE_BIN or on PATH"
    update_key="$(update_key SPARKLE_ED_PRIVATE_KEY SPARKLE_KEY_FILE sparkle-ed-private-key)" || exit 1
  elif [[ -n "$notes$url_prefix" ]]; then
    refuse "--notes and --url-prefix belong to pack.update sparkle"
  fi
  if [[ "$update" == tauri ]]; then
    command -v "${TAURI_CLI:-}" >/dev/null || fail "TAURI_CLI must name the app's own Tauri CLI"
    update_key="$(update_key TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PATH tauri-signing-private-key)" || exit 1
  fi

  verify_app "$app" --release
  app_hash="$(code_hash "$app")" || exit 1
  version="$(info "$app" CFBundleShortVersionString)" || exit 1
  out_dir="${out_dir:-$base/dist}"
  mkdir -p "$out_dir"
  out_dir="$(cd "$out_dir" && pwd)"
  # An address and a GitHub asset hold no space.
  archive="${app_name// /-}-$version.$kind"
  if [[ "$kind" == dmg ]]; then
    # In place, not in the work folder: a run stopped while Apple looks at it goes on with the same file.
    make_dmg "$out_dir/$archive"
    made+=("$out_dir/$archive")
    archive="$out_dir/$archive"
  else
    make_zip "$work/$archive"
    made+=("$work/$archive")
    archive="$work/$archive"
  fi
  case "$update" in
    sparkle)
      make_appcast "$archive" "$work/appcast.xml"
      made+=("$work/appcast.xml")
      ;;
    tauri)
      item="$work/${app_name// /-}.app.tar.gz"
      make_tauri "$item"
      made+=("$item" "$item.sig")
      ;;
  esac
  for item in "${made[@]}"; do
    [[ "$item" == "$out_dir"/* ]] || mv -f "$item" "$out_dir/"
    printf '%s\n' "$out_dir/$(basename "$item")"
  done
}

case "$verb" in
  sign) sign_app ;;
  notarize) notarize_target "$app" "$resume" ;;
  verify) verify_app "$app" "$mode" ;;
  pack) pack_app ;;
esac
