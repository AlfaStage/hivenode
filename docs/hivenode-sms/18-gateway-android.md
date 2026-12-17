# Gateway SMS no Android

O gateway usa o plano móvel do próprio cliente. A API aceita um destinatário por chamada, sem cota diária de envios do HiveNode no modo gateway. Cada Android processa um SMS por vez. O limite de três partes por mensagem, as condições do plano, a rede móvel e as restrições do Android continuam aplicáveis.

## Ativação

1. Atualize o HiveNode Android para 1.1.11 ou superior e entre por QR de login ou pelas credenciais da sua conta. Com o SMS Beta liberado, o mesmo login vincula o Android ao SMS. Aparelhos já vinculados reaproveitam sua credencial ao abrir o app atualizado.
2. Abra **SMS Beta**, toque em **Ativar gateway**, confirme que a operadora permite o uso e conceda as permissões de SMS e telefone. Quando o Android também estiver vinculado ao Proxy, o SMS usa o nome atual desse aparelho. Para versões antigas do app, o painel oferece um código de vínculo separado.
3. Confirme no painel que o Android está conectado. Selecione o chip no campo **Chip remetente**. O painel mostra o número da linha quando o Android consegue fornecê-lo. Nos outros casos, use o slot e a operadora para identificar o chip.
4. Deixe o Android ligado e conectado. Após ativar o serviço, você pode minimizar o app ou bloquear a tela. A partir da versão 1.1.8, o gateway tenta retomar após uma reinicialização normal, depois do primeiro desbloqueio, ou após a atualização do app. Se alguém pausar no aparelho ou usar a opção de parada do Android, abra o HiveNode e reative o gateway. A bateria, o sinal de celular e as restrições do fabricante podem interromper o serviço.

Em **SMS Beta → Aparelho e chip**, confira o último contato do Android. O painel considera o aparelho offline após 45 segundos sem comunicação. **Pausar envios** bloqueia novas solicitações para os chips desse aparelho e mantém as que estavam na fila até o vencimento. **Retomar envios** libera a fila quando o Android estiver conectado com o gateway ativo. Uma autorização já entregue ao Android pode estar em execução. Use **Desvincular** para retirar o acesso e cancelar a fila do aparelho.

Ativar o gateway cancela mensagens ainda na fila do modo legado. O vínculo, a chave da API e o histórico continuam disponíveis. O identificador do chip se mantém durante reinicializações normais enquanto o Android identifica a mesma assinatura no mesmo vínculo. Se o chip removido retornar com outra assinatura, consulte o novo identificador no painel. [Execução de serviços no Android](https://developer.android.com/develop/background-work/services/fgs/launch) · [Número da assinatura móvel](https://developer.android.com/reference/android/telephony/SubscriptionManager#getPhoneNumber(int))

## API e MCP

Envie `Authorization: Bearer <CHAVE_SMS>` nas chamadas. `GET /api/sms/pilot` devolve os chips em `data.sims`, incluindo `simId`, `phoneNumber`, `carrier`, `slot`, `deviceLabel`, `enabled` e `online`. `slot` começa em zero e o painel numera a partir de um.

```http
POST https://hivenode.alfastage.com.br/api/sms/pilot/messages
Authorization: Bearer <CHAVE_SMS>
Content-Type: application/json
Idempotency-Key: 410db6fe-a37f-4ecf-b595-55c7b19f6434

{
  "simId": "11111111-1111-4111-8111-111111111111",
  "destination": "+5562999999999",
  "text": "Teste autorizado HiveNode SMS. Responda SAIR para parar de receber.",
  "consentConfirmed": true
}
```

Use o número autorizado com `+55`, DDD e número sem separadores. Envie uma chave de idempotência diferente para cada SMS. Repita uma requisição interrompida com a mesma chave e os mesmos dados. A resposta `202` fornece o identificador em `data.message.id`. Consulte-o em `GET /api/sms/pilot/messages?id=<ID>`. Um descadastro retorna `403`. Chip pausado ou indisponível retorna `409`. Se a conexão cair com o gateway habilitado, a fila aguarda o retorno do chip por até 24 horas.

No MCP, use `listar_aparelhos_sms`, `enfileirar_sms` com `simId`, `consentConfirmed: true` e `confirmed: true`, e `consultar_sms` para acompanhar cada envio. `listar_contatos_sms` consulta os mesmos dados da REST.

## Contatos e descadastro

- `GET /api/sms/pilot/contacts?simId=<ID_DO_CHIP>` lista os contatos com envio reportado pelo Android nesse chip.
- `GET /api/sms/pilot/contacts?optedOut=true` lista os descadastros de todos os chips da conta. Use `after=<nextCursor>` para consultar as páginas seguintes.
- O Android identifica comandos como `SAIR`, `#sair`, `NÃO RECEBER`, `STOP`, `PARE` e `CANCELAR`. Somente o número do remetente e o código do comando são sincronizados. O texto recebido fica no Android e o servidor aplica o bloqueio aos contatos conhecidos da conta.
- Ao sincronizar o descadastro, o servidor bloqueia novas solicitações por qualquer chip e cancela os SMS daquele número que ainda estejam na fila. Uma autorização já entregue ao Android pode estar em execução. O app também verifica descadastros locais antes da chamada ao modem.
- O usuário confirma o consentimento no formulário ou em `consentConfirmed`. Uma confirmação posterior de envio não remove um descadastro.

## Caixa de entrada

No Android vinculado, abra **SMS Beta → Caixa de entrada → Autorizar leitura de SMS**. O Android pode restringir a permissão `READ_SMS` conforme o instalador. Com o gateway ativo, o app consulta a caixa de SMS dos últimos 30 dias e continua rastreando novas mensagens. A sincronização aguarda um minuto após cada recebimento para dar tempo ao Android de informar o envio ao servidor. O app usa a caixa de SMS do Android. [Permissão READ_SMS](https://developer.android.com/reference/android/Manifest.permission#READ_SMS)

O Android compara localmente os remetentes com tentativas feitas pelo mesmo chip. O painel recebe um trecho filtrado das respostas relacionadas a um número já usado. O app ignora padrões conhecidos de códigos de autenticação e mascara números, links e endereços de e-mail. Se o Android não identificar o chip de um SMS recebido, ele fica fora da sincronização. Avisos de falha reconhecidos sem um destino inequívoco aparecem sem associação a uma tentativa. Um aviso pode ajudar a investigar, mas o status do SMS continua baseado nos callbacks do Android e no recibo da operadora.

Em **SMS Beta → Respostas e avisos** no painel, consulte os registros por até 30 dias. A rota de leitura exige a sessão web da conta. Para interromper a leitura deste aparelho, toque em **Desativar leitura de SMS**. O histórico já sincronizado segue a retenção de 30 dias.

## Teste com aparelhos reais

Use dois celulares e números autorizados. Escolha o SIM pelo painel, minimize o app remetente, bloqueie a tela e enfileire uma mensagem. Confirme a linha remetente no outro celular. Teste a pausa e retomada pelo painel, a perda de rede, a pausa pelo Android e o reinício seguido do primeiro desbloqueio. Ative a caixa de entrada e responda `Recebi o teste` a partir do segundo celular. Confira o trecho filtrado em **Respostas e avisos** após um minuto. Responda `#sair` e aguarde o número aparecer em **Contatos SMS → Descadastros da conta**. Tente enfileirar outra mensagem para ele por um chip diferente e confira o bloqueio. Registre a versão do Android, a operadora e o resultado com números mascarados.
