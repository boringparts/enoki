#!/bin/sh
set -eu

usage='Usage: sh install.sh --version <version> [--config-dir <directory>] [--release-base-url <https-url>]'
help="$usage

Prepare edge.toml in /etc/enoki or the directory given by --config-dir.
For an HTTPS mirror, use this layout under its base URL:
  @boringparts%2Fenoki@<version>/SHA256SUMS
  @boringparts%2Fenoki@<version>/enoki-edge-<arch>-linux-musl.tar.gz"

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

version=
config_dir=/etc/enoki
release_base=https://github.com/boringparts/enoki/releases/download
while [ "$#" -gt 0 ]; do
    case "$1" in
        -h|--help) printf '%s\n' "$help"; exit 0 ;;
        --version|--config-dir|--release-base-url)
            [ "$#" -ge 2 ] && [ -n "$2" ] || fail "$usage"
            case "$1" in
                --version) version=$2 ;;
                --config-dir) config_dir=$2 ;;
                --release-base-url) release_base=$2 ;;
            esac
            shift 2
            ;;
        *) fail "$usage" ;;
    esac
done

[ -n "$version" ] || fail "$usage"
ENOKI_INSTALL_VERSION=$version awk 'BEGIN {
    version = ENVIRON["ENOKI_INSTALL_VERSION"]
    if (version !~ /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*)?$/) exit 1
    sub(/^[^-]*-?/, "", version)
    count = split(version, identifiers, /\./)
    for (i = 1; i <= count; i++)
        if (identifiers[i] ~ /^0[0-9]+$/) exit 1
}' || fail "Invalid Enoki release version: $version"
case "$release_base" in
    https://?*) ;;
    *) fail "Expected an HTTPS release base URL" ;;
esac
case "$release_base" in
    *'?'*|*'#'*) fail "Expected an HTTPS release base URL without a query or fragment" ;;
esac

for definition in /etc/systemd/system/enoki-edge.service /etc/init.d/enoki-edge
do
    if [ -e "$definition" ] || [ -L "$definition" ]; then
        fail "The edge service is already registered. Use enoki-edge service upgrade. To resume an interrupted first install, verify the configuration and run service install with a verified binary."
    fi
done
config=$config_dir/edge.toml
[ -f "$config" ] && [ -r "$config" ] || fail "Missing or unreadable Edge configuration: $config"
case "$(uname -s):$(uname -m)" in
    Linux:x86_64) arch=x86_64 ;;
    Linux:aarch64) arch=aarch64 ;;
    *) fail "Enoki Edge install supports Linux x86_64 and aarch64" ;;
esac
if command -v curl >/dev/null 2>&1; then
    download() { curl -fsSL --proto '=https' --proto-redir '=https' --max-time 120 -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
    download() {
        url=$1
        redirects=0
        while [ "$redirects" -lt 5 ]; do
            origin=${url#https://}
            origin=${origin%%/*}
            status=0
            if command -v uclient-fetch >/dev/null 2>&1; then
                uclient-fetch -T 120 -O "$2" "$url" 2>"$work/transfer.log" || status=$?
                # Discard uclient-fetch's automatic redirect output and fetch
                # the first destination again with HTTPS.
                redirect=$(awk -v origin="$origin" '/^Redirected to / {
                    if (NF != 5 || $3 !~ /^\// || $4 != "on") print "invalid"
                    else print "https://" (index(origin, $5 ":") == 1 ? origin : $5) $3
                    exit
                }' "$work/transfer.log")
            else
                LC_ALL=C wget -nv -S --max-redirect=0 -T 120 -O "$2" "$url" 2>"$work/transfer.log" || status=$?
                [ "$status" -ne 0 ] || return 0
                redirect=$(awk 'tolower($1) == "location:" {
                    sub(/\r$/, "", $2); print $2; exit
                }' "$work/transfer.log")
            fi
            case "$redirect" in
                '') return "$status" ;;
                https://*) url=$redirect ;;
                //*) url=https:$redirect ;;
                /*) url=https://$origin$redirect ;;
                *) return 1 ;;
            esac
            rm -f "$2"
            redirects=$((redirects + 1))
        done
        return 1
    }
else
    fail "Install requires curl or wget"
fi

umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' 0
trap 'exit 1' HUP INT TERM
archive=enoki-edge-$arch-linux-musl.tar.gz
release=${release_base%/}/@boringparts%2Fenoki@$version
download "$release/SHA256SUMS" "$work/SHA256SUMS" || fail "Could not download SHA256SUMS for $version"
awk -v asset="$archive" '
    $2 == asset { count++; hash=$1 }
    END {
        if (count != 1 || length(hash) != 64 || hash !~ /^[[:xdigit:]]+$/) exit 1
        print tolower(hash) "  " asset
    }
' "$work/SHA256SUMS" >"$work/checksum" || fail "Missing or invalid SHA256SUMS entry for $archive"
download "$release/$archive" "$work/$archive" || fail "Could not download $archive for $version"
(
    cd "$work"
    sha256sum -c checksum
) || fail "SHA-256 checksum mismatch for $archive"

members=$(tar -tzf "$work/$archive") || fail "Could not read $archive"
[ "$members" = enoki-edge ] || fail "Expected a release archive containing one enoki-edge executable"
tar -xOzf "$work/$archive" enoki-edge >"$work/enoki-edge" || fail "Could not extract enoki-edge"
chmod 700 "$work/enoki-edge"
[ "$("$work/enoki-edge" --version)" = "enoki-edge $version" ] || fail "Downloaded edge does not report release version $version"
"$work/enoki-edge" service install --config-dir "$config_dir" --if-absent
