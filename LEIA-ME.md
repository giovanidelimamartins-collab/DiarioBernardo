# Diário do Bernardo 🍼

App Android (APK) para registrar mamadas, fraldas e vitamina, com calendário,
gráficos, lembretes e sincronização entre 2 celulares.

## 1) Gerar o APK (GitHub)
1. Crie um repositório **privado** no GitHub, ex.: `DiarioBernardo`.
2. Envie **todos** os arquivos desta pasta (inclusive a pasta oculta `.github`).
   No computador: "Add file > Upload files" e arraste a pasta inteira.
3. Abra a aba **Actions**: o "Gerar APK" roda sozinho (uns 5 min).
4. Quando terminar, vá em **Releases** e baixe o `DiarioDoBernardo.apk` no celular.
   (Também fica em Actions > execução > Artifacts.)
5. Instale nos 2 celulares. Atualizações futuras instalam por cima, sem perder nada.

## 2) Criar o banco para sincronizar (Firebase — grátis, 1 vez só)
1. Entre em https://console.firebase.google.com com sua conta Google > **Criar projeto**
   (nome: `diario-bernardo`; pode desligar o Google Analytics).
2. Menu **Criação > Firestore Database > Criar banco de dados**
   - Local: `southamerica-east1 (São Paulo)`
   - Modo: **produção**
3. Na aba **Regras**, apague tudo, cole o conteúdo do arquivo `firestore.rules` e clique **Publicar**.
4. Engrenagem ⚙️ > **Configurações do projeto** > "Seus apps" > ícone **</>** (Web)
   > dê um nome > **Registrar app**. Copie o bloco `firebaseConfig = { ... }`.

## 3) Ligar os 2 celulares
- **Seu celular:** Ajustes > Sincronizar > escreva o nome ("Celular do Giovani")
  > **Sou o 1º celular** > cole o firebaseConfig > Conectar.
  Depois toque em **Copiar código** e mande pelo WhatsApp para a Danielle.
- **Celular da Danielle:** Ajustes > Sincronizar > nome ("Celular da Dani")
  > **Sou o 2º celular** > cole o código `BERNARDO-...` > Entrar.
- Só 2 celulares podem entrar. Para trocar um aparelho, remova o antigo em Ajustes.

## 4) Notificações (importante)
- Aceite a permissão de notificações quando o app pedir.
- Em Ajustes > Notificações, toque **Liberar** em "Alarmes e lembretes" (se aparecer).
- No Android: Configurações > Apps > Diário do Bernardo > Bateria > **Sem restrições**
  (Samsung/Xiaomi/Motorola costumam "matar" lembretes sem isso).
- Use "Testar notificação" para conferir.

Os lembretes são reagendados nos 2 celulares sempre que alguém registra algo
(com o app aberto ou em segundo plano recente). Ex.: a Dani registra a mamada,
seu celular recalcula a próxima ao sincronizar.
