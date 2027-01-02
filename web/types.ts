export type Role = "preparer" | "reviewer";
export type Session = { token: string; role: Role };
export type Config = {
  demo: boolean;
  agent: "rules" | "fixture" | "live" | "offline";
};
export type Receipt = {
  id: string;
  booked_on: string;
  amount: number;
  merchant: string;
  channel: string;
  eligible: boolean;
  reason: string;
};
export type Invoice = {
  id: string;
  issued_on: string;
  total: number;
  tax: number;
  status: "active" | "replaced" | "void";
  replaces: string | null;
  eligible: boolean;
  reason: string;
};
export type Voucher = {
  id: string;
  booked_on: string;
  receipt_id: string;
  reversal: boolean;
  lines: { account: string; debit: number; credit: number }[];
};
export type Audit = {
  at_utc: string;
  actor: string;
  outcome: string;
  reason: string;
};
export type Batch = {
  id: string;
  merchant: string;
  channel: string;
  date: string;
  paid: number;
  refunded: number;
  fee_bps: number;
  fee: number;
  net: number;
  expected: number;
  received: number;
  pending: number;
  rule_version: string;
  status: "draft" | "submitted" | "posted" | "reversed";
  preparer: string;
  reviewer: string | null;
  revision: number;
  evidence_version: string;
  selected_receipts: string[];
  selected_invoice: string | null;
  declared_tax: number;
  invoice_tax: number;
  tax_diff: number;
  receipts: Receipt[];
  invoices: Invoice[];
  vouchers: Voucher[];
  audit: Audit[];
};
export type Answer = {
  investigation_id?: string;
  answer: string;
  mode: "rules" | "fixture" | "live" | "fallback";
  evidence: string[];
  tools: string[];
  traces: string[];
  elapsed_ms: number;
  tokens: number;
  cost: number | null;
  warning: string | null;
};
export type Metrics = {
  agent_runs: number;
} & (
  | { requests: number; errors: number; p95_ms: number; alerts: string[] }
  | {
      requests: null;
      operations: number;
      errors: null;
      p95_ms: null;
      alerts: null;
    }
);

export type Investigation = Pick<Answer, "evidence" | "tools" | "traces"> & {
  id: string;
  at_utc: string;
  batch: string;
  actor: string;
  as_of: string;
} & (
    | Pick<Answer, "mode" | "elapsed_ms" | "tokens" | "cost">
    | { mode: "offline"; elapsed_ms: null; tokens: null; cost: null }
  );
