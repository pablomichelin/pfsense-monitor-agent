#!/bin/sh

set -eu

# Capture before even dirname/pwd; keep the working variables unexported.
unset ENV_NODE_SECRET NODE_SECRET
ENV_NODE_SECRET="${MONITOR_UPDATE_NODE_SECRET:-}"
unset MONITOR_UPDATE_NODE_SECRET

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
PACKAGE_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
INSTALL_ROOT="${INSTALL_ROOT:-/}"

CONTROLLER_URL=""
NODE_UID=""
NODE_SECRET=""
CUSTOMER_CODE=""
INTERVAL_SECONDS=""
SERVICES_CSV=""
HEARTBEAT_MODE="normal"
ENABLE_PACKAGE="0"
CONFIG_BACKUP_ENABLED="yes"

usage() {
  cat <<EOF
Usage:
  $0 [--controller-url URL --node-uid UID --customer-code CODE] [--interval-seconds N] [--services CSV] [--heartbeat-mode normal|light] [--config-backup-enabled yes|no] [--enable]

  Supply the secret through MONITOR_UPDATE_NODE_SECRET for this process only.
  --node-secret is accepted for legacy callers, but exposes their process arguments.

  Com controller-url + node-uid + node-secret + customer-code o serviço é habilitado e iniciado automaticamente (heartbeats a cada 30s).

Examples:
  $0
  $0 --controller-url https://pfs-monitor.systemup.inf.br --node-uid node-123 --customer-code CLIENTE
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --controller-url) CONTROLLER_URL="$2"; shift 2 ;;
    --node-uid) NODE_UID="$2"; shift 2 ;;
    --node-secret)
      NODE_SECRET="$2"
      echo "Warning: --node-secret on command line is deprecated; use MONITOR_UPDATE_NODE_SECRET." >&2
      shift 2
      ;;
    --customer-code) CUSTOMER_CODE="$2"; shift 2 ;;
    --interval-seconds) INTERVAL_SECONDS="$2"; shift 2 ;;
    --services) SERVICES_CSV="$2"; shift 2 ;;
    --heartbeat-mode) HEARTBEAT_MODE="$2"; shift 2 ;;
    --config-backup-enabled) CONFIG_BACKUP_ENABLED="$2"; shift 2 ;;
    --enable) ENABLE_PACKAGE="1"; shift 1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

[ -z "$ENV_NODE_SECRET" ] || NODE_SECRET="$ENV_NODE_SECRET"
unset ENV_NODE_SECRET

case "$(printf '%s' "$HEARTBEAT_MODE" | tr '[:upper:]' '[:lower:]')" in
  light) HEARTBEAT_MODE="light" ;;
  normal|"") HEARTBEAT_MODE="normal" ;;
  *) echo "Invalid heartbeat mode: $HEARTBEAT_MODE (use normal or light)" >&2; exit 1 ;;
esac

preserve_remote_heartbeat_mode() {
  [ "${MONITOR_PACKAGE_UPGRADE_MODE:-0}" = "1" ] || return 0
  previous_config="$INSTALL_ROOT/usr/local/etc/monitor-pfsense-agent.conf"
  [ -r "$previous_config" ] || return 0

  # Read only mode settings, never source the old config or forward its secret.
  previous_mode="$(awk -F= '
    $1 == "MONITOR_AGENT_LIGHT_HEARTBEAT" || $1 == "HEARTBEAT_MODE" {
      value = substr($0, index($0, "=") + 1);
      gsub(/^[ \t]+|[ \t\r]+$/, "", value);
      gsub(/^["\047]|["\047]$/, "", value);
      if ($1 == "MONITOR_AGENT_LIGHT_HEARTBEAT") light = tolower(value);
      else legacy = tolower(value);
    }
    END {
      if (light ~ /^(1|true|yes|on)$/) print "light";
      else if (light ~ /^(0|false|no|off)$/) print "normal";
      else if (legacy == "light" || legacy == "normal") print legacy;
    }
  ' "$previous_config")"
  [ -z "$previous_mode" ] || HEARTBEAT_MODE="$previous_mode"
}

# Preserve the pre-install boundary and mode before copy/registration/seed can
# regenerate runtime config. Old remote wrappers incorrectly pass normal for Light.
install_started_at=$(date +%s)
preserve_remote_heartbeat_mode

copy_tree() {
  src_dir="$1"
  dst_dir="$2"

  mkdir -p "$dst_dir"
  tar -C "$src_dir" -cf - usr | tar -C "$dst_dir" -xpf -
}

repair_orphaned_local_users() {
  if [ "$INSTALL_ROOT" != "/" ]; then
    return 0
  fi

  helper="$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/manage_local_user.php"
  if [ ! -x /usr/local/bin/php ] || [ ! -f "$helper" ] || [ ! -f /etc/inc/config.inc ]; then
    return 0
  fi

  /usr/local/bin/php -d opcache.enable_cli=0 \
    "$helper" adopt_orphans \
    >>/tmp/systemup-monitor-user-repair.log 2>&1 || true
}

install_package_files() {
  copy_tree "$PACKAGE_ROOT/files" "$INSTALL_ROOT"

  chmod 0755 \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/recovery_service.php" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/recovery_channel.php" \
    "$INSTALL_ROOT/usr/local/etc/rc.d/monitor_pfsense_watchdog" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/agent_watchdog.php" \
    "$INSTALL_ROOT/usr/local/etc/rc.d/monitor_pfsense_agent" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/monitor-pfsense-agent-loop.sh" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/monitor-pfsense-agent.sh" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/manage_pf_tables.php" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/check_pfsense_update_available.sh" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/collect_gateways.php" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/collect_config_snapshot.php" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/collect_local_users.php" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/manage_local_user.php" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/update_cache.php" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/update_operation.php" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/command_journal.php" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/set_pfsense_update_branch.php" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/run_pfsense_upgrade.sh" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/run_package_upgrade.sh" \
    "$INSTALL_ROOT/usr/local/libexec/monitor-pfsense-agent/run_node_reboot.sh" \
    "$INSTALL_ROOT/usr/local/share/pfSense-pkg-systemup-monitor/systemup_monitor_cli.php"
}

invalidate_package_php_cache() {
  inc_file="$INSTALL_ROOT/usr/local/pkg/systemup_monitor.inc"
  cli_file="$INSTALL_ROOT/usr/local/share/pfSense-pkg-systemup-monitor/systemup_monitor_cli.php"

  if [ ! -x /usr/local/bin/php ]; then
    return 0
  fi

  MONITOR_PKG_INC="$inc_file" \
  MONITOR_PKG_CLI="$cli_file" \
  /usr/local/bin/php -r '
    $files = array(getenv("MONITOR_PKG_INC"), getenv("MONITOR_PKG_CLI"));
    foreach ($files as $file) {
      if (!is_string($file) || $file === "" || !is_file($file)) {
        continue;
      }
      if (function_exists("opcache_invalidate")) {
        opcache_invalidate($file, true);
      }
    }
  ' < /dev/null 2>/dev/null || true
}

register_package_gui() {
  if [ -f /usr/local/share/pfSense-pkg-systemup-monitor/systemup_monitor_cli.php ]; then
    /usr/local/bin/php -d opcache.enable_cli=0 \
      -f /usr/local/share/pfSense-pkg-systemup-monitor/systemup_monitor_cli.php register-gui < /dev/null
    return $?
  fi

  /usr/local/bin/php -d opcache.enable_cli=0 -r '
    require_once("/etc/inc/config.inc");
    require_once("/etc/inc/globals.inc");
    require_once("/etc/inc/pkg-utils.inc");
    require_once("/usr/local/pkg/systemup_monitor.inc");
    if (!systemup_monitor_ensure_gui_registration("SystemUp Monitor GUI registration")) {
      fwrite(STDERR, "SystemUp Monitor GUI registration failed.\n");
      exit(1);
    }
  ' < /dev/null
}

read_package_registration_counts() {
  /usr/local/bin/php -r '
    require_once("/etc/inc/config.inc");
    $count_named = function ($items, $field, $expected) {
      $total = 0;
      if (!is_array($items)) {
        return 0;
      }
      foreach ($items as $item) {
        if (!is_array($item)) {
          continue;
        }
        if (($item[$field] ?? "") === $expected) {
          $total++;
        }
      }
      return $total;
    };
    $package = $count_named($config["installedpackages"]["package"] ?? array(), "name", "systemup-monitor");
    $menu = $count_named($config["installedpackages"]["menu"] ?? array(), "name", "SystemUp Monitor");
    $service = $count_named($config["installedpackages"]["service"] ?? array(), "name", "monitor_pfsense_agent");
    echo "${package},${menu},${service}";
  ' < /dev/null 2>/dev/null || echo "0,0,0"
}

ensure_package_gui_registration() {
  counts="$(read_package_registration_counts)"
  pkg_count="${counts%%,*}"
  rest="${counts#*,}"
  menu_count="${rest%%,*}"
  service_count="${rest##*,}"

  if [ "$menu_count" != "0" ] && [ "$pkg_count" != "0" ]; then
    echo "SystemUp Monitor GUI registered (package=${pkg_count}, menu=${menu_count}, service=${service_count})."
    return 0
  fi

  echo "SystemUp Monitor GUI missing (package=${pkg_count}, menu=${menu_count}, service=${service_count}); retrying GUI registration..." >&2
  register_package_gui || true

  counts="$(read_package_registration_counts)"
  pkg_count="${counts%%,*}"
  rest="${counts#*,}"
  menu_count="${rest%%,*}"

  if [ "$menu_count" = "0" ] || [ "$pkg_count" = "0" ]; then
    echo "SystemUp Monitor GUI registration failed (package=${pkg_count}, menu=${menu_count})." >&2
    echo "Agent files may be installed, but Services > SystemUp Monitor will not appear until registration succeeds." >&2
    return 1
  fi

  echo "SystemUp Monitor GUI registered after retry (package=${pkg_count}, menu=${menu_count})."
}

install_package_files

if [ "$INSTALL_ROOT" = "/" ] && [ -x /usr/local/bin/php ] && [ -f /etc/inc/config.inc ]; then
  MONITOR_PKG_INC="$INSTALL_ROOT/usr/local/pkg/systemup_monitor.inc" \
  MONITOR_PKG_CLI="$INSTALL_ROOT/usr/local/share/pfSense-pkg-systemup-monitor/systemup_monitor_cli.php" \
  invalidate_package_php_cache

  register_package_gui || true

  set -- seed

  if [ -n "$CONTROLLER_URL" ]; then
    set -- "$@" --controller-url "$CONTROLLER_URL"
  fi
  if [ -n "$NODE_UID" ]; then
    set -- "$@" --node-uid "$NODE_UID"
  fi
  if [ -n "$CUSTOMER_CODE" ]; then
    set -- "$@" --customer-code "$CUSTOMER_CODE"
  fi
  if [ -n "$INTERVAL_SECONDS" ]; then
    set -- "$@" --interval-seconds "$INTERVAL_SECONDS"
  fi
  if [ -n "$SERVICES_CSV" ]; then
    set -- "$@" --services "$SERVICES_CSV"
  fi
  if [ -n "$HEARTBEAT_MODE" ]; then
    set -- "$@" --heartbeat-mode "$HEARTBEAT_MODE"
  fi
  case "$(printf '%s' "$CONFIG_BACKUP_ENABLED" | tr '[:upper:]' '[:lower:]')" in
    yes|true|1|on)
      set -- "$@" --config-backup-enabled yes
      ;;
    no|false|0|off|"")
      set -- "$@" --config-backup-enabled no
      ;;
  esac
  # Com config completa (controller + node_uid + secret + customer), habilita e inicia o serviço em um único passo
  if [ "$ENABLE_PACKAGE" = "1" ] || { [ -n "$CONTROLLER_URL" ] && [ -n "$NODE_UID" ] && [ -n "$NODE_SECRET" ] && [ -n "$CUSTOMER_CODE" ]; }; then
    set -- "$@" --enable
  fi

  # Adapt the existing CLI parser in PHP memory; the OS argv never holds the secret.
  # Remove the environment entry before loading pfSense code or spawning its helpers.
  MONITOR_UPDATE_NODE_SECRET="$NODE_SECRET" /usr/local/bin/php -r '
    $secret = getenv("MONITOR_UPDATE_NODE_SECRET");
    putenv("MONITOR_UPDATE_NODE_SECRET");
    unset($_ENV["MONITOR_UPDATE_NODE_SECRET"], $_SERVER["MONITOR_UPDATE_NODE_SECRET"]);
    if (is_string($secret) && $secret !== "") {
      $argv[] = "--node-secret";
      $argv[] = $secret;
    }
    unset($secret);
    $argv[0] = "/usr/local/share/pfSense-pkg-systemup-monitor/systemup_monitor_cli.php";
    $argc = count($argv);
    require $argv[0];
  ' "$@" < /dev/null

  # install_package_xml/seed podem recarregar PHP com opcache stale ou hooks pfSense; tarball vence
  install_package_files
  MONITOR_PKG_INC="$INSTALL_ROOT/usr/local/pkg/systemup_monitor.inc" \
  MONITOR_PKG_CLI="$INSTALL_ROOT/usr/local/share/pfSense-pkg-systemup-monitor/systemup_monitor_cli.php" \
  invalidate_package_php_cache

  # Sempre regenerar o config do agente com a versão atual do package (AGENT_VERSION), mesmo em upgrade
  /usr/local/bin/php -d opcache.enable_cli=0 \
    -f /usr/local/share/pfSense-pkg-systemup-monitor/systemup_monitor_cli.php sync < /dev/null 2>/dev/null || true

  ensure_package_gui_registration || true

  # Independent channel must start even when the OLD upgrade wrapper owns this installation.
  if [ "$(/usr/sbin/sysrc -n monitor_pfsense_agent_enable 2>/dev/null || true)" = "YES" ] &&
     [ -f /usr/local/etc/monitor-pfsense-agent.conf ]; then
    /usr/sbin/sysrc monitor_pfsense_watchdog_enable=YES >/dev/null
    /usr/sbin/service monitor_pfsense_watchdog restart >/dev/null 2>&1 ||
      /usr/sbin/service monitor_pfsense_watchdog start >/dev/null 2>&1 || true
  fi


  # Upgrade da frota passa por este install.sh (nao pelo pkg-install POST-INSTALL).
  repair_orphaned_local_users || true

  # Check lifecycle here as well: an OLD wrapper can otherwise swallow restart
  # failures and report success after installing the new files.
  if [ "$(/usr/sbin/sysrc -n monitor_pfsense_agent_enable 2>/dev/null || true)" = "YES" ]; then
    /usr/sbin/service monitor_pfsense_agent restart || exit 1
    /usr/sbin/service monitor_pfsense_agent status || exit 1
    heartbeat_since=$(date +%s)
    # A clock correction during installation must not admit a pre-install receipt.
    if [ "${install_started_at:-0}" -gt "$heartbeat_since" ]; then
      heartbeat_since="$install_started_at"
    fi
    heartbeat_deadline=$(( $(date +%s) + 120 ))
    heartbeat_ok=0
    while [ "$(date +%s)" -lt "$heartbeat_deadline" ]; do
      if /usr/local/bin/php -r '
        $v = json_decode(@file_get_contents("/var/db/monitor-pfsense-agent/light-heartbeat-state.json"), true);
        // updated_at also advances on HTTP 401 recovery; only 2xx capture sets accepted_at.
        exit(is_array($v) && strtotime($v["accepted_at"] ?? "") > (int)$argv[1] ? 0 : 1);
      ' "$heartbeat_since"; then
        heartbeat_ok=1
        break
      fi
      sleep 3
    done
    if [ "$heartbeat_ok" != 1 ]; then
      echo "Installed files but fresh heartbeat was not confirmed within 120s" >&2
      exit 1
    fi
    /usr/sbin/service monitor_pfsense_agent status || exit 1
  fi

fi

cat <<EOF
SystemUp Monitor package files installed.

GUI XML: /usr/local/pkg/systemup_monitor.xml
Status:  /usr/local/www/status_systemup_monitor.php
Agent:   /usr/local/libexec/monitor-pfsense-agent/monitor-pfsense-agent.sh
RC:      /usr/local/etc/rc.d/monitor_pfsense_agent
EOF
