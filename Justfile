uuid := "real-vitals@xevion.dev"
ext_dir := env_var('HOME') / ".local/share/gnome-shell/extensions" / uuid
bin_dir := env_var('HOME') / ".local/bin"
unit_dir := env_var('HOME') / ".config/systemd/user"

default:
    @just --list

# Type check, lint, and format check everything
check: check-daemon check-extension

check-daemon:
    cargo clippy --workspace --all-targets

check-extension:
    cd packages/extension && bunx tsc --noEmit -p .
    cd packages/extension && bunx biome check .

test: test-daemon test-extension

test-daemon:
    cargo nextest run --workspace

test-extension:
    cd packages/extension && bunx vitest run

# Re-run the extension tests as files change
test-watch:
    cd packages/extension && bunx vitest

fmt:
    cargo fmt
    cd packages/extension && bunx biome check --write .

run-daemon:
    cargo run -p real-vitalsd

build-daemon:
    cargo build --release -p real-vitalsd

build-extension:
    cd packages/extension && bun run build.ts

# Build and install both halves, then report whether a Shell restart is needed.
install: build-daemon build-extension
    #!/usr/bin/env bash
    set -euo pipefail

    mkdir -p "{{bin_dir}}" "{{ext_dir}}" "{{unit_dir}}"

    # Only the Shell-side files require a restart; the daemon reloads on its own.
    before=$(cat "{{ext_dir}}"/extension.js "{{ext_dir}}"/stylesheet.css 2>/dev/null | sha256sum || true)

    install -m755 target/release/real-vitalsd "{{bin_dir}}/real-vitalsd"
    install -m644 systemd/real-vitalsd.service "{{unit_dir}}/real-vitalsd.service"
    cp -r packages/extension/dist/. "{{ext_dir}}/"

    systemctl --user daemon-reload
    systemctl --user enable --now real-vitalsd.service >/dev/null
    systemctl --user restart real-vitalsd.service
    echo "daemon: $(systemctl --user is-active real-vitalsd.service)"

    if ! gnome-extensions info "{{uuid}}" >/dev/null 2>&1; then
        echo "extension: installed, not yet known to the Shell"
        echo
        echo "  RESTART REQUIRED -- press Alt+F2, type 'r', press Enter."
        echo "  Then: gnome-extensions enable {{uuid}}"
        exit 0
    fi

    gnome-extensions enable "{{uuid}}"
    after=$(cat "{{ext_dir}}"/extension.js "{{ext_dir}}"/stylesheet.css | sha256sum)
    echo "extension: $(gnome-extensions info "{{uuid}}" | grep -oP 'State: \K.*')"
    echo
    if [ "$before" = "$after" ]; then
        echo "  Shell-side files unchanged -- no restart needed."
    else
        echo "  RESTART REQUIRED -- press Alt+F2, type 'r', press Enter."
    fi

# Tail the daemon's journal
logs:
    journalctl --user -u real-vitalsd -f

uninstall:
    -systemctl --user disable --now real-vitalsd.service
    rm -f "{{unit_dir}}/real-vitalsd.service" "{{bin_dir}}/real-vitalsd"
    rm -rf "{{ext_dir}}"
    systemctl --user daemon-reload
