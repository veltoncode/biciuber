# Correções P0 — implantação e validação

A branch `fix/p0-security` fecha os caminhos públicos de leitura/escrita e mantém
as sessões próprias de motorista nesta etapa. Supabase Auth continua sendo a
identidade administrativa; somente `profiles.role = 'admin'` autoriza ações.

## Antes de publicar

1. Revise o diff e execute `npm ci`, `npm run test:security` e `npm run build`.
   O teste cria e remove PostgreSQL 17 local, com schemas de Auth simulados;
   não usa conexão de produção. É necessário permitir processos e portas locais.
2. Faça backup do banco e valide a migration em staging. Confira os grants e
   funções manuais existentes, especialmente as RPCs de push ausentes no repo.
3. Confirme que a conta administrativa correta possui uma linha em `profiles`
   com papel `admin`. O novo código ignora completamente roles em metadata.
4. Troque a senha administrativa anteriormente publicada, caso corresponda a uma
   senha real, e revogue sessões de Auth comprometidas no painel Supabase.
5. Programe uma janela sem corridas ativas. A migration revoga **todas as sessões
   próprias de motorista**; será necessário login novamente. Dados de corridas
   e passageiros não são removidos. Tokens de acompanhamento previamente
   expostos não são rotacionados automaticamente: trate as corridas antigas
   como potencialmente comprometidas e revise sua retenção antes de reabrir.

## Ordem de implantação

Aplique `supabase/migrations/20261203000000_p0_security.sql` usando o processo de
migrations do projeto e publique o frontend da mesma branch na mesma janela.
A migration remove o acesso direto às tabelas `rides` e `driver_sessions`, exige
RPCs autorizadas e remove a assinatura antiga de aprovação com segredo.
O frontend anterior é incompatível com essas permissões.

As migrations históricas tiveram somente BOM/delimitadores SQL corrigidos para
possibilitar instalação limpa. Bancos existentes precisam aplicar a **nova**
migration; editar o arquivo antigo não atualiza o banco implantado.

Publique também `send-ride-push`: agora ausência de `WEBHOOK_SECRET` bloqueia a
chamada. Configure o mesmo segredo forte no webhook e na Edge Function.
O registro da implantação concluída está em `docs/p1-push-location-rollout.md`.

## Validação depois da implantação

- Anônimo não lê sessões, banimentos ou a tabela de corridas e não cadastra
  motorista aprovado por INSERT direto.
- Usuário comum, inclusive com `user_metadata.role = admin`, não administra.
- Admin aprova/redefine PIN; somente PIN válido cria sessão.
- Motorista aprovado vê fila sem telefone/token e restaura sua corrida aceita.
- Passageiro acompanha apenas com seu token; token incorreto não retorna dados.
- Banimento/rejeição, redefinição de PIN e logout invalidam a sessão no servidor.

## Limites desta etapa

O diretório público mantém nome, placa e telefone de contato somente de
motoristas aprovados que estão disponíveis, para preservar o botão de WhatsApp.
CPF, hash de PIN e sessões nunca são retornados por esse diretório.

A sincronização de corridas usa RPCs autenticadas a cada quatro segundos, pois as
sessões próprias não fornecem JWT para Postgres Changes. Isso aumenta consultas;
consolidar Auth/Realtime permanece trabalho P1.

As RPCs de push `upsert_push_subscription` e `disable_push_subscription` continuam
sem definição no repositório; precisam ser implementadas e auditadas antes de
considerar push operacional. GPS público, limitação de tentativas de PIN,
retentativas de notificações e demais P1/P2 da auditoria seguem pendentes.
O acesso às funções públicas passa a usar uma lista explícita: funções criadas
manualmente devem ser revisadas, não liberadas novamente em bloco.
