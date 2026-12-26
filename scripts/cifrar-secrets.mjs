// Cifra as secrets que ainda estão em texto puro no Mongo (coleções `wallet` e
// `issuer`), no formato de app/lib/secret-box.ts. Mudou lá, muda aqui.
//
// Roda DENTRO do container do wallet, que já tem MONGO_URI e
// WALLET_SECRETS_KEY no ambiente: ninguém precisa copiar chave nenhuma. O
// arquivo não está na imagem de produção, então vai pela entrada padrão:
//
//   prod (us):  docker compose -f docker-compose.prod.yml exec -T wallet \
//                 node --input-type=module - --simular < wallet/scripts/cifrar-secrets.mjs
//   dev:        docker compose exec -T wallet \
//                 node --input-type=module - --simular < wallet/scripts/cifrar-secrets.mjs
//
// Sem --simular, grava. Pode rodar quantas vezes quiser: o que já está cifrado
// fica como está (e é aberto, pra provar que a chave do ambiente é a mesma
// que cifrou). Nunca imprime secret, só ids e chaves públicas.
//
// Cada documento: confere que a secret é da chave pública (contas Stellar),
// cifra, abre de volta e compara, e só então grava — com a secret antiga no
// filtro, pra não sobrescrever uma alteração feita no meio do caminho.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { Keypair, StrKey } from '@stellar/stellar-sdk';

const PREFIX = 'enc:v1:';
const SIMULAR = process.argv.includes('--simular');
const STELLAR_WALLET_TYPES = ['main', 'stellar'];

function chave() {
  const raw = process.env.WALLET_SECRETS_KEY?.trim();
  if (!raw) throw new Error('WALLET_SECRETS_KEY não está no ambiente do container (falta no .env.wallet?).');
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32 || key.toString('base64') !== raw) {
    throw new Error('WALLET_SECRETS_KEY inválida: precisa ser 32 bytes em base64 (openssl rand -base64 32).');
  }
  return key;
}
const KEY = chave();

function cifrar(plain, context) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEY, iv);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `${PREFIX}${iv.toString('base64url')}:${body.toString('base64url')}`;
}

function abrir(stored, context) {
  const [ivPart, bodyPart] = stored.slice(PREFIX.length).split(':');
  const iv = Buffer.from(ivPart, 'base64url');
  const body = Buffer.from(bodyPart, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', KEY, iv);
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(body.subarray(body.length - 16));
  return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString('utf8');
}

// Para cada coleção: o campo da chave pública, o contexto e se é par Stellar.
const ALVOS = [
  {
    colecao: 'issuer',
    publica: (d) => d.public_key,
    contexto: (d) => `issuer:${d.public_key}`,
    stellar: () => true,
  },
  {
    colecao: 'wallet',
    publica: (d) => d.key,
    contexto: (d) => `wallet:${d.key}`,
    stellar: (d) => STELLAR_WALLET_TYPES.includes(d.type),
  },
];

const client = new MongoClient(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
let problemas = 0;
try {
  await client.connect();
  const db = client.db();
  console.log(`Banco: ${db.databaseName}${SIMULAR ? ' — SIMULAÇÃO, nada é gravado' : ''}\n`);

  for (const alvo of ALVOS) {
    const docs = await db
      .collection(alvo.colecao)
      .find({ secret: { $type: 'string', $ne: '' } }, { projection: { secret: 1, key: 1, public_key: 1, type: 1, name: 1 } })
      .toArray();
    const conta = { total: docs.length, jaCifradas: 0, cifradas: 0, puladas: 0 };

    for (const d of docs) {
      const publica = alvo.publica(d);
      const rotulo = `${alvo.colecao} ${d._id} (${d.name ?? d.type ?? ''} ${publica ?? 'sem chave pública'})`;
      if (!publica) {
        console.log(`  PULADO ${rotulo}: sem chave pública para o contexto`);
        conta.puladas++; problemas++;
        continue;
      }
      const contexto = alvo.contexto(d);

      if (d.secret.startsWith(PREFIX)) {
        // Já cifrada: prova que abre com a chave deste ambiente.
        try {
          abrir(d.secret, contexto);
          conta.jaCifradas++;
        } catch {
          console.log(`  ERRO ${rotulo}: já cifrada, mas NÃO abre com a WALLET_SECRETS_KEY deste ambiente`);
          conta.puladas++; problemas++;
        }
        continue;
      }

      if (alvo.stellar(d)) {
        let ok = false;
        try {
          ok = StrKey.isValidEd25519SecretSeed(d.secret) && Keypair.fromSecret(d.secret).publicKey() === publica;
        } catch {}
        if (!ok) {
          console.log(`  PULADO ${rotulo}: a secret não é da chave pública do documento`);
          conta.puladas++; problemas++;
          continue;
        }
      }

      const selada = cifrar(d.secret, contexto);
      if (abrir(selada, contexto) !== d.secret) throw new Error(`ida e volta falhou em ${rotulo}`);
      if (!SIMULAR) {
        const res = await db.collection(alvo.colecao).updateOne({ _id: d._id, secret: d.secret }, { $set: { secret: selada } });
        if (res.modifiedCount !== 1) {
          console.log(`  PULADO ${rotulo}: o documento mudou durante a migração; rode de novo`);
          conta.puladas++; problemas++;
          continue;
        }
      }
      conta.cifradas++;
    }

    console.log(
      `${alvo.colecao}: ${conta.total} com secret · ${conta.jaCifradas} já cifradas · ` +
        `${conta.cifradas} ${SIMULAR ? 'seriam cifradas' : 'cifradas agora'} · ${conta.puladas} com problema`,
    );
  }
} finally {
  await client.close();
}

if (problemas > 0) {
  console.log(`\n${problemas} documento(s) com problema (listados acima) ficaram como estavam.`);
  process.exitCode = 1;
}
