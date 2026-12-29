# Dependências de lifecycle do bloco de correções

Além de separar as interfaces WireGuard, resolver IPv4 dinâmico em runtime,
preservar o modo Light no upgrade e incluir o helper no port, este bloco precisa
dos dois ajustes abaixo para validar a instalação:

- **FIFO (correção aprovada em c0533ac):** o processo leitor fecha permanentemente
  o descritor 9 antes de chamar `command_journal capture`. A redireção temporária
  da função podia conservar outra cópia do escritor e impedir EOF, bloqueando o
  heartbeat e a confirmação do upgrade. Não foram trazidas alterações de outros
  componentes daquele ramo.
- **Heartbeat aceito:** `updated_at` continua com seu significado anterior,
  incluindo recuperação após 401. O novo `accepted_at` só é atualizado após HTTP
  2xx, captura concluída e ausência de erro de transporte. O instalador exige esse
  marcador posterior ao reinício e à primeira verificação do serviço, mantém as verificações de serviço e
  retorna falha se não houver confirmação em 120 segundos. Estados antigos sem
  `accepted_at` exigem um novo heartbeat aceito; não há fallback para `updated_at`.

Configurações antigas com `HEARTBEAT_MODE` continuam aceitas quando a flag real
`MONITOR_AGENT_LIGHT_HEARTBEAT` estiver ausente ou inválida. Uma flag válida tem
precedência sobre o formato antigo. O instalador captura o modo existente e a
referência temporal antes de copiar arquivos ou executar registro/seed. Em upgrade
remoto (`MONITOR_PACKAGE_UPGRADE_MODE=1`), esse modo prevalece inclusive sobre o
`normal` incorretamente passado pelo wrapper 0.5.35. A configuração antiga não é
executada nem copiada para argumentos ou ambiente: somente as duas chaves de modo
são lidas. Na instalação manual, `--heartbeat-mode` continua prevalecendo.
A confirmação exige aceite posterior ao restart/status e também ao início da
instalação, preservando a proteção se o relógio recuar durante o processo.
Snapshot antigo sem nome físico de interface
continua legível; sem endereço estático ou interface resolvível, conserva `n/a`.

Regressões locais: `python3 scripts/test-agent-package-regressions.py`. Os testes
usam shell/PHP reais e dados fictícios; não executam serviços, downloads ou
instalação no sistema. A homologação nativa FreeBSD, o bump de versão, o artefato
e a publicação pertencem ao encerramento pelo coordenador.

Retorno da revisão: executar somente o grupo novo com
`python3 scripts/test-agent-package-regressions.py LegacyUpgrade`, que encadeia o
wrapper real da base `31e3d9e` com parsing, seleção de modo, seed e verificação do
instalador novo em fixtures locais. Serviços, downloads e includes pfSense são
substituídos por implementações fictícias.
