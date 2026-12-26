import 'server-only';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// Cifra das secrets gravadas no Mongo (coleções `wallet` e `issuer`).
//
// Por quê: até 12/2026 elas ficavam em texto puro, então qualquer dump, backup
// ou restore pro dev levava junto a chave de todas as carteiras custodiadas e
// dos issuers, e qualquer app com a MONGO_URI (web, car) lia tudo. Agora o
// banco guarda só o texto cifrado; a chave (WALLET_SECRETS_KEY) existe só no
// env do wallet (.env.wallet em prod).
//
// O que isso NÃO resolve: quem invade o container do wallet tem a chave e o
// banco. A cifra fecha os caminhos de fora do processo (dumps, backups, dev,
// outros apps), não o processo em si.
//
// Formato gravado: `enc:v1:<iv>:<texto cifrado + tag>`, base64url, AES-256-GCM.
// O `context` (ex.: `wallet:<chave pública>`) entra como dado autenticado: a
// cifra de um documento não abre se for copiada pra outro.
//
// Perder WALLET_SECRETS_KEY = perder o acesso a todas as carteiras custodiadas
// e aos issuers. Ela precisa de backup fora do servidor.
//
// Mesmo formato em scripts/cifrar-secrets.mjs (migração dos documentos
// antigos): mudou aqui, muda lá.

const PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

let cachedKey: Buffer | null = null;

function secretsKey(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = process.env.WALLET_SECRETS_KEY?.trim();
  if (!raw) {
    throw new Error('WALLET_SECRETS_KEY não configurada no ambiente.');
  }
  const key = Buffer.from(raw, 'base64');
  // Formato exato de propósito: uma chave truncada no copiar/colar tem que
  // falhar aqui, não virar uma chave diferente em silêncio.
  if (key.length !== 32 || key.toString('base64') !== raw) {
    throw new Error('WALLET_SECRETS_KEY inválida: precisa ser 32 bytes em base64 (openssl rand -base64 32).');
  }
  cachedKey = key;
  return key;
}

export const walletSecretContext = (publicKey: string) => `wallet:${publicKey}`;
export const issuerSecretContext = (publicKey: string) => `issuer:${publicKey}`;

export function isSealedSecret(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

export function sealSecret(plain: string, context: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, secretsKey(), iv);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `${PREFIX}${iv.toString('base64url')}:${body.toString('base64url')}`;
}

const legacyWarned = new Set<string>();

// Abre uma secret gravada. Documento ainda em texto puro (anterior à migração,
// ou cadastrado à mão no Mongo) passa direto, com aviso no log: rode
// scripts/cifrar-secrets.mjs. A mensagem de erro nunca inclui a secret.
export function openSecret(stored: string, context: string): string {
  if (!isSealedSecret(stored)) {
    if (!legacyWarned.has(context)) {
      legacyWarned.add(context);
      console.warn(`secret em texto puro no banco (${context}); rode scripts/cifrar-secrets.mjs`);
    }
    return stored;
  }
  const [ivPart, bodyPart, extra] = stored.slice(PREFIX.length).split(':');
  const iv = Buffer.from(ivPart ?? '', 'base64url');
  const body = Buffer.from(bodyPart ?? '', 'base64url');
  if (extra !== undefined || iv.length !== IV_BYTES || body.length <= TAG_BYTES) {
    throw new Error(`secret cifrada malformada (${context})`);
  }
  try {
    const decipher = createDecipheriv(ALGORITHM, secretsKey(), iv);
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
    return Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(`não foi possível decifrar a secret (${context}): WALLET_SECRETS_KEY diferente da usada na cifra, ou registro adulterado`);
  }
}
