# rcaldas Wallet (Stellar)

Next.js 15 (App Router) app at `~/rcaldas/wallet`, porting an older Flask
wallet app that lives at `~/rcaldas/old_wallet` for reference. Served in
dev at `http://localhost:8001/wallet` (basePath `/wallet`). Distinct from
the finance module inside the `web` app (`~/rcaldas/web`) — different
repo, different concern. Shares the `user` Mongo collection with `web`
for auth (`walletUserId` cookie, `globalRole === 'admin'` for admin
access).

**The currencies in this system are tokens on the Stellar network**,
issued by the user's own issuer accounts. Base currency is R$ (BRL).
This is **not** a ledger in a database — balances live on-chain.

## Decisions locked in with the user (do not relitigate without asking)

- **Network: mainnet (PUBLIC)**, `horizon.stellar.org`. Deposits move
  real tokens. **Never execute a Stellar transaction from an agent** —
  the admin triggers those from the UI, manually, on purpose.
- **Quotes**: a separate `ccxt` microservice at `~/rcaldas/ccxt` (FastAPI,
  `GET /price?base=&quote=BRL`), Binance primary with kraken/okx
  fallback. Added to docker-compose as its own `ccxt` service. Chosen
  over MercadoBitcoin for precision and so it can be reused by the
  trading project (`~/tickbt`).
- **Reuses existing Mongo collections** rather than inventing new ones:
  `wallet` (custodial: user/type/key/secret), `issuer`
  (name/public_key/secret — issuer secrets come from Mongo, not `.env`;
  encrypted at rest since 12/2026, see "Secrets cifradas"),
  `deposit`, `withdraw`. `MAIN_WALLET` (env var name only — the secret
  that funds new accounts) is the one new env var this feature needed.

## Layout

- `app/lib/stellar.ts` — on-chain engine, server-only, ported from the
  old Flask app's `deposit_coin`/`set_account`.
- `app/lib/quotes.ts` — converts balances to BRL via the `ccxt` service.
- `app/lib/data-wallet.ts` — Mongo access.
- `app/lib/price-monitor.ts` — quote circuit breaker (recent addition —
  see git log, "Adiciona disjuntor de cotação").
- `app/lib/portfolio-history.ts` — periodic per-user BRL value snapshots
  (see "Scheduled tick" below).
- Emails go through the shared Redis queue `email:send`, processed by
  the shared `emailer` service (templates in `~/rcaldas/emailer/templates/`).

## Scheduled tick (`POST /api/internal/tick`)

Next.js has no built-in cron, and until this existed the price disjuntor
(`price-monitor.ts`) only ever got fed by whoever happened to load the
dashboard — go several days without a visit and the first visit back
compares today's price against a days-old baseline, tripping the breaker
for several coins at once (real bug reported by the user, not
hypothetical). This endpoint decouples "the work" (stays here, in
TypeScript, reusing the exact same functions a page render would call)
from "the schedule" (deliberately NOT solved inside this repo — see
below).

Two things happen per tick, best-effort/independent
(`Promise.allSettled`, one failing doesn't block the other):
1. `refreshAllPrices()` (`quotes.ts`) — prices every catalog coin once,
   keeping the disjuntor's rolling history warm regardless of traffic.
2. `capturePortfolioSnapshots()` (`portfolio-history.ts`) — one BRL-value
   snapshot per user with at least one wallet, into `portfolioSnapshot`.
   Foundation for a future "value over time" chart — no chart UI yet,
   just the data collection (needs the tick actually running for a while
   to have anything to plot).

Auth: header `x-internal-secret` must match `INTERNAL_TICK_SECRET`
(env). Unset → the endpoint fails closed (401 on every call) rather than
accepting unauthenticated requests — this is deliberate, not a bug to
"fix" by relaxing it.

**Who calls this** was deliberately left to the monitor system in the
base `rcaldas` (dev) repo rather than decided here — see
`monitor/MONITOR.md`. Resolved: `web` calls it over the **internal
Docker network** (`http://wallet:3000/api/internal/tick`), piggybacked
on the fleet's existing heartbeat traffic with a Redis lock, mirroring
`sweepOfflineHostsThrottled`/`OFFLINE_SWEEP_LOCK` in `web/lib/monitor.ts`
— no new service, no public-URL round trip. That also means the secret
never leaves the Docker network and the call isn't subject to
Cloudflare's edge (no WAF/proxy hop, no 100s timeout to worry about).

Gotcha for later: the internal call works unprefixed only because
`basePath: '/wallet'` in `next.config.js` is dev-only (production has no
basePath). Hitting this from something running in the *local* compose
stack (container-to-container, not through `localhost:8001`) would need
`http://wallet:3000/wallet/api/internal/tick` instead.

## Carteiras externas (`app/lib/actions/external-wallet.ts`)

Self-service para o próprio usuário cadastrar um endereço somente-leitura
(Stellar ou Bitcoin) — antes só existia via edição direta no Mongo (o
"Still pending" original deste arquivo). Painel na página inicial
(`external-wallets.tsx`), sempre visível mesmo sem saldo nenhum ainda.

- Nunca pede secret — por natureza, só pode ler.
- Validação em duas camadas: formato (regex/`StrKey`, rejeita na hora,
  sem round-trip) e uma sondagem ao vivo (lê o saldo de verdade) que é
  best-effort — nunca bloqueia o cadastro, só avisa (conta Stellar sem
  saldo ainda, ou fonte de BTC instável no momento).
- Duplicata é pego pelo índice único em `key` na coleção `wallet` (já
  existia, cobre a base inteira, não só por usuário) — código 11000
  vira mensagem amigável.
- Remoção é escopada por `{_id, user, type: {$in:['stellar','bitcoin']}}`
  — nunca a `main` custodiada nem outro tipo, nunca outro usuário.
- `listExternalWallets`/`addExternalWallet`/`removeExternalWallet` em
  `data-wallet.ts` reaproveitam o que já era `getUserWalletKeys` (existia,
  nunca foi chamado por ninguém — escrito em antecipação a isto).

## Comprovantes (`/api/files/[...path]`)

Proxy autenticado pro S3 (o Storj não serve objeto público). O matcher do
`middleware.ts` ignora `/api`, então **toda a autorização está na rota** —
até 11/2026 ela não tinha nenhuma e servia qualquer bucket das credenciais
do `.env` compartilhado (incluindo os do car).

- Só o bucket `wallet`; qualquer outro é 404.
- **Link do email abre sem login** (decisão do usuário: quem recebe o link é
  o próprio dono; se vazar, foi ele que mandou). É o mesmo caminho com
  `?t=<HMAC da chave>` (`lib/file-link.ts`, `signedFileUrl`), gerado só na
  hora de montar o email. A URL gravada no Mongo e usada no app não tem `t`.
- Sem `t` válido: sem sessão → redirect pro login com `callbackUrl` (emails
  antigos, sem `t`, caem aqui e abrem pro dono depois do login); admin vê
  tudo; senão só o dono — depósito pelo `userId` embutido na chave (zero
  consulta), saque pelo id do pedido na chave (um `findOne` por `_id`).
  Não-dono recebe 404, não 403.
- `Cache-Control: private` — nunca em cache da Cloudflare. Stream com
  Range/ETag, SVG vai como download (`attachment`), `nosniff`.
- Trocar `AUTH_SECRET` invalida os `t` dos emails já enviados (caem no login).

Formulários de depósito e de saque (`lib/form-submit.ts`): falha de
transporte vira mensagem no formulário (não a tela de erro) e os campos não
são limpos em erro. **Sem rascunho em IndexedDB de propósito**, ao contrário
do car: depósito/saque executam on-chain antes de responder, então uma falha
sem resposta pode ter executado — restaurar o formulário pronto pra reenviar
facilitaria depósito em dobro. A mensagem manda conferir o histórico antes.

## Secrets cifradas no banco (`lib/secret-box.ts`, desde 12/2026)

`wallet.secret` (contas custodiadas e API secret de exchange) e `issuer.secret`
ficam cifradas com AES-256-GCM: `enc:v1:<iv>:<cifra+tag>`, com
`wallet:<key>` / `issuer:<public_key>` como dado autenticado (a cifra de um
documento não abre em outro). A chave é `WALLET_SECRETS_KEY` (32 bytes base64),
só no `.env.wallet`. Perdê-la = perder todas as carteiras e os issuers.

- Assinar sempre por `walletKeypair()` / `issuerKeypair()` (stellar.ts): abrem a
  secret e conferem que ela é da chave pública do documento. Nunca
  `Keypair.fromSecret(doc.secret)` direto.
- Gravar secret nova sempre com `sealSecret()`. Sem chave, a gravação recusa.
- Texto puro ainda abre (com aviso no log) pra não quebrar documento antigo ou
  cadastrado à mão; `scripts/cifrar-secrets.mjs` cifra os que faltarem (roda
  dentro do container, pela entrada padrão, `--simular` primeiro).
- Dev tem chave própria: depois de um restore de prod, as secrets não abrem no
  dev, de propósito (antes o dev recebia as chaves de mainnet em texto puro).
- Não protege contra quem invade o próprio container do wallet (tem chave e
  banco); protege dumps, backups, restore pro dev e os outros apps com a
  mesma `MONGO_URI`.
- Na conversão, a chave do issuer de destino é aberta ANTES da perna de saída:
  falhar depois de debitar o usuário seria uma conversão pela metade.

## Carteira custodiada: criação só manual (tela Usuários)

`/dashboard/admin/users`: quem tem o papel `wallet` (dado no web) ou já tem
carteira. "Criar carteira" (`createCustodialWallet`) cria a conta on-chain
financiada com `STELLAR_INITIAL_BALANCE` da MAIN_WALLET; "Recarregar XLM" manda
`STELLAR_RESERVE_TOPUP`. Mostra o XLM livre da MAIN e quantas contas ainda dá
pra criar. Até 12/2026 a carteira nascia sozinha no primeiro depósito; agora o
depósito recusa usuário sem carteira e o seletor só lista quem tem — gasto de
XLM da MAIN é sempre um clique do admin (decisão do usuário: um flood de
cadastros não pode esvaziar a MAIN). O web nunca criou chave no cadastro.

`createCustodialWallet` grava o documento (cifrado) ANTES de criar a conta, e
só apaga se a conta comprovadamente não existir; trava no Redis contra clique
duplo (testado: duas chamadas simultâneas, só uma cria).

## Encerramento de carteira: remoção (tela Usuários) e exclusão do usuário

Um só motor, `closeUserWallets(userId, {adminId, reason})` em
`lib/wallet-close.ts`, com dois motivos:
- `removal`: botão "Remover carteira" na tela Usuários. Também tira o papel
  `wallet` do usuário. Para recriar, alguém readiciona o papel no rcaldas e
  clica em "Criar nova carteira": a conta nova é outra chave, e o histórico
  antigo continua junto.
- `user-deletion`: o web chama antes de apagar o usuário (rotas abaixo). Também
  apaga as carteiras externas, que são só leitura.

A varredura é a mesma nos dois casos. Os tokens nossos voltam ao issuer, que os
queima. Os tokens de terceiros e o XLM vão pra MAIN, e depois vem o
`accountMerge` da conta. Os destinos são fixos no código, nunca vêm da
requisição. Um saque pendente (`status: requested`) bloqueia o encerramento.

**Histórico financeiro nunca é apagado** (decisão do usuário: são transações
financeiras).
- O doc `wallet` é arquivado, não apagado: recebe `closedAt`, `closedBy`,
  `closeReason` e `closureId`, e a `secret` é removida com `$unset`, porque a
  conta não existe mais. Tudo que lista carteira ativa filtra
  `closedAt: {$exists:false}` (`ACTIVE_WALLET`). Uma query nova sobre `wallet`
  precisa desse filtro.
- A coleção `walletClosure` guarda um doc por conta encerrada: nome e email do
  usuário naquele momento, o motivo, as linhas varridas com `valueBrl` e os
  hashes das txs (`mainTrust`/`sweep`/`merge`). O doc nasce `pending` ANTES da
  primeira tx e vira `done` no fim. Se nenhuma tx entrou e a rede recusou de
  forma definitiva (com `result_codes`), vira `failed` com `error`: fica no
  banco, mas fora da tela, do histórico e das contagens (`NOT_FAILED` em
  `data-wallet.ts`). Se ficar `pending` (alguma tx entrou, ou um envio ficou
  sem resposta), o encerramento parou no meio e precisa ser conferido on-chain.
- Conta abaixo da reserva mínima (0.5 × (2 + subentries + sponsoring −
  sponsored)) não paga nem a taxa do `accountMerge` (`tx_insufficient_balance`).
  A prévia e o encerramento bloqueiam antes de gravar qualquer coisa e mandam
  usar "Recarregar XLM". Aconteceu em prod em 26/12/2026: uma conta com
  1,0000001 XLM deixou um `pending` sem txs, que foi corrigido à mão para `failed`.
- Na exclusão de um usuário sem carteira custodiada mas com movimentações, um
  doc marcador (`walletKey: null`) guarda o nome e o email.
- As linhas não operacionais de `walletClosure` entram no ledger (posições) e
  nas movimentações como saída ("⊘ Encerramento"), via `closureExits` em
  `data-wallet.ts`. Assim a posição zera e não fica "histórico incompleto".
  O XLM nativo da reserva é operacional e fica de fora.
- A seção "Usuários excluídos" da tela Usuários lista os encerramentos cujo
  usuário não existe mais (`listDeletedUsersHistory`).

Levantamento de 12/2026: há um único usuário apagado antes disto que tem
histórico (`5ea72ee6fd77aea21a8bab9d`, 1 depósito e 2 saques entre 12/2021 e
01/2022). Não há nome nem email dele em lugar nenhum, nem no dump mais antigo.

### Rotas internas da exclusão: `POST /api/internal/user-wallets/{preview,close}`

A varredura saiu do web (`lib/wallet-sweep.ts`, apagado). O web chama pela
rede interna e não tem mais nada da Stellar nem a MAIN_WALLET. `close` usa
`reason: 'user-deletion'`. Depois do wallet o web chama o car (mesmo esquema)
e só então apaga o usuário; se o car falhar, o admin repete a exclusão e o
`close` roda de novo sem carteira ativa. Por isso o doc marcador só é gravado
se ainda não houver encerramento por exclusão daquele usuário.

Autorização (`lib/internal-admin.ts`): `x-internal-secret` =
`INTERNAL_TICK_SECRET` **e** `x-admin-session` = token de sessão de um admin
(o web repassa o cookie `userId` de quem clicou). Recusa o admin principal
como alvo. Testado na testnet de ponta a ponta (12/2026).

## Impersonation ("ver como o usuário")

Eye button per user in the admin overview ("Saldo por usuário"), same
behavior as the web app: two signed 2h cookies (`impersonate_original_user`
/ `impersonate_target_user`) on the shared `.rcaldas.com` domain, read by
both apps; the yellow banner + "Voltar ao admin" end it.

- Start is a **Server Action** (`lib/actions/impersonate.ts`), not a `fetch`
  to a route: dev serves the wallet under `basePath: /wallet`, so
  `fetch('/api/impersonate')` would hit the *web* app's route. Only the REAL
  session (`getRealSessionUserId`) can start it, and it must be admin;
  refuses self, invalid ids and the master admin (server-side too, since a
  Server Action is directly callable — web only hides the button).
- Invariant behind the React `cache()` in `auth.ts`: the start action must
  never call `getSessionUserId`/`getCurrentUser` before setting the cookies.
- **Open question, not implemented:** while impersonating, the admin can
  still run *any* user action as that user — including `requestConversion`,
  which executes on-chain for the user's custodial funds. Web allows writes
  too, so this mirrors it, but here it moves real money; a read-only mode
  (block conversion/withdraw actions while the impersonation cookies are
  active) would be the safer default.

## Positions / "operations" (`app/lib/positions.ts`)

An *operation* is the life of a position in one coin: opens on the first
entry, grows with later entries at **weighted average cost** (one position
per coin — merged on purpose, not separate lots), closes when the balance
hits zero. Decided with the user: separate lots need a lot-selection rule
(FIFO...) for every partial exit, and the on-chain balance is fungible
anyway; the individual entries stay visible in the history with their own
value at the time, so per-purchase performance isn't lost, only not
accounted separately. Average cost is also the usual method for crypto
in Brazilian IR (confirm with an accountant before relying on it for a
filing).

- **Derived by replaying the full ledger** (`getUserLedger` in
  `data-wallet.ts` — NOT `getUserMovements`, which is capped at 100), pure
  and DB-free so it's unit-testable. Single source of truth: no position
  collection to drift.
- BRL is the base currency: no position, no result. A conversion with a BRL
  leg needs no stored value (BRL->X cost exactly `amountFrom`; X->BRL
  proceeds exactly `amountTo`) — this is how legacy conversions get a cost
  without any write.
- Any entry without a known value makes that position's cost `null` until it
  zeroes and reopens; an exit larger than the ledger knew about also yields
  `null`. **Unknown is shown as nothing, never as a guessed number.**
- `requestConversion` computes the close of the outgoing coin *before*
  executing (ledger doesn't have the swap yet) and stores `valueBrl`,
  `costBasisBrl`, `realizedBrl`, `positionClosed` on the `conversion` doc
  (facts at the time, like `valueBrl` on deposits). `valueBrl` on the
  conversion is also the incoming coin's cost — required when neither leg
  is BRL. Completed withdrawals reduce the position (proportional cost) but
  don't record a realized result yet.
- The coin card shows cost/result only when the replayed quantity matches
  the custodial balance (tolerance 1e-6); incomplete history => hidden.

**Manual backfills done in production** (no code path re-creates them; all
tagged `valueBrlSource` so they're distinguishable from recorded quotes):
Laura Guimaraes' 3 legacy deposits (BRL 100 -> R$100, EUR 8.498 -> R$50,
PAXG 0.004412 -> R$100) on 2026-09-20. Her BTC/XLM cost (R$50 each) comes
from BRL conversions, not deposits — do NOT add fake deposits for them
(would double count the BRL 100 deposit). Other users' legacy deposits
still have `valueBrl: null` and only the admin knows their real amounts.

## Deposit/withdraw value at time of movement (`valueBrl`)

`deposit` and `withdraw` docs now carry a `valueBrl` field — the BRL
value of the amount at the moment the movement was recorded (best-effort;
`null` if the price lookup failed, and always `null` on movements from
before this field existed — there's no way to reconstruct a historical
quote after the fact). Set in `actions/deposit.ts`/`actions/withdraw.ts`
via `getBrlPrice` at record time, never recalculated. Powers the
"invested vs. now" comparison in the dashboard's movement history and the
summary P&L card (both silently work with partial data — a user with
only pre-feature deposits just doesn't see the card yet).

## Status as of last work here

Implemented: admin deposit flow (`/dashboard/admin/deposit`), user
dashboard (BRL balance + history + landing), withdrawal requests
(creates a `withdraw` doc with `status:requested` + emails the admin),
user can cancel their own pending withdrawal request, quote circuit
breaker. Recent git log also shows: withdrawal balance validation
discounts pending requests, MAX conversion fixed to use a valid currency
without requiring reload, converter/withdraw only offers custodied (not
external) balance.

**Still pending:** the admin's actual on-chain fulfillment of a
withdrawal request (the request/approval flow exists; the on-chain send
itself is the manual, deliberate step — see the mainnet decision above),
and letting users register a read-only external public key.

**How to apply:** Anything touching balances or the withdraw flow should
account for pending-but-not-yet-fulfilled withdrawal requests when
computing "available" balance — this was a real bug fixed once already
(see git log). Never add code that submits a Stellar transaction
automatically/unattended.
