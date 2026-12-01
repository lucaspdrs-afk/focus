# Focus

Lista de tarefas pessoal, num só ficheiro HTML, servida pelo GitHub Pages.

No iPhone: abre o link no Safari, toca em Partilhar e depois em "Adicionar ao ecrã principal".

As tarefas ficam guardadas no aparelho (funciona sem rede). Para ver as mesmas tarefas no iPhone e no computador, liga cada aparelho à sincronização em Ambiente (botão da lua) > Sincronizar entre aparelhos.
Também há "Guardar cópia" e "Importar cópia".

## Sincronização (Cloudflare)

- `worker/`: servidor (Cloudflare Worker + base de dados D1). Guarda as tarefas e entrega a cada aparelho o que mudou.
- `sync.js`: lado da app. Guarda tudo localmente, envia quando há rede e recebe as alterações dos outros aparelhos (fica a versão mais recente).
- `.github/workflows/deploy-sync.yml`: publica o servidor quando `worker/` muda. Precisa dos segredos `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` e `FOCUS_PASSWORD`. Escreve o endereço do servidor em `sync.json`.

O código não tem dados pessoais nem palavras-passe: a palavra-passe fica só nos segredos do GitHub e do Cloudflare.
Nesta versão não há assistente de IA, ditado, Gmail nem Google Calendar: essas partes só existem na versão dentro do Claude.
