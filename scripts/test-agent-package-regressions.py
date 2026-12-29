#!/usr/bin/env python3
"""Package regressions with real shell/PHP and fictitious runtime data.

No network, installed services, release artifacts or pfSense installation.
Installer fixtures keep production parsing/seed/verification and mock file copies,
pfSense includes and service commands. Temporary archives contain only those fixtures.
"""
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = ROOT / "packages/pfsense-package"
RUNTIME = PACKAGE / "files/usr/local/libexec/monitor-pfsense-agent"


class PackageRegressions(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="pfs-package-regressions-")
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.tmp = self.base / "tmp"
        self.tmp.mkdir()
        self.bin = self.base / "bin"
        self.bin.mkdir()
        self.state = self.base / "light-heartbeat-state.json"
        self.events = self.base / "events"
        self.env = dict(os.environ, TEST_DIR=str(self.base), TMPDIR=str(self.tmp),
                        PATH=str(self.bin) + os.pathsep + os.environ["PATH"])
        source = (RUNTIME / "monitor-pfsense-agent.sh").read_text()
        self.functions = source[source.index("require_var() {"):source.index("usage() {")]
        self.prelude = r'''
set -eu
SCRIPT_DIR="$TEST_DIR"
CONTROLLER_URL=https://controller.invalid
NODE_UID=synthetic-node
NODE_SECRET=synthetic-secret
CUSTOMER_CODE=SYNTHETIC
MONITOR_AGENT_CONFIG_BACKUP_STATE_DIR="$TEST_DIR"
backup_ensure_state_dir() { :; }
'''

    def shell(self, body, *, functions=None, timeout=8):
        script = (self.functions if functions is None else functions) + self.prelude + body
        process = subprocess.Popen(["/bin/sh"], stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   env=self.env, text=True, start_new_session=True)
        try:
            stdout, stderr = process.communicate(script, timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            stdout, stderr = process.communicate()
            self.fail("shell did not finish (possible FIFO writer leak): " + stdout + stderr)
        return subprocess.CompletedProcess(process.args, process.returncode, stdout, stderr)

    def ok(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout

    def executable(self, name, source):
        path = self.bin / name
        path.write_text("#!/bin/sh\nset -eu\n" + source)
        path.chmod(0o755)

    def installer_accepts(self, since):
        source = (PACKAGE / "bootstrap/install.sh").read_text()
        check = re.search(r"if /usr/local/bin/php -r '(.*?)' \"\$heartbeat_since\"; then",
                          source, re.S).group(1)
        check = check.replace('"/var/db/monitor-pfsense-agent/light-heartbeat-state.json"',
                              json.dumps(str(self.state)))
        return subprocess.run(["php", "-r", check, str(since)], capture_output=True,
                              text=True, timeout=5).returncode == 0

    def test_wireguard_splits_interfaces_and_keeps_independent_status(self):
        result = self.shell(r'''
wg() {
  printf '%s\n' "$*" >>"$TEST_DIR/events"
  case "$*" in
    'show interfaces') printf 'wg0\twg1  wg2\n' ;;
    'show wg0'|'show wg2') printf 'interface information\n' ;;
    'show wg1') return 1 ;;
    *) exit 91 ;;
  esac
}
list_wireguard_tunnel_status
''')
        self.assertEqual(self.ok(result).splitlines(), [
            "wireguard:wg0|running|interface up", "wireguard:wg1|stopped|no handshake",
            "wireguard:wg2|running|interface up"])
        self.assertEqual(self.events.read_text().splitlines(),
                         ["show interfaces", "show wg0", "show wg1", "show wg2"])

    def test_wireguard_empty_and_single_interface_formats(self):
        for interfaces, expected in [("", ""), ("wg0\n", "wireguard:wg0|running|interface up\n")]:
            with self.subTest(interfaces=interfaces):
                self.env["INTERFACES"] = interfaces
                self.assertEqual(self.ok(self.shell(r'''
wg() {
  if [ "$2" = interfaces ]; then printf '%s' "$INTERFACES"; else echo up; fi
}
list_wireguard_tunnel_status
''')), expected)

    def test_snapshot_dynamic_ipv4_uses_current_runtime_without_cache_rewrite(self):
        config = self.base / "config.xml"
        config.write_text("""<pfsense><interfaces>
<wan><if>em0</if><descr>WAN DHCP</descr><ipaddr>dhcp</ipaddr></wan>
<lan><if>em1</if><descr>LAN Static</descr><ipaddr>192.0.2.1</ipaddr></lan>
<opt1><if>pppoe0</if><descr>PPP Link</descr><ipaddr>pppoe</ipaddr></opt1>
<opt2><if>em3</if><descr>Offline</descr><ipaddr>dhcp</ipaddr></opt2>
</interfaces></pfsense>""")
        snapshot = self.base / "config-snapshot.json"
        result = subprocess.run(["php", str(RUNTIME / "collect_config_snapshot.php")],
                                env=dict(self.env, PFSENSE_CONFIG_XML=str(config)),
                                capture_output=True, text=True, timeout=5)
        snapshot.write_text(self.ok(result))
        original = snapshot.read_bytes()
        self.executable("ifconfig", r'''
printf '%s\n' "$1" >>"$TEST_DIR/events"
case "$1" in
  em0) printf '  inet6 2001:db8::1\n  inet 127.0.0.1\n  inet %s netmask 0xffffff00\n' "$(cat "$TEST_DIR/runtime-ip")" ;;
  pppoe0) printf '  inet 198.51.100.8 --> 198.51.100.1\n' ;;
  em3) exit 1 ;;
  *) exit 92 ;;
esac
''')
        for address in ["203.0.113.10", "203.0.113.11"]:
            with self.subTest(address=address):
                (self.base / "runtime-ip").write_text(address)
                result = self.shell('ensure_config_snapshot() { :; }\nbuild_interfaces_json\n')
                entries = json.loads(self.ok(result))
                self.assertEqual(entries, [
                    {"name": "WAN DHCP", "ip": address, "role": "wan"},
                    {"name": "LAN Static", "ip": "192.0.2.1", "role": "lan"},
                    {"name": "PPP Link", "ip": "198.51.100.8", "role": "opt1"},
                    {"name": "Offline", "ip": "n/a", "role": "opt2"}])
                self.assertEqual(snapshot.read_bytes(), original)
        self.assertEqual(self.events.read_text().splitlines(), ["em0", "pppoe0", "em3"] * 2)

    def test_old_snapshot_without_physical_interface_keeps_names_and_static_ips(self):
        (self.base / "config-snapshot.json").write_text(json.dumps({"interfaces": [
            {"role": "lan", "ip": "192.0.2.1"}, {"name": "Legacy name", "role": "wan"}]}))
        self.executable("ifconfig", "exit 93\n")
        result = self.shell('build_interfaces_from_snapshot\n')
        self.assertEqual(json.loads(self.ok(result)), [
            {"name": "lan", "ip": "192.0.2.1", "role": "lan"},
            {"name": "Legacy name", "ip": "n/a", "role": "wan"}])

    def test_upgrade_preserves_real_light_flag_and_legacy_mode(self):
        wrapper = (RUNTIME / "run_package_upgrade.sh").read_text()
        functions = wrapper[wrapper.index("read_config_value() {"):
                            wrapper.index("package_upgrade_url_allowed() {")]
        selection = wrapper[wrapper.index('controller_url="$(read_config_value CONTROLLER_URL)"',
                                          wrapper.index('node_secret="$(read_config_value NODE_SECRET')):
                            wrapper.index("\nset +e\nMONITOR_PACKAGE_UPGRADE_MODE")]
        fixtures = [(f'MONITOR_AGENT_LIGHT_HEARTBEAT="{value}"\n', expected)
                    for value, expected in [("1", "light"), ("true", "light"), ("yes", "light"),
                                            ("ON", "light"), ("0", "normal"), ("false", "normal"),
                                            ("no", "normal"), ("OFF", "normal")]]
        fixtures += [('HEARTBEAT_MODE="light"\n', "light"), ('HEARTBEAT_MODE="normal"\n', "normal"),
                     ('MONITOR_AGENT_LIGHT_HEARTBEAT="0"\nHEARTBEAT_MODE="light"\n', "normal"),
                     ('MONITOR_AGENT_LIGHT_HEARTBEAT="1"\nHEARTBEAT_MODE="normal"\n', "light"),
                     ('MONITOR_AGENT_LIGHT_HEARTBEAT="invalid"\nHEARTBEAT_MODE="light"\n', "light"),
                     ("", "normal")]
        config = self.base / "runtime.conf"
        for extra, expected in fixtures:
            with self.subTest(config=extra):
                config.write_text('CONTROLLER_URL="https://controller.invalid"\nNODE_UID="synthetic"\n'
                                  'CUSTOMER_CODE="SYNTHETIC"\n' + extra)
                body = 'CONFIG_FILE=' + shlex.quote(str(config)) + '\n' + selection
                result = self.shell(body + '\nprintf \'%s\' "$heartbeat_mode"\n', functions=functions)
                self.assertEqual(self.ok(result), expected)
        self.assertIn('--heartbeat-mode "$heartbeat_mode"', wrapper)

    def test_native_makefile_stages_every_declared_file(self):
        makefile = (PACKAGE / "Makefile").read_text()
        staged = set(re.findall(r'\$\{INSTALL_(?:SCRIPT|DATA)\}\s+\$\{FILESDIR\}\$\{PREFIX\}/([^\s\\]+)',
                                makefile))
        self.assertIn('${INSTALL_DATA} ${.CURDIR}/catalog/package-monitor-catalog.json', makefile)
        staged.add("share/pfSense-pkg-systemup-monitor/package-monitor-catalog.json")
        self.assertEqual(set((PACKAGE / "pkg-plist").read_text().splitlines()), staged)

    def heartbeat(self, code, body='{"commands":[]}', error=""):
        self.env.update(HTTP_CODE=code, HTTP_BODY=body, HTTP_ERROR=error)
        return self.shell(r'''
MONITOR_AGENT_LIGHT_HEARTBEAT=1
agent_cleanup_stale_locks() { :; }
finalize_pfsense_upgrade_if_pending() { :; }
heartbeat_backoff_blocks() { return 1; }
heartbeat_backoff_clear() { :; }
heartbeat_error_record() { echo "$1" >>"$TEST_DIR/events"; }
resolve_curl_cmd() { echo fake-curl; }
build_payload() { echo '{"services":[]}'; }
command_journal() {
  case "$1" in
    capture) php -r '
      $body = stream_get_contents(STDIN);
      if (!is_array(json_decode($body, true))) exit(1);
      file_put_contents(getenv("TEST_DIR") . "/response.json", $body);
    ' ;;
    receipt) cat "$TEST_DIR/response.json" ;;
    *) return 0 ;;
  esac
}
process_heartbeat_commands() { :; }
maybe_run_deferred_pfsense_update_check() { :; }
http_post_signed_json() {
  printf '%s' "$HTTP_BODY" >"$3"
  printf '%s' "$HTTP_ERROR" >"$6"
  printf '%s' "$HTTP_CODE"
}
heartbeat
''')

    def test_fifo_finishes_and_accepted_heartbeat_satisfies_installer(self):
        since = int(time.time()) - 1
        self.ok(self.heartbeat("201"))
        data = json.loads(self.state.read_text())
        self.assertEqual(data["accepted_at"], data["updated_at"])
        self.assertTrue(self.installer_accepts(since))
        self.assertEqual(list(self.tmp.iterdir()), [])

    def test_401_recovery_does_not_refresh_acceptance(self):
        self.state.write_text(json.dumps({"accepted_at": "2000-01-01T00:00:00Z"}))
        result = self.heartbeat("401", '{"message":"Unauthorized"}')
        self.assertNotEqual(result.returncode, 0)
        data = json.loads(self.state.read_text())
        self.assertTrue(data["force_next_normal"])
        self.assertEqual(data["accepted_at"], "2000-01-01T00:00:00Z")
        self.assertFalse(self.installer_accepts(int(time.time()) - 1))
        self.assertEqual(list(self.tmp.iterdir()), [])

    def test_failed_transport_or_capture_never_confirms_install(self):
        for code, body, error in [("503", "{}", ""), ("000", "{}", "connection refused"),
                                  ("201", "invalid-json", ""), ("201", "{}", "transport failure")]:
            with self.subTest(code=code, body=body, error=error):
                self.state.unlink(missing_ok=True)
                result = self.heartbeat(code, body, error)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(self.installer_accepts(int(time.time()) - 1))
                self.assertEqual(list(self.tmp.iterdir()), [])

    def test_installer_lifecycle_requires_fresh_acceptance_and_preserves_service_failures(self):
        source = (PACKAGE / "bootstrap/install.sh").read_text()
        start = source.index('  if [ "$(/usr/sbin/sysrc', source.index("# Check lifecycle here as well:"))
        end = source.index("\n  fi\n", start) + len("\n  fi\n")
        block = source[start:end].replace("/usr/sbin/sysrc", "fake_sysrc").replace(
            "/usr/sbin/service", "fake_service").replace("/usr/local/bin/php", "php").replace(
            '"/var/db/monitor-pfsense-agent/light-heartbeat-state.json"', json.dumps(str(self.state)))
        for state, failure, expected in [
            ({"accepted_at": "1970-01-01T00:16:43Z"}, "", True),
            ({"updated_at": "2099-01-01T00:00:00Z"}, "", False),
            ({"accepted_at": "1970-01-01T00:16:41Z"}, "", False),
            ({"accepted_at": "1970-01-01T00:16:39Z", "updated_at": "2099-01-01T00:00:00Z"}, "", False),
            ({"accepted_at": "1970-01-01T00:16:41Z"}, "restart", False),
            ({"accepted_at": "1970-01-01T00:16:41Z"}, "status", False),
        ]:
            with self.subTest(state=state, failure=failure):
                self.state.unlink(missing_ok=True)
                self.events.unlink(missing_ok=True)
                (self.base / "reply-state.json").write_text(json.dumps(state))
                (self.base / "clock").write_text("1000\n")
                self.env["FAIL_SERVICE"] = failure
                result = self.shell(r'''
fake_sysrc() { echo YES; }
date() { cat "$TEST_DIR/clock"; }
sleep() { t=$(cat "$TEST_DIR/clock"); echo $((t + 30)) >"$TEST_DIR/clock"; }
fake_service() {
  echo "$2" >>"$TEST_DIR/events"
  [ "$2" != "$FAIL_SERVICE" ] || return 17
  if [ "$2" = restart ]; then
    cp "$TEST_DIR/reply-state.json" "$TEST_DIR/light-heartbeat-state.json"
    echo 1002 >"$TEST_DIR/clock"
  fi
}
''' + block + '\necho INSTALL_CONFIRMED\n', functions="")
                self.assertEqual(result.returncode == 0, expected, result.stdout + result.stderr)
                self.assertEqual("INSTALL_CONFIRMED" in result.stdout, expected)
                if expected:
                    self.assertEqual(self.events.read_text().splitlines(), ["restart", "status", "status"])
                elif not failure:
                    self.assertIn("not confirmed within 120s", result.stderr)


class LegacyUpgrade(unittest.TestCase):
    """First .35 upgrade: old wrapper passes normal to the new installer."""
    ok = PackageRegressions.ok
    executable = PackageRegressions.executable

    def setUp(self):
        PackageRegressions.setUp(self)
        self.root = self.base / "root"
        self.config = self.root / "usr/local/etc/monitor-pfsense-agent.conf"
        self.config.parent.mkdir(parents=True)
        self.secret = "synthetic-legacy-upgrade-secret"
        secret_file = self.base / "node-secret"
        secret_file.write_text(self.secret)
        self.config_prefix = ('CONTROLLER_URL="https://controller.invalid"\nNODE_UID="synthetic"\n'
                              'CUSTOMER_CODE="SYNTHETIC"\nNODE_SECRET_FILE="' + str(secret_file) + '"\n')
        self.env.pop("MONITOR_UPDATE_NODE_SECRET", None)
        self.env.pop("MONITOR_PACKAGE_UPGRADE_MODE", None)
        self.env.update(INSTALL_ROOT=str(self.root), MONITOR_UPDATE_LOCK_HELD="1",
                        MONITOR_AGENT_CONFIG_FILE=str(self.config), EXPECTED_SECRET=self.secret,
                        MONITOR_AGENT_LOG_FILE=str(self.base / "agent.log"),
                        MONITOR_PACKAGE_UPGRADE_LOG=str(self.base / "upgrade.log"),
                        MONITOR_PACKAGE_UPGRADE_LOCK=str(self.base / "upgrade.lock"),
                        RESTART_CLOCK="1002", ACCEPTED_AT="1970-01-01T00:16:43Z")
        for name in ["awk", "dirname"]:
            real = shutil.which(name)
            self.executable(name, '[ "${MONITOR_UPDATE_NODE_SECRET+x}" != x ] || exit 95\n'
                            'exec ' + shlex.quote(real) + ' "$@"\n')
        self.executable("date", r'''
[ "${MONITOR_UPDATE_NODE_SECRET+x}" != x ] || exit 95
if [ "$1" = +%s ]; then cat "$TEST_DIR/clock"; else echo 1970-01-01T00:16:40Z; fi
''')
        self.executable("sleep", 't=$(cat "$TEST_DIR/clock"); echo $((t + 30)) >"$TEST_DIR/clock"\n')
        self.executable("fixture-service", r'''
echo "$2" >>"$TEST_DIR/events"
if [ "$2" = restart ]; then
  echo "$RESTART_CLOCK" >"$TEST_DIR/clock"
  printf '{"accepted_at":"%s"}' "$ACCEPTED_AT" >"$TEST_DIR/light-heartbeat-state.json"
fi
''')
        self.executable("fixture-sysrc", "echo YES\n")
        self.executable("reporter", '[ "${MONITOR_UPDATE_NODE_SECRET+x}" != x ] || exit 96\n'
                        'printf \'%s\\n\' "$*" >>"$TEST_DIR/report-events"\n')
        self.env["MONITOR_AGENT_BIN"] = str(self.bin / "reporter")
        self.make_installer_fixture()
        self.wrapper = self.base / "old-wrapper.sh"
        old = subprocess.run(["git", "show", "31e3d9e:" + str(RUNTIME.relative_to(ROOT) / "run_package_upgrade.sh")],
                             cwd=ROOT, text=True, capture_output=True, check=True, timeout=5).stdout
        self.assertIn('heartbeat_mode="$(read_config_value HEARTBEAT_MODE)"', old)
        # Redirect the sole absolute host command; the wrapper's logic stays intact.
        self.wrapper.write_text(old.replace("/usr/sbin/service", shlex.quote(str(self.bin / "fixture-service"))))
        archive = self.base / "fixture.tar.gz"
        import hashlib
        import tarfile
        with tarfile.open(archive, "w:gz") as stream:
            stream.add(self.installer, arcname="pfsense-package/bootstrap/install.sh")
        self.digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        self.env["ARCHIVE"] = str(archive)
        self.executable("fixture-curl", r'''
while [ "$#" -gt 0 ]; do
  if [ "$1" = -o ]; then cp "$ARCHIVE" "$2"; exit; fi
  shift
done
exit 94
''')

    def make_installer_fixture(self):
        def function(source, name):
            start = source.index("function " + name + "(")
            end = source.index("\nfunction ", start)
            return source[start:end]

        cli_source = (PACKAGE / "files/usr/local/share/pfSense-pkg-systemup-monitor/systemup_monitor_cli.php").read_text()
        inc = (PACKAGE / "files/usr/local/pkg/systemup_monitor.inc").read_text()
        cli = self.base / "seed.php"
        cli.write_text('''<?php
$fixturePkg = json_decode(file_get_contents(getenv('TEST_DIR') . '/settings.json'), true);
function install_package_xml($name) {}
function &systemup_monitor_config_ref() { global $fixturePkg; return $fixturePkg; }
function systemup_monitor_apply_defaults() {}
function systemup_monitor_store_node_secret(&$p, $secret, $persist) {
    if ($secret !== getenv('EXPECTED_SECRET')) exit(97);
}
function systemup_monitor_persist_package_config($message) {
    global $fixturePkg;
    file_put_contents(getenv('TEST_DIR') . '/settings.json', json_encode($fixturePkg));
}
function systemup_monitor_sync_config() {
    global $fixturePkg;
    file_put_contents(getenv('MONITOR_AGENT_CONFIG_FILE'), 'MONITOR_AGENT_LIGHT_HEARTBEAT="'
        . ($fixturePkg['heartbeat_mode'] === 'light' ? '1' : '0') . '"' . "\\n");
}
$osArgs = shell_exec('ps -p ' . getmypid() . ' -o command=');
$clean = getenv('MONITOR_UPDATE_NODE_SECRET') === false
    && is_string($osArgs) && !str_contains($osArgs, getenv('EXPECTED_SECRET'));
file_put_contents(getenv('TEST_DIR') . '/secret-check.json', json_encode(['clean'=>$clean]));
if (!$clean) exit(98);
''' + function(inc, "systemup_monitor_normalize_heartbeat_mode")
                       + function(inc, "systemup_monitor_normalize_yes_no")
                       + function(cli_source, "systemup_monitor_cli_parse_args")
                       + function(cli_source, "systemup_monitor_cli_seed")
                       + '\nsystemup_monitor_cli_seed(systemup_monitor_cli_parse_args($argv));\n')
        source = (PACKAGE / "bootstrap/install.sh").read_text()
        prefix = source[:source.index("\ninstall_package_files\n")]
        seed_start = source.index("  set -- seed\n")
        seed = source[seed_start:source.index("\n  # install_package_xml/seed", seed_start)]
        seed = seed.replace("/usr/local/bin/php", shlex.quote(shutil.which("php"))).replace(
            "/usr/local/share/pfSense-pkg-systemup-monitor/systemup_monitor_cli.php", str(cli))
        start = source.index('  if [ "$(/usr/sbin/sysrc', source.index("# Check lifecycle here as well:"))
        end = source.index("\n  fi\n", start) + len("\n  fi\n")
        verification = source[start:end].replace("/usr/local/bin/php", shlex.quote(shutil.which("php")))
        verification = verification.replace("/usr/sbin/service", shlex.quote(str(self.bin / "fixture-service")))
        verification = verification.replace("/usr/sbin/sysrc", shlex.quote(str(self.bin / "fixture-sysrc")))
        verification = verification.replace('"/var/db/monitor-pfsense-agent/light-heartbeat-state.json"',
                                            json.dumps(str(self.state)))
        self.installer = self.base / "new-installer.sh"
        # Record only the incoming mode, then run production parsing and pre-copy snapshot.
        record = r'''
record_next=0
for option do
  if [ "$record_next" = 1 ]; then printf '%s' "$option" >"$TEST_DIR/incoming-mode"; fi
  if [ "$option" = --heartbeat-mode ]; then record_next=1; else record_next=0; fi
done
'''
        # Model registration/copy regenerating the runtime file before seed.
        copy = r'''
printf '%s\n%s\n' "$HEARTBEAT_MODE" "$install_started_at" >"$TEST_DIR/pre-copy-setting"
printf 'MONITOR_AGENT_LIGHT_HEARTBEAT="0"\n' >"$MONITOR_AGENT_CONFIG_FILE"
'''
        self.installer.write_text(record + prefix + copy + seed + verification)
        self.installer.chmod(0o755)

    def run_install(self, config, *, manual_mode=None):
        self.config.write_text(self.config_prefix + config)
        (self.base / "clock").write_text("1000\n")
        (self.base / "settings.json").write_text(json.dumps({"heartbeat_mode": "light", "other": "preserved"}))
        env = dict(self.env)
        if manual_mode is None:
            args = [str(self.wrapper), "cmd", "fixture", "https://controller.invalid/package", self.digest,
                    str(self.base / "pending"), str(self.bin / "fixture-curl")]
        else:
            env["MONITOR_UPDATE_NODE_SECRET"] = self.secret
            args = [str(self.installer), "--controller-url", "https://controller.invalid", "--node-uid", "synthetic",
                    "--customer-code", "SYNTHETIC", "--heartbeat-mode", manual_mode]
        result = subprocess.run(["/bin/sh", *args], env=env, capture_output=True, text=True, timeout=10)
        for path in [self.base / "upgrade.log", self.base / "agent.log"]:
            if path.exists():
                self.assertNotIn(self.secret, path.read_text())
        self.assertNotIn(self.secret, result.stdout + result.stderr)
        return result

    def test_old_wrapper_base31e3_to_new_installer_preserves_existing_mode(self):
        for setting, incoming, expected in [
            ('MONITOR_AGENT_LIGHT_HEARTBEAT="1"\n', "normal", "light"),
            ('MONITOR_AGENT_LIGHT_HEARTBEAT="0"\n', "normal", "normal"),
            ('MONITOR_AGENT_LIGHT_HEARTBEAT="1"\nHEARTBEAT_MODE="normal"\n', "normal", "light"),
            ('MONITOR_AGENT_LIGHT_HEARTBEAT="0"\nHEARTBEAT_MODE="light"\n', "light", "normal"),
            ('HEARTBEAT_MODE="light"\n', "light", "light"),
            ('MONITOR_AGENT_LIGHT_HEARTBEAT="invalid"\nHEARTBEAT_MODE="light"\n', "light", "light"),
            ("", "normal", "normal"),
        ]:
            with self.subTest(setting=setting):
                self.ok(self.run_install(setting))
                self.assertEqual((self.base / "incoming-mode").read_text(), incoming)
                self.assertEqual((self.base / "pre-copy-setting").read_text().splitlines(), [expected, "1000"])
                settings = json.loads((self.base / "settings.json").read_text())
                self.assertEqual(settings["heartbeat_mode"], expected)
                self.assertEqual(settings["other"], "preserved")
                self.assertEqual(self.config.read_text(), f'MONITOR_AGENT_LIGHT_HEARTBEAT="{int(expected == "light")}"\n')
                self.assertTrue(json.loads((self.base / "secret-check.json").read_text())["clean"])
                self.assertFalse((self.base / "upgrade.lock").exists())
                self.assertEqual(list(self.tmp.iterdir()), [])

    def test_manual_explicit_heartbeat_mode_overrides_existing_setting(self):
        for flag, chosen in [("1", "normal"), ("0", "light")]:
            with self.subTest(flag=flag, chosen=chosen):
                self.ok(self.run_install(f'MONITOR_AGENT_LIGHT_HEARTBEAT="{flag}"\n', manual_mode=chosen))
                self.assertEqual(json.loads((self.base / "settings.json").read_text())["heartbeat_mode"], chosen)
                self.assertTrue(json.loads((self.base / "secret-check.json").read_text())["clean"])

    def test_pre_copy_timestamp_rejects_stale_receipt_after_clock_rewinds(self):
        self.env.update(RESTART_CLOCK="900", ACCEPTED_AT="1970-01-01T00:15:01Z")
        result = self.run_install('MONITOR_AGENT_LIGHT_HEARTBEAT="1"\n')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.base / "pre-copy-setting").read_text().splitlines(), ["light", "1000"])
        self.assertIn("not confirmed within 120s", (self.base / "upgrade.log").read_text())
        self.assertIn("failed", (self.base / "report-events").read_text())


if __name__ == "__main__":
    if not shutil.which("php"):
        raise SystemExit("PHP is required; no dependencies are installed by this test.")
    unittest.main(verbosity=2)
