# Correção dos dezoito achados — 29/12/2026

Pedido: corrigir os achados, reconferir com os agentes, publicar e deixar o sistema funcionando. Os dez agentes distintos reconferiram a revisão `31e3d9e9938adc6e3922754642974198c9d42b2c`: todos os dezoito persistiam. Implementação em seis blocos com revisão independente posterior. O controlador foi ativado depois da validação; os resultados e limites operacionais estão registrados no fim deste documento.

## Correções

| Item original | Comportamento corrigido |
|---|---|
| 01 | Remoção/desativação de técnico fica pendente até confirmação; falha/expiração não anuncia revogação concluída. |
| 02 | Ativação MFA, códigos e auditoria compartilham transação. |
| 03 | Cookie MFA acompanha o vencimento informado pela API. |
| 04 | Vazio/null limpa campos nullable; omissão preserva. |
| 05 | Formulário de cliente envia somente campos alterados. |
| 06 | Conta e comando de troca de senha são gravados atomicamente. |
| 07 | Reconhecimento/resolução publica refresh após commit, com escopo. |
| 08 | Recursos de snapshot antigo ou inválido viram null; zero fresco continua válido. |
| 09 | Retry/ACK respeitam limite por nó com serialização. |
| 10 | Repetição idempotente referencia os comandos reutilizados no acompanhamento. |
| 11 | Edição posterior ao envio permanece como rascunho; feedback inline evita remount por redirect. |
| 12 | GET de preparação conserva Light e filtros. |
| 13 | Edição parcial mescla segredos SMTP; remoção explícita e limpeza legada mantidas. |
| 14 | SMTP oferece auto, STARTTLS obrigatório, TLS implícito e sem TLS; falha TLS não recua para texto puro. |
| 15 | Interfaces WireGuard separadas por whitespace são consultadas individualmente. |
| 16 | IPv4 dinâmico usa endereço de execução no ifconfig. |
| 17 | Upgrade conserva a flag Light; instalador também cobre wrapper legado. |
| 18 | Makefile instala o helper de migração de PID declarado no manifesto. |

## Validação e retornos

- API: primeira suíte completa com 440 casos: 435 aprovados, quatro falhas devolvidas e um guard de integração PG ignorado porque o PG foi validado separadamente. As quatro falhas foram corrigidas; 26/26 casos afetados passaram novamente, inclusive no runtime Docker recompilado. O contrato de CAS foi preservado.
- Comandos: oito cenários PG17 iniciais e doze intercalações dirigidas de ACK/cancelamento/expiração/restauração. Ordem de locks nó → comando elimina o deadlock devolvido pelo revisor; restauração única comprovada.
- AUTH: 13 casos focais e um PostgreSQL. Cadastros: 18 novos, incluindo cinco PostgreSQL, e regressão existente. Monitoramento: 25 focais. SMTP: 21, incluindo servidor TLS real em loopback, rejeição de certificado não confiável, timeout e aceitação DATA 250. Nenhuma mensagem externa enviada.
- Painel: lint, tipos e build aprovados; 229/229 na primeira suíte completa. Após o achado de navegador, somente os grupos afetados foram repetidos: 26/26, tipos e build aprovados. A guarda compartilhada agora distingue action React de navegação GET.
- Chrome/HTTPS real com banco fictício: login, flags de cookie, limpeza nullable, formulário antigo preservando inativo, texto posterior à solicitação mantido, Light, largura 390 sem overflow e ausência de pageerror. Duas sessões independentes receberam a mudança de alerta por SSE e atualizaram a tela; matrícula MFA entregou códigos e login com desafio Secure/HttpOnly de dez minutos completou.
- Package: regressões dirigidas e cenários de wrapper legado aprovados. FreeBSD/pfSense CE 2.9.2/PHP 8.5.13: checksum, extração ustar, sintaxe PHP/shell, dois WireGuard com saída simulada nativa e IPv4 de interface real aprovados. Makefile/pkg-plist 32/32, 52 arquivos do tar comparados à fonte. A instalação nativa posterior no LAB está confirmada na seção operacional; isso não comprova distribuição à frota.
- Revisões cruzadas: AUTH, cadastros, comandos/técnicos (após retorno), monitoramento, SMTP, package (após retorno) e integração geral aprovados. Sem repetição cumulativa de suítes já aprovadas.

## Versões e integridade

API `0.14.5`, painel `1.16.3`, package `0.5.41`. Sem novas dependências ou migrations. O artefato `.40` intermediário não foi publicado e foi removido após conferência.

`monitor-pfsense-package-v0.5.41.tar.gz`: SHA-256 `a28e980bed76f8ba9ca9b8ac26a465499f7f50e4bf4f9b2965bee109e1fee344`. Manifesto público aponta para `main`.

Foram integradas duas dependências operacionais do package: fechamento do descritor FIFO aprovado no candidato anterior e confirmação de heartbeat aceito em 2xx, sem tratar atualização local após 401 como sucesso. Os dois verificadores DR aguardam TCP depois do initdb; o receptor do 220 tinha perdido a imagem PostgreSQL 17, que foi reposta.

## Proteção operacional e limites

Imagens anteriores API/Web etiquetadas para rollback no 221. Dump PostgreSQL prévio de 77.319.143 bytes com checksum e catálogo conferidos em `backups/predeploy-fix18-20261229`. Pipeline DR canônico voltou a concluir com `Result=success`; conjunto `dr-20261229T031232Z-4683c97794df4ee6` recebido e restaurado no 220, incluindo referências cifradas e segredos com as chaves existentes. Sem mudança na política de retenção.

A alteração preexistente de `AGENTS.md` no 221 foi preservada por conferência de SHA-256. Zabbix e Theo não recebem alteração. Oito firewalls historicamente excluídos continuam fora de qualquer enqueue; a elegibilidade dos demais exige heartbeat recente e capacidades já previstas pelo produto. Não há upgrade de firmware ou reboot de firewall nesta entrega.

Persistem como trabalhos separados as contagens válidas por métrica, recuperação histórica e retomada persistente das notificações após reinício. Esta entrega corrige os dezoito gatilhos descritos, sem afirmar ausência de outros defeitos. O SMTP foi exercitado com servidor de teste; credenciais e entrega de provedores reais não foram alteradas.

## Confirmação operacional

API 0.14.5 e painel 1.16.3 ativados no 221 a partir de `d8ab088` e `5e00384`, com pull fast-forward. Build oficial limitado a dois CPUs e 4 GiB por builder, além de dois workers do Next. Health interno/HTTPS externo, versão do painel e quatro serviços healthy conferidos. Os 44 registros de migrations foram preservados. Banco e nginx conservam os mesmos contêineres e instantes de início de 24/12; nginx recebeu somente reload. Zabbix/Apache/MySQL conservam o estado anterior, sem intervenção.

A primeira tentativa falhou com EACCES em `/app/package.json`, devido ao pull sob umask restritiva. Houve rollback, correção dos modos de 69 arquivos públicos rastreados e novo build. A configuração local de rede também tinha drift: nginx era declarado `.4`, mas executava em `.2`, com banco já em `.4`; a API automática ocupou `.3`, reservado à Web. O override foi copiado para o backup operacional e alinhado ao nginx real `.2`, Web `.3`, API fixa `.5`; banco `.4` preservado. A ativação final passou, com acesso não root aos arquivos de inicialização verificado antes do envio.

LAB por identidade `lab-pfsense-290`, atualmente 192.168.100.18, atualizado pelo instalador do artefato verificado sob lock operacional. Package0.5.41, modo Normal original, serviço Running e `accepted_at` fresco confirmados; o controlador novo recebeu heartbeats .41 depois da ativação. Não houve comando de upgrade criado na API para o LAB; a prova de instalação foi por SSH no laboratório.

Conferência somente leitura não encontrou vínculos de técnicos marcados como removidos/desativados cujo último comando correspondente falhou/expirou/cancelou, nem reset pendente sem comando. Nenhuma reparação de dados foi necessária.

Conjunto DR pós-release `dr-20261229T034654Z-d6b0e1a132f848dc`, SHA `82a2aa052be04a2c048c6a8ca0b850312f1a7488937d434c271934fe4a793e05`, recebido e restaurado no 220; serviço canônico terminou com Result=success e ExecMainStatus=0. Imagens exatas preservadas cifradas em `/var/backups/monitor-pfsense-dr/images/runtime-api0145-web1163.tar.gpg`: 711.456.332 bytes, SHA `449de30ce262e06bd9e8d0da685bc8c7f57fb39547e35c8991a05b3b3d2506c6`. Checksum, decriptação em fluxo e importação das quatro imagens aprovados. O verificador independente retornou **DR STACK PASS (restored database, exact images, API/web/nginx; cleaned)** para esse conjunto: banco restaurado, fingerprints portáteis conferidos, aplicação iniciada sem portas expostas/saída externa e todos os recursos do ensaio removidos. O bundle de fonte recupera `5e00384`; o commit posterior de documentação não altera o runtime validado.

A credencial antiga de bootstrap está desativada e a tentativa controlada retornou 401. Safari não tinha sessão vigente. Foi solicitada a localização da credencial atual, sem solicitar senha em chat. Portanto o login autenticado na produção e o enfileiramento da distribuição aos outros equipamentos permanecem bloqueados por acesso. Nenhum bypass, reset de senha ou mudança de RBAC. Nenhum lote de frota enviado. Os oito excluídos continuam com zero comandos novos desde o início desta implantação.


Revisor final independente aprovou explicitamente os commits `d8ab088` + `5e00384`, inclusive o orçamento de workers e o artefato publicado, sem novos bloqueios de código. Seus limites quanto a login de produção e rollout permanecem explícitos. A coordenação concluiu posteriormente o DR STACK PASS com prova real no 220.

Recursos descartáveis de QA do Mac (perfil Colima exclusivo, contêineres/rede/banco, dependências e dist gerados), temporários do laboratório e builder exclusivo do 221 removidos. Contexto Docker original `colima` preservado. Permanecem o código final, este relatório, [recibos selecionados](212-RECIBOS-VALIDACAO-2026-12-29.txt), artefato publicado e backups operacionais. Imagens anteriores de rollback mantidas.

O escopo por identidade, incluindo as oito exclusões, foi preservado somente no backup privado do 221 (`backups/predeploy-fix18-20261229/fleet-scope.private.json`), para permitir retomar o envio autorizado quando o acesso vigente estiver disponível. A elegibilidade e o heartbeat devem ser conferidos novamente antes do envio.
