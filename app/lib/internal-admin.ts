import 'server-only';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { getUserById } from './data';
import { isMasterAdmin } from './master-admin';
import { verifySessionToken } from './session';

// Autorização das rotas internas que MOVEM FUNDOS (hoje: encerrar as
// carteiras de um usuário na exclusão de conta), chamadas pelo web pela rede
// interna do Docker. Exige as duas coisas:
//   - x-internal-secret = INTERNAL_TICK_SECRET (o mesmo do tick: só web e
//     wallet o têm);
//   - x-admin-session = o token de sessão (cookie `userId`) do admin que
//     clicou em excluir, verificado aqui com o AUTH_SECRET compartilhado.
// Só o segredo não basta: vazou o INTERNAL_TICK_SECRET, ainda falta uma
// sessão de admin válida. Sem INTERNAL_TICK_SECRET configurado, recusa tudo.

const sha256 = (s: string) => createHash('sha256').update(s).digest();

function secretMatches(provided: string | null): boolean {
  const expected = process.env.INTERNAL_TICK_SECRET;
  if (!expected || !provided) return false;
  // Compara os hashes: timingSafeEqual exige o mesmo tamanho.
  return timingSafeEqual(sha256(provided), sha256(expected));
}

export type InternalAdminCheck =
  | { ok: true; adminId: string }
  | { ok: false; status: 401 | 403; error: string };

export async function authorizeInternalAdmin(request: Request): Promise<InternalAdminCheck> {
  if (!secretMatches(request.headers.get('x-internal-secret'))) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  const adminId = await verifySessionToken(request.headers.get('x-admin-session'), 'session');
  if (!adminId) return { ok: false, status: 403, error: 'sessão de admin ausente ou inválida' };
  const admin = await getUserById(adminId);
  if (!admin || admin.isActive === false || !(admin.globalRole === 'admin' || isMasterAdmin(admin.email))) {
    return { ok: false, status: 403, error: 'a sessão não é de um admin' };
  }
  return { ok: true, adminId };
}

// Usuário-alvo do corpo da requisição. Recusa id inválido, usuário inexistente
// e o admin principal (o web também recusa; aqui é a segunda trava).
export async function targetUserFromBody(
  request: Request,
): Promise<{ ok: true; userId: string } | { ok: false; status: 400 | 403 | 404; error: string }> {
  let userId: unknown;
  try {
    userId = ((await request.json()) as { userId?: unknown })?.userId;
  } catch {
    return { ok: false, status: 400, error: 'corpo JSON inválido' };
  }
  if (typeof userId !== 'string' || !ObjectId.isValid(userId)) {
    return { ok: false, status: 400, error: 'userId inválido' };
  }
  const user = await getUserById(userId);
  if (!user) return { ok: false, status: 404, error: 'usuário não encontrado' };
  if (isMasterAdmin(user.email)) return { ok: false, status: 403, error: 'não é possível encerrar as carteiras do admin principal' };
  return { ok: true, userId };
}
