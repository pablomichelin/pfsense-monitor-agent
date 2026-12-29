# $FreeBSD$

PORTNAME=	pfSense-pkg-systemup-monitor
PORTVERSION=	0.5.41
PORTREVISION=	0
CATEGORIES=	sysutils
MASTER_SITES=	# empty
DISTFILES=	# empty
EXTRACT_ONLY=	# empty

MAINTAINER=	contato@systemup.inf.br
COMMENT=	SystemUp Monitor native agent for telemetry and config backup

LICENSE=	APACHE20

NO_BUILD=	yes
NO_MTREE=	yes
NO_ARCH=	yes

SUB_FILES=	pkg-install pkg-deinstall
SUB_LIST=	PORTNAME=${PORTNAME}

do-extract:
	${MKDIR} ${WRKSRC}

do-install:
	${MKDIR} ${STAGEDIR}${PREFIX}/etc/rc.d
	${MKDIR} ${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${MKDIR} ${STAGEDIR}${PREFIX}/pkg
	${MKDIR} ${STAGEDIR}${PREFIX}/share/pfSense-pkg-systemup-monitor
	${MKDIR} ${STAGEDIR}${PREFIX}/www
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/etc/rc.d/monitor_pfsense_watchdog \
		${STAGEDIR}${PREFIX}/etc/rc.d
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/recovery_channel.php \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/recovery_service.php \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/agent_watchdog.php \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/etc/rc.d/monitor_pfsense_agent \
		${STAGEDIR}${PREFIX}/etc/rc.d
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/service_pid_migration.sh \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/monitor-pfsense-agent-loop.sh \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/monitor-pfsense-agent.sh \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/manage_pf_tables.php \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/check_pfsense_update_available.sh \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/collect_gateways.php \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/collect_config_snapshot.php \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/collect_local_users.php \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/manage_local_user.php \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/update_cache.php \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent/
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/update_operation.php \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent/
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/command_journal.php \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/set_pfsense_update_branch.php \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/run_pfsense_upgrade.sh \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/run_package_upgrade.sh \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/libexec/monitor-pfsense-agent/run_node_reboot.sh \
		${STAGEDIR}${PREFIX}/libexec/monitor-pfsense-agent
	${INSTALL_DATA} ${FILESDIR}${PREFIX}/pkg/systemup_monitor.inc \
		${STAGEDIR}${PREFIX}/pkg
	${INSTALL_DATA} ${FILESDIR}${PREFIX}/pkg/systemup_monitor.xml \
		${STAGEDIR}${PREFIX}/pkg
	${MKDIR} ${STAGEDIR}${PREFIX}/pkg/priv
	${INSTALL_DATA} ${FILESDIR}${PREFIX}/pkg/priv/systemup_technician.inc \
		${STAGEDIR}${PREFIX}/pkg/priv
	${INSTALL_DATA} ${FILESDIR}${PREFIX}/pkg/systemup_usermanager_guard.inc \
		${STAGEDIR}${PREFIX}/pkg
	${INSTALL_DATA} ${FILESDIR}${PREFIX}/share/pfSense-pkg-systemup-monitor/info.xml \
		${STAGEDIR}${PREFIX}/share/pfSense-pkg-systemup-monitor
	${INSTALL_SCRIPT} ${FILESDIR}${PREFIX}/share/pfSense-pkg-systemup-monitor/systemup_monitor_cli.php \
		${STAGEDIR}${PREFIX}/share/pfSense-pkg-systemup-monitor
	# P-CAT: embarca o catalogo de pacotes monitoraveis no firewall (fonte unica
	# em catalog/). Operador consulta em /usr/local/share/pfSense-pkg-systemup-monitor/.
	${INSTALL_DATA} ${.CURDIR}/catalog/package-monitor-catalog.json \
		${STAGEDIR}${PREFIX}/share/pfSense-pkg-systemup-monitor
	${INSTALL_DATA} ${FILESDIR}${PREFIX}/www/config_systemup_monitor.php \
		${STAGEDIR}${PREFIX}/www
	${INSTALL_DATA} ${FILESDIR}${PREFIX}/www/status_systemup_monitor.php \
		${STAGEDIR}${PREFIX}/www
	${INSTALL_DATA} ${FILESDIR}${PREFIX}/www/backup_systemup_monitor.php \
		${STAGEDIR}${PREFIX}/www
	${INSTALL_DATA} ${FILESDIR}${PREFIX}/www/systemup_usermanager_denied.php \
		${STAGEDIR}${PREFIX}/www
	@${REINPLACE_CMD} -i '' -e "s|%%PKGVERSION%%|${PKGVERSION}|" \
		${STAGEDIR}${PREFIX}/pkg/systemup_monitor.xml \
		${STAGEDIR}${PREFIX}/share/pfSense-pkg-systemup-monitor/info.xml

.include <bsd.port.mk>
