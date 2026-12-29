# PROJECT STATUS — Monitor pfSense (pfs-monitor)

Última atualização em **29/12/2026**.

## Entrega publicada

| Componente | Estado comprovado em 29/12/2026 |
|---|---|
| API | 0.14.5 ativa, saúde e PostgreSQL aprovados |
| Painel | 1.16.3 ativo, login HTTPS externo aprovado |
| Package | 0.5.41 publicado e instalado no LAB CE 2.9.2, heartbeat 2xx confirmado |

Código `d8ab088` + `5e00384`, sincronizado por pull no 221. Quatro serviços saudáveis. 18/18 achados corrigidos na fonte e aprovados por revisão independente. Validação integrada com PostgreSQL 17 e navegador real, SMTP/TLS em loopback e pfSense/FreeBSD nativo. Nenhuma migration adicionada. Backup anterior e recuperação cifrada dos dados no 220 comprovados; boot integral com imagens exatas e limpeza isolada aprovado (DR STACK PASS). Incidentes de permissão de build e conflito do override resolvidos antes da ativação final.

**Ainda bloqueado:** login autenticado na produção e distribuição aos outros firewalls aguardam a localização da credencial administrativa atual. O bootstrap antigo está desativado; nenhum lote foi enviado. Oito excluídos preservados e zero comandos novos. Detalhes em `docs/212-CORRECOES-DEZOITO-ACHADOS-2026-12-29.md`.

Continuam fora desta entrega: contagens válidas por métrica no ramo de laboratório, recuperação histórica e retomada durável de notificações após reinício, conforme decisões anteriores. Custódia geográfica do DR continua pendente; o 220 está na mesma LAN.

## Histórico de 02/11/2026

API **`0.13.1`**, painel **`1.14.1`** e package **`0.5.26`** publicados. Revisão 199: 15 achados corrigidos; C01/C02 comprovados e corrigidos; duas migrations e limpeza A06 aplicadas; stack saudável. Evidências em `docs/200-CORRECOES-RELATORIO-199-2026-11-02.md`. Recuperação durável e paginação acima de 1.000 continuam aprovadas; último registro de frota confirmado: 58 agentes atualizados, oito preservados. Oito degradados excluídos e HA/CARP retirado do escopo. **Recuperação integral da API 0.13.1 aprovada no 220**: backup de dados restaurado, checksum/GPG/TAR das imagens aprovados, quatro imagens importadas e boot isolado PostgreSQL/API/web/nginx aprovado, com limpeza comprovada. Custódia offsite geográfica permanece melhoria operacional.

O snapshot abaixo é histórico de setembro; não representa a frota nesta rodada. Não houve intervenção nos oito degradados.

> **Fonte de verdade das versões e entregas:** `LEITURA-INICIAL.md`.

## Snapshot

| Campo | Valor |
|---|---|
| API em produção | `0.11.11` — exclusão com técnico pede confirmação |
| Painel web em produção | `1.12.17` — botão Excluir mesmo assim |
| Package publicado | `0.5.25` — listar bloqueios |
| Frota observada | 58 agentes `0.5.23`; 1 agente `0.5.20` offline desde 2026-09-01 |
| Desbloqueio em lote | Consulta real de IP em tabela confirmada; remoção efetiva ainda não ensaiada |
| Próximo passo | Administrador entra de novo e usa Cadastro e Excluir hosts |

Detalhes e limites: `docs/186-REVISAO-DESBLOQUEIO-TABELAS-PF-2026-09-19.md`.
