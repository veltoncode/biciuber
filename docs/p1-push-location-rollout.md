# P1 — push e localização autorizada

Esta etapa depende das correções P0 (PR #1). P0 e P1 foram implantados no
projeto Supabase biciuber e em https://biciuber.vercel.app.

## Mudanças

- Inscrição de push exige sessão válida/aprovada do motorista ou token da corrida
  ativa do passageiro. O cliente não escolhe o ID do motorista no banco.
- Um token de dispositivo permite controlar/reassociar o endpoint existente.
  Cada dispositivo pode ter um motorista e vários vínculos de passageiro sem
  sobrescrever corridas anteriores. Sair como motorista preserva os passageiros.
- A assinatura é sincronizada com o banco a cada mudança de corrida/usuário/idioma;
  existência local no navegador não é tratada como cadastro confirmado no servidor.
- Endpoints são limitados a HTTPS dos serviços FCM, Mozilla, Apple e Windows.
  Novos provedores exigem revisão da lista antes de serem suportados.
- Webhook valida tabela, schema, formato e transição. Erros de banco retornam 503;
  no máximo oito envios simultâneos, com até três tentativas por erro transitório.
  Entregas confirmadas são deduplicadas no banco; falhas não contam como sucesso.
- Clique na notificação abre `/motorista` ou `/app`, inclusive quando já existe
  uma janela na landing page. URLs externas recebidas por payload são ignoradas.

## GPS e privacidade

O Broadcast público foi removido. Enquanto houver sessões próprias em vez de
JWTs compatíveis com canais privados de Realtime, o motorista publica via RPC
validada e o passageiro consulta com o token da corrida a cada três segundos.

**Mudança de armazenamento:** o servidor guarda somente a última amostra de GPS
por corrida (sem histórico), inacessível pela API após 30 segundos. Parar o
compartilhamento ou encerrar a corrida remove a amostra. Amostras abandonadas são
removidas na próxima publicação de GPS no sistema; o vencimento da leitura não é
uma garantia de eliminação física em 30 segundos. Para retenção física limitada,
configure um job periódico para excluir amostras vencidas, com credencial de
manutenção. Backups e logs do banco também precisam seguir a política de retenção.
O aviso de privacidade do produto foi atualizado para descrever esse uso e deve
ser conferido pelo responsável pelo serviço antes da publicação.

## Implantação coordenada

1. Aplicar P0 primeiro, se ainda não aplicado, com seu procedimento de implantação.
2. Executar `npm run test:security`, `npm run test:push` e `npm run build`.
3. Validar staging com dois dispositivos reais (iOS instalado e Android/desktop),
   geolocalização e serviços reais de push. Testes locais simulam Auth, web-push e
   a Edge Function; não substituem esse teste de integração.
4. Aplicar `20261203010000_p1_push_location.sql`, publicar a Edge Function com
   `delivery.js` e publicar o frontend/service worker na mesma janela.
5. Conferir VAPID e o webhook `public.rides` de INSERT/UPDATE. A migration gera
   o segredo do webhook no Supabase Vault; somente a Edge Function (service role)
   pode validar o token. Não é necessário copiar WEBHOOK_SECRET manualmente.
   A URL do webhook nesta migration aponta para o projeto biciuber identificado
   no pré-deploy; revise o destino se reutilizar o código em outro projeto.
6. Assinaturas legadas são desativadas e ficam fora do envio; os dispositivos
   precisam abrir o app e sincronizar novamente para entrar no novo modelo.
7. Confirmar que anônimo não lê/publica GPS, que outra sessão não publica numa
   corrida alheia e que encerrar a corrida remove a última amostra.

## Limites e próximos itens

Ainda não há outbox transacional com worker/cron para assegurar recuperação quando
um webhook sequer chega à função. Verificar/configurar retentativas do webhook:
503 com Retry-After sinaliza falha, mas não garante que a plataforma reenvie.
Uma falha após enviar ao provedor e antes de confirmar no banco pode duplicar a
notificação. Não há garantia de entrega exatamente uma vez.

Clientes antigos e Broadcast público não devem coexistir durante a implantação.
O custo de consultas do GPS deve ser monitorado antes de escalar. Limitação de
PIN, proteção contra abuso de solicitações, consolidação Auth/Realtime e demais
P1/P2 seguem como próximas etapas.

O pré-deploy recebeu HTTP 500 numa chamada sem autenticação à função legada,
impedindo confirmar a configuração do segredo. A autenticação
agora usa um segredo gerado e armazenado no Vault, sem retornar seu valor ao
cliente. HEALTH_CHECK exige autenticação e verifica a configuração VAPID sem
enviar notificações. Vault e pg_net são simulados nos testes locais.

## Registro da implantação

- Frontend: build de produção `dpl_En6Cs3YwpWEVQjztDNeeS3pLh1w6`, commit
  `d8ffdafc9c2e254ae3b880e5a65061b7a5670ecb`, promovido após as migrations.
- Supabase: `flktszawcxbijndukbpf`; função `send-ride-push` versão 3.
- Cópia lógica privada dos dados públicos, funções e permissões feita antes da
  alteração. Isso não substitui backup físico/PITR do projeto inteiro.
- Metadados das migrations alinhados às versões dos arquivos do repositório.
  A etapa de visibilidade administrativa 20240114000000 já existia manualmente
  no banco e foi registrada como baseline, sem reescrever usuários de Auth.
- 54 verificações SQL locais e 11 testes de push passaram. Em produção, um teste
  transacional de login, aceite, GPS, conclusão e logout passou e foi revertido;
  nenhuma corrida/motorista de teste permaneceu e os webhooks de teste não foram
  enviados, pois pg_net só processa requisições após COMMIT.
- HEALTH_CHECK do webhook respondeu HTTP 200 com ready=true, sem notificações.
- Verificação de segurança do Supabase retornou zero alertas críticos.
- HTTP das rotas e artefato do frontend conferidos. Falta validar a entrega real
  de push e o compartilhamento GPS em aparelhos de usuários, incluindo iOS/PWA.
- Sessões antigas de motorista foram revogadas; novo login é necessário.

Não reverta apenas o frontend para a versão anterior às correções: aquela
versão depende de permissões e assinaturas de RPC que foram removidas.
