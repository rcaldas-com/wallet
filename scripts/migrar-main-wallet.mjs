// Migra a MAIN_WALLET para uma conta nova (conta nova + account merge), numa
// transação só: ou tudo acontece, ou nada. Roda na máquina local, nunca no
// servidor. Motivo: a secret da MAIN_WALLET vazou na invasão de 01/12/2026.
//
// Uso (sempre num container descartável, sem o .env da stack):
//
//   docker run --rm -it --user "$(id -u):$(id -g)" --entrypoint node \
//     -v /var/rcaldas/rcaldas/wallet:/app:ro -v "$HOME/chaves:/chaves" -w /app \
//     rcaldas-wallet:latest scripts/migrar-main-wallet.mjs gerar /chaves/main-wallet-nova.secret
//
//   docker run --rm -it --user "$(id -u):$(id -g)" --entrypoint node \
//     -v /var/rcaldas/rcaldas/wallet:/app:ro -v "$HOME/chaves:/chaves:ro" -w /app \
//     -e MAIN_WALLET_NOVA_ARQUIVO=/chaves/main-wallet-nova.secret \
//     rcaldas-wallet:latest scripts/migrar-main-wallet.mjs migrar [--simular]
//
// Chaves: MAIN_WALLET_ANTIGA / MAIN_WALLET_NOVA (variável de ambiente),
// MAIN_WALLET_ANTIGA_ARQUIVO / MAIN_WALLET_NOVA_ARQUIVO (arquivo com a secret)
// ou, sem nenhuma das duas, prompt oculto. Nunca por argumento de linha de
// comando, e nenhuma secret é impressa — só endereços públicos.
//
// O que a transação faz, nesta ordem:
//   1. cria a conta nova, financiada pela antiga com o mínimo de reserva;
//   2. abre na nova as trustlines dos tokens com saldo (ex.: AQUA);
//   3. transfere o saldo integral de cada token;
//   4. remove todas as trustlines da antiga (o merge exige zero subentries);
//   5. account merge da antiga na nova: leva todo o XLM restante e a conta
//      antiga deixa de existir — a chave vazada não controla mais nada.

import { Horizon, Keypair, StrKey, TransactionBuilder, Networks, Operation, Asset } from '@stellar/stellar-sdk';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

const TESTNET = process.env.STELLAR_NETWORK === 'testnet';
const HORIZON_URL = process.env.STELLAR_HORIZON || (TESTNET ? 'https://horizon-testnet.stellar.org' : 'https://horizon.stellar.org');
const NETWORK = TESTNET ? Networks.TESTNET : Networks.PUBLIC;
const ENDERECO_ANTIGO = process.env.MAIN_WALLET_ENDERECO_ANTIGO || 'GCIG2VK6OHYOBBNZPXN5XDZBXLVPIF7VEVKBDRTSGVQJ67KOT2O7YT4L';
// Teto de taxa por operação em stroops (50000 = 0.005 XLM). A rede cobra só o
// necessário; o teto alto é pra não perder a vez se a rede estiver congestionada
// — quem tem a chave vazada também pode tentar mover a conta.
const FEE_POR_OP = process.env.FEE_POR_OP || '50000';
const RESERVA_BASE = 0.5;

const server = new Horizon.Server(HORIZON_URL);

class Abortar extends Error {}

// --- entrada ---

function perguntaOculta(rotulo) {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    throw new Abortar('Sem terminal para o prompt: use docker run -it, ou passe a chave por variável/arquivo.');
  }
  return new Promise((resolve) => {
    process.stdout.write(rotulo);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let valor = '';
    const fim = () => {
      stdin.off('data', aoDigitar);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
    };
    const aoDigitar = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { fim(); resolve(valor); return; }
        if (ch === '\u0003') { fim(); process.exit(130); }
        if (ch === '\u007f' || ch === '\b') { valor = valor.slice(0, -1); continue; }
        valor += ch;
      }
    };
    stdin.on('data', aoDigitar);
  });
}

async function pergunta(rotulo) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(rotulo)).trim();
  } finally {
    rl.close();
  }
}

// Lê a secret e devolve só o Keypair. A mensagem de erro nunca inclui o valor.
async function lerChave(nome, rotulo) {
  let valor;
  if (process.env[`${nome}_ARQUIVO`]) {
    valor = readFileSync(process.env[`${nome}_ARQUIVO`], 'utf8');
  } else if (process.env[nome]) {
    valor = process.env[nome];
  } else {
    valor = await perguntaOculta(rotulo);
  }
  delete process.env[nome];
  valor = valor.trim();
  if (!StrKey.isValidEd25519SecretSeed(valor)) {
    throw new Abortar(`${nome}: não é uma secret Stellar válida (começa com S, 56 caracteres).`);
  }
  return Keypair.fromSecret(valor);
}

// --- Horizon ---

const naoEncontrado = (err) => err?.response?.status === 404 || err?.name === 'NotFoundError';

async function carregar(endereco) {
  try {
    return await server.loadAccount(endereco);
  } catch (err) {
    if (naoEncontrado(err)) return null;
    throw err;
  }
}

async function esperar(cond, tentativas = 10) {
  for (let i = 0; i < tentativas; i++) {
    const r = await cond();
    if (r) return r;
    await new Promise((s) => setTimeout(s, 2000));
  }
  return null;
}

const nomeAtivo = (b) => (b.asset_type === 'native' ? 'XLM' : `${b.asset_code}:${b.asset_issuer.slice(0, 4)}…${b.asset_issuer.slice(-4)}`);

function mostrarConta(titulo, conta) {
  console.log(`\n${titulo}: ${conta.accountId()}`);
  for (const b of conta.balances) console.log(`  ${nomeAtivo(b).padEnd(20)} ${b.balance}`);
}

// --- gerar ---

function gerar(arquivo) {
  if (!arquivo) throw new Abortar('Informe o arquivo de saída: gerar /chaves/main-wallet-nova.secret');
  const kp = Keypair.random();
  // 'wx': nunca sobrescreve uma chave já gerada.
  writeFileSync(arquivo, `${kp.secret()}\n`, { mode: 0o600, flag: 'wx' });
  console.log(`Chave nova gerada. Secret gravada em ${arquivo} (permissão 600), não impressa.`);
  console.log(`Endereço público: ${kp.publicKey()}`);
  console.log('Guarde a secret no gerenciador de senhas antes de seguir.');
}

// --- migrar ---

function validarContaAntiga(conta) {
  const problemas = [];
  const outrosSigners = conta.signers.filter((s) => s.key !== conta.accountId());
  const master = conta.signers.find((s) => s.key === conta.accountId());
  if (outrosSigners.length) {
    problemas.push(`há signers além da chave mestra (${outrosSigners.map((s) => s.key).join(', ')}) — possível sinal de tomada da conta; não sigo`);
  }
  if (!master || master.weight < Math.max(1, conta.thresholds.high_threshold)) {
    problemas.push('a chave mestra não tem peso suficiente para o account merge');
  }
  if (Number(conta.num_sponsoring) > 0) {
    problemas.push(`a conta patrocina ${conta.num_sponsoring} reserva(s) de outras contas; o merge falharia`);
  }
  const trustlines = conta.balances.filter((b) => b.asset_type !== 'native');
  if (trustlines.some((b) => b.asset_type === 'liquidity_pool_shares')) {
    problemas.push('a conta tem cotas de liquidity pool; retire antes');
  }
  const extras = Number(conta.subentry_count) - trustlines.length;
  if (extras > 0) {
    problemas.push(`há ${extras} subentry(s) além das trustlines (ofertas ou data entries); o merge falharia`);
  }
  for (const b of conta.balances) {
    if (Number(b.selling_liabilities || 0) > 0 || Number(b.buying_liabilities || 0) > 0) {
      problemas.push(`${nomeAtivo(b)} tem ofertas abertas (liabilities); cancele antes`);
    }
    if (b.asset_type !== 'native' && b.is_authorized === false) {
      problemas.push(`${nomeAtivo(b)}: trustline não autorizada pelo emissor; o saldo não sai`);
    }
  }
  return problemas;
}

async function migrar(simular) {
  console.log(`Rede: ${TESTNET ? 'TESTNET' : 'PUBLIC (mainnet)'} — ${HORIZON_URL}`);
  console.log(`Conta antiga esperada: ${ENDERECO_ANTIGO}\n`);

  const kpAntiga = await lerChave('MAIN_WALLET_ANTIGA', 'Secret da MAIN_WALLET ANTIGA (não aparece ao digitar): ');
  if (kpAntiga.publicKey() !== ENDERECO_ANTIGO) {
    throw new Abortar(`A chave antiga informada é de ${kpAntiga.publicKey()}, não de ${ENDERECO_ANTIGO}.`);
  }
  const kpNova = await lerChave('MAIN_WALLET_NOVA', 'Secret da MAIN_WALLET NOVA (não aparece ao digitar): ');
  const NOVA = kpNova.publicKey();
  if (NOVA === ENDERECO_ANTIGO) throw new Abortar('A chave nova é igual à antiga.');

  const antiga = await carregar(ENDERECO_ANTIGO);
  if (!antiga) throw new Abortar(`A conta antiga ${ENDERECO_ANTIGO} não existe on-chain (já migrada?).`);
  if (await carregar(NOVA)) {
    throw new Abortar(`A conta nova ${NOVA} já existe on-chain. Este script só migra para uma conta que ainda não existe; gere outra chave.`);
  }

  mostrarConta('ANTES — conta antiga', antiga);
  const problemas = validarContaAntiga(antiga);
  if (problemas.length) throw new Abortar(`Não dá para migrar:\n  - ${problemas.join('\n  - ')}`);

  const trustlines = antiga.balances.filter((b) => b.asset_type !== 'native');
  const comSaldo = trustlines.filter((b) => Number(b.balance) > 0);
  const semSaldo = trustlines.filter((b) => Number(b.balance) === 0);

  // Emissor que exige autorização: a trustline nova nasce não autorizada e o
  // pagamento falharia. Melhor parar aqui do que no envio.
  for (const b of comSaldo) {
    const emissor = await carregar(b.asset_issuer);
    if (!emissor) throw new Abortar(`O emissor de ${nomeAtivo(b)} não existe mais; não dá para abrir trustline na conta nova.`);
    if (emissor.flags.auth_required) {
      throw new Abortar(`O emissor de ${nomeAtivo(b)} exige autorização de trustline; migre esse token manualmente.`);
    }
  }

  const reservaNova = (2 + comSaldo.length) * RESERVA_BASE;
  const saldoInicial = (reservaNova + 1).toFixed(7);
  const nativo = Number(antiga.balances.find((b) => b.asset_type === 'native').balance);
  const nOps = 1 + comSaldo.length * 2 + trustlines.length + 1;
  const taxaMax = (nOps * Number(FEE_POR_OP)) / 1e7;
  if (nativo - taxaMax < Number(saldoInicial)) throw new Abortar('XLM insuficiente na conta antiga para criar a nova.');

  // Foto da conta antes do build(), que incrementa a sequence do objeto.
  const foto = (c) => JSON.stringify([c.sequence, c.balances.map((b) => [nomeAtivo(b), b.balance])]);
  const fotoPlano = foto(antiga);

  const ativo = (b) => new Asset(b.asset_code, b.asset_issuer);
  const builder = new TransactionBuilder(antiga, { fee: FEE_POR_OP, networkPassphrase: NETWORK })
    .addOperation(Operation.createAccount({ destination: NOVA, startingBalance: saldoInicial }));
  for (const b of comSaldo) builder.addOperation(Operation.changeTrust({ asset: ativo(b), source: NOVA }));
  for (const b of comSaldo) builder.addOperation(Operation.payment({ destination: NOVA, asset: ativo(b), amount: b.balance }));
  for (const b of trustlines) builder.addOperation(Operation.changeTrust({ asset: ativo(b), limit: '0' }));
  builder.addOperation(Operation.accountMerge({ destination: NOVA }));
  const tx = builder.setTimeout(600).build();

  console.log(`\nPLANO — uma transação, ${nOps} operações, atômica (tudo ou nada):`);
  console.log(`  1. criar ${NOVA} com ${saldoInicial} XLM (reserva de ${reservaNova} + 1 de folga)`);
  let i = 2;
  for (const b of comSaldo) console.log(`  ${i++}. abrir trustline de ${nomeAtivo(b)} na conta nova`);
  for (const b of comSaldo) console.log(`  ${i++}. transferir ${b.balance} ${nomeAtivo(b)} da antiga para a nova`);
  for (const b of trustlines) console.log(`  ${i++}. remover a trustline de ${nomeAtivo(b)} da antiga${semSaldo.includes(b) ? ' (saldo zero, não é recriada na nova)' : ''}`);
  console.log(`  ${i++}. account merge da antiga na nova (leva todo o XLM restante; a antiga deixa de existir)`);
  console.log(`\nTaxa máxima: ${taxaMax} XLM (paga pela antiga). XLM esperado na nova: ~${(nativo - taxaMax).toFixed(7)}`);
  console.log(`Hash da transação: ${tx.hash().toString('hex')}`);
  console.log(`XDR SEM assinatura (confira no Stellar Laboratory > View XDR, se quiser):\n${tx.toXDR()}\n`);

  if (simular) {
    console.log('--simular: nada foi assinado nem enviado.');
    return;
  }
  if ((await pergunta('Digite MIGRAR para assinar e enviar (qualquer outra coisa cancela): ')) !== 'MIGRAR') {
    console.log('Cancelado. Nada foi assinado nem enviado.');
    return;
  }

  // Se a conta mudou desde o plano (sequence ou saldo), alguém mais está
  // mexendo nela — parar e olhar, não reenviar às cegas.
  const agora = await carregar(ENDERECO_ANTIGO);
  if (!agora || foto(agora) !== fotoPlano) {
    throw new Abortar('A conta antiga mudou desde o plano (sequence ou saldo). Pode ser o invasor agindo: confira no Horizon e rode de novo.');
  }

  tx.sign(kpAntiga, kpNova);
  const hash = tx.hash().toString('hex');
  try {
    await server.submitTransaction(tx);
  } catch (err) {
    const codigos = err?.response?.data?.extras?.result_codes;
    // Timeout do Horizon não quer dizer que falhou: confere pelo hash.
    const confirmada = !codigos && (await esperar(async () => {
      try { return (await server.transactions().transaction(hash).call()).successful; } catch { return null; }
    }, 15));
    if (!confirmada) {
      throw new Abortar(`Envio falhou${codigos ? `: ${JSON.stringify(codigos)}` : ` (${err?.message || err})`}. Por ser atômica, nada foi alterado.`);
    }
  }
  console.log(`\nTransação confirmada: ${hash}`);

  const nova = await esperar(() => carregar(NOVA));
  if (nova) mostrarConta('DEPOIS — conta nova', nova);
  const antigaSumiu = await esperar(async () => !(await carregar(ENDERECO_ANTIGO)));
  console.log(antigaSumiu ? `\nConta antiga ${ENDERECO_ANTIGO}: não existe mais (merge ok).` : '\nAVISO: o Horizon ainda mostra a conta antiga; confira em alguns segundos.');
  console.log(`\nPróximo passo: MAIN_WALLET no .env de produção = secret da conta ${NOVA}, e recriar o container do wallet.`);
}

// --- main ---

const [cmd, arg] = process.argv.slice(2);
try {
  if (cmd === 'gerar') gerar(arg);
  else if (cmd === 'migrar') await migrar(arg === '--simular');
  else {
    console.log('Uso: migrar-main-wallet.mjs gerar <arquivo> | migrar [--simular]');
    process.exitCode = 2;
  }
} catch (err) {
  // Só a mensagem: o objeto de erro do Horizon carrega a requisição inteira.
  console.error(`\nERRO: ${err instanceof Abortar ? err.message : err?.message || err}`);
  process.exitCode = 1;
}
