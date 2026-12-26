// Mesmo modelo de papéis do app web (sessão compartilhada).
export type UserRole = 'admin' | 'wallet' | 'digitar';

// Mesmo campo `theme` do doc `user`, compartilhado com o web — trocar o
// tema em um app reflete no outro.
export type ThemePreference = 'light' | 'dark';

export type AuthUser = {
  _id: string;
  name: string;
  email: string;
  password: string;
  globalRole: 'admin' | null;
  roles: UserRole[];
  createdAt: Date;
  isActive: boolean;
  emailVerified: boolean;
  verificationToken: string | null;
  verificationTokenExpires: Date | null;
  theme?: ThemePreference;
};

export type UserSession = {
  _id: string;
  name: string;
  email: string;
  globalRole: 'admin' | null;
  roles: UserRole[];
  isActive: boolean;
  theme?: ThemePreference;
};

// --- Stellar wallet domain ---

// Um documento da coleção `wallet` (portado do sistema Flask, mongoengine).
export type WalletDoc = {
  _id: string;
  user: string; // ObjectId do usuário dono
  type: 'main' | 'stellar' | 'binance' | string;
  key: string; // chave pública
  secret?: string | null; // chave secreta (contas custodiadas) — nunca exposta ao client
  readOnly?: boolean; // chave pública cadastrada pelo usuário (somente leitura)
  label?: string | null;
  updatedAt?: Date | null;
};

// Um documento da coleção `issuer` — emissor de um token Stellar.
export type IssuerDoc = {
  _id: string;
  name: string; // código do asset (ex: BRL, BTC)
  public_key: string;
  secret?: string | null; // secret do issuer — server-only
  mirror?: string | null;
  displayName?: string | null; // nome amigável (ex.: "Reais - R$"), exibido ao lado do símbolo
};

// Saldo de uma moeda numa conta, já com valor convertido.
export type CoinBalance = {
  coin: string;
  balance: number;
  valueBrl: number;
};

// Comprovante anexado a um depósito ou saque (upload em S3).
export type FileAttachment = {
  originalName: string;
  s3Key: string;
  url: string;
  contentType: string;
  size: number;
  createdAt: Date;
};

// Movimentação (depósito, saque ou conversão) exibida no histórico.
export type Movement = {
  _id: string;
  kind: 'deposit' | 'withdraw' | 'conversion';
  // Saída gerada pelo encerramento da carteira (walletClosure), não um pedido
  // de saque: kind fica 'withdraw' pra entrar nas mesmas contas.
  closure?: boolean;
  amount: string;
  coin: string;
  desc?: string | null;
  status?: string | null;
  timestamp: Date;
  fileUrl?: string | null;
  fileName?: string | null;
  // Só preenchidos quando kind === 'conversion' (moeda/valor recebidos).
  toCoin?: string | null;
  amountTo?: string | null;
  // Valor em BRL no momento do depósito/saque/conversão (cotação de
  // referência da hora) — null em registros anteriores a este campo
  // existir, nunca recalculado depois. É o que permite comparar "quanto
  // valia" com "quanto vale hoje" no histórico.
  valueBrl?: number | null;
  // Só em conversões: resultado gravado no momento da troca, sobre a moeda
  // que saiu (custo médio da posição x o que ela valia ali). `positionClosed`
  // = a troca zerou o saldo dela (operação encerrada) em vez de reduzir.
  costBasisBrl?: number | null;
  realizedBrl?: number | null;
  positionClosed?: boolean | null;
};

// Usuário exibido no seletor do admin.
export type UserOption = {
  _id: string;
  name: string;
  email: string;
};

// Pedido de saque pendente, na fila do admin.
export type PendingWithdraw = {
  _id: string;
  userId: string;
  userName: string;
  userEmail: string;
  amount: string;
  coin: string;
  destination: string | null;
  desc?: string | null;
  timestamp: Date;
};
